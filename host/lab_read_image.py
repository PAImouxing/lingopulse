"""LingoPulse legacy Tesseract OCR worker (opt-in fallback only, strictly self-contained).

Zero dependencies on external/legacy development directories. Resolves tessdata solely
relative to LingoPulse APP_ROOT or LINGOPULSE_TESSDATA_DIR and imports tesserocr only
from the active standalone environment.

Features:
- Fast downsampled script probe (<=640px) before full-resolution OCR
- Script sanity scoring penalizing fragmented single-char Thai/CJK noise
- Adaptive dark-background bright-text inversion
- Time-budgeted selective 2x local upscale retry
- Request-ID echo (reqId) & strictly local operation
"""
from __future__ import annotations

import base64
import concurrent.futures
import json
import os
import re
import struct
import sys
import threading
import time
import zlib
from pathlib import Path
from typing import Any

os.environ["OMP_THREAD_LIMIT"] = "1"
APP_ROOT = Path(__file__).resolve().parent.parent
_ENV_TESSDATA = os.environ.get("LINGOPULSE_TESSDATA_DIR", "").strip()
_CANDIDATE_TESSDIRS = [
    Path(_ENV_TESSDATA) if _ENV_TESSDATA else None,
    APP_ROOT / "models" / "ocr-tessdata",
    APP_ROOT / "tmp" / "ocr-tessdata",
]
_TESS_DIR_PATH = next(
    (p for p in _CANDIDATE_TESSDIRS if p is not None and (p / "eng.traineddata").exists()),
    None,
)
if _TESS_DIR_PATH is None:
    raise RuntimeError("legacy_tesseract_unavailable: standalone tessdata not found under APP_ROOT")

try:
    from tesserocr import PSM, RIL, PyTessBaseAPI  # type: ignore
except ImportError as exc:
    raise RuntimeError("legacy_tesseract_unavailable: tesserocr not installed in standalone environment") from exc

SUPPORTED_LANGS = frozenset({
    "eng", "jpn", "kor", "spa", "fra", "deu", "rus", "por",
    "ita", "ind", "vie", "tha", "ara", "tur", "nld", "pol",
})
_TESS_DIR = str(_TESS_DIR_PATH)
# Windows Tesseract C++ fopen fails on non-ASCII absolute paths; chdir once and pass relative "."
os.chdir(_TESS_DIR)
_TESS_REL = "."

_tls = threading.local()


def _get_api(lang: str) -> PyTessBaseAPI:
    code = lang if lang in SUPPORTED_LANGS else "eng"
    if not (Path(_TESS_REL) / f"{code}.traineddata").exists():
        code = "eng"
    apis: dict[str, PyTessBaseAPI] | None = getattr(_tls, "apis", None)
    if apis is None:
        apis = {}
        _tls.apis = apis
    api = apis.get(code)
    if api is None:
        if len(apis) >= 5:
            old_k = next(iter(apis))
            try:
                apis.pop(old_k).End()
            except Exception:
                pass
        api = PyTessBaseAPI(path=_TESS_REL, lang=code)
        apis[code] = api
    return api


def _luminance_stats(gray: bytes) -> tuple[float, int, int]:
    """Subsampled fast mean + P5 + P95 luminance in <2ms."""
    n = len(gray)
    step = max(1, n // 4096)
    hist = [0] * 256
    total = 0
    s = 0
    for i in range(0, n, step):
        v = gray[i]
        hist[v] += 1
        s += v
        total += 1
    mean = s / max(1, total)
    p5_tgt = int(total * 0.05)
    p95_tgt = int(total * 0.95)
    acc = 0
    p5 = 0
    p95 = 255
    got5 = False
    for v in range(256):
        acc += hist[v]
        if not got5 and acc >= p5_tgt:
            p5 = v
            got5 = True
        if acc >= p95_tgt:
            p95 = v
            break
    return mean, p5, p95


def _stretch_contrast(gray: bytes, lo: int, hi: int, invert: bool = False) -> bytes:
    span = max(20, hi - lo)
    lut = bytearray(256)
    for v in range(256):
        nv = int((v - lo) * 255.0 / span)
        if nv < 0:
            nv = 0
        elif nv > 255:
            nv = 255
        lut[v] = (255 - nv) if invert else nv
    return gray.translate(lut)


def _downsample_gray(gray: bytes, w: int, h: int, max_edge: int = 640) -> tuple[bytes, int, int]:
    """Fast pure-bytes nearest/stride downsample for sub-100ms script probing."""
    longest = max(w, h)
    if longest <= max_edge:
        return gray, w, h
    scale = max_edge / float(longest)
    nw = max(32, int(w * scale))
    nh = max(32, int(h * scale))
    out = bytearray(nw * nh)
    x_map = [min(w - 1, int(x / scale)) for x in range(nw)]
    for y in range(nh):
        sy = min(h - 1, int(y / scale)) * w
        dy = y * nw
        for x in range(nw):
            out[dy + x] = gray[sy + x_map[x]]
    return bytes(out), nw, nh


def _crop_and_upscale_2x(gray: bytes, w: int, h: int, x0: int, y0: int, x1: int, y1: int, pad: int = 8) -> tuple[bytes, int, int]:
    cx0 = max(0, x0 - 6)
    cy0 = max(0, y0 - 4)
    cx1 = min(w, x1 + 6)
    cy1 = min(h, y1 + 4)
    cw = max(1, cx1 - cx0)
    ch = max(1, cy1 - cy0)
    bg = 255
    nw = cw * 2 + pad * 2
    nh = ch * 2 + pad * 2
    out = bytearray([bg]) * (nw * nh)
    for y in range(ch):
        src_row = (cy0 + y) * w
        d_row0 = (pad + y * 2) * nw + pad
        d_row1 = d_row0 + nw
        for x in range(cw):
            v = gray[src_row + cx0 + x]
            dx = x * 2
            out[d_row0 + dx] = v
            out[d_row0 + dx + 1] = v
            out[d_row1 + dx] = v
            out[d_row1 + dx + 1] = v
    return bytes(out), nw, nh


def _split_wide_gap_words(words: list[dict[str, Any]], gap_ratio: float = 2.2) -> list[list[dict[str, Any]]]:
    """Split a single Tesseract TEXTLINE when adjacent words have a wide horizontal column gap
    (e.g. Round-5 IB-02 Japanese station sign bottom row 'Heiwajima       Umeyashiki')."""
    if len(words) <= 1:
        return [words] if words else []
    ordered = sorted(words, key=lambda w: w["bbox"]["x0"])
    groups: list[list[dict[str, Any]]] = [[ordered[0]]]
    for w in ordered[1:]:
        prev = groups[-1][-1]
        lh = max(8, max(prev["bbox"]["y1"] - prev["bbox"]["y0"], w["bbox"]["y1"] - w["bbox"]["y0"]))
        gap = w["bbox"]["x0"] - prev["bbox"]["x1"]
        if gap > max(32, lh * gap_ratio):
            groups.append([w])
        else:
            groups[-1].append(w)
    return groups


def _run_pass(api: PyTessBaseAPI, gray: bytes, w: int, h: int, psm: int) -> tuple[list[dict[str, Any]], float]:
    api.SetPageSegMode(psm)
    api.SetImageBytes(gray, w, h, 1, w)
    api.Recognize()
    it = api.GetIterator()
    paragraphs: list[dict[str, Any]] = []
    w_sum = 0.0
    len_sum = 0
    # Single-pass RIL.WORD traversal (tesserocr PyResultIterator has no Clone() method!)
    if it and not it.Empty(RIL.WORD):
        cur_para: dict[str, Any] | None = None
        cur_line_meta: tuple[str, Any, float] | None = None
        cur_words: list[dict[str, Any]] = []

        def _flush_line() -> None:
            nonlocal w_sum, len_sum, cur_line_meta, cur_words
            if not cur_para or not cur_line_meta:
                cur_line_meta = None
                cur_words = []
                return
            text, box, conf = cur_line_meta
            if box and text:
                word_groups = _split_wide_gap_words(cur_words) if len(cur_words) >= 2 else []
                if len(word_groups) >= 2:
                    for grp in word_groups:
                        g_txt = " ".join(x["text"] for x in grp).strip()
                        if not g_txt:
                            continue
                        g_conf = sum(x["confidence"] for x in grp) / len(grp)
                        g_box = {
                            "x0": min(x["bbox"]["x0"] for x in grp),
                            "y0": min(x["bbox"]["y0"] for x in grp),
                            "x1": max(x["bbox"]["x1"] for x in grp),
                            "y1": max(x["bbox"]["y1"] for x in grp),
                        }
                        cur_para["lines"].append({
                            "text": g_txt,
                            "confidence": round(g_conf, 1),
                            "bbox": g_box,
                            "words": grp,
                        })
                else:
                    cur_para["lines"].append({
                        "text": text,
                        "confidence": round(conf, 1),
                        "bbox": dict(zip(("x0", "y0", "x1", "y1"), box)),
                        "words": cur_words,
                    })
                clen = len(re.sub(r"\s+", "", text))
                if clen > 0:
                    w_sum += conf * clen
                    len_sum += clen
            cur_line_meta = None
            cur_words = []

        while True:
            if cur_para is None or it.IsAtBeginningOf(RIL.PARA):
                _flush_line()
                cur_para = {"lines": []}
                paragraphs.append(cur_para)
            if cur_line_meta is None or it.IsAtBeginningOf(RIL.TEXTLINE):
                _flush_line()
                ltxt = (it.GetUTF8Text(RIL.TEXTLINE) or "").strip()
                lbox = it.BoundingBox(RIL.TEXTLINE)
                lconf = float(it.Confidence(RIL.TEXTLINE))
                cur_line_meta = (ltxt, lbox, lconf)
            wtxt = (it.GetUTF8Text(RIL.WORD) or "").strip()
            wbox = it.BoundingBox(RIL.WORD)
            wconf = float(it.Confidence(RIL.WORD))
            if wtxt and wbox:
                cur_words.append({
                    "text": wtxt,
                    "confidence": round(wconf, 1),
                    "bbox": dict(zip(("x0", "y0", "x1", "y1"), wbox)),
                })
            if it.IsAtFinalElement(RIL.TEXTLINE, RIL.WORD):
                _flush_line()
            if not it.Next(RIL.WORD):
                break
        _flush_line()
    api.Clear()
    score = (w_sum / len_sum) if len_sum > 0 else 0.0
    return paragraphs, score


def _script_sanity_multiplier(lang: str, paragraphs: list[dict[str, Any]]) -> float:
    """Strongly penalize fragmented garbage outputs (especially Thai/CJK hallucinated on Latin/noise)."""
    all_lines = [l["text"] for p in paragraphs for l in p["lines"] if l["confidence"] >= 35]
    if not all_lines:
        return 0.0
    joined = " ".join(all_lines)
    non_space = re.sub(r"\s+", "", joined)
    if len(non_space) < 2:
        return 0.1

    if lang == "tha":
        thai_runs = re.findall(r"[\u0e00-\u0e7f]+", joined)
        thai_chars = sum(len(r) for r in thai_runs)
        if thai_chars < 4:
            return 0.08
        # Genuine Thai words are continuous runs (>=4 chars) without spaces between single letters!
        avg_run = thai_chars / max(1, len(thai_runs))
        long_runs = sum(1 for r in thai_runs if len(r) >= 4)
        if avg_run < 2.6 or long_runs == 0:
            return 0.12
        # Penalize excessive stray punctuation/digits mixed into short Thai fragments
        punct_ratio = len(re.findall(r"[^\u0e00-\u0e7fA-Za-z0-9\s]", joined)) / max(1, len(non_space))
        if punct_ratio > 0.30:
            return 0.25
        return 1.0

    if lang == "jpn":
        jp_runs = re.findall(r"[\u3040-\u30ff\u4e00-\u9fff]+", joined)
        jp_chars = sum(len(r) for r in jp_runs)
        if jp_chars < 3:
            return 0.15
        avg_run = jp_chars / max(1, len(jp_runs))
        if avg_run < 2.0 and jp_chars < 6:
            return 0.25
        return 1.0

    if lang == "kor":
        ko_runs = re.findall(r"[\uac00-\ud7af]+", joined)
        ko_chars = sum(len(r) for r in ko_runs)
        if ko_chars < 3:
            return 0.15
        return 1.0

    if lang == "rus":
        ru_runs = re.findall(r"[А-Яа-яЁё]+", joined)
        ru_chars = sum(len(r) for r in ru_runs)
        if ru_chars < 4 or max((len(r) for r in ru_runs), default=0) < 3:
            return 0.15
        return 1.0

    if lang == "ara":
        ar_runs = re.findall(r"[\u0600-\u06ff]+", joined)
        if sum(len(r) for r in ar_runs) < 4:
            return 0.15
        return 1.0

    # Latin scripts (eng, spa, fra, deu, por, ita, ind, vie, tur, nld, pol)
    words = re.findall(r"[A-Za-z\u00c0-\u024f]{2,}", joined)
    real_words = [w for w in words if len(w) >= 3]
    if not words:
        return 0.2
    alpha_chars = sum(len(w) for w in words)
    ratio = alpha_chars / max(1, len(non_space))
    if ratio < 0.32 and len(real_words) < 2:
        return 0.35
    return 1.0 if len(real_words) >= 2 else 0.72


def _effective_score(paragraphs: list[dict[str, Any]], raw_score: float, lang: str = "eng") -> float:
    good_lines = [l for p in paragraphs for l in p["lines"] if l["confidence"] >= 42]
    chars = sum(len(re.sub(r"[\s\W_]+", "", l["text"])) for l in good_lines)
    if chars == 0:
        return 0.0
    base = raw_score * min(1.0, chars / 6.0)
    return base * _script_sanity_multiplier(lang, paragraphs)


def _table_word_rows(api: PyTessBaseAPI, gray: bytes, w: int, h: int) -> list[dict[str, Any]]:
    api.SetPageSegMode(PSM.AUTO)
    api.SetImageBytes(gray, w, h, 1, w)
    api.Recognize()
    it = api.GetIterator()
    rows: list[dict[str, Any]] = []
    if it and not it.Empty(RIL.WORD):
        while True:
            box = it.BoundingBox(RIL.WORD)
            if box:
                x, y, right, bottom = box
                word = (it.GetUTF8Text(RIL.WORD) or "").strip()
                if word:
                    if not rows or it.IsAtBeginningOf(RIL.TEXTLINE) or x - rows[-1]["bbox"]["x1"] > max(12, (bottom - y) * 1.35):
                        rows.append({"text": word, "confidence": round(float(it.Confidence(RIL.WORD)), 1), "bbox": {"x0": x, "y0": y, "x1": right, "y1": bottom}})
                    else:
                        row = rows[-1]
                        row["text"] += " " + word
                        row["confidence"] = round(min(row["confidence"], float(it.Confidence(RIL.WORD))), 1)
                        b = row["bbox"]
                        b.update(x1=right, y0=min(b["y0"], y), y1=max(b["y1"], bottom))
            if not it.Next(RIL.WORD):
                break
    api.Clear()
    return [{"lines": [l]} for l in rows]


def _retry_small_lines(api: PyTessBaseAPI, gray: bytes, w: int, h: int, paragraphs: list[dict[str, Any]], t_start: float) -> int:
    """Budgeted selective 2x upscale retry on small/low-conf or numeric lines (max 4 per tile, respects 750ms budget)."""
    retried = 0
    for p in paragraphs:
        for l in p["lines"]:
            if retried >= 4:
                return retried
            b = l["bbox"]
            lh = b["y1"] - b["y0"]
            lw = b["x1"] - b["x0"]
            has_num = bool(re.search(r"\d", l["text"]))
            elapsed_ms = (time.perf_counter() - t_start) * 1000.0
            if elapsed_ms > 720.0 and not has_num:
                return retried
            if not (6 <= lh <= 26 and lw >= 12 and (l["confidence"] < 74 or (has_num and l["confidence"] < 84))):
                continue
            crop, nw, nh = _crop_and_upscale_2x(gray, w, h, b["x0"], b["y0"], b["x1"], b["y1"])
            api.SetPageSegMode(PSM.SINGLE_LINE)
            api.SetImageBytes(crop, nw, nh, 1, nw)
            api.Recognize()
            txt2 = (api.GetUTF8Text() or "").strip()
            conf2 = float(api.MeanTextConf())
            api.Clear()
            retried += 1
            if txt2 and conf2 >= l["confidence"] + 6.0 and len(txt2) >= max(2, int(len(l["text"]) * 0.7)):
                l["text_orig"] = l["text"]
                l["text"] = txt2
                l["confidence"] = round(conf2, 1)
                l["zoom_retried"] = True
    return retried


def _fast_probe_nonlatin(gray: bytes, w: int, h: int, psm: int, fb_langs: list[str], eng_eff: float) -> str | None:
    """Only called when full-res eng pass was weak (<45 eff).
    Downsamples to <=420px (~1/9 pixels, ~20-40ms/lang) and checks non-Latin scripts ONCE on orig.
    """
    small, sw, sh = _downsample_gray(gray, w, h, max_edge=420)
    best_lang: str | None = None
    best_eff = max(eng_eff + 6.0, 34.0)
    for lang in [c for c in fb_langs if c in ("jpn", "kor", "tha", "rus", "ara") and c in SUPPORTED_LANGS]:
        api = _get_api(lang)
        paras, raw_s = _run_pass(api, small, sw, sh, psm)
        eff = _effective_score(paras, raw_s, lang)
        if eff > best_eff:
            best_eff = eff
            best_lang = lang
            if eff >= 65.0:
                return best_lang
    return best_lang


def _line_priority(line: dict[str, Any], img_w: int, img_h: int) -> float:
    """Round-7 P1-B: Score text lines so high-confidence informative body text renders BEFORE
    corner copyrights, bare numbers, or isolated tokens (never lets noise steal the 1st block)."""
    txt = (line.get("text") or "").strip()
    conf = float(line.get("confidence") or 0.0)
    b = line.get("bbox") or {}
    x0, y0, x1, y1 = b.get("x0", 0), b.get("y0", 0), b.get("x1", 0), b.get("y1", 0)
    bw, bh = max(1, x1 - x0), max(1, y1 - y0)
    area_frac = (bw * bh) / float(max(1, img_w * img_h))

    # Hard demote bare copyright / watermark / corner stamp
    low_t = txt.lower()
    if any(k in low_t for k in ("copyright", "all rights reserved", "©", "getty", "shutterstock", "istock")):
        return -50.0
    # Hard demote pure numbers / punctuation / single tiny token
    letters = re.findall(r"[A-Za-z\u00c0-\u024f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff]", txt)
    if len(letters) < 3:
        return -40.0
    words = re.findall(r"[A-Za-z\u00c0-\u024f]{2,}|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+", txt)
    is_isolated_word = len(words) <= 1 and len(letters) <= 5
    # Corner penalty for small edge lines
    in_corner = (y1 < img_h * 0.12 or y0 > img_h * 0.88) and (x1 < img_w * 0.25 or x0 > img_w * 0.75) and bh < img_h * 0.045

    score = conf * 0.65 + min(30.0, len(letters) * 1.1) + min(18.0, area_frac * 420.0)
    if len(words) >= 3:
        score += 18.0
    elif len(words) >= 2:
        score += 8.0
    if is_isolated_word:
        score -= 22.0
    if in_corner:
        score -= 18.0
    # Slight top-down reading preference among equally informative lines
    score += max(0.0, 6.0 * (1.0 - y0 / float(max(1, img_h))))
    return round(score, 2)


def scan_tile(r: dict[str, Any]) -> dict[str, Any]:
    t_start = time.perf_counter()
    w, h = int(r["w"]), int(r["h"])
    if not (1 <= w <= 5400 and 1 <= h <= 4800 and w * h <= 6_400_000):
        raise ValueError("invalid_tile_dims")
    gray = zlib.decompressobj().decompress(base64.b64decode(r["z"], validate=True), w * h + 1)
    if len(gray) != w * h:
        raise ValueError("tile_size_mismatch")

    req_lang = str(r.get("lang") or "auto").lower()
    is_block = bool(r.get("block"))
    psm = PSM.SINGLE_BLOCK if is_block else PSM.AUTO
    mean, p5, p95 = _luminance_stats(gray)
    low_contrast = (p95 - p5) < 115
    is_dark_or_bright_on_dark = mean < 138 or (p95 - mean) > 58

    if (p95 - p5) < 34:
        return {
            "blocks": [{"paragraphs": []}],
            "detected_lang": "eng",
            "score": 0.0,
            "eff_score": 0.0,
            "variant": "orig",
            "zoom_retried": 0,
            "is_dense_table": False,
        }

    # Fast-first strategy:
    # 1. Run ONE pass on requested lang (or eng for auto) directly.
    target_lang = "eng" if req_lang == "auto" else (req_lang if req_lang in SUPPORTED_LANGS else "eng")
    api = _get_api(target_lang)
    best_gray = gray
    used_variant = "orig"
    best_paras, best_raw = _run_pass(api, gray, w, h, psm)
    best_eff = _effective_score(best_paras, best_raw, target_lang)

    # 2. If auto & eng pass is weak (<48) AND we still have time budget, probe non-Latin scripts on <=420px thumbnail (~100-180ms total)
    if req_lang == "auto" and best_eff < 48.0 and (time.perf_counter() - t_start) * 1000.0 < 1200.0:
        fb = r.get("fallbackLangs") or ["jpn", "kor", "tha", "rus"]
        winner = _fast_probe_nonlatin(gray, w, h, psm, fb, best_eff)
        if winner:
            w_api = _get_api(winner)
            p_w, s_w = _run_pass(w_api, gray, w, h, psm)
            e_w = _effective_score(p_w, s_w, winner)
            if e_w > best_eff + 4.0:
                target_lang, api = winner, w_api
                best_paras, best_raw, best_eff = p_w, s_w, e_w

    # 3. Single conditional contrast/dark-invert pass ONLY if result is still weak & within budget
    if best_eff < 46.0 and (time.perf_counter() - t_start) * 1000.0 < 1100.0:
        if is_dark_or_bright_on_dark:
            inv = _stretch_contrast(gray, p5, p95, invert=True)
            p_alt, s_alt = _run_pass(api, inv, w, h, psm)
            e_alt = _effective_score(p_alt, s_alt, target_lang)
            if e_alt > best_eff + 5.0:
                best_paras, best_raw, best_eff, best_gray, used_variant = p_alt, s_alt, e_alt, inv, "dark_invert"
        elif low_contrast:
            st = _stretch_contrast(gray, p5, p95, invert=False)
            p_alt, s_alt = _run_pass(api, st, w, h, psm)
            e_alt = _effective_score(p_alt, s_alt, target_lang)
            if e_alt > best_eff + 5.0:
                best_paras, best_raw, best_eff, best_gray, used_variant = p_alt, s_alt, e_alt, st, "contrast_stretch"

    # Drop garbage results that fail script sanity completely (do NOT emit noise as text!)
    if best_eff < 18.0:
        best_paras = []
        best_raw = 0.0
        best_eff = 0.0

    # Reading-order sort (top-to-bottom, left-to-right) + Round-7 body-first priority annotation
    if best_paras:
        for para in best_paras:
            for ln in para["lines"]:
                ln["priority"] = _line_priority(ln, w, h)
            para["lines"].sort(key=lambda l: (int(l["bbox"]["y0"] // 14), l["bbox"]["x0"]))
        best_paras.sort(key=lambda p: (p["lines"][0]["bbox"]["y0"], p["lines"][0]["bbox"]["x0"]) if p["lines"] else (1e9, 1e9))

    # Budgeted selective 2x upscale retry on small/low-conf/numeric lines
    zoom_retried = 0
    if best_paras and target_lang in SUPPORTED_LANGS and not is_block and r.get("retrySmall", True):
        zoom_retried = _retry_small_lines(api, best_gray, w, h, best_paras, t_start)

    # Dense numeric table preservation (independent cells, no cross-column merging)
    is_dense_table = (
        not is_block
        and sum(sum(ch.isdigit() for ch in l["text"]) >= 5 for para in best_paras for l in para["lines"]) >= 3
    )
    if is_dense_table and (time.perf_counter() - t_start) * 1000.0 < 1200.0:
        best_paras = _table_word_rows(api, best_gray, w, h)

    return {
        "blocks": [{"paragraphs": best_paras}],
        "detected_lang": target_lang,
        "score": round(best_raw, 1),
        "eff_score": round(max(0.0, best_eff), 1),
        "variant": used_variant,
        "zoom_retried": zoom_retried,
        "is_dense_table": is_dense_table,
    }


def _emit(d: dict[str, Any]) -> None:
    data = json.dumps(d, ensure_ascii=False).encode("utf-8")
    if len(data) > 950_000:
        data = json.dumps({"reqId": d.get("reqId"), "fallback": True, "reason": "ocr_resp_too_large"}).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
    sys.stdout.buffer.flush()


def main() -> None:
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        pool.submit(_get_api, "eng")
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
                results = list(pool.map(scan_tile, tiles))
                _emit({"reqId": req_id, "results": results, "tessdataDir": _TESS_DIR})
            except Exception as exc:
                _emit({"reqId": req_id, "fallback": True, "reason": type(exc).__name__})


if __name__ == "__main__":
    main()
