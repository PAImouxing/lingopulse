"""Isolated CT2 Faster-Whisper worker subprocess for Dragon Lab (R11).

Running Faster-Whisper Turbo inside a dedicated child process lets
SharedModelHub.unload_heavy(("ct2",)) truly terminate() the process so the OS
and CUDA driver immediately reclaim ~1.2-1.5 GB of VRAM on idle!

Protocol: 4-byte little-endian length-prefixed UTF-8 JSON over stdin/stdout.
  - On ready: {"ready": true, "pid": int, "cold_start_ms": float, "model_dir": str, "compute_type": str}
  - Request:  {"id": int, "op": "transcribe", "audio_i16_b64": str, "lang": str|null, "prompt": str|null, "no_speech_threshold": float}
              or {"op": "shutdown"}
  - Response: {"id": int, "text": str, "lang": str, "lang_prob": float, "asr_ms": float}
              or {"id": int, "error": str}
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

import numpy as np

APP_ROOT = Path(os.environ.get("LINGOPULSE_HOME") or Path(__file__).resolve().parent.parent).resolve()
BIN_DIR = APP_ROOT / "bin"


def ensure_cuda_dlls() -> None:
    candidates = [APP_ROOT / "bin" / "llama", APP_ROOT / "bin" / "llama-cuda", BIN_DIR]
    for nv_root in (APP_ROOT / ".venv" / "Lib" / "site-packages" / "nvidia", APP_ROOT / "vendor" / "nvidia"):
        if nv_root.exists():
            candidates = [p for p in nv_root.glob("*/bin") if p.is_dir()] + candidates
    for d in candidates:
        s = str(d)
        if os.path.isdir(s):
            try:
                os.add_dll_directory(s)
            except (OSError, AttributeError):
                pass
            if s not in os.environ.get("PATH", ""):
                os.environ["PATH"] = s + os.pathsep + os.environ.get("PATH", "")


def _read_msg(stream) -> dict | None:
    head = stream.read(4)
    if len(head) != 4:
        return None
    n = struct.unpack("<I", head)[0]
    if n < 2 or n > 16 * 1024 * 1024:
        return None
    body = stream.read(n)
    if len(body) != n:
        return None
    return json.loads(body.decode("utf-8"))


def _write_msg(stream, obj: dict) -> None:
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    stream.write(struct.pack("<I", len(raw)) + raw)
    stream.flush()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", default=str(APP_ROOT / "models" / "whisper-turbo-ct2"))
    parser.add_argument("--device", default="auto")
    parser.add_argument("--compute-type", default="auto")
    args = parser.parse_args()
    model_dir_path = Path(args.model_dir)
    if not model_dir_path.is_absolute():
        model_dir_path = (APP_ROOT / model_dir_path).resolve()
    args.model_dir = str(model_dir_path)

    req_dev = str(args.device or "auto").strip().lower()
    req_ct = str(args.compute_type or "auto").strip().lower()
    t_dll = time.perf_counter()
    if req_dev in ("auto", "cuda"):
        ensure_cuda_dlls()
    dll_setup_ms = round((time.perf_counter() - t_dll) * 1000.0, 1)

    t_imp = time.perf_counter()
    from faster_whisper import WhisperModel
    import_fw_ms = round((time.perf_counter() - t_imp) * 1000.0, 1)

    def _resolve_device() -> tuple[str, str]:
        if req_dev == "cpu":
            return "cpu", ("int8" if req_ct in ("", "auto", "int8_float32", "float16") else req_ct)
        if req_dev == "cuda":
            return "cuda", ("int8_float32" if req_ct in ("", "auto") else req_ct)
        try:
            import ctranslate2
            if ctranslate2.get_cuda_device_count() > 0:
                return "cuda", ("int8_float32" if req_ct in ("", "auto") else req_ct)
        except Exception:
            pass
        return "cpu", ("int8" if req_ct in ("", "auto", "int8_float32", "float16") else req_ct)

    device, compute_type = _resolve_device()
    sin = sys.stdin.buffer
    sout = sys.stdout.buffer

    t0 = time.perf_counter()
    try:
        model = WhisperModel(args.model_dir, device=device, compute_type=compute_type)
    except Exception:
        if req_dev != "auto" or device == "cpu":
            raise
        device, compute_type = "cpu", "int8"
        model = WhisperModel(args.model_dir, device=device, compute_type=compute_type)
    args.compute_type = compute_type
    model_load_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    t_w = time.perf_counter()
    segs, _ = model.transcribe(
        np.zeros(16000, dtype=np.float32),
        language="en",
        beam_size=1,
        vad_filter=False,
    )
    list(segs)
    cuda_first_infer_ms = round((time.perf_counter() - t_w) * 1000.0, 1)
    cold_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    ready_total_ms = round(dll_setup_ms + import_fw_ms + model_load_ms + cuda_first_infer_ms, 1)
    _write_msg(
        sout,
        {
            "ready": True,
            "pid": os.getpid(),
            "cold_start_ms": cold_ms,
            "cold_stages_ms": {
                "dll_setup_ms": dll_setup_ms,
                "import_fw_ms": import_fw_ms,
                "model_load_ms": model_load_ms,
                "cuda_first_infer_ms": cuda_first_infer_ms,
                "ready_total_ms": ready_total_ms,
            },
            "model_dir": args.model_dir,
            "device": device,
            "compute_type": args.compute_type,
        },
    )

    while True:
        msg = _read_msg(sin)
        if msg is None or msg.get("op") == "shutdown":
            break
        rid = msg.get("id")
        try:
            if "audio_f32_b64" in msg:
                audio = np.frombuffer(base64.b64decode(msg["audio_f32_b64"]), dtype="<f4").copy()
            elif "audio_i16_b64" in msg:
                audio = np.frombuffer(base64.b64decode(msg["audio_i16_b64"]), dtype="<i2").astype(np.float32) / 32768.0
            else:
                _write_msg(sout, {"id": rid, "error": "missing_audio"})
                continue
            lang_arg = msg.get("lang") or None
            prompt_arg = msg.get("prompt") or None
            nst = float(msg.get("no_speech_threshold", 0.6))
            crt = float(msg.get("compression_ratio_threshold", 2.2))
            lpt = float(msg.get("log_prob_threshold", -1.0))
            ti = time.perf_counter()
            segs_iter, info = model.transcribe(
                audio,
                language=lang_arg,
                beam_size=1,
                vad_filter=False,
                condition_on_previous_text=False,
                initial_prompt=prompt_arg,
                no_speech_threshold=nst,
                compression_ratio_threshold=crt,
                log_prob_threshold=lpt,
            )
            segs = list(segs_iter)
            asr_ms = round((time.perf_counter() - ti) * 1000.0, 1)
            # Filter noisy low-probability hallucinated segments
            clean_segs = [
                s for s in segs
                if not (getattr(s, "no_speech_prob", 0.0) > 0.6 and getattr(s, "avg_logprob", 0.0) < -1.0)
                and not (getattr(s, "compression_ratio", 0.0) > 2.4)
            ]
            text = "".join(s.text for s in clean_segs).strip()
            det_lang = getattr(info, "language", lang_arg or "en")
            lang_prob = float(getattr(info, "language_probability", 1.0) or 0.0)
            avg_logprob = round(sum(float(getattr(s, "avg_logprob", 0.0)) for s in clean_segs) / len(clean_segs), 3) if clean_segs else -2.0
            _write_msg(
                sout,
                {
                    "id": rid,
                    "text": text,
                    "lang": det_lang,
                    "lang_prob": round(lang_prob, 3),
                    "avg_logprob": avg_logprob,
                    "asr_ms": asr_ms,
                },
            )
        except Exception as exc:
            _write_msg(sout, {"id": rid, "error": f"{type(exc).__name__}: {exc}"})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
