"""CPU-only SenseVoice-Small ONNX INT8 ASR worker (Stage B, 0 MB VRAM).

Uses `sherpa_onnx.OfflineRecognizer.from_sense_voice` on CPU threads (zero GPU VRAM!)
and emits structured JSON frames over 4-byte LE length-prefixed stdin/stdout pipes:
  - Input:  {"id": int, "op": "transcribe", "audio_i16_b64": str, "lang": str|None}
  - Output: {"id": int, "text": str, "lang": str, "lang_prob": float,
             "emotion": str, "event": str, "asr_ms": float, "asr_engine": "sensevoice_small_int8_cpu"}
  - Control: {"op": "shutdown"} -> exits cleanly.
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import struct
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np

APP_ROOT = Path(os.environ.get("LINGOPULSE_HOME") or Path(__file__).resolve().parent.parent).resolve()
DEFAULT_MODEL_DIR = APP_ROOT / "models" / "sensevoice-int8"


def _send(obj: dict[str, Any]) -> None:
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(raw)) + raw)
    sys.stdout.buffer.flush()


def _recv() -> dict[str, Any] | None:
    head = sys.stdin.buffer.read(4)
    if len(head) != 4:
        return None
    n = struct.unpack("<I", head)[0]
    body = sys.stdin.buffer.read(n)
    if len(body) != n:
        return None
    return json.loads(body.decode("utf-8"))


def _clean_tag(val: str) -> str:
    s = (val or "").strip().strip("<|>")
    return s.upper() if s else ""


def _clean_lang(val: str) -> str:
    s = (val or "").strip().strip("<|>").lower()
    if s in ("zh", "en", "ja", "ko", "yue"):
        return s
    return s or "auto"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", default=str(DEFAULT_MODEL_DIR))
    ap.add_argument("--num-threads", type=int, default=4)
    args = ap.parse_args()

    model_dir = Path(args.model_dir)
    if not model_dir.is_absolute():
        model_dir = (APP_ROOT / model_dir).resolve()
    model_path = model_dir / "model.int8.onnx"
    tokens_path = model_dir / "tokens.txt"
    if not model_path.exists() or not tokens_path.exists():
        _send({"ready": False, "error": f"sensevoice_model_missing:{model_dir}"})
        return 1

    t_imp = time.perf_counter()
    import sherpa_onnx
    import_sherpa_ms = round((time.perf_counter() - t_imp) * 1000.0, 1)

    NATIVE_LANGS = ("zh", "en", "ja", "ko", "yue")
    n_threads = max(1, min(8, args.num_threads))

    def _build_recognizer(lang_code: str):
        return sherpa_onnx.OfflineRecognizer.from_sense_voice(
            model=str(model_path),
            tokens=str(tokens_path),
            num_threads=n_threads,
            use_itn=True,
            language=lang_code,
            provider="cpu",
        )

    t0 = time.perf_counter()
    current_lang = "auto"
    recognizer = _build_recognizer(current_lang)
    model_load_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    # Short warmup so ONNX threadpool is initialized before first live chunk
    t_w = time.perf_counter()
    ws = recognizer.create_stream()
    ws.accept_waveform(16000, np.zeros(8000, dtype=np.float32))
    recognizer.decode_stream(ws)
    cpu_first_infer_ms = round((time.perf_counter() - t_w) * 1000.0, 1)
    load_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    _send({
        "ready": True,
        "engine": "sensevoice_small_int8_cpu",
        "load_ms": load_ms,
        "cold_stages_ms": {
            "import_sherpa_ms": import_sherpa_ms,
            "model_load_ms": model_load_ms,
            "cpu_first_infer_ms": cpu_first_infer_ms,
            "ready_total_ms": round(import_sherpa_ms + model_load_ms + cpu_first_infer_ms, 1),
        },
        "vram_mb": 0,
    })

    while True:
        msg = _recv()
        if not msg:
            break
        op = msg.get("op")
        if op == "shutdown":
            _send({"ok": True, "shuttingDown": True})
            break
        if op != "transcribe":
            _send({"id": msg.get("id"), "error": f"unknown_op:{op}"})
            continue
        rid = msg.get("id")
        try:
            req_lang_raw = _clean_lang(str(msg.get("lang") or "")).split("-")[0].split("_")[0]
            target_lang = req_lang_raw if req_lang_raw in NATIVE_LANGS else "auto"
            reconfig_ms = 0.0
            if recognizer is None or target_lang != current_lang:
                t_rc = time.perf_counter()
                recognizer = None
                current_lang = ""
                recognizer = _build_recognizer(target_lang)
                current_lang = target_lang
                reconfig_ms = round((time.perf_counter() - t_rc) * 1000.0, 1)
            raw_b64 = str(msg.get("audio_i16_b64") or "")
            pcm_i16 = np.frombuffer(base64.b64decode(raw_b64), dtype="<i2")
            pcm_f32 = pcm_i16.astype(np.float32) / 32768.0
            t1 = time.perf_counter()
            st = recognizer.create_stream()
            st.accept_waveform(16000, pcm_f32)
            recognizer.decode_stream(st)
            res = st.result
            asr_ms = round((time.perf_counter() - t1) * 1000.0, 1)
            text = str(getattr(res, "text", "") or "").strip()
            lang = _clean_lang(str(getattr(res, "lang", "") or ""))
            if target_lang != "auto" and text and (not lang or lang == "auto"):
                lang = target_lang
            emotion = _clean_tag(str(getattr(res, "emotion", "") or ""))
            event = _clean_tag(str(getattr(res, "event", "") or ""))
            if emotion in ("EMO_UNKNOWN", "UNKNOWN", ""):
                emotion = "NEUTRAL"
            if event in ("EVENT_UNKNOWN", "UNKNOWN", ""):
                event = "NONE"
            _send({
                "id": rid,
                "text": text,
                "lang": lang,
                "applied_lang": current_lang,
                "reconfig_ms": reconfig_ms,
                "lang_prob": 0.90 if (text and lang in NATIVE_LANGS) else 0.0,
                "emotion": emotion,
                "event": event,
                "asr_ms": asr_ms,
                "asr_engine": "sensevoice_small_int8_cpu",
            })
        except Exception as exc:
            _send({"id": rid, "error": f"sensevoice_err:{type(exc).__name__}:{exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
