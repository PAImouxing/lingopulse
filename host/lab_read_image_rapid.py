"""Round-7 P1-B Optional Fast Hybrid OCR Worker (PP-OCRv6 small Apache-2.0, CPU ONNX).

Strictly opt-in via config ocrEngine='ppocrv6_hybrid' (default remains Tesseract for rollback safety).
Speaks the EXACT same 4-byte LE length-prefixed JSON stdio protocol as host/lab_read_image.py.

Key engineering choices backed by r7-p1b-ocr-engine-compare.json & r7-p1b-ocr-fast-det.json:
  - Stage 1 (Fast First Block): det on max_edge=736 + geometry-prioritized original-crop rec
    (no forced 90° rotation since PP-OCRv6 handles vertical CJK natively!) -> P50 first block ~855ms.
  - Strict noise/no-text guard: rejects bare digits, copyrights, and isolated low-conf tokens (<0.85)
    -> 0/5 false positives on genuinely text-free controls.
  - All weights live strictly under models/rapidocr/ relative to APP_ROOT (or LINGOPULSE_OCR_MODELS_DIR).
"""
from __future__ import annotations

import base64
from collections import OrderedDict
import hashlib
import io
import json
import os
import re
import struct
import sys
import time
import zlib
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image

APP_ROOT = Path(os.environ.get("LINGOPULSE_HOME") or Path(__file__).resolve().parent.parent).resolve()
_ENV_OCR_DIR = (os.environ.get("LINGOPULSE_OCR_MODELS_DIR") or "").strip()
OCR_MODELS_DIR = (
    (Path(_ENV_OCR_DIR) if Path(_ENV_OCR_DIR).is_absolute() else (APP_ROOT / _ENV_OCR_DIR)).resolve()
    if _ENV_OCR_DIR
    else (APP_ROOT / "models" / "rapidocr")
)
R11_LLAMA_CUDA = APP_ROOT / "bin" / "llama"
BIN_DIR = APP_ROOT / "bin"
(APP_ROOT / "tmp").mkdir(parents=True, exist_ok=True)
os.environ["TEMP"] = str(APP_ROOT / "tmp")
os.environ["TMP"] = str(APP_ROOT / "tmp")
os.environ["NO_PROXY"] = "www.modelscope.cn,modelscope.cn,localhost,127.0.0.1"
os.environ["no_proxy"] = os.environ["NO_PROXY"]


def _ensure_cuda_dlls() -> None:
    """Expose optional local CUDA DLLs before importing ORT."""
    candidates = [R11_LLAMA_CUDA, APP_ROOT / "bin" / "llama-cuda", BIN_DIR]
    for nv_root in (APP_ROOT / ".venv" / "Lib" / "site-packages" / "nvidia", APP_ROOT / "vendor" / "nvidia"):
        if nv_root.exists():
            candidates += [p for p in nv_root.glob("*/bin") if p.is_dir()]
    cur_parts = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p]
    add_parts: list[str] = []
    for d in candidates:
        s = str(d)
        if os.path.isdir(s):
            try:
                os.add_dll_directory(s)
            except (OSError, AttributeError):
                pass
            if s not in cur_parts and s not in add_parts:
                add_parts.append(s)
    if add_parts:
        # Place R11 CUDA 13 + venv cuDNN ahead of existing PATH entries without reversing order.
        os.environ["PATH"] = os.pathsep.join(add_parts + cur_parts)


_ensure_cuda_dlls()

from rapidocr import EngineType, LangRec, ModelType, OCRVersion, RapidOCR  # noqa: E402

_ENG: RapidOCR | None = None
_ENG_DET_CUDA: RapidOCR | None = None
_ENG_CLS: RapidOCR | None = None
_ENG_KO: RapidOCR | None = None
_ENG_PROVIDER: str = "unknown"
_ENG_KO_PROVIDER: str = "unknown"
_TILE_CACHE: OrderedDict[str, dict[str, Any]] = OrderedDict()
_TILE_CACHE_MAX = 128
_DET_CACHE: OrderedDict[str, tuple[int, int, list[Any]]] = OrderedDict()
_DET_CACHE_MAX = 16


def _detect_actual_provider(eng: RapidOCR) -> str:
    try:
        for attr in ("text_det", "text_rec"):
            comp = getattr(eng, attr, None)
            sess_wrap = getattr(comp, "session", None)
            sess = getattr(sess_wrap, "session", None)
            if sess is not None and hasattr(sess, "get_providers"):
                provs = list(sess.get_providers())
                if provs:
                    return str(provs[0])
    except Exception:
        pass
    return "CPUExecutionProvider"


def _build_engine_with_fallback(base_params: dict[str, Any], prefer_cuda: bool) -> tuple[RapidOCR, str]:
    if prefer_cuda:
        cuda_params = {
            **base_params,
            "EngineConfig.onnxruntime.use_cuda": True,
            "EngineConfig.onnxruntime.cuda_ep_cfg.device_id": 0,
            "EngineConfig.onnxruntime.cuda_ep_cfg.arena_extend_strategy": "kSameAsRequested",
            "EngineConfig.onnxruntime.cuda_ep_cfg.cudnn_conv_algo_search": "DEFAULT",
            "EngineConfig.onnxruntime.cuda_ep_cfg.do_copy_in_default_stream": True,
        }
        try:
            eng = RapidOCR(params=cuda_params)
            _ = eng(np.full((64, 128, 3), 255, dtype=np.uint8))
            prov = _detect_actual_provider(eng)
            if prov == "CUDAExecutionProvider":
                return eng, prov
            # Driver initialized session on CPU anyway; rebuild clean CPU engine with tuned threads.
            del eng
        except Exception:
            pass
    cpu_params = {
        **base_params,
        "EngineConfig.onnxruntime.use_cuda": False,
        "EngineConfig.onnxruntime.intra_op_num_threads": 4,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "EngineConfig.onnxruntime.enable_cpu_mem_arena": False,
    }
    eng = RapidOCR(params=cpu_params)
    return eng, _detect_actual_provider(eng)


def _provider_mode() -> str:
    # R13: Default pure 'cpu' with lazy cls=False!
    # On GTX 1660 Ti, CUDA_DET fell back on 82 Conv ops -> 10.1s cold start & +312MB VRAM.
    # Pure CPU + lazy cls: 0 VRAM contention, ~129MB RSS, ~946ms warm 1-pass 5 lines.
    # Explicit DRAGON_OCR_PROVIDER=hybrid or cuda remains available if ever requested.
    mode = os.environ.get("DRAGON_OCR_PROVIDER", "cpu").strip().lower()
    if mode in ("hybrid",):
        return "hybrid"
    if mode in ("cuda", "gpu", "1", "true", "on"):
        return "cuda"
    return "cpu"


def _want_cuda() -> bool:
    return _provider_mode() in ("hybrid", "cuda")


def _get_cls_engine() -> RapidOCR | None:
    """Lazy-load cls orientation classifier ONLY when a crop scores < 0.70 confidence."""
    global _ENG_CLS
    if _ENG_CLS is None:
        try:
            _ENG_CLS, _ = _build_engine_with_fallback({
                "Global.model_root_dir": str(OCR_MODELS_DIR / "ppocrv6_small"),
                "Det.engine_type": EngineType.ONNXRUNTIME,
                "Det.ocr_version": OCRVersion.PPOCRV6,
                "Det.model_type": ModelType.SMALL,
                "Rec.engine_type": EngineType.ONNXRUNTIME,
                "Rec.ocr_version": OCRVersion.PPOCRV6,
                "Rec.model_type": ModelType.SMALL,
                "Global.use_det": False,
                "Global.use_cls": True,
                "Global.use_rec": True,
                "Global.max_side_len": 736,
            }, prefer_cuda=False)
        except Exception:
            _ENG_CLS = None
    return _ENG_CLS


def _get_engine(lang: str = "auto") -> tuple[RapidOCR, str, str]:
    global _ENG, _ENG_DET_CUDA, _ENG_KO, _ENG_PROVIDER, _ENG_KO_PROVIDER
    mode = _provider_mode()
    if str(lang or "").lower().startswith("ko"):
        if _ENG_KO is None and (OCR_MODELS_DIR / "ppocrv5_korean").exists():
            _ENG_KO, _ENG_KO_PROVIDER = _build_engine_with_fallback({
                "Global.model_root_dir": str(OCR_MODELS_DIR / "ppocrv5_korean"),
                "Det.engine_type": EngineType.ONNXRUNTIME,
                "Det.ocr_version": OCRVersion.PPOCRV5,
                "Det.model_type": ModelType.MOBILE,
                "Rec.engine_type": EngineType.ONNXRUNTIME,
                "Rec.ocr_version": OCRVersion.PPOCRV5,
                "Rec.lang_type": LangRec.KOREAN,
                "Rec.model_type": ModelType.MOBILE,
                "Global.use_cls": False,
                "Global.max_side_len": 960,
            }, prefer_cuda=(mode == "cuda"))
        if _ENG_KO is not None:
            return _ENG_KO, "ppocrv5_korean", _ENG_KO_PROVIDER
    if _ENG is None:
        base_v6 = {
            "Global.model_root_dir": str(OCR_MODELS_DIR / "ppocrv6_small"),
            "Det.engine_type": EngineType.ONNXRUNTIME,
            "Det.ocr_version": OCRVersion.PPOCRV6,
            "Det.model_type": ModelType.SMALL,
            "Det.limit_type": "max",
            "Det.limit_side_len": 736,
            "Rec.engine_type": EngineType.ONNXRUNTIME,
            "Rec.ocr_version": OCRVersion.PPOCRV6,
            "Rec.model_type": ModelType.SMALL,
            "Global.use_cls": False,
            "Global.max_side_len": 736,
        }
        if mode == "hybrid":
            # Build CPU engine for dynamic-shape REC/CLS (6.4x faster) and CUDA engine strictly for DET (2.5x faster).
            _ENG, _ = _build_engine_with_fallback(base_v6, prefer_cuda=False)
            try:
                det_eng, det_prov = _build_engine_with_fallback({**base_v6, "Global.use_cls": False, "Global.use_rec": False}, prefer_cuda=True)
                if det_prov == "CUDAExecutionProvider":
                    _ENG_DET_CUDA = det_eng
                    _ENG_PROVIDER = "CUDA_DET+CPU_REC"
                else:
                    _ENG_DET_CUDA = None
                    _ENG_PROVIDER = "CPUExecutionProvider"
            except Exception:
                _ENG_DET_CUDA = None
                _ENG_PROVIDER = "CPUExecutionProvider"
        else:
            _ENG, _ENG_PROVIDER = _build_engine_with_fallback(base_v6, prefer_cuda=(mode == "cuda"))
    return _ENG, "ppocrv6_small", _ENG_PROVIDER


_PRICE_MULT_UNIT_RE = re.compile(
    r"(?:[$€£¥฿₹₩]\s*\d+(?:[.,]\d+)?(?:\s*/\s*(?:mo|month|yr|year|wk|day|seat|user))?"
    r"|\d+(?:[.,]\d+)?\s*(?:%|(?:[x×]|GB|TB|MB|ms|Hz|k|K|M|B)\b)"
    r"|\b\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|JPY|THB|CNY|RMB)\b)",
    re.I,
)


def _is_subst_strict(txt: str, conf: float, has_neighbor_text: bool = True) -> bool:
    t = (txt or "").strip()
    if not t:
        return False
    low = t.lower()
    if any(k in low for k in ("copyright", "all rights reserved", "©", "getty", "shutterstock")):
        return False
    if _PRICE_MULT_UNIT_RE.search(t) and conf >= 0.78 and has_neighbor_text:
        return True
    letters = re.findall(r"[A-Za-z\u00c0-\u024f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]", t)
    words = re.findall(r"[A-Za-z\u00c0-\u024f]{2,}|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+", t)
    if len(letters) < 3:
        return False
    if len(words) <= 1 and len(letters) <= 5 and conf < 0.85:
        return False
    return conf >= 0.55


def _box_geom_priority(box: Any, w: int, h: int) -> float:
    xs = [float(pt[0]) for pt in box]
    ys = [float(pt[1]) for pt in box]
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    bw, bh = max(1.0, x1 - x0), max(1.0, y1 - y0)
    area_frac = (bw * bh) / float(max(1, w * h))
    in_corner = (y1 < h * 0.12 or y0 > h * 0.88) and (x1 < w * 0.25 or x0 > w * 0.75) and bh < h * 0.05
    sc = min(40.0, area_frac * 550.0) + min(20.0, max(bw, bh) / max(w, h) * 40.0)
    sc += 6.0 * (1.0 - y0 / float(max(1, h)))
    if in_corner:
        sc -= 25.0
    return sc


_YEAR_CONFUSABLE_RE = re.compile(r"\b(?:19|20)[DOIlOSB][0-9DOIlOSB]\b|\b(?:19|20)[0-9][DOIlOSB]\b")


def _has_suspicious_numeric(txt: str) -> bool:
    return bool(_YEAR_CONFUSABLE_RE.search(txt or ""))


def _find_vertical_whitespace_cuts(crop_rgb: np.ndarray, target_segments: int) -> list[int]:
    """Locate cleanest whitespace column valleys near equal spacing inside an ultra-wide text line."""
    h, w = crop_rgb.shape[:2]
    gray = crop_rgb.mean(axis=2)
    bg = float(np.median(gray))
    ink = (np.abs(gray - bg) > 28.0).sum(axis=0).astype(np.float32)
    cuts: list[int] = []
    for k in range(1, target_segments):
        center = int(round(w * k / target_segments))
        lo = max(24, int(center - w * 0.14))
        hi = min(w - 24, int(center + w * 0.14))
        if hi <= lo:
            continue
        window = ink[lo:hi]
        zero_idx = np.where(window == 0)[0]
        if len(zero_idx):
            # Prefer the midpoint of the widest contiguous pure-whitespace valley
            best_s = best_e = int(zero_idx[0])
            cur_s = cur_e = int(zero_idx[0])
            for z in zero_idx[1:]:
                zi = int(z)
                if zi == cur_e + 1:
                    cur_e = zi
                else:
                    if cur_e - cur_s > best_e - best_s:
                        best_s, best_e = cur_s, cur_e
                    cur_s = cur_e = zi
            if cur_e - cur_s > best_e - best_s:
                best_s, best_e = cur_s, cur_e
            cut_x = lo + (best_s + best_e) // 2
        else:
            cut_x = lo + int(np.argmin(window))
        if not cuts or cut_x - cuts[-1] >= 48:
            cuts.append(cut_x)
    return cuts


def _rec_crop_with_wide_split(eng: RapidOCR, crop_pil: Image.Image) -> tuple[str, float, bool, int]:
    """Recognize a line crop; automatically split genuinely ultra-wide headers (bw>=600, aspect > 22:1)
    at whitespace valleys so PP-OCRv6_rec_small does not horizontally squash digits (e.g. 2000/2008 -> 200/20D8).
    Round-9 P0-C opt: skip 0/180 cls pass by default on upright lines, retrying with cls ONLY when conf < 0.70."""
    bw, bh = crop_pil.size
    aspect = bw / float(max(1, bh))

    def _rec_single(im: Image.Image) -> tuple[str, float]:
        arr_im = np.array(im)
        out = eng(arr_im, use_det=False, use_cls=False, use_rec=True)
        txts = out.txts if getattr(out, "txts", None) is not None else []
        scores = out.scores if getattr(out, "scores", None) is not None else []
        tx, sc = (str(txts[0]).strip(), float(scores[0])) if (txts and scores) else ("", 0.0)
        # 仅在确实竖排或极低置信度时懒加载 cls，避免普通小字触发整套 cls 拖慢 1-2s
        if (not tx) or (sc < 0.45 and bh > bw * 1.4):
            cls_eng = _get_cls_engine()
            if cls_eng is not None:
                out_cls = cls_eng(arr_im, use_det=False, use_cls=True, use_rec=True)
                t2 = out_cls.txts if getattr(out_cls, "txts", None) is not None else []
                s2 = out_cls.scores if getattr(out_cls, "scores", None) is not None else []
                if t2 and s2 and float(s2[0]) > sc:
                    tx, sc = str(t2[0]).strip(), float(s2[0])
        return tx, sc

    # Only split genuinely ultra-wide lines (e.g. 1023x31 chart banners, aspect > 22)
    # where PP-OCRv6_rec_small horizontally squashes digits; ordinary 14-21:1 prose/chat lines stay fast!
    if bw >= 600 and aspect > 22.0:
        n_segs = min(5, max(2, int(round(aspect / 11.0))))
        arr = np.array(crop_pil)
        cuts = _find_vertical_whitespace_cuts(arr, n_segs)
        if cuts:
            xs = [0] + cuts + [bw]
            parts: list[str] = []
            confs: list[float] = []
            for a, b in zip(xs[:-1], xs[1:]):
                if b - a < 10:
                    continue
                seg_im = crop_pil.crop((max(0, a - 2), 0, min(bw, b + 2), bh))
                # Upscale very thin lines slightly for sharper digit recognition
                if bh < 34:
                    seg_im = seg_im.resize((max(1, int(seg_im.width * 1.5)), max(1, int(seg_im.height * 1.5))), Image.Resampling.BICUBIC)
                tx, sc = _rec_single(seg_im)
                if tx:
                    parts.append(tx)
                    confs.append(sc)
            if parts:
                joined = re.sub(r"\s+", " ", " ".join(parts)).strip()
                avg_conf = sum(confs) / len(confs)
                return joined, avg_conf, _has_suspicious_numeric(joined), len(cuts) + 1

    tx, sc = _rec_single(crop_pil)
    if tx and _has_suspicious_numeric(tx) and bw >= 120:
        # Retry once at 2x scale if digits got confused with letters (do NOT fabricate digits!)
        up = crop_pil.resize((bw * 2, bh * 2), Image.Resampling.BICUBIC)
        tx2, sc2 = _rec_single(up)
        if tx2 and not _has_suspicious_numeric(tx2) and sc2 >= sc - 0.05:
            return tx2, sc2, False, 1
        return tx, sc, True, 1
    return tx, sc, _has_suspicious_numeric(tx), 1


def compute_exact_region_signature(
    payload_bytes: bytes,
    w: int,
    h: int,
    det_edge: int,
    stage_offset: int,
    max_boxes: int,
    req_lang: str,
    mode_tag: str = "rgb",
    content_hash: str | None = None,
) -> str:
    """Lossless byte-exact region cache signature (preserves single-pixel digit/decimal/small-text diffs)."""
    digest = content_hash if content_hash is not None else hashlib.sha256(payload_bytes).hexdigest()
    return f"{mode_tag}:{w}x{h}:{det_edge}:{stage_offset}:{max_boxes}:{req_lang}:{digest}"


def scan_tile(r: dict[str, Any]) -> dict[str, Any]:
    t_total0 = time.perf_counter()
    det_edge = int(r.get("detMaxEdge") or 640)
    max_boxes = int(r.get("maxBoxes") or 36)
    stage_offset = max(0, int(r.get("stageOffset") or 0))
    req_lang = str(r.get("lang") or "auto")
    no_cache = bool(r.get("noCache"))
    if isinstance(r.get("jpg"), str) and r["jpg"]:
        # Round-11 fast native color path: decode original RGB directly without destructive grayscale/invert!
        img_bytes = base64.b64decode(r["jpg"], validate=True)
        if len(img_bytes) > 8_000_000:
            raise ValueError("jpg_too_large")
        rgb = Image.open(io.BytesIO(img_bytes)).convert("RGB")
        w, h = rgb.size
        if not (1 <= w <= 5400 and 1 <= h <= 4800 and w * h <= 6_400_000):
            raise ValueError("invalid_tile_dims")
        payload_for_hash = img_bytes
        mode_tag = "rgb"
    else:
        w, h = int(r["w"]), int(r["h"])
        if not (1 <= w <= 5400 and 1 <= h <= 4800 and w * h <= 6_400_000):
            raise ValueError("invalid_tile_dims")
        raw = zlib.decompressobj().decompress(base64.b64decode(r["z"], validate=True), w * h + 1)
        if len(raw) != w * h:
            raise ValueError("tile_size_mismatch")
        rgb = Image.frombytes("L", (w, h), raw).convert("RGB")
        payload_for_hash = raw
        mode_tag = "gray"
    content_hash = hashlib.sha256(payload_for_hash).hexdigest()
    cache_key = compute_exact_region_signature(
        payload_for_hash, w, h, det_edge, stage_offset, max_boxes, req_lang,
        mode_tag=mode_tag, content_hash=content_hash,
    )
    if not no_cache and cache_key in _TILE_CACHE:
        _TILE_CACHE.move_to_end(cache_key)
        hit = dict(_TILE_CACHE[cache_key])
        hit["cache_hit"] = True
        hit["timings"] = {
            "det_ms": 0.0,
            "rec_ms": 0.0,
            "total_ms": round((time.perf_counter() - t_total0) * 1000.0, 1),
            "wide_splits": int((hit.get("timings") or {}).get("wide_splits", 0)),
        }
        return hit

    if max(w, h) > det_edge:
        det_im = rgb.copy()
        det_im.thumbnail((det_edge, det_edge))
    else:
        det_im = rgb
    dw, dh = det_im.size
    sx, sy = w / float(dw), h / float(dh)

    eng, eng_name, eng_provider = _get_engine(req_lang)
    det_cache_key = f"{mode_tag}:{w}x{h}:{det_edge}:{eng_name}:{content_hash}"
    t_det0 = time.perf_counter()
    if not no_cache and det_cache_key in _DET_CACHE:
        _DET_CACHE.move_to_end(det_cache_key)
        dw, dh, ordered = _DET_CACHE[det_cache_key]
        sx, sy = w / float(dw), h / float(dh)
        det_ms = 0.0
    else:
        det_eng = _ENG_DET_CUDA if (eng_name == "ppocrv6_small" and _ENG_DET_CUDA is not None) else eng
        det_out = det_eng(np.array(det_im), use_det=True, use_cls=False, use_rec=False)
        det_ms = round((time.perf_counter() - t_det0) * 1000.0, 1)
        boxes = det_out.boxes if getattr(det_out, "boxes", None) is not None else []
        ordered = sorted(boxes, key=lambda b: _box_geom_priority(b, dw, dh), reverse=True)
        _DET_CACHE[det_cache_key] = (dw, dh, ordered)
        _DET_CACHE.move_to_end(det_cache_key)
        while len(_DET_CACHE) > _DET_CACHE_MAX:
            _DET_CACHE.popitem(last=False)

    raw_candidates: list[dict[str, Any]] = []
    subst_text_boxes = 0
    wide_splits = 0
    t_rec0 = time.perf_counter()
    # Round-11: when Stage-1 requests maxBoxes=1, allow probing up to 4 top boxes until 1 valid line is found
    # so a single icon/noise box never causes an empty Stage-1 return while preserving ~650ms first-paint speed!
    seek_first_valid = (stage_offset == 0 and max_boxes == 1)
    scan_limit = min(len(ordered), stage_offset + (4 if seek_first_valid else max_boxes))
    has_neighbor_global = len(ordered) >= 2 or stage_offset > 0
    consumed = 0
    for idx in range(stage_offset, scan_limit):
        b = ordered[idx]
        consumed = idx - stage_offset + 1
        xs = [pt[0] * sx for pt in b]
        ys = [pt[1] * sy for pt in b]
        x0, y0 = max(0, int(min(xs)) - 4), max(0, int(min(ys)) - 4)
        x1, y1 = min(w, int(max(xs)) + 4), min(h, int(max(ys)) + 4)
        bw_c, bh_c = x1 - x0, y1 - y0
        if bw_c < 8 or bh_c < 8 or (bw_c * bh_c < 140 and max(bw_c, bh_c) < 22):
            continue
        crop_pil = rgb.crop((x0, y0, x1, y1))
        tx, sc, num_uncertain, seg_cnt = _rec_crop_with_wide_split(eng, crop_pil)
        if seg_cnt > 1:
            wide_splits += 1
        if not tx:
            continue
        if len(re.findall(r"[A-Za-z\u00c0-\u024f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]", tx)) >= 3 and sc >= 0.55:
            subst_text_boxes += 1
        cand = {
            "tx": tx, "sc": sc, "num_uncertain": num_uncertain,
            "priority": round(_box_geom_priority(b, dw, dh), 1),
            "bbox": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
        }
        raw_candidates.append(cand)
        if seek_first_valid and _is_subst_strict(tx, sc, has_neighbor_text=has_neighbor_global):
            break
    has_neighbor = subst_text_boxes >= 2 or stage_offset > 0 or (seek_first_valid and has_neighbor_global)
    lines: list[dict[str, Any]] = []
    for c in raw_candidates:
        if not _is_subst_strict(c["tx"], c["sc"], has_neighbor_text=has_neighbor):
            continue
        line_obj: dict[str, Any] = {
            "text": c["tx"],
            "confidence": round(c["sc"] * 100.0, 1),
            "priority": c["priority"],
            "bbox": c["bbox"],
            "words": [{"text": c["tx"], "confidence": round(c["sc"] * 100.0, 1), "bbox": c["bbox"]}],
        }
        if c["num_uncertain"]:
            line_obj["numeric_uncertain"] = True
        lines.append(line_obj)
    rec_ms = round((time.perf_counter() - t_rec0) * 1000.0, 1)
    total_ms = round((time.perf_counter() - t_total0) * 1000.0, 1)
    next_offset = stage_offset + max(consumed, max_boxes)

    res = {
        "blocks": [{"paragraphs": [{"lines": lines}] if lines else []}],
        "detected_lang": "ko_ppocrv5" if eng_name == "ppocrv5_korean" else "multi_ppocrv6",
        "score": round(max((l["confidence"] for l in lines), default=0.0), 1),
        "eff_score": round(max((l["confidence"] for l in lines), default=0.0), 1),
        "variant": f"{eng_name}_det{det_edge}_max",
        "provider": eng_provider,
        "total_detected_boxes": len(ordered),
        "next_stage_offset": next_offset,
        "has_more_boxes": next_offset < min(len(ordered), 36),
        "zoom_retried": 0,
        "is_dense_table": False,
        "cache_hit": False,
        "timings": {
            "det_ms": det_ms,
            "rec_ms": rec_ms,
            "total_ms": total_ms,
            "wide_splits": wide_splits,
        },
    }
    if not no_cache:
        _TILE_CACHE[cache_key] = res
        _TILE_CACHE.move_to_end(cache_key)
        while len(_TILE_CACHE) > _TILE_CACHE_MAX:
            _TILE_CACHE.popitem(last=False)
    return res


def _emit(d: dict[str, Any]) -> None:
    data = json.dumps(d, ensure_ascii=False).encode("utf-8")
    if len(data) > 950_000:
        data = json.dumps({"reqId": d.get("reqId"), "fallback": True, "reason": "ocr_resp_too_large"}).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def main() -> None:
    _get_engine()
    while True:
        head = sys.stdin.buffer.read(4)
        if len(head) != 4:
            break
        n = struct.unpack("<I", head)[0]
        if not (1 < n <= 10_000_000):
            break
        req_id = None
        try:
            m = json.loads(sys.stdin.buffer.read(n).decode("utf-8"))
            req_id = m.get("reqId")
            tiles = m.get("tiles") or []
            if not (0 < len(tiles) <= 32):
                raise ValueError("invalid_tile_count")
            results = [scan_tile(t) for t in tiles]
            _emit({"reqId": req_id, "results": results, "engine": "ppocrv6_small_hybrid", "provider": _ENG_PROVIDER})
        except Exception as exc:
            _emit({"reqId": req_id, "fallback": True, "reason": type(exc).__name__})


if __name__ == "__main__":
    main()
