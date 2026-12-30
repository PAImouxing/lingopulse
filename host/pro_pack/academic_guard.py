#!/usr/bin/env python3
r"""Route C Academic Span Protector & In-Memory Document Session Glossary.

Implements P0-1 & P0-3:
  - Prioritized deterministic scanner (NEVER naive `$...$` sweep):
    1) Display math `$$...$$`, `\[...\]`, `\(...\)` (unclosed delimiters never swallow text)
    2) Strict inline LaTeX `$...$` with anti-currency rules (`$12 and $25`, `$750M`, `\$5` ignored;
       pure-number `$5$` preserved untouched + flagged as ambiguous)
    3) Academic citations `[12]`, `[3, 5-7]` (never touching `[[0]]`)
    4) Figure/Table/Eq references `Fig. 3`, `Table 2`, `Eq. (4)`
    5) Complexity & stat expressions `O(n log n)`, `p < 0.01`, `α = 0.05`
  - Shares unified pure-digit `[[k]]` PlaceholderArena.
  - In-memory DocumentSessionGlossary: tracks first-mention `Full Term (ACR)` definitions,
    bumps `revision` for cache invalidation, and NEVER silently overwrites conflicting acronyms.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from pro_knowledge import PlaceholderArena, PlaceholderEntry

# Display/delimited math regexes (single-line or bounded; no catastrophic backtracking)
DISPLAY_DOLLAR_RE = re.compile(r"(?<!\\)\$\$(.+?)(?<!\\)\$\$", flags=re.DOTALL)
BRACKET_MATH_RE = re.compile(r"(?<!\\)\\\[(.+?)(?<!\\)\\\]", flags=re.DOTALL)
PAREN_MATH_RE = re.compile(r"(?<!\\)\\\((.+?)(?<!\\)\\\)")

# Academic refs, citations, complexity, and statistics
CITATION_RE = re.compile(r"(?<!\[)\[\d+(?:\s*[-–]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-–]\s*\d+)?)*\](?!\])")
FIG_EQ_REF_RE = re.compile(
    r"\b(?:Fig\.|Figs\.|Figure|Table|Eq\.|Eqs\.|Sec\.|Section|Alg\.|Algorithm)\s*"
    r"(?:\(\d+[A-Za-z]?\)|\d+(?:\.\d+)?[A-Za-z]?)"
)
BIG_O_RE = re.compile(r"\bO\([^()\n]{1,36}\)")
STAT_EXPR_RE = re.compile(
    r"(?<![A-Za-z0-9_])(?:p|α|alpha|β|beta|r|R\^2|F1|τ|tau)\s*(?:<=|>=|≤|≥|<|>|=)\s*-?\d+(?:\.\d+)?(?:e-?\d+)?%?"
)

# Math signal check inside single $...$
MATH_SIGNAL_RE = re.compile(r"[\\^_+=<>*/{}()|]|(?:\b(?:sin|cos|log|exp|min|max|arg|sum|inf|sup)\b)")
PURE_NUMBER_RE = re.compile(r"^\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[kKmMbB%]?\s*$")
SINGLE_VAR_RE = re.compile(r"^[A-Za-zα-ωΑ-Ω](?:_[A-Za-z0-9{}]+|\^[A-Za-z0-9{}]+)?$")

# First-mention acronym extraction: anchor on `(ACR)` and walk left to exact expansion
ACRONYM_TOKEN_RE = re.compile(r"\(([A-Z][A-Z0-9\-]{1,9})\)")
MINOR_ACR_WORDS = frozenset({"of", "for", "and", "in", "the", "to", "with", "on", "by", "a", "an"})


@dataclass
class AcademicProtectionResult:
    protected_text: str
    entries: list[PlaceholderEntry] = field(default_factory=list)
    ambiguity_flags: list[str] = field(default_factory=list)


def _scan_inline_dollar_spans(
    text: str,
    occupied: list[tuple[int, int]],
) -> tuple[list[tuple[int, int, str]], list[str]]:
    r"""Scan single `$...$` math spans safely without misclassifying currency like `$12 and $25` or `\$5`."""
    spans: list[tuple[int, int, str]] = []
    ambiguities: list[str] = []

    def _overlaps(s: int, e: int) -> bool:
        return any(not (e <= os_i or s >= oe_i) for os_i, oe_i in occupied)

    # Collect unescaped single `$` positions not inside already-occupied display math
    dollars: list[int] = []
    i = 0
    n = len(text)
    while i < n:
        if text[i] == "\\":
            i += 2
            continue
        if text[i] == "$":
            # Skip $$ (already handled or unclosed display delimiter)
            if i + 1 < n and text[i + 1] == "$":
                i += 2
                continue
            if not _overlaps(i, i + 1):
                dollars.append(i)
        i += 1

    idx = 0
    while idx < len(dollars):
        start = dollars[idx]
        # Currency heuristic at opening `$`: `$12`, `$750M`, `$1.85 billion` followed by space/punct/word,
        # unless immediately closed as `$5$` (which is flagged ambiguous!)
        after_open = text[start + 1:]

        if idx + 1 >= len(dollars):
            # Unclosed trailing `$` — leave untouched (could be currency or unclosed math)
            if not re.match(r"^\d", after_open):
                ambiguities.append(f"unclosed_dollar_at:{start}")
            break

        end_dollar = dollars[idx + 1]
        inner = text[start + 1:end_dollar]

        # Newline or overly long span (>120 chars) means these two `$` are NOT a pair (e.g., two currency mentions)
        if "\n" in inner or len(inner) == 0 or len(inner) > 120:
            idx += 1
            continue

        # Leading/trailing whitespace directly inside `$ ... $` is NOT valid inline LaTeX (common in "$12 and $25")
        if inner[0].isspace() or inner[-1].isspace():
            idx += 1
            continue

        # Pure number `$5$` -> P0-3: ambiguous, keep raw and flag!
        if PURE_NUMBER_RE.match(inner):
            ambiguities.append(f"ambiguous_dollar_span:{text[start:end_dollar + 1]}")
            idx += 2
            continue

        # Currency pair heuristic: e.g. `$12 and $25` -> inner starts with digits + space + English words
        if re.match(r"^\d+(?:,\d{3})*(?:\.\d+)?[kKmMbB]?\s+[A-Za-z]", inner):
            idx += 1
            continue

        # Must look like math: either math operators/LaTeX command OR single variable token
        if MATH_SIGNAL_RE.search(inner) or SINGLE_VAR_RE.match(inner):
            if not _overlaps(start, end_dollar + 1):
                spans.append((start, end_dollar + 1, "LATEX"))
                idx += 2
                continue

        # Not confident inline math -> advance opening pointer by 1 so subsequent real `$x+1$` isn't skipped
        idx += 1

    return spans, ambiguities


def protect_academic_spans(text: str, arena: PlaceholderArena) -> AcademicProtectionResult:
    """Protect LaTeX math, citations, figure/eq refs, and stat expressions via shared pure-digit arena."""
    raw = str(text or "")
    candidates: list[tuple[int, int, str]] = []  # (start, end, kind)
    occupied: list[tuple[int, int]] = []
    ambiguities: list[str] = []

    def _add_regex_matches(pattern: re.Pattern[str], kind: str) -> None:
        for m in pattern.finditer(raw):
            s_i, e_i = m.start(), m.end()
            if any(not (e_i <= os_i or s_i >= oe_i) for os_i, oe_i in occupied):
                continue
            occupied.append((s_i, e_i))
            candidates.append((s_i, e_i, kind))

    # Priority 1: Explicit display/delimited math
    _add_regex_matches(DISPLAY_DOLLAR_RE, "LATEX")
    _add_regex_matches(BRACKET_MATH_RE, "LATEX")
    _add_regex_matches(PAREN_MATH_RE, "LATEX")

    # Priority 2: Safe inline `$...$` math
    inline_spans, inline_amb = _scan_inline_dollar_spans(raw, occupied)
    ambiguities.extend(inline_amb)
    for s_i, e_i, kind in inline_spans:
        if not any(not (e_i <= os_i or s_i >= oe_i) for os_i, oe_i in occupied):
            occupied.append((s_i, e_i))
            candidates.append((s_i, e_i, kind))

    # Priority 3: Citations, Fig/Table/Eq refs, Big-O complexity, Stat expressions
    _add_regex_matches(CITATION_RE, "CITATION")
    _add_regex_matches(FIG_EQ_REF_RE, "REF")
    _add_regex_matches(BIG_O_RE, "STAT")
    _add_regex_matches(STAT_EXPR_RE, "STAT")

    if not candidates:
        return AcademicProtectionResult(protected_text=raw, entries=[], ambiguity_flags=ambiguities)

    candidates.sort(key=lambda x: x[0])
    parts: list[str] = []
    allocated: list[PlaceholderEntry] = []
    cursor = 0
    for s_i, e_i, kind in candidates:
        if s_i < cursor:
            continue
        parts.append(raw[cursor:s_i])
        span_txt = raw[s_i:e_i]
        entry = arena.allocate(
            kind=kind,
            original_span=span_txt,
            replacement_text=span_txt,
        )
        allocated.append(entry)
        parts.append(entry.token)
        cursor = e_i
    parts.append(raw[cursor:])

    return AcademicProtectionResult(
        protected_text="".join(parts),
        entries=allocated,
        ambiguity_flags=ambiguities,
    )


def _extract_exact_expansion(prefix_text: str, acr: str) -> str | None:
    """Walk right-to-left from `(ACR)` to find the exact leading phrase whose initials match `acr`."""
    acr_clean = re.sub(r"[^A-Za-z0-9]", "", acr).upper()
    if len(acr_clean) < 2:
        return None
    # Keep only text after last sentence/clause punctuation
    clause = re.split(r"[,;:.!?()\[\]]", prefix_text)[-1].strip()
    raw_words = [w for w in clause.split() if w]
    if not raw_words:
        return None

    # Split hyphenated sub-tokens while tracking which raw word each token belongs to
    sub_tokens: list[tuple[int, str]] = []
    for wi, w in enumerate(raw_words):
        for part in w.split("-"):
            if part and part[0].isalnum():
                sub_tokens.append((wi, part))

    # Match acr_clean right-to-left across sub_tokens (allowing minor words only in the middle)
    ai = len(acr_clean) - 1
    ti = len(sub_tokens) - 1
    start_word_idx: int | None = None
    while ai >= 0 and ti >= 0:
        wi, tok = sub_tokens[ti]
        if tok[0].upper() == acr_clean[ai]:
            start_word_idx = wi
            ai -= 1
            ti -= 1
        elif ai < len(acr_clean) - 1 and tok.lower() in MINOR_ACR_WORDS:
            ti -= 1
        else:
            return None
    if ai >= 0 or start_word_idx is None:
        return None
    return " ".join(raw_words[start_word_idx:])


@dataclass
class AcronymEntry:
    acronym: str
    expansion: str
    zh_translation: str = ""
    confirmed: bool = False
    conflicted: bool = False
    first_chunk_id: str = ""


class DocumentSessionGlossary:
    """Strictly in-memory per-document acronym & term tracker (P0-2 & P0-3).

    - Never writes to SQLite or cross-document caches.
    - Tracks `revision` so cache keys automatically invalidate upon update.
    - Never silently overwrites conflicting acronym redefinitions; records conflicts explicitly.
    """

    def __init__(self, doc_session_id: str) -> None:
        sid = str(doc_session_id or "").strip()
        if not sid:
            raise ValueError("DocumentSessionGlossary requires non-empty doc_session_id")
        self.doc_session_id = sid
        self.revision: int = 0
        self.acronyms: dict[str, AcronymEntry] = {}
        self.conflicts: list[dict[str, str]] = []

    def observe_source_chunk(self, text: str, *, chunk_id: str = "") -> list[str]:
        """Extract candidate `Full Term (ACR)` pairs from a chunk; return any conflict warnings."""
        warnings: list[str] = []
        raw = str(text or "")
        for m in ACRONYM_TOKEN_RE.finditer(raw):
            acr = m.group(1).strip()
            phrase = _extract_exact_expansion(raw[:m.start()], acr)
            if not phrase:
                continue
            existing = self.acronyms.get(acr)
            if existing is None:
                self.acronyms[acr] = AcronymEntry(
                    acronym=acr,
                    expansion=phrase,
                    first_chunk_id=chunk_id,
                )
                self.revision += 1
            elif existing.expansion.lower() != phrase.lower():
                # P0-3 / P1: Do NOT silently overwrite conflicting definitions; mark conflicted & bump revision!
                existing.conflicted = True
                self.revision += 1
                self.conflicts.append({
                    "acronym": acr,
                    "existing": existing.expansion,
                    "incoming": phrase,
                    "chunk_id": chunk_id,
                })
                warnings.append(f"acronym_redefinition_conflict:{acr}")
        return warnings

    def bind_zh(self, acronym: str, zh_translation: str, *, confirmed: bool = True) -> None:
        acr = str(acronym or "").strip()
        entry = self.acronyms.get(acr)
        if entry is None:
            raise KeyError(f"Unknown session acronym: {acr!r}")
        if entry.zh_translation != zh_translation or entry.confirmed != confirmed:
            entry.zh_translation = zh_translation
            entry.confirmed = confirmed
            self.revision += 1

    def active_glossary_pairs(self, text: str, *, include_unconfirmed: bool = False) -> list[tuple[str, str]]:
        """Return non-conflicted (and by default confirmed-only) pairs relevant to the current chunk."""
        out: list[tuple[str, str]] = []
        for acr, entry in self.acronyms.items():
            if entry.conflicted:
                continue
            if not entry.confirmed and not include_unconfirmed:
                continue
            if not re.search(rf"\b{re.escape(acr)}\b", text):
                continue
            if entry.zh_translation:
                out.append((acr, f"{entry.zh_translation}({acr})"))
            else:
                out.append((acr, acr))
        return out
