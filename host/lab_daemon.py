"""Dragon Lab isolated unified daemon (0.10.0-lab).

Completely isolated from production Dragon.exe / ai/translator.lock:
- Uses dedicated lock file, temp dir, random 127.0.0.1:0 ports, and logs under APP_ROOT
- Reuses local binaries & model weights relative to APP_ROOT (or LINGOPULSE_HOME).
- Provides unified switches for:
  * ASR backend: ct2 (Faster-Whisper Turbo int8_float32) | whispercpp (Dragon.exe)
  * Streaming Silero VAD v6 (stateful 32 ms frame step)
  * rollingPrompt (with anti-repetition guard)
  * langLock (2-window confirm + low-prob/page-change reset)
  * incrementalPreview (single draft emission after threshold seconds)
  * Local HY-MT1.5 1.8B Q4_K_M Vulkan0 (-c 2048 -np 2) with abort-aware tracking
  * Redacted traceId JSONL logging
"""
from __future__ import annotations

import base64
import collections
import concurrent.futures
import ctypes
import hashlib
import json
import msvcrt
import os
import re
import secrets
import select
import socket
import struct
import subprocess
import sys
import threading
import time
from ctypes import wintypes as wt
from dataclasses import dataclass
from http.client import HTTPConnection
from pathlib import Path
from typing import Any

import numpy as np

APP_ROOT = Path(os.environ.get("LINGOPULSE_HOME") or Path(__file__).resolve().parent.parent).resolve()
LAB_ROOT = APP_ROOT
DEFAULT_CONFIG = APP_ROOT / "host" / "config.defaults.json"
BIN_DIR = APP_ROOT / "bin"


def resolve_app_path(raw: str | Path) -> Path:
    """Resolve config paths relative to APP_ROOT (never process cwd)."""
    p = Path(str(raw))
    if p.is_absolute():
        return p
    return (APP_ROOT / p).resolve()


# Ensure local CUDA DLLs (.venv nvidia packages, vendor/nvidia, bin/llama) are visible before importing ctranslate2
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


_KERNEL = ctypes.WinDLL("kernel32", use_last_error=True)


def own_child(child: subprocess.Popen) -> int:
    """Bind child process lifetime to this Python process via Win32 Job Object."""
    _KERNEL.CreateJobObjectW.restype = wt.HANDLE
    _KERNEL.CreateJobObjectW.argtypes = [wt.LPVOID, wt.LPCWSTR]
    _KERNEL.SetInformationJobObject.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD]
    _KERNEL.AssignProcessToJobObject.argtypes = [wt.HANDLE, wt.HANDLE]
    job = _KERNEL.CreateJobObjectW(None, None)
    limits = ctypes.create_string_buffer(144)
    struct.pack_into("<I", limits, 16, 0x2000)  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (
        not job
        or not _KERNEL.SetInformationJobObject(job, 9, limits, len(limits))
        or not _KERNEL.AssignProcessToJobObject(job, child._handle)
    ):
        last_err = ctypes.get_last_error()
        if job:
            close_job(job)
        try:
            child.terminate()
        except Exception:
            pass
        raise ctypes.WinError(last_err)
    return job


def close_job(job: int | None) -> None:
    """Explicitly close a Win32 Job handle so KILL_ON_JOB_CLOSE reaps nested venv child trees."""
    if not job:
        return
    try:
        _KERNEL.CloseHandle.argtypes = [wt.HANDLE]
        _KERNEL.CloseHandle.restype = wt.BOOL
        _KERNEL.CloseHandle(job)
    except Exception:
        pass


_SPAM_SINGLE_CHAR_RE = re.compile(r"^([^\d\s\[\]\{\}])\1{5,}$")
_SPAM_MULTI_CHAR_RE = re.compile(r"^([^\d\s\[\]\{\}]{2,8})\1{4,}$")
_SPAM_TOKEN_SPLIT_RE = re.compile(r"[\s,，!！]+")


def _collapse_spam_repetition(text: str) -> tuple[str, int]:
    """Collapse extreme consecutive danmaku repetition (e.g. 'LULW ' * 25 or '草' * 30)
    before hitting llama-server so it never burns n_predict / KV slots. Never touches digits or placeholders."""
    s = (text or "").strip()
    if len(s) < 6 or "[[" in s or "{{" in s:
        return s, 1
    m1 = _SPAM_SINGLE_CHAR_RE.match(s)
    if m1:
        return m1.group(1), len(s)
    m2 = _SPAM_MULTI_CHAR_RE.match(s)
    if m2:
        unit = m2.group(1)
        return unit, len(s) // len(unit)
    parts = [p for p in _SPAM_TOKEN_SPLIT_RE.split(s) if p]
    if len(parts) >= 4 and len(parts[0]) <= 24 and not parts[0].isdigit():
        first_low = parts[0].lower()
        if all(p.lower() == first_low for p in parts):
            return parts[0], len(parts)
    return s, 1


# (R14): Free-text regex slang rewrites removed after Codex audit proved cross-domain
# false positives ("首月免租"->"首月挥之不去", "团队加班了"->"团队加时赛了", "请勿触碰草坪"->"请勿出门透透气坪").
# Keep deterministic numeric/placeholder/leak checks; delegate slang disambiguation to V3.2 training & L0 routing.
def _postprocess_slang_output(src: str, zh: str, context: str = "") -> str:
    """No-op compatibility shim: free-text slang regex rewrites disabled to prevent normal-text corruption."""
    return zh


def tokenize_words(text: str) -> list[str]:
    return re.findall(r"[A-Za-z0-9']+", text.lower())


def unique_word_ratio(text: str) -> float:
    words = tokenize_words(text)
    if len(words) < 2:
        return 0.0
    return len(set(words)) / len(words)


_INDIV_TOKEN_CHAR_RE = re.compile(r"[A-Za-z0-9_.\-/:`?=&%#~+@]")


def _trim_context_on_boundaries(context: str, max_chars: int, from_end: bool = False) -> str:
    """Trim context text without ever cutting inside an English word, URL, version, or identifier."""
    c = (context or "").strip()
    if not c or max_chars <= 0:
        return ""
    if len(c) <= max_chars:
        return c
    has_cjk = bool(re.search(r"[\u3400-\u9fff]", c))
    if from_end:
        cut = len(c) - max_chars
        tail = c[cut:]
        cuts_token = bool(
            _INDIV_TOKEN_CHAR_RE.match(c[cut - 1]) is not None
            and _INDIV_TOKEN_CHAR_RE.match(c[cut]) is not None
        )
        if not has_cjk:
 # Prefer starting at a complete sentence boundary inside the leading part of tail.
            for m in re.finditer(r"(?:[.!?。！？;；]\s+|\r?\n+)", tail):
                rem = tail[m.end():].strip()
                if len(rem) >= 20:
                    return rem
        if cuts_token:
            ws = re.search(r"\s+", tail)
            if ws is None:
                if has_cjk:
                    return re.sub(r"^[A-Za-z0-9_.\-/:`?=&%#~+@]+", "", tail).strip()
                return ""
            return tail[ws.end():].strip()
        return tail.strip()
    head = c[:max_chars]
    cuts_token = bool(
        _INDIV_TOKEN_CHAR_RE.match(c[max_chars - 1]) is not None
        and _INDIV_TOKEN_CHAR_RE.match(c[max_chars]) is not None
    )
    if has_cjk:
        if cuts_token:
            m = re.search(r"[A-Za-z0-9_.\-/:`?=&%#~+@]+$", head)
            return head[:m.start()].strip() if m and m.start() > 0 else ""
        return head.strip()
 # Non-CJK: prefer cutting cleanly at a sentence boundary, else at whitespace before the split word.
    if cuts_token or (re.match(r"\S", c[max_chars - 1]) is not None and re.match(r"\S", c[max_chars]) is not None):
        sent_end = -1
        for m in re.finditer(r"[.!?](?=\s)", head):
            if m.end() >= max(20, max_chars // 3):
                sent_end = m.end()
        if sent_end > 0:
            return head[:sent_end].strip()
        ws_idx = max(head.rfind(" "), head.rfind("\t"), head.rfind("\n"))
        if ws_idx <= 0:
            return ""
        return head[:ws_idx].strip()
    return head.strip()


def _sanitize_context_for_prompt(context: str) -> str:
    """Prevent English/generic metadata strings from leaking as translated output on short texts."""
    c = _trim_context_on_boundaries(context or "", 160, from_end=True).replace("<", "＜").replace(">", "＞")
    if not c:
        return ""
 # Convert anonymized/English live stream descriptors to compact Chinese domain hints
    if re.search(r"\b(?:live\s+gaming|reaction\s+stream|anonymized|twitch|just\s+chatting)\b", c, re.I) and not re.search(r"[\u3400-\u9fff]", c):
        return "游戏与直播弹幕语境"
 # If context is purely English with no Chinese instruction, wrap as concise background cue on word/sentence boundary
    if not re.search(r"[\u3400-\u9fff]", c):
        cue = _trim_context_on_boundaries(c, 80, from_end=False)
        return f"背景主题：{cue}" if cue else ""
    return c


_EMOTION_ZH_MAP = {
    "HAPPY": "语气:激动开心",
    "ANGRY": "语气:生气激动",
    "SAD": "语气:低落无奈",
    "FEARFUL": "语气:紧张害怕",
    "DISGUSTED": "语气:嫌弃反感",
    "SURPRISED": "语气:震惊惊讶",
}


_HY_MT3_MODEL_NAME_RE = re.compile(r"^(?:tencent[-_])?hy-?mt3(?![0-9])(?:[-_.]|$)", re.IGNORECASE)


def _infer_hy_glossary_style(prompt_style: str, model_path: Path | str, explicit_style: str = "") -> str:
    """Strictly determine glossary prompt format without broad substring matching."""
    if explicit_style:
        return str(explicit_style)
    if str(prompt_style or "") != "hy18b":
        return "bracket"
    mname = Path(model_path).name.lower() if model_path else ""
    if not mname or "slangpro" in mname or mname.startswith("not-"):
        return "bracket"
    return "hy_official" if _HY_MT3_MODEL_NAME_RE.match(mname) else "bracket"


def _sanitize_trusted_glossary_pairs(
    glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None,
) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    for item in glossary_pairs or ():
        if not isinstance(item, (tuple, list)) or len(item) != 2:
            continue
        s_t = str(item[0] or "").strip().replace("<", "＜").replace(">", "＞").replace("\n", " ").replace("\r", " ")
        z_t = str(item[1] or "").strip().replace("<", "＜").replace(">", "＞").replace("\n", " ").replace("\r", " ")
        if s_t and z_t:
            out.append((s_t, z_t))
    return out


_HY_ECHO_PREFIX_RE = re.compile(
    r"^(?:\[参考[:：](?:[^\[\]]|\[\[\d+\]\])*\]|【待译正文】|译文|翻译结果)[:：\s]*"
)
_HY_BASE_LEAK_RE = re.compile(
    r"(?:\[参考[:：]|【?背景参考|严禁(?:将其)?翻译|【待译正文】|请只将下面|只输出(?:正文)?译文|不要额外解释|背景主题[:：]|术语参考[:：]|相似句参考[:：]|保留原文中的双中括号数字占位符(?:原样不动)?|游戏[与和]直播弹幕语境|这是.{0,12}的?(?:标签栏选项|操作按钮|导航菜单项|界面链接)|简[短洁]自然的简体中文界面用语|直播口语|语气[:：](?:激动开心|生气激动|低落无奈|紧张害怕|嫌弃反感|震惊惊讶))"
)
_HY_OFFICIAL_HEADER_LEAK_RE = re.compile(r"(?:^|\n)\s*参考下[面方](?:的)?翻译[:：]")
_HY_INST_LEAK_RE = re.compile(r"(?<!\w)将以下文本翻译为(?:简洁自然的)?(?:简体中文|繁体中文|中文|英文|英语|日文|日语|韩文|韩语|俄文|俄语|法文|法语|德文|德语|西班牙文|西班牙语)(?:[，,。:：\s]|$)")
_HY_PAIR_LINE_LEAK_RE = re.compile(r"(?:^|\n)\s*[A-Za-z0-9_.\- ]{1,48}\s+翻译成\s+[^\n]{1,48}\s*(?=\n|$)")


def _is_hy_prompt_leaked(
    out: str,
    *,
    clipped: str = "",
    has_official_glossary: bool = False,
    glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
) -> bool:
    if not out:
        return False
    if _HY_BASE_LEAK_RE.search(out) or _HY_OFFICIAL_HEADER_LEAK_RE.search(out):
        return True
    src_discusses_translation = bool(re.search(r"\btranslat(?:e|ed|es|ing|ion)\b", clipped or "", re.IGNORECASE))
    if not src_discusses_translation and _HY_INST_LEAK_RE.search(out):
        return True
    clean_pairs = _sanitize_trusted_glossary_pairs(glossary_pairs)
    if clean_pairs:
        for s_t, z_t in clean_pairs:
            if f"{s_t} 翻译成 {z_t}" in out:
                return True
    if has_official_glossary and not src_discusses_translation and _HY_PAIR_LINE_LEAK_RE.search(out):
        return True
    return False


def build_hy_prompt(
    text: str,
    image: bool = False,
    context: str = "",
    kind: str = "",
    emotion: str = "",
    glossary_style: str = "bracket",
    glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
) -> str:
    """KV-prefix-stable HY-MT prompt (//R13-V3): fixed instruction ALWAYS comes first so
    llama-server cache_prompt hits 100% across varying contexts; concise [参考:...] avoids leaks.
    For `kind == "voice"`, adds compact spoken-register hint ("直播口语") and optional SenseVoice emotion tag.
    Trusted `glossary_pairs` are strictly separated from external `context` so untrusted page text can NEVER
    forge `hy_official` terminology instructions and 160-char context trimming NEVER corrupts trusted terms.
    """
    text = text.replace("<", "＜").replace(">", "＞")
    if image:
        ctx = context.strip()[-160:].replace("<", "＜").replace(">", "＞") if (context and re.search(r"[\u3400-\u9fff]", context)) else ""
    else:
        ctx = _sanitize_context_for_prompt(context) if context else ""
 # Drop self-referential pure-English context cues (e.g. post lead repeated as its own context)
 # that confuse base models into echoing the entire translation inside `[参考：...]`.
        if ctx.startswith("背景主题："):
            cue_norm = re.sub(r"\s+", " ", ctx[5:]).strip().lower()
            txt_norm = re.sub(r"\s+", " ", text).strip().lower()
            if cue_norm and (
                cue_norm in txt_norm
                or (len(txt_norm) >= 12 and txt_norm in cue_norm)
                or (len(txt_norm) >= 4 and cue_norm.startswith(txt_norm))
            ):
                ctx = ""
    trusted_pairs = _sanitize_trusted_glossary_pairs(glossary_pairs)
    prefix = "<｜hy_User｜>将以下文本翻译为简洁自然的简体中文，只输出译文，不要额外解释：\n\n"
    has_ph = bool(re.search(r"\[\[\d+\]\]", text))
    if glossary_style == "hy_official" and trusted_pairs:
        notes: list[str] = []
        if kind == "voice" and not image:
            notes.append("直播口语")
            emo_tag = _EMOTION_ZH_MAP.get(str(emotion or "").strip().upper(), "")
            if emo_tag:
                notes.append(emo_tag)
        if ctx:
            notes.append(ctx)
        inst = "将以下文本翻译为简洁自然的简体中文，只输出译文，不要额外解释：\n\n"
        head = "参考下面的翻译：\n" + "\n".join(f"{s_t} 翻译成 {z_t}" for s_t, z_t in trusted_pairs) + "\n\n"
        if has_ph:
            head += "保留原文中的双中括号数字占位符原样不动\n"
        note_line = f"[参考：{'；'.join(notes)}]\n" if notes else ""
        return "<｜hy_User｜>" + head + inst + note_line + text + "<｜hy_Assistant｜>"
    notes = []
    if has_ph:
        notes.append("保留原文中的双中括号数字占位符原样不动")
    if kind == "voice" and not image:
        notes.append("直播口语")
        emo_tag = _EMOTION_ZH_MAP.get(str(emotion or "").strip().upper(), "")
        if emo_tag:
            notes.append(emo_tag)
    if ctx:
        notes.append(ctx)
    if trusted_pairs:
        notes.append("术语参考：" + "、".join(f"{s_t}→{z_t}" for s_t, z_t in trusted_pairs))
    if notes:
        return prefix + f"[参考：{'；'.join(notes)}]\n" + text + "<｜hy_Assistant｜>"
    return prefix + text + "<｜hy_Assistant｜>"


def build_hy7b_prompt(
    text: str,
    image: bool = False,
    context: str = "",
    glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
) -> str:
    """Official tencent/HY-MT1.5-7B prompt format (<|startoftext|>...<|extra_0|>).
    Uses trusted `glossary_pairs` when supplied (never trusting external `context` for terminology injection).
    """
    src = (text or "").strip().replace("<", "＜").replace(">", "＞")
    term_lines: list[str] = []
    ctx_parts: list[str] = []
    has_explicit_pairs = glossary_pairs is not None
    if has_explicit_pairs:
        for s_t, z_t in _sanitize_trusted_glossary_pairs(glossary_pairs):
            term_lines.append(f"{s_t} 翻译成 {z_t}")
    if context:
        for seg in re.split(r"[；;\n]+", context.strip()):
            seg = seg.strip()
            if not seg:
                continue
            if seg.startswith("术语参考："):
                if has_explicit_pairs:
                    continue
                for pair in re.split(r"[、,]+", seg[5:]):
                    if "→" in pair:
                        s_t, z_t = pair.split("→", 1)
                        s_t, z_t = s_t.strip(), z_t.strip()
                        if s_t and z_t:
                            term_lines.append(f"{s_t} 翻译成 {z_t}")
            elif re.search(r"[\u3400-\u9fff]", seg) and not seg.startswith("相似句参考："):
                ctx_parts.append(seg.replace("<", "＜").replace(">", "＞")[:120])
    blocks: list[str] = []
    if re.search(r"\[\[\d+\]\]", src):
        blocks.append("保留原文中的双中括号数字占位符原样不动")
    if term_lines:
        blocks.append("参考下面的翻译：\n" + "\n".join(term_lines) + "\n")
    if ctx_parts and not image:
        blocks.append("；".join(ctx_parts) + "\n参考上面的信息，把下面的文本翻译成简体中文，注意不需要翻译上文，也不要额外解释：\n" + src)
    else:
        blocks.append("将以下文本翻译为简体中文，注意只需要输出翻译后的结果，不要额外解释：\n\n" + src)
    return "<|startoftext|>" + "\n".join(blocks) + "<|extra_0|>"


class StreamingSileroVAD:
    """Truly online stateful frame-by-frame Silero VAD v6 (512 samples = 32 ms per step)."""

    CHUNK = 512
    CONTEXT = 64

    def __init__(
        self,
        threshold: float = 0.44,
        min_speech_ms: int = 250,
        min_silence_ms: int = 380,
        max_speech_s: float = 4.5,
        speech_pad_ms: int = 250,
        preview_after_s: float = 0.0,
        partial_step_ms: int = 0,
        min_partial_speech_ms: int = 950,
        max_partials_per_utterance: int = 1,
        soft_cut_after_s: float = 3.2,
        soft_silence_ms: int = 160,
        hard_overlap_ms: int = 240,
    ) -> None:
        import faster_whisper
        import onnxruntime as ort

        onnx_path = next((Path(faster_whisper.__file__).parent / "assets").glob("*silero*.onnx"))
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 1
        opts.inter_op_num_threads = 1
        self.sess = ort.InferenceSession(str(onnx_path), opts, providers=["CPUExecutionProvider"])
        self.threshold = threshold
        self.min_speech_samples = int(min_speech_ms * 16)
        self.min_silence_samples = int(min_silence_ms * 16)
        self.max_speech_samples = int(max_speech_s * 16000)
        self.pad_samples = int(speech_pad_ms * 16)
        self.preview_samples = int(preview_after_s * 16000) if preview_after_s > 0 else 0
        self.partial_step_samples = int(partial_step_ms * 16) if partial_step_ms > 0 else 0
        self.min_partial_speech_samples = int(min_partial_speech_ms * 16) if min_partial_speech_ms > 0 else 0
        self.max_partials_per_utterance = max(0, int(max_partials_per_utterance))
        self.soft_cut_samples = int(soft_cut_after_s * 16000) if soft_cut_after_s > 0 else 0
        self.soft_silence_samples = int(soft_silence_ms * 16) if soft_silence_ms > 0 else 0
        self.hard_overlap_frames = max(0, int(round(hard_overlap_ms / 32.0))) if hard_overlap_ms > 0 else 0
        self.reset()

    def reset(self) -> None:
        self._h = np.zeros((1, 1, 128), dtype=np.float32)
        self._c = np.zeros((1, 1, 128), dtype=np.float32)
        self._ctx = np.zeros((self.CONTEXT,), dtype=np.float32)
        self._pending = np.zeros((0,), dtype=np.float32)
        self._pre_ring = collections.deque(maxlen=max(1, (self.pad_samples // self.CHUNK) + 1))
        self._in_speech = False
        self._buf: list[np.ndarray] = []
        self._buf_len = 0
        self._speech_start_sample = 0
        self._last_voice_sample = 0
        self._silence_samples = 0
        self._soft_gap_samples = 0
        self._overlap_carry: list[np.ndarray] = []
        self._started_with_overlap = False
        self._total_samples = 0
        self._preview_sent = False
        self._last_partial_sample = 0
        self._partials_in_utterance = 0
        self._utterance_seq = 0
        self._cur_utterance_id = 0
        self._cur_preview_revs = 0
        self.last_vad_step_ms = 0.0

    def push(self, pcm_f32: np.ndarray) -> list[dict[str, Any]]:
        """Feed arbitrary-length 16kHz float32 samples; emit speech/preview events immediately."""
        if pcm_f32.size == 0:
            return []
        self._pending = np.concatenate([self._pending, pcm_f32.astype(np.float32, copy=False)])
        events: list[dict[str, Any]] = []

        while self._pending.size >= self.CHUNK:
            frame = self._pending[: self.CHUNK]
            self._pending = self._pending[self.CHUNK :]
            frame_start = self._total_samples
            frame_end = frame_start + self.CHUNK
            self._total_samples = frame_end

            inp = np.concatenate([self._ctx, frame])[None, :].astype(np.float32, copy=False)
            self._ctx = frame[-self.CONTEXT :].copy()
            t0 = time.perf_counter()
            probs, self._h, self._c = self.sess.run(None, {"input": inp, "h": self._h, "c": self._c})
            self.last_vad_step_ms = (time.perf_counter() - t0) * 1000.0
            prob = float(np.ravel(probs)[0])
            is_voice = prob >= self.threshold
            frame_rms = float(np.sqrt(np.mean(frame * frame) + 1e-12))
            is_soft_gap = (not is_voice) or frame_rms < 0.012

            if not self._in_speech:
                self._pre_ring.append(frame)
                if is_voice:
                    self._in_speech = True
                    if self._overlap_carry:
                        self._buf = list(self._overlap_carry) + [frame]
                        self._overlap_carry = []
                        self._started_with_overlap = True
                    else:
                        self._buf = list(self._pre_ring)
                        self._started_with_overlap = False
                    self._buf_len = sum(f.size for f in self._buf)
                    self._speech_start_sample = frame_start
                    self._last_voice_sample = frame_end
                    self._silence_samples = 0
                    self._soft_gap_samples = 0
                    self._preview_sent = False
                    self._utterance_seq += 1
                    self._cur_utterance_id = self._utterance_seq
                    self._cur_preview_revs = 0
            else:
                self._buf.append(frame)
                self._buf_len += self.CHUNK
                if is_voice:
                    self._last_voice_sample = frame_end
                    self._silence_samples = 0
                else:
                    self._silence_samples += self.CHUNK
                if is_soft_gap:
                    self._soft_gap_samples += self.CHUNK
                else:
                    self._soft_gap_samples = 0

                spoken_len = self._last_voice_sample - self._speech_start_sample
 # sparse streaming partial trigger (measured winning cap: 950ms single_preview, cap=1, RTF 0.46-0.52!)
                if (
                    self.partial_step_samples > 0
                    and (self.max_partials_per_utterance == 0 or self._partials_in_utterance < self.max_partials_per_utterance)
                    and spoken_len >= max(self.min_speech_samples, self.min_partial_speech_samples)
                    and (frame_end - self._last_partial_sample) >= self.partial_step_samples
                    and self._silence_samples < self.min_silence_samples
                ):
                    self._last_partial_sample = frame_end
                    self._partials_in_utterance += 1
                    self._cur_preview_revs += 1
                    events.append({
                        "type": "partial",
                        "audio": np.concatenate(self._buf),
                        "utterance_id": self._cur_utterance_id,
                        "preview_rev": self._cur_preview_revs,
                        "emit_wall_ms": round(time.monotonic() * 1000.0, 1),
                        "onset_ms": self._speech_start_sample / 16.0,
                        "emit_audio_ms": frame_end / 16.0,
                        "speech_end_ms": None,
                        "hit_cap": False,
                    })
 # Optional single incremental draft emission for long utterances
                if (
                    self.preview_samples > 0
                    and not self._preview_sent
                    and spoken_len >= self.preview_samples
                    and self._silence_samples < self.min_silence_samples
                ):
                    self._preview_sent = True
                    self._cur_preview_revs += 1
                    events.append({
                        "type": "preview",
                        "audio": np.concatenate(self._buf),
                        "utterance_id": self._cur_utterance_id,
                        "preview_rev": self._cur_preview_revs,
                        "emit_wall_ms": round(time.monotonic() * 1000.0, 1),
                        "onset_ms": self._speech_start_sample / 16.0,
                        "emit_audio_ms": frame_end / 16.0,
                        "speech_end_ms": None,
                        "hit_cap": False,
                    })

                hit_silence = self._silence_samples >= self.min_silence_samples
                hit_soft = (
                    self.soft_cut_samples > 0
                    and self.soft_silence_samples > 0
                    and spoken_len >= self.soft_cut_samples
                    and self._soft_gap_samples >= self.soft_silence_samples
                )
                hit_cap = spoken_len >= self.max_speech_samples
                if hit_silence or hit_soft or hit_cap:
                    if spoken_len >= self.min_speech_samples:
                        events.append({
                            "type": "final",
                            "audio": np.concatenate(self._buf),
                            "utterance_id": self._cur_utterance_id,
                            "preview_revs": self._cur_preview_revs,
                            "emit_wall_ms": round(time.monotonic() * 1000.0, 1),
                            "onset_ms": self._speech_start_sample / 16.0,
                            "emit_audio_ms": frame_end / 16.0,
                            "speech_end_ms": self._last_voice_sample / 16.0,
                            "hit_cap": hit_cap,
                            "soft_cut": bool(hit_soft and not hit_silence),
                            "had_overlap": self._started_with_overlap,
                        })
                    if hit_cap and self.hard_overlap_frames > 0 and len(self._buf) > 0:
                        self._overlap_carry = [f.copy() for f in self._buf[-self.hard_overlap_frames:]]
                    else:
                        self._overlap_carry = []
                    self._in_speech = False
                    self._buf = []
                    self._buf_len = 0
                    self._silence_samples = 0
                    self._soft_gap_samples = 0
                    self._started_with_overlap = False
                    self._preview_sent = False
                    self._last_partial_sample = 0
                    self._partials_in_utterance = 0
                    self._cur_preview_revs = 0
                    self._pre_ring.clear()
        return events

    def flush(self) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        if self._in_speech and self._buf_len > 0:
            spoken_len = self._last_voice_sample - self._speech_start_sample
            if spoken_len >= self.min_speech_samples:
                events.append({
                    "type": "final",
                    "audio": np.concatenate(self._buf),
                    "utterance_id": self._cur_utterance_id,
                    "preview_revs": self._cur_preview_revs,
                    "emit_wall_ms": round(time.monotonic() * 1000.0, 1),
                    "onset_ms": self._speech_start_sample / 16.0,
                    "emit_audio_ms": self._total_samples / 16.0,
                    "speech_end_ms": self._last_voice_sample / 16.0,
                    "hit_cap": False,
                })
        self._in_speech = False
        self._buf = []
        self._buf_len = 0
        self._silence_samples = 0
        self._preview_sent = False
        self._cur_preview_revs = 0
        return events


def _extract_nums(s: str) -> list[str]:
    return sorted(re.findall(r"\d+(?:\.\d+)?", re.sub(r"(?<=\d),(?=\d{3}(?:\D|$))", "", s or "")))


_CN_SMALL_DIGITS = {"1": "一", "2": "二两", "3": "三", "4": "四", "5": "五", "6": "六", "7": "七", "8": "八", "9": "九", "10": "十"}


def _batch_nums_compatible(src: str, zh: str) -> bool:
    """Strict numeric parity for micro-batch lines with safe Chinese scale/idiom equivalences.
    Allows 1,280->1280, $2.5B->25亿, 10/10->满分10分, 1v4->一打四, 2X->两倍/翻倍, while strictly
    rejecting real digit drift (e.g. 2686->2688 or 18.4->19.4).
    """
    src_nums = _extract_nums(src)
    zh_nums = _extract_nums(zh)
    if src_nums == zh_nums:
        return True
    s_clean = re.sub(r"(?<=\d),(?=\d{3}(?:\D|$))", "", src or "")
    rem_src = list(src_nums)
    rem_zh = list(zh_nums)

    def _consume(lst: list[str], val: str) -> bool:
        if val in lst:
            lst.remove(val)
            return True
        return False

 # 1. Exact matches first
    for n in list(rem_src):
        if n in rem_zh:
            rem_src.remove(n)
            rem_zh.remove(n)
    if not rem_src and not rem_zh:
        return True

 # 2. Billion/Million Chinese scale conversion (e.g. 2.5B -> 25亿, 1.5M -> 150万)
    for m in re.finditer(r"(\d+(?:\.\d+)?)\s*([BM])\b", s_clean, re.I):
        raw_n, unit = m.group(1), m.group(2).upper()
        if raw_n not in rem_src:
            continue
        factor = 10.0 if unit == "B" else 100.0
        zh_unit = "亿" if unit == "B" else "万"
        scaled = float(raw_n) * factor
        cand = str(int(round(scaled))) if abs(scaled - round(scaled)) < 1e-6 else f"{scaled:g}"
        if zh_unit in zh and _consume(rem_zh, cand):
            rem_src.remove(raw_n)

 # 3. Perfect-score idiom (10/10 -> 满分10分 / 满分)
    if re.search(r"\b10/10\b", s_clean) and "满分" in zh:
        for _ in range(2):
            _consume(rem_src, "10")
        _consume(rem_zh, "10")

 # 4. Small multipliers / gaming ratios written in Chinese (2X->两倍/翻倍, 1v4->一打四)
    for m in re.finditer(r"\b([1-9])\s*[vV]\s*([1-9])\b", s_clean):
        a, b = m.group(1), m.group(2)
        if a in rem_src and b in rem_src and any(c in zh for c in _CN_SMALL_DIGITS[a]) and any(c in zh for c in _CN_SMALL_DIGITS[b]):
            rem_src.remove(a)
            rem_src.remove(b)
    for m in re.finditer(r"\b([2-9])\s*[xX]\b", s_clean):
        d = m.group(1)
        if d in rem_src and (any(c in zh for c in _CN_SMALL_DIGITS[d]) or (d == "2" and "翻倍" in zh)):
            rem_src.remove(d)

 # 5. English month names translated to 1月..12月
    months = {"jan": "1", "feb": "2", "mar": "3", "apr": "4", "may": "5", "jun": "6",
              "jul": "7", "aug": "8", "sep": "9", "oct": "10", "nov": "11", "dec": "12"}
    for m_en, m_num in months.items():
        if m_num in rem_zh and re.search(rf"\b{m_en}[a-z]*\b", s_clean, re.I) and f"{m_num}月" in re.sub(r"\s+", "", zh):
            rem_zh.remove(m_num)

    return not rem_src and not rem_zh


_TRACE_LOG_LOCK = threading.Lock()
_TRACE_LOG_PATH = LAB_ROOT / "logs" / "trace-round4.jsonl"
_TRACE_ALLOWED_ROLES = frozenset({"liveModel", "offline", "voice", "readImage", "lyrics", ""})
_TRACE_ALLOWED_KINDS = frozenset({"voice", "voice_asr", "chat", "post", "page", "image", "ui", "offline", "translateText", ""})
_TRACE_ALLOWED_OPS = frozenset({"cancel", "translate", "batch", ""})
_TRACE_ALLOWED_CANCEL_STAGES = frozenset({
    "none", "host_queue_cancel", "host_inflight_cancelled", "host_inflight_discard",
    "budget_exhausted", "cancelled", "shutdown", "queue_full", "stale", "",
})
_TRACE_ALLOWED_TIERS = frozenset({
    "none", "off", "miss", "l0_exact", "l1_nano", "direct_return", "prompt_hints",
    "pro_active_verified", "pro_verify_failed", "pro_active_infra_error",
    "budget_exhausted", "cancelled", "mt_load_failed", "mt_switch_busy",
    "hub_closed", "slot_out_of_range", "mt_generation_mismatch", "",
})

_PROMPT_TEMPLATE_VER = "hy-v2.3"


@dataclass(frozen=True)
class ControlledGenerationPolicy:
    """Single-shot controlled generation policy propagated down to raw HTTP `/completion` ()."""

    max_generation_attempts: int = 1
    allow_chunking: bool = False
    allow_transport_retry: bool = False
    allow_echo_retry: bool = False
    allow_partial_emit: bool = False
    min_predict_tokens: int = 16


def _build_active_prompt_str(
    protected_src: str,
    context: str,
    kind: str,
    emotion: str,
    prompt_style: str,
    glossary_style: str = "bracket",
    glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
) -> str:
    if prompt_style == "hy7b":
        return build_hy7b_prompt(protected_src, image=False, context=context, glossary_pairs=glossary_pairs)
    return build_hy_prompt(
        protected_src,
        image=False,
        context=context,
        kind=kind,
        emotion=emotion,
        glossary_style=glossary_style,
        glossary_pairs=glossary_pairs,
    )
_SAFE_IPC_STAT_KEYS = (
    "mt_ms",
    "queue_ms",
    "host_queue_ms",
    "server_wait_ms",
    "prompt_tokens",
    "generated_tokens",
    "ttft_ms",
    "decode_ms",
    "retry_count",
)


@dataclass(frozen=True)
class ExecutionSnapshot:
    translation_epoch: str   # "ep-<16hex>"
    mt_profile: str          # "fast" | "quality"
    mt_generation: int
    corpus_version: str
    pro_pack_mode: str       # "off" | "shadow" | "active" | "disabled"
    cacheable: bool


def _build_safe_ipc_stats(stats: dict[str, Any] | None) -> dict[str, int | float]:
    """Explicit numeric whitelist for IPC performance telemetry (zero exception/diagnostic leakage)."""
    out: dict[str, int | float] = {}
    if not isinstance(stats, dict):
        return out
    for k in _SAFE_IPC_STAT_KEYS:
        if k not in stats:
            continue
        v = stats[k]
        if type(v) is int:
            out[k] = v
        elif type(v) is float and v == v and abs(v) != float("inf"):
            out[k] = round(v, 2)
    return out
_TRACE_ALLOWED_STOP_TYPES = frozenset({"", "eos", "word", "limit", "stop", "cancelled", "chunked", "length"})
_TRACE_ALLOWED_FALLBACK_REASONS = frozenset({
    "", "empty", "cancelled", "text_too_long", "budget_exhausted", "context_exceeded",
    "mt_load_failed", "mt_switch_busy", "hub_closed", "slot_out_of_range",
    "mt_generation_mismatch", "http_error", "timeout", "stream_error", "parse_error", "other",
})
_TRACE_ALLOWED_ASR_ENGINES = frozenset({
    "", "ct2_whisper_turbo", "sensevoice_small_int8_cpu", "moonshine_en", "sherpa_zipformer_en", "mock",
})
_TRACE_ALLOWED_DET_LANGS = frozenset({
    "", "auto", "en", "zh", "zh-cn", "zh-tw", "ja", "ko", "yue",
    "fr", "de", "es", "ru", "pt", "it", "ar", "th", "vi", "id",
    "nl", "pl", "tr", "uk", "hi", "sv", "no", "da", "fi", "cs",
    "el", "he", "ms", "fil", "ro", "hu",
})
_TRACE_BOOL_KEYS = frozenset({
    "ok", "cancelled", "dropped", "batch_fallback", "stream",
    "is_preview", "auto_fallback_ct2", "has_text",
})
_TRACE_NUM_KEYS = frozenset({
    "frontend_queue_ms", "queue_ms", "host_queue_ms", "mt_ms", "end_to_end_ms",
    "batch_size", "text_len", "retry_count", "prompt_tokens", "generated_tokens",
    "prompt_ms", "ttft_ms", "decode_ms", "server_wait_ms", "id_slot",
    "utterance_id", "preview_rev", "preview_revs", "lang_prob",
    "asr_ms", "asr_total_wall_ms", "onset_to_first_char_ms", "speech_end_to_final_ms",
})


def _sanitize_trace_entry(entry: dict[str, Any]) -> dict[str, Any]:
    """Strict field-whitelisted serializer for `trace-round4.jsonl` ( #3).

    Drops unknown keys, hashes external `traceId`, constrains string enums, and validates finite numbers.
    """
    rec: dict[str, Any] = {"ts": round(time.time(), 3)}
    if not isinstance(entry, dict):
        return rec
    if "traceId" in entry:
        raw_tid = entry["traceId"]
        if type(raw_tid) is str and raw_tid:
            rec["traceId"] = "t_" + hashlib.sha256(raw_tid.encode("utf-8")).hexdigest()[:12]
        elif raw_tid == "":
            rec["traceId"] = ""

    enum_specs = (
        ("role", _TRACE_ALLOWED_ROLES),
        ("kind", _TRACE_ALLOWED_KINDS),
        ("op", _TRACE_ALLOWED_OPS),
        ("cancel_stage", _TRACE_ALLOWED_CANCEL_STAGES),
        ("corpusTier", _TRACE_ALLOWED_TIERS),
        ("cache_tier", _TRACE_ALLOWED_TIERS),
        ("stop_type", _TRACE_ALLOWED_STOP_TYPES),
        ("fallback_reason", _TRACE_ALLOWED_FALLBACK_REASONS),
        ("asr_engine", _TRACE_ALLOWED_ASR_ENGINES),
    )
    for k, allowed in enum_specs:
        if k in entry:
            v = entry[k]
            rec[k] = v if (type(v) is str and v in allowed) else "other"

    if "det_lang" in entry:
        dl = entry["det_lang"]
        dl_norm = dl.strip().lower() if type(dl) is str else None
        rec["det_lang"] = dl_norm if (dl_norm is not None and dl_norm in _TRACE_ALLOWED_DET_LANGS) else "other"

    for k in _TRACE_BOOL_KEYS:
        if k in entry and type(entry[k]) is bool:
            rec[k] = entry[k]

    for k in _TRACE_NUM_KEYS:
        if k in entry:
            v = entry[k]
            if v is None:
                rec[k] = None
            elif type(v) in (int, float) and v == v and abs(v) != float("inf") and -1e9 <= v <= 1e9:
                rec[k] = v
    return rec


def _log_trace(entry: dict[str, Any]) -> None:
    """Append strictly whitelisted, anonymized timing telemetry (NO raw text, NO audio, NO free strings)."""
    try:
        _TRACE_LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        rec = _sanitize_trace_entry(entry)
        line = json.dumps(rec, ensure_ascii=False) + "\n"
        with _TRACE_LOG_LOCK:
            with _TRACE_LOG_PATH.open("a", encoding="utf-8") as f:
                f.write(line)
    except Exception:
        pass


class RequestCancelHandle:
    """Thread-safe cancellation token with strict keep-alive connection ownership handoff.

    Ownership protocol:
    - bind_conn(conn) fails if cancelled or deadline-expired.
    - begin_send(conn) atomically marks request transmission start under lock right before conn.request().
    - cancel() / abort_for_deadline() claim conn under lock with _aborting=True, close outside lock,
      then clear _aborting and wake unbind_conn().
    - unbind_conn(conn) waits until _aborting clears and returns must_drop=True whenever the handle
      was cancelled/aborted/expired so TLS NEVER reuses an aborted keep-alive HTTPConnection.
    """

    def __init__(self, conn_id: int = 0, req_id: Any = None, trace_id: str = "") -> None:
        self.conn_id = conn_id
        self.req_id = req_id
        self.trace_id = trace_id
        self._lock = threading.Lock()
        self._done_cond = threading.Condition(self._lock)
        self._cancelled = False
        self._deadline_expired = False
        self._aborted_inflight = False
        self._aborting = False
        self._sent = False
        self._conn: HTTPConnection | None = None
        self.cancel_stage = "none"
        self.id_slot: int | None = None
        self.mt_generation: int | None = None

    def is_cancelled(self) -> bool:
        with self._lock:
            return self._cancelled

    def is_deadline_expired(self) -> bool:
        with self._lock:
            return self._deadline_expired

    def was_aborted(self) -> bool:
        with self._lock:
            return self._aborted_inflight

    def bind_conn(self, conn: HTTPConnection) -> bool:
        with self._lock:
            if self._cancelled or self._deadline_expired or getattr(conn, "_aborted", False):
                return False
            self._conn = conn
            self._sent = False
            if hasattr(conn, "attach_cancel_handle"):
                conn.attach_cancel_handle(self, is_aborted=False)
            return True

    def begin_send(self, conn: HTTPConnection) -> bool:
        with self._lock:
            if self._cancelled or self._deadline_expired or self._conn is not conn or getattr(conn, "_aborted", False):
                return False
            self._sent = True
            return True

    def unbind_conn(self, conn: HTTPConnection | None = None) -> bool:
        with self._done_cond:
            while self._aborting:
                self._done_cond.wait(timeout=1.0)
            if conn is not None and hasattr(conn, "attach_cancel_handle") and not getattr(conn, "_aborted", False):
                conn.attach_cancel_handle(None)
            if conn is None or self._conn is conn:
                self._conn = None
                self._sent = False
            return bool(self._cancelled or self._aborted_inflight or self._deadline_expired)

    def _close_conn_safely(self, conn_to_abort: HTTPConnection) -> None:
        if hasattr(conn_to_abort, "mark_aborted"):
            conn_to_abort.mark_aborted()
        sock = getattr(conn_to_abort, "sock", None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        try:
            conn_to_abort.close()
        except OSError:
            pass

    def cancel(self, stage: str = "host_queue_cancel") -> bool:
        conn_to_abort: HTTPConnection | None = None
        aborted = False
        with self._done_cond:
            if self._cancelled:
                while self._aborting:
                    self._done_cond.wait(timeout=1.0)
                return self._aborted_inflight
            self._cancelled = True
            if self._conn is not None:
                conn_to_abort = self._conn
                self._conn = None
                if hasattr(conn_to_abort, "mark_aborted"):
                    conn_to_abort.mark_aborted()
                self._aborting = True
                if self._sent:
                    self._aborted_inflight = True
                    self.cancel_stage = "host_inflight_cancelled"
                    aborted = True
                else:
                    self.cancel_stage = "host_queue_cancel"
            else:
                self.cancel_stage = stage
        if conn_to_abort is not None:
            try:
                self._close_conn_safely(conn_to_abort)
            finally:
                with self._done_cond:
                    self._aborting = False
                    self._done_cond.notify_all()
        return aborted

    def abort_for_deadline(self) -> bool:
        conn_to_abort: HTTPConnection | None = None
        with self._done_cond:
            if self._deadline_expired or self._cancelled:
                return False
            self._deadline_expired = True
            if self._conn is not None:
                conn_to_abort = self._conn
                self._conn = None
                if hasattr(conn_to_abort, "mark_aborted"):
                    conn_to_abort.mark_aborted()
                self._aborting = True
        if conn_to_abort is not None:
            try:
                self._close_conn_safely(conn_to_abort)
            finally:
                with self._done_cond:
                    self._aborting = False
                    self._done_cond.notify_all()
            return True
        return False


class CancellableHTTPConnection(HTTPConnection):
    """HTTPConnection bound to a RequestCancelHandle; blocks implicit reconnect/send after cancel or deadline."""

    def __init__(self, host: str, port: int | None = None, timeout: float = socket._GLOBAL_DEFAULT_TIMEOUT) -> None:
        super().__init__(host, port=port, timeout=timeout)
        self._cancel_handle: RequestCancelHandle | None = None
        self._aborted = False

    def attach_cancel_handle(self, handle: RequestCancelHandle | None, is_aborted: bool = False) -> None:
        self._cancel_handle = handle
        if is_aborted:
            self._aborted = True

    def mark_aborted(self) -> None:
        self._aborted = True

    def _ensure_allowed(self) -> None:
        h = self._cancel_handle
        if self._aborted or (h is not None and (h.is_cancelled() or h.is_deadline_expired())):
            self._aborted = True
            raise ConnectionAbortedError("request_cancelled_before_send")

    def connect(self) -> None:
        self._ensure_allowed()
        super().connect()
        self._ensure_allowed()

    def send(self, data: Any) -> None:
        self._ensure_allowed()
        if self.sock is None:
            self.connect()
        self._ensure_allowed()
        super().send(data)


class IsolatedLlamaServer:
    """Private llama-server instance on random port with isolated temp/cache dir."""

    SLOT_AFFINITY_MAP = {
        "voice": 0,
        "ui": 1,
        "chat": 1,
        "post": 2,
        "page": 2,
        "image": 3,
    }

    class ConstructionError(RuntimeError):
        """Raised when IsolatedLlamaServer fails startup and its child process could not be confirmed dead."""

        def __init__(self, message: str, instance: Any = None, cause: BaseException | None = None) -> None:
            super().__init__(message)
            self.instance = instance
            self.cause = cause

    def __init__(
        self,
        ctx_size: int = 1024,
        n_parallel: int = 4,
        temp_dir: Path | None = None,
        flash_attn: bool = True,
        model_path: Path | str | None = None,
        server_exe: Path | str | None = None,
        device: str = "Vulkan0",
        n_gpu_layers: int = 99,
        prompt_style: str = "hy18b",
        glossary_style: str = "",
        load_mode: str = "mmap",
        cache_ram: int = 16,
        kv_cache_type: str = "f16",
        slot_prompt_similarity: float = 0.5,
        slot_affinity: bool = True,
    ) -> None:
        self.key = secrets.token_hex(32)
        self.ctx_size = int(ctx_size)
        self.n_parallel = n_parallel
        self.flash_attn = flash_attn
        self.model_path = resolve_app_path(model_path) if model_path else (APP_ROOT / "models" / "translation-q4_k_m.gguf")
        self.server_exe = resolve_app_path(server_exe) if server_exe else (APP_ROOT / "bin" / "llama" / "llama-server.exe")
        self.device = device
        self.prompt_style = prompt_style
        self.glossary_style = _infer_hy_glossary_style(prompt_style, self.model_path, glossary_style)
        self.load_mode = load_mode
        self.cache_ram = int(cache_ram)
        self.kv_cache_type = str(kv_cache_type or "").strip()
        self.slot_prompt_similarity = float(slot_prompt_similarity) if slot_prompt_similarity is not None else 0.5
        self.slot_affinity = bool(slot_affinity)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            self.port = sock.getsockname()[1]
        self.temp = temp_dir or (LAB_ROOT / "tmp" / "llama")
        self.temp.mkdir(parents=True, exist_ok=True)
        self.job = 0
        self.child = None
        self._tls = threading.local()
        self.lock_file = LAB_ROOT / "tmp" / "lab-translator.lock"
        self.lock_file.parent.mkdir(parents=True, exist_ok=True)
        self._lease = open(self.lock_file, "a+b")
        self._lease.seek(0)
        try:
            msvcrt.locking(self._lease.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            self._lease.close()
            raise RuntimeError("lab-translator.lock busy") from exc

        init_err: BaseException | None = None
 # / : cover ALL post-lease initialization immediately after locking.
        try:
            env = dict(
                os.environ,
                LLAMA_API_KEY=self.key,
                TEMP=str(self.temp),
                TMP=str(self.temp),
                LLAMA_CACHE=str(self.temp),
            )
            t0 = time.perf_counter()
            is_cpu_mode = str(device or "").strip().lower() in ("", "cpu", "none") or int(n_gpu_layers) == 0
            eff_ngl = 0 if is_cpu_mode else int(n_gpu_layers)
            cmd = [
                str(self.server_exe),
                "-m",
                str(self.model_path),
                "--offline",
                "--no-webui",
                "--no-mmproj",
                "--host",
                "127.0.0.1",
                "--port",
                str(self.port),
                "-c",
                str(ctx_size),
                "-np",
                str(n_parallel),
                "-ngl",
                str(eff_ngl),
                "-t",
                "4",
                "--reasoning",
                "off",
                "--no-context-shift",
                "--cache-ram",
                str(max(0, self.cache_ram)),
            ]
            if self.load_mode in ("none", "mmap"):
                cmd += ["-lm", self.load_mode]
            if self.kv_cache_type and self.kv_cache_type != "f16":
                cmd += ["-ctk", self.kv_cache_type, "-ctv", self.kv_cache_type]
            if self.slot_prompt_similarity > 0:
                cmd += ["-sps", str(self.slot_prompt_similarity)]
            if is_cpu_mode:
                cmd += ["--device", "none"]
            elif device:
                cmd += ["--device", device]
            if flash_attn and not is_cpu_mode:
                cmd += ["-fa", "on"]
            self.child = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW,
                env=env,
            )
            until = time.monotonic() + 90
            self.job = own_child(self.child)
            while self.child.poll() is None and time.monotonic() < until:
                conn: HTTPConnection | None = None
                try:
                    conn = HTTPConnection("127.0.0.1", self.port, timeout=1)
                    conn.request("GET", "/health", headers={"Authorization": "Bearer " + self.key})
                    r = conn.getresponse()
                    r.read()
                    if r.status == 200:
                        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
                        self.slot_n_ctx = 0
                        self.slots_info: list[dict[str, Any]] = []
                        self.slots_probe_status = "pending"
                        self.slots_probe_error = ""
                        self._probe_slots()
                        return
                except OSError:
                    pass
                finally:
                    if conn is not None:
                        try:
                            conn.close()
                        except Exception:
                            pass
                time.sleep(0.15)
        except BaseException as exc:
            init_err = exc
 # / : unified construction-failure cleanup guaranteeing lease release AND child exit OR traceable orphan handoff.
        stop_err: Exception | None = None
        try:
            self.stop()
        except Exception as exc:
            stop_err = exc
        if self.is_alive() or stop_err is not None:
            msg = f"isolated llama-server construction cleanup failed: {stop_err or init_err or 'still_alive'}"
            raise IsolatedLlamaServer.ConstructionError(msg, instance=self, cause=stop_err or init_err) from (stop_err or init_err)
        if init_err is not None:
            raise init_err
        raise RuntimeError("isolated llama-server failed to start")

    def _probe_slots(self) -> None:
        """Query GET /slots once after startup to record real per-slot effective n_ctx and probe status."""
        conn: HTTPConnection | None = None
        try:
            conn = HTTPConnection("127.0.0.1", self.port, timeout=2.0)
            conn.request("GET", "/slots", headers={"Authorization": "Bearer " + self.key})
            r = conn.getresponse()
            raw = r.read()
            if r.status != 200:
                self.slots_probe_status = "failed"
                self.slots_probe_error = f"http_{r.status}"
                return
            data = json.loads(raw.decode("utf-8"))
            if isinstance(data, list) and data:
                self.slots_info = [
                    {"id": s.get("id"), "n_ctx": s.get("n_ctx")}
                    for s in data
                    if isinstance(s, dict)
                ]
                ctxs = [int(s["n_ctx"]) for s in data if isinstance(s, dict) and isinstance(s.get("n_ctx"), int) and s["n_ctx"] > 0]
                if ctxs:
                    self.slot_n_ctx = min(ctxs)
                    self.slots_probe_status = "ok"
                    self.slots_probe_error = ""
                    return
            self.slots_probe_status = "failed"
            self.slots_probe_error = "empty_or_missing_n_ctx"
        except Exception as exc:
            self.slots_probe_status = "failed"
            self.slots_probe_error = type(exc).__name__
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    @staticmethod
    def _estimate_tokens(text: str) -> int:
        """Conservative token estimator covering ASCII, digits/symbols, CJK, and Emoji/supplementary planes."""
        if not text:
            return 0
        est = 6.0
        for ch in text:
            cp = ord(ch)
            if cp > 0xFFFF:
                est += 2.6
            elif cp > 127:
                est += 1.6
            elif ch.isalnum() or ch == " ":
                est += 0.42
            else:
                est += 0.65
        return int(est + 0.999)

    @staticmethod
    def _worst_case_token_upper_bound(text: str) -> int:
        """Strict byte-level BPE upper bound: at most 1 token per UTF-8 byte plus framing margin."""
        if not text:
            return 16
        return len(text.encode("utf-8")) + 16

    def _effective_slot_ctx(self) -> int:
        slot_ctx = int(getattr(self, "slot_n_ctx", 0) or 0)
        if slot_ctx > 0:
            return slot_ctx
        n_par = max(1, int(getattr(self, "n_parallel", 1) or 1))
        raw_ctx = int(getattr(self, "ctx_size", 0) or 0)
        if raw_ctx > 0:
            return max(64, min(256, raw_ctx // n_par))
        return 256

    def _http_post_tokenize_raw(
        self,
        prompt_str: str,
        base_timeout: float,
        deadline_mono: float | None,
    ) -> tuple[int, bytes]:
        """Minimal raw loopback HTTP/1.1 client with strict monotonic deadline enforcement
        across connect, sendall, status line, headers, Content-Length, chunked framing, and EOF close."""
        def _rem_timeout() -> float:
            if deadline_mono is None:
                return base_timeout
            rem = deadline_mono - time.perf_counter() - 0.05
            if rem <= 0.0:
                raise TimeoutError("budget_exhausted")
            return max(0.001, min(base_timeout, rem))

        try:
            port = int(getattr(self, "port", 0) or 0)
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("bad_port") from exc
        if not (1 <= port <= 65535):
            raise ValueError("bad_port")

        body = json.dumps({"content": prompt_str, "add_special": True}).encode("utf-8")
        req = (
            f"POST /tokenize HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{port}\r\n"
            f"Content-Type: application/json\r\n"
            f"Authorization: Bearer {self.key}\r\n"
            f"Content-Length: {len(body)}\r\n"
            f"Connection: close\r\n"
            f"\r\n"
        ).encode("ascii") + body

        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.settimeout(_rem_timeout())
            sock.connect(("127.0.0.1", port))
            view = memoryview(req)
            sent = 0
            while sent < len(view):
                sock.settimeout(_rem_timeout())
                n = sock.send(view[sent : sent + 16384])
                if n <= 0:
                    raise OSError("socket_send_closed")
                sent += n

            buf = bytearray()
            max_hdr = 65536
            max_body = 2 * 1024 * 1024
            status = 0
            hdrs: dict[str, str] = {}
            cl_values: list[str] = []
            te_values: list[str] = []
            rest = bytearray()
 # strictly cap header bytes, validate HTTP/1.x status & headers, handle 1xx interim cleanly.
            for _interim in range(5):
                while True:
                    sep = buf.find(b"\r\n\r\n")
                    if sep >= 0:
                        if sep > max_hdr:
                            raise ValueError("header_too_large")
                        hdr_bytes = bytes(buf[:sep])
                        rest = bytearray(buf[sep + 4 :])
                        break
                    if len(buf) > max_hdr:
                        raise ValueError("header_too_large")
                    sock.settimeout(_rem_timeout())
                    chunk = sock.recv(min(4096, max_hdr + 4 - len(buf)))
                    if not chunk:
                        raise OSError("unexpected_eof_headers")
                    buf.extend(chunk)

                lines = hdr_bytes.decode("latin-1").split("\r\n")
                if not lines:
                    raise ValueError("empty_status_line")
                status_line = lines[0]
                if not status_line or status_line[0] in (" ", "\t"):
                    raise ValueError("bad_status_line")
                parts = status_line.split(" ", 2)
 # RFC 9112 status-line requires HTTP-version SP status-code SP [ reason-phrase ].
                if len(parts) != 3 or parts[0] not in ("HTTP/1.0", "HTTP/1.1") or len(parts[1]) != 3 or not (parts[1].isascii() and parts[1].isdigit()):
                    raise ValueError("bad_status_line")
                if any((ord(ch) < 32 and ch != "\t") or ord(ch) == 127 for ch in parts[2]):
                    raise ValueError("bad_status_reason")
                http_version = parts[0]
                status = int(parts[1])
                hdrs = {}
                cl_values = []
                te_values = []
                token_chars = frozenset("!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
                def _valid_field_value(raw_v: str) -> bool:
                    return not any((ord(ch) < 32 and ch != "\t") or ord(ch) == 127 for ch in raw_v)
                for ln in lines[1:]:
                    if not ln or ln[0] in (" ", "\t") or ":" not in ln:
                        raise ValueError("bad_header_line")
                    k, v = ln.split(":", 1)
                    if not k or any(ch not in token_chars for ch in k):
                        raise ValueError("bad_header_name")
                    if not _valid_field_value(v):
                        raise ValueError("bad_header_value")
                    kl = k.lower()
                    vv = v.strip(" \t")
                    if kl == "content-length":
                        for item in vv.split(","):
                            cl_values.append(item.strip(" \t"))
                    elif kl == "transfer-encoding":
                        te_values.append(vv)
                    hdrs[kl] = vv
                if te_values and cl_values:
                    raise ValueError("ambiguous_te_cl")
 # RFC 9112 §6.1 forbids trusting Transfer-Encoding in HTTP/1.0 responses.
                if http_version == "HTTP/1.0" and te_values:
                    raise ValueError("http10_transfer_encoding")
                if status == 100:
 # RFC 9112 interim 100 Continue MUST NOT carry Content-Length or Transfer-Encoding.
                    if cl_values or te_values:
                        raise ValueError("invalid_interim_framing")
                    buf = rest
                    continue
                break
            else:
                raise ValueError("too_many_interim_responses")

            def _read_more(dst: bytearray) -> bytes:
                sock.settimeout(_rem_timeout())
                d = sock.recv(4096)
                if d:
                    dst.extend(d)
                return d

            if te_values:
                codings: list[str] = []
                for val in te_values:
                    parts_te = val.split(",")
                    for item in parts_te:
                        c = item.strip(" \t").lower()
                        if not c:
                            raise ValueError("bad_transfer_encoding")
                        codings.append(c)
                if codings != ["chunked"]:
                    raise ValueError("unsupported_transfer_encoding")
                out = bytearray()
                hex_digits = b"0123456789abcdefABCDEF"
                max_trailer = 16384
                def _validate_chunk_ext(ext_raw: str) -> None:
 # / : strictly validate RFC 9112 §7.1.1
 # chunk-ext = *( BWS ";" BWS chunk-ext-name [ BWS "=" BWS chunk-ext-val ] )
 # Trailing BWS after chunk-ext-name or chunk-ext-val without a following "=" or ";" MUST be rejected.
                    idx_e = 0
                    n_e = len(ext_raw)
                    if n_e == 0:
                        raise ValueError("bad_chunk_extension")
                    while idx_e < n_e:
                        while idx_e < n_e and ext_raw[idx_e] in (" ", "\t"):
                            idx_e += 1
                        if idx_e >= n_e or ext_raw[idx_e] != ";":
                            raise ValueError("bad_chunk_extension")
                        idx_e += 1
                        while idx_e < n_e and ext_raw[idx_e] in (" ", "\t"):
                            idx_e += 1
                        name_start = idx_e
                        while idx_e < n_e and ext_raw[idx_e] in token_chars:
                            idx_e += 1
                        if idx_e == name_start:
                            raise ValueError("bad_chunk_extension")
                        ws_start = idx_e
                        while idx_e < n_e and ext_raw[idx_e] in (" ", "\t"):
                            idx_e += 1
                        if idx_e >= n_e:
                            if idx_e > ws_start:
                                raise ValueError("bad_chunk_extension")
                            break
                        if ext_raw[idx_e] == "=":
                            idx_e += 1
                            while idx_e < n_e and ext_raw[idx_e] in (" ", "\t"):
                                idx_e += 1
                            if idx_e >= n_e:
                                raise ValueError("bad_chunk_extension")
                            if ext_raw[idx_e] == '"':
                                idx_e += 1
                                closed_q = False
                                while idx_e < n_e:
                                    ch = ext_raw[idx_e]
                                    if ch == "\\":
                                        idx_e += 1
                                        if idx_e >= n_e:
                                            raise ValueError("bad_chunk_extension")
                                        esc = ext_raw[idx_e]
                                        if (ord(esc) < 32 and esc != "\t") or ord(esc) == 127:
                                            raise ValueError("bad_chunk_extension")
                                        idx_e += 1
                                        continue
                                    if ch == '"':
                                        idx_e += 1
                                        closed_q = True
                                        break
                                    if (ord(ch) < 32 and ch != "\t") or ord(ch) == 127:
                                        raise ValueError("bad_chunk_extension")
                                    idx_e += 1
                                if not closed_q:
                                    raise ValueError("bad_chunk_extension")
                            else:
                                val_start = idx_e
                                while idx_e < n_e and ext_raw[idx_e] in token_chars:
                                    idx_e += 1
                                if idx_e == val_start:
                                    raise ValueError("bad_chunk_extension")
                            if idx_e < n_e:
                                while idx_e < n_e and ext_raw[idx_e] in (" ", "\t"):
                                    idx_e += 1
                                if idx_e >= n_e or ext_raw[idx_e] != ";":
                                    raise ValueError("bad_chunk_extension")
                        elif ext_raw[idx_e] != ";":
                            raise ValueError("bad_chunk_extension")
                while True:
                    while True:
                        idx = rest.find(b"\r\n")
                        if idx >= 0:
                            if idx > 4096:
                                raise ValueError("chunk_header_too_large")
                            raw_chunk_hdr = bytes(rest[:idx])
                            if b";" in raw_chunk_hdr:
                                semi_pos = raw_chunk_hdr.find(b";")
                                size_line = raw_chunk_hdr[:semi_pos].rstrip(b" \t")
                                _validate_chunk_ext(raw_chunk_hdr[semi_pos:].decode("latin-1"))
                            else:
                                size_line = raw_chunk_hdr
                            del rest[: idx + 2]
                            break
                        if len(rest) > 4097 or (len(rest) == 4097 and not rest.endswith(b"\r")):
                            raise ValueError("chunk_header_too_large")
                        if not _read_more(rest):
                            raise OSError("unexpected_eof_chunk_header")
                    size_sig = size_line.lstrip(b"0") or b"0"
                    if not size_line or len(size_sig) > 16 or any(b not in hex_digits for b in size_line):
                        raise ValueError("bad_chunk_size")
                    sz = int(size_line, 16)
                    if sz < 0:
                        raise ValueError("negative_chunk_size")
                    if sz == 0:
 # / : completely consume optional trailer section (validating names AND values) + final CRLF.
                        trailer_bytes = 0
                        while True:
                            if rest.startswith(b"\r\n"):
                                del rest[:2]
                                break
                            t_idx = rest.find(b"\r\n")
                            if t_idx >= 0:
                                t_line = bytes(rest[:t_idx])
                                trailer_bytes += t_idx + 2
                                if trailer_bytes > max_trailer:
                                    raise ValueError("trailer_too_large")
                                if not t_line or t_line[:1] in (b" ", b"\t") or b":" not in t_line:
                                    raise ValueError("bad_trailer_line")
                                tk_raw, tv_raw = t_line.split(b":", 1)
                                tk = tk_raw.decode("latin-1")
                                tv = tv_raw.decode("latin-1")
                                if not tk or any(ch not in token_chars for ch in tk):
                                    raise ValueError("bad_trailer_name")
                                if not _valid_field_value(tv):
                                    raise ValueError("bad_trailer_value")
                                del rest[: t_idx + 2]
                                continue
                            if trailer_bytes + len(rest) > max_trailer:
                                raise ValueError("trailer_too_large")
                            if not _read_more(rest):
                                raise OSError("unexpected_eof_chunk_trailer")
                        break
                    if len(out) + sz > max_body:
                        raise ValueError("body_too_large")
                    need = sz + 2
                    while len(rest) < need:
                        if not _read_more(rest):
                            raise OSError("unexpected_eof_chunk_body")
                    out.extend(rest[:sz])
                    if rest[sz : sz + 2] != b"\r\n":
                        raise ValueError("bad_chunk_terminator")
                    del rest[:need]
                return status, bytes(out)

            if cl_values:
                parsed_cls: set[int] = set()
                for raw_cl in cl_values:
                    if not raw_cl or not (raw_cl.isascii() and raw_cl.isdigit()):
                        raise ValueError("bad_content_length")
                    parsed_cls.add(int(raw_cl))
                if len(parsed_cls) != 1:
                    raise ValueError("conflicting_content_length")
                cl = next(iter(parsed_cls))
                if cl < 0 or cl > max_body:
                    raise ValueError("bad_content_length")
                while len(rest) < cl:
                    if not _read_more(rest):
                        raise OSError("unexpected_eof_body")
                return status, bytes(rest[:cl])

 # Connection: close / EOF-delimited body (strictly updates real sock timeout before every recv)
            while True:
                if len(rest) > max_body:
                    raise ValueError("body_too_large")
                if not _read_more(rest):
                    break
            return status, bytes(rest)
        finally:
            try:
                sock.close()
            except OSError:
                pass

    def _count_prompt_tokens_detail(
        self,
        prompt_str: str,
        timeout_s: float = 0.4,
        deadline_mono: float | None = None,
        min_pred: int = 16,
    ) -> tuple[int, bool, str]:
        """Strict token capacity check:
        1. Checks remaining deadline_mono FIRST (remaining <= 50ms -> budget_exhausted).
        2. For verified byte-level GPT-2/BPE prompt styles (hy18b / hy7b), if UTF-8 byte UB + min_pred + 8 <= eff_ctx,
           overflow is mathematically impossible (0 HTTP cost), rechecking deadline after encoding.
        3. Otherwise MUST verify via real /tokenize with raw loopback socket enforcing monotonic deadline across ALL HTTP phases.
        4. For unverified tokenizers, NEVER fall back to generic UTF-8 byte UB on /tokenize failure (reject safely).
        """
        eff_ctx = self._effective_slot_ctx()
        if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
            return eff_ctx + 1, False, "budget_exhausted"
        try:
            ub = self._worst_case_token_upper_bound(prompt_str)
        except UnicodeEncodeError:
            return eff_ctx + 1, False, "invalid_utf8"
        verified_byte_bpe = getattr(self, "prompt_style", "") in ("hy18b", "hy7b")
        if verified_byte_bpe and (ub + max(0, int(min_pred)) + 8 <= eff_ctx):
            if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
                return eff_ctx + 1, False, "budget_exhausted"
            return ub, True, "ub_safe"
        base_timeout = max(0.05, float(timeout_s))
        if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
            return eff_ctx + 1, False, "budget_exhausted"
        try:
            port = int(getattr(self, "port", 0) or 0)
        except (TypeError, ValueError, OverflowError):
            port = 0
        if not (1 <= port <= 65535):
            return (ub if verified_byte_bpe else eff_ctx + 1), False, "tokenize_unavailable"
        try:
            status, raw_body = self._http_post_tokenize_raw(prompt_str, base_timeout, deadline_mono)
            if status == 200:
                data = json.loads(raw_body.decode("utf-8"))
                if isinstance(data, dict):
                    toks = data.get("tokens")
 # reject empty token array for non-empty prompts (all([]) is True in Python).
                    if (
                        isinstance(toks, list)
                        and (len(toks) > 0 or not prompt_str)
                        and all(type(x) is int and x >= 0 for x in toks)
                    ):
                        if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
                            return eff_ctx + 1, False, "budget_exhausted"
                        return len(toks), True, "exact"
        except (OSError, TimeoutError, UnicodeDecodeError, json.JSONDecodeError, ValueError, TypeError, RecursionError, OverflowError):
            pass
        if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
            return eff_ctx + 1, False, "budget_exhausted"
 # / : unverified tokenizers MUST NOT proceed on an unproven UTF-8 byte upper bound.
        if not verified_byte_bpe:
            return eff_ctx + 1, False, "tokenize_unavailable"
        return ub, False, "tokenize_unavailable"

    def _count_prompt_tokens(
        self,
        prompt_str: str,
        timeout_s: float = 0.4,
        deadline_mono: float | None = None,
        min_pred: int = 16,
    ) -> tuple[int, bool]:
        tok_count, exact, _ = self._count_prompt_tokens_detail(
            prompt_str, timeout_s=timeout_s, deadline_mono=deadline_mono, min_pred=min_pred
        )
        return tok_count, exact

    def _compute_n_predict(
        self,
        prompt_str: str,
        clipped: str,
        min_pred: int = 16,
        deadline_mono: float | None = None,
    ) -> int:
        raw_pred = max(64, min(224, int(len(clipped) * 1.1) + 40))
        slot_ctx = self._effective_slot_ctx()
        try:
            ub_tok = self._worst_case_token_upper_bound(prompt_str)
        except UnicodeEncodeError:
            ub_tok = slot_ctx + 1
        target_pred = max(int(min_pred), raw_pred)
        tok_count, _, tok_method = self._count_prompt_tokens_detail(
            prompt_str, deadline_mono=deadline_mono, min_pred=target_pred
        )
        avail = slot_ctx - (tok_count + 8)
        eff_pred = 0 if avail < min_pred else min(raw_pred, avail)
        tls = getattr(self, "_tls", None)
        if tls is not None:
            tls.last_budget_info = {
                "slot_n_ctx": slot_ctx,
                "prompt_tokens_upper_bound": ub_tok,
                "prompt_tokens_exact": tok_count if tok_method == "exact" else None,
                "token_count_method": tok_method,
                "requested_n_predict": raw_pred,
                "effective_n_predict": eff_pred,
            }
        return eff_pred

    def _build_prompt_checked(
        self,
        clipped: str,
        image: bool,
        context: str,
        kind: str,
        emotion: str,
        min_pred: int = 16,
        deadline_mono: float | None = None,
        allow_drop_context: bool = True,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, list[str], int]:
        def _make(ctx_val: str, pairs_val: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None) -> tuple[str, list[str]]:
            if self.prompt_style == "hy7b":
                return (
                    build_hy7b_prompt(clipped, image=image, context=ctx_val, glossary_pairs=pairs_val),
                    ["<|eos|>", "<|extra_0|>", "<|startoftext|>", "<｜hy_place▁holder▁no▁2｜>"],
                )
            return (
                build_hy_prompt(
                    clipped, image=image, context=ctx_val, kind=kind, emotion=emotion,
                    glossary_style=str(getattr(self, "glossary_style", "bracket") or "bracket"),
                    glossary_pairs=pairs_val,
                ),
                ["<|im_end|>", "<end_of_turn>", "<｜hy_place▁holder▁no▁2｜>"],
            )

        prompt_str, stops = _make(context, glossary_pairs)
        n_pred = self._compute_n_predict(prompt_str, clipped, min_pred=min_pred, deadline_mono=deadline_mono)
        if n_pred == 0 and (context or glossary_pairs) and allow_drop_context:
            if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
                return prompt_str, stops, 0
            prompt_str, stops = _make("", None)
            n_pred = self._compute_n_predict(prompt_str, clipped, min_pred=min_pred, deadline_mono=deadline_mono)
        return prompt_str, stops, n_pred

    _KEEPALIVE_MAX_IDLE_S = 3.5

    def _get_conn(self, timeout: float) -> HTTPConnection:
        eff_timeout = max(0.05, float(timeout))
        conn = getattr(self._tls, "conn", None)
        if conn is not None and getattr(conn, "_aborted", False):
            self._drop_conn(conn)
            conn = None
        if conn is not None:
            last_used = float(getattr(conn, "_last_used_mono", 0.0) or 0.0)
            if last_used > 0.0 and (time.perf_counter() - last_used) >= self._KEEPALIVE_MAX_IDLE_S:
                self._drop_conn(conn)
                conn = None
        if conn is not None:
            conn.timeout = eff_timeout
            sock = getattr(conn, "sock", None)
            if sock is not None:
                try:
                    if sock.fileno() < 0 or select.select([sock], [], [], 0.0)[0]:
                        self._drop_conn(conn)
                        conn = None
                    else:
                        sock.settimeout(eff_timeout)
                except (OSError, ValueError):
                    self._drop_conn(conn)
                    conn = None
            if conn is not None:
                return conn
        conn = CancellableHTTPConnection("127.0.0.1", self.port, timeout=eff_timeout)
        self._tls.conn = conn
        return conn

    def _drop_conn(self, target: HTTPConnection | None = None) -> None:
        conn = getattr(self._tls, "conn", None)
        if target is not None and conn is not target:
            try:
                target.close()
            except Exception:
                pass
            return
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            self._tls.conn = None

    def _slot_for_kind(self, kind: str, image: bool = False) -> int | None:
        n_par = int(getattr(self, "n_parallel", 1) or 1)
        if not getattr(self, "slot_affinity", False) or n_par <= 1:
            return None
        k = "image" if image else str(kind or "").lower()
        slot = self.SLOT_AFFINITY_MAP.get(k)
        if slot is None:
 # Keep slot 0 reserved for P0 voice whenever multiple slots exist.
            return min(2, n_par - 1)
        return slot if slot < n_par else (slot % n_par)

    def get_last_stats(self) -> dict[str, Any]:
        st = getattr(self._tls, "last_stats", None)
        return dict(st) if isinstance(st, dict) else {}

    def get_last_budget_info(self) -> dict[str, Any]:
        tls = getattr(self, "_tls", None)
        info = getattr(tls, "last_budget_info", None) if tls is not None else None
        return dict(info) if isinstance(info, dict) else {}

    def _set_last_stats(self, **kwargs: Any) -> None:
        self._tls.last_stats = kwargs

    def _extract_timing_stats(
        self,
        total_http_ms: float,
        timings: dict[str, Any] | None,
        stop_type: str = "",
        retry_count: int = 0,
        id_slot: int | None = None,
        ttft_ms: float | None = None,
        stream: bool = False,
        fallback_reason: str = "",
    ) -> dict[str, Any]:
        t = timings if isinstance(timings, dict) else {}
        prompt_n = int(t.get("prompt_n") or 0) if t.get("prompt_n") is not None else None
        pred_n = int(t.get("predicted_n") or 0) if t.get("predicted_n") is not None else None
        prompt_ms = round(float(t["prompt_ms"]), 1) if t.get("prompt_ms") is not None else None
        pred_ms = round(float(t["predicted_ms"]), 1) if t.get("predicted_ms") is not None else None
        server_wait_ms = None
        if prompt_ms is not None and pred_ms is not None:
            server_wait_ms = round(max(0.0, total_http_ms - prompt_ms - pred_ms), 1)
        eff_ttft = round(ttft_ms, 1) if ttft_ms is not None else (
            round((server_wait_ms or 0.0) + prompt_ms, 1) if prompt_ms is not None else None
        )
        eff_decode = pred_ms
        if eff_decode is None and eff_ttft is not None:
            eff_decode = round(max(0.0, total_http_ms - eff_ttft), 1)
        return {
            "prompt_tokens": prompt_n,
            "generated_tokens": pred_n,
            "prompt_ms": prompt_ms,
            "ttft_ms": eff_ttft,
            "decode_ms": eff_decode,
            "server_wait_ms": server_wait_ms,
            "retry_count": int(retry_count),
            "stop_type": str(stop_type or ""),
            "id_slot": id_slot,
            "stream": bool(stream),
            "fallback_reason": str(fallback_reason or ""),
        }

    @staticmethod
    def _split_translation_chunks(text: str, max_chars: int = 320, hard_cap: int = 4000, max_tokens: int = 0) -> list[str]:
        """Lossless sentence/clause chunker eliminating silent 360-char backend truncation and protecting per-slot n_ctx."""
        src = (text or "").strip()
        if hard_cap > 0 and len(src) > hard_cap:
            src = src[:hard_cap]
        if not src:
            return []
        tok_limit = max_tokens if max_tokens > 0 else 0
        if len(src) <= 360 and (tok_limit <= 0 or IsolatedLlamaServer._estimate_tokens(src) <= tok_limit):
            return [src]
        eff_max = max_chars
        if tok_limit > 0:
            non_ascii = sum(1 for ch in src if ord(ch) > 127)
            if non_ascii > len(src) * 0.25:
                eff_max = max(48, min(eff_max, int(tok_limit / 1.45)))
        out: list[str] = []
        cur = ""
        sentences = [u.strip() for u in re.split(r"(?<=[.!?。！？；;])\s+|\r?\n+", src) if u.strip()]

        def _fits(piece: str) -> bool:
            if len(piece) > eff_max:
                return False
            if tok_limit > 0 and IsolatedLlamaServer._estimate_tokens(piece) > tok_limit:
                return False
            return True

        def _push_hard(piece: str) -> None:
            s = piece.strip()
            while not _fits(s) and len(s) > 1:
                lim = min(len(s) - 1, eff_max)
                if tok_limit > 0 and IsolatedLlamaServer._estimate_tokens(s[:lim]) > tok_limit:
                    ratio = tok_limit / max(1, IsolatedLlamaServer._estimate_tokens(s[:lim]))
                    lim = max(16, int(lim * ratio * 0.9))
                cut = s.rfind(" ", 0, lim)
                if cut < int(lim * 0.45):
                    cut = max(s.rfind("，", 0, lim), s.rfind(",", 0, lim), s.rfind("、", 0, lim), s.rfind("；", 0, lim), s.rfind(";", 0, lim))
                if cut < int(lim * 0.35):
                    cut = lim
                open_idx = s.rfind("[[", 0, min(len(s), cut + 1))
                if open_idx >= 0:
                    close_idx = s.find("]]", open_idx)
                    if close_idx >= 0 and close_idx + 2 > cut and open_idx > 0:
                        cut = open_idx
                out.append(s[:cut].strip())
                s = s[cut:].strip()
            if s:
                out.append(s)

        for u in sentences:
            if not cur:
                if _fits(u):
                    cur = u
                else:
                    _push_hard(u)
            elif _fits(cur + " " + u):
                cur += " " + u
            else:
                out.append(cur)
                if _fits(u):
                    cur = u
                else:
                    cur = ""
                    _push_hard(u)
        if cur:
            out.append(cur)
        return out

    def _chunk_token_budget(self) -> int:
        return max(48, int(self._effective_slot_ctx() * 0.40))

    def translate(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        timeout: float = 15.0,
        kind: str = "",
        emotion: str = "",
        _retry_offset: int = 0,
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
        gen_policy: ControlledGenerationPolicy | None = None,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, float, bool]:
        """Returns (zh_text, elapsed_ms, ok). Uses truly cancellable SSE transport whenever cancel_handle is provided."""
        allow_chunk = True if gen_policy is None else bool(gen_policy.allow_chunking)
        allow_tx_retry = True if gen_policy is None else bool(gen_policy.allow_transport_retry)
        allow_echo_retry = True if gen_policy is None else bool(gen_policy.allow_echo_retry)
        max_gen_attempts = 2 if gen_policy is None else max(1, int(gen_policy.max_generation_attempts))
        if not isinstance(text, str) or not text.strip():
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason="empty")
            return "", 0.0, False
        if cancel_handle is not None:
            if cancel_handle.is_cancelled():
                self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="cancelled")
                return "", 0.0, False
 # Empirical GTX 1660 Ti llama-server abort timing: stream=True releases slot in ~43.9ms vs ~926.6ms for stream=False.
            return self.translate_stream(
                text,
                image=image,
                context=context,
                timeout=timeout,
                on_partial=None,
                kind=kind,
                emotion=emotion,
                _retry_offset=_retry_offset,
                cancel_handle=cancel_handle,
                slot_id_override=slot_id_override,
                deadline_mono=deadline_mono,
                gen_policy=gen_policy,
                glossary_pairs=glossary_pairs,
            )
        raw_stripped = text.strip()
        if len(raw_stripped) > 4000:
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason="text_too_long")
            return "", 0.0, False
        tok_budget = self._chunk_token_budget()
        eff_deadline = deadline_mono if deadline_mono is not None else (time.perf_counter() + max(0.5, float(timeout)))
        if allow_chunk and (len(raw_stripped) > 360 or (tok_budget > 0 and self._estimate_tokens(raw_stripped) > tok_budget)):
            chunks = self._split_translation_chunks(raw_stripped, max_tokens=tok_budget)
            if len(chunks) > 1:
                outs: list[str] = []
                total_ms = 0.0
                total_retries = _retry_offset
                prompt_tok = 0
                gen_tok = 0
                prompt_ms_sum = 0.0
                decode_ms_sum = 0.0
                server_wait_sum = 0.0
                first_ttft: float | None = None
                last_slot: Any = slot_id_override
                for idx_c, ch in enumerate(chunks):
                    rem = eff_deadline - time.perf_counter()
                    if rem < 0.15:
                        self._set_last_stats(retry_count=total_retries, stop_type="", id_slot=last_slot, stream=False, fallback_reason="budget_exhausted")
                        return "", round(total_ms, 1), False
                    ctx_c = context
                    zh_c, ms_c, ok_c = self.translate(
                        ch, image=image, context=ctx_c, timeout=rem, kind=kind, emotion=emotion,
                        _retry_offset=0, slot_id_override=slot_id_override, deadline_mono=eff_deadline,
                    )
                    sc = self.get_last_stats()
                    total_ms += ms_c
                    total_retries += int(sc.get("retry_count") or 0)
                    prompt_tok += int(sc.get("prompt_tokens") or 0)
                    gen_tok += int(sc.get("generated_tokens") or 0)
                    prompt_ms_sum += float(sc.get("prompt_ms") or 0.0)
                    decode_ms_sum += float(sc.get("decode_ms") or 0.0)
                    server_wait_sum += float(sc.get("server_wait_ms") or 0.0)
                    if first_ttft is None and sc.get("ttft_ms") is not None:
                        first_ttft = float(sc["ttft_ms"])
                    if sc.get("id_slot") is not None:
                        last_slot = sc["id_slot"]
                    if not ok_c or not zh_c:
                        sc["retry_count"] = total_retries
                        self._set_last_stats(**sc)
                        return "", round(total_ms, 1), False
                    outs.append(zh_c.strip())
                self._set_last_stats(
                    prompt_tokens=prompt_tok,
                    generated_tokens=gen_tok,
                    prompt_ms=round(prompt_ms_sum, 1),
                    ttft_ms=first_ttft,
                    decode_ms=round(decode_ms_sum, 1),
                    server_wait_ms=round(server_wait_sum, 1),
                    id_slot=last_slot,
                    retry_count=total_retries,
                    stop_type="chunked",
                    stream=False,
                    fallback_reason="",
                )
                joined = ""
                for part_zh in outs:
                    if not joined:
                        joined = part_zh
                    elif joined[-1] in "。！？；：、，":
                        joined += part_zh
                    else:
                        joined += " " + part_zh
                return joined, round(total_ms, 1), True
        clipped = raw_stripped
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._set_last_stats(retry_count=_retry_offset, stop_type="cancelled", id_slot=slot_id_override, stream=False, fallback_reason="cancelled")
            return "", 0.0, False
        if (eff_deadline - time.perf_counter()) <= 0.05:
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason="budget_exhausted")
            return "", 0.0, False
        eff_min_pred = max(16, int(gen_policy.min_predict_tokens)) if gen_policy is not None else 16
        prompt_str, stops, n_predict = self._build_prompt_checked(
            clipped, image, context, kind, emotion, min_pred=eff_min_pred, deadline_mono=eff_deadline,
            allow_drop_context=(gen_policy is None),
            glossary_pairs=glossary_pairs,
        )
        if n_predict < eff_min_pred:
            fb_r = "budget_exhausted" if (eff_deadline - time.perf_counter()) <= 0.05 else "context_exceeded"
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason=fb_r)
            return "", 0.0, False
        n_par = int(getattr(self, "n_parallel", 1) or 1)
        slot_id = slot_id_override if slot_id_override is not None else self._slot_for_kind(kind, image=image)
        if slot_id is not None and (slot_id < 0 or slot_id >= n_par):
            slot_id = None
        req_obj: dict[str, Any] = {
            "prompt": prompt_str,
            "temperature": 0,
            "n_predict": n_predict,
            "cache_prompt": True,
            "stream": False,
            "stop": stops,
        }
        if slot_id is not None:
            req_obj["id_slot"] = slot_id
        payload = json.dumps(req_obj)
        headers = {"Connection": "keep-alive", "Content-Type": "application/json", "Authorization": "Bearer " + self.key}
        t0 = time.perf_counter()
        data = None
        retries = _retry_offset
        loop_limit = 1 if (not allow_tx_retry or max_gen_attempts <= 1) else 2
        for attempt in range(loop_limit):
            rem = eff_deadline - time.perf_counter()
            if rem <= 0.05:
                ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="budget_exhausted"))
                return "", ms_err, False
            if attempt > 0:
                if rem < 0.15:
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="budget_exhausted"))
                    return "", ms_err, False
                retries += 1
            if not allow_tx_retry:
                self._drop_conn(None)
            conn = self._get_conn(rem)
            try:
                conn.request("POST", "/completion", payload, headers)
                r = conn.getresponse()
                raw_body = r.read()
                if r.status != 200:
                    self._drop_conn(conn)
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=f"http_{r.status}"))
                    return "", ms_err, False
                try:
                    conn._last_used_mono = time.perf_counter()
                except Exception:
                    pass
                data = json.loads(raw_body.decode("utf-8"))
                break
            except Exception as exc:
                self._drop_conn(conn)
                if attempt == loop_limit - 1:
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=f"exc_{type(exc).__name__}"))
                    return "", ms_err, False
        try:
            assert isinstance(data, dict)
            raw_out = (data.get("content") or "").strip()
 # Strip accidental wrapper echo if model repeats label (preserving nested `[[n]]` placeholders)
            out = _HY_ECHO_PREFIX_RE.sub("", raw_out).strip()
            ms = round((time.perf_counter() - t0) * 1000.0, 1)
            stop_type = str(data.get("stop_type") or "")
            stats = self._extract_timing_stats(ms, data.get("timings"), stop_type=stop_type, retry_count=retries, id_slot=slot_id, stream=False)
            ok = bool(out) and stop_type != "limit" and "<think>" not in out
 # Anti-prompt-leakage guard (ALL lengths — fixes R7 r7-paper-06-physics template leakage!):
 # If ANY output echoes prompt template markers (including wrapping the entire output inside
 # `[参考：...]` so stripping empties it), automatically retry cleanly without context;
 # if it still leaks, mark ok=False so leaked templates NEVER count as valid translations.
            has_official_glossary = "参考下面的翻译：\n" in prompt_str
            template_leaked = _is_hy_prompt_leaked(
                out,
                clipped=clipped,
                has_official_glossary=has_official_glossary,
                glossary_pairs=glossary_pairs,
            )
            wrapper_stripped_empty = bool(raw_out) and not out and stop_type != "limit" and "<think>" not in raw_out
            short_ctx_leaked = (
                bool(context) and not image and len(clipped) <= 64 and (
                    ("匿名化" in out and "anonym" not in clipped.lower())
                    or ("反应流" in out and "reaction" not in clipped.lower())
                )
            )
            if (ok and (template_leaked or short_ctx_leaked)) or wrapper_stripped_empty:
                if allow_echo_retry and (context or glossary_pairs or kind == "voice") and (eff_deadline - time.perf_counter()) >= 0.25:
                    zh2, ms2, ok2 = self.translate(
                        clipped, image=image, context="", timeout=max(0.25, eff_deadline - time.perf_counter()),
                        kind="", _retry_offset=retries + 1, slot_id_override=slot_id_override, deadline_mono=eff_deadline,
                        glossary_pairs=None,
                    )
                    if ok2 and zh2 and not _is_hy_prompt_leaked(zh2, clipped=clipped, has_official_glossary=False, glossary_pairs=None):
                        return zh2, round(ms + ms2, 1), True
 # Preserve actual retry_count from the nested retry attempt even when it still failed/leaked
                    s2 = self.get_last_stats()
                    stats["retry_count"] = max(retries + 1, int(s2.get("retry_count") or 0))
                stats["fallback_reason"] = "leak_guard"
                self._set_last_stats(**stats)
                return "", ms, False
            if not ok and not stats["fallback_reason"]:
                stats["fallback_reason"] = "limit" if stop_type == "limit" else ("think" if "<think>" in out else "empty")
            self._set_last_stats(**stats)
            return out, ms, ok
        except Exception as exc:
            ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
            self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=f"parse_{type(exc).__name__}"))
            return "", ms_err, False

    def translate_stream(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        timeout: float = 15.0,
        on_partial: Any = None,
        min_emit_chars: int = 4,
        kind: str = "",
        emotion: str = "",
        _retry_offset: int = 0,
        _max_attempts: int = 2,
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
        gen_policy: ControlledGenerationPolicy | None = None,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, float, bool]:
        """SSE streaming translation (`stream: true`) with real HTTP socket abort cancellation & shared deadline budget."""
        allow_chunk = True if gen_policy is None else bool(gen_policy.allow_chunking)
        allow_tx_retry = True if gen_policy is None else bool(gen_policy.allow_transport_retry)
        allow_echo_retry = True if gen_policy is None else bool(gen_policy.allow_echo_retry)
        max_gen_attempts = 2 if gen_policy is None else max(1, int(gen_policy.max_generation_attempts))
        if gen_policy is not None and not gen_policy.allow_partial_emit:
            on_partial = None
        if not isinstance(text, str) or not text.strip():
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="empty")
            return "", 0.0, False
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="cancelled")
            return "", 0.0, False
        if _max_attempts <= 0 or _retry_offset >= 2:
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="retry_limit")
            return "", 0.0, False
        raw_stripped = text.strip()
        if len(raw_stripped) > 4000:
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="text_too_long")
            return "", 0.0, False
        tok_budget = self._chunk_token_budget()
        eff_deadline = deadline_mono if deadline_mono is not None else (time.perf_counter() + max(0.5, float(timeout)))
        if allow_chunk and (len(raw_stripped) > 360 or (tok_budget > 0 and self._estimate_tokens(raw_stripped) > tok_budget)):
            chunks = self._split_translation_chunks(raw_stripped, max_tokens=tok_budget)
            if len(chunks) > 1:
                outs: list[str] = []
                total_ms = 0.0
                total_retries = _retry_offset
                prompt_tok = 0
                gen_tok = 0
                prompt_ms_sum = 0.0
                decode_ms_sum = 0.0
                server_wait_sum = 0.0
                first_ttft: float | None = None
                last_slot: Any = slot_id_override
                for idx_c, ch in enumerate(chunks):
                    if cancel_handle is not None and cancel_handle.is_cancelled():
                        self._set_last_stats(retry_count=total_retries, stop_type="", id_slot=last_slot, stream=True, fallback_reason="cancelled")
                        return "", round(total_ms, 1), False
                    rem = eff_deadline - time.perf_counter()
                    if rem < 0.15:
                        self._set_last_stats(retry_count=total_retries, stop_type="", id_slot=last_slot, stream=True, fallback_reason="budget_exhausted")
                        return "", round(total_ms, 1), False
                    ctx_c = context
                    prefix_zh = ""
                    for part_zh in outs:
                        if not prefix_zh:
                            prefix_zh = part_zh
                        elif prefix_zh[-1] in "。！？；：、，":
                            prefix_zh += part_zh
                        else:
                            prefix_zh += " " + part_zh

                    def _chunk_partial(p_zh: str, _pref: str = prefix_zh) -> None:
                        if on_partial:
                            if not _pref:
                                on_partial(p_zh)
                            elif _pref[-1] in "。！？；：、，":
                                on_partial((_pref + p_zh).strip())
                            else:
                                on_partial((_pref + " " + p_zh).strip())

                    zh_c, ms_c, ok_c = self.translate_stream(
                        ch, image=image, context=ctx_c, timeout=rem,
                        on_partial=_chunk_partial if on_partial else None,
                        min_emit_chars=min_emit_chars, kind=kind, emotion=emotion,
                        _retry_offset=0, cancel_handle=cancel_handle,
                        slot_id_override=slot_id_override, deadline_mono=eff_deadline,
                    )
                    sc = self.get_last_stats()
                    if first_ttft is None and sc.get("ttft_ms") is not None:
                        first_ttft = float(sc["ttft_ms"])
                    total_ms += ms_c
                    total_retries += int(sc.get("retry_count") or 0)
                    prompt_tok += int(sc.get("prompt_tokens") or 0)
                    gen_tok += int(sc.get("generated_tokens") or 0)
                    prompt_ms_sum += float(sc.get("prompt_ms") or 0.0)
                    decode_ms_sum += float(sc.get("decode_ms") or 0.0)
                    server_wait_sum += float(sc.get("server_wait_ms") or 0.0)
                    if sc.get("id_slot") is not None:
                        last_slot = sc["id_slot"]
                    if not ok_c or not zh_c:
                        sc["retry_count"] = total_retries
                        self._set_last_stats(**sc)
                        return "", round(total_ms, 1), False
                    outs.append(zh_c.strip())
                self._set_last_stats(
                    prompt_tokens=prompt_tok,
                    generated_tokens=gen_tok,
                    prompt_ms=round(prompt_ms_sum, 1),
                    ttft_ms=first_ttft,
                    decode_ms=round(decode_ms_sum, 1),
                    server_wait_ms=round(server_wait_sum, 1),
                    id_slot=last_slot,
                    retry_count=total_retries,
                    stop_type="chunked",
                    stream=True,
                    fallback_reason="",
                )
                joined = ""
                for part_zh in outs:
                    if not joined:
                        joined = part_zh
                    elif joined[-1] in "。！？；：、，":
                        joined += part_zh
                    else:
                        joined += " " + part_zh
                return joined, round(total_ms, 1), True
        clipped = raw_stripped
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._set_last_stats(retry_count=_retry_offset, stop_type="cancelled", id_slot=slot_id_override, stream=True, fallback_reason="cancelled")
            return "", 0.0, False
        if (eff_deadline - time.perf_counter()) <= 0.05:
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason="budget_exhausted")
            return "", 0.0, False
        eff_min_pred = max(16, int(gen_policy.min_predict_tokens)) if gen_policy is not None else 16
        prompt_str, stops, n_predict = self._build_prompt_checked(
            clipped, image, context, kind, emotion, min_pred=eff_min_pred, deadline_mono=eff_deadline,
            allow_drop_context=(gen_policy is None),
            glossary_pairs=glossary_pairs,
        )
        if n_predict < eff_min_pred:
            fb_r = "budget_exhausted" if (eff_deadline - time.perf_counter()) <= 0.05 else "context_exceeded"
            self._set_last_stats(retry_count=_retry_offset, stop_type="", id_slot=slot_id_override, stream=True, fallback_reason=fb_r)
            return "", 0.0, False
        n_par = int(getattr(self, "n_parallel", 1) or 1)
        slot_id = slot_id_override if slot_id_override is not None else self._slot_for_kind(kind, image=image)
        if slot_id is not None and (slot_id < 0 or slot_id >= n_par):
            slot_id = None
        if cancel_handle is not None:
            cancel_handle.id_slot = slot_id
        req_obj: dict[str, Any] = {
            "prompt": prompt_str,
            "temperature": 0,
            "n_predict": n_predict,
            "cache_prompt": True,
            "stream": True,
            "stop": stops,
        }
        if slot_id is not None:
            req_obj["id_slot"] = slot_id
        payload = json.dumps(req_obj)
        headers = {"Connection": "keep-alive", "Content-Type": "application/json", "Authorization": "Bearer " + self.key}
        has_official_glossary = "参考下面的翻译：\n" in prompt_str
        punct_re = re.compile(r"[，。！？；、…,.!?;:]$")
        t0 = time.perf_counter()
        acc = ""
        last_emit_len = 0
        stop_type = ""
        saw_stop = False
        parse_error = False
        first_tok_ms: float | None = None
        last_timings: dict[str, Any] | None = None
        retries = _retry_offset
        attempts_budget = (
            1
            if (not allow_tx_retry or max_gen_attempts <= 1)
            else max(0, min(int(_max_attempts), max_gen_attempts - _retry_offset))
        )
        max_retries = 0 if not allow_tx_retry else max(0, attempts_budget - 1)
        eff_handle = cancel_handle if cancel_handle is not None else RequestCancelHandle()
        for attempt in range(attempts_budget):
            if eff_handle.is_cancelled():
                ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type="cancelled", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="cancelled"))
                return "", ms_c, False
            rem = eff_deadline - time.perf_counter()
            if rem <= 0.05 or (attempt > 0 and rem < 0.25):
                ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_err, last_timings, retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="budget_exhausted"))
                return "", ms_err, False
            if attempt > 0:
                retries += 1
                acc = ""
                last_emit_len = 0
                stop_type = ""
                saw_stop = False
                parse_error = False
                on_partial = None
            if not allow_tx_retry:
                self._drop_conn(None)
            conn = self._get_conn(rem)
            if not eff_handle.bind_conn(conn):
                self._drop_conn(conn)
                reason = "budget_exhausted" if eff_handle.is_deadline_expired() else "cancelled"
                ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type=reason, retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason=reason))
                return "", ms_c, False
            watchdog = threading.Timer(max(0.01, rem), eff_handle.abort_for_deadline)
            watchdog.daemon = True
            watchdog.start()
            got_response = False
            try:
                if not eff_handle.begin_send(conn):
                    reason = "budget_exhausted" if eff_handle.is_deadline_expired() else "cancelled"
                    ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type=reason, retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason=reason))
                    return "", ms_c, False
                conn.request("POST", "/completion", payload, headers)
                if eff_deadline - time.perf_counter() <= 0.0:
                    eff_handle.abort_for_deadline()
                    raise TimeoutError("deadline_before_response")
                r = conn.getresponse()
                if r.status != 200:
                    try:
                        r.read()
                    except Exception:
                        self._drop_conn(conn)
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=True, fallback_reason=f"http_{r.status}"))
                    return "", ms_err, False
                while True:
                    if eff_handle.is_cancelled():
                        ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                        self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type="cancelled", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="cancelled"))
                        return "", ms_c, False
                    rem_loop = eff_deadline - time.perf_counter()
                    if eff_handle.is_deadline_expired() or rem_loop <= 0.0:
                        eff_handle.abort_for_deadline()
                        ms_d = round((time.perf_counter() - t0) * 1000.0, 1)
                        self._set_last_stats(**self._extract_timing_stats(ms_d, last_timings, stop_type="timeout", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="budget_exhausted"))
                        return "", ms_d, False
                    sock = getattr(conn, "sock", None)
                    if sock is not None:
                        try:
                            sock.settimeout(max(0.02, rem_loop))
                        except OSError:
                            pass
                    raw_line = r.readline()
                    if not raw_line:
                        break
                    line = raw_line.decode("utf-8", errors="ignore").strip()
                    if not line.startswith("data:"):
                        continue
                    body = line[5:].strip()
                    if not body or body == "[DONE]":
                        continue
                    try:
                        ev = json.loads(body)
                    except Exception:
                        parse_error = True
                        continue
                    if not isinstance(ev, dict):
                        parse_error = True
                        continue
                    if isinstance(ev.get("timings"), dict):
                        last_timings = ev["timings"]
                    delta = ev.get("content") or ""
                    if delta:
                        if first_tok_ms is None:
                            first_tok_ms = (time.perf_counter() - t0) * 1000.0
                        acc += delta
                        cleaned = _HY_ECHO_PREFIX_RE.sub("", acc).strip()
                        grown = len(cleaned) - last_emit_len
                        should_emit = (grown >= min_emit_chars) or (grown >= 2 and bool(punct_re.search(cleaned)))
                        if on_partial and should_emit and "<think>" not in cleaned and not _is_hy_prompt_leaked(
                            cleaned, clipped=clipped, has_official_glossary=has_official_glossary, glossary_pairs=glossary_pairs
                        ):
                            last_emit_len = len(cleaned)
                            try:
                                on_partial(cleaned)
                            except Exception:
                                pass
                    if ev.get("stop") is True:
                        saw_stop = True
                        stop_type = str(ev.get("stop_type") or "stop")
                try:
                    r.read()
                    try:
                        conn._last_used_mono = time.perf_counter()
                    except Exception:
                        pass
                except Exception:
                    self._drop_conn(conn)
                got_response = True
            except Exception as exc:
                self._drop_conn(conn)
                if eff_handle.is_cancelled():
                    ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type="cancelled", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="cancelled"))
                    return "", ms_c, False
                if eff_handle.is_deadline_expired() or (eff_deadline - time.perf_counter()) <= 0.0:
                    ms_d = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_d, last_timings, stop_type="timeout", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="budget_exhausted"))
                    return "", ms_d, False
                if attempt >= max_retries or (eff_deadline - time.perf_counter()) < 0.25:
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, last_timings, retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason=f"sse_exc_{type(exc).__name__}"))
                    return "", ms_err, False
            finally:
                watchdog.cancel()
                if eff_handle.unbind_conn(conn):
                    self._drop_conn(conn)
            if got_response:
                break
        if eff_handle.is_cancelled():
            ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
            self._set_last_stats(**self._extract_timing_stats(ms_c, last_timings, stop_type="cancelled", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="cancelled"))
            return "", ms_c, False
        if eff_handle.is_deadline_expired():
            ms_d = round((time.perf_counter() - t0) * 1000.0, 1)
            self._set_last_stats(**self._extract_timing_stats(ms_d, last_timings, stop_type="timeout", retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True, fallback_reason="budget_exhausted"))
            return "", ms_d, False
        raw_out = acc.strip()
        out = _HY_ECHO_PREFIX_RE.sub("", raw_out).strip()
        ms = round((time.perf_counter() - t0) * 1000.0, 1)
        stats = self._extract_timing_stats(ms, last_timings, stop_type=stop_type, retry_count=retries, id_slot=slot_id, ttft_ms=first_tok_ms, stream=True)
        ok = bool(out) and saw_stop and (not parse_error) and stop_type != "limit" and "<think>" not in out
        wrapper_stripped_empty = bool(raw_out) and not out and saw_stop and (not parse_error) and stop_type != "limit" and "<think>" not in raw_out
        if (ok and _is_hy_prompt_leaked(out, clipped=clipped, has_official_glossary=has_official_glossary, glossary_pairs=glossary_pairs)) or wrapper_stripped_empty:
            rem_attempts = 0 if not allow_echo_retry else (2 - (retries + 1))
            if rem_attempts > 0 and (context or glossary_pairs or kind == "voice") and (eff_deadline - time.perf_counter()) >= 0.25 and not eff_handle.is_cancelled():
                zh2, ms2, ok2 = self.translate_stream(
                    clipped, image=image, context="", timeout=max(0.25, eff_deadline - time.perf_counter()),
                    on_partial=None, kind="", _retry_offset=retries + 1, _max_attempts=rem_attempts,
                    cancel_handle=eff_handle, slot_id_override=slot_id_override, deadline_mono=eff_deadline,
                    glossary_pairs=None,
                )
                if ok2 and zh2 and not _is_hy_prompt_leaked(zh2, clipped=clipped, has_official_glossary=False, glossary_pairs=None):
                    return zh2, round(ms + ms2, 1), True
                s2 = self.get_last_stats()
                stats["retry_count"] = max(retries + 1, int(s2.get("retry_count") or 0))
            stats["fallback_reason"] = "leak_guard"
            self._set_last_stats(**stats)
            return "", ms, False
        if not ok and not stats["fallback_reason"]:
            if parse_error:
                stats["fallback_reason"] = "sse_parse_error"
            elif not saw_stop:
                stats["fallback_reason"] = "incomplete_stream"
            elif stop_type == "limit":
                stats["fallback_reason"] = "limit"
            elif "<think>" in out:
                stats["fallback_reason"] = "think"
            else:
                stats["fallback_reason"] = "empty"
        self._set_last_stats(**stats)
        return out, ms, ok

    def translate_batch(
        self,
        items: list[dict[str, Any]],
        timeout: float = 8.0,
        slot_id_override: int | None = None,
        cancel_handle: RequestCancelHandle | None = None,
        deadline_mono: float | None = None,
    ) -> tuple[list[tuple[str, bool]], float, bool]:
        """Bounded micro-batch translation using numbered lines (1..N).
        Returns ([(zh, line_ok), ...], batch_ms, batch_parse_ok).
        Strictly validates line count, numbering, Han presence, and numeric fidelity per item!
        """
        n = len(items)
        if n == 0:
            return [], 0.0, True
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._set_last_stats(retry_count=0, stop_type="cancelled", id_slot=slot_id_override, stream=False, fallback_reason="cancelled")
            return [("", False)] * n, 0.0, False
        if n == 1:
            zh, ms, ok = self.translate(
                str(items[0].get("text", "")),
                image=(items[0].get("kind") == "image"),
                context=str(items[0].get("context") or ""),
                timeout=timeout,
                kind=str(items[0].get("kind") or ""),
                cancel_handle=cancel_handle,
                slot_id_override=slot_id_override,
                deadline_mono=deadline_mono,
            )
            return [(zh, ok)], ms, ok
        lines_in = []
        for idx, it in enumerate(items, 1):
            t_raw = str(it.get("text", "")).replace("\r", " ").replace("\n", " ").replace("<", "＜").replace(">", "＞").strip()
            if len(t_raw) > 220:
                self._set_last_stats(retry_count=0, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason="batch_item_too_long")
                return [("", False)] * n, 0.0, False
            lines_in.append(f"[{idx}] {t_raw}")
        joined = "\n".join(lines_in)
        prompt = (
            "<｜hy_User｜>将下面每一行独立翻译成简洁自然的简体中文。严格按原编号 [1] 到 ["
            + str(n)
            + "] 逐行输出，每行只输出译文，不要合并、不要漏行、不要解释，保留所有阿拉伯数字、专名和符号：\n\n"
            + joined
            + "<｜hy_Assistant｜>"
        )
        raw_max_tok = max(128, min(640, sum(max(24, len(str(it.get("text", ""))) + 16) for it in items)))
        eff_deadline = deadline_mono if deadline_mono is not None else (time.perf_counter() + max(0.5, float(timeout)))
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._set_last_stats(retry_count=0, stop_type="cancelled", id_slot=slot_id_override, stream=False, fallback_reason="cancelled")
            return [("", False)] * n, 0.0, False
        if (eff_deadline - time.perf_counter()) <= 0.05:
            self._set_last_stats(retry_count=0, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason="budget_exhausted")
            return [("", False)] * n, 0.0, False
        slot_ctx = self._effective_slot_ctx()
        tok_count, _, tok_reason = self._count_prompt_tokens_detail(prompt, deadline_mono=eff_deadline, min_pred=max(24, raw_max_tok))
        avail_tok = slot_ctx - (tok_count + 8)
        if tok_reason == "budget_exhausted" or avail_tok < 24:
            fb_r = "budget_exhausted" if tok_reason == "budget_exhausted" else "context_exceeded"
            self._set_last_stats(retry_count=0, stop_type="", id_slot=slot_id_override, stream=False, fallback_reason=fb_r)
            return [("", False)] * n, 0.0, False
        max_tok = min(raw_max_tok, avail_tok)
        n_par = int(getattr(self, "n_parallel", 1) or 1)
        slot_id = slot_id_override if slot_id_override is not None else self._slot_for_kind(str(items[0].get("kind") or "chat"))
        if slot_id is not None and (slot_id < 0 or slot_id >= n_par):
            slot_id = None
        req_obj: dict[str, Any] = {
            "prompt": prompt,
            "temperature": 0,
            "n_predict": max_tok,
            "cache_prompt": True,
            "stream": False,
            "stop": ["<|im_end|>", "<end_of_turn>", "<｜hy_place▁holder▁no▁2｜>"],
        }
        if slot_id is not None:
            req_obj["id_slot"] = slot_id
        payload = json.dumps(req_obj)
        t0 = time.perf_counter()
        headers = {"Connection": "keep-alive", "Content-Type": "application/json", "Authorization": "Bearer " + self.key}
        data = None
        retries = 0
        eff_handle = cancel_handle if cancel_handle is not None else RequestCancelHandle()
        for attempt in range(2):
            if eff_handle.is_cancelled():
                ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_c, None, stop_type="cancelled", retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="cancelled"))
                return [("", False)] * n, ms_c, False
            rem = eff_deadline - time.perf_counter()
            if rem <= 0.05 or (attempt > 0 and rem < 0.2):
                ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="budget_exhausted"))
                return [("", False)] * n, ms_err, False
            if attempt > 0:
                retries += 1
            conn = self._get_conn(rem)
            if not eff_handle.bind_conn(conn):
                self._drop_conn(conn)
                reason = "budget_exhausted" if eff_handle.is_deadline_expired() else "cancelled"
                ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                self._set_last_stats(**self._extract_timing_stats(ms_c, None, stop_type=reason, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=reason))
                return [("", False)] * n, ms_c, False
            watchdog = threading.Timer(max(0.01, rem), eff_handle.abort_for_deadline)
            watchdog.daemon = True
            watchdog.start()
            try:
                if not eff_handle.begin_send(conn):
                    reason = "budget_exhausted" if eff_handle.is_deadline_expired() else "cancelled"
                    ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_c, None, stop_type=reason, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=reason))
                    return [("", False)] * n, ms_c, False
                conn.request("POST", "/completion", payload, headers)
                r = conn.getresponse()
                raw_body = r.read()
                ms = round((time.perf_counter() - t0) * 1000.0, 1)
                if r.status != 200:
                    self._drop_conn(conn)
                    self._set_last_stats(**self._extract_timing_stats(ms, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=f"batch_http_{r.status}"))
                    return [("", False)] * n, ms, False
                try:
                    conn._last_used_mono = time.perf_counter()
                except Exception:
                    pass
                data = json.loads(raw_body.decode("utf-8"))
                break
            except Exception as exc:
                self._drop_conn(conn)
                if eff_handle.is_cancelled():
                    ms_c = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_c, None, stop_type="cancelled", retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="cancelled"))
                    return [("", False)] * n, ms_c, False
                if eff_handle.is_deadline_expired() or (eff_deadline - time.perf_counter()) <= 0.0:
                    ms_d = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_d, None, stop_type="timeout", retry_count=retries, id_slot=slot_id, stream=False, fallback_reason="budget_exhausted"))
                    return [("", False)] * n, ms_d, False
                if attempt == 1:
                    ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
                    self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=slot_id, stream=False, fallback_reason=f"batch_exc_{type(exc).__name__}"))
                    return [("", False)] * n, ms_err, False
            finally:
                watchdog.cancel()
                if eff_handle.unbind_conn(conn):
                    self._drop_conn(conn)
        try:
            assert isinstance(data, dict)
            ms = round((time.perf_counter() - t0) * 1000.0, 1)
            stop_type = str(data.get("stop_type") or "")
            self._set_last_stats(**self._extract_timing_stats(ms, data.get("timings"), stop_type=stop_type, retry_count=retries, id_slot=None, stream=False))
            out = (data.get("content") or "").strip()
            if not out or "<think>" in out or stop_type == "limit":
                return [("", False)] * n, ms, False
            parsed: dict[int, str] = {}
            for raw_line in out.splitlines():
                m = re.match(r"^\s*\[(\d+)\]\s*(.+?)\s*$", raw_line)
                if m:
                    k = int(m.group(1))
                    if 1 <= k <= n and k not in parsed:
                        parsed[k] = m.group(2).strip()
            results: list[tuple[str, bool]] = []
            for idx, it in enumerate(items, 1):
                zh = parsed.get(idx, "")
                src = str(it.get("text", ""))
                ok = (
                    bool(zh)
                    and bool(re.search(r"[\u3400-\u9fff]", zh))
                    and _batch_nums_compatible(src, zh)
                    and "[⁇]" not in zh
                )
                results.append((zh if ok else "", ok))
            return results, ms, all(ok for _, ok in results)
        except Exception as exc:
            ms_err = round((time.perf_counter() - t0) * 1000.0, 1)
            self._set_last_stats(**self._extract_timing_stats(ms_err, None, retry_count=retries, id_slot=None, stream=False, fallback_reason=f"batch_parse_{type(exc).__name__}"))
            return [("", False)] * n, ms_err, False

    def is_alive(self) -> bool:
        child = getattr(self, "child", None)
        return child is not None and child.poll() is None

    def stop(self) -> None:
        stop_err: Exception | None = None
        child = getattr(self, "child", None)
        if child is not None and child.poll() is None:
            try:
                child.terminate()
                try:
                    child.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    child.kill()
                    try:
                        child.wait(timeout=2)
                    except (subprocess.TimeoutExpired, OSError) as exc:
                        stop_err = exc
            except OSError as exc:
                stop_err = exc
        still_alive = child is not None and child.poll() is None
        close_job(getattr(self, "job", 0))
        self.job = 0
        if getattr(self, "_lease", None) and not self._lease.closed:
            try:
                self._lease.seek(0)
                msvcrt.locking(self._lease.fileno(), msvcrt.LK_UNLCK, 1)
            except OSError:
                pass
            self._lease.close()
        if still_alive:
            pid = getattr(child, "pid", "unknown")
            raise RuntimeError(f"mt_stop_failed:pid={pid}") from stop_err
        if stop_err is not None and child is not None and child.poll() is None:
            raise RuntimeError(f"mt_stop_failed:{type(stop_err).__name__}") from stop_err


def normalize_asr_lang(raw: str | None) -> str:
    """Normalize explicit/auto ASR language code across frontend and daemon (supports 2-letter ISO, 'yue', BCP-47)."""
    s = str(raw or "auto").strip().split("-")[0].split("_")[0].lower()
    if s and s != "auto" and ((len(s) == 2 and s.isascii() and s.isalpha()) or s == "yue"):
        return s
    return "auto"


class VoiceSessionState:
    """Per-connection isolated voice state (NEVER shared across clients or connections)."""

    def __init__(
        self,
        session_id: str = "",
        rolling_prompt: bool = True,
        lang_lock: bool = True,
        confirm_windows: int = 2,
        reset_low_prob: float = 0.45,
    ) -> None:
        self._lock = threading.Lock()
        self.session_id = session_id
        self.epoch = 0
        self.rolling_prompt_enabled = rolling_prompt
        self.lang_lock_enabled = lang_lock
        self.confirm_windows = confirm_windows
        self.reset_low_prob = reset_low_prob
        self.rolling_prompt = ""
        self.last_speech_end_ms: float | None = None
        self.locked_lang: str | None = None
        self.probe_interval = 6
        self._since_probe = 0
        self._low_logprob_streak = 0
        self._cand_lang: str | None = None
        self._cand_streak = 0
        self._low_prob_streak = 0
        self._last_tail_words: list[str] = []
        self.lang_probes = 0
 # LocalAgreement-2 streaming prefix state (strictly per-connection!)
        self._la_prev_tokens: list[str] = []
        self._la_committed_len = 0
        self._la_committed_text = ""
 # P1-C: bounded SenseVoice -> multilingual CT2 fallback cache (strictly per media session; cleared on reset())
        self.auto_multilingual_fallback = False
        self._sv_fail_streak = 0
        self._ct2_fallback_cooldown_until = 0.0

    @staticmethod
    def is_hallucination(text: str) -> bool:
        t = (text or "").strip()
        if not t:
            return True
        low = re.sub(r"[^a-z0-9\u3400-\u9fff\s]", " ", t.lower())
        low = re.sub(r"\s+", " ", low).strip()
        if not low:
            return True
        if re.search(r"^(?:thank(?:s| you)(?: so much| very much)? for watching|please (?:like and )?subscribe|subscribe to (?:my|the) channel|subtitles by |transcribed by |amara org|www\.)", low):
            return True
        if re.search(r"\b(\w+(?:\s+\w+){0,2})(?:\s+\1){2,}\b", low):
            return True
        return False

    def dedup_overlap_prefix(self, text: str, had_overlap: bool) -> str:
        t = (text or "").strip()
        if not had_overlap or not t or not self._last_tail_words:
            return t
        raw_words = t.split()
        norm_new = [re.sub(r"^[^\w]+|[^\w]+$", "", w.lower()) for w in raw_words]
        tail = self._last_tail_words
        max_k = min(6, len(tail), len(norm_new))
        for k in range(max_k, 0, -1):
            if tail[-k:] == norm_new[:k] and any(norm_new[:k]):
                rest = " ".join(raw_words[k:]).strip()
                return rest if rest else ""
        return t

    def reset(self, new_session: str | None = None) -> int:
        with self._lock:
            self.epoch += 1
            if new_session is not None:
                self.session_id = new_session
            self.rolling_prompt = ""
            self.last_speech_end_ms = None
            self.locked_lang = None
            self._since_probe = 0
            self._low_logprob_streak = 0
            self._cand_lang = None
            self._cand_streak = 0
            self._low_prob_streak = 0
            self._last_tail_words = []
            self.lang_probes = 0
            self._la_prev_tokens = []
            self._la_committed_len = 0
            self._la_committed_text = ""
            self.auto_multilingual_fallback = False
            self._sv_fail_streak = 0
            self._ct2_fallback_cooldown_until = 0.0
            return self.epoch

    def is_auto_multilingual_fallback(self) -> bool:
        with self._lock:
            return bool(self.auto_multilingual_fallback)

    def clear_auto_fallback_with_cooldown(self, cooldown_s: float = 60.0) -> None:
        with self._lock:
            self.auto_multilingual_fallback = False
            self._sv_fail_streak = 0
            self._ct2_fallback_cooldown_until = time.monotonic() + max(1.0, float(cooldown_s))

    def record_sensevoice_probe(
        self,
        expected_epoch: int,
        det_lang: str,
        lang_prob: float,
        text: str,
        forced_lang: str | None,
        is_preview: bool,
        was_hallucination: bool = False,
    ) -> bool:
        """Bounded auto-mode probe on SenseVoice: escalate to multilingual CT2 on unsupported language or low confidence.
        Strict no-op when user explicitly forced a language or on preview drafts. Cleared immediately by reset()."""
        if forced_lang or is_preview:
            return False
        with self._lock:
            if self.epoch != expected_epoch or self.auto_multilingual_fallback:
                return False
            if time.monotonic() < self._ct2_fallback_cooldown_until:
                return False
            dl = normalize_asr_lang(det_lang) if det_lang not in ("", "auto", "nospeech") else str(det_lang or "").strip().lower()
            if dl and dl not in ("auto", "zh", "en", "ja", "ko", "yue", "nospeech"):
                self.auto_multilingual_fallback = True
                self.locked_lang = None
                self.rolling_prompt = ""
                self._cand_lang = None
                self._cand_streak = 0
                self._sv_fail_streak = 0
                return True
            stripped = str(text or "").strip()
            low_or_bad = (
                bool(was_hallucination)
                or (dl == "nospeech")
                or (float(lang_prob or 0.0) < 0.45)
                or (not stripped)
                or self.is_hallucination(stripped)
            )
            if low_or_bad:
                self._sv_fail_streak += 1
                if self._sv_fail_streak >= 2:
                    self.auto_multilingual_fallback = True
                    self.locked_lang = None
                    self.rolling_prompt = ""
                    self._cand_lang = None
                    self._cand_streak = 0
                    self._sv_fail_streak = 0
                    return True
            else:
                self._sv_fail_streak = 0
            return False

    def reset_utterance_la(self) -> None:
        with self._lock:
            self._la_prev_tokens = []
            self._la_committed_len = 0
            self._la_committed_text = ""

    def trim_unsafe_preview_tail(self, text: str) -> str:
        """Trim trailing negation/digit/correction cues from single-shot preview drafts so polarity never flips."""
        raw = (text or "").strip()
        if not raw:
            return ""
 # 日/韩/泰/中等无空格语种直接放行（字符数 >= 4）
        if " " not in raw:
            if len(raw) >= 4 and re.search(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]", raw):
                return raw
            return ""
        unsafe_tail = frozenset({
            "no", "not", "never", "none", "don't", "dont", "can't", "cant", "won't", "wont",
            "didn't", "didnt", "isn't", "isnt", "aren't", "arent", "cannot", "without", "unless",
            "but", "however", "actually", "sorry", "wait", "and", "or", "if",
        })
        toks = raw.split()
        while toks:
            t = toks[-1].lower().strip(".,!?;:")
            if t in unsafe_tail or re.fullmatch(r"[\d.,%$€¥]+", toks[-1]):
                toks.pop()
            else:
                break
        return " ".join(toks).strip() if len(toks) >= 2 else ""

    def update_local_agreement(self, text: str) -> str:
        """Whisper-Streaming LocalAgreement-2 longest-common-prefix commit.
        Refuses to commit trailing negation/number/incomplete conjunction tokens so live speech never flips polarity!
        """
        unsafe_tail = frozenset({
            "no", "not", "never", "none", "don't", "dont", "can't", "cant", "won't", "wont",
            "didn't", "didnt", "isn't", "isnt", "aren't", "arent", "cannot", "without", "unless",
            "but", "however", "actually", "sorry", "wait", "actually,", "no,",
        })
        toks = (text or "").strip().split()
        with self._lock:
            prev = self._la_prev_tokens
            self._la_prev_tokens = toks
            if not prev or not toks:
                return self._la_committed_text
            lcp = 0
            lim = min(len(prev), len(toks))
            while lcp < lim and prev[lcp].lower().strip(".,!?;:") == toks[lcp].lower().strip(".,!?;:"):
                lcp += 1
 # Guard: do NOT advance commit frontier across trailing negation, bare digit, or correction cue
            while lcp > self._la_committed_len:
                tail_tok = toks[lcp - 1].lower().strip(".,!?;:")
                if tail_tok in unsafe_tail or re.fullmatch(r"[\d.,%$€¥]+", toks[lcp - 1]):
                    lcp -= 1
                else:
                    break
            if lcp > self._la_committed_len:
                self._la_committed_len = lcp
                self._la_committed_text = " ".join(toks[:lcp])
            return self._la_committed_text

    def maybe_reset_rolling_prompt_on_gap(self, onset_ms: float | None, max_gap_ms: float = 3500.0) -> bool:
        """Clear stale rolling_prompt when silence between utterances exceeds max_gap_ms (3.5s)."""
        if onset_ms is None:
            return False
        with self._lock:
            if self.last_speech_end_ms is not None and (onset_ms - self.last_speech_end_ms) > max_gap_ms:
                self.rolling_prompt = ""
                return True
            return False

    def mark_speech_end(self, speech_end_ms: float | None) -> None:
        if speech_end_ms is None:
            return
        with self._lock:
            if self.last_speech_end_ms is None or speech_end_ms > self.last_speech_end_ms:
                self.last_speech_end_ms = speech_end_ms

    def current_epoch(self) -> int:
        with self._lock:
            return self.epoch

    def snapshot_for_infer(
        self,
        forced_lang: str | None = None,
        is_preview: bool = False,
        expected_epoch: int | None = None,
    ) -> tuple[int, str | None, str | None, bool] | None:
        with self._lock:
            if expected_epoch is not None and self.epoch != expected_epoch:
                return None
            ep = self.epoch
            is_probe = False
            if forced_lang:
                lang_arg = forced_lang
            elif self.lang_lock_enabled and self.locked_lang is not None:
                if not is_preview and self._since_probe >= self.probe_interval:
 # 周期无锁探针：避免 faster-whisper 传入 language 时恒返回 1.0 导致死锁
                    lang_arg = None
                    is_probe = True
                else:
                    lang_arg = self.locked_lang
            else:
                lang_arg = None
            prompt_arg = (
                self.rolling_prompt[-220:]
                if (self.rolling_prompt_enabled and self.rolling_prompt and not is_preview)
                else None
            )
            return ep, lang_arg, prompt_arg, (is_probe or lang_arg is None)

    def commit_result(
        self,
        expected_epoch: int,
        det_lang: str,
        lang_prob: float,
        text: str,
        is_preview: bool,
        forced_lang: str | None,
        counted_probe: bool,
        avg_logprob: float = 0.0,
    ) -> bool:
        with self._lock:
            if self.epoch != expected_epoch:
                return False
            if counted_probe:
                self.lang_probes += 1
            hallu = self.is_hallucination(text) or (avg_logprob < -1.0 and len(tokenize_words(text)) <= 4)
            if self.lang_lock_enabled and not forced_lang and not is_preview:
                if self.locked_lang is None:
                    if text and not hallu:
                        if det_lang == self._cand_lang:
                            self._cand_streak += 1
                        else:
                            self._cand_lang = det_lang
                            self._cand_streak = 1
                        if self._cand_streak >= self.confirm_windows and lang_prob >= 0.7:
                            self.locked_lang = det_lang
                            self._low_prob_streak = 0
                            self._low_logprob_streak = 0
                            self._since_probe = 0
                else:
                    if counted_probe:
                        self._since_probe = 0
                        if det_lang and det_lang != self.locked_lang and lang_prob >= 0.72 and text and not hallu:
                            self.locked_lang = det_lang
                            self.rolling_prompt = ""
                            self._cand_lang = det_lang
                            self._cand_streak = self.confirm_windows
                            self._low_prob_streak = 0
                            self._low_logprob_streak = 0
                        elif not text or hallu or avg_logprob < -0.85:
                            self._low_logprob_streak += 1
                    else:
                        self._since_probe += 1
                        if not text or hallu or avg_logprob < -0.85:
                            self._low_logprob_streak += 1
                        else:
                            self._low_logprob_streak = 0
                    if self._low_logprob_streak >= 2:
                        self.locked_lang = None
                        self.rolling_prompt = ""
                        self._cand_lang = None
                        self._cand_streak = 0
                        self._low_prob_streak = 0
                        self._low_logprob_streak = 0
                        self._since_probe = 0
                    elif lang_prob < self.reset_low_prob:
                        self.locked_lang = None
                        self.rolling_prompt = ""
                        self._cand_lang = None
                        self._cand_streak = 0
                        self._low_prob_streak = 0
                        self._low_logprob_streak = 0
                        self._since_probe = 0
                    elif lang_prob < 0.65:
                        self._low_prob_streak += 1
                        if self._low_prob_streak >= 2:
                            self.locked_lang = None
                            self.rolling_prompt = ""
                            self._cand_lang = None
                            self._cand_streak = 0
                            self._low_prob_streak = 0
                            self._low_logprob_streak = 0
                            self._since_probe = 0
                    else:
                        self._low_prob_streak = 0
            if self.rolling_prompt_enabled and not is_preview and text and not hallu:
                if unique_word_ratio(text) > 0.38:
                    self.rolling_prompt = (self.rolling_prompt + " " + text).strip()[-240:]
            if not is_preview and text and not hallu:
                norm_ws = [re.sub(r"^[^\w]+|[^\w]+$", "", w.lower()) for w in text.split()]
                self._last_tail_words = [w for w in norm_ws if w][-8:]
            return True


class MoonshineEnEngine:
    """CPU-only English Moonshine Streaming ASR (0 MB VRAM!).
    Strictly mutually exclusive with GPU CT2TurboEngine inside SharedModelHub.
    """

    def __init__(self, variant: str = "tiny_streaming_en") -> None:
        from moonshine_voice.transcriber import Transcriber
        from moonshine_voice.moonshine_api import ModelArch

        base = APP_ROOT / "models" / "moonshine" / "download.moonshine.ai" / "model"
        if variant == "small_streaming_en":
            mdir = base / "small-streaming-en" / "quantized_26_11_02"
            arch = ModelArch.SMALL_STREAMING
        else:
            mdir = base / "tiny-streaming-en" / "quantized_26_11_02"
            arch = ModelArch.TINY_STREAMING
        t0 = time.perf_counter()
        old_cwd = os.getcwd()
        try:
            os.chdir(str(mdir))
            self.transcriber = Transcriber(model_path=".", model_arch=arch, update_interval=0.24)
        finally:
            os.chdir(old_cwd)
        self.variant = variant
        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        self._infer_lock = threading.Lock()

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        if expected_epoch is not None and expected_epoch != session.current_epoch():
            return {"dropped_stale": True, "text": "", "lang": "en", "lang_prob": 0.0, "asr_ms": 0.0}
        t0 = time.perf_counter()
        with self._infer_lock:
            stream = self.transcriber.create_stream(update_interval=0.24)
            try:
                stream.start()
                stream.add_audio(audio_f32.astype(np.float32, copy=False).tolist(), 16000)
                tr = stream.stop()
                txt = " ".join((ln.text or "").strip() for ln in (getattr(tr, "lines", []) or []) if (ln.text or "").strip()).strip()
            finally:
                try:
                    stream.close()
                except Exception:
                    pass
        asr_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if expected_epoch is not None and expected_epoch != session.current_epoch():
            return {"dropped_stale": True, "text": "", "lang": "en", "lang_prob": 0.0, "asr_ms": asr_ms}
        return {
            "dropped_stale": False,
            "text": txt,
            "lang": "en",
            "lang_prob": 0.99,
            "used_locked_lang": True,
            "used_prompt": False,
            "asr_ms": asr_ms,
            "asr_engine": f"moonshine_{self.variant}_cpu",
        }

    def close(self) -> None:
        try:
            self.transcriber.close()
        except Exception:
            pass


class SherpaStreamingZipformerEngine:
    """CPU-only Sherpa-ONNX Streaming Zipformer English ASR (0 VRAM, opt-in).
    Benchmarked on R7 US/FR 20s clips (r12-zipformer-bench.json): accent/proper-noun WER is higher
    than CT2 Turbo, so kept strictly opt-in for VRAM-constrained sessions (default stays ct2).
    """

    def __init__(self, variant: str = "en_2023_06_26", num_threads: int = 4) -> None:
        import sherpa_onnx

        models_root = APP_ROOT / "models"
        mdir = models_root / ("sherpa-onnx-streaming-zipformer-en-20M-2023-02-17" if variant == "en_20m" else "sherpa-onnx-streaming-zipformer-en-2023-06-26")
        if not mdir.exists():
            raise RuntimeError(f"Sherpa Zipformer model dir missing: {mdir}")
        t0 = time.perf_counter()
        self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
            tokens=str(mdir / "tokens.txt"),
            encoder=str(next(mdir.glob("encoder*.int8.onnx"))),
            decoder=str(next(mdir.glob("decoder*.int8.onnx"))),
            joiner=str(next(mdir.glob("joiner*.int8.onnx"))),
            num_threads=num_threads,
            sample_rate=16000,
            feature_dim=80,
            enable_endpoint_detection=True,
            rule1_min_trailing_silence=2.0,
            rule2_min_trailing_silence=1.0,
            rule3_min_utterance_length=12.0,
            decoding_method="greedy_search",
            provider="cpu",
        )
        self.variant = variant
        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        self._infer_lock = threading.Lock()

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        if expected_epoch is not None and expected_epoch != session.current_epoch():
            return {"dropped_stale": True, "text": "", "lang": "en", "lang_prob": 0.0, "asr_ms": 0.0}
        t0 = time.perf_counter()
        pcm = audio_f32.astype(np.float32, copy=False)
        with self._infer_lock:
            st = self.recognizer.create_stream()
            chunk = 2560
            for pos in range(0, pcm.size, chunk):
                st.accept_waveform(16000, pcm[pos:pos + chunk])
                while self.recognizer.is_ready(st):
                    self.recognizer.decode_stream(st)
            if not is_preview:
                st.accept_waveform(16000, np.zeros(3200, dtype=np.float32))
                st.input_finished()
                while self.recognizer.is_ready(st):
                    self.recognizer.decode_stream(st)
            txt = self.recognizer.get_result(st).strip()
        asr_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        if expected_epoch is not None and expected_epoch != session.current_epoch():
            return {"dropped_stale": True, "text": "", "lang": "en", "lang_prob": 0.0, "asr_ms": asr_ms}
        if txt.isupper() and len(txt) > 3:
            txt = txt.capitalize()
        return {
            "dropped_stale": False,
            "text": txt,
            "lang": "en",
            "lang_prob": 0.99,
            "used_locked_lang": True,
            "used_prompt": False,
            "asr_ms": asr_ms,
            "asr_engine": f"sherpa_zipformer_{self.variant}_cpu",
        }

    def close(self) -> None:
        self.recognizer = None


class CT2TurboEngine:
    """Faster-Whisper Turbo int8_float32: shares ONLY model weights across sessions."""

    def __init__(
        self,
        model_dir: str | None = None,
        compute_type: str = "auto",
        device: str = "auto",
        rolling_prompt: bool = True,
        lang_lock: bool = True,
        confirm_windows: int = 2,
        reset_low_prob: float = 0.45,
    ) -> None:
        if not model_dir:
            model_dir = str(load_config().get("paths", {}).get("turboCt2Model", "models/whisper-turbo-ct2"))
        model_dir = str(resolve_app_path(model_dir))
        req_dev = str(device or "auto").strip().lower()
        req_ct = str(compute_type or "auto").strip().lower()
        if req_dev in ("auto", "cuda"):
            ensure_cuda_dlls()
        from faster_whisper import WhisperModel

        eff_dev = req_dev
        if eff_dev == "auto":
            try:
                import ctranslate2
                eff_dev = "cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu"
            except Exception:
                eff_dev = "cpu"
        eff_ct = ("int8" if eff_dev == "cpu" else "int8_float32") if req_ct in ("", "auto") else req_ct
        if eff_dev == "cpu" and eff_ct in ("int8_float32", "float16"):
            eff_ct = "int8"

        t0 = time.perf_counter()
        try:
            self.model = WhisperModel(model_dir, device=eff_dev, compute_type=eff_ct)
        except Exception:
            if req_dev != "auto" or eff_dev == "cpu":
                raise
            eff_dev, eff_ct = "cpu", "int8"
            self.model = WhisperModel(model_dir, device=eff_dev, compute_type=eff_ct)
        self.device = eff_dev
        self.compute_type = eff_ct
 # Single silent warmup so cold JIT doesn't distort steady-state latency
        segs, _ = self.model.transcribe(np.zeros(16000, dtype=np.float32), language="en", beam_size=1, vad_filter=False)
        list(segs)
        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        self._infer_lock = threading.Lock()
 # Legacy single-session fallback for older standalone scripts (NEVER used by --serve clients!)
        self._legacy_session = VoiceSessionState(
            "legacy", rolling_prompt=rolling_prompt, lang_lock=lang_lock,
            confirm_windows=confirm_windows, reset_low_prob=reset_low_prob,
        )

    def reset_session(self) -> None:
        self._legacy_session.reset("legacy")

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        snap = session.snapshot_for_infer(forced_lang=forced_lang, is_preview=is_preview, expected_epoch=expected_epoch)
        if snap is None:
            return {"dropped_stale": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": False, "used_prompt": False, "asr_ms": 0.0}
        ep, lang_arg, prompt_arg, counted_probe = snap
        t0 = time.perf_counter()
        with self._infer_lock:
            segs_iter, info = self.model.transcribe(
                audio_f32.astype(np.float32, copy=False),
                language=lang_arg,
                beam_size=1,
                vad_filter=False,
                condition_on_previous_text=False,
                initial_prompt=prompt_arg,
                no_speech_threshold=0.6,
            )
            segs = list(segs_iter)
        infer_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        text = "".join(s.text for s in segs).strip()
        det_lang = getattr(info, "language", lang_arg or "en")
        lang_prob = float(getattr(info, "language_probability", 1.0) or 0.0)

        committed = session.commit_result(ep, det_lang, lang_prob, text, is_preview, forced_lang, counted_probe)
        if not committed:
            return {"dropped_stale": True, "text": "", "lang": det_lang, "lang_prob": round(lang_prob, 3), "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": infer_ms}
        return {
            "text": text,
            "lang": det_lang,
            "lang_prob": round(lang_prob, 3),
            "used_locked_lang": bool(lang_arg),
            "used_prompt": bool(prompt_arg),
            "asr_ms": infer_ms,
        }

    def transcribe(self, audio_f32: np.ndarray, is_preview: bool = False, forced_lang: str | None = None) -> dict[str, Any]:
        return self.transcribe_session(audio_f32, self._legacy_session, is_preview=is_preview, forced_lang=forced_lang)


def load_config(path: Path | None = None) -> dict[str, Any]:
    return json.loads((path or DEFAULT_CONFIG).read_text(encoding="utf-8"))


# 
# Shared single-instance Native Messaging daemon (--serve)
# Connects ALL DragonLabHost.exe bridge processes (voice/liveModel/readImage/
# desktop/offline) to ONE Python process so GPU models load EXACTLY ONCE.
# 

PROTOCOL_VERSION = 3
MAX_FRAME_BYTES = 10 * 1024 * 1024
def load_origin_allowlist() -> frozenset[str]:
    """Read exact Chrome extension origins from host/host.lab.json or config.defaults.json."""
    origins: set[str] = set()
    host_json = APP_ROOT / "host" / "host.lab.json"
    if host_json.is_file():
        try:
            data = json.loads(host_json.read_text(encoding="utf-8"))
            for item in data.get("allowed_origins", []) or []:
                s = str(item).strip()
                if s.startswith("chrome-extension://") and s.endswith("/") and "*" not in s:
                    origins.add(s)
        except Exception:
            pass
    if not origins and DEFAULT_CONFIG.is_file():
        try:
            cfg = json.loads(DEFAULT_CONFIG.read_text(encoding="utf-8"))
            ext_id = str(cfg.get("isolation", {}).get("labExtensionId", "")).strip()
            if len(ext_id) == 32 and all("a" <= c <= "p" for c in ext_id):
                origins.add(f"chrome-extension://{ext_id}/")
        except Exception:
            pass
    env_orig = os.environ.get("LINGOPULSE_ALLOWED_ORIGIN", "").strip()
    if env_orig:
        for item in env_orig.split(","):
            s = item.strip()
            if s.startswith("chrome-extension://") and s.endswith("/") and "*" not in s:
                origins.add(s)
    return frozenset(origins)


LAB_ORIGIN_ALLOWLIST = load_origin_allowlist()


def _read_exact(sock: socket.socket, n: int) -> bytes | None:
    chunks: list[bytes] = []
    got = 0
    mid_deadline = 0.0
    while got < n:
        try:
            part = sock.recv(n - got)
        except (socket.timeout, TimeoutError):
            if got == 0:
                raise
            if mid_deadline == 0.0:
                mid_deadline = time.monotonic() + 5.0
            if time.monotonic() >= mid_deadline:
                return None
            continue
        if not part:
            return None
        chunks.append(part)
        got += len(part)
    return b"".join(chunks)


def read_frame_sock(sock: socket.socket) -> tuple[dict[str, Any] | None, str | None]:
    """Strict 4-byte LE Native Messaging frame reader over loopback TCP."""
    try:
        head = _read_exact(sock, 4)
    except (socket.timeout, TimeoutError):
        return None, "timeout"
    if head is None:
        return None, "eof"
    length = struct.unpack("<I", head)[0]
    if length < 2 or length > MAX_FRAME_BYTES:
        return None, f"invalid_length:{length}"
    body = _read_exact(sock, length)
    if body is None:
        return None, f"truncated_frame:{length}"
    try:
        obj = json.loads(body.decode("utf-8"))
        if not isinstance(obj, dict):
            return None, "json_not_object"
        return obj, None
    except Exception as exc:
        return None, f"json_decode_error:{type(exc).__name__}"


def _sanitize_ipc_frame_obj(obj: dict[str, Any]) -> dict[str, Any]:
    """Strip raw external traceId from outbound IPC frames; frontend correlates via integer `id`."""
    if not isinstance(obj, dict) or "traceId" not in obj:
        return obj
    clean = dict(obj)
    clean.pop("traceId", None)
    return clean


def write_frame_sock(sock: socket.socket, lock: threading.Lock, obj: dict[str, Any]) -> bool:
    raw = json.dumps(_sanitize_ipc_frame_obj(obj), ensure_ascii=False).encode("utf-8")
    if len(raw) > MAX_FRAME_BYTES:
        raw = b'{"error":"response_too_large"}'
    frame = struct.pack("<I", len(raw)) + raw
    try:
        with lock:
            sock.sendall(frame)
        return True
    except OSError:
        return False


class MockCT2Engine:
    """Deterministic protocol-only mock used ONLY when --mock-models is passed."""

    def __init__(self) -> None:
        self.cold_start_ms = 1.0
        self._infer_lock = threading.Lock()
        self._test_infer_override = None
        self._legacy_session = VoiceSessionState("legacy-mock")

    def reset_session(self) -> None:
        self._legacy_session.reset("legacy-mock")

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        snap = session.snapshot_for_infer(forced_lang=forced_lang, is_preview=is_preview, expected_epoch=expected_epoch)
        if snap is None:
            return {"dropped_stale": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": False, "used_prompt": False, "asr_ms": 0.0, "mock": True}
        ep, lang_arg, prompt_arg, counted_probe = snap
        with self._infer_lock:
            if self._test_infer_override is not None:
                txt, det_lang, lang_prob, infer_ms = self._test_infer_override(audio_f32, lang_arg, prompt_arg, is_preview)
            else:
                dur_ms = round(audio_f32.size / 16.0, 1)
                rms = float(np.sqrt(np.mean(np.square(audio_f32)) + 1e-12)) if audio_f32.size else 0.0
                if rms < 0.005:
                    return {"text": "", "lang": forced_lang or "en", "lang_prob": 0.99, "used_locked_lang": bool(lang_arg), "used_prompt": False, "asr_ms": 0.5, "mock": True}
                txt = f"[MOCK_ASR {dur_ms}ms]"
                det_lang = lang_arg or "en"
                lang_prob = 0.98
                infer_ms = 1.0
        committed = session.commit_result(ep, det_lang, lang_prob, txt, is_preview, forced_lang, counted_probe)
        if not committed:
            return {"dropped_stale": True, "text": "", "lang": det_lang, "lang_prob": round(lang_prob, 3), "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": infer_ms, "mock": True}
        return {
            "text": txt,
            "lang": det_lang,
            "lang_prob": round(lang_prob, 3),
            "used_locked_lang": bool(lang_arg),
            "used_prompt": bool(prompt_arg),
            "asr_ms": infer_ms,
            "mock": True,
        }

    def transcribe(self, audio_f32: np.ndarray, is_preview: bool = False, forced_lang: str | None = None) -> dict[str, Any]:
        return self.transcribe_session(audio_f32, self._legacy_session, is_preview=is_preview, forced_lang=forced_lang)


class CT2SubprocessEngine:
    """Isolated child-process wrapper around ct2_worker.py ().

    When idle 45s triggers unload_heavy(('ct2',)), stop() terminates this subprocess
    so the OS and CUDA driver IMMEDIATELY reclaim ~1.2-1.5 GB of GPU VRAM!
    """

    def __init__(
        self,
        model_dir: str | None = None,
        compute_type: str = "auto",
        device: str = "auto",
        rolling_prompt: bool = True,
        lang_lock: bool = True,
        confirm_windows: int = 2,
        reset_low_prob: float = 0.45,
    ) -> None:
        cfg = load_config()
        raw_vpy = str(cfg.get("paths", {}).get("venvPython", ".venv/Scripts/python.exe")).strip()
        venv_py = resolve_app_path(raw_vpy) if raw_vpy and raw_vpy != "python" else Path(sys.executable)
        raw_model = str(model_dir or cfg.get("paths", {}).get("turboCt2Model", "models/whisper-turbo-ct2")).strip()
        model_dir = str(resolve_app_path(raw_model))
        worker_py = APP_ROOT / "host" / "ct2_worker.py"
        if not venv_py.exists() or not worker_py.exists():
            raise RuntimeError(f"CT2 subprocess prerequisites missing: {venv_py} / {worker_py}")
        self.model_dir = model_dir
        self.device = str(device or "auto").strip().lower()
        self.compute_type = str(compute_type or "auto").strip().lower()
        self._ipc_lock = threading.Lock()
        self._req_id = 0
        self._closed = False
        self._legacy_session = VoiceSessionState(
            "legacy-sub", rolling_prompt=rolling_prompt, lang_lock=lang_lock,
            confirm_windows=confirm_windows, reset_low_prob=reset_low_prob,
        )
        t0 = time.perf_counter()
        self.proc = subprocess.Popen(
            [str(venv_py), "-B", str(worker_py), "--model-dir", str(model_dir), "--device", self.device, "--compute-type", self.compute_type],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        self.job = own_child(self.proc)
        self.pid = self.proc.pid
        ready = self._recv()
        if not ready or not ready.get("ready"):
            self.stop()
            raise RuntimeError(f"ct2_worker failed to become ready: {ready}")
        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        self.cold_stages_ms = dict(ready.get("cold_stages_ms") or {})

    def _send(self, obj: dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        assert self.proc.stdin is not None
        self.proc.stdin.write(struct.pack("<I", len(raw)) + raw)
        self.proc.stdin.flush()

    def _recv(self) -> dict[str, Any] | None:
        assert self.proc.stdout is not None
        head = self.proc.stdout.read(4)
        if len(head) != 4:
            return None
        n = struct.unpack("<I", head)[0]
        body = self.proc.stdout.read(n)
        if len(body) != n:
            return None
        return json.loads(body.decode("utf-8"))

    def reset_session(self) -> None:
        self._legacy_session.reset("legacy-sub")

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        snap = session.snapshot_for_infer(forced_lang=forced_lang, is_preview=is_preview, expected_epoch=expected_epoch)
        if snap is None:
            return {"dropped_stale": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": False, "used_prompt": False, "asr_ms": 0.0}
        ep, lang_arg, prompt_arg, counted_probe = snap
        pcm_i16 = np.clip(audio_f32.astype(np.float32, copy=False) * 32767.0, -32768.0, 32767.0).astype("<i2")
        b64 = base64.b64encode(pcm_i16.tobytes()).decode("ascii")
        t0 = time.perf_counter()
        with self._ipc_lock:
            if self._closed or self.proc.poll() is not None:
                return {"dropped_stale": False, "worker_dead": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": 0.0, "error": "ct2_worker_closed"}
            self._req_id += 1
            rid = self._req_id
            try:
                self._send({
                    "id": rid,
                    "op": "transcribe",
                    "audio_i16_b64": b64,
                    "lang": lang_arg,
                    "prompt": prompt_arg,
                    "no_speech_threshold": 0.6,
                    "compression_ratio_threshold": 2.2,
                    "log_prob_threshold": -1.0,
                })
                resp = self._recv()
            except Exception as exc:
                return {"dropped_stale": False, "worker_dead": self.proc.poll() is not None, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": round((time.perf_counter() - t0) * 1000.0, 1), "error": f"ct2_ipc:{type(exc).__name__}"}
        if not resp or resp.get("error"):
            return {"dropped_stale": False, "worker_dead": (not resp) or self.proc.poll() is not None, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": round((time.perf_counter() - t0) * 1000.0, 1), "error": (resp or {}).get("error", "ct2_eof")}
        infer_ms = float(resp.get("asr_ms") or round((time.perf_counter() - t0) * 1000.0, 1))
        text = str(resp.get("text") or "").strip()
        det_lang = str(resp.get("lang") or lang_arg or "en")
        lang_prob = float(resp.get("lang_prob") or 0.0)
        avg_logprob = float(resp.get("avg_logprob", 0.0))
        if VoiceSessionState.is_hallucination(text):
            text = ""
        committed = session.commit_result(ep, det_lang, lang_prob, text, is_preview, forced_lang, counted_probe, avg_logprob=avg_logprob)
        if not committed:
            return {"dropped_stale": True, "text": "", "lang": det_lang, "lang_prob": round(lang_prob, 3), "used_locked_lang": bool(lang_arg), "used_prompt": bool(prompt_arg), "asr_ms": infer_ms}
        return {
            "text": text,
            "lang": det_lang,
            "lang_prob": round(lang_prob, 3),
            "used_locked_lang": bool(lang_arg),
            "used_prompt": bool(prompt_arg),
            "asr_ms": infer_ms,
            "asr_engine": "ct2_turbo_subprocess",
        }

    def transcribe(self, audio_f32: np.ndarray, is_preview: bool = False, forced_lang: str | None = None) -> dict[str, Any]:
        return self.transcribe_session(audio_f32, self._legacy_session, is_preview=is_preview, forced_lang=forced_lang)

    def stop(self) -> bool:
        self._closed = True
        proc = getattr(self, "proc", None)
        alive = False
        if proc is not None and proc.poll() is None:
            try:
                if proc.stdin:
                    self._send({"op": "shutdown"})
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except (subprocess.TimeoutExpired, OSError):
                        pass
            alive = (proc.poll() is None)
        if not alive:
            close_job(getattr(self, "job", 0))
            self.job = 0
        return not alive

    def close(self) -> bool:
        return self.stop()


class SenseVoiceSubprocessEngine:
    """CPU-only SenseVoice-Small ONNX INT8 subprocess worker (Stage B, ~70ms / 0 MB VRAM).

    Covers zh/en/ja/ko/yue natively with acoustic emotion tags (HAPPY/ANGRY/SAD/NEUTRAL).
    When a session requests a non-SenseVoice language (de/fr/es/ru/etc.), SharedModelHub
    seamlessly routes to CT2SubprocessEngine (Whisper Turbo).
    """

    SUPPORTED_LANGS = frozenset({"auto", "zh", "en", "ja", "ko", "yue"})

    def __init__(
        self,
        model_dir: str | Path | None = None,
        num_threads: int = 4,
    ) -> None:
        cfg = load_config()
        sw = cfg.get("switches", {})
        raw_vpy = str(cfg.get("paths", {}).get("venvPython", ".venv/Scripts/python.exe")).strip()
        venv_py = resolve_app_path(raw_vpy) if raw_vpy and raw_vpy != "python" else Path(sys.executable)
        worker_py = APP_ROOT / "host" / "sensevoice_worker.py"
        mdir = resolve_app_path(str(model_dir or sw.get("senseVoiceModelDir", "models/sensevoice-int8")))
        if not venv_py.exists() or not worker_py.exists() or not (mdir / "model.int8.onnx").exists():
            raise RuntimeError(f"SenseVoice prerequisites missing: {mdir}")
        self.model_dir = mdir
        self._ipc_lock = threading.Lock()
        self._req_id = 0
        self._closed = False
        t0 = time.perf_counter()
        self.proc = subprocess.Popen(
            [str(venv_py), "-B", str(worker_py), "--model-dir", str(mdir), "--num-threads", str(max(1, min(8, int(num_threads))))],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        self.job = own_child(self.proc)
        self.pid = self.proc.pid
        ready = self._recv()
        if not ready or not ready.get("ready"):
            self.stop()
            raise RuntimeError(f"sensevoice_worker failed to become ready: {ready}")
        self.cold_start_ms = round((time.perf_counter() - t0) * 1000.0, 1)
        self.cold_stages_ms = dict(ready.get("cold_stages_ms") or {})

    def _send(self, obj: dict[str, Any]) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        assert self.proc.stdin is not None
        self.proc.stdin.write(struct.pack("<I", len(raw)) + raw)
        self.proc.stdin.flush()

    def _recv(self) -> dict[str, Any] | None:
        assert self.proc.stdout is not None
        head = self.proc.stdout.read(4)
        if len(head) != 4:
            return None
        n = struct.unpack("<I", head)[0]
        body = self.proc.stdout.read(n)
        if len(body) != n:
            return None
        return json.loads(body.decode("utf-8"))

    def transcribe_session(
        self,
        audio_f32: np.ndarray,
        session: VoiceSessionState,
        is_preview: bool = False,
        forced_lang: str | None = None,
        expected_epoch: int | None = None,
    ) -> dict[str, Any]:
        snap = session.snapshot_for_infer(forced_lang=forced_lang, is_preview=is_preview, expected_epoch=expected_epoch)
        if snap is None:
            return {"dropped_stale": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "emotion": "NEUTRAL", "event": "NONE", "asr_ms": 0.0}
        ep, lang_arg, _prompt_arg, counted_probe = snap
        pcm_i16 = np.clip(audio_f32.astype(np.float32, copy=False) * 32767.0, -32768.0, 32767.0).astype("<i2")
        b64 = base64.b64encode(pcm_i16.tobytes()).decode("ascii")
        t0 = time.perf_counter()
        with self._ipc_lock:
            if self._closed or self.proc.poll() is not None:
                return {"dropped_stale": False, "worker_dead": True, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "emotion": "NEUTRAL", "event": "NONE", "asr_ms": 0.0, "error": "sensevoice_closed"}
            self._req_id += 1
            rid = self._req_id
            try:
                self._send({"id": rid, "op": "transcribe", "audio_i16_b64": b64, "lang": lang_arg})
                resp = self._recv()
            except Exception as exc:
                return {"dropped_stale": False, "worker_dead": self.proc.poll() is not None, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "emotion": "NEUTRAL", "event": "NONE", "asr_ms": round((time.perf_counter() - t0) * 1000.0, 1), "error": f"sv_ipc:{type(exc).__name__}"}
        if not resp or resp.get("error"):
            return {"dropped_stale": False, "worker_dead": (not resp) or self.proc.poll() is not None, "text": "", "lang": forced_lang or "en", "lang_prob": 0.0, "emotion": "NEUTRAL", "event": "NONE", "asr_ms": round((time.perf_counter() - t0) * 1000.0, 1), "error": (resp or {}).get("error", "sv_eof")}
        infer_ms = float(resp.get("asr_ms") or round((time.perf_counter() - t0) * 1000.0, 1))
        text = str(resp.get("text") or "").strip()
        det_lang = str(resp.get("lang") or lang_arg or "en")
        lang_prob = float(resp.get("lang_prob") if resp.get("lang_prob") is not None else 0.0)
        emotion = str(resp.get("emotion") or "NEUTRAL").upper()
        event = str(resp.get("event") or "NONE").upper()
        was_hallu = VoiceSessionState.is_hallucination(text)
        if was_hallu:
            text = ""
            lang_prob = 0.0
        committed = session.commit_result(ep, det_lang, lang_prob, text, is_preview, forced_lang, counted_probe)
        if not committed:
            return {"dropped_stale": True, "text": "", "lang": det_lang, "lang_prob": round(lang_prob, 3), "emotion": emotion, "event": event, "asr_ms": infer_ms, "hallucination": was_hallu}
        return {
            "text": text,
            "lang": det_lang,
            "lang_prob": round(lang_prob, 3),
            "emotion": emotion,
            "event": event,
            "used_locked_lang": bool(lang_arg),
            "used_prompt": False,
            "asr_ms": infer_ms,
            "asr_engine": "sensevoice_small_int8_cpu",
            "applied_lang": str(resp.get("applied_lang") or ""),
            "hallucination": was_hallu,
        }

    def stop(self) -> bool:
        self._closed = True
        proc = getattr(self, "proc", None)
        alive = False
        if proc is not None and proc.poll() is None:
            try:
                if proc.stdin:
                    self._send({"op": "shutdown"})
                    proc.stdin.close()
            except Exception:
                pass
            try:
                proc.wait(timeout=1.5)
            except subprocess.TimeoutExpired:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except (subprocess.TimeoutExpired, OSError):
                        pass
            alive = (proc.poll() is None)
        if not alive:
            close_job(getattr(self, "job", 0))
            self.job = 0
        return not alive

    def close(self) -> bool:
        return self.stop()


class MockLlamaServer:
    def __init__(self) -> None:
        self.cold_start_ms = 1.0
        self.child = None
        self.port = 0
        self.n_parallel = 4
        self.slot_n_ctx = 256

    def translate(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        timeout: float = 15.0,
        kind: str = "",
        emotion: str = "",
        _retry_offset: int = 0,
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
        gen_policy: ControlledGenerationPolicy | None = None,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, float, bool]:
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._tls_stats = {"retry_count": _retry_offset, "stop_type": "cancelled", "id_slot": slot_id_override, "stream": False, "fallback_reason": "cancelled"}
            return "", 0.0, False
        if not text or not text.strip():
            self._tls_stats = {"retry_count": _retry_offset, "stop_type": "", "id_slot": slot_id_override, "stream": False, "fallback_reason": "empty"}
            return "", 0.0, False
        time.sleep(0.002)
        self._tls_stats = {"retry_count": _retry_offset, "prompt_tokens": len(text.split()), "generated_tokens": 4, "prompt_ms": 0.5, "ttft_ms": 0.5, "decode_ms": 1.5, "server_wait_ms": 0.0, "stop_type": "eos", "id_slot": slot_id_override, "stream": False, "fallback_reason": ""}
        return f"[模拟译文]{text.strip()[:80]}", 2.0, True

    def get_last_stats(self) -> dict[str, Any]:
        return dict(getattr(self, "_tls_stats", {}))

    def translate_stream(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        timeout: float = 15.0,
        on_partial: Any = None,
        min_emit_chars: int = 4,
        kind: str = "",
        emotion: str = "",
        _retry_offset: int = 0,
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
        gen_policy: ControlledGenerationPolicy | None = None,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, float, bool]:
        if gen_policy is not None and not gen_policy.allow_partial_emit:
            on_partial = None
        zh, ms, ok = self.translate(
            text, image=image, context=context, timeout=timeout, kind=kind, emotion=emotion,
            _retry_offset=_retry_offset, cancel_handle=cancel_handle,
            slot_id_override=slot_id_override, deadline_mono=deadline_mono,
            gen_policy=gen_policy,
        )
        if ok and on_partial and len(zh) >= min_emit_chars:
            try:
                on_partial(zh[: max(min_emit_chars, len(zh) // 2)])
            except Exception:
                pass
        return zh, ms, ok

    def translate_batch(
        self,
        items: list[dict[str, Any]],
        timeout: float = 8.0,
        slot_id_override: int | None = None,
        cancel_handle: RequestCancelHandle | None = None,
        deadline_mono: float | None = None,
    ) -> tuple[list[tuple[str, bool]], float, bool]:
        if cancel_handle is not None and cancel_handle.is_cancelled():
            self._tls_stats = {"retry_count": 0, "stop_type": "cancelled", "id_slot": slot_id_override, "stream": False, "fallback_reason": "cancelled"}
            return [("", False)] * len(items), 0.0, False
        time.sleep(0.004)
        self._tls_stats = {"retry_count": 0, "prompt_tokens": len(items) * 4, "generated_tokens": len(items) * 4, "prompt_ms": 1.0, "ttft_ms": 1.0, "decode_ms": 3.0, "server_wait_ms": 0.0, "stop_type": "eos", "id_slot": slot_id_override, "stream": False, "fallback_reason": ""}
        return [(f"[模拟译文]{str(it.get('text','')).strip()[:80]}", True) for it in items], 4.0, True

    def stop(self) -> None:
        pass


class _GlobalMtTask:
    __slots__ = (
        "conn_id", "req_id", "batch_ids", "active_ids", "trace_id", "kind", "enq_ts",
        "deadline_mono", "cancel_handle", "runner", "on_dropped", "seq", "on_abandoned",
    )

    def __init__(
        self,
        conn_id: int,
        req_id: Any,
        batch_ids: list[Any],
        trace_id: str,
        kind: str,
        enq_ts: float,
        deadline_mono: float,
        cancel_handle: RequestCancelHandle,
        runner: Any,
        on_dropped: Any,
        seq: int,
        on_abandoned: Any = None,
    ) -> None:
        self.conn_id = conn_id
        self.req_id = req_id
        self.batch_ids = batch_ids
        self.active_ids: set[Any] = {rid for rid in batch_ids if rid is not None}
        self.trace_id = trace_id
        self.kind = kind
        self.enq_ts = enq_ts
        self.deadline_mono = deadline_mono
        self.cancel_handle = cancel_handle
        self.runner = runner
        self.on_dropped = on_dropped
        self.seq = seq
        self.on_abandoned = on_abandoned


class GlobalLiveMtScheduler:
    """Daemon-wide admission controller, priority queue, slot lease pool, and real canceller.

    Eliminates both S2a single-conn FIFO queueing (host_queue_ms P95=2377ms) and
    S2b multi-conn slot contention (server_wait_ms P95=2752ms):
    - When n_parallel >= 2, slot 0 is STRICTLY reserved for P0 voice; non-voice tasks lease slots 1..np-1.
    - Enforces priority: voice (P0) > ui (P1) > chat (P1 w/ anti-starvation) > post/page (P2) > image (P3).
    - Tracks all queued and in-flight tasks by (conn_id, req_id) for true HTTP socket abort cancellation.
    """

    AFFINITY = {
        "voice": 0,
        "ui": 1,
        "chat": 1,
        "post": 2,
        "page": 2,
        "image": 3,
    }
    DEFAULT_BUDGET_S = {
        "voice": 2.8,
        "ui": 5.0,
        "chat": 5.0,
        "post": 8.0,
        "page": 8.0,
        "image": 8.0,
    }
    PER_KIND_CAP = {
        "voice": 16,
        "ui": 24,
        "chat": 32,
        "post": 32,
        "page": 32,
        "image": 16,
    }
    PRIORITY_RANK = {
        "voice": 0,
        "ui": 1,
        "chat": 2,
        "post": 3,
        "page": 3,
        "image": 4,
    }
    EVICT_ORDER = ("image", "page", "post", "chat", "ui")

    def __init__(self, n_parallel: int = 4) -> None:
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._np_slots = max(1, min(8, int(n_parallel)))
        self._mt_generation = 1
        self._paused_for_switch = False
        self._queue: list[_GlobalMtTask] = []
        self._busy_slots: set[int] = set()
        self._queued_by_key: dict[tuple[int, Any], _GlobalMtTask] = {}
        self._inflight_by_key: dict[tuple[int, Any], _GlobalMtTask] = {}
        self._seq = 0
        self._consec_chat = 0
        self._post_promote_cooldown = 0
        self._last_conn_by_kind: dict[str, int] = {}
        self._closed = False
        self._workers: list[threading.Thread] = []
        self.stats: dict[str, Any] = {
            "submitted": 0,
            "completed": 0,
            "queue_cancelled": 0,
            "inflight_cancelled": 0,
            "inflight_discarded": 0,
            "expired_in_queue": 0,
            "overflow_dropped": 0,
            "max_queue_depth": 0,
            "max_in_flight": 0,
            "voice_preempt_slots": 1 if self._np_slots >= 2 else 0,
        }
        self._spawn_workers_locked()

    def _spawn_workers_locked(self) -> None:
        if self._closed:
            return
        while len(self._workers) < self._np_slots:
            idx = len(self._workers)
            t = threading.Thread(target=self._worker_loop, name=f"global-mt-{idx}", daemon=True)
            t.start()
            self._workers.append(t)

    def sync_slots(self, n_parallel: int, mt_gen: int | None = None) -> None:
        np_val = max(1, min(8, int(n_parallel or 1)))
        with self._cond:
            if self._closed:
                return
            if mt_gen is not None:
                mg = int(mt_gen)
 # never let a stale MT reference overwrite slots or rewind generation.
                if mg < self._mt_generation:
                    return
                if self._paused_for_switch and mg <= self._mt_generation:
                    return
                self._mt_generation = mg
            elif self._paused_for_switch:
                return
            self._np_slots = np_val
            self.stats["voice_preempt_slots"] = 1 if np_val >= 2 else 0
            self._spawn_workers_locked()
            self._cond.notify_all()

    def begin_mt_switch(self, drain_timeout_s: float = 2.0) -> tuple[int, bool, int]:
        """Pause new slot leases and strictly drain in-flight leases before MT swap.
        Returns (target_gen, drained, remaining_busy). Does NOT mutate self._mt_generation until finish_mt_switch()."""
        dt = max(0.05, float(drain_timeout_s))
        deadline = time.monotonic() + dt
        to_cancel: list[_GlobalMtTask] = []
        paused_here = False
        try:
            with self._cond:
                self._paused_for_switch = True
                paused_here = True
                target_gen = self._mt_generation + 1
                while self._busy_slots and time.monotonic() < deadline:
                    rem = max(0.01, deadline - time.monotonic())
                    self._cond.wait(timeout=min(0.05, rem))
                if self._busy_slots:
                    seen: set[int] = set()
                    for t in self._inflight_by_key.values():
                        if id(t) not in seen:
                            seen.add(id(t))
                            to_cancel.append(t)
            for t in to_cancel:
                t.cancel_handle.cancel("host_inflight_cancelled")
            if to_cancel:
                hard_dl = time.monotonic() + min(1.5, dt)
                with self._cond:
                    while self._busy_slots and time.monotonic() < hard_dl:
                        rem = max(0.01, hard_dl - time.monotonic())
                        self._cond.wait(timeout=min(0.05, rem))
            with self._cond:
                rem_busy = len(self._busy_slots)
            return target_gen, (rem_busy == 0), rem_busy
        except BaseException:
            if paused_here:
                with self._cond:
                    self._paused_for_switch = False
                    self._cond.notify_all()
            raise

    def finish_mt_switch(self, n_parallel: int, mt_gen: int) -> None:
        np_val = max(1, min(8, int(n_parallel or 1)))
        with self._cond:
            self._np_slots = np_val
            self._mt_generation = int(mt_gen)
            self._paused_for_switch = False
            self.stats["voice_preempt_slots"] = 1 if np_val >= 2 else 0
            self._spawn_workers_locked()
            self._cond.notify_all()

    def _global_max_locked(self) -> int:
        return max(48, self._np_slots * 20)

    def _register_task_keys_locked(self, task: _GlobalMtTask, table: dict[tuple[int, Any], _GlobalMtTask]) -> None:
        for rid in task.batch_ids:
            if rid is not None:
                table[(task.conn_id, rid)] = task

    def _remove_task_keys_locked(self, task: _GlobalMtTask, table: dict[tuple[int, Any], _GlobalMtTask]) -> None:
        for rid in task.batch_ids:
            if rid is not None and table.get((task.conn_id, rid)) is task:
                table.pop((task.conn_id, rid), None)

    def submit(
        self,
        conn_id: int,
        req_id: Any,
        trace_id: str,
        kind: str,
        runner: Any,
        on_dropped: Any,
        deadline_ms: float | None = None,
        batch_ids: list[Any] | None = None,
        on_abandoned: Any = None,
    ) -> _GlobalMtTask | None:
        k = (kind or "page").lower()
        enq_ts = time.perf_counter()
        def_budget_s = self.DEFAULT_BUDGET_S.get(k, 8.0)
        has_num_deadline = isinstance(deadline_ms, (int, float)) and not isinstance(deadline_ms, bool)
        is_budget_exhausted = has_num_deadline and float(deadline_ms) <= 50.0
        budget_s = (
            min(def_budget_s, float(deadline_ms) / 1000.0)
            if (has_num_deadline and not is_budget_exhausted)
            else def_budget_s
        )
        ids = list(batch_ids) if batch_ids is not None else [req_id]
        handle = RequestCancelHandle(conn_id=conn_id, req_id=req_id, trace_id=trace_id)
        dropped_victim: _GlobalMtTask | None = None
        reject_self = False
        closed_reject = False
        expired_reject = False
        new_rank = self.PRIORITY_RANK.get(k, 3)
        with self._cond:
            if self._closed:
                closed_reject = True
            elif is_budget_exhausted:
                self.stats["expired_in_queue"] += 1
                expired_reject = True
            else:
                self._seq += 1
                task = _GlobalMtTask(
                    conn_id=conn_id,
                    req_id=req_id,
                    batch_ids=ids,
                    trace_id=trace_id,
                    kind=k,
                    enq_ts=enq_ts,
                    deadline_mono=enq_ts + budget_s,
                    cancel_handle=handle,
                    runner=runner,
                    on_dropped=on_dropped,
                    seq=self._seq,
                    on_abandoned=on_abandoned,
                )
                self.stats["submitted"] += 1
                kind_cap = self.PER_KIND_CAP.get(k, 24)
                kind_items = [t for t in self._queue if t.kind == k]
                if len(kind_items) >= kind_cap:
                    if k == "voice":
                        dropped_victim = kind_items[0]
                        self._queue.remove(dropped_victim)
                        self._remove_task_keys_locked(dropped_victim, self._queued_by_key)
                        self.stats["overflow_dropped"] += 1
                    else:
                        self.stats["overflow_dropped"] += 1
                        reject_self = True
                elif len(self._queue) >= self._global_max_locked():
                    for ek in self.EVICT_ORDER:
                        if self.PRIORITY_RANK.get(ek, 3) <= new_rank:
                            continue
                        cand = next((t for t in self._queue if t.kind == ek), None)
                        if cand is not None:
                            dropped_victim = cand
                            self._queue.remove(cand)
                            self._remove_task_keys_locked(cand, self._queued_by_key)
                            self.stats["overflow_dropped"] += 1
                            break
                    if dropped_victim is None and k != "voice":
                        self.stats["overflow_dropped"] += 1
                        reject_self = True
                if not reject_self:
                    self._queue.append(task)
                    self._register_task_keys_locked(task, self._queued_by_key)
                    if len(self._queue) > self.stats["max_queue_depth"]:
                        self.stats["max_queue_depth"] = len(self._queue)
                    self._cond.notify_all()
        if closed_reject:
            if callable(on_abandoned):
                try:
                    on_abandoned()
                except Exception:
                    pass
            return None
        if expired_reject:
            try:
                on_dropped("budget_exhausted")
            except Exception:
                pass
            return None
        if reject_self:
            try:
                on_dropped("host_queue_full")
            except Exception:
                pass
            return None
        if dropped_victim is not None:
            dropped_victim.cancel_handle.cancel("host_queue_full")
            try:
                dropped_victim.on_dropped("host_queue_full")
            except Exception:
                pass
        return task

    def mark_batch_member_done(self, conn_id: int, req_id: Any) -> bool:
        """Unregister an already-completed (e.g. L0 hit or pre-cancelled) batch member so
        cancelling the remaining MT members aborts the shared HTTP handle immediately."""
        key = (conn_id, req_id)
        to_abort: _GlobalMtTask | None = None
        with self._cond:
            cand = self._inflight_by_key.pop(key, None)
            if cand is None:
                return False
            cand.active_ids.discard(req_id)
            if not cand.active_ids:
                to_abort = cand
        if to_abort is not None:
            to_abort.cancel_handle.cancel("host_inflight_cancelled")
        return True

    def cancel_request(self, conn_id: int, req_id: Any) -> str:
        """Cancel a single request in queue (0 GPU cost) or in-flight (true socket shutdown)."""
        key = (conn_id, req_id)
        q_task: _GlobalMtTask | None = None
        inf_task: _GlobalMtTask | None = None
        abort_inf = False
        with self._cond:
            q_task = self._queued_by_key.pop(key, None)
            if q_task is not None:
                if len(q_task.batch_ids) <= 1:
                    if q_task in self._queue:
                        self._queue.remove(q_task)
                    self.stats["queue_cancelled"] += 1
                else:
                    q_task.batch_ids = [rid for rid in q_task.batch_ids if rid != req_id]
                    q_task.active_ids.discard(req_id)
                    if not q_task.batch_ids:
                        if q_task in self._queue:
                            self._queue.remove(q_task)
                        self.stats["queue_cancelled"] += 1
                    else:
                        q_task = None
            else:
                cand = self._inflight_by_key.get(key)
                if cand is not None:
                    inf_task = cand
                    self._inflight_by_key.pop(key, None)
                    cand.active_ids.discard(req_id)
                    if len(cand.batch_ids) <= 1 or not cand.active_ids:
                        abort_inf = True
        if q_task is not None:
            q_task.cancel_handle.cancel("host_queue_cancel")
            try:
                q_task.on_dropped("host_queue_cancel")
            except Exception:
                pass
            return "host_queue_cancel"
        if inf_task is not None:
            if abort_inf:
                aborted = inf_task.cancel_handle.cancel("host_inflight_cancelled")
                return "host_inflight_cancelled" if aborted else "host_inflight_discard"
            return "host_inflight_discard"
        return "not_found"

    def cancel_conn(self, conn_id: int) -> int:
        """On socket disconnect, immediately cancel queued & abort in-flight work for that connection."""
        q_victims: list[_GlobalMtTask] = []
        inf_victims: list[_GlobalMtTask] = []
        with self._cond:
            kept: list[_GlobalMtTask] = []
            for t in self._queue:
                if t.conn_id == conn_id:
                    q_victims.append(t)
                    self._remove_task_keys_locked(t, self._queued_by_key)
                else:
                    kept.append(t)
            self._queue = kept
            self.stats["queue_cancelled"] += len(q_victims)
            seen: set[int] = set()
            for (cid, _rid), t in list(self._inflight_by_key.items()):
                if cid == conn_id and id(t) not in seen:
                    seen.add(id(t))
                    inf_victims.append(t)
        for t in q_victims:
            t.cancel_handle.cancel("host_queue_cancel")
            if callable(t.on_abandoned):
                try:
                    t.on_abandoned()
                except Exception:
                    pass
        for t in inf_victims:
            t.cancel_handle.cancel("host_inflight_cancelled")
        return len(q_victims) + len(inf_victims)

    def _pick_slot_locked(self, kind: str, free_slots: set[int]) -> int | None:
        if not free_slots:
            return None
        if kind == "voice":
            if 0 in free_slots:
                return 0
            return min(free_slots)
        bg_free = {s for s in free_slots if s != 0} if self._np_slots >= 2 else set(free_slots)
        if not bg_free:
            return None
        pref = self.AFFINITY.get(kind, 2)
        if pref in bg_free:
            return pref
        return min(bg_free)

    def _pick_next_locked(self, now: float) -> tuple[_GlobalMtTask | None, int | None, list[tuple[_GlobalMtTask, str]]]:
        expired: list[tuple[_GlobalMtTask, str]] = []
        kept: list[_GlobalMtTask] = []
        for t in self._queue:
            if t.cancel_handle.is_cancelled():
                self._remove_task_keys_locked(t, self._queued_by_key)
                expired.append((t, "host_queue_cancel"))
                self.stats["queue_cancelled"] += 1
            elif now >= t.deadline_mono:
                self._remove_task_keys_locked(t, self._queued_by_key)
                expired.append((t, "expired_in_queue"))
                self.stats["expired_in_queue"] += 1
            else:
                kept.append(t)
        self._queue = kept
        if self._paused_for_switch or not self._queue:
            return None, None, expired

        free_slots = set(range(self._np_slots)) - self._busy_slots
        if not free_slots:
            return None, None, expired

        has_voice_queued = any(t.kind == "voice" for t in self._queue)
        has_voice_active = has_voice_queued or any(t.kind == "voice" for t in self._inflight_by_key.values())
        has_chat_waiting = any(t.kind == "chat" for t in self._queue)
        has_post_waiting = any(t.kind in ("post", "page") for t in self._queue)
        oldest_post = min((t.enq_ts for t in self._queue if t.kind in ("post", "page")), default=None)
        promote_post = (
            has_post_waiting
            and self._post_promote_cooldown == 0
            and (self._consec_chat >= 3 or (oldest_post is not None and (now - oldest_post) > 0.45))
        )

        order = ["voice", "ui", "post", "page", "chat", "image"] if promote_post else ["voice", "ui", "chat", "post", "page", "image"]
        for k in order:
            slot = self._pick_slot_locked(k, free_slots)
            if slot is None:
                continue
            if k == "image" and has_voice_active and len(self._busy_slots) >= 1 and self._np_slots >= 2:
                continue
            cands = [t for t in self._queue if t.kind == k]
            if not cands:
                continue
            last_cid = self._last_conn_by_kind.get(k)
            unique_cids = sorted({t.conn_id for t in cands})
            chosen_cid = unique_cids[0]
            if last_cid in unique_cids and len(unique_cids) > 1:
                chosen_cid = unique_cids[(unique_cids.index(last_cid) + 1) % len(unique_cids)]
            self._last_conn_by_kind[k] = chosen_cid
            task = next(t for t in cands if t.conn_id == chosen_cid)
            self._queue.remove(task)
            self._remove_task_keys_locked(task, self._queued_by_key)
            if k == "chat":
                self._consec_chat += 1
                if self._post_promote_cooldown > 0:
                    self._post_promote_cooldown -= 1
            elif k in ("post", "page"):
                self._consec_chat = 0
                if promote_post and has_chat_waiting:
                    self._post_promote_cooldown = 2
            elif k == "ui":
                self._consec_chat = 0
            return task, slot, expired
        return None, None, expired

    def _worker_loop(self) -> None:
        while True:
            expired: list[tuple[_GlobalMtTask, str]] = []
            task: _GlobalMtTask | None = None
            slot_id: int | None = None
            with self._cond:
                while not self._closed:
                    now = time.perf_counter()
                    task, slot_id, expired = self._pick_next_locked(now)
                    if expired or task is not None:
                        break
                    self._cond.wait(timeout=0.05)
                if self._closed and not self._queue and task is None:
                    return
                if task is not None and slot_id is not None:
                    self._busy_slots.add(slot_id)
                    task.cancel_handle.mt_generation = self._mt_generation
                    self._register_task_keys_locked(task, self._inflight_by_key)
                    if len(self._busy_slots) > self.stats["max_in_flight"]:
                        self.stats["max_in_flight"] = len(self._busy_slots)
            for exp_task, reason in expired:
                try:
                    exp_task.on_dropped(reason)
                except Exception:
                    pass
            if task is None or slot_id is None:
                continue
            q_ms = round((time.perf_counter() - task.enq_ts) * 1000.0, 1)
            aborted = False
            cancelled = False
            try:
                outcome = task.runner(slot_id, task.cancel_handle, task.deadline_mono, q_ms)
                cancelled = bool(outcome == "cancelled" or task.cancel_handle.is_cancelled())
                aborted = bool(task.cancel_handle.was_aborted())
            except Exception:
                cancelled = task.cancel_handle.is_cancelled()
                aborted = task.cancel_handle.was_aborted()
            finally:
                with self._cond:
                    self._busy_slots.discard(slot_id)
                    self._remove_task_keys_locked(task, self._inflight_by_key)
                    if aborted:
                        self.stats["inflight_cancelled"] += 1
                    elif cancelled:
                        self.stats["inflight_discarded"] += 1
                    else:
                        self.stats["completed"] += 1
                    self._cond.notify_all()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                **self.stats,
                "np_slots": self._np_slots,
                "queue_depth": len(self._queue),
                "in_flight": len(self._busy_slots),
                "busy_slots": sorted(self._busy_slots),
            }

    def shutdown(self) -> None:
        with self._cond:
            self._closed = True
            q_left = list(self._queue)
            self._queue.clear()
            self._queued_by_key.clear()
            inf_left = list(self._inflight_by_key.values())
            self._cond.notify_all()
        for t in q_left:
            t.cancel_handle.cancel("shutdown")
            if callable(t.on_abandoned):
                try:
                    t.on_abandoned()
                except Exception:
                    pass
        for t in inf_left:
            t.cancel_handle.cancel("shutdown")
        for w in self._workers:
            w.join(timeout=1.5)


class SharedModelHub:
    """Thread-safe lazy singleton manager guaranteeing CT2 / MT / OCR load EXACTLY ONCE."""

    def __init__(self, mock_models: bool = False) -> None:
        self.mock_models = mock_models
        self._lock = threading.Lock()
        self._mt_tls = threading.local()
        self._ct2: Any = None
        self._sensevoice: Any = None
        self._moonshine: Any = None
        self._sherpa: Any = None
        self._ct2_infer_lock = threading.Lock()
        self._mt: Any = None
        init_np = 4
        try:
            init_np = max(1, min(8, int(load_config().get("switches", {}).get("mtParallel", 4))))
        except Exception:
            init_np = 4
        self.mt_scheduler = GlobalLiveMtScheduler(n_parallel=init_np)
        self._next_conn_id = 0
        self._conn_id_lock = threading.Lock()
        self._ocr_proc: subprocess.Popen | None = None
        self._ocr_lock = threading.Lock()
        self._ocr_state_lock = threading.Lock()
        self._ocr_cond = threading.Condition(self._ocr_state_lock)
        self._ocr_job = 0
        self._ocr_ready = False
        self._ocr_warming = False
        self._ocr_closed = False
        self._ocr_stopping = False
        self._ocr_active_exec = 0
        self._ocr_warm_thread: threading.Thread | None = None
        self._ocr_orphans: list[subprocess.Popen] = []
        self.last_ocr_stop_error = ""
        self._asr_closed = False
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        from ocr_queue_manager import OcrQueueManager
        self._ocr_queue = OcrQueueManager(self._exec_ocr_sync, max_concurrency=1, max_queue=16)
        self.ct2_load_count = 0
        self.sensevoice_load_count = 0
        self.moonshine_load_count = 0
        self.sherpa_load_count = 0
        self.mt_load_count = 0
        self.ocr_load_count = 0
        self.voice_pcm_frames = 0
        self.voice_vad_events = 0
        self.dropped_stale_session = 0
        self.started_at = time.time()
        self._active_conns = 0
        self._browser_refs = 0
        self._conn_lock = threading.Lock()
        self.last_activity = time.monotonic()
        self.last_asr_activity = 0.0
        self.last_ocr_activity = 0.0
        self.last_mt_activity = 0.0
        self.idle_unload_events = 0
        self.last_idle_unloaded: list[str] = []
        self.mt_profile = "fast"
        self._mt_generation = 1
        self._mt_switch_lock = threading.Lock()
        self._mt_build_lock = threading.Lock()
 # dedicated MT state lock decoupled from hub._lock so ASR cold starts never block MT deadline waits.
 # Canonical lock order: _mt_switch_lock -> mt_scheduler._cond (released) -> _lock -> _mt_state_lock;
 # and _mt_build_lock -> _mt_state_lock (never acquire _lock or _mt_build_lock while holding _mt_state_lock).
        self._mt_state_lock = threading.Lock()
        self._mt_cond = threading.Condition(self._mt_state_lock)
        self._closed = False
        self.last_shutdown_status: dict[str, Any] | None = None
        self._mt_switch_paused = False
        self._direct_mt_leases = 0
        self._mt_building_quality = False
        self._mt_quality_switching_in = False
        self._mt_quality_draining = False
        self._mt_quality_stopping = 0
        self._live_mt_orphans: list[Any] = []
        self.last_mt_stop_error = ""
        self._mt_loading = False
        self._mt_load_gen = 0
        self._mt_load_error: tuple[int, Exception] | None = None
        self._mt_loader_thread: threading.Thread | None = None
        self._asr_cond = threading.Condition(self._lock)
        self._asr_active_leases: dict[int, int] = {}
        self._asr_switching = False
        self._live_asr_orphans: list[Any] = []
        self.last_asr_stop_error = ""
        self.corpus_store: Any = None
        self.corpus_pack_enabled = False
        self._corpus_ver_cache = "off"
        self._instance_nonce_8 = secrets.token_hex(4)
        self._mt_model_fingerprint_12 = ""
        self._pro_pack_active_identity = ""
        self._prompt_template_ver = _PROMPT_TEMPLATE_VER
        self._init_corpus_store()
        self.tier_router: Any = None
        self._init_tier_router()
        self.pro_pack_shadow: Any = None
        self.pro_pack_active: Any = None
        self._pro_pack_mode: str = "off"
        self._pro_pack_init_error: str = ""
        try:
            init_cfg = load_config()
            init_sw = init_cfg.get("switches", {}) if isinstance(init_cfg, dict) else {}
            p0 = str(init_sw.get("mtProfile", "fast")).lower() if isinstance(init_sw, dict) else "fast"
            if p0 in ("fast", "quality"):
                self.mt_profile = p0
            self._mt_model_fingerprint_12 = self._compute_mt_fingerprint(self.mt_profile, None, switches=init_sw if isinstance(init_sw, dict) else {})
            self._init_pro_pack(init_sw if isinstance(init_sw, dict) else {})
        except Exception:
            self._mt_model_fingerprint_12 = self._compute_mt_fingerprint(self.mt_profile, None, switches={})
            self._init_pro_pack({})

    def _compute_mt_fingerprint(self, profile: str, mt_inst: Any = None, *, switches: dict[str, Any] | None = None) -> str:
        """Compute immutable 12-hex MT model fingerprint OUTSIDE _mt_state_lock (distinguishes file swaps & restarts)."""
        prof = "quality" if str(profile or "").lower() == "quality" else "fast"
        prompt_style = str(getattr(mt_inst, "prompt_style", "hy7b" if prof == "quality" else "hy18b"))
        model_meta = "mock"
        if not self.mock_models:
            mod_p = getattr(mt_inst, "model_path", None)
            if mod_p is None:
                try:
                    sw = switches if isinstance(switches, dict) else load_config().get("switches", {})
                    raw_p = str(sw.get("qualityModelPath" if prof == "quality" else "fastModelPath", "")).strip()
                    if not raw_p and prof == "fast":
                        raw_p = "models/translation-q4_k_m.gguf"
                    mod_p = resolve_app_path(raw_p) if raw_p else None
                except Exception:
                    mod_p = None
            if mod_p is not None:
                try:
                    p_obj = Path(mod_p)
                    st = p_obj.stat()
                    model_meta = f"{p_obj.name}:{st.st_size}:{st.st_mtime_ns}"
                except OSError:
                    model_meta = f"{Path(mod_p).name}:missing"
            else:
                model_meta = "unconfigured"
        raw = f"{prof}|{prompt_style}|{model_meta}|{self._instance_nonce_8}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]

    def _compute_translation_epoch_locked(self) -> str:
        """Pure in-memory deterministic epoch digest under _mt_state_lock. Shadow NEVER enters epoch."""
        active_id = self._pro_pack_active_identity if self._pro_pack_mode == "active" else ""
        payload = (
            f"v1|{self.mt_profile}|{int(self._mt_generation)}|{self._mt_model_fingerprint_12}|"
            f"{self._corpus_ver_cache}|{active_id}|{self._prompt_template_ver}"
        )
        return "ep-" + hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]

    def _capture_execution_snapshot_locked(self, *, cacheable: bool = True) -> ExecutionSnapshot:
        """Capture immutable ExecutionSnapshot while holding _mt_state_lock (zero disk IO / zero nested locks)."""
        return ExecutionSnapshot(
            translation_epoch=self._compute_translation_epoch_locked(),
            mt_profile=self.mt_profile,
            mt_generation=int(self._mt_generation),
            corpus_version=self._corpus_ver_cache,
            pro_pack_mode=self._pro_pack_mode,
            cacheable=bool(cacheable),
        )

    def capture_execution_snapshot(self, *, cacheable: bool = True) -> ExecutionSnapshot:
        with self._mt_state_lock:
            return self._capture_execution_snapshot_locked(cacheable=cacheable)

    def _init_corpus_store(self) -> None:
        if self.mock_models:
            self._corpus_ver_cache = "off"
            return
        try:
            sw = load_config().get("switches", {})
            enabled = bool(sw.get("corpusPackEnabled", False))
            raw_db = str(sw.get("corpusDbPath", "")).strip()
            db_path = resolve_app_path(raw_db) if raw_db else Path()
            if enabled and raw_db and db_path.exists():
                sys.path.insert(0, str(Path(__file__).resolve().parent))
                import corpus_store as cs
                self.corpus_store = cs.LocalCorpusStore(db_path, enabled=True)
                self.corpus_pack_enabled = True
                self._corpus_ver_cache = str(getattr(self.corpus_store, "pack_version", "on"))
        except Exception:
            self.corpus_store = None
            self.corpus_pack_enabled = False
            self._corpus_ver_cache = "off"

    def _init_tier_router(self) -> None:
        if self.mock_models:
            return
        try:
            sw = load_config().get("switches", {})
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            import tier_router as tr
            raw_l0 = str(sw.get("l0LookupDbPath", "")).strip()
            raw_l1 = str(sw.get("l1NanoModelDir", "")).strip()
            l0_path = resolve_app_path(raw_l0) if raw_l0 else None
            l1_dir = resolve_app_path(raw_l1) if raw_l1 else None
            self.tier_router = tr.R12TierRouter(
                l0_db_path=l0_path,
                l1_model_dir=l1_dir,
                enable_l0=bool(sw.get("l0LookupEnabled", True)),
                enable_l1=bool(sw.get("l1NanoEnabled", False)),
            )
        except Exception:
            self.tier_router = None

    def _init_pro_pack(
        self,
        switches: dict[str, Any] | None = None,
        *,
        registry_path: Path | None = None,
        allow_custom_registry_root: bool = False,
        allow_synthetic_fixture: bool = False,
    ) -> None:
        """ independent Pro Pack init (strictly default-off, zero import when off)."""
        try:
            if switches is None:
                cfg_all = load_config()
                sw = cfg_all.get("switches", {}) if isinstance(cfg_all, dict) else {}
            else:
                sw = switches
            if not isinstance(sw, dict):
                self._pro_pack_mode = "off"
                self._pro_pack_init_error = ""
                self.pro_pack_shadow = None
                self.pro_pack_active = None
                self._pro_pack_active_identity = ""
                return
            raw_en = sw.get("proPackEnabled", False)
            raw_sh = sw.get("proPackShadowMode", False)
 # Zero-cost default-off fast path: never import Pro modules due to stale dev flags!
            if (
                type(raw_en) is bool and raw_en is False
                and type(raw_sh) is bool and raw_sh is False
            ):
                self._pro_pack_mode = "off"
                self._pro_pack_init_error = ""
                self.pro_pack_shadow = None
                self.pro_pack_active = None
                self._pro_pack_active_identity = ""
                return
            host_dir_str = str(Path(__file__).resolve().parent)
            if host_dir_str not in sys.path:
                sys.path.insert(0, host_dir_str)
            if raw_en is True and raw_sh is False:
                import pro_pack_active as ppa
                acfg = ppa.validate_pro_pack_active_config(sw)
                self._pro_pack_mode = acfg.mode
                self._pro_pack_init_error = acfg.error_code
                self.pro_pack_shadow = None
                if acfg.mode == "active":
                    ctrl = ppa.ProPackActiveController(
                        acfg,
                        registry_path=registry_path,
                        allow_custom_registry_root=allow_custom_registry_root,
                        allow_synthetic_fixture=allow_synthetic_fixture,
                    )
                    self.pro_pack_active = ctrl if ctrl.is_running() else None
                    self._pro_pack_active_identity = ctrl.identity_token if ctrl.is_running() else ""
                    if not ctrl.is_running():
                        self._pro_pack_mode = "disabled"
                        self._pro_pack_init_error = ctrl.health_snapshot().get("error_code", "license_not_approved")
                else:
                    self.pro_pack_active = None
                    self._pro_pack_active_identity = ""
                return
            import pro_pack_shadow as pps
            vcfg = pps.validate_pro_pack_config(sw)
            self._pro_pack_mode = vcfg.mode
            self._pro_pack_init_error = vcfg.error_code
            self.pro_pack_active = None
            self._pro_pack_active_identity = ""
            if vcfg.mode == "shadow":
                self.pro_pack_shadow = pps.ProPackShadowController(
                    vcfg,
                    registry_path=registry_path,
                    allow_custom_registry_root=allow_custom_registry_root,
                    allow_synthetic_fixture=allow_synthetic_fixture,
                )
            else:
                self.pro_pack_shadow = None
        except Exception:
            self.pro_pack_shadow = None
            self.pro_pack_active = None
            self._pro_pack_active_identity = ""
            self._pro_pack_mode = "disabled"
            self._pro_pack_init_error = "worker_exception"

    def _pro_pack_health_snapshot(self) -> dict[str, Any]:
        if self.pro_pack_active is not None:
            return self.pro_pack_active.health_snapshot()
        if self.pro_pack_shadow is not None:
            return self.pro_pack_shadow.health_snapshot()
        return {
            "mode": self._pro_pack_mode,
            "active": False,
            "error_code": self._pro_pack_init_error,
            "pack_version": "",
            "pack_sha256_12": "",
            "worker_alive": False,
            "stats": {},
        }

    def get_active_route_capability(self) -> dict[str, Any]:
        """Authoritative IPC `activeRoute` capability reflecting the live running controller (never config alone)."""
        try:
            host_dir_str = str(Path(__file__).resolve().parent)
            if host_dir_str not in sys.path:
                sys.path.insert(0, host_dir_str)
            import pro_pack_routing as ppr
            ctrl = self.pro_pack_active
            if ctrl is not None and ctrl.is_running():
                return ppr.build_active_route_capability(
                    enabled=True,
                    profile=ctrl.config.profile,
                    source_lang="en",
                )
            return ppr.build_active_route_capability(enabled=False)
        except Exception:
            return {"enabled": False, "profile": "off", "sourceLang": "", "aliases": []}

    def is_active_pro_candidate(self, item: dict[str, Any]) -> bool:
        """Shared pre-scheduler batch-split predicate (): True iff item belongs to Active single-shot path."""
        ctrl = self.pro_pack_active
        if ctrl is None or not isinstance(item, dict):
            return False
        k = item.get("kind") if type(item.get("kind")) is str else ""
        return bool(ctrl.is_candidate(
            kind=k,
            lang=item.get("lang") if type(item.get("lang")) is str else "auto",
            domain_hint=item.get("domainHint") if type(item.get("domainHint")) is str else "",
            image=(k.strip().lower() == "image"),
        ))

    def _infer_prepared_request(
        self,
        *,
        protected_src: str,
        context: str,
        kind: str,
        emotion: str,
        timeout: float,
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
        gen_policy: ControlledGenerationPolicy | None = None,
        preflight_fn: Callable[[Any], tuple[bool, ...]] | None = None,
        min_predict_tokens: int = 16,
        glossary_pairs: list[tuple[str, str]] | tuple[tuple[str, str], ...] | None = None,
    ) -> tuple[str, float, bool, str, ExecutionSnapshot, Any]:
        """Single-shot prepared inference path used by `ProPackActiveController` (zero retries, no partial emit)."""
        policy = (
            gen_policy
            if gen_policy is not None
            else ControlledGenerationPolicy(min_predict_tokens=max(16, int(min_predict_tokens)))
        )
        direct_leased = False
        if cancel_handle is not None or slot_id_override is not None:
            mt, eff_slot, lease_err, snap = self.acquire_mt_for_slot_with_snapshot(
                cancel_handle, slot_id_override, deadline_mono=deadline_mono
            )
            if mt is None:
                self._set_last_mt_stats({"retry_count": 0, "fallback_reason": lease_err})
                return "", 0.0, False, lease_err, snap, None
        else:
            mt, lease_err, snap = self._begin_direct_mt_lease_with_snapshot(
                deadline_mono=deadline_mono, timeout=timeout
            )
            if mt is None:
                self._set_last_mt_stats({"retry_count": 0, "fallback_reason": lease_err})
                return "", 0.0, False, lease_err, snap, None
            direct_leased = True
            eff_slot = None
        try:
            eff_ctx = context
            eff_pairs = glossary_pairs
            if preflight_fn is not None:
                pf_res = preflight_fn(mt)
                if len(pf_res) >= 3:
                    fits, eff_ctx, eff_pairs = bool(pf_res[0]), str(pf_res[1] or ""), pf_res[2]
                else:
                    fits, eff_ctx = bool(pf_res[0]), str(pf_res[1] or "")
                if not fits:
                    self._set_last_mt_stats({"retry_count": 0, "fallback_reason": "context_exceeded"})
                    return "", 0.0, False, "active_budget_exceeded", snap, mt
            if cancel_handle is not None and hasattr(mt, "translate_stream"):
                zh, ms, ok = mt.translate_stream(
                    protected_src, image=False, context=eff_ctx, timeout=timeout, on_partial=None,
                    kind=kind, emotion=emotion, cancel_handle=cancel_handle,
                    slot_id_override=eff_slot, deadline_mono=deadline_mono, gen_policy=policy,
                    glossary_pairs=eff_pairs,
                )
            elif isinstance(mt, (IsolatedLlamaServer, MockLlamaServer)):
                zh, ms, ok = mt.translate(
                    protected_src, image=False, context=eff_ctx, timeout=timeout,
                    kind=kind, emotion=emotion, cancel_handle=cancel_handle,
                    slot_id_override=eff_slot, deadline_mono=deadline_mono, gen_policy=policy,
                    glossary_pairs=eff_pairs,
                )
            else:
                zh, ms, ok = mt.translate(protected_src, image=False, context=eff_ctx, timeout=timeout)
        finally:
            if direct_leased:
                self._end_direct_mt_lease()
        self._set_last_mt_stats(mt.get_last_stats() if hasattr(mt, "get_last_stats") else {})
 # Lease succeeded; leave lease_err empty so Active classifies stop_type=="limit" accurately.
        return zh, ms, ok, "", snap, mt

    def record_pro_pack_batch_skip(self) -> None:
        if self.pro_pack_shadow is not None:
            self.pro_pack_shadow.record_batch_skip()

    def _stop_pro_pack_shadow(self, timeout_s: float = 2.0) -> dict[str, Any]:
        stop_ok = True
        worker_alive = False
        stop_err = ""
        for ctrl, err_fallback in ((self.pro_pack_shadow, "shadow_stop_error"), (self.pro_pack_active, "active_stop_error")):
            if ctrl is None:
                continue
            try:
                st = ctrl.stop(timeout_s=timeout_s)
                if not st.get("pro_pack_stop_ok", True):
                    stop_ok = False
                if st.get("pro_pack_worker_alive", False):
                    worker_alive = True
                if st.get("pro_pack_stop_error") and not stop_err:
                    stop_err = str(st["pro_pack_stop_error"])
            except Exception:
                stop_ok = False
                worker_alive = True
                if not stop_err:
                    stop_err = err_fallback
        return {
            "pro_pack_stop_ok": stop_ok,
            "pro_pack_worker_alive": worker_alive,
            "pro_pack_stop_error": stop_err,
        }

    def corpus_version(self) -> str:
        if self.corpus_store and self.corpus_pack_enabled:
            return str(getattr(self.corpus_store, "pack_version", "on"))
        return "off"

    def _get_tls(self) -> threading.local:
        tls = getattr(self, "_mt_tls", None)
        if tls is None:
            with self._lock:
                tls = getattr(self, "_mt_tls", None)
                if tls is None:
                    tls = threading.local()
                    self._mt_tls = tls
        return tls

    def get_last_mt_stats(self) -> dict[str, Any]:
        st = getattr(self._get_tls(), "last_mt_stats", None)
        return dict(st) if isinstance(st, dict) else {}

    def _set_last_mt_stats(self, stats: dict[str, Any] | None) -> None:
        self._get_tls().last_mt_stats = dict(stats) if isinstance(stats, dict) else {}

    def try_l0_only(
        self,
        text: str,
        lang: str = "auto",
        kind: str = "",
        domain_hint: str = "",
        context: str = "",
        image: bool = False,
    ) -> tuple[str, float, bool, str] | None:
        """Lightweight L0/direct-return routing without invoking MT (safe for pre-batch filtering)."""
        rep_count = 1
        work = text
        if not image:
            work, rep_count = _collapse_spam_repetition(text)
        clean_dom_hint = (domain_hint or "").strip().lower()
        def _wrap(zh_out: str, ms_out: float, ok_out: bool, tier_out: str) -> tuple[str, float, bool, str]:
            if ok_out and zh_out and rep_count > 1:
                zh_out = f"{zh_out.rstrip()} ×{rep_count}"
            return zh_out, ms_out, ok_out, tier_out
        if self.pro_pack_active is not None and not image and self.pro_pack_active.is_candidate(
            kind=kind, lang=lang, domain_hint=clean_dom_hint, image=image
        ):
            return None

        if self.tier_router is not None:
            try:
                l_dom = clean_dom_hint if clean_dom_hint else ("ui" if kind == "ui" else "general")
                if not clean_dom_hint and self.corpus_store and self.corpus_pack_enabled and hasattr(self.corpus_store, "detect_domain"):
                    l_dom, _ = self.corpus_store.detect_domain(work, context, kind=kind)
                hit = self.tier_router.try_translate(
                    work,
                    lang=lang or "auto",
                    kind=kind,
                    domain=l_dom,
                    domain_hint=clean_dom_hint,
                    context=context,
                    image=image,
                )
                if hit is not None:
                    self._set_last_mt_stats({"retry_count": 0, "prompt_tokens": 0, "generated_tokens": 0, "ttft_ms": hit[1], "decode_ms": 0.0, "server_wait_ms": 0.0})
                    return _wrap(hit[0], hit[1], hit[2], hit[3])
            except Exception:
                pass
        if self.corpus_store and self.corpus_pack_enabled and (not image and kind != "voice"):
            try:
                dom = clean_dom_hint or "general"
                if not clean_dom_hint and hasattr(self.corpus_store, "detect_domain"):
                    dom, _ = self.corpus_store.detect_domain(work, context, kind=kind)
                lres = self.corpus_store.lookup(
                    work, src_lang=lang or "auto", domain=dom, context=context,
                    max_examples=0, max_terms=0, allow_direct=True,
                )
                if lres.tier == "direct_return" and lres.direct_zh:
                    self._set_last_mt_stats({"retry_count": 0, "prompt_tokens": 0, "generated_tokens": 0, "ttft_ms": 0.0, "decode_ms": 0.0, "server_wait_ms": 0.0})
                    return _wrap(lres.direct_zh, 0.0, True, "direct_return")
            except Exception:
                pass
        return None

    def try_l0_only_with_snapshot(
        self,
        text: str,
        lang: str = "auto",
        kind: str = "",
        domain_hint: str = "",
        context: str = "",
        image: bool = False,
    ) -> tuple[str, float, bool, str, ExecutionSnapshot] | None:
        """Lightweight L0/direct-return routing returning an atomic ExecutionSnapshot."""
        hit = self.try_l0_only(
            text,
            lang=lang,
            kind=kind,
            domain_hint=domain_hint,
            context=context,
            image=image,
        )
        if hit is None:
            return None
        snap = self.capture_execution_snapshot(cacheable=bool(hit[2]))
        return hit[0], hit[1], hit[2], hit[3], snap

    def acquire_mt_for_slot_with_snapshot(
        self,
        cancel_handle: RequestCancelHandle | None,
        slot_id_override: int | None,
        deadline_mono: float | None = None,
    ) -> tuple[Any | None, int | None, str, ExecutionSnapshot]:
        """Acquire ready MT matching leased mt_generation AND capture its atomic ExecutionSnapshot under _mt_state_lock."""
        if "acquire_mt_for_slot" in self.__dict__:
            mt_ov, slot_ov, err_ov = self.acquire_mt_for_slot(cancel_handle, slot_id_override, deadline_mono=deadline_mono)
            return mt_ov, slot_ov, err_ov, self.capture_execution_snapshot(cacheable=(mt_ov is not None and not err_ov))
        self.last_mt_activity = time.monotonic()
        expected_gen = cancel_handle.mt_generation if cancel_handle is not None else None
        with self._mt_state_lock:
            while True:
                if cancel_handle is not None and cancel_handle.is_cancelled():
                    return None, None, "cancelled", self._capture_execution_snapshot_locked(cacheable=False)
                if expected_gen is not None and self._mt_generation != expected_gen:
                    return None, None, "mt_generation_mismatch", self._capture_execution_snapshot_locked(cacheable=False)
                if deadline_mono is not None and (deadline_mono - time.perf_counter()) <= 0.05:
                    return None, None, "budget_exhausted", self._capture_execution_snapshot_locked(cacheable=False)
                if self._mt is not None:
                    cur_mt = self._mt
                    snap = self._capture_execution_snapshot_locked(cacheable=True)
                    break
                if not self._mt_loading:
                    self._start_mt_loader_locked()
                wait_s = 0.02
                if deadline_mono is not None:
                    rem = deadline_mono - time.perf_counter() - 0.05
                    if rem <= 0.0:
                        return None, None, "budget_exhausted", self._capture_execution_snapshot_locked(cacheable=False)
                    wait_s = min(0.02, rem)
                self._mt_cond.wait(timeout=max(0.005, wait_s))
                err_pair = self._mt_load_error
                if self._mt is None and not self._mt_loading and err_pair is not None and err_pair[0] == self._mt_generation:
                    return None, None, "mt_load_failed", self._capture_execution_snapshot_locked(cacheable=False)
        n_par = int(getattr(cur_mt, "n_parallel", 1) or 1)
        eff_slot = slot_id_override
        if eff_slot is not None and (eff_slot < 0 or eff_slot >= n_par):
            return None, None, "slot_out_of_range", ExecutionSnapshot(
                translation_epoch=snap.translation_epoch,
                mt_profile=snap.mt_profile,
                mt_generation=snap.mt_generation,
                corpus_version=snap.corpus_version,
                pro_pack_mode=snap.pro_pack_mode,
                cacheable=False,
            )
        return cur_mt, eff_slot, "", snap

    def acquire_mt_for_slot(
        self,
        cancel_handle: RequestCancelHandle | None,
        slot_id_override: int | None,
        deadline_mono: float | None = None,
    ) -> tuple[Any | None, int | None, str]:
        mt, eff_slot, err, _ = self.acquire_mt_for_slot_with_snapshot(
            cancel_handle, slot_id_override, deadline_mono=deadline_mono
        )
        return mt, eff_slot, err

    def _begin_direct_mt_lease_with_snapshot(
        self,
        deadline_mono: float | None = None,
        timeout: float = 15.0,
    ) -> tuple[Any | None, str, ExecutionSnapshot]:
        """ + : protect non-scheduler direct MT callers & capture atomic ExecutionSnapshot."""
        if "_begin_direct_mt_lease" in self.__dict__:
            mt_ov, err_ov = self._begin_direct_mt_lease(deadline_mono=deadline_mono, timeout=timeout)
            return mt_ov, err_ov, self.capture_execution_snapshot(cacheable=(mt_ov is not None and not err_ov))
        dl = deadline_mono if deadline_mono is not None else (time.perf_counter() + max(0.5, float(timeout)))
        with self._mt_state_lock:
            while self._mt_switch_paused:
                if self._closed or getattr(self.mt_scheduler, "_closed", False):
                    return None, "hub_closed", self._capture_execution_snapshot_locked(cacheable=False)
                rem = dl - time.perf_counter() - 0.05
                if rem <= 0.0:
                    return None, "mt_switch_busy", self._capture_execution_snapshot_locked(cacheable=False)
                self._mt_cond.wait(timeout=min(0.02, max(0.005, rem)))
            if self._closed or getattr(self.mt_scheduler, "_closed", False):
                return None, "hub_closed", self._capture_execution_snapshot_locked(cacheable=False)
            self._direct_mt_leases += 1
            try:
                while self._mt is None:
                    if self._closed or getattr(self.mt_scheduler, "_closed", False):
                        self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
                        self._mt_cond.notify_all()
                        return None, "hub_closed", self._capture_execution_snapshot_locked(cacheable=False)
                    if self._mt_switch_paused:
                        self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
                        self._mt_cond.notify_all()
                        return None, "mt_switch_busy", self._capture_execution_snapshot_locked(cacheable=False)
                    rem = dl - time.perf_counter() - 0.05
                    if rem <= 0.0:
                        self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
                        self._mt_cond.notify_all()
                        return None, "budget_exhausted", self._capture_execution_snapshot_locked(cacheable=False)
                    if not self._mt_loading:
                        self._start_mt_loader_locked()
                    self._mt_cond.wait(timeout=min(0.02, max(0.005, rem)))
                    err_pair = self._mt_load_error
                    if self._mt is None and not self._mt_loading and err_pair is not None and err_pair[0] == self._mt_generation:
                        self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
                        self._mt_cond.notify_all()
                        return None, "mt_load_failed", self._capture_execution_snapshot_locked(cacheable=False)
                return self._mt, "", self._capture_execution_snapshot_locked(cacheable=True)
            except Exception:
                self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
                self._mt_cond.notify_all()
                raise

    def _begin_direct_mt_lease(self, deadline_mono: float | None = None, timeout: float = 15.0) -> tuple[Any | None, str]:
        mt, err, _ = self._begin_direct_mt_lease_with_snapshot(deadline_mono=deadline_mono, timeout=timeout)
        return mt, err

    def _end_direct_mt_lease(self) -> None:
        with self._mt_state_lock:
            self._direct_mt_leases = max(0, self._direct_mt_leases - 1)
            self._mt_cond.notify_all()

    def translate_with_corpus_snapshot(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        lang: str = "auto",
        kind: str = "",
        timeout: float = 15.0,
        on_partial: Any = None,
        emotion: str = "",
        domain_hint: str = "",
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
    ) -> tuple[str, float, bool, str, ExecutionSnapshot, bool, str]:
        """Authoritative snapshot-bound corpus + MT routing returning (zh, ms, ok, tier, snapshot, terminal, reason)."""
        rep_count = 1
        if not image:
            text, rep_count = _collapse_spam_repetition(text)
        clean_dom_hint = (domain_hint or "").strip().lower()
        def _emit_shadow(core_zh: str, ok_out: bool, tier_out: str) -> None:
            if self.pro_pack_shadow is not None:
                self.pro_pack_shadow.submit_outcome(
                    work=text,
                    core_zh=core_zh,
                    ok=ok_out,
                    corpus_tier=tier_out,
                    kind=kind,
                    lang=lang,
                    domain_hint=clean_dom_hint,
                    image=image,
                    context=context,
                )
        def _finish(
            zh_out: str,
            ms_out: float,
            ok_out: bool,
            tier_out: str,
            snap_in: ExecutionSnapshot,
            *,
            terminal: bool = False,
            reason: str = "",
            skip_slang_post: bool = False,
        ) -> tuple[str, float, bool, str, ExecutionSnapshot, bool, str]:
            if ok_out and zh_out and not image and not skip_slang_post and tier_out not in ("l0_exact", "direct_return"):
                zh_out = _postprocess_slang_output(text, zh_out, context)
            _emit_shadow(zh_out, ok_out, tier_out)
            if ok_out and zh_out and rep_count > 1:
                zh_out = f"{zh_out.rstrip()} ×{rep_count}"
            eff_cacheable = bool(snap_in.cacheable and ok_out and not terminal and (cancel_handle is None or not cancel_handle.is_cancelled()))
            eff_snap = snap_in if snap_in.cacheable == eff_cacheable else ExecutionSnapshot(
                translation_epoch=snap_in.translation_epoch,
                mt_profile=snap_in.mt_profile,
                mt_generation=snap_in.mt_generation,
                corpus_version=snap_in.corpus_version,
                pro_pack_mode=snap_in.pro_pack_mode,
                cacheable=eff_cacheable,
            )
            return zh_out, ms_out, ok_out, tier_out, eff_snap, terminal, reason
 # Step 3 (A2): Active single-shot verified Pro Pack runs BEFORE L0/corpus/baseline MT
        if self.pro_pack_active is not None and not image:
            def _probe_mt() -> Any:
                with self._mt_state_lock:
                    return self._mt
            active_res = self.pro_pack_active.execute_request(
                text=text,
                context=context,
                kind=kind,
                lang=lang,
                domain_hint=clean_dom_hint,
                image=image,
                emotion=emotion,
                timeout=timeout,
                cancel_handle=cancel_handle,
                slot_id_override=slot_id_override,
                deadline_mono=deadline_mono,
                infer_prepared_fn=self._infer_prepared_request,
                prompt_builder=_build_active_prompt_str,
                non_cacheable_snap_fn=lambda: self.capture_execution_snapshot(cacheable=False),
                mt_probe_fn=_probe_mt,
            )
            if active_res is not None:
                a_zh, a_ms, a_ok, a_tier, a_snap, a_term, a_reason = active_res
                return _finish(
                    a_zh, a_ms, a_ok, a_tier, a_snap,
                    terminal=a_term,
                    reason=a_reason,
                    skip_slang_post=(a_tier == "pro_active_verified"),
                )

        if self.tier_router is not None:
            try:
                l_dom = clean_dom_hint if clean_dom_hint else ("ui" if kind == "ui" else "general")
                if not clean_dom_hint and self.corpus_store and self.corpus_pack_enabled and hasattr(self.corpus_store, "detect_domain"):
                    l_dom, _ = self.corpus_store.detect_domain(text, context, kind=kind)
                hit = self.tier_router.try_translate(
                    text,
                    lang=lang or "auto",
                    kind=kind,
                    domain=l_dom,
                    domain_hint=clean_dom_hint,
                    context=context,
                    image=image,
                )
                if hit is not None:
                    self._set_last_mt_stats({"retry_count": 0, "prompt_tokens": 0, "generated_tokens": 0, "ttft_ms": hit[1], "decode_ms": 0.0, "server_wait_ms": 0.0})
                    l0_snap = self.capture_execution_snapshot(cacheable=True)
                    return _finish(hit[0], hit[1], hit[2], hit[3], l0_snap)
            except Exception:
                pass
        prompt_ctx = context
        tier_tag = "miss" if self.corpus_pack_enabled else "off"
        if self.corpus_store and self.corpus_pack_enabled:
            try:
                allow_direct = (not image and kind != "voice")
                dom = "general"
                dom_label = ""
                if hasattr(self.corpus_store, "detect_domain"):
                    dom, dom_label = self.corpus_store.detect_domain(text, context, kind=kind)
                else:
                    sys.path.insert(0, str(Path(__file__).resolve().parent))
                    import corpus_store as cs
                    if hasattr(cs, "detect_domain"):
                        dom, dom_label = cs.detect_domain(text, context, kind=kind)
                    elif re.search(r"\b(api|dns|llm|gpu|kernel|rust|git|kv-cache)\b", (text + " " + context), re.I):
                        dom = "tech_ai"
                lres = self.corpus_store.lookup(
                    text,
                    src_lang=lang or "auto",
                    domain=dom,
                    context=context,
                    max_examples=(0 if (image or kind == "voice") else 2),
                    max_terms=3,
                    allow_direct=allow_direct,
                )
                if allow_direct and lres.tier == "direct_return" and lres.direct_zh:
                    self._set_last_mt_stats({"retry_count": 0, "prompt_tokens": 0, "generated_tokens": 0, "ttft_ms": 0.0, "decode_ms": 0.0, "server_wait_ms": 0.0})
                    dr_snap = self.capture_execution_snapshot(cacheable=True)
                    return _finish(lres.direct_zh, 0.0, True, "direct_return", dr_snap)
                if lres.tier == "prompt_hints":
                    parts: list[str] = []
                    if dom_label and dom != "general":
                        parts.append(f"领域：{dom_label}")
                    if context and not image:
                        parts.append(context)
                    if lres.terms:
                        parts.append("术语参考：" + "、".join(f"{t['src']}→{t['zh']}" for t in lres.terms))
                    if lres.examples:
                        parts.append("相似句参考：" + "；".join(f"{e['src']}={e['zh']}" for e in lres.examples))
                    prompt_ctx = "；".join(parts)
                    tier_tag = "prompt_hints"
            except Exception:
                prompt_ctx = context
                tier_tag = "miss" if self.corpus_pack_enabled else "off"
        direct_leased = False
        if cancel_handle is not None or slot_id_override is not None:
            mt, eff_slot, lease_err, snap = self.acquire_mt_for_slot_with_snapshot(cancel_handle, slot_id_override, deadline_mono=deadline_mono)
            if mt is None:
                self._set_last_mt_stats({"retry_count": 0, "fallback_reason": lease_err})
                _emit_shadow("", False, lease_err)
                return "", 0.0, False, lease_err, snap, False, lease_err
        else:
            mt, lease_err, snap = self._begin_direct_mt_lease_with_snapshot(deadline_mono=deadline_mono, timeout=timeout)
            if mt is None:
                self._set_last_mt_stats({"retry_count": 0, "fallback_reason": lease_err})
                _emit_shadow("", False, lease_err)
                return "", 0.0, False, lease_err, snap, False, lease_err
            direct_leased = True
            eff_slot = None
        try:
            if on_partial and hasattr(mt, "translate_stream"):
                zh, ms, ok = mt.translate_stream(
                    text, image=image, context=prompt_ctx, timeout=timeout, on_partial=on_partial,
                    kind=kind, emotion=emotion, cancel_handle=cancel_handle,
                    slot_id_override=eff_slot, deadline_mono=deadline_mono,
                )
            elif isinstance(mt, (IsolatedLlamaServer, MockLlamaServer)):
                zh, ms, ok = mt.translate(
                    text, image=image, context=prompt_ctx, timeout=timeout,
                    kind=kind, emotion=emotion, cancel_handle=cancel_handle,
                    slot_id_override=eff_slot, deadline_mono=deadline_mono,
                )
            else:
                zh, ms, ok = mt.translate(text, image=image, context=prompt_ctx, timeout=timeout)
        except BaseException:
            _emit_shadow("", False, "mt_exception")
            raise
        finally:
            if direct_leased:
                self._end_direct_mt_lease()
        self._set_last_mt_stats(mt.get_last_stats() if hasattr(mt, "get_last_stats") else {})
        return _finish(zh, ms, ok, tier_tag, snap)

    def translate_with_corpus(
        self,
        text: str,
        image: bool = False,
        context: str = "",
        lang: str = "auto",
        kind: str = "",
        timeout: float = 15.0,
        on_partial: Any = None,
        emotion: str = "",
        domain_hint: str = "",
        cancel_handle: RequestCancelHandle | None = None,
        slot_id_override: int | None = None,
        deadline_mono: float | None = None,
    ) -> tuple[str, float, bool, str]:
        """Backward-compatible 4-tuple wrapper over translate_with_corpus_snapshot()."""
        zh, ms, ok, tier, _, _, _ = self.translate_with_corpus_snapshot(
            text,
            image=image,
            context=context,
            lang=lang,
            kind=kind,
            timeout=timeout,
            on_partial=on_partial,
            emotion=emotion,
            domain_hint=domain_hint,
            cancel_handle=cancel_handle,
            slot_id_override=slot_id_override,
            deadline_mono=deadline_mono,
        )
        return zh, ms, ok, tier

    def next_conn_id(self) -> int:
        with self._conn_id_lock:
            self._next_conn_id += 1
            return self._next_conn_id

    def _prune_live_asr_orphans_locked(self) -> int:
        alive: list[Any] = []
        for eng in self._live_asr_orphans:
            proc = getattr(eng, "proc", None)
            if proc is not None and proc.poll() is None:
                alive.append(eng)
            elif proc is None and not getattr(eng, "_closed", True):
                alive.append(eng)
        self._live_asr_orphans = alive
        return len(alive)

    def _stop_single_asr_locked(self, eng: Any, label: str) -> bool:
        if eng is None:
            return True
        ok = True
        try:
            res = None
            if hasattr(eng, "stop"):
                res = eng.stop()
            elif hasattr(eng, "close"):
                res = eng.close()
            if res is False:
                ok = False
        except Exception as exc:
            self.last_asr_stop_error = f"{label}:{type(exc).__name__}"
            ok = False
        proc = getattr(eng, "proc", None)
        if proc is not None and proc.poll() is None:
            self.last_asr_stop_error = f"{label}:still_alive"
            ok = False
        if not ok:
            if not self.last_asr_stop_error:
                self.last_asr_stop_error = f"{label}:stop_returned_false"
            if eng not in self._live_asr_orphans:
                self._live_asr_orphans.append(eng)
        return ok

    def _current_mt_n_parallel_locked(self) -> int:
        if self._mt is not None:
            return max(1, min(8, int(getattr(self._mt, "n_parallel", 1) or 1)))
        if self.mt_profile == "quality":
            return 1
        try:
            return max(1, min(8, int(load_config().get("switches", {}).get("mtParallel", 4))))
        except Exception:
            return 4

    class _NeedMtFastSwitch(Exception):
        pass

    _SENSEVOICE_CJK_LANGS = frozenset({"zh", "ja", "ko", "yue"})

    def _will_select_ct2_locked(self, requested_lang: str, backend_pref: str = "") -> bool:
        sw = load_config().get("switches", {})
        pref = (backend_pref or str(sw.get("asrBackend", "auto"))).lower()
        lang = (requested_lang or "auto").lower().split("-")[0]
        if pref in ("sherpa_zipformer_en", "sherpa_zipformer_en_20m") and lang == "en":
            return False
        if pref in ("moonshine_en", "moonshine_en_ct2_fallback") and lang == "en":
            return False
        if pref == "sensevoice":
            if self._sensevoice_available():
                return False
        if pref == "auto":
            if lang in self._SENSEVOICE_CJK_LANGS and self._sensevoice_available():
                return False
            if lang == "auto" and self._sensevoice_available() and not (self._ct2_available() and self._has_cuda_for_ct2()):
                return False
            if not self._ct2_available() and lang in SenseVoiceSubprocessEngine.SUPPORTED_LANGS and self._sensevoice_available():
                return False
        return True

    def _wait_other_asr_idle_locked(self, keep: str, timeout_s: float = 8.0) -> bool:
        deadline = time.monotonic() + max(0.2, timeout_s)
        while True:
            busy = False
            for name, eng in (("ct2", self._ct2), ("sensevoice", self._sensevoice), ("moonshine", self._moonshine), ("sherpa", self._sherpa)):
                if name != keep and eng is not None and self._asr_active_leases.get(id(eng), 0) > 0:
                    busy = True
                    break
            if not busy:
                return True
            rem = deadline - time.monotonic()
            if rem <= 0:
                return False
            self._asr_cond.wait(timeout=min(0.05, rem))

    def _stop_other_asr_locked(self, keep: str) -> bool:
        """Strict ASR mutual exclusion: NEVER hold >1 live ASR subprocess in RAM/VRAM simultaneously."""
        all_ok = True
        for name, attr in (("ct2", "_ct2"), ("sensevoice", "_sensevoice"), ("moonshine", "_moonshine"), ("sherpa", "_sherpa")):
            if name == keep:
                continue
            eng = getattr(self, attr)
            if eng is not None:
                if not self._stop_single_asr_locked(eng, name):
                    all_ok = False
                setattr(self, attr, None)
        self._prune_live_asr_orphans_locked()
        return all_ok

    def _asr_loaded_count(self) -> int:
        return sum(1 for e in (self._ct2, self._sensevoice, self._moonshine, self._sherpa) if e is not None)

    def _select_asr_locked(self, requested_lang: str, backend_pref: str = "") -> Any:
        sw = load_config().get("switches", {})
        pref = (backend_pref or str(sw.get("asrBackend", "auto"))).lower()
        lang = (requested_lang or "auto").lower().split("-")[0]
        if pref in ("sherpa_zipformer_en", "sherpa_zipformer_en_20m") and lang == "en":
            variant = "en_20m" if pref == "sherpa_zipformer_en_20m" else "en_2023_06_26"
            return self._get_asr_kind_locked("sherpa", variant=variant)
        if pref in ("moonshine_en", "moonshine_en_ct2_fallback") and lang == "en":
            variant = str(sw.get("moonshineVariant", "tiny_streaming_en"))
            return self._get_asr_kind_locked("moonshine", variant=variant)
        if pref == "sensevoice" and self._sensevoice_available():
            try:
                return self._get_asr_kind_locked("sensevoice")
            except Exception:
                pass
        if pref == "auto":
            prefer_sv = (
                (lang in self._SENSEVOICE_CJK_LANGS and self._sensevoice_available())
                or (lang == "auto" and self._sensevoice_available() and not (self._ct2_available() and self._has_cuda_for_ct2()))
                or (not self._ct2_available() and lang in SenseVoiceSubprocessEngine.SUPPORTED_LANGS and self._sensevoice_available())
            )
            if prefer_sv:
                try:
                    return self._get_asr_kind_locked("sensevoice")
                except Exception:
                    pass
            try:
                return self._get_asr_kind_locked("ct2")
            except self._NeedMtFastSwitch:
                raise
            except Exception:
                if lang in SenseVoiceSubprocessEngine.SUPPORTED_LANGS and self._sensevoice_available():
                    return self._get_asr_kind_locked("sensevoice")
                raise
        return self._get_asr_kind_locked("ct2")

    @staticmethod
    def _is_mt_instance_alive(inst: Any) -> bool:
        if inst is None:
            return False
        alive_fn = getattr(inst, "is_alive", None)
        if callable(alive_fn):
            try:
                return bool(alive_fn())
            except Exception:
                return True
        child = getattr(inst, "child", None)
        if child is not None:
            try:
                return child.poll() is None
            except Exception:
                return True
        return False

    def _is_quality_blocking_ct2_locked(self) -> bool:
        return (
            self.mt_profile == "quality"
            or self._mt_building_quality
            or self._mt_quality_switching_in
            or self._mt_quality_draining
            or bool(self._live_mt_orphans)
        )

    def _prune_live_mt_orphans_locked(self) -> int:
        if not self._live_mt_orphans:
            if self._mt_quality_stopping == 0:
                self.last_mt_stop_error = ""
                if not self._mt_building_quality and self.mt_profile != "quality":
                    self._mt_quality_draining = False
            return 0
        alive: list[Any] = []
        for inst in self._live_mt_orphans:
            if self._is_mt_instance_alive(inst):
                alive.append(inst)
        self._live_mt_orphans = alive
        if not alive:
            if self._mt_quality_stopping == 0:
                self.last_mt_stop_error = ""
                if self.mt_profile != "quality" and not self._mt_building_quality:
                    self._mt_quality_draining = False
        return len(alive)

    def _stop_mt_instance_checked(
        self,
        inst: Any,
        is_quality: bool = False,
        already_counted: bool = False,
    ) -> tuple[bool, str]:
        """Stop an MT instance and verify it is no longer alive ().
        Returns (stopped_cleanly, error_msg)."""
        if inst is None:
            if is_quality and already_counted:
                with self._mt_state_lock:
                    self._mt_quality_stopping = max(0, self._mt_quality_stopping - 1)
                    self._prune_live_mt_orphans_locked()
                    self._mt_cond.notify_all()
            return True, ""
        if is_quality and not already_counted:
            with self._mt_state_lock:
                self._mt_quality_stopping += 1
                self._mt_quality_draining = True
        try:
            err_msg = ""
            try:
                inst.stop()
            except Exception as exc:
 # Never include raw exception message (may contain local filesystem paths).
                err_msg = f"mt_stop_exception:{type(exc).__name__}"
            still_alive = self._is_mt_instance_alive(inst)
            if err_msg and not still_alive:
 # Exception was raised, yet process has already exited (no lingering live orphan).
                with self._mt_state_lock:
                    self._live_mt_orphans = [x for x in self._live_mt_orphans if x is not inst]
                    return True, ""
            if still_alive or err_msg:
                if not err_msg:
                    pid = getattr(getattr(inst, "child", None), "pid", None)
                    err_msg = f"mt_still_alive:pid={pid}" if isinstance(pid, int) else "mt_still_alive"
                with self._mt_state_lock:
                    if inst not in self._live_mt_orphans:
                        self._live_mt_orphans.append(inst)
                    self.last_mt_stop_error = err_msg
                    if is_quality or self.mt_profile == "quality":
                        self._mt_quality_draining = True
                return False, err_msg
            with self._mt_state_lock:
                self._live_mt_orphans = [x for x in self._live_mt_orphans if x is not inst]
            return True, ""
        finally:
            if is_quality:
                with self._mt_state_lock:
                    self._mt_quality_stopping = max(0, self._mt_quality_stopping - 1)
                    self._prune_live_mt_orphans_locked()
                    self._mt_cond.notify_all()
            else:
                with self._mt_state_lock:
                    self._prune_live_mt_orphans_locked()

    def _try_reap_mt_orphans_under_build_lock(self) -> int:
        with self._mt_state_lock:
            candidates = list(self._live_mt_orphans)
        for inst in candidates:
            if not self._is_mt_instance_alive(inst):
                with self._mt_state_lock:
                    self._live_mt_orphans = [x for x in self._live_mt_orphans if x is not inst]
                continue
            try:
                inst.stop()
            except Exception as exc:
                with self._mt_state_lock:
                    self.last_mt_stop_error = f"mt_stop_exception:{type(exc).__name__}"
        with self._mt_state_lock:
            return self._prune_live_mt_orphans_locked()

    def _get_asr_kind_locked(self, kind: str, variant: str = "") -> Any:
 # reject any new ASR creation/acquisition once shutdown has begun.
        if self._closed or self._asr_closed:
            raise RuntimeError("hub_closed")
        self.last_asr_activity = time.monotonic()
        while self._asr_switching:
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            if not self._asr_cond.wait(timeout=5.0):
                raise RuntimeError("asr_switch_timeout")
        if self._closed or self._asr_closed:
            raise RuntimeError("hub_closed")
        self._asr_switching = True
        try:
            if not self._wait_other_asr_idle_locked(keep=kind, timeout_s=8.0):
                raise RuntimeError("asr_busy_timeout")
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            if kind == "ct2":
                with self._mt_state_lock:
                    if self._closed:
                        raise RuntimeError("hub_closed")
                    self._prune_live_mt_orphans_locked()
                    q_busy = self._is_quality_blocking_ct2_locked()
                if q_busy:
                    raise self._NeedMtFastSwitch()
            if not self._stop_other_asr_locked(keep=kind):
                raise RuntimeError(f"asr_stop_failed:{self.last_asr_stop_error}")
            if self._prune_live_asr_orphans_locked() > 0:
                raise RuntimeError(f"asr_orphan_alive:{self.last_asr_stop_error}")
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            if kind == "ct2":
                if self._ct2 is not None:
                    proc = getattr(self._ct2, "proc", None)
                    if getattr(self._ct2, "_closed", False) or (proc is not None and proc.poll() is not None):
                        self._stop_single_asr_locked(self._ct2, "ct2")
                        self._ct2 = None
                if self._ct2 is None:
                    if self.mock_models:
                        self._ct2 = MockCT2Engine()
                    else:
                        sw = load_config().get("switches", {})
                        self._ct2 = (CT2SubprocessEngine(device=str(sw.get("asrDevice", "auto")), compute_type=str(sw.get("asrComputeType", "auto"))) if bool(sw.get("ct2Subprocess", True)) else CT2TurboEngine(device=str(sw.get("asrDevice", "auto")), compute_type=str(sw.get("asrComputeType", "auto"))))
                    self.ct2_load_count += 1
                return self._ct2
            if kind == "sensevoice":
                if self._sensevoice is not None:
                    proc = getattr(self._sensevoice, "proc", None)
                    if getattr(self._sensevoice, "_closed", False) or (proc is not None and proc.poll() is not None):
                        self._stop_single_asr_locked(self._sensevoice, "sensevoice")
                        self._sensevoice = None
                if self._sensevoice is None:
                    if self.mock_models:
                        self._sensevoice = MockCT2Engine()
                    else:
                        sw = load_config().get("switches", {})
                        self._sensevoice = SenseVoiceSubprocessEngine(
                            model_dir=sw.get("senseVoiceModelDir"),
                            num_threads=int(sw.get("senseVoiceThreads", 4)),
                        )
                    self.sensevoice_load_count += 1
                return self._sensevoice
            if kind == "moonshine":
                if self._moonshine is None:
                    self._moonshine = MockCT2Engine() if self.mock_models else MoonshineEnEngine(variant=variant or "tiny_streaming_en")
                    self.moonshine_load_count += 1
                return self._moonshine
            if kind == "sherpa":
                if self._sherpa is None:
                    self._sherpa = MockCT2Engine() if self.mock_models else SherpaStreamingZipformerEngine(variant=variant or "en_2023_06_26")
                    self.sherpa_load_count += 1
                return self._sherpa
            raise ValueError(f"unknown_asr_kind:{kind}")
        finally:
            self._asr_switching = False
            self._asr_cond.notify_all()

    class _AsrLeaseCtx:
        def __init__(self, hub: "SharedModelHub", requested_lang: str, backend_pref: str) -> None:
            self._hub = hub
            self._lang = requested_lang
            self._pref = backend_pref
            self._eng: Any = None

        def __enter__(self) -> Any:
            eng = self._hub._acquire_asr_selected_with_mt_guard(self._lang, self._pref, take_lease=True)
            self._eng = eng
            return eng

        def __exit__(self, exc_type, exc, tb) -> None:
            if self._eng is not None:
                eid = id(self._eng)
                with self._hub._lock:
                    cnt = self._hub._asr_active_leases.get(eid, 1) - 1
                    if cnt <= 0:
                        self._hub._asr_active_leases.pop(eid, None)
                    else:
                        self._hub._asr_active_leases[eid] = cnt
                    self._hub._asr_cond.notify_all()

    def asr_lease(self, requested_lang: str, backend_pref: str = "") -> "_AsrLeaseCtx":
        return SharedModelHub._AsrLeaseCtx(self, requested_lang, backend_pref)

    def touch(self) -> None:
        self.last_activity = time.monotonic()

    def inc_conn(self, client_type: str = "browser") -> int:
        with self._conn_lock:
            self._active_conns += 1
            self._browser_refs += 1
            self.last_activity = time.monotonic()
            return self._active_conns

    def dec_conn(self, client_type: str = "browser") -> int:
        with self._conn_lock:
            self._active_conns = max(0, self._active_conns - 1)
            self._browser_refs = max(0, self._browser_refs - 1)
            self.last_activity = time.monotonic()
            return self._active_conns

    def dispatch_browser_lyrics_fallback(self, msg: dict[str, Any]) -> dict[str, Any]:
        """Standalone desktop client & game mode are retired; return immediate fallback to browser in-page subtitles."""
        return {
            "displayed": False,
            "fallback": True,
            "host": "local.dragon.lab",
            "cueId": msg.get("cueId"),
            "epoch": msg.get("epoch"),
            "reason": "browser_in_page_only",
        }

    def unload_heavy(
        self,
        targets: tuple[str, ...] = ("ct2", "sensevoice", "moonshine", "ocr", "mt"),
        lease_wait_timeout_s: float = 8.0,
        drain_timeout_s: float = 2.0,
    ) -> dict[str, Any]:
        """空闲释放内存和显存: releases ONLY in-memory RAM/VRAM engines.
        Respects active ASR leases, orphan tracking, and strict MT scheduler drain (lock order: mt_switch_lock -> scheduler -> hub._lock).
        NEVER deletes model weights, binaries, or configs on D: disk; next call auto-reloads offline."""
        unloaded: list[str] = []
        skipped_busy: list[str] = []
        failed_stop: list[str] = []
        asr_targets = [n for n in ("ct2", "sensevoice", "moonshine", "sherpa") if n in targets]
        want_mt = "mt" in targets
        mt_drained = True
        mt_rem_busy = 0
        mt_switch_begun = False
        pending_loader: threading.Thread | None = None
        old_mt_to_stop: Any = None
        old_mt_was_quality = False
        if want_mt:
            self._mt_switch_lock.acquire()
        try:
            if want_mt:
                drain_dl = time.monotonic() + max(0.05, float(drain_timeout_s))
                with self._mt_state_lock:
                    self._mt_switch_paused = True
                _, sched_drained, sched_rem = self.mt_scheduler.begin_mt_switch(drain_timeout_s=drain_timeout_s)
                mt_switch_begun = True
                with self._mt_state_lock:
                    while self._direct_mt_leases > 0 and time.monotonic() < drain_dl:
                        rem = max(0.01, drain_dl - time.monotonic())
                        self._mt_cond.wait(timeout=min(0.05, rem))
                    direct_rem = self._direct_mt_leases
                mt_rem_busy = sched_rem + direct_rem
                mt_drained = sched_drained and (direct_rem == 0)
            with self._lock:
                if asr_targets and any(getattr(self, f"_{n}") is not None for n in asr_targets):
                    wait_ok = True
                    while self._asr_switching:
                        if not self._asr_cond.wait(timeout=min(5.0, max(0.2, lease_wait_timeout_s))):
                            wait_ok = False
                            break
                    if not wait_ok:
                        skipped_busy.extend(n for n in asr_targets if getattr(self, f"_{n}") is not None)
                    else:
                        self._asr_switching = True
                        try:
                            dl = time.monotonic() + max(0.05, float(lease_wait_timeout_s))
                            while True:
                                busy_any = False
                                for n in asr_targets:
                                    eng = getattr(self, f"_{n}")
                                    if eng is not None and self._asr_active_leases.get(id(eng), 0) > 0:
                                        busy_any = True
                                        break
                                if not busy_any:
                                    break
                                rem = dl - time.monotonic()
                                if rem <= 0:
                                    break
                                self._asr_cond.wait(timeout=min(0.05, rem))
                            for n in asr_targets:
                                eng = getattr(self, f"_{n}")
                                if eng is None:
                                    continue
                                if self._asr_active_leases.get(id(eng), 0) > 0:
                                    skipped_busy.append(f"{n}:busy")
                                    continue
                                if self._stop_single_asr_locked(eng, n):
                                    setattr(self, f"_{n}", None)
                                    unloaded.append(n)
                                else:
                                    failed_stop.append(n)
                            self._prune_live_asr_orphans_locked()
                        finally:
                            self._asr_switching = False
                            self._asr_cond.notify_all()
                if "ocr" in targets:
                    pass
            if "ocr" in targets:
                ocr_res = self._stop_ocr_lifecycle(is_shutdown=False, wait_timeout_s=lease_wait_timeout_s)
                if ocr_res.get("busy"):
                    skipped_busy.append("ocr:busy")
                elif not ocr_res.get("ok"):
                    failed_stop.append(f"ocr:{ocr_res.get('error') or 'ocr_stop_failed'}")
                elif ocr_res.get("had_proc"):
                    unloaded.append("ocr")
            if want_mt:
                q_unload_counted = False
                try:
                    with self._mt_state_lock:
                        if not mt_drained:
                            if self._mt is not None or self._mt_loading or self._direct_mt_leases > 0:
                                skipped_busy.append(f"mt:busy({mt_rem_busy})")
                        else:
                            if self._mt_loading:
                                self._mt_generation += 1
                                pending_loader = self._mt_loader_thread
                                self._mt_cond.notify_all()
                            if self._mt is not None:
                                old_mt_to_stop = self._mt
                                old_mt_was_quality = (self.mt_profile == "quality")
                                if old_mt_was_quality or self._mt_building_quality:
                                    self._mt_quality_draining = True
                                if old_mt_was_quality:
                                    self._mt_quality_stopping += 1
                                    q_unload_counted = True
                                self._mt = None
                    if old_mt_to_stop is not None:
                        with self._mt_build_lock:
                            consumed_u = q_unload_counted
                            q_unload_counted = False
                            ok_stop, stop_err = self._stop_mt_instance_checked(
                                old_mt_to_stop,
                                is_quality=old_mt_was_quality,
                                already_counted=consumed_u,
                            )
                            reaped_rem = self._try_reap_mt_orphans_under_build_lock()
                            if not ok_stop or reaped_rem > 0:
                                failed_stop.append(f"mt:{stop_err or self.last_mt_stop_error or 'orphan_alive'}")
                            else:
                                unloaded.append("mt")
                    else:
                        with self._mt_build_lock:
                            reaped_rem = self._try_reap_mt_orphans_under_build_lock()
                            if reaped_rem > 0:
                                failed_stop.append(f"mt:{self.last_mt_stop_error or 'orphan_alive'}")
                    if pending_loader is not None and pending_loader.is_alive():
                        pending_loader.join(timeout=20.0)
                    with self._mt_state_lock:
                        if self.mt_profile != "quality" and not self._mt_building_quality and self._prune_live_mt_orphans_locked() == 0:
                            self._mt_quality_draining = False
                finally:
                    if q_unload_counted:
                        with self._mt_state_lock:
                            self._mt_quality_stopping = max(0, self._mt_quality_stopping - 1)
                            self._prune_live_mt_orphans_locked()
                            self._mt_cond.notify_all()
        finally:
            if want_mt:
                try:
                    if mt_switch_begun:
                        with self._mt_state_lock:
                            cur_np = self._current_mt_n_parallel_locked()
                            cur_gen = self._mt_generation
                        self.mt_scheduler.finish_mt_switch(cur_np, cur_gen)
                finally:
                    with self._mt_state_lock:
                        self._mt_switch_paused = False
                        self._mt_cond.notify_all()
                    self._mt_switch_lock.release()
        if unloaded:
            self.idle_unload_events += 1
            self.last_idle_unloaded = unloaded
        out: dict[str, Any] = {"unloaded": unloaded, "policy": "空闲释放内存和显存", "disk_files_preserved": True}
        if skipped_busy:
            out["skipped_busy"] = skipped_busy
        if failed_stop:
            out["failed_stop"] = failed_stop
        return out

    def check_tiered_idle_unload(self) -> dict[str, Any]:
        """Tiered idle RAM/VRAM release: unload idle ASR (45s) and OCR (60s) first while keeping
        active MT warm; only release MT after full idleUnloadSeconds (default 120s)."""
        now = time.monotonic()
        sw = load_config().get("switches", {})
        asr_idle_s = float(sw.get("idleUnloadAsrSeconds", 45))
        ocr_idle_s = float(sw.get("idleUnloadOcrSeconds", 60))
        mt_idle_s = float(sw.get("idleUnloadSeconds", 120))
        to_unload: list[str] = []
        if self._ct2 is not None and self.last_asr_activity > 0 and (now - self.last_asr_activity) >= asr_idle_s:
            to_unload.append("ct2")
        if self._sensevoice is not None and self.last_asr_activity > 0 and (now - self.last_asr_activity) >= asr_idle_s:
            to_unload.append("sensevoice")
        if self._moonshine is not None and self.last_asr_activity > 0 and (now - self.last_asr_activity) >= asr_idle_s:
            to_unload.append("moonshine")
        if self._sherpa is not None and self.last_asr_activity > 0 and (now - self.last_asr_activity) >= asr_idle_s:
            to_unload.append("sherpa")
        if self._ocr_proc is not None and self.last_ocr_activity > 0 and (now - self.last_ocr_activity) >= ocr_idle_s:
            to_unload.append("ocr")
        if self._mt is not None and self.last_mt_activity > 0 and (now - self.last_mt_activity) >= mt_idle_s and self.get_active_conns() == 0:
            to_unload.append("mt")
        if not to_unload:
            return {"unloaded": []}
        return self.unload_heavy(tuple(to_unload))

    def get_active_conns(self) -> int:
        with self._conn_lock:
            return self._active_conns

    def _stop_mt_locked(self) -> None:
        if self._mt is not None:
            try:
                self._mt.stop()
            except Exception:
                pass
            self._mt = None

    def set_mt_profile(
        self,
        profile: str,
        drain_timeout_s: float = 2.0,
    ) -> dict[str, Any]:
        """Switch between zero-cost local `fast` (1.8B Q6_K CUDA0) and `quality` (7B-i1-IQ4_XS CUDA0).
        Safety invariants:
        - Serialized globally by self._mt_switch_lock (lock order: mt_switch_lock -> scheduler -> hub._lock).
        - NEVER tears down MT if active slot leases failed to drain before timeout.
        - NEVER co-reside 7B MT with CT2 GPU ASR inside 6GB VRAM or lingering ASR orphans.
        - On ANY failure, scheduler resumes with the EXACT retained hub generation and n_parallel.
        """
        target = "quality" if str(profile or "").lower() == "quality" else "fast"
        def _snap_fields(snap: ExecutionSnapshot) -> dict[str, Any]:
            return {
                "mtProfile": snap.mt_profile,
                "mt_profile": snap.mt_profile,
                "mtGeneration": snap.mt_generation,
                "mt_generation": snap.mt_generation,
                "corpusVersion": snap.corpus_version,
                "translationEpoch": snap.translation_epoch,
            }
        pre_target_fp = self._compute_mt_fingerprint(target, None)
        if target == "quality" and not self.mock_models:
            sw = load_config().get("switches", {})
            raw_q = str(sw.get("qualityModelPath", "")).strip()
            q_mod = resolve_app_path(raw_q) if raw_q else Path()
            if not raw_q or not q_mod.exists():
                return {"ok": False, "switched": False, "reason": "quality_model_missing", **_snap_fields(self.capture_execution_snapshot(cacheable=False))}
        with self._mt_switch_lock:
            old_mt_to_stop: Any = None
            old_mt_was_quality = False
            q_stop_counted = False
            mt_switch_begun = False
            try:
                drain_dl = time.monotonic() + max(0.05, float(drain_timeout_s))
                with self._mt_state_lock:
                    self._mt_switch_paused = True
                target_gen, sched_drained, sched_rem = self.mt_scheduler.begin_mt_switch(drain_timeout_s=drain_timeout_s)
                mt_switch_begun = True
                with self._mt_state_lock:
                    while self._direct_mt_leases > 0 and time.monotonic() < drain_dl:
                        rem = max(0.01, drain_dl - time.monotonic())
                        self._mt_cond.wait(timeout=min(0.05, rem))
                    direct_rem = self._direct_mt_leases
                rem_busy = sched_rem + direct_rem
                drained = sched_drained and (direct_rem == 0)
                if not drained:
                    snap_fail = self.capture_execution_snapshot(cacheable=False)
                    return {
                        "ok": False,
                        "switched": False,
                        "reason": "mt_drain_timeout",
                        "remaining_busy": rem_busy,
                        **_snap_fields(snap_fail),
                    }
 # reap any lingering MT orphans before switching profiles or co-residing GPU workloads.
                with self._mt_build_lock:
                    rem_orphans = self._try_reap_mt_orphans_under_build_lock()
                if rem_orphans > 0:
                    snap_fail = self.capture_execution_snapshot(cacheable=False)
                    return {
                        "ok": False,
                        "switched": False,
                        "mt_orphan_count": rem_orphans,
                        "reason": "mt_orphan_alive",
                        **_snap_fields(snap_fail),
                    }
                if target == "quality":
                    with self._lock:
                        while self._asr_switching:
                            if not self._asr_cond.wait(timeout=5.0):
                                return {"ok": False, "switched": False, "reason": "asr_switch_timeout", **_snap_fields(self.capture_execution_snapshot(cacheable=False))}
                        self._asr_switching = True
                        try:
                            if not self._wait_other_asr_idle_locked(keep="", timeout_s=8.0):
                                return {"ok": False, "switched": False, "reason": "asr_busy_timeout", **_snap_fields(self.capture_execution_snapshot(cacheable=False))}
                            if not self._stop_other_asr_locked(keep=""):
                                return {"ok": False, "switched": False, "reason": "asr_stop_failed", **_snap_fields(self.capture_execution_snapshot(cacheable=False))}
                            if self._prune_live_asr_orphans_locked() > 0:
                                return {"ok": False, "switched": False, "reason": "asr_orphan_alive", **_snap_fields(self.capture_execution_snapshot(cacheable=False))}
 # commit quality reservation/transition BEFORE releasing hub._lock
 # so CT2 cannot sneak into the inter-lock gap (lock order: _lock -> _mt_state_lock).
                            with self._mt_state_lock:
                                self._mt_quality_switching_in = True
                                changed = (target != self.mt_profile)
                                if changed:
                                    old_mt_to_stop = self._mt
                                    old_mt_was_quality = (self.mt_profile == "quality")
                                    self._mt = None
                                    self.mt_profile = target
                                    self._mt_generation = max(self._mt_generation + 1, target_gen)
                                    self._mt_model_fingerprint_12 = pre_target_fp
                                    self._mt_load_error = None
                                    self._mt_cond.notify_all()
                                snap_ok = self._capture_execution_snapshot_locked(cacheable=True)
                        finally:
                            self._asr_switching = False
                            self._asr_cond.notify_all()
                else:
                    with self._mt_state_lock:
                        changed = (target != self.mt_profile)
                        if changed:
                            old_mt_to_stop = self._mt
                            old_mt_was_quality = (self.mt_profile == "quality")
                            if old_mt_was_quality or self._mt_building_quality:
 # reserve _mt_quality_stopping atomically BEFORE releasing _mt_state_lock
 # so concurrent _prune_live_mt_orphans_locked() cannot clear draining before stop() runs.
                                self._mt_quality_draining = True
                            if old_mt_was_quality and old_mt_to_stop is not None:
                                self._mt_quality_stopping += 1
                                q_stop_counted = True
                            self._mt = None
                            self.mt_profile = target
                            self._mt_generation = max(self._mt_generation + 1, target_gen)
                            self._mt_model_fingerprint_12 = pre_target_fp
                            self._mt_load_error = None
                            self._mt_cond.notify_all()
                        snap_ok = self._capture_execution_snapshot_locked(cacheable=True)
                if old_mt_to_stop is not None:
                    with self._mt_build_lock:
                        consumed_q_count = q_stop_counted
                        q_stop_counted = False
                        ok_stop, _stop_err = self._stop_mt_instance_checked(
                            old_mt_to_stop,
                            is_quality=old_mt_was_quality,
                            already_counted=consumed_q_count,
                        )
                        rem_after = self._try_reap_mt_orphans_under_build_lock()
                    if not ok_stop or rem_after > 0:
                        return {
                            "ok": False,
                            "switched": False,
                            "mt_orphan_count": rem_after,
                            "reason": "mt_stop_failed",
                            **_snap_fields(self.capture_execution_snapshot(cacheable=False)),
                        }
                elif target == "fast":
 # Wait for any in-flight quality loader to finish cleaning up stale instance before clearing draining flag.
                    with self._mt_state_lock:
                        wait_q = self._mt_building_quality or self._mt_quality_draining
                    if wait_q:
                        with self._mt_build_lock:
                            rem_after = self._try_reap_mt_orphans_under_build_lock()
                        if rem_after > 0:
                            return {
                                "ok": False,
                                "switched": False,
                                "mt_orphan_count": rem_after,
                                "reason": "mt_orphan_alive",
                                **_snap_fields(self.capture_execution_snapshot(cacheable=False)),
                            }
                with self._mt_state_lock:
                    if target == "fast" and not self._mt_building_quality and self._mt_quality_stopping == 0 and self._prune_live_mt_orphans_locked() == 0:
                        self._mt_quality_draining = False
                    snap_final = self._capture_execution_snapshot_locked(cacheable=True)
                return {"ok": True, "switched": changed, **_snap_fields(snap_final)}
            finally:
                try:
                    with self._mt_state_lock:
                        if q_stop_counted:
                            self._mt_quality_stopping = max(0, self._mt_quality_stopping - 1)
                        self._mt_quality_switching_in = False
                        final_np = self._current_mt_n_parallel_locked()
                        final_gen = self._mt_generation
                    if mt_switch_begun:
                        self.mt_scheduler.finish_mt_switch(final_np, final_gen)
                finally:
                    with self._mt_state_lock:
                        self._mt_switch_paused = False
                        self._mt_cond.notify_all()

    def _wait_mt_quality_exit_if_needed(self) -> None:
        need_wait = False
        need_fast = False
        with self._mt_state_lock:
            self._prune_live_mt_orphans_locked()
            if self.mt_profile == "quality":
                need_fast = True
            need_wait = self._mt_building_quality or self._mt_quality_draining or self._mt_quality_switching_in
        if need_fast:
            sw_res = self.set_mt_profile("fast")
            if not sw_res.get("ok"):
                raise RuntimeError(f"mt_switch_failed:{sw_res.get('reason', 'unknown')}")
        if need_wait:
            with self._mt_build_lock:
                rem = self._try_reap_mt_orphans_under_build_lock()
            if rem > 0:
                with self._mt_state_lock:
                    stop_err = self.last_mt_stop_error
                raise RuntimeError(f"mt_orphan_alive:{stop_err}")

    def _acquire_asr_selected_with_mt_guard(self, requested_lang: str, backend_pref: str = "", take_lease: bool = False) -> Any:
        """Shared CT2-vs-quality guard for both asr_lease() and get_asr_for_lang() ( / )."""
        for _ in range(2):
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            if self._will_select_ct2_locked(requested_lang, backend_pref):
                self._wait_mt_quality_exit_if_needed()
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            try:
                with self._lock:
                    if self._closed or self._asr_closed:
                        raise RuntimeError("hub_closed")
                    eng = self._select_asr_locked(requested_lang, backend_pref)
                    if self._closed or self._asr_closed:
                        raise RuntimeError("hub_closed")
                    if take_lease:
                        self._asr_active_leases[id(eng)] = self._asr_active_leases.get(id(eng), 0) + 1
                    return eng
            except SharedModelHub._NeedMtFastSwitch:
                if self._closed or self._asr_closed:
                    raise RuntimeError("hub_closed")
                sw_res = self.set_mt_profile("fast")
                if not sw_res.get("ok"):
                    raise RuntimeError(f"mt_switch_failed:{sw_res.get('reason', 'unknown')}")
                with self._mt_build_lock:
                    rem = self._try_reap_mt_orphans_under_build_lock()
                if rem > 0:
                    with self._mt_state_lock:
                        stop_err = self.last_mt_stop_error
                    raise RuntimeError(f"mt_orphan_alive:{stop_err}")
        raise RuntimeError("mt_switch_retry_exhausted")

    def _get_asr_with_mt_guard(self, kind: str, variant: str = "") -> Any:
        for _ in range(2):
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            if kind == "ct2":
                self._wait_mt_quality_exit_if_needed()
            if self._closed or self._asr_closed:
                raise RuntimeError("hub_closed")
            try:
                with self._lock:
                    if self._closed or self._asr_closed:
                        raise RuntimeError("hub_closed")
                    return self._get_asr_kind_locked(kind, variant=variant)
            except SharedModelHub._NeedMtFastSwitch:
                if self._closed or self._asr_closed:
                    raise RuntimeError("hub_closed")
                sw_res = self.set_mt_profile("fast")
                if not sw_res.get("ok"):
                    raise RuntimeError(f"mt_switch_failed:{sw_res.get('reason', 'unknown')}")
                with self._mt_build_lock:
                    rem = self._try_reap_mt_orphans_under_build_lock()
                if rem > 0:
                    with self._mt_state_lock:
                        stop_err = self.last_mt_stop_error
                    raise RuntimeError(f"mt_orphan_alive:{stop_err}")
        raise RuntimeError("mt_switch_retry_exhausted")

    def get_ct2(self) -> Any:
        return self._get_asr_with_mt_guard("ct2")

    def get_moonshine(self, variant: str = "tiny_streaming_en") -> Any:
        return self._get_asr_with_mt_guard("moonshine", variant=variant)

    def get_sherpa(self, variant: str = "en_2023_06_26") -> Any:
        return self._get_asr_with_mt_guard("sherpa", variant=variant)

    def get_sensevoice(self) -> Any:
        return self._get_asr_with_mt_guard("sensevoice")

    def reset_dead_asr(self, eng: Any) -> None:
        with self._lock:
            if self._asr_active_leases.get(id(eng), 0) > 0:
                return
            if eng is self._ct2 and self._ct2 is not None:
                self._stop_single_asr_locked(self._ct2, "ct2")
                self._ct2 = None
            elif eng is self._sensevoice and self._sensevoice is not None:
                self._stop_single_asr_locked(self._sensevoice, "sensevoice")
                self._sensevoice = None

    def _sensevoice_available(self) -> bool:
        if self.mock_models:
            return True
        sw = load_config().get("switches", {})
        mdir = resolve_app_path(str(sw.get("senseVoiceModelDir", "models/sensevoice-int8")))
        return (mdir / "model.int8.onnx").exists() and (mdir / "tokens.txt").exists()

    def _ct2_available(self) -> bool:
        if self.mock_models:
            return True
        cfg = load_config()
        raw_model = str(cfg.get("paths", {}).get("turboCt2Model", "models/whisper-turbo-ct2")).strip()
        mdir = resolve_app_path(raw_model)
        return (mdir / "model.bin").exists()

    def _has_cuda_for_ct2(self) -> bool:
        if self.mock_models:
            return True
        cached = getattr(self, "_cuda_for_ct2_cache", None)
        if cached is not None:
            return bool(cached)
        ok = False
        try:
            r = subprocess.run(
                ["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                capture_output=True, text=True, timeout=3.0,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            ok = (r.returncode == 0 and bool(r.stdout.strip()))
        except Exception:
            ok = False
        self._cuda_for_ct2_cache = ok
        return ok

    def get_asr_for_lang(self, requested_lang: str, backend_pref: str = "") -> Any:
        return self._acquire_asr_selected_with_mt_guard(requested_lang, backend_pref, take_lease=False)

    def _build_mt_instance(self, target_profile: str) -> tuple[Any, str]:
        """Construct MT server instance OUTSIDE self._lock so cold loading never blocks health or slot deadlines."""
        if self.mock_models:
            return MockLlamaServer(), target_profile
        sw = load_config().get("switches", {})
        raw_exe = str(sw.get("fastLlamaExe", "bin/llama/llama-server.exe")).strip()
        fast_exe = resolve_app_path(raw_exe) if raw_exe else (APP_ROOT / "bin" / "llama" / "llama-server.exe")
        if target_profile == "quality":
            raw_q = str(sw.get("qualityModelPath", "")).strip()
            q_mod = resolve_app_path(raw_q) if raw_q else Path()
            if raw_q and q_mod.exists() and fast_exe.exists():
                exe = fast_exe
                dev = str(sw.get("qualityDevice", "CUDA0"))
                ctx_sz = int(sw.get("qualityCtxSize", 768))
                ngl = int(sw.get("qualityGpuLayers", 25))
                fa_on = bool(sw.get("qualityFlashAttn", True))
                inst = IsolatedLlamaServer(
                    ctx_size=ctx_sz, n_parallel=1, flash_attn=fa_on,
                    model_path=q_mod, server_exe=exe, device=dev, n_gpu_layers=ngl,
                    prompt_style="hy7b",
                    load_mode=str(sw.get("mtLoadMode", "mmap")),
                    cache_ram=int(sw.get("mtCacheRam", 16)),
                    kv_cache_type=str(sw.get("mtKvCacheType", "f16")),
                    slot_prompt_similarity=float(sw.get("mtSlotPromptSimilarity", 0.5)),
                    slot_affinity=bool(sw.get("mtSlotAffinity", True)),
                )
                return inst, "quality"
        raw_fast_mod = str(sw.get("fastModelPath", "models/translation-q4_k_m.gguf")).strip()
        fast_mod = resolve_app_path(raw_fast_mod) if raw_fast_mod else (APP_ROOT / "models" / "translation-q4_k_m.gguf")
        if not fast_exe.exists() or not fast_mod.exists():
            raise FileNotFoundError(f"MT runtime missing: exe={fast_exe} model={fast_mod}")
        np_slots = max(1, min(8, int(sw.get("mtParallel", 4))))
        ctx_sz = int(sw.get("mtCtxSize", 1024))
        fa_on = bool(sw.get("mtFlashAttn", True))
        inst = IsolatedLlamaServer(
            ctx_size=ctx_sz,
            n_parallel=np_slots,
            flash_attn=fa_on,
            model_path=fast_mod,
            server_exe=fast_exe,
            device=str(sw.get("fastDevice", "CUDA0")),
            n_gpu_layers=99,
            prompt_style="hy18b",
            load_mode=str(sw.get("mtLoadMode", "mmap")),
            cache_ram=int(sw.get("mtCacheRam", 16)),
            kv_cache_type=str(sw.get("mtKvCacheType", "f16")),
            slot_prompt_similarity=float(sw.get("mtSlotPromptSimilarity", 0.5)),
            slot_affinity=bool(sw.get("mtSlotAffinity", True)),
        )
        return inst, "fast"

    def _start_mt_loader_locked(self) -> None:
        if (
            self._mt is not None
            or self._mt_loading
            or self._closed
            or self._mt_switch_paused
            or getattr(self.mt_scheduler, "_closed", False)
        ):
            return
        load_gen = self._mt_generation
        target_profile = self.mt_profile
        self._mt_loading = True
        self._mt_load_gen = load_gen
        self._mt_load_error = None

        def _loader() -> None:
            inst = None
            actual_prof = target_profile
            err: Exception | None = None
            with self._mt_build_lock:
 # Re-check generation, switch pause, and shutdown before spawning llama-server
                with self._mt_state_lock:
                    aborted_early = (
                        self._mt is not None
                        or self._mt_generation != load_gen
                        or self.mt_profile != target_profile
                        or self._closed
                        or self._mt_switch_paused
                        or getattr(self.mt_scheduler, "_closed", False)
                    )
                    if not aborted_early and target_profile == "quality":
                        self._mt_building_quality = True
                try:
                    if not aborted_early:
                        rem_orphans = self._try_reap_mt_orphans_under_build_lock()
                        if rem_orphans > 0:
                            with self._mt_state_lock:
                                err = RuntimeError(f"mt_orphan_alive:{self.last_mt_stop_error}")
                        else:
                            try:
                                inst, actual_prof = self._build_mt_instance(target_profile)
                            except Exception as exc:
 # if construction failed with a live child process, register/stop it under build lock
 # BEFORE releasing _mt_building_quality so CT2 and new MT cannot co-reside with the orphan.
                                orphan_inst = getattr(exc, "instance", None)
                                if orphan_inst is not None:
                                    self._stop_mt_instance_checked(
                                        orphan_inst,
                                        is_quality=(target_profile == "quality"),
                                    )
                                err = exc
                    stale_inst = None
                    sync_np: int | None = None
                    sync_gen: int | None = None
                    inst_fp = self._compute_mt_fingerprint(actual_prof, inst) if inst is not None else ""
                    with self._mt_state_lock:
                        try:
                            if err is not None:
                                if self._mt_load_gen == load_gen and self._mt_generation == load_gen:
                                    self._mt_load_error = (load_gen, err)
                            elif inst is not None:
                                if (
                                    self._mt is None
                                    and self._mt_generation == load_gen
                                    and self.mt_profile == target_profile
                                    and not self._closed
                                    and not self._mt_switch_paused
                                    and not getattr(self.mt_scheduler, "_closed", False)
                                ):
                                    self._mt = inst
                                    if actual_prof != self.mt_profile:
                                        self.mt_profile = actual_prof
                                    self._mt_model_fingerprint_12 = inst_fp
                                    self.mt_load_count += 1
                                    sync_np = int(getattr(self._mt, "n_parallel", 1) or 1)
                                    sync_gen = self._mt_generation
                                else:
                                    stale_inst = inst
                        finally:
                            if self._mt_load_gen == load_gen:
                                self._mt_loading = False
                            self._mt_cond.notify_all()
                    if sync_np is not None and sync_gen is not None:
                        self.mt_scheduler.sync_slots(sync_np, mt_gen=sync_gen)
                    if stale_inst is not None:
                        self._stop_mt_instance_checked(stale_inst, is_quality=(actual_prof == "quality" or target_profile == "quality"))
                finally:
                    if target_profile == "quality":
                        with self._mt_state_lock:
                            self._mt_building_quality = False
                            self._prune_live_mt_orphans_locked()
                            self._mt_cond.notify_all()

        t = threading.Thread(target=_loader, daemon=True, name=f"mt-loader-g{load_gen}")
        try:
            self._mt_loader_thread = t
            t.start()
        except Exception as exc:
 # roll back _mt_loading on Thread.start() failure so waiters never wedge forever.
            self._mt_loader_thread = None
            self._mt_loading = False
            self._mt_load_error = (load_gen, exc)
            self._mt_cond.notify_all()
            raise

    def get_mt_with_generation(self, timeout: float = 95.0) -> tuple[Any, int]:
        """: acquire active MT instance alongside its exact generation while strictly respecting
        switch pause (_mt_switch_paused) and hub shutdown (_closed)."""
        self.last_mt_activity = time.monotonic()
        dl = time.monotonic() + max(0.1, float(timeout))
        with self._mt_state_lock:
            while True:
                if self._closed or getattr(self.mt_scheduler, "_closed", False):
                    raise RuntimeError("hub_closed")
                if self._mt_switch_paused:
                    rem = dl - time.monotonic()
                    if rem <= 0.0:
                        raise RuntimeError("mt_switch_timeout")
                    self._mt_cond.wait(timeout=min(0.05, rem))
                    continue
                if self._mt is not None:
                    return self._mt, self._mt_generation
                if not self._mt_loading:
                    self._start_mt_loader_locked()
                rem = dl - time.monotonic()
                if rem <= 0.0:
                    raise RuntimeError("mt_load_timeout")
                self._mt_cond.wait(timeout=min(0.05, rem))
                if self._closed or getattr(self.mt_scheduler, "_closed", False):
                    raise RuntimeError("hub_closed")
                err_pair = self._mt_load_error
                if self._mt is None and not self._mt_loading and err_pair is not None and err_pair[0] == self._mt_generation:
                    self._mt_load_error = None
                    raise err_pair[1]

    def get_mt(self, timeout: float = 95.0) -> Any:
        inst, _ = self.get_mt_with_generation(timeout=timeout)
        return inst

    def _prune_ocr_orphans_state_locked(self) -> int:
        alive: list[subprocess.Popen] = []
        for p in self._ocr_orphans:
            try:
                if p.poll() is None:
                    alive.append(p)
            except Exception:
                alive.append(p)
        self._ocr_orphans = alive
        if not alive:
            self.last_ocr_stop_error = ""
        return len(alive)

    def _stop_ocr_proc_confirmed(self, proc: subprocess.Popen, job: int, timeout_s: float = 3.0, active_io: bool = False) -> tuple[bool, str]:
 # NEVER call blocking proc.stdin.close() before terminating the child process,
 # because a worker blocked in stdin.write()/flush() holds the BufferedWriter lock and would deadlock shutdown.
        stop_err = ""
        try:
            if proc.poll() is None:
                try:
                    proc.terminate()
                except Exception as exc:
                    stop_err = f"ocr_terminate_failed:{type(exc).__name__}"
                try:
                    proc.wait(timeout=min(1.5, max(0.1, float(timeout_s))))
                except subprocess.TimeoutExpired:
                    try:
                        proc.kill()
                        proc.wait(timeout=2.0)
                    except Exception as exc:
                        stop_err = f"ocr_kill_failed:{type(exc).__name__}"
                except Exception as exc:
                    stop_err = stop_err or f"ocr_wait_failed:{type(exc).__name__}"
        except Exception as exc:
            stop_err = f"ocr_stop_failed:{type(exc).__name__}"
        finally:
            if job:
                close_job(job)
        try:
            still_alive = proc.poll() is None
            if still_alive:
 # Give KILL_ON_JOB_CLOSE a short window to finish tearing down the child.
                end_dl = time.monotonic() + 0.5
                while proc.poll() is None and time.monotonic() < end_dl:
                    time.sleep(0.05)
                still_alive = proc.poll() is None
        except Exception as exc:
            still_alive = True
            stop_err = stop_err or f"ocr_poll_failed:{type(exc).__name__}"
        if not still_alive and not active_io:
 # Best-effort pipe cleanup ONLY after child is confirmed dead and no active I/O thread holds the pipe lock.
            for pipe_attr in ("stdin", "stdout"):
                pipe = getattr(proc, pipe_attr, None)
                if pipe is not None:
                    try:
                        pipe.close()
                    except Exception:
                        pass
        if still_alive:
            pid = getattr(proc, "pid", "unknown")
            return False, stop_err or f"ocr_still_alive:pid={pid}"
        return True, ""

    def _stop_ocr_lifecycle(self, is_shutdown: bool = False, wait_timeout_s: float = 5.0) -> dict[str, Any]:
 # unified OCR lifecycle guard preventing post-close publish, null-pipe crashes, and unconfirmed exits.
        warm_t: threading.Thread | None = None
        workers_alive = False
        had_proc = False
        proc_to_stop: subprocess.Popen | None = None
        job_to_close = 0
        busy = False
        with self._ocr_state_lock:
            if is_shutdown:
                self._ocr_closed = True
            self._ocr_stopping = True
            warm_t = self._ocr_warm_thread
            self._ocr_cond.notify_all()
        try:
            if warm_t is not None and warm_t.is_alive() and warm_t is not threading.current_thread():
                warm_t.join(timeout=max(0.2, float(wait_timeout_s)))
            warm_alive = bool(warm_t is not None and warm_t.is_alive())
            if not is_shutdown:
                dl = time.monotonic() + max(0.1, float(wait_timeout_s))
                with self._ocr_state_lock:
                    while self._ocr_active_exec > 0 and time.monotonic() < dl:
                        rem = max(0.01, dl - time.monotonic())
                        self._ocr_cond.wait(timeout=min(0.05, rem))
                    if self._ocr_active_exec > 0:
                        busy = True
            had_active_io = False
            with self._ocr_state_lock:
                had_active_io = self._ocr_active_exec > 0
                if not busy:
                    if self._ocr_proc is not None:
                        had_proc = True
                        proc_to_stop = self._ocr_proc
                        job_to_close = self._ocr_job
                        self._ocr_proc = None
                        self._ocr_job = 0
                        self._ocr_ready = False
                    elif self._ocr_job:
                        job_to_close = self._ocr_job
                        self._ocr_job = 0
                        self._ocr_ready = False
            ok_stop = True
            stop_err = ""
 # Stop the OCR child FIRST on shutdown so any worker blocked in stdin.write() or stdout.read() unblocks immediately.
            if proc_to_stop is not None:
                ok_stop, stop_err = self._stop_ocr_proc_confirmed(proc_to_stop, job_to_close, active_io=had_active_io)
                if not ok_stop:
                    with self._ocr_state_lock:
                        if proc_to_stop not in self._ocr_orphans:
                            self._ocr_orphans.append(proc_to_stop)
                        self.last_ocr_stop_error = stop_err
            elif job_to_close:
                close_job(job_to_close)
            if is_shutdown:
                try:
                    workers_ok = self._ocr_queue.shutdown(timeout_s=min(5.0, max(0.5, wait_timeout_s)))
                    workers_alive = not bool(workers_ok)
                except Exception:
                    workers_alive = True
 # Retry stopping any previously tracked OCR orphans.
            with self._ocr_state_lock:
                pending_orphans = list(self._ocr_orphans)
            for op in pending_orphans:
                if op is proc_to_stop:
                    continue
                ok_o, err_o = self._stop_ocr_proc_confirmed(op, 0, timeout_s=1.0)
                if not ok_o:
                    ok_stop = False
                    stop_err = stop_err or err_o
            with self._ocr_state_lock:
                orphan_cnt = self._prune_ocr_orphans_state_locked()
                orphan_pids = [int(p.pid) for p in self._ocr_orphans if isinstance(getattr(p, "pid", None), int)]
                if orphan_cnt > 0:
                    ok_stop = False
                    stop_err = stop_err or self.last_ocr_stop_error or "ocr_orphan_alive"
                elif ok_stop and not busy and not warm_alive and not workers_alive:
                    self.last_ocr_stop_error = ""
            return {
                "ok": bool(ok_stop and orphan_cnt == 0 and not warm_alive and not workers_alive and not busy),
                "busy": busy,
                "had_proc": had_proc,
                "orphan_count": orphan_cnt,
                "orphan_pids": orphan_pids,
                "warm_alive": warm_alive,
                "workers_alive": workers_alive,
                "error": stop_err or ("ocr_warm_alive" if warm_alive else ("ocr_workers_alive" if workers_alive else "")),
            }
        finally:
            if not is_shutdown:
                with self._ocr_state_lock:
                    self._ocr_stopping = False
                    self._ocr_cond.notify_all()

    def _ensure_ocr_proc_locked(self) -> None:
        stale_proc: subprocess.Popen[bytes] | None = None
        stale_job = 0
        with self._ocr_state_lock:
            if self._ocr_closed:
                raise RuntimeError("ocr_closed")
            if self._ocr_stopping:
                raise RuntimeError("ocr_stopping")
            existing = self._ocr_proc
            if existing is not None and existing.poll() is None:
                return
 # atomically claim exited OCR proc and its Win32 Job handle before respawning so the old Job is never overwritten/leaked.
            if existing is not None or self._ocr_job:
                stale_proc = existing
                stale_job = self._ocr_job
                self._ocr_proc = None
                self._ocr_job = 0
                self._ocr_ready = False
        if stale_proc is not None:
            self._stop_ocr_proc_confirmed(stale_proc, stale_job, timeout_s=1.0)
        elif stale_job:
            close_job(stale_job)
        with self._ocr_state_lock:
            if self._ocr_closed:
                raise RuntimeError("ocr_closed")
            if self._ocr_stopping:
                raise RuntimeError("ocr_stopping")
        cfg = load_config()
        sw = cfg.get("switches", {})
        ocr_engine = str(sw.get("ocrEngine", "ppocrv6_hybrid"))
        rapid_ocr = APP_ROOT / "host" / "lab_read_image_rapid.py"
        lab_ocr = APP_ROOT / "host" / "lab_read_image.py"
        raw_py = str(cfg.get("paths", {}).get("venvPython", ".venv/Scripts/python.exe")).strip()
        venv_py = resolve_app_path(raw_py) if raw_py and raw_py != "python" else Path(sys.executable)
        ocr_env = os.environ.copy()
        ocr_env["LINGOPULSE_HOME"] = str(APP_ROOT)
        raw_ocr_dir = str(sw.get("rapidOcrModelDir") or cfg.get("paths", {}).get("rapidOcrModelDir") or "").strip()
        if raw_ocr_dir:
            ocr_env["LINGOPULSE_OCR_MODELS_DIR"] = str(resolve_app_path(raw_ocr_dir))
        if ocr_engine == "ppocrv6_hybrid" and rapid_ocr.exists() and venv_py.exists():
            ocr_cmd = [str(venv_py), "-B", str(rapid_ocr)]
            ocr_cwd = str(APP_ROOT)
        elif ocr_engine == "legacy_tesseract" and lab_ocr.exists() and venv_py.exists():
            ocr_cmd = [str(venv_py), "-B", "-I", str(lab_ocr)]
            ocr_cwd = str(APP_ROOT)
        else:
            raise RuntimeError(f"ocr_runtime_missing: engine={ocr_engine} rapid_exists={rapid_ocr.exists()} py_exists={venv_py.exists()}")
        proc = subprocess.Popen(
            ocr_cmd,
            cwd=ocr_cwd,
            env=ocr_env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        job = 0
        try:
            job = own_child(proc)
        except BaseException:
            ok_c, err_c = self._stop_ocr_proc_confirmed(proc, 0, timeout_s=1.0)
            if not ok_c:
                with self._ocr_state_lock:
                    self._ocr_orphans.append(proc)
                    self.last_ocr_stop_error = err_c
            raise
        reject_reason = ""
        with self._ocr_state_lock:
            if self._ocr_closed:
                reject_reason = "ocr_closed"
            elif self._ocr_stopping:
                reject_reason = "ocr_stopping"
            else:
                self._ocr_proc = proc
                self._ocr_job = job
                self.ocr_load_count += 1
                self._ocr_ready = True
                return
        ok_c, err_c = self._stop_ocr_proc_confirmed(proc, job, timeout_s=1.5)
        if not ok_c:
            with self._ocr_state_lock:
                self._ocr_orphans.append(proc)
                self.last_ocr_stop_error = err_c
        raise RuntimeError(reject_reason)

    def warm_ocr_async(self) -> None:
        if self.mock_models:
            return
        with self._ocr_state_lock:
            if self._ocr_closed or self._ocr_stopping or self._ocr_ready or self._ocr_warming:
                return
            self._ocr_warming = True
            def _bg() -> None:
                try:
                    with self._ocr_lock:
                        self._ensure_ocr_proc_locked()
                except Exception:
                    pass
                finally:
                    with self._ocr_state_lock:
                        self._ocr_warming = False
                        self._ocr_cond.notify_all()
            t = threading.Thread(target=_bg, name="ocr-warm", daemon=True)
            self._ocr_warm_thread = t
        t.start()

    def _exec_ocr_sync(self, tiles: list[dict[str, Any]], req_id: Any = None) -> dict[str, Any]:
        if self.mock_models:
            if self.ocr_load_count == 0:
                self.ocr_load_count = 1
            return {"reqId": req_id, "results": [{"blocks": [], "mock": True} for _ in tiles], "mock": True}
        with self._ocr_lock:
            with self._ocr_state_lock:
                if self._ocr_closed:
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_closed"}
                if self._ocr_stopping:
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_stopping"}
                self._ocr_active_exec += 1
            try:
                self._ensure_ocr_proc_locked()
                with self._ocr_state_lock:
                    proc = self._ocr_proc
                    if proc is None or self._ocr_closed or self._ocr_stopping:
                        return {"reqId": req_id, "fallback": True, "reason": "ocr_closed" if self._ocr_closed else "ocr_stopping"}
                    stdin = proc.stdin
                    stdout = proc.stdout
                if stdin is None or stdout is None:
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_pipe_closed"}
                def _claim_and_stop_broken_ocr() -> None:
 # single-owner reclamation — ONLY the thread that atomically detaches _ocr_proc/_ocr_job may close_job().
                    claimed_job = 0
                    claimed = False
                    with self._ocr_state_lock:
                        if self._ocr_proc is proc:
                            self._ocr_proc = None
                            claimed_job = self._ocr_job
                            self._ocr_job = 0
                            self._ocr_ready = False
                            claimed = True
                    if claimed:
                        ok_c, err_c = self._stop_ocr_proc_confirmed(proc, claimed_job, timeout_s=1.0, active_io=True)
                        if not ok_c:
                            with self._ocr_state_lock:
                                if proc not in self._ocr_orphans:
                                    self._ocr_orphans.append(proc)
                                self.last_ocr_stop_error = err_c
                payload: dict[str, Any] = {"tiles": tiles}
                if req_id is not None:
                    payload["reqId"] = req_id
                raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                try:
                    stdin.write(struct.pack("<I", len(raw)) + raw)
                    stdin.flush()
                    head = stdout.read(4)
                except (BrokenPipeError, OSError, ValueError):
                    _claim_and_stop_broken_ocr()
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_pipe_closed"}
                if len(head) != 4:
                    _claim_and_stop_broken_ocr()
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_pipe_closed"}
                n = struct.unpack("<I", head)[0]
                body = stdout.read(n)
                if len(body) != n:
                    _claim_and_stop_broken_ocr()
                    return {"reqId": req_id, "fallback": True, "reason": "ocr_pipe_closed"}
                resp = json.loads(body.decode("utf-8"))
                if req_id is not None and "reqId" not in resp:
                    resp["reqId"] = req_id
                return resp
            except (BrokenPipeError, OSError, ValueError, RuntimeError) as exc:
                return {"reqId": req_id, "fallback": True, "reason": str(exc) or type(exc).__name__}
            finally:
                with self._ocr_state_lock:
                    self._ocr_active_exec = max(0, self._ocr_active_exec - 1)
                    self._ocr_cond.notify_all()

    def call_ocr(
        self,
        tiles: list[dict[str, Any]],
        req_id: Any = None,
        budget_ms: float = 10000.0,
        region_key: str = "",
    ) -> dict[str, Any]:
        self.last_ocr_activity = time.monotonic()
        return self._ocr_queue.submit_and_wait(
            tiles,
            req_id=req_id,
            budget_ms=budget_ms,
            region_key=region_key,
        )

    def cancel_ocr_region(self, region_key: str) -> int:
        return self._ocr_queue.cancel_region(region_key)

    def health_snapshot(self) -> dict[str, Any]:
        with self._lock:
            orphan_cnt = self._prune_live_asr_orphans_locked()
            loaded_cnt = self._asr_loaded_count()
            active_leases = sum(self._asr_active_leases.values())
            stop_err = self.last_asr_stop_error
        with self._mt_state_lock:
            mt_gen = self._mt_generation
            mt_obj = self._mt
            mt_prof = self.mt_profile
            mt_orphans = self._prune_live_mt_orphans_locked()
            mt_stop_err = self.last_mt_stop_error
            mt_probe_status = getattr(mt_obj, "slots_probe_status", "unknown") if mt_obj else "unloaded"
            mt_probe_error = getattr(mt_obj, "slots_probe_error", "") if mt_obj else ""
        with self._ocr_state_lock:
            ocr_orphans = self._prune_ocr_orphans_state_locked()
            ocr_stop_err = self.last_ocr_stop_error
            ocr_proc_cur = self._ocr_proc
            ocr_ready_cur = self._ocr_ready
        snap: dict[str, Any] = {
            "daemon_pid": os.getpid(),
            "mock_models": self.mock_models,
            "ct2_loaded": self._ct2 is not None,
            "ct2_load_count": self.ct2_load_count,
            "ct2_pid": getattr(self._ct2, "pid", None) if self._ct2 else None,
            "sensevoice_loaded": self._sensevoice is not None,
            "sensevoice_load_count": self.sensevoice_load_count,
            "sensevoice_pid": getattr(self._sensevoice, "pid", None) if self._sensevoice else None,
            "moonshine_loaded": self._moonshine is not None,
            "moonshine_load_count": self.moonshine_load_count,
            "sherpa_loaded": self._sherpa is not None,
            "asr_active_leases": active_leases,
            "asr_orphan_count": orphan_cnt,
            "asr_stop_error": stop_err,
            "asr_co_resident_violation": (loaded_cnt + orphan_cnt) > 1,
            "mt_loaded": mt_obj is not None,
            "mt_load_count": self.mt_load_count,
            "mt_profile": mt_prof,
            "mt_generation": mt_gen,
            "mt_orphan_count": mt_orphans,
            "mt_stop_error": mt_stop_err,
            "mt_slots_probe_status": mt_probe_status,
            "mt_slots_probe_error": mt_probe_error,
            "mt_model": Path(getattr(mt_obj, "model_path", "")).name if (mt_obj and getattr(mt_obj, "model_path", None)) else None,
            "mt_device": getattr(mt_obj, "device", None) if mt_obj else None,
            "mt_pid": mt_obj.child.pid if (mt_obj and getattr(mt_obj, "child", None)) else None,
            "mt_port": getattr(mt_obj, "port", None) if mt_obj else None,
            "mt_n_parallel": int(getattr(mt_obj, "n_parallel", 0) or 0) if mt_obj else 0,
            "mt_slot_n_ctx": int(getattr(mt_obj, "slot_n_ctx", 0) or 0) if mt_obj else 0,
            "mt_scheduler_stats": self.mt_scheduler.snapshot(),
            "ocr_loaded": ocr_proc_cur is not None and ocr_proc_cur.poll() is None,
            "ocr_ready": ocr_ready_cur,
            "ocr_load_count": self.ocr_load_count,
            "ocr_pid": ocr_proc_cur.pid if (ocr_proc_cur is not None and ocr_proc_cur.poll() is None) else None,
            "ocr_orphan_count": ocr_orphans,
            "ocr_stop_error": ocr_stop_err,
            "ocr_queue_stats": self._ocr_queue.snapshot(),
            "protocol_version": PROTOCOL_VERSION,
            "tier_router": self.tier_router.status() if self.tier_router else {"l0_available": False, "l1_weights_present": False},
            "pro_pack": self._pro_pack_health_snapshot(),
            "active_connections": self.get_active_conns(),
            "browser_refs": self._browser_refs,
            "lyrics_mode": "browser_in_page_only",
            "voice_pcm_frames": self.voice_pcm_frames,
            "voice_vad_events": self.voice_vad_events,
            "dropped_stale_session": self.dropped_stale_session,
            "idle_policy": "空闲释放内存和显存",
            "idle_unload_events": self.idle_unload_events,
            "last_idle_unloaded": list(self.last_idle_unloaded),
            "uptime_s": round(time.time() - self.started_at, 2),
        }
        try:
            import win32_metrics as wm
            sampler = wm.Win32ProcessTreeSampler(os.getpid())
            time.sleep(0.08)
            snap["resources"] = sampler.sample(include_gpu=True)
        except Exception as exc:
            snap["resources"] = {"error": type(exc).__name__}
        return snap

    def close_asr_gate(self) -> None:
        """: seal ASR acquisition immediately when daemon shutdown begins (before sending shuttingDown ack)."""
        with self._lock:
            self._asr_closed = True
            self._asr_cond.notify_all()

    def shutdown(self) -> dict[str, Any]:
        """: synchronously stop active MT, reap existing MT orphans (even when _mt is None),
        verify loader exit, stop OCR/ASR, and record/return a structured auditable shutdown result."""
        pending_loader: threading.Thread | None = None
        mt_to_stop: Any = None
        was_quality = False
        with self._mt_state_lock:
            self._closed = True
            self._mt_switch_paused = True
            self._mt_generation += 1
            if self._mt_loading:
                pending_loader = self._mt_loader_thread
            mt_to_stop = self._mt
            was_quality = (self.mt_profile == "quality")
            self._mt = None
            self._mt_cond.notify_all()
 # seal ASR acquisition gate immediately under self._lock so no late voice task can create ASR post-shutdown.
        with self._lock:
            self._asr_closed = True
            self._asr_cond.notify_all()
        try:
            self.mt_scheduler.shutdown()
        except Exception:
            pass
 # unified OCR shutdown (closes publish gate, shuts down queue workers, joins warm thread, confirms proc exit).
        ocr_status = self._stop_ocr_lifecycle(is_shutdown=True, wait_timeout_s=5.0)
 # bounded Pro Pack CPU shadow worker shutdown (outside _lock and _mt_state_lock).
        pro_pack_status = self._stop_pro_pack_shadow(timeout_s=2.0)

        mt_stop_ok = True
        mt_stop_err = ""
 # join pending loader FIRST (bounded 10s) so a hung _build_mt_instance cannot deadlock shutdown on _mt_build_lock.
        if pending_loader is not None and pending_loader.is_alive():
            pending_loader.join(timeout=10.0)
        loader_still_alive = bool(pending_loader is not None and pending_loader.is_alive())

        got_build = self._mt_build_lock.acquire(timeout=(10.0 if not loader_still_alive else 0.2))
        if got_build:
            try:
                if mt_to_stop is not None:
                    ok_one, err_one = self._stop_mt_instance_checked(mt_to_stop, is_quality=was_quality)
                    if not ok_one:
                        mt_stop_ok = False
                        mt_stop_err = err_one
                with self._mt_state_lock:
                    late_mt = self._mt
                    self._mt = None
                if late_mt is not None:
                    ok_late, err_late = self._stop_mt_instance_checked(late_mt, is_quality=was_quality)
                    if not ok_late:
                        mt_stop_ok = False
                        mt_stop_err = mt_stop_err or err_late
                rem_orphans = self._try_reap_mt_orphans_under_build_lock()
                if rem_orphans > 0:
                    mt_stop_ok = False
                    if not mt_stop_err:
                        with self._mt_state_lock:
                            mt_stop_err = self.last_mt_stop_error or "mt_orphan_alive"
            finally:
                self._mt_build_lock.release()
        else:
            mt_stop_ok = False
            mt_stop_err = "mt_build_lock_timeout"
            if mt_to_stop is not None:
                ok_one, err_one = self._stop_mt_instance_checked(mt_to_stop, is_quality=was_quality)
                if not ok_one and err_one:
                    mt_stop_err = f"{mt_stop_err};{err_one}"

        with self._mt_state_lock:
            final_mt_orphans = self._prune_live_mt_orphans_locked()
            mt_orphan_pids: list[int] = []
            for inst in self._live_mt_orphans:
                pid = getattr(getattr(inst, "child", None), "pid", None)
                if isinstance(pid, int):
                    mt_orphan_pids.append(pid)
            if final_mt_orphans > 0:
                mt_stop_ok = False
                mt_stop_err = mt_stop_err or self.last_mt_stop_error or "mt_orphan_alive"

        asr_stop_ok = True
        asr_orphans = 0
        asr_stop_err = ""
        with self._lock:
            self._asr_closed = True
            self._asr_cond.notify_all()
            sw_dl = time.monotonic() + 5.0
            while self._asr_switching and time.monotonic() < sw_dl:
                rem = max(0.01, sw_dl - time.monotonic())
                self._asr_cond.wait(timeout=min(0.05, rem))
            asr_stop_ok = bool(self._stop_other_asr_locked(keep=""))
            asr_orphans = self._prune_live_asr_orphans_locked()
            asr_stop_err = self.last_asr_stop_error
            if self._asr_switching:
                asr_stop_ok = False
                asr_stop_err = asr_stop_err or "asr_switching_timeout"

        ocr_stop_ok = bool(ocr_status.get("ok"))
        ocr_orphans = int(ocr_status.get("orphan_count") or 0)
        ocr_orphan_pids = list(ocr_status.get("orphan_pids") or [])
        ocr_stop_err = str(ocr_status.get("error") or "")
        ocr_warm_alive = bool(ocr_status.get("warm_alive"))
        ocr_workers_alive = bool(ocr_status.get("workers_alive"))
        pro_pack_stop_ok = bool(pro_pack_status.get("pro_pack_stop_ok"))
        pro_pack_worker_alive = bool(pro_pack_status.get("pro_pack_worker_alive"))
        pro_pack_stop_error = str(pro_pack_status.get("pro_pack_stop_error") or "")

        status = {
            "ok": bool(
                mt_stop_ok
                and final_mt_orphans == 0
                and not loader_still_alive
                and asr_stop_ok
                and asr_orphans == 0
                and ocr_stop_ok
                and ocr_orphans == 0
                and not ocr_warm_alive
                and not ocr_workers_alive
                and pro_pack_stop_ok
                and not pro_pack_worker_alive
            ),
            "mt_stop_ok": mt_stop_ok,
            "mt_orphan_count": final_mt_orphans,
            "mt_orphan_pids": mt_orphan_pids,
            "mt_stop_error": mt_stop_err,
            "mt_loader_alive": loader_still_alive,
            "asr_stop_ok": asr_stop_ok,
            "asr_orphan_count": asr_orphans,
            "asr_stop_error": asr_stop_err,
            "ocr_stop_ok": ocr_stop_ok,
            "ocr_orphan_count": ocr_orphans,
            "ocr_orphan_pids": ocr_orphan_pids,
            "ocr_stop_error": ocr_stop_err,
            "ocr_warm_alive": ocr_warm_alive,
            "ocr_workers_alive": ocr_workers_alive,
            "pro_pack_stop_ok": pro_pack_stop_ok,
            "pro_pack_worker_alive": pro_pack_worker_alive,
            "pro_pack_stop_error": pro_pack_stop_error,
        }
        self.last_shutdown_status = status
        return status


def serve_daemon(mock_models: bool = False, idle_timeout_s: float = 120.0) -> None:
    global LAB_ORIGIN_ALLOWLIST
    LAB_ORIGIN_ALLOWLIST = load_origin_allowlist()
    cfg = load_config()
 # Always anchor daemon lock & endpoint under THIS install's own LAB_ROOT/tmp so
 # DragonLabHost.exe (which reads ..\tmp\lab-daemon-endpoint.json relative to itself)
 # never misses the endpoint in trial-package or release copies.
    lock_path = LAB_ROOT / "tmp" / "lab-daemon.lock"
    ep_path = LAB_ROOT / "tmp" / "lab-daemon-endpoint.json"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    lease = open(lock_path, "a+b")
    lease.seek(0)
    try:
        msvcrt.locking(lease.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        lease.close()
        return

    token = secrets.token_hex(32)
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    port = srv.getsockname()[1]
    srv.listen(32)
    srv.settimeout(0.5)

    ep_data = {
        "host": "127.0.0.1",
        "port": port,
        "token": token,
        "pid": os.getpid(),
        "mock_models": mock_models,
        "allowed_origins": sorted(LAB_ORIGIN_ALLOWLIST),
        "started_at": time.time(),
    }
    ep_tmp = ep_path.with_suffix(".tmp")
    ep_tmp.write_text(json.dumps(ep_data, indent=2), encoding="utf-8")
    os.replace(ep_tmp, ep_path)

    hub = SharedModelHub(mock_models=mock_models)
    stop_event = threading.Event()
 # / : unified shutdown admission boundary shared across all client threads.
 # Lock order (never nested with long work): asr_admit_lock (short state flip) -> shutdown_ack_lock (ready vs shuttingDown linearizability) -> send_lock.
    asr_admit_lock = threading.Lock()
    shutdown_ack_lock = threading.Lock()
    shutdown_initiated = False

    def handle_client(conn: socket.socket) -> None:
        nonlocal shutdown_initiated
        conn.settimeout(2.0)
        conn_id = hub.next_conn_id()
        send_lock = threading.Lock()
        role: str | None = None
        cancelled_ids: set[Any] = set()
        cancel_lock = threading.Lock()
        live_pool: concurrent.futures.ThreadPoolExecutor | None = None
        live_sem: threading.Semaphore | None = None

 # Per-connection Voice session state (continuous PCM cut ONCE by Silero VAD v6!)
 # ONLY model weights are shared across connections; prompt/langLock/VAD/epoch live here.
 # Decoupled ordered ASR executor so VAD PCM intake NEVER stalls during CT2 GPU inference!
        vad: StreamingSileroVAD | None = None
        voice_session = VoiceSessionState("", rolling_prompt=True, lang_lock=True)
        voice_lock = threading.Lock()
        asr_pool: concurrent.futures.ThreadPoolExecutor | None = None
        asr_pending_count = 0
        asr_pending_lock = threading.Lock()
        asr_max_backlog = 0
        asr_dropped_overflow = 0
        _sw_def = load_config().get("switches", {})
        asr_opts: dict[str, Any] = {
            "rollingPrompt": bool(_sw_def.get("rollingPrompt", True)),
            "langLock": bool(_sw_def.get("langLock", True)),
            "incrementalPreview": bool(_sw_def.get("incrementalPreview", False)),
            "streamingPrefix": bool(_sw_def.get("streamingPrefix", True)),
            "streamingMode": str(_sw_def.get("streamingMode", "single_preview")),
            "streamingStepMs": int(_sw_def.get("streamingStepMs", 950)),
            "streamingMinSpeechMs": int(_sw_def.get("streamingMinSpeechMs", 950)),
            "streamingMaxPartials": int(_sw_def.get("streamingMaxPartials", 1)),
            "useSileroVad": bool(_sw_def.get("useSileroVad", True)),
            "vadThreshold": float(_sw_def.get("vadThreshold", 0.44)),
            "vadMinSpeechMs": int(_sw_def.get("vadMinSpeechMs", 250)),
            "vadMinSilenceMs": int(_sw_def.get("vadMinSilenceMs", 380)),
            "vadMaxSpeechS": float(_sw_def.get("vadMaxSpeechS", 4.5)),
            "vadSpeechPadMs": int(_sw_def.get("vadSpeechPadMs", 250)),
            "vadSoftCutAfterS": float(_sw_def.get("vadSoftCutAfterS", 3.2)),
            "vadSoftSilenceMs": int(_sw_def.get("vadSoftSilenceMs", 160)),
            "vadHardOverlapMs": int(_sw_def.get("vadHardOverlapMs", 240)),
            "asrBackend": str(_sw_def.get("asrBackend", "auto")),
        }
        counted = False
        client_type = "browser"
        try:
            auth_msg, err = read_frame_sock(conn)
            if err or not auth_msg or auth_msg.get("op") != "auth":
                write_frame_sock(conn, send_lock, {"authOk": False, "reason": err or "missing_auth"})
                return
            if not secrets.compare_digest(str(auth_msg.get("token", "")), token):
                write_frame_sock(conn, send_lock, {"authOk": False, "reason": "bad_token"})
                return
            origin = str(auth_msg.get("origin", ""))
            if origin not in LAB_ORIGIN_ALLOWLIST:
                write_frame_sock(conn, send_lock, {"authOk": False, "reason": "origin_rejected"})
                return
            req_proto = auth_msg.get("protocolVersion")
            if req_proto is not None and int(req_proto) != PROTOCOL_VERSION:
                write_frame_sock(conn, send_lock, {"authOk": False, "reason": f"protocol_mismatch:{req_proto}!={PROTOCOL_VERSION}"})
                return
            client_type = "browser"
            write_frame_sock(conn, send_lock, {"authOk": True, "daemonPid": os.getpid(), "mockModels": mock_models, "protocolVersion": PROTOCOL_VERSION, "clientType": client_type})
            hub.inc_conn(client_type)
            counted = True

            def reset_voice_state(new_session: str = "") -> None:
                nonlocal vad
                with voice_lock:
                    voice_session.reset(new_session)
                    if vad is not None:
                        vad.reset()

            def run_asr_and_reply(
                audio_f32: np.ndarray,
                cur_epoch: int,
                cur_sess: str,
                lang: str,
                is_prev: bool,
                trace_id: str,
                vad_emit_ms: float | None,
                sample_start: int | None = None,
                sample_end: int | None = None,
                seq_start: int | None = None,
                seq_end: int | None = None,
                onset_ms: float | None = None,
                speech_end_ms: float | None = None,
                had_overlap: bool = False,
                utterance_id: int | None = None,
                preview_rev: int | None = None,
                preview_revs: int | None = None,
                emit_wall_ms: float | None = None,
            ) -> None:
                if stop_event.is_set() or hub._closed or hub._asr_closed:
                    return
                if cur_epoch != voice_session.current_epoch():
                    hub.dropped_stale_session += 1
                    return
                if not is_prev and onset_ms is not None:
                    voice_session.maybe_reset_rolling_prompt_on_gap(onset_ms, 3500.0)
                norm_lang = normalize_asr_lang(lang)
                forced = None if norm_lang == "auto" else norm_lang
                voice_session.rolling_prompt_enabled = bool(asr_opts.get("rollingPrompt", True))
                voice_session.lang_lock_enabled = bool(asr_opts.get("langLock", True))
                req_asr_lang = forced or voice_session.locked_lang or "auto"
                base_pref = str(asr_opts.get("asrBackend", "auto") or "auto").lower()
                auto_fallback_ct2 = False
                if forced is None and base_pref == "auto" and voice_session.is_auto_multilingual_fallback():
                    req_asr_pref = "ct2"
                    auto_fallback_ct2 = True
                else:
                    req_asr_pref = base_pref
                try:
                    if getattr(hub, "_ct2", None) is None and getattr(hub, "_will_select_ct2_locked", lambda *a, **k: False)(req_asr_lang, req_asr_pref):
                        write_frame_sock(
                            conn, send_lock,
                            {"asr_status": "loading_ct2", "message": "正在加载高精度语音模型…", "session": cur_sess, "epoch": cur_epoch},
                        )
                    with hub.asr_lease(req_asr_lang, req_asr_pref) as asr_eng:
                        resp = asr_eng.transcribe_session(
                            audio_f32,
                            voice_session,
                            is_preview=is_prev,
                            forced_lang=forced,
                            expected_epoch=cur_epoch,
                        )
                        dead_eng = asr_eng if resp.get("worker_dead") else None
                    if dead_eng is not None and cur_epoch == voice_session.current_epoch():
                        hub.reset_dead_asr(dead_eng)
                        with hub.asr_lease(req_asr_lang, req_asr_pref) as asr_eng:
                            resp = asr_eng.transcribe_session(
                                audio_f32,
                                voice_session,
                                is_preview=is_prev,
                                forced_lang=forced,
                                expected_epoch=cur_epoch,
                            )
 # P1-C bounded auto-mode probe: if SenseVoice sees unsupported language or repeated low-confidence/hallucination,
 # escalate this media session to multilingual CT2 Whisper Turbo (strictly mutually exclusive).
                    if (
                        not resp.get("dropped_stale")
                        and not resp.get("worker_dead")
                        and not resp.get("error")
                        and resp.get("asr_engine") == "sensevoice_small_int8_cpu"
                        and forced is None
                        and base_pref == "auto"
                        and voice_session.record_sensevoice_probe(
                            cur_epoch,
                            str(resp.get("lang") or ""),
                            float(resp.get("lang_prob") or 0.0),
                            str(resp.get("text") or ""),
                            forced,
                            is_prev,
                            was_hallucination=bool(resp.get("hallucination")),
                        )
                        and not stop_event.is_set()
                        and not hub._closed
                        and not hub._asr_closed
                        and cur_epoch == voice_session.current_epoch()
                    ):
                        sv_resp_backup = resp
                        try:
                            if getattr(hub, "_ct2", None) is None:
                                write_frame_sock(
                                    conn, send_lock,
                                    {"asr_status": "loading_ct2", "message": "正在加载高精度语音模型…", "session": cur_sess, "epoch": cur_epoch},
                                )
                            with hub.asr_lease("auto", "ct2") as ct2_eng:
                                ct2_resp = ct2_eng.transcribe_session(
                                    audio_f32,
                                    voice_session,
                                    is_preview=is_prev,
                                    forced_lang=None,
                                    expected_epoch=cur_epoch,
                                )
                                dead_ct2 = ct2_eng if ct2_resp.get("worker_dead") else None
                            if dead_ct2 is not None and not stop_event.is_set() and not hub._closed and not hub._asr_closed and cur_epoch == voice_session.current_epoch():
                                hub.reset_dead_asr(dead_ct2)
                                with hub.asr_lease("auto", "ct2") as ct2_eng:
                                    ct2_resp = ct2_eng.transcribe_session(
                                        audio_f32,
                                        voice_session,
                                        is_preview=is_prev,
                                        forced_lang=None,
                                        expected_epoch=cur_epoch,
                                    )
                            if not ct2_resp.get("error"):
                                resp = ct2_resp
                                auto_fallback_ct2 = True
                            else:
                                voice_session.clear_auto_fallback_with_cooldown(60.0)
                                resp = sv_resp_backup
                                write_frame_sock(
                                    conn, send_lock,
                                    {"asr_status": "fallback_sensevoice", "message": "高精度语音模型暂不可用，继续使用轻量模型", "session": cur_sess, "epoch": cur_epoch},
                                )
                        except RuntimeError as ct2_exc:
                            if str(ct2_exc) == "hub_closed":
                                return
                            voice_session.clear_auto_fallback_with_cooldown(60.0)
                            resp = sv_resp_backup
                            write_frame_sock(
                                conn, send_lock,
                                {"asr_status": "fallback_sensevoice", "message": "高精度语音模型暂不可用，继续使用轻量模型", "session": cur_sess, "epoch": cur_epoch},
                            )
                        except Exception:
                            voice_session.clear_auto_fallback_with_cooldown(60.0)
                            resp = sv_resp_backup
                            write_frame_sock(
                                conn, send_lock,
                                {"asr_status": "fallback_sensevoice", "message": "高精度语音模型暂不可用，继续使用轻量模型", "session": cur_sess, "epoch": cur_epoch},
                            )
                except RuntimeError as exc:
                    if str(exc) == "hub_closed":
                        return
                    raise
                if resp.get("dropped_stale") or cur_epoch != voice_session.current_epoch():
                    hub.dropped_stale_session += 1
                    return
                if not is_prev and had_overlap and resp.get("text"):
                    resp["text"] = voice_session.dedup_overlap_prefix(str(resp["text"]), True)
                if not is_prev and speech_end_ms is not None:
                    voice_session.mark_speech_end(speech_end_ms)
                stable_prefix = None
                if bool(asr_opts.get("streamingPrefix", False)):
                    if is_prev:
                        if str(asr_opts.get("streamingMode", "single_preview")) == "single_preview":
                            stable_prefix = voice_session.trim_unsafe_preview_tail(str(resp.get("text") or ""))
                        else:
                            stable_prefix = voice_session.update_local_agreement(str(resp.get("text") or ""))
                    else:
                        voice_session.reset_utterance_la()
                asr_ms_val = float(resp.get("asr_ms") or 0.0)
                done_wall_ms = time.monotonic() * 1000.0
                asr_total_wall_ms = (
                    round(max(asr_ms_val, done_wall_ms - float(emit_wall_ms)), 1)
                    if emit_wall_ms is not None
                    else round(asr_ms_val, 1)
                )
                onset_to_first_char_ms = (
                    round(max(0.0, float(vad_emit_ms) - float(onset_ms)) + asr_total_wall_ms, 1)
                    if (vad_emit_ms is not None and onset_ms is not None and resp.get("text"))
                    else None
                )
                speech_end_to_final_ms = (
                    round(max(0.0, float(vad_emit_ms) - float(speech_end_ms)) + asr_total_wall_ms, 1)
                    if (not is_prev and vad_emit_ms is not None and speech_end_ms is not None)
                    else None
                )
                _log_trace({
                    "role": "voice",
                    "kind": "voice_asr",
                    "traceId": trace_id,
                    "utterance_id": utterance_id,
                    "is_preview": bool(is_prev),
                    "preview_rev": preview_rev,
                    "preview_revs": preview_revs,
                    "asr_engine": str(resp.get("asr_engine") or ""),
                    "det_lang": str(resp.get("lang") or ""),
                    "lang_prob": resp.get("lang_prob"),
                    "auto_fallback_ct2": auto_fallback_ct2,
                    "asr_ms": round(asr_ms_val, 1),
                    "asr_total_wall_ms": asr_total_wall_ms,
                    "onset_to_first_char_ms": onset_to_first_char_ms,
                    "speech_end_to_final_ms": speech_end_to_final_ms,
                    "has_text": bool(resp.get("text")),
                    "text_len": len(str(resp.get("text") or "")),
                })
                write_frame_sock(
                    conn,
                    send_lock,
                    {
                        **resp,
                        "session": cur_sess,
                        "epoch": cur_epoch,
                        "traceId": trace_id,
                        "is_preview": is_prev,
                        "utterance_id": utterance_id,
                        "preview_rev": preview_rev,
                        "preview_revs": preview_revs,
                        "asr_total_wall_ms": asr_total_wall_ms,
                        "onset_to_first_char_ms": onset_to_first_char_ms,
                        "speech_end_to_final_ms": speech_end_to_final_ms,
                        "auto_fallback_ct2": auto_fallback_ct2,
                        "stable_prefix": stable_prefix,
                        "vad_emit_ms": vad_emit_ms,
                        "sample_start": sample_start,
                        "sample_end": sample_end,
                        "seq_start": seq_start,
                        "seq_end": seq_end,
                        "asr_backlog": asr_pending_count,
                    },
                )

            asr_dropped_items: set[int] = set()
            asr_queued_ids: list[int] = []
            asr_queued_futures: dict[int, concurrent.futures.Future] = {}
            asr_claimed_ids: set[int] = set()
            asr_pending_reg_ids: set[int] = set()
            asr_item_seq = 0
            def submit_asr_async(
                audio_f32: np.ndarray,
                cur_epoch: int,
                cur_sess: str,
                lang: str,
                is_prev: bool,
                trace_id: str,
                vad_emit_ms: float | None,
                sample_start: int | None = None,
                sample_end: int | None = None,
                seq_start: int | None = None,
                seq_end: int | None = None,
                onset_ms: float | None = None,
                speech_end_ms: float | None = None,
                had_overlap: bool = False,
                utterance_id: int | None = None,
                preview_rev: int | None = None,
                preview_revs: int | None = None,
                emit_wall_ms: float | None = None,
            ) -> None:
                nonlocal asr_pool, asr_pending_count, asr_max_backlog, asr_dropped_overflow, asr_item_seq
                import time as _time_mod
                enqueued_wall_ms = float(emit_wall_ms) if emit_wall_ms is not None else round(_time_mod.monotonic() * 1000.0, 1)
                with asr_admit_lock:
                    if shutdown_initiated or stop_event.is_set() or hub._closed or hub._asr_closed:
                        return
                    if asr_pool is None:
                        asr_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="voice-asr")
                    with asr_pending_lock:
 # sparse streaming guard: partial ONLY runs on an idle single slot (asr_pending_count == 0)!
                        if is_prev and (asr_pending_count > 0 if bool(asr_opts.get("streamingPrefix", False)) else asr_pending_count >= 2):
                            return  # never let partial drafts compete with or queue behind active ASR!
 # 最新优先队列：直播积压超过 2 个旧段时直接丢弃最老的过期语音段，永远优先识别最新说话！
                        while len(asr_queued_ids) >= 2:
                            oldest_id = asr_queued_ids.pop(0)
                            asr_dropped_items.add(oldest_id)
                            asr_dropped_overflow += 1
                        asr_item_seq += 1
                        my_id = asr_item_seq
                        asr_queued_ids.append(my_id)
                        asr_pending_reg_ids.add(my_id)
                        asr_pending_count += 1
                        if asr_pending_count > asr_max_backlog:
                            asr_max_backlog = asr_pending_count

                    def _job() -> None:
                        nonlocal asr_pending_count
                        skip = False
                        with asr_pending_lock:
                            asr_pending_reg_ids.discard(my_id)
                            asr_claimed_ids.add(my_id)
                            asr_queued_futures.pop(my_id, None)
                            if my_id in asr_dropped_items:
                                asr_dropped_items.discard(my_id)
                                skip = True
                            elif my_id in asr_queued_ids:
                                asr_queued_ids.remove(my_id)
                        if skip:
                            with asr_pending_lock:
                                asr_claimed_ids.discard(my_id)
                                asr_pending_count = max(0, asr_pending_count - 1)
                            return
                        try:
                            run_asr_and_reply(
                                audio_f32, cur_epoch, cur_sess, lang, is_prev, trace_id, vad_emit_ms,
                                sample_start=sample_start, sample_end=sample_end, seq_start=seq_start, seq_end=seq_end,
                                onset_ms=onset_ms, speech_end_ms=speech_end_ms, had_overlap=had_overlap,
                                utterance_id=utterance_id, preview_rev=preview_rev, preview_revs=preview_revs,
                                emit_wall_ms=enqueued_wall_ms,
                            )
                        finally:
                            with asr_pending_lock:
                                asr_claimed_ids.discard(my_id)
                                asr_pending_count = max(0, asr_pending_count - 1)

                    try:
                        fut = asr_pool.submit(_job)
                        with asr_pending_lock:
                            still_pending_reg = my_id in asr_pending_reg_ids
                            asr_pending_reg_ids.discard(my_id)
                            if still_pending_reg and my_id not in asr_claimed_ids and not fut.done():
                                asr_queued_futures[my_id] = fut
                    except BaseException:
                        with asr_pending_lock:
                            asr_pending_reg_ids.discard(my_id)
                            asr_queued_futures.pop(my_id, None)
                            asr_claimed_ids.discard(my_id)
                            if my_id in asr_queued_ids:
                                asr_queued_ids.remove(my_id)
                            asr_dropped_items.discard(my_id)
                            asr_pending_count = max(0, asr_pending_count - 1)
                        raise

            def send_ready_if_open(payload: dict[str, Any], *, require_asr: bool = False, require_ocr: bool = False) -> bool:
                with shutdown_ack_lock:
                    if shutdown_initiated or stop_event.is_set() or hub._closed:
                        return False
                    if require_asr and getattr(hub, "_asr_closed", False):
                        return False
                    if require_ocr and getattr(hub, "_ocr_closed", False):
                        return False
                    write_frame_sock(conn, send_lock, payload)
                    return True

            while not stop_event.is_set():
                msg, err = read_frame_sock(conn)
                if err is not None:
                    if err == "timeout":
                        continue
                    if err != "eof":
                        write_frame_sock(conn, send_lock, {"error": err})
                    break
                if stop_event.is_set() or shutdown_initiated:
                    break
                assert msg is not None
                hub.touch()
                op = msg.get("op")

 # Control operations
                if op == "health":
                    write_frame_sock(conn, send_lock, {"ok": True, **hub.health_snapshot()})
                    continue
                if op == "shutdown":
 # / : seal ASR admission & Hub ASR gate, then serialize shuttingDown ack against voice ready ack.
                    with asr_admit_lock:
                        shutdown_initiated = True
                        stop_event.set()
                        hub.close_asr_gate()
                    with shutdown_ack_lock:
                        write_frame_sock(conn, send_lock, {"ok": True, "shuttingDown": True, "daemonPid": os.getpid()})
                    break
                if op == "unloadHeavy":
                    uh = hub.unload_heavy()
                    write_frame_sock(conn, send_lock, {"ok": not bool(uh.get("failed_stop")), **uh})
                    continue
                if op == "setMtProfile" and role != "liveModel":
                    res_p = hub.set_mt_profile(str(msg.get("profile") or "fast"))
                    raw_sw = msg.get("switchSeq")
                    if type(raw_sw) is int and raw_sw > 0:
                        res_p = {**res_p, "switchSeq": raw_sw}
                    write_frame_sock(conn, send_lock, res_p)
                    continue
                if op == "translateText":
                    zh, ms, ok, c_tier, snap, is_term, term_reason = hub.translate_with_corpus_snapshot(
                        str(msg.get("text", "")),
                        image=(msg.get("kind") == "image"),
                        context=str(msg.get("context") or ""),
                        lang=str(msg.get("lang") or "auto"),
                        kind=str(msg.get("kind") or ""),
                        domain_hint=str(msg.get("domainHint") or ""),
                    )
                    no_fe_retry = bool(is_term or c_tier == "pro_active_verified")
                    ack_frame: dict[str, Any] = {
                        "id": msg.get("id"),
                        "op": "translateTextAck",
                        "value": zh,
                        "mt_ms": ms,
                        "ok": ok,
                        "corpusTier": c_tier,
                        "corpusVersion": snap.corpus_version,
                        "translationEpoch": snap.translation_epoch,
                        "cacheable": snap.cacheable,
                    }
                    if is_term:
                        ack_frame.update({
                            "fallback": True,
                            "terminal": True,
                            "retryable": False,
                            "cacheable": False,
                            "noFrontendRetry": True,
                            "reason": term_reason or "pro_verify_failed",
                        })
                    elif no_fe_retry:
                        ack_frame["noFrontendRetry"] = True
                    write_frame_sock(conn, send_lock, ack_frame)
                    continue
                if op == "readImageTiles":
                    tiles = msg.get("tiles")
                    if not isinstance(tiles, list) or not (1 <= len(tiles) <= 32):
                        write_frame_sock(conn, send_lock, {"id": msg.get("id"), "op": "readImageTilesAck", "fallback": True, "reason": "invalid_tiles"})
                        continue
                    t0_ocr = time.perf_counter()
                    res = hub.call_ocr(tiles)
                    ocr_ms = round((time.perf_counter() - t0_ocr) * 1000.0, 1)
                    write_frame_sock(conn, send_lock, {"id": msg.get("id"), "op": "readImageTilesAck", "ocr_ms": ocr_ms, **res})
                    continue
                if op == "resetSession":
                    reset_voice_state(str(msg.get("session", "")))
                    write_frame_sock(conn, send_lock, {"resetAck": True, "session": voice_session.session_id, "epoch": voice_session.current_epoch()})
                    continue

 # Role bootstrap (compatible with existing Chrome extension messages)
                if role is None:
                    if "liveModel" in msg:
                        if shutdown_initiated or stop_event.is_set() or hub._closed:
                            break
                        role = "liveModel"
                        try:
                            mt_inst, mt_gen = hub.get_mt_with_generation()
                        except RuntimeError as exc:
                            if str(exc) == "hub_closed":
                                break
                            raise
                        np_slots = max(1, min(8, int(getattr(mt_inst, "n_parallel", 4))))
                        hub.mt_scheduler.sync_slots(np_slots, mt_gen=mt_gen)
                        slot_n_ctx = int(getattr(mt_inst, "slot_n_ctx", 0) or 0)
                        ready_snap = hub.capture_execution_snapshot(cacheable=True)
                        if not send_ready_if_open({
                            "ready": True,
                            "role": role,
                            "daemonPid": os.getpid(),
                            "mtParallel": np_slots,
                            "mtSlotNCtx": slot_n_ctx,
                            "mtProfile": ready_snap.mt_profile,
                            "mtGeneration": ready_snap.mt_generation,
                            "corpusVersion": ready_snap.corpus_version,
                            "translationEpoch": ready_snap.translation_epoch,
                            "activeRoute": hub.get_active_route_capability(),
                        }):
                            break
                        continue
                    if "readImage" in msg:
                        if shutdown_initiated or stop_event.is_set() or hub._closed or getattr(hub, "_ocr_closed", False):
                            break
                        role = "readImage"
                        live_pool = concurrent.futures.ThreadPoolExecutor(max_workers=4, thread_name_prefix="ocr-sock")
                        if msg.get("warm"):
                            hub.warm_ocr_async()
                        if not send_ready_if_open({"ready": True, "role": role, "daemonPid": os.getpid()}, require_ocr=True):
                            break
                        continue
                    if "offline" in msg:
                        if shutdown_initiated or stop_event.is_set() or hub._closed:
                            break
                        role = "offline"
                        try:
                            hub.get_mt()
                        except RuntimeError as exc:
                            if str(exc) == "hub_closed":
                                break
                            raise
                        if not send_ready_if_open({"ready": True, "role": role, "daemonPid": os.getpid()}):
                            break
                        continue
                    if "lyrics" in msg:
                        role = "lyrics"
                        write_frame_sock(conn, send_lock, hub.dispatch_browser_lyrics_fallback(msg))
                        continue
                    if "model" in msg:
                        with asr_admit_lock:
                            if shutdown_initiated or stop_event.is_set() or hub._closed or hub._asr_closed:
                                break
                        role = "voice"
                        for k in ("asrBackend", "useSileroVad", "vadThreshold", "vadMinSpeechMs", "vadMinSilenceMs", "vadMaxSpeechS", "vadSpeechPadMs", "rollingPrompt", "langLock", "incrementalPreview", "streamingPrefix", "streamingStepMs"):
                            if k in msg:
                                asr_opts[k] = msg[k]
                        voice_session.session_id = str(msg.get("session", ""))
                        voice_session.rolling_prompt_enabled = bool(asr_opts.get("rollingPrompt", True))
                        voice_session.lang_lock_enabled = bool(asr_opts.get("langLock", True))
                        try:
                            hub.get_asr_for_lang(str(msg.get("lang") or "auto"), str(asr_opts.get("asrBackend", "auto")))
                        except RuntimeError as exc:
                            if str(exc) == "hub_closed":
                                break
                            raise
                        if shutdown_initiated or stop_event.is_set() or hub._closed or hub._asr_closed:
                            break
                        if asr_opts.get("useSileroVad", True) and not mock_models:
                            p_step = int(asr_opts.get("streamingStepMs", 950)) if bool(asr_opts.get("streamingPrefix", False)) else 0
                            p_min = int(asr_opts.get("streamingMinSpeechMs", 950))
                            p_max = int(asr_opts.get("streamingMaxPartials", 1))
                            vad = StreamingSileroVAD(
                                threshold=float(asr_opts.get("vadThreshold", 0.44)),
                                min_speech_ms=int(asr_opts.get("vadMinSpeechMs", 250)),
                                min_silence_ms=int(asr_opts.get("vadMinSilenceMs", 380)),
                                max_speech_s=float(asr_opts.get("vadMaxSpeechS", 4.5)),
                                speech_pad_ms=int(asr_opts.get("vadSpeechPadMs", 250)),
                                preview_after_s=2.8 if asr_opts.get("incrementalPreview") else 0.0,
                                partial_step_ms=p_step,
                                min_partial_speech_ms=p_min,
                                max_partials_per_utterance=p_max,
                                soft_cut_after_s=float(asr_opts.get("vadSoftCutAfterS", 3.2)),
                                soft_silence_ms=int(asr_opts.get("vadSoftSilenceMs", 160)),
                                hard_overlap_ms=int(asr_opts.get("vadHardOverlapMs", 240)),
                            )
                        if not send_ready_if_open({"ready": True, "role": role, "daemonPid": os.getpid(), "session": voice_session.session_id, "useSileroVad": bool(asr_opts.get("useSileroVad", True)), "streamingPrefix": bool(asr_opts.get("streamingPrefix", False))}, require_asr=True):
                            break
                        continue

 # Role handlers
                if role == "lyrics":
                    write_frame_sock(conn, send_lock, hub.dispatch_browser_lyrics_fallback(msg))
                elif role == "liveModel":
                    if msg.get("op") == "setMtProfile":
                        res_p = hub.set_mt_profile(str(msg.get("profile") or "fast"))
                        raw_sw = msg.get("switchSeq")
                        ack_payload = {"op": "setMtProfileAck", **res_p, "activeRoute": hub.get_active_route_capability()}
                        if type(raw_sw) is int and raw_sw > 0:
                            ack_payload["switchSeq"] = raw_sw
                        write_frame_sock(conn, send_lock, ack_payload)
                        continue
                    if "cancelId" in msg:
                        cid = msg["cancelId"]
                        with cancel_lock:
                            cancelled_ids.add(cid)
                        c_stage = hub.mt_scheduler.cancel_request(conn_id, cid)
                        _log_trace({"role": "liveModel", "traceId": str(msg.get("traceId") or ""), "op": "cancel", "cancelled": True, "cancel_stage": c_stage})
                        continue

 # Optional bounded micro-batch entrypoint routed through global scheduler (never steals voice slot 0)
                    if msg.get("op") == "batchTranslate" and isinstance(msg.get("items"), list):
                        all_items = [it for it in msg["items"][:8] if isinstance(it, dict) and isinstance(it.get("text"), str) and it.get("text").strip()]
                        if not all_items:
                            continue
                        b_raw_dl = msg.get("deadlineMs")
                        b_dl = float(b_raw_dl) if (isinstance(b_raw_dl, (int, float)) and not isinstance(b_raw_dl, bool) and b_raw_dl == b_raw_dl and abs(b_raw_dl) != float("inf") and b_raw_dl >= 0) else None
 # Split Active Pro Pack candidates out BEFORE submitting batch to scheduler!
                        pro_items = [it for it in all_items if hub.is_active_pro_candidate(it)]
                        items = [it for it in all_items if not hub.is_active_pro_candidate(it)]
                        for p_it in pro_items:
                            p_rid = p_it.get("id")
                            p_tid = str(p_it.get("traceId") or "")
                            p_kind = str(p_it.get("kind") or "chat")
                            p_txt = str(p_it.get("text") or "")
                            p_ctx = str(p_it.get("context") or "")
                            p_lg = str(p_it.get("lang") or "auto")
                            p_emo = str(p_it.get("emotion") or "")
                            p_dh = str(p_it.get("domainHint") or "")
                            p_raw_fe_q = p_it.get("feQueueMs")
                            p_fe_q = float(p_raw_fe_q) if (isinstance(p_raw_fe_q, (int, float)) and not isinstance(p_raw_fe_q, bool) and p_raw_fe_q == p_raw_fe_q and abs(p_raw_fe_q) != float("inf")) else None

                            def _on_pro_drop(reason: str, _rid: Any = p_rid, _tid: str = p_tid, _k: str = p_kind, _fq: float | None = p_fe_q, _tlen: int = len(p_txt)) -> None:
                                if reason == "host_queue_cancel":
                                    write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                                else:
                                    write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "dropped": True, "cacheable": False, "reason": reason})
                                _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fq, "ok": False, "dropped": True, "cancel_stage": reason, "cache_tier": "none", "text_len": _tlen})

                            def _run_pro_one(slot_id: int, c_handle: RequestCancelHandle, dl_mono: float, q_ms: float, _rid: Any = p_rid, _tid: str = p_tid, _k: str = p_kind, _txt: str = p_txt, _ctx: str = p_ctx, _lg: str = p_lg, _emo: str = p_emo, _dh: str = p_dh, _fq: float | None = p_fe_q) -> str:
                                with cancel_lock:
                                    if _rid in cancelled_ids:
                                        cancelled_ids.discard(_rid)
                                        write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                                        return "cancelled"
                                rem_s = dl_mono - time.perf_counter()
                                if rem_s <= 0.05:
                                    write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "dropped": True, "cacheable": False, "reason": "budget_exhausted"})
                                    return "fallback"
                                s_zh, s_ms, s_ok, s_tier, s_snap, s_term, s_reason = hub.translate_with_corpus_snapshot(
                                    _txt, image=(_k == "image"), context=_ctx, lang=_lg, kind=_k,
                                    timeout=rem_s, emotion=_emo, domain_hint=_dh,
                                    cancel_handle=c_handle, slot_id_override=slot_id, deadline_mono=dl_mono,
                                )
                                s_stats = hub.get_last_mt_stats()
                                safe_s_stats = _build_safe_ipc_stats(s_stats)
                                e2e = round(q_ms + s_ms + (_fq if _fq is not None else 0.0), 1)
                                if s_term:
                                    write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "ok": False, "fallback": True, "terminal": True, "retryable": False, "cacheable": False, "noFrontendRetry": True, "reason": s_reason or "pro_verify_failed", "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_size": 1, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "done": True, **safe_s_stats})
                                elif s_ok and s_zh:
                                    ok_f = {"id": _rid, "traceId": _tid, "value": s_zh, "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_size": 1, "corpusTier": s_tier, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "cacheable": s_snap.cacheable, "done": True, **safe_s_stats}
                                    if s_tier == "pro_active_verified":
                                        ok_f["noFrontendRetry"] = True
                                    write_frame_sock(conn, send_lock, ok_f)
                                else:
                                    write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_size": 1, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "cacheable": False, "done": True, **safe_s_stats})
                                _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fq, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": bool(s_ok), "cancelled": False, "cancel_stage": "none", "corpusTier": s_tier, "cache_tier": s_tier, "text_len": len(_txt), **s_stats})
                                return "ok" if s_ok else "fallback"

                            hub.mt_scheduler.submit(conn_id, p_rid, p_tid, p_kind, _run_pro_one, _on_pro_drop, deadline_ms=b_dl)
                        if not items:
                            continue
                        b_kind = str(items[0].get("kind") or "chat")
                        b_ids = [it.get("id") for it in items]

                        def _on_batch_drop(reason: str, _items: list[dict[str, Any]] = items) -> None:
                            for it in _items:
                                hub.record_pro_pack_batch_skip()
                                tid = str(it.get("traceId") or "")
                                if reason == "host_queue_cancel":
                                    write_frame_sock(conn, send_lock, {"id": it.get("id"), "traceId": tid, "cancelled": True, "cancel_stage": "host_queue_cancel", "batched": True})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": it.get("feQueueMs"), "cancelled": True, "cancel_stage": "host_queue_cancel", "ok": False, "batch_size": len(_items)})
                                else:
                                    write_frame_sock(conn, send_lock, {"id": it.get("id"), "traceId": tid, "fallback": True, "dropped": True, "batched": True, "reason": reason})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": it.get("feQueueMs"), "host_queue_ms": 0.0, "batch_size": len(_items), "ok": False, "dropped": True, "cancel_stage": reason, "cache_tier": "none", "text_len": len(str(it.get("text") or ""))})

                        def _run_batch(slot_id: int, c_handle: RequestCancelHandle, dl_mono: float, q_ms: float, _items: list[dict[str, Any]] = items) -> str:
                            active_items = []
                            for it in _items:
                                rid = it.get("id")
                                tid = str(it.get("traceId") or "")
                                with cancel_lock:
                                    if rid in cancelled_ids:
                                        cancelled_ids.discard(rid)
                                        hub.record_pro_pack_batch_skip()
                                        hub.mt_scheduler.mark_batch_member_done(conn_id, rid)
                                        write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": it.get("feQueueMs"), "cancelled": True, "cancel_stage": "host_queue_cancel", "ok": False})
                                        continue
                                raw_fe_q = it.get("feQueueMs")
                                fe_q = float(raw_fe_q) if (isinstance(raw_fe_q, (int, float)) and not isinstance(raw_fe_q, bool) and raw_fe_q == raw_fe_q and abs(raw_fe_q) != float("inf")) else None
                                l0_hit = hub.try_l0_only_with_snapshot(
                                    str(it.get("text", "")),
                                    lang=str(it.get("lang") or "auto"),
                                    kind=str(it.get("kind") or ""),
                                    domain_hint=str(it.get("domainHint") or ""),
                                    context=str(it.get("context") or ""),
                                    image=(it.get("kind") == "image"),
                                )
                                if l0_hit is not None and l0_hit[2] and l0_hit[0]:
                                    hub.record_pro_pack_batch_skip()
                                    hub.mt_scheduler.mark_batch_member_done(conn_id, rid)
                                    l0_zh, l0_ms, _, l0_tier, l0_snap = l0_hit
                                    e2e_l0 = round(q_ms + l0_ms + (fe_q if fe_q is not None else 0.0), 1)
                                    write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "value": l0_zh, "mt_ms": l0_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e_l0, "batch_size": 1, "corpusTier": l0_tier, "cache_tier": l0_tier, "translationEpoch": l0_snap.translation_epoch, "cacheable": l0_snap.cacheable, "done": True})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": l0_ms, "end_to_end_ms": e2e_l0, "batch_size": 1, "ok": True, "cancelled": False, "cancel_stage": "none", "corpusTier": l0_tier, "cache_tier": l0_tier, "text_len": len(str(it.get("text") or ""))})
                                    continue
                                active_items.append(it)
                            if not active_items:
                                return "cancelled" if c_handle.is_cancelled() else "ok"
                            rem_s = dl_mono - time.perf_counter()
                            if rem_s <= 0.05:
                                for it in active_items:
                                    hub.record_pro_pack_batch_skip()
                                    rid = it.get("id")
                                    tid = str(it.get("traceId") or "")
                                    write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "fallback": True, "dropped": True, "batched": True, "cacheable": False, "reason": "budget_exhausted"})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": it.get("feQueueMs"), "host_queue_ms": q_ms, "batch_size": len(active_items), "ok": False, "dropped": True, "cancel_stage": "budget_exhausted", "cache_tier": "none", "text_len": len(str(it.get("text") or ""))})
                                return "fallback"
                            mt, eff_slot, lease_err, batch_snap = hub.acquire_mt_for_slot_with_snapshot(c_handle, slot_id, deadline_mono=dl_mono)
                            if mt is None:
                                for it in active_items:
                                    hub.record_pro_pack_batch_skip()
                                    rid = it.get("id")
                                    tid = str(it.get("traceId") or "")
                                    write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "fallback": True, "dropped": True, "batched": True, "translationEpoch": batch_snap.translation_epoch, "cacheable": False, "reason": lease_err})
                                return "fallback"
                            batch_res, b_ms, _ = mt.translate_batch(
                                active_items, timeout=rem_s, slot_id_override=eff_slot,
                                cancel_handle=c_handle, deadline_mono=dl_mono,
                            )
                            b_stats = mt.get_last_stats() if hasattr(mt, "get_last_stats") else {}
                            b_retry_once = int(b_stats.get("retry_count") or 0)
                            for item_idx, (it, (zh, line_ok)) in enumerate(zip(active_items, batch_res)):
                                rid = it.get("id")
                                tid = str(it.get("traceId") or "")
                                raw_fe_q = it.get("feQueueMs")
                                fe_q = float(raw_fe_q) if (isinstance(raw_fe_q, (int, float)) and not isinstance(raw_fe_q, bool) and raw_fe_q == raw_fe_q and abs(raw_fe_q) != float("inf")) else None
                                item_b_stats = {**b_stats, "retry_count": b_retry_once if item_idx == 0 else 0}
                                safe_b_stats = _build_safe_ipc_stats(item_b_stats)
                                t_len = len(str(it.get("text") or ""))
                                e2e = round(q_ms + b_ms + (fe_q if fe_q is not None else 0.0), 1)
                                with cancel_lock:
                                    was_req_cancel = rid in cancelled_ids
                                    if was_req_cancel:
                                        cancelled_ids.discard(rid)
                                if was_req_cancel or c_handle.is_cancelled():
                                    hub.record_pro_pack_batch_skip()
                                    c_stage = "host_inflight_cancelled" if c_handle.was_aborted() else ("host_queue_cancel" if c_handle.cancel_stage == "host_queue_cancel" else "host_inflight_discard")
                                    write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": b_ms, "end_to_end_ms": e2e, "batch_size": len(active_items), "cancelled": True, "cancel_stage": c_stage, "translationEpoch": batch_snap.translation_epoch, "cacheable": False, **safe_b_stats})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "host_queue_ms": q_ms, "mt_ms": b_ms, "end_to_end_ms": e2e, "batch_size": len(active_items), "cancelled": True, "cancel_stage": c_stage, "ok": False, "text_len": t_len, **item_b_stats})
                                    continue
                                if line_ok and zh:
                                    hub.record_pro_pack_batch_skip()
                                    write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "value": zh, "mt_ms": b_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_size": len(active_items), "batched": True, "cache_tier": "miss", "translationEpoch": batch_snap.translation_epoch, "cacheable": batch_snap.cacheable, **safe_b_stats})
                                    _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": b_ms, "end_to_end_ms": e2e, "batch_size": len(active_items), "ok": True, "cancelled": False, "cancel_stage": "none", "cache_tier": "miss", "text_len": t_len, **item_b_stats})
                                else:
                                    rem_fb = dl_mono - time.perf_counter()
                                    if rem_fb <= 0.05:
                                        hub.record_pro_pack_batch_skip()
                                        write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "fallback": True, "mt_ms": b_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_fallback": True, "translationEpoch": batch_snap.translation_epoch, "cacheable": False, "reason": "budget_exhausted", **safe_b_stats})
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": b_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": False, "cancelled": False, "cancel_stage": "budget_exhausted", "cache_tier": "miss", "text_len": t_len, **item_b_stats})
                                        continue
                                    s_zh, s_ms, s_ok, s_tier, s_snap, s_term, s_reason = hub.translate_with_corpus_snapshot(
                                        str(it.get("text", "")),
                                        image=(it.get("kind") == "image"),
                                        context=str(it.get("context") or ""),
                                        lang=str(it.get("lang") or "auto"),
                                        kind=str(it.get("kind") or ""),
                                        timeout=rem_fb,
                                        emotion=str(it.get("emotion") or ""),
                                        domain_hint=str(it.get("domainHint") or ""),
                                        cancel_handle=c_handle,
                                        slot_id_override=eff_slot,
                                        deadline_mono=dl_mono,
                                    )
                                    s_stats = hub.get_last_mt_stats()
                                    safe_s_stats = _build_safe_ipc_stats(s_stats)
                                    e2e = round(q_ms + s_ms + b_ms + (fe_q if fe_q is not None else 0.0), 1)
                                    with cancel_lock:
                                        was_req_cancel_fb = rid in cancelled_ids
                                        if was_req_cancel_fb:
                                            cancelled_ids.discard(rid)
                                    if was_req_cancel_fb or c_handle.is_cancelled():
                                        c_stage = "host_inflight_cancelled" if c_handle.was_aborted() else "host_inflight_discard"
                                        write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "batch_fallback": True, "cancelled": True, "cancel_stage": c_stage, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "cacheable": False, **safe_s_stats})
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": False, "batch_fallback": True, "cancelled": True, "cancel_stage": c_stage, "cache_tier": s_tier, "text_len": t_len, **s_stats})
                                        continue
                                    if s_term:
                                        write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "ok": False, "fallback": True, "terminal": True, "retryable": False, "cacheable": False, "noFrontendRetry": True, "reason": s_reason or "pro_verify_failed", "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_fallback": True, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, **safe_s_stats})
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": False, "cancelled": False, "cancel_stage": "none", "cache_tier": s_tier, "text_len": t_len, **s_stats})
                                    elif s_ok and s_zh:
                                        s_frame = {"id": rid, "traceId": tid, "value": s_zh, "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_size": 1, "batch_fallback": True, "corpusTier": s_tier, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "cacheable": s_snap.cacheable, **safe_s_stats}
                                        if s_tier == "pro_active_verified":
                                            s_frame["noFrontendRetry"] = True
                                        write_frame_sock(conn, send_lock, s_frame)
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": True, "batch_fallback": True, "cancelled": False, "cancel_stage": "none", "corpusTier": s_tier, "cache_tier": s_tier, "text_len": t_len, **s_stats})
                                    else:
                                        write_frame_sock(conn, send_lock, {"id": rid, "traceId": tid, "fallback": True, "mt_ms": s_ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e, "batch_fallback": True, "cache_tier": s_tier, "translationEpoch": s_snap.translation_epoch, "cacheable": False, **safe_s_stats})
                                        _log_trace({"role": "liveModel", "traceId": tid, "kind": it.get("kind"), "frontend_queue_ms": fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": s_ms, "end_to_end_ms": e2e, "batch_size": 1, "ok": False, "cancelled": False, "cancel_stage": "none", "cache_tier": s_tier, "text_len": t_len, **s_stats})
                            return "cancelled" if c_handle.is_cancelled() else "ok"

                        def _on_batch_abandoned(_items: list[dict[str, Any]] = items) -> None:
                            for _ in _items:
                                hub.record_pro_pack_batch_skip()

                        hub.mt_scheduler.submit(conn_id, b_ids[0], str(items[0].get("traceId") or ""), b_kind, _run_batch, _on_batch_drop, deadline_ms=b_dl, batch_ids=b_ids, on_abandoned=_on_batch_abandoned)
                        continue

                    req_id = msg.get("id")
                    trace_id = str(msg.get("traceId") or "")
                    kind = str(msg.get("kind") or "")
                    text = msg.get("text", "")
                    ctx_s = str(msg.get("context") or "")
                    lg = str(msg.get("lang") or "auto")
                    want_stream = bool(msg.get("stream"))
                    emo = str(msg.get("emotion") or "")
                    raw_fe_q = msg.get("feQueueMs")
                    fe_queue_ms = float(raw_fe_q) if (isinstance(raw_fe_q, (int, float)) and not isinstance(raw_fe_q, bool) and raw_fe_q == raw_fe_q and abs(raw_fe_q) != float("inf")) else None
                    raw_dl = msg.get("deadlineMs")
                    deadline_ms = float(raw_dl) if (isinstance(raw_dl, (int, float)) and not isinstance(raw_dl, bool) and raw_dl == raw_dl and abs(raw_dl) != float("inf") and raw_dl >= 0) else None
                    dom_hint = str(msg.get("domainHint") or "")
                    if not isinstance(text, str) or not text.strip():
                        write_frame_sock(conn, send_lock, {"id": req_id, "traceId": trace_id, "fallback": True})
                        continue
                    with cancel_lock:
                        if req_id in cancelled_ids:
                            cancelled_ids.discard(req_id)
                            write_frame_sock(conn, send_lock, {"id": req_id, "traceId": trace_id, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                            _log_trace({"role": "liveModel", "traceId": trace_id, "kind": kind, "frontend_queue_ms": fe_queue_ms, "cancelled": True, "cancel_stage": "host_queue_cancel", "ok": False, "text_len": len(text)})
                            continue

                    def _on_one_drop(reason: str, _rid: Any = req_id, _tid: str = trace_id, _k: str = kind, _fe_q: float | None = fe_queue_ms, _tlen: int = len(text)) -> None:
                        if reason == "host_queue_cancel":
                            with cancel_lock:
                                cancelled_ids.discard(_rid)
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                            _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "cancelled": True, "cancel_stage": "host_queue_cancel", "ok": False, "text_len": _tlen})
                        else:
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "dropped": True, "reason": reason})
                            _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "host_queue_ms": 0.0, "dropped": True, "ok": False, "cancelled": False, "cancel_stage": reason, "cache_tier": "none", "text_len": _tlen})

                    def _run_one(
                        slot_id: int,
                        c_handle: RequestCancelHandle,
                        dl_mono: float,
                        q_ms: float,
                        _rid: Any = req_id,
                        _tid: str = trace_id,
                        _k: str = kind,
                        _txt: str = text,
                        _ctx: str = ctx_s,
                        _lg: str = lg,
                        _want_stream: bool = want_stream,
                        _emo: str = emo,
                        _fe_q: float | None = fe_queue_ms,
                        _dhint: str = dom_hint,
                    ) -> str:
                        with cancel_lock:
                            if _rid in cancelled_ids:
                                cancelled_ids.discard(_rid)
                                c_handle.cancel("host_queue_cancel")
                        if c_handle.is_cancelled():
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "cancelled": True, "cancel_stage": "host_queue_cancel"})
                            _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "cancelled": True, "cancel_stage": "host_queue_cancel", "ok": False, "text_len": len(_txt)})
                            return "cancelled"

                        def _on_partial(partial_zh: str) -> None:
                            if c_handle.is_cancelled():
                                return
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "value": partial_zh, "partial": True})

                        use_stream = _want_stream and ((_k == "voice" and len(_txt) >= 8) or (_k in ("post", "page") and len(_txt) > 60))
                        rem_s = dl_mono - time.perf_counter()
                        if rem_s <= 0.05:
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "dropped": True, "reason": "budget_exhausted", "queue_ms": q_ms, "host_queue_ms": q_ms, "done": True})
                            _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": 0.0, "end_to_end_ms": round(q_ms + (float(_fe_q) if _fe_q is not None else 0.0), 1), "batch_size": 1, "ok": False, "dropped": True, "cancelled": False, "cancel_stage": "budget_exhausted", "cache_tier": "none", "text_len": len(_txt)})
                            return "fallback"
                        zh, ms, ok, c_tier, snap, is_term, term_reason = hub.translate_with_corpus_snapshot(
                            _txt,
                            image=(_k == "image"),
                            context=_ctx,
                            lang=_lg,
                            kind=_k,
                            timeout=rem_s,
                            on_partial=(_on_partial if use_stream else None),
                            emotion=_emo,
                            domain_hint=_dhint,
                            cancel_handle=c_handle,
                            slot_id_override=slot_id,
                            deadline_mono=dl_mono,
                        )
                        extra_stats = hub.get_last_mt_stats()
                        safe_ipc_stats = _build_safe_ipc_stats(extra_stats)
                        e2e_ms = round(q_ms + ms + (float(_fe_q) if _fe_q is not None else 0.0), 1)
                        with cancel_lock:
                            was_req_cancel = _rid in cancelled_ids
                            if was_req_cancel:
                                cancelled_ids.discard(_rid)
                        if was_req_cancel or c_handle.is_cancelled():
                            c_stage = "host_inflight_cancelled" if c_handle.was_aborted() else ("host_queue_cancel" if c_handle.cancel_stage == "host_queue_cancel" else "host_inflight_discard")
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": ms, "end_to_end_ms": e2e_ms, "cancelled": True, "cancel_stage": c_stage, "cache_tier": c_tier, "ok": False, "translationEpoch": snap.translation_epoch, "cacheable": False, **safe_ipc_stats})
                            _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": ms, "end_to_end_ms": e2e_ms, "batch_size": 1, "cancelled": True, "cancel_stage": c_stage, "cache_tier": c_tier, "corpusTier": c_tier, "ok": False, "text_len": len(_txt), **extra_stats})
                            return "cancelled"
                        if is_term:
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "ok": False, "fallback": True, "terminal": True, "retryable": False, "cacheable": False, "noFrontendRetry": True, "reason": term_reason or "pro_verify_failed", "mt_ms": ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e_ms, "cache_tier": c_tier, "translationEpoch": snap.translation_epoch, "done": True, **safe_ipc_stats})
                        elif ok:
                            ok_frame = {"id": _rid, "traceId": _tid, "value": zh, "mt_ms": ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e_ms, "batch_size": 1, "corpusTier": c_tier, "cache_tier": c_tier, "translationEpoch": snap.translation_epoch, "cacheable": snap.cacheable, "done": True, **safe_ipc_stats}
                            if c_tier == "pro_active_verified":
                                ok_frame["noFrontendRetry"] = True
                            write_frame_sock(conn, send_lock, ok_frame)
                        else:
                            write_frame_sock(conn, send_lock, {"id": _rid, "traceId": _tid, "fallback": True, "mt_ms": ms, "queue_ms": q_ms, "host_queue_ms": q_ms, "end_to_end_ms": e2e_ms, "cache_tier": c_tier, "translationEpoch": snap.translation_epoch, "cacheable": False, "done": True, **safe_ipc_stats})
                        _log_trace({"role": "liveModel", "traceId": _tid, "kind": _k, "frontend_queue_ms": _fe_q, "queue_ms": q_ms, "host_queue_ms": q_ms, "mt_ms": ms, "end_to_end_ms": e2e_ms, "batch_size": 1, "ok": bool(ok), "corpusTier": c_tier, "cache_tier": c_tier, "cancelled": False, "cancel_stage": "none", "text_len": len(_txt), **extra_stats})
                        return "ok" if ok else "fallback"

                    hub.mt_scheduler.submit(conn_id, req_id, trace_id, kind, _run_one, _on_one_drop, deadline_ms=deadline_ms)
                elif role == "offline":
                    req_id = msg.get("id")
                    trace_id = str(msg.get("traceId") or "")
                    text = msg.get("text", "")
                    k = str(msg.get("kind") or "")
                    zh, ms, ok, c_tier, snap, is_term, term_reason = hub.translate_with_corpus_snapshot(
                        str(text),
                        image=(k == "image"),
                        context=str(msg.get("context") or ""),
                        lang=str(msg.get("lang") or "auto"),
                        kind=k,
                        domain_hint=str(msg.get("domainHint") or ""),
                    )
                    extra_off = hub.get_last_mt_stats()
                    _log_trace({"role": "offline", "traceId": trace_id, "kind": k, "host_queue_ms": 0.0, "mt_ms": ms, "end_to_end_ms": ms, "batch_size": 1, "ok": bool(ok), "corpusTier": c_tier, "cache_tier": c_tier, "cancelled": False, "cancel_stage": "none", "text_len": len(str(text)), **extra_off})
                    if is_term:
                        write_frame_sock(conn, send_lock, {"id": req_id, "traceId": trace_id, "ok": False, "fallback": True, "terminal": True, "retryable": False, "cacheable": False, "noFrontendRetry": True, "reason": term_reason or "pro_verify_failed", "translationEpoch": snap.translation_epoch})
                    elif ok:
                        off_frame = {"id": req_id, "traceId": trace_id, "value": zh, "mt_ms": ms, "corpusTier": c_tier, "translationEpoch": snap.translation_epoch, "cacheable": snap.cacheable, "host": "local.dragon.lab"}
                        if c_tier == "pro_active_verified":
                            off_frame["noFrontendRetry"] = True
                        write_frame_sock(conn, send_lock, off_frame)
                    else:
                        write_frame_sock(conn, send_lock, {"id": req_id, "traceId": trace_id, "error": "offline_fallback_lab", "fallback": True, "translationEpoch": snap.translation_epoch, "cacheable": False})
                elif role == "readImage":
                    if msg.get("op") == "cancelOcr":
                        cancelled = hub.cancel_ocr_region(str(msg.get("regionKey") or ""))
                        write_frame_sock(conn, send_lock, {"op": "cancelOcrAck", "cancelled": cancelled, "regionKey": msg.get("regionKey")})
                        continue
                    tiles = msg.get("tiles")
                    if not isinstance(tiles, list) or not (1 <= len(tiles) <= 32):
                        write_frame_sock(conn, send_lock, {"reqId": msg.get("reqId"), "fallback": True, "reason": "invalid_tiles"})
                        continue
                    req_id = msg.get("reqId")
                    budget_ms = float(msg.get("budgetMs") or 10000.0)
                    region_key = str(msg.get("regionKey") or "")
                    def _run_ocr_req(t_list: list[dict[str, Any]], rid: Any, b_ms: float, r_key: str) -> None:
                        res = hub.call_ocr(t_list, req_id=rid, budget_ms=b_ms, region_key=r_key)
                        write_frame_sock(conn, send_lock, res)
                    if live_pool is not None:
                        live_pool.submit(_run_ocr_req, tiles, req_id, budget_ms, region_key)
                    else:
                        _run_ocr_req(tiles, req_id, budget_ms, region_key)
                elif role == "voice":
                    for k in ("asrBackend", "useSileroVad", "vadThreshold", "vadMinSpeechMs", "vadMinSilenceMs", "vadMaxSpeechS", "vadSpeechPadMs", "rollingPrompt", "langLock", "incrementalPreview", "streamingPrefix", "streamingMode", "streamingStepMs", "streamingMinSpeechMs", "streamingMaxPartials"):
                        if k in msg:
                            asr_opts[k] = msg[k]
                    msg_sess = str(msg.get("session", voice_session.session_id))
                    if msg_sess and voice_session.session_id and msg_sess != voice_session.session_id:
                        reset_voice_state(msg_sess)
                    elif msg_sess and not voice_session.session_id:
                        voice_session.session_id = msg_sess

                    if op == "pcm" or ("pcm" in msg and "audio" not in msg):
                        try:
                            raw_pcm = base64.b64decode(str(msg["pcm"]), validate=True)
                        except Exception:
                            write_frame_sock(conn, send_lock, {"error": "invalid_pcm_base64", "session": voice_session.session_id})
                            continue
                        if len(raw_pcm) < 32 or len(raw_pcm) > 128000 or len(raw_pcm) % 2 != 0:
                            write_frame_sock(conn, send_lock, {"error": "invalid_pcm_length", "session": voice_session.session_id})
                            continue
                        pcm_f32 = np.frombuffer(raw_pcm, dtype="<i2").astype(np.float32) / 32768.0
                        hub.voice_pcm_frames += 1
                        cur_epoch = voice_session.current_epoch()
                        cur_sess = voice_session.session_id
                        trace_id = str(msg.get("traceId") or "")
                        lang = str(msg.get("lang") or "auto")
                        if vad is not None:
                            emitted = vad.push(pcm_f32)
                            if not emitted:
                                write_frame_sock(conn, send_lock, {"queued": True, "session": cur_sess, "seq": msg.get("seq", 0)})
                            for ev in emitted:
                                hub.voice_vad_events += 1
                                s_start = int(ev.get("onset_ms", 0.0) * 16.0)
                                s_end = int(ev.get("emit_audio_ms", 0.0) * 16.0)
                                submit_asr_async(
                                    ev["audio"], cur_epoch, cur_sess, lang, ev["type"] in ("preview", "partial"),
                                    trace_id, ev.get("emit_audio_ms"),
                                    sample_start=s_start, sample_end=s_end, seq_end=msg.get("seq", 0),
                                    onset_ms=ev.get("onset_ms"), speech_end_ms=ev.get("speech_end_ms"),
                                    had_overlap=bool(ev.get("had_overlap")),
                                    utterance_id=ev.get("utterance_id"),
                                    preview_rev=ev.get("preview_rev"),
                                    preview_revs=ev.get("preview_revs"),
                                    emit_wall_ms=ev.get("emit_wall_ms"),
                                )
                        else:
 # Mock mode or disabled VAD direct chunking check
                            if mock_models:
                                if hub.voice_pcm_frames % 5 == 0:
                                    hub.voice_vad_events += 1
                                    run_asr_and_reply(pcm_f32, cur_epoch, cur_sess, lang, False, trace_id, None, sample_start=msg.get("sampleStart"), sample_end=msg.get("sampleEnd"), seq_end=msg.get("seq", 0))
                                else:
                                    write_frame_sock(conn, send_lock, {"queued": True, "session": cur_sess, "seq": msg.get("seq", 0)})
                            else:
                                submit_asr_async(pcm_f32, cur_epoch, cur_sess, lang, False, trace_id, None, sample_start=msg.get("sampleStart"), sample_end=msg.get("sampleEnd"), seq_end=msg.get("seq", 0))
                    elif op == "flush":
                        if vad is not None:
                            cur_epoch = voice_session.current_epoch()
                            cur_sess = voice_session.session_id
                            for ev in vad.flush():
                                hub.voice_vad_events += 1
                                s_start = int(ev.get("onset_ms", 0.0) * 16.0)
                                s_end = int(ev.get("emit_audio_ms", 0.0) * 16.0)
                                submit_asr_async(
                                    ev["audio"], cur_epoch, cur_sess, str(msg.get("lang") or "auto"), False,
                                    str(msg.get("traceId") or ""), ev.get("emit_audio_ms"),
                                    sample_start=s_start, sample_end=s_end,
                                    onset_ms=ev.get("onset_ms"), speech_end_ms=ev.get("speech_end_ms"),
                                    utterance_id=ev.get("utterance_id"),
                                    preview_revs=ev.get("preview_revs"),
                                    emit_wall_ms=ev.get("emit_wall_ms"),
                                )
                        write_frame_sock(conn, send_lock, {"resetAck": True, "flushed": True, "session": voice_session.session_id})
                    elif "audio" in msg:
                        try:
                            raw_a = base64.b64decode(str(msg["audio"]), validate=True)
                        except Exception:
                            write_frame_sock(conn, send_lock, {"error": "invalid_audio_base64", "session": voice_session.session_id})
                            continue
                        if len(raw_a) < 3200 or len(raw_a) > 384000 or len(raw_a) % 2 != 0:
                            write_frame_sock(conn, send_lock, {"error": "invalid_audio_length", "session": voice_session.session_id})
                            continue
                        pcm_f32 = np.frombuffer(raw_a, dtype="<i2").astype(np.float32) / 32768.0
                        run_asr_and_reply(pcm_f32, voice_session.current_epoch(), voice_session.session_id, str(msg.get("lang") or "auto"), False, str(msg.get("traceId") or ""), None)
                    else:
                        write_frame_sock(conn, send_lock, {"error": "unknown_voice_message", "session": voice_session.session_id})
                else:
                    write_frame_sock(conn, send_lock, {"error": "unknown_role_or_op", "op": op})
        except Exception as exc:
            write_frame_sock(conn, send_lock, {"error": f"daemon_exception:{type(exc).__name__}"})
        finally:
            try:
                hub.mt_scheduler.cancel_conn(conn_id)
            except Exception:
                pass
            if asr_pool is not None:
                try:
                    asr_pool.shutdown(wait=False, cancel_futures=True)
                except Exception:
                    pass
                with asr_pending_lock:
                    asr_pending_reg_ids.clear()
                    for fid, fut in list(asr_queued_futures.items()):
                        if fid not in asr_claimed_ids and fut.cancelled():
                            asr_queued_futures.pop(fid, None)
                            if fid in asr_queued_ids:
                                asr_queued_ids.remove(fid)
                            asr_dropped_items.discard(fid)
                            asr_pending_count = max(0, asr_pending_count - 1)
                        elif fut.done():
                            asr_queued_futures.pop(fid, None)
            if live_pool is not None:
                try:
                    live_pool.shutdown(wait=False, cancel_futures=True)
                except Exception:
                    pass
            if counted:
                hub.dec_conn(client_type)
            try:
                conn.close()
            except OSError:
                pass

    try:
        while not stop_event.is_set():
            try:
                conn, _ = srv.accept()
            except socket.timeout:
                hub.check_tiered_idle_unload()
                if hub.get_active_conns() == 0 and (time.monotonic() - hub.last_activity) > idle_timeout_s:
                    break
                continue
            threading.Thread(target=handle_client, args=(conn,), daemon=True).start()
    finally:
        with asr_admit_lock:
            shutdown_initiated = True
            stop_event.set()
            hub.close_asr_gate()
        try:
            if ep_path.exists():
                cur = json.loads(ep_path.read_text(encoding="utf-8"))
                if cur.get("pid") == os.getpid():
                    ep_path.unlink(missing_ok=True)
        except Exception:
            pass
        try:
            srv.close()
        except OSError:
            pass
        shutdown_status = hub.shutdown()
        if not shutdown_status.get("ok"):
            print(json.dumps({"event": "daemon_shutdown_incomplete", **shutdown_status}, ensure_ascii=False), file=sys.stderr, flush=True)
        try:
            lease.seek(0)
            msvcrt.locking(lease.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
        lease.close()


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description="Dragon Lab shared Native Messaging daemon")
    parser.add_argument("--serve", action="store_true", help="Run shared single-instance loopback daemon")
    parser.add_argument("--mock-models", action="store_true", help="Use deterministic mock models for fast protocol tests ONLY")
    parser.add_argument("--idle-timeout", type=float, default=120.0)
    cli_args = parser.parse_args()
    if cli_args.serve:
        serve_daemon(mock_models=cli_args.mock_models, idle_timeout_s=cli_args.idle_timeout)
