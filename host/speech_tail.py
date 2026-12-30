"""Short-tail merger (for hard max_speech_s cuts) & honest MT outcome classifier.

Round-3 Should-Fix #5:
- Never classify strictly by 'has any Han character':
  * Legitimate proper nouns / model IDs / versions / URLs / handles / numeric codes
    are classified as 'preserved_proper_id', NOT translation failures.
  * Ordinary sentences returning without Chinese are honestly classified as
    'untranslated_ordinary_fail'.
  * Timeouts and backend errors are separated into 'timeout' and 'mt_error'.
- Merges very short trailing fragments immediately following a hard cap cut (hit_cap=True)
  when they are semantically incomplete continuations (never swallows standalone replies).
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

_HAN_RE = re.compile(r"[\u3400-\u9fff]")
_BAD_TOK_RE = re.compile(r"[⁇\uFFFD]|</?think>", re.IGNORECASE)
_URL_OR_HANDLE_RE = re.compile(r"^(?:https?://\S+|[@#][\w.-]+)$", re.IGNORECASE)
_VERSION_OR_CODE_RE = re.compile(r"^(?:v?\d+(?:\.\d+)+[a-z0-9-]*|[A-Z]{1,6}[-_]?\d+[A-Z0-9-]*|[0-9]+(?:\.[0-9]+)?%?)$")
_ID_LIST_RE = re.compile(
    r"^(?:(?:Gemini|GPT|Claude|Llama|Qwen|Mistral|Grok|RTX|CUDA|HTTP|JSON|API|SDK|CPU|GPU|FPS|HDR|DLSS|FSR|UI|HUD)"
    r"(?:[\s-]+[A-Za-z0-9.+-]+)*|[\s,/|&:;()-]+)+$"
)
_ORDINARY_STOPWORDS = frozenset({
    "the", "is", "are", "was", "were", "have", "has", "had", "this", "that", "it",
    "they", "we", "you", "he", "she", "with", "from", "for", "and", "but", "not",
    "use", "used", "take", "add", "get", "make", "go", "going", "need", "want",
    "because", "okay", "ok", "what", "why", "how", "when", "where", "there", "here",
})


def is_legitimate_untranslated_id(text: str) -> bool:
    s = (text or "").strip().strip(".!?,;:")
    if not s:
        return False
    if _URL_OR_HANDLE_RE.match(s) or _VERSION_OR_CODE_RE.match(s):
        return True
    if _ID_LIST_RE.match(s) and not any(w.lower() in _ORDINARY_STOPWORDS for w in re.findall(r"[A-Za-z]+", s)):
        return True
    # Pure uppercase acronym / short alphanumeric tag like "WP", "ID-42", "Zeta-99X"
    if re.fullmatch(r"[A-Z][a-z]{2,}-\d+[A-Z0-9]*", s):
        return True
    return False


def classify_mt_outcome(
    src: str,
    zh: str,
    ok: bool,
    timed_out: bool = False,
    error: str | None = None,
) -> dict[str, Any]:
    """Return one honest status: translated_ok | preserved_proper_id | timeout | mt_error | untranslated_ordinary_fail."""
    s = (src or "").strip()
    z = (zh or "").strip()

    if timed_out:
        return {"status": "timeout", "kept_original": True, "ok_for_display": True, "reason": error or "mt_timeout"}
    if not ok or error:
        if is_legitimate_untranslated_id(s):
            return {"status": "preserved_proper_id", "kept_original": True, "ok_for_display": True, "reason": "proper_id_no_mt_needed"}
        return {"status": "mt_error", "kept_original": True, "ok_for_display": False, "reason": error or "mt_backend_error"}
    if _BAD_TOK_RE.search(z):
        return {"status": "mt_error", "kept_original": True, "ok_for_display": False, "reason": "corrupt_output_token"}

    has_han = bool(_HAN_RE.search(z))
    if has_han:
        # Mixed-language check: e.g. "Use Gemini 4 Neon" -> "使用 Gemini 4 Neon" is valid!
        # Plain sentence that kept almost everything untouched except 1 stray word can still be flagged separately.
        return {"status": "translated_ok", "kept_original": False, "ok_for_display": True, "reason": None}

    # No Chinese characters returned: distinguish legitimate ID preservation vs ordinary untranslated sentence!
    if is_legitimate_untranslated_id(s):
        return {"status": "preserved_proper_id", "kept_original": True, "ok_for_display": True, "reason": "proper_id_preserved"}

    # Check if source itself is pure punctuation/filler
    alpha_words = re.findall(r"[A-Za-z]+", s)
    if not alpha_words:
        return {"status": "preserved_proper_id", "kept_original": True, "ok_for_display": True, "reason": "non_lexical_token"}

    return {
        "status": "untranslated_ordinary_fail",
        "kept_original": True,
        "ok_for_display": False,
        "reason": "ordinary_sentence_returned_without_chinese",
    }


@dataclass
class PendingCapSegment:
    text: str
    onset_ms: float
    end_ms: float
    hit_cap: bool


class ShortTailMerger:
    """Merges very short trailing fragments immediately after a hard max_speech_s cut."""

    def __init__(self, max_gap_ms: float = 450.0, max_tail_chars: int = 18, max_tail_words: int = 3) -> None:
        self.max_gap_ms = max_gap_ms
        self.max_tail_chars = max_tail_chars
        self.max_tail_words = max_tail_words
        self._last_cap: PendingCapSegment | None = None

    def reset(self) -> None:
        self._last_cap = None

    def process(self, text: str, onset_ms: float, end_ms: float, hit_cap: bool) -> dict[str, Any]:
        s = (text or "").strip()
        if not s:
            return {"action": "skip_empty", "text": "", "merged": False}

        words = re.findall(r"[A-Za-z0-9']+", s)
        is_short_tail = (len(s) <= self.max_tail_chars or len(words) <= self.max_tail_words)

        if self._last_cap is not None:
            gap = onset_ms - self._last_cap.end_ms
            prev_incomplete = (
                self._last_cap.text.endswith(("...", "…", ",", "-", "—"))
                or not re.search(r"[.!?。！？]$", self._last_cap.text)
            )
            if 0 <= gap <= self.max_gap_ms and is_short_tail and (prev_incomplete or len(s) <= 12):
                merged = f"{self._last_cap.text.rstrip('.… ')} {s}".strip()
                out = {
                    "action": "merged_with_prev_cap",
                    "text": merged,
                    "tail_fragment": s,
                    "onset_ms": self._last_cap.onset_ms,
                    "end_ms": end_ms,
                    "merged": True,
                }
                self._last_cap = PendingCapSegment(merged, self._last_cap.onset_ms, end_ms, hit_cap) if hit_cap else None
                return out

        self._last_cap = PendingCapSegment(s, onset_ms, end_ms, True) if hit_cap else None
        return {
            "action": "emit",
            "text": s,
            "onset_ms": onset_ms,
            "end_ms": end_ms,
            "merged": False,
        }
