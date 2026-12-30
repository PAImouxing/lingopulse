#!/usr/bin/env python3
"""Route C Unified Pure-Digit Placeholder Arena & Versioned Read-Only SQLite Knowledge Pack.

Implements:
  - P0-1: Unified pure-digit `[[0]]` placeholder protocol; strict `allow_direct: bool = False`
    (rejects non-bool truthy strings); `lock_eligible`/`direct_eligible` enforcement; v1/v2
    split pack identity verification with frozen immutable views.
  - P0-4 / P1-5: Delegates v2 license & scratch policy to `pro_pack_policy_paths.validate_v2_license_policy`
    via validated `DevUnapprovedShadowContext` (zero bare boolean bypass); non-circular `db_sha256`;
    strict `b-[0-9a-f]{16}` pack_version bound to `build_config_sha256[:16]`.
  - P1-11: Provably linear-time keyword/phrase regex grammar (rejects ALL non-whitespace `*`/`+`/`{...}`
    quantifiers so adjacent overlapping atoms like `a+a+` or `\\w+\\w+` cannot backtrack); Unicode-safe
    `normalize_surface_with_map(..., lower=...)` preserving exact original span mapping even under
    length-expanding case folding (e.g. `İ` -> `i\\u0307`).
"""
from __future__ import annotations

import json
import re
import sqlite3
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from types import MappingProxyType
from typing import Any, Mapping

from pro_pack_policy_paths import (
    DevUnapprovedShadowContext,
    MAX_MANIFEST_BYTES,
    MAX_SQLITE_BYTES,
    PROFILE_TO_SCOPE_TYPE,
    V2_PACK_VERSION_RE,
    parse_strict_json_bytes,
    read_regular_file_bounded,
    verify_approved_pack_for_mode,
)
from pro_policy import ScopeKey, sha256_file

PLACEHOLDER_RE = re.compile(r"\[\[(\d+)\]\]")
MALFORMED_PLACEHOLDER_RE = re.compile(
    r"(?:\[\s*\[\s*\d+\s*\]\s*\](?<!\]\]))"
    r"|(?:\[\[\s+\d+\s*\]\])"
    r"|(?:\[\[\d+\s+\]\])"
    r"|(?:\[\[\s*\d+\s*\](?!\]))"
    r"|(?<!\[)\[\d+\]\]"
    r"|(?:\[\[[A-Za-z]+\d+\]\])"
)

MAX_SAFE_REGEX_LEN = 256
MAX_SAFE_REGEX_BRANCH_PRODUCT = 16
MAX_PACK_REGEX_RULES = 2000
MAX_EVIDENCE_CHARS = 4512
NORMALIZER_VERSION = "v1"

V1_IDENTITY_STR_FIELDS = (
    "pack_version",
    "source_type",
    "license_status",
)
V2_IDENTITY_STR_FIELDS = (
    "pack_version",
    "source_type",
    "game_id",
    "patch_version",
    "src_lang",
    "tgt_lang",
    "overlay_sha256",
    "build_config_sha256",
    "normalizer_version",
    "importer_version",
    "license_status",
    "required_attribution",
)
V2_IDENTITY_BOOL_FIELDS = (
    "application_use_approved",
    "redistribution_allowed",
)


def _freeze_value(val: Any) -> Any:
    if isinstance(val, dict):
        return MappingProxyType({k: _freeze_value(v) for k, v in val.items()})
    if isinstance(val, list):
        return tuple(_freeze_value(v) for v in val)
    return val


def normalize_surface_with_map(text: str, *, lower: bool = False) -> tuple[str, list[int], list[int]]:
    """Canonical Unicode-safe surface normalizer returning (normalized_text, orig_starts, orig_ends).

    - Collapses consecutive whitespace runs into a single ASCII space.
    - Normalizes spaces around interpunct `·` (`\\s*·\\s*` -> `·`) without deleting `·`.
    - When `lower=True`, expands each codepoint via `.lower()` while assigning the original
      character's [orig_start, orig_end) span to EVERY expanded output codepoint (prevents
      `IndexError` or offset drift on Unicode case-folding expansion such as `İ` -> `i\\u0307`).
    """
    s = str(text or "")
    n = len(s)
    out_chars: list[str] = []
    starts: list[int] = []
    ends: list[int] = []

    def _emit(ch_seq: str, s_idx: int, e_idx: int) -> None:
        seq = ch_seq.lower() if lower else ch_seq
        for c in seq:
            out_chars.append(c)
            starts.append(s_idx)
            ends.append(e_idx)

    i = 0
    while i < n:
        ch = s[i]
        if ch.isspace():
            ws_start = i
            while i < n and s[i].isspace():
                i += 1
            if i < n and s[i] == "·":
                i += 1
                while i < n and s[i].isspace():
                    i += 1
                _emit("·", ws_start, i)
            elif out_chars and out_chars[-1] == "·":
                ends[-1] = i
            else:
                _emit(" ", ws_start, i)
        elif ch == "·":
            dot_start = i
            i += 1
            while i < n and s[i].isspace():
                i += 1
            _emit("·", dot_start, i)
        else:
            _emit(ch, i, i + 1)
            i += 1
    return "".join(out_chars), starts, ends


def normalize_term(text: str) -> str:
    norm, _, _ = normalize_surface_with_map(str(text or "").strip(), lower=True)
    return norm


_WS_CODEPOINTS: tuple[int, ...] = (
    0x09, 0x0A, 0x0B, 0x0C, 0x0D,
    0x1C, 0x1D, 0x1E, 0x1F, 0x20,
    0x85, 0xA0, 0x1680,
    0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A,
    0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
)
_SAFE_CHARCLASS_ESCAPES: frozenset[str] = frozenset({
    "\\", "-", "]", "[", ".", "'", '"', "/", "^", "$", "(", ")", "+", "?", "*", "{", "}", "|",
    "w", "d", "S",
})
_AMBIGUOUS_OR_WS_ESCAPES: frozenset[str] = frozenset({
    "W", "D", "t", "n", "r", "f", "v", "x", "u", "U", "N", "0",
})


def _charclass_range_hits_whitespace(lo_cp: int, hi_cp: int) -> bool:
    if lo_cp > hi_cp:
        return True
    return any(lo_cp <= cp <= hi_cp for cp in _WS_CODEPOINTS)


def validate_safe_regex(pattern: str) -> re.Pattern[str]:
    """Validate and compile a regex within a strictly provable O(N) keyword/phrase grammar (P1-11 #10).

    Allowed constructs ONLY:
      - Plain literal characters, anchors (`^`, `$`), word boundaries (`\\b`), and simple escaped
        literals (`\\.`, `\\-`, `\\'`, `\\/`, etc.)
      - Single non-quantified, non-negated character classes `[...]` guaranteed to exclude all whitespace
      - Single whitespace separator `\\s+` (strictly NO adjacent/overlapping `\\s+\\s+`, NO `\\s*`,
        NO optional-group skip bridging two `\\s+`, NO whitespace/ambiguous escapes)
      - Flat non-capturing alternation groups `(?:word1|word2|...)` (zero nested groups, zero empty branches,
        zero quantifiers; total branch product across all alternation and optional groups <= 16)
      - At most ONE optional fixed literal phrase group `(?:<non-empty-word>\\s+)?` per pattern
        (strictly NO `?` on individual atoms like `a?a?a?b`, NO `*`, NO unescaped `{` such as `a{,8}` / `a{1,5}`,
        NO `.` wildcard, NO backreferences, NO lookarounds).
      - No unanchored leading `\\s` (every path must consume a non-whitespace atom or start with `^`/`\\A`
        before any `\\s`, preventing O(N^2) `.search()` rescans over whitespace runs).
    Because `*`, `{...}`, atom-level `?`, empty branches, adjacent/bridged `\\s+`, and unanchored leading
    `\\s` are all banned and total branch combinations are bounded by `MAX_SAFE_REGEX_BRANCH_PRODUCT` (16),
    matching and unanchored searching are provably O(N).
    """
    if type(pattern) is not str:
        raise ValueError("unsafe_regex_non_str")
    if len(pattern) > MAX_SAFE_REGEX_LEN:
        raise ValueError(f"unsafe_regex_too_long:{len(pattern)}")
    if not pattern:
        raise ValueError("unsafe_regex_empty")

    n = len(pattern)
    i = 0
    in_charclass = False
    cc_first = False
    cc_prev_cp: int | None = None
    cc_pending_range = False
    in_group = False
    group_has_alt = False
    group_has_non_ws = False
    group_starts_with_ws = False
    group_first_atom = True
    group_prev_ws_plus = False
    group_any_branch_ends_with_ws_plus = False
    group_branch_has_token = False
    group_branch_count = 1
    group_entry_seen_non_ws = False
    group_all_branches_seen_non_ws = True
    optional_group_count = 0
    alt_branch_product = 1
    # Track last atom: "none" | "ws_single" | "ws_plus" | "non_ws" | "group"
    last_atom = "none"
    # Conservative over-approximation: True iff any execution path can reach here right after `\s+`
    # (ignoring zero-width boundaries, literal whitespace, and skipped optional groups).
    prev_was_ws_plus = False
    # Conservative under-approximation: True iff EVERY path reaching here either anchored at string start
    # (`^`/`\A`, no MULTILINE) or already consumed at least one guaranteed non-whitespace atom.
    seen_non_ws = False

    while i < n:
        ch = pattern[i]
        if in_charclass:
            if ch == "\\":
                if i + 1 >= n:
                    raise ValueError("unsafe_regex_trailing_escape")
                nxt = pattern[i + 1]
                if nxt.isdigit() and nxt != "0":
                    raise ValueError("unsafe_regex_backreference")
                if nxt not in _SAFE_CHARCLASS_ESCAPES:
                    raise ValueError("unsafe_regex_charclass_ws_or_ambiguous_escape")
                if cc_pending_range or nxt in ("w", "d", "S"):
                    if cc_pending_range:
                        raise ValueError("unsafe_regex_charclass_invalid_range")
                    cc_prev_cp = None
                else:
                    nxt_cp = ord(nxt)
                    if nxt.isspace():
                        raise ValueError("unsafe_regex_charclass_whitespace")
                    cc_prev_cp = nxt_cp
                cc_first = False
                i += 2
                continue
            if ch == "]" and not cc_first:
                if cc_pending_range:
                    # Trailing `-` inside `[a-]` is a literal non-ws hyphen
                    cc_pending_range = False
                in_charclass = False
                cc_prev_cp = None
                if in_group:
                    group_has_non_ws = True
                    group_first_atom = False
                    group_branch_has_token = True
                last_atom = "non_ws"
                prev_was_ws_plus = False
                seen_non_ws = True
                i += 1
                continue
            if ch.isspace():
                raise ValueError("unsafe_regex_charclass_whitespace")
            if ch == "-" and not cc_first and cc_prev_cp is not None and not cc_pending_range:
                cc_pending_range = True
                i += 1
                continue
            ch_cp = ord(ch)
            if cc_pending_range:
                assert cc_prev_cp is not None
                if _charclass_range_hits_whitespace(cc_prev_cp, ch_cp):
                    raise ValueError("unsafe_regex_charclass_whitespace_range")
                cc_pending_range = False
                cc_prev_cp = None
            else:
                cc_prev_cp = ch_cp
            cc_first = False
            i += 1
            continue

        if ch == "\\":
            if i + 1 >= n:
                raise ValueError("unsafe_regex_trailing_escape")
            nxt = pattern[i + 1]
            if nxt.isdigit() and nxt != "0":
                raise ValueError("unsafe_regex_backreference")
            if nxt in _AMBIGUOUS_OR_WS_ESCAPES or nxt.isspace():
                raise ValueError("unsafe_regex_ambiguous_or_ws_escape")
            if nxt == "s":
                if not seen_non_ws:
                    raise ValueError("unsafe_regex_unanchored_leading_ws")
                if prev_was_ws_plus:
                    raise ValueError("unsafe_regex_adjacent_ws_repetition")
                if in_group:
                    if group_first_atom:
                        group_starts_with_ws = True
                        group_first_atom = False
                    group_branch_has_token = True
                last_atom = "ws_single"
            elif nxt == "A":
                last_atom = "none"
                seen_non_ws = True
            elif nxt in ("b", "Z", "B"):
                last_atom = "none"
            else:
                if in_group:
                    group_has_non_ws = True
                    group_first_atom = False
                    group_branch_has_token = True
                last_atom = "non_ws"
                prev_was_ws_plus = False
                seen_non_ws = True
            i += 2
            continue

        if ch == "[":
            in_charclass = True
            cc_first = True
            cc_prev_cp = None
            cc_pending_range = False
            i += 1
            if i < n and pattern[i] == "^":
                raise ValueError("unsafe_regex_negated_charclass")
            continue

        if ch in (".", "*", "{", "}"):
            raise ValueError("unsafe_regex_forbidden_metachar")

        if ch == "(":
            if in_group:
                raise ValueError("unsafe_regex_nested_group")
            if pattern[i : i + 3] != "(?:":
                raise ValueError("unsafe_regex_special_or_capturing_group")
            in_group = True
            group_has_alt = False
            group_has_non_ws = False
            group_starts_with_ws = False
            group_first_atom = True
            group_prev_ws_plus = prev_was_ws_plus
            group_any_branch_ends_with_ws_plus = False
            group_branch_has_token = False
            group_branch_count = 1
            group_entry_seen_non_ws = seen_non_ws
            group_all_branches_seen_non_ws = True
            last_atom = "none"
            i += 3
            continue

        if ch == "|":
            if not in_group:
                raise ValueError("unsafe_regex_top_level_alt")
            if not group_branch_has_token:
                raise ValueError("unsafe_regex_empty_branch")
            group_has_alt = True
            if prev_was_ws_plus:
                group_any_branch_ends_with_ws_plus = True
            group_all_branches_seen_non_ws = group_all_branches_seen_non_ws and seen_non_ws
            group_branch_count += 1
            group_branch_has_token = False
            group_first_atom = True
            prev_was_ws_plus = group_prev_ws_plus
            seen_non_ws = group_entry_seen_non_ws
            last_atom = "none"
            i += 1
            continue

        if ch == ")":
            if not in_group:
                raise ValueError("unsafe_regex_unbalanced_paren")
            if not group_branch_has_token:
                raise ValueError("unsafe_regex_empty_branch")
            if prev_was_ws_plus:
                group_any_branch_ends_with_ws_plus = True
            group_all_branches_seen_non_ws = group_all_branches_seen_non_ws and seen_non_ws
            in_group = False
            i += 1
            if i < n and pattern[i] in ("*", "+", "{"):
                raise ValueError("unsafe_regex_group_quantifier")
            is_optional = False
            if i < n and pattern[i] == "?":
                # Allow AT MOST ONE optional non-alternating literal prefix group (must start with non-ws!)
                if group_has_alt or not group_has_non_ws or group_starts_with_ws:
                    raise ValueError("unsafe_regex_invalid_optional_group")
                optional_group_count += 1
                if optional_group_count > 1:
                    raise ValueError("unsafe_regex_too_many_optional_groups")
                is_optional = True
                i += 1
                if i < n and pattern[i] in ("*", "+", "{", "?"):
                    raise ValueError("unsafe_regex_stacked_quantifier")
            branch_factor = 2 if is_optional else group_branch_count
            if branch_factor > 1:
                alt_branch_product *= branch_factor
                if alt_branch_product > MAX_SAFE_REGEX_BRANCH_PRODUCT:
                    raise ValueError("unsafe_regex_too_many_branches")
            last_atom = "group"
            # Preserve pre-group `\s+` state whenever the group can be skipped (`?`),
            # AND carry forward `\s+` if any branch ends with `\s+`.
            prev_was_ws_plus = bool(
                group_any_branch_ends_with_ws_plus
                or (is_optional and group_prev_ws_plus)
            )
            seen_non_ws = group_entry_seen_non_ws if is_optional else group_all_branches_seen_non_ws
            continue

        if ch == "+":
            if last_atom != "ws_single":
                raise ValueError("unsafe_regex_non_ws_repetition")
            last_atom = "ws_plus"
            prev_was_ws_plus = True
            i += 1
            continue

        if ch == "?":
            # Ban ALL atom-level `?` (blocks `a?a?a?a?a?a?b` exponential backtracking completely!)
            raise ValueError("unsafe_regex_atom_optional_forbidden")

        if ch == "^":
            last_atom = "none"
            seen_non_ws = True
            i += 1
            continue

        if ch == "$":
            last_atom = "none"
            i += 1
            continue

        if in_group:
            if not ch.isspace():
                group_has_non_ws = True
            elif group_first_atom:
                group_starts_with_ws = True
            group_first_atom = False
            group_branch_has_token = True
        last_atom = "non_ws"
        if not ch.isspace():
            prev_was_ws_plus = False
            seen_non_ws = True
        i += 1

    if in_charclass or in_group:
        raise ValueError("unsafe_regex_unclosed")

    try:
        return re.compile(pattern, flags=re.IGNORECASE)
    except re.error as exc:
        raise ValueError("unsafe_regex_compile_error") from exc


@dataclass(frozen=True)
class PlaceholderEntry:
    index: int
    token: str
    kind: str  # ENTITY | LATEX | CITATION | REF | STAT | ACRONYM
    original_span: str
    replacement_text: str
    meta: dict[str, Any] = field(default_factory=dict)


class PlaceholderArena:
    """Collision-free pure-digit `[[k]]` allocator & single-pass restorer (P0-1)."""

    def __init__(self, raw_source: str) -> None:
        self.raw_source = str(raw_source or "")
        self.reserved_indices: set[int] = {int(m.group(1)) for m in PLACEHOLDER_RE.finditer(self.raw_source)}
        self.reserved_multiset: Counter[str] = Counter(m.group(0) for m in PLACEHOLDER_RE.finditer(self.raw_source))
        self._next_idx: int = 0
        self.entries: list[PlaceholderEntry] = []
        self._by_token: dict[str, PlaceholderEntry] = {}

    def allocate(
        self,
        *,
        kind: str,
        original_span: str,
        replacement_text: str,
        meta: dict[str, Any] | None = None,
    ) -> PlaceholderEntry:
        while self._next_idx in self.reserved_indices or f"[[{self._next_idx}]]" in self._by_token:
            self._next_idx += 1
        idx = self._next_idx
        self._next_idx += 1
        tok = f"[[{idx}]]"
        entry = PlaceholderEntry(
            index=idx,
            token=tok,
            kind=kind,
            original_span=original_span,
            replacement_text=replacement_text,
            meta=dict(meta or {}),
        )
        self.entries.append(entry)
        self._by_token[tok] = entry
        return entry

    def expected_multiset(self) -> Counter[str]:
        c = Counter(self.reserved_multiset)
        for e in self.entries:
            c[e.token] += 1
        return c

    def validate_before_restore(self, translated_text: str) -> list[str]:
        issues: list[str] = []
        txt = str(translated_text or "")

        for m in MALFORMED_PLACEHOLDER_RE.finditer(txt):
            bad = m.group(0)
            if not PLACEHOLDER_RE.fullmatch(bad):
                issues.append(f"malformed_placeholder:{bad}")

        expected = self.expected_multiset()
        actual = Counter(m.group(0) for m in PLACEHOLDER_RE.finditer(txt))

        for tok, exp_cnt in expected.items():
            act_cnt = actual.get(tok, 0)
            if act_cnt < exp_cnt:
                issues.append(f"missing_placeholder:{tok}(got={act_cnt},exp={exp_cnt})")
            elif act_cnt > exp_cnt:
                issues.append(f"duplicate_placeholder:{tok}(got={act_cnt},exp={exp_cnt})")
        for tok, act_cnt in actual.items():
            if tok not in expected:
                issues.append(f"fabricated_placeholder:{tok}(count={act_cnt})")
        return issues

    def restore_single_pass(
        self,
        translated_text: str,
        *,
        trim_cjk_entity_spaces: bool = False,
    ) -> tuple[str, list[str]]:
        """Validate full placeholder multiset, then perform ONE non-recursive replacement pass."""
        issues = self.validate_before_restore(translated_text)
        if issues:
            return translated_text, issues

        if not self.entries:
            return translated_text, []

        if not trim_cjk_entity_spaces:
            def _sub(match: re.Match[str]) -> str:
                tok = match.group(0)
                entry = self._by_token.get(tok)
                if entry is None:
                    return tok
                return entry.replacement_text

            restored = PLACEHOLDER_RE.sub(_sub, translated_text)
            expected_repl = Counter(e.replacement_text for e in self.entries if e.replacement_text)
            for rep, exp_cnt in expected_repl.items():
                if restored.count(rep) < exp_cnt:
                    issues.append(f"post_restore_missing_span:{rep}")
            return restored, issues

        # P1-03: trim spurious ASCII horizontal spaces introduced around restored CJK ENTITY placeholders
        # without ever touching English/code/URL/version/math/newline/reserved-placeholder boundaries.
        cjk_re = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
        zh_adj_re = re.compile(r"[\u3400-\u9fff\uf900-\ufaff，。！？；：、（）【】《》「」『』“”‘’]")
        left_trim_re = re.compile(r"([\u3400-\u9fff\uf900-\ufaff，。！？；：、（）【】《》「」『』“”‘’])[ \t]+$")
        right_trim_re = re.compile(r"^[ \t]+(?=[\u3400-\u9fff\uf900-\ufaff，。！？；：、（）【】《》「」『』“”‘’])")

        out_parts: list[str] = []
        cursor = 0
        for m in PLACEHOLDER_RE.finditer(translated_text):
            tok = m.group(0)
            entry = self._by_token.get(tok)
            seg = translated_text[cursor:m.start()]
            if seg:
                out_parts.append(seg)
            if entry is None:
                out_parts.append(tok)
                cursor = m.end()
                continue
            rep = entry.replacement_text
            if entry.kind == "ENTITY" and rep:
                if cjk_re.match(rep[0]) and out_parts:
                    joined_tail = out_parts[-1]
                    if left_trim_re.search(joined_tail):
                        out_parts[-1] = left_trim_re.sub(r"\1", joined_tail)
                    elif joined_tail.strip(" \t") == "" and len(out_parts) >= 2 and out_parts[-2] and zh_adj_re.match(out_parts[-2][-1]):
                        out_parts.pop()
                out_parts.append(rep)
                next_pos = m.end()
                if cjk_re.match(rep[-1]):
                    rm = right_trim_re.match(translated_text[next_pos:])
                    if rm is not None:
                        next_pos += rm.end()
                cursor = next_pos
            else:
                out_parts.append(rep)
                cursor = m.end()
        if cursor < len(translated_text):
            out_parts.append(translated_text[cursor:])
        restored = "".join(out_parts)

        expected_repl = Counter(e.replacement_text for e in self.entries if e.replacement_text)
        for rep, exp_cnt in expected_repl.items():
            if restored.count(rep) < exp_cnt:
                issues.append(f"post_restore_missing_span:{rep}")
        return restored, issues


def _is_latin_word_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch == "_")


def _has_latin_boundaries(text: str, start: int, end: int) -> bool:
    span = text[start:end]
    if not span:
        return False
    if _is_latin_word_char(span[0]) and start > 0 and _is_latin_word_char(text[start - 1]):
        return False
    if _is_latin_word_char(span[-1]) and end < len(text) and _is_latin_word_char(text[end]):
        return False
    return True


def _check_entity_morphology_boundary(text: str, start: int, end: int, matched_surface: str) -> str | None:
    """P0-3: Detect possessive ('s) or hyphen compound boundaries where blind locking hurts grammar."""
    _ = (start, matched_surface)
    tail = text[end:]
    if re.match(r"^(?:'s|’s)\b", tail, flags=re.IGNORECASE):
        return "downgraded_possessive_boundary"
    if re.match(r"^-[A-Za-z]", tail):
        return "downgraded_hyphen_compound"
    return None


@dataclass(frozen=True)
class MatchedTerm:
    term_id: str
    src_surface: str
    canonical_src: str
    tgt_text: str
    start: int
    end: int
    category: str
    lock_eligible: bool
    lock_action: str  # "lock" | "glossary_only"
    downgrade_reason: str = ""
    ambiguity_status: str = "ok"


@dataclass
class KnowledgeMatchPlan:
    matched_terms: list[MatchedTerm] = field(default_factory=list)
    vetoed_terms: list[dict[str, str]] = field(default_factory=list)
    direct_hit_zh: str | None = None
    direct_hit_eligible: bool = False
    direct_hit_executed: bool = False
    surface_match_count: int = 0
    context_veto_count: int = 0
    lock_eligible_count: int = 0
    pack_sha256: str = ""


@dataclass(frozen=True)
class _CompiledCounterExample:
    mode: str  # "substr" | "regex"
    substr_lower: str
    regex: re.Pattern[str] | None
    reason: str


@dataclass(frozen=True)
class _CompiledSurface:
    raw_surface: str
    norm_surface: str
    norm_lower: str


@dataclass(frozen=True)
class _CompiledTerm:
    term_id: str
    src_text: str
    tgt_text: str
    category: str
    lock_eligible: bool
    direct_eligible: bool
    ambiguity_status: str
    case_sensitive: bool
    req_ctx_regex: re.Pattern[str] | None
    surfaces: tuple[_CompiledSurface, ...]
    counter_examples: tuple[_CompiledCounterExample, ...]


def init_knowledge_schema(conn: sqlite3.Connection, *, schema_version: int = 2) -> None:
    if schema_version == 1:
        terms_ddl = """
        CREATE TABLE IF NOT EXISTS terms (
            term_id TEXT PRIMARY KEY,
            scope_type TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            patch_version TEXT NOT NULL,
            src_lang TEXT NOT NULL,
            tgt_lang TEXT NOT NULL,
            src_text TEXT NOT NULL,
            src_norm TEXT NOT NULL,
            tgt_text TEXT NOT NULL,
            aliases_json TEXT NOT NULL DEFAULT '[]',
            category TEXT NOT NULL DEFAULT 'term',
            lock_eligible INTEGER NOT NULL DEFAULT 1,
            case_sensitive INTEGER NOT NULL DEFAULT 0,
            require_context_regex TEXT NOT NULL DEFAULT '',
            notes TEXT NOT NULL DEFAULT ''
        );
        """
    else:
        terms_ddl = """
        CREATE TABLE IF NOT EXISTS terms (
            term_id TEXT PRIMARY KEY,
            scope_type TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            patch_version TEXT NOT NULL,
            src_lang TEXT NOT NULL,
            tgt_lang TEXT NOT NULL,
            src_text TEXT NOT NULL,
            src_norm TEXT NOT NULL,
            tgt_text TEXT NOT NULL,
            aliases_json TEXT NOT NULL DEFAULT '[]',
            category TEXT NOT NULL DEFAULT 'term',
            lock_eligible INTEGER NOT NULL DEFAULT 0,
            direct_eligible INTEGER NOT NULL DEFAULT 0,
            case_sensitive INTEGER NOT NULL DEFAULT 0,
            require_context_regex TEXT NOT NULL DEFAULT '',
            source_record_id TEXT NOT NULL DEFAULT '',
            ambiguity_status TEXT NOT NULL DEFAULT 'ok',
            notes TEXT NOT NULL DEFAULT ''
        );
        """

    conn.executescript(
        f"""
        CREATE TABLE IF NOT EXISTS pack_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        {terms_ddl}

        CREATE INDEX IF NOT EXISTS idx_terms_scope
            ON terms(scope_type, scope_id, patch_version, src_lang, tgt_lang, src_norm);

        CREATE TABLE IF NOT EXISTS stat_templates (
            template_id TEXT PRIMARY KEY,
            scope_type TEXT NOT NULL,
            scope_id TEXT NOT NULL,
            patch_version TEXT NOT NULL,
            src_lang TEXT NOT NULL,
            tgt_lang TEXT NOT NULL,
            stat_key TEXT NOT NULL,
            pattern_regex TEXT NOT NULL,
            unit TEXT NOT NULL DEFAULT '',
            comparator_hint TEXT NOT NULL DEFAULT '',
            zh_template TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_stats_scope
            ON stat_templates(scope_type, scope_id, patch_version, src_lang, tgt_lang);

        CREATE TABLE IF NOT EXISTS counter_examples (
            ce_id TEXT PRIMARY KEY,
            term_id TEXT NOT NULL,
            conflict_pattern TEXT NOT NULL,
            conflict_mode TEXT NOT NULL DEFAULT 'regex',
            reason TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_ce_term
            ON counter_examples(term_id);
        """
    )


def _find_all_substrings(haystack: str, needle: str) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    if not needle:
        return out
    start = 0
    nlen = len(needle)
    while True:
        pos = haystack.find(needle, start)
        if pos == -1:
            break
        out.append((pos, pos + nlen))
        start = pos + 1
    return out


def resolve_scope_tuple(scope: ScopeKey, *, strict: bool = False) -> tuple[str, str, str] | None:
    """Resolve `ScopeKey` into `(scope_type, scope_id, patch_version)` across all Pro profiles.

    When `strict=True` (Active mode and strict v2 validation), silent fallback to
    `general_academic`/`v1` is strictly prohibited.
    """
    prof = str(scope.profile or "").strip()
    if prof == "game_pro":
        scope.validate(require_pack_for_game=False)
        return ("game", scope.game_id.strip().lower(), scope.patch_version.strip())
    if prof == "academic_strict":
        if strict:
            scope.validate(require_scope_id=True)
            return ("academic", scope.discipline.strip().lower(), scope.patch_version.strip())
        disc = scope.discipline.strip().lower() or "general_academic"
        pv = scope.patch_version.strip() or "v1"
        return ("academic", disc, pv)
    if prof == "tech_dev":
        if strict:
            scope.validate(require_scope_id=True)
            return ("tech", scope.discipline.strip().lower(), scope.patch_version.strip())
        disc = scope.discipline.strip().lower() or "tech_dev"
        pv = scope.patch_version.strip() or "v1"
        return ("tech", disc, pv)
    if strict:
        raise ValueError(f"identity_mismatch:unsupported_profile:{prof!r}")
    return None


class ReadOnlyKnowledgePack:
    """Versioned read-only SQLite knowledge pack verified against external manifest & registry.

    For v2 packs, executes the strict 6-step zero-TOCTOU sequence: verifies symlinks/reparse,
    bounded reads, external `approved_pack_registry.json` (in Active & open-pack modes), and
    three-way SHA-256 BEFORE deserializing the immutable bytes directly into `:memory:`.
    Never re-opens a mutable disk path after hash verification.
    """

    def __init__(
        self,
        db_path: str | Path,
        manifest_path: str | Path | None = None,
        *,
        allow_legacy_v1: bool = False,
        mode: str = "shadow",
        registry_path: str | Path | None = None,
        allow_custom_registry_root: bool = False,
        allow_synthetic_fixture: bool = False,
        expected_profile: str | None = None,
        expected_scope_type: str | None = None,
        expected_scope_id: str | None = None,
        expected_game_id: str | None = None,
        expected_patch_version: str | None = None,
        expected_src_lang: str | None = None,
        expected_tgt_lang: str | None = None,
        dev_shadow_context: DevUnapprovedShadowContext | None = None,
        close_after_snapshot: bool = False,
    ) -> None:
        if mode not in ("shadow", "active"):
            raise PermissionError("license_not_approved")
        if mode == "active" and allow_legacy_v1:
            raise ValueError("schema_unsupported")
        self._mode = mode
        raw_db_path = Path(db_path)
        self.db_path = raw_db_path.resolve()

        if manifest_path is not None:
            raw_mf_path = Path(manifest_path)
        else:
            cand_sibling = raw_db_path.with_name("manifest.json")
            cand_suffix = raw_db_path.with_suffix(".manifest.json")
            raw_mf_path = cand_suffix if cand_suffix.is_file() else cand_sibling
        self.manifest_path = raw_mf_path.resolve()

        # Quick bounded header check only to distinguish legacy v1 (when explicitly permitted)
        # from v2; v2 always executes `verify_approved_pack_for_mode` before opening SQLite.
        mf_bytes_peek = read_regular_file_bounded(
            raw_mf_path,
            max_bytes=MAX_MANIFEST_BYTES,
            missing_label="Knowledge pack external manifest",
            err_too_large="pack_file_too_large",
        )
        peek_mf = parse_strict_json_bytes(mf_bytes_peek, err_code="manifest_invalid_json")
        sv_mf = peek_mf.get("schema_version")
        if type(sv_mf) is not int or sv_mf not in (1, 2):
            raise ValueError("schema_unsupported")
        if sv_mf == 1 and not allow_legacy_v1:
            raise ValueError("schema_unsupported")

        self.schema_version: int = sv_mf
        self._force_no_direct: bool = False
        self.manifest_sha256: str = ""
        self.registry_entry: Mapping[str, Any] | None = None
        exp_sid = expected_scope_id if expected_scope_id is not None else expected_game_id

        if self.schema_version == 1:
            expected_sha = peek_mf.get("db_sha256")
            if type(expected_sha) is not str or not re.fullmatch(r"[0-9a-fA-F]{64}", expected_sha.strip()):
                raise ValueError("sha256_mismatch")
            verified_bytes = read_regular_file_bounded(
                raw_db_path,
                max_bytes=MAX_SQLITE_BYTES,
                missing_label="Knowledge pack DB",
                err_too_large="pack_file_too_large",
            )
            import hashlib as _hl
            actual_sha = _hl.sha256(verified_bytes).hexdigest().lower()
            if actual_sha != expected_sha.strip().lower():
                raise ValueError(
                    f"Knowledge pack SHA-256 mismatch for {self.db_path.name}: got={actual_sha} expected={expected_sha}"
                )
            self.db_sha256 = actual_sha
            raw_mf = peek_mf
            exp_profile_eff = None
            exp_scope_type_eff = None
            exp_scope_id_eff = None
        else:
            payload = verify_approved_pack_for_mode(
                db_path=raw_db_path,
                manifest_path=raw_mf_path,
                mode=mode,
                registry_path=Path(registry_path) if registry_path is not None else None,
                allow_custom_registry_root=allow_custom_registry_root,
                allow_synthetic_fixture=allow_synthetic_fixture,
                dev_shadow_context=dev_shadow_context,
                expected_profile=expected_profile,
                expected_scope_type=expected_scope_type,
                expected_scope_id=exp_sid,
                expected_patch_version=expected_patch_version,
                expected_src_lang=expected_src_lang,
                expected_tgt_lang=expected_tgt_lang,
            )
            raw_mf = payload.manifest
            verified_bytes = payload.verified_db_bytes
            self.db_sha256 = payload.db_sha256
            self.manifest_sha256 = payload.manifest_sha256
            self.registry_entry = _freeze_value(payload.registry_entry) if payload.registry_entry is not None else None
            self._force_no_direct = payload.force_no_direct
            exp_profile_eff = (
                str(raw_mf["profile"]).strip()
                if type(raw_mf.get("profile")) is str and raw_mf.get("profile").strip()
                else "game_pro"
            )
            exp_scope_type_eff = (
                str(raw_mf["scope_type"]).strip().lower()
                if type(raw_mf.get("scope_type")) is str and raw_mf.get("scope_type").strip()
                else "game"
            )
            exp_scope_id_eff = str(raw_mf.get("game_id") or "").strip().lower()

        # Step 5: deserialize immutable verified bytes directly into `:memory:` (ZERO disk TOCTOU!)
        self.conn: sqlite3.Connection | None = sqlite3.connect(":memory:", check_same_thread=False)
        self.conn.deserialize(verified_bytes)
        self.conn.execute("PRAGMA query_only = ON;")
        self.conn.row_factory = sqlite3.Row
        try:
            raw_meta = self._load_meta(self.conn)
            self._verify_identity_and_license(
                raw_mf=raw_mf,
                raw_meta=raw_meta,
                expected_profile=exp_profile_eff,
                expected_scope_type=exp_scope_type_eff,
                expected_scope_id=exp_scope_id_eff,
                expected_patch_version=expected_patch_version if expected_patch_version is not None else (
                    str(raw_mf.get("patch_version") or "").strip() if self.schema_version == 2 else None
                ),
                expected_src_lang=expected_src_lang if expected_src_lang is not None else (
                    str(raw_mf.get("src_lang") or "").strip().lower() if self.schema_version == 2 else None
                ),
                expected_tgt_lang=expected_tgt_lang if expected_tgt_lang is not None else (
                    str(raw_mf.get("tgt_lang") or "").strip().lower() if self.schema_version == 2 else None
                ),
            )
            strict_row_identity = None
            if self.schema_version == 2:
                strict_row_identity = (
                    exp_scope_type_eff or "game",
                    exp_scope_id_eff or "",
                    str(raw_mf.get("patch_version") or "").strip(),
                    str(raw_mf.get("src_lang") or "").strip().lower(),
                    str(raw_mf.get("tgt_lang") or "").strip().lower(),
                )
            raw_terms = self._build_immutable_snapshot(
                self.conn,
                expected_row_identity=strict_row_identity,
            )
            # Step 6: publish structurally immutable frozen snapshot
            self.manifest: Mapping[str, Any] = _freeze_value(raw_mf)
            self.meta: Mapping[str, str] = MappingProxyType(dict(raw_meta))
            self._terms_by_scope: Mapping[tuple[str, str, str, str, str], tuple[_CompiledTerm, ...]] = MappingProxyType(raw_terms)
        except Exception:
            self.close()
            raise
        if close_after_snapshot or mode == "active":
            self.close()

    @staticmethod
    def _load_meta(conn: sqlite3.Connection) -> dict[str, str]:
        cur = conn.execute("SELECT key, value FROM pack_meta")
        return {str(r["key"]): str(r["value"]) for r in cur.fetchall()}

    def _verify_identity_and_license(
        self,
        *,
        raw_mf: dict[str, Any],
        raw_meta: dict[str, str],
        expected_profile: str | None,
        expected_scope_type: str | None,
        expected_scope_id: str | None,
        expected_patch_version: str | None,
        expected_src_lang: str | None,
        expected_tgt_lang: str | None,
    ) -> None:
        meta_sv = raw_meta.get("schema_version", "")
        if meta_sv != str(self.schema_version):
            raise ValueError("identity_mismatch:schema_version")

        if self.schema_version == 1:
            for k in V1_IDENTITY_STR_FIELDS:
                mf_v = raw_mf.get(k)
                meta_v = raw_meta.get(k)
                if type(mf_v) is not str or not mf_v.strip():
                    raise ValueError(f"identity_mismatch:v1_manifest_{k}")
                if meta_v is None or meta_v != mf_v:
                    raise ValueError(f"identity_mismatch:v1_meta_{k}")
            return

        # Schema v2 strict non-circular identity verification (license/registry already enforced pre-SQLite)
        if "db_sha256" in raw_meta:
            raise ValueError("identity_mismatch:circular_db_sha256")

        for k in V2_IDENTITY_STR_FIELDS:
            mf_v = raw_mf.get(k)
            meta_v = raw_meta.get(k)
            if type(mf_v) is not str or not mf_v.strip():
                raise ValueError(f"identity_mismatch:manifest_{k}")
            if meta_v is None or meta_v != mf_v:
                raise ValueError(f"identity_mismatch:meta_{k}")

        # Multi-domain scope_type & profile check (mandatory for active & non-game packs)
        has_mf_scope = ("scope_type" in raw_mf) or ("profile" in raw_mf)
        has_meta_scope = ("scope_type" in raw_meta) or ("profile" in raw_meta)
        if self._mode == "active" and (not has_mf_scope or not has_meta_scope):
            raise ValueError("identity_mismatch:scope_meta_missing")
        if has_mf_scope or has_meta_scope:
            for k in ("scope_type", "profile"):
                mf_v = raw_mf.get(k)
                meta_v = raw_meta.get(k)
                if type(mf_v) is not str or not mf_v.strip() or meta_v != mf_v:
                    raise ValueError(f"identity_mismatch:{k}")
            if PROFILE_TO_SCOPE_TYPE.get(raw_mf["profile"].strip()) != raw_mf["scope_type"].strip().lower():
                raise ValueError("identity_mismatch:profile_scope_mismatch")

        # P0-3 (#4): Strict v2 pack_version format bound deterministically to build_config_sha256[:16]
        pv = raw_mf["pack_version"]
        cfg_sha = raw_mf["build_config_sha256"]
        if not re.fullmatch(r"[0-9a-f]{64}", cfg_sha):
            raise ValueError("identity_mismatch:build_config_sha256")
        if not V2_PACK_VERSION_RE.fullmatch(pv) or pv != f"b-{cfg_sha[:16]}":
            raise ValueError("identity_mismatch:pack_version_format")

        for k in V2_IDENTITY_BOOL_FIELDS:
            mf_b = raw_mf.get(k)
            meta_b = raw_meta.get(k)
            if type(mf_b) is not bool:
                raise ValueError(f"identity_mismatch:manifest_{k}")
            exp_meta_str = "true" if mf_b else "false"
            if meta_b != exp_meta_str:
                raise ValueError(f"identity_mismatch:meta_{k}")

        if expected_scope_id is not None and raw_mf["game_id"].strip().lower() != expected_scope_id.strip().lower():
            raise ValueError("identity_mismatch:expected_scope_id")
        if expected_patch_version is not None and raw_mf["patch_version"].strip() != expected_patch_version.strip():
            raise ValueError("identity_mismatch:expected_patch_version")
        if expected_src_lang is not None and raw_mf["src_lang"].strip().lower() != expected_src_lang.strip().lower():
            raise ValueError("identity_mismatch:expected_src_lang")
        if expected_tgt_lang is not None and raw_mf["tgt_lang"].strip().lower() != expected_tgt_lang.strip().lower():
            raise ValueError("identity_mismatch:expected_tgt_lang")
        if expected_profile is not None and has_mf_scope and raw_mf["profile"].strip() != expected_profile.strip():
            raise ValueError("identity_mismatch:expected_profile")
        if expected_scope_type is not None and has_mf_scope and raw_mf["scope_type"].strip().lower() != expected_scope_type.strip().lower():
            raise ValueError("identity_mismatch:expected_scope_type")

    def _build_immutable_snapshot(
        self,
        conn: sqlite3.Connection,
        *,
        expected_row_identity: tuple[str, str, str, str, str] | None = None,
    ) -> dict[tuple[str, str, str, str, str], tuple[_CompiledTerm, ...]]:
        col_rows = conn.execute("PRAGMA table_info(terms)").fetchall()
        cols = {str(r["name"]) for r in col_rows}
        has_direct_col = "direct_eligible" in cols
        has_amb_col = "ambiguity_status" in cols

        regex_rule_count = 0
        # Read terms first so counter_examples can verify zero orphan foreign keys!
        rows = conn.execute("SELECT * FROM terms").fetchall()
        term_ids: set[str] = set()
        for r in rows:
            tid = str(r["term_id"])
            term_ids.add(tid)
            if expected_row_identity is not None:
                row_id = (
                    str(r["scope_type"]).strip().lower(),
                    str(r["scope_id"]).strip().lower(),
                    str(r["patch_version"]).strip(),
                    str(r["src_lang"]).strip().lower(),
                    str(r["tgt_lang"]).strip().lower(),
                )
                if row_id != expected_row_identity:
                    raise ValueError(f"identity_mismatch:terms_row:{tid}")

        # Verify stat_templates table identity & safe regexes (Step 5: schema v2 only)
        if expected_row_identity is not None:
            st_rows = conn.execute("SELECT * FROM stat_templates").fetchall()
            for sr in st_rows:
                stid = str(sr["template_id"])
                s_id = (
                    str(sr["scope_type"]).strip().lower(),
                    str(sr["scope_id"]).strip().lower(),
                    str(sr["patch_version"]).strip(),
                    str(sr["src_lang"]).strip().lower(),
                    str(sr["tgt_lang"]).strip().lower(),
                )
                if s_id != expected_row_identity:
                    raise ValueError(f"identity_mismatch:stat_templates_row:{stid}")
                pat = str(sr["pattern_regex"] or "").strip()
                if not pat:
                    raise ValueError(f"unsafe_regex_empty_stat_template:{stid}")
                regex_rule_count += 1
                if regex_rule_count > MAX_PACK_REGEX_RULES:
                    raise ValueError("unsafe_regex_pack_rule_cap_exceeded")
                validate_safe_regex(pat)

        ce_rows = conn.execute("SELECT ce_id, term_id, conflict_pattern, conflict_mode, reason FROM counter_examples").fetchall()
        ce_by_term: dict[str, list[_CompiledCounterExample]] = {}
        for ce in ce_rows:
            ce_tid = str(ce["term_id"])
            if expected_row_identity is not None and ce_tid not in term_ids:
                raise ValueError(f"identity_mismatch:orphan_counter_example:{ce['ce_id']}")
            pat = str(ce["conflict_pattern"] or "")
            mode = str(ce["conflict_mode"] or "regex").strip().lower()
            reason = str(ce["reason"] or "")
            if not pat:
                if expected_row_identity is not None:
                    raise ValueError(f"invalid_counter_example_empty:{ce['ce_id']}")
                continue
            if mode == "substr":
                ce_by_term.setdefault(ce_tid, []).append(
                    _CompiledCounterExample(mode="substr", substr_lower=pat.lower(), regex=None, reason=reason)
                )
            elif mode == "regex":
                regex_rule_count += 1
                if regex_rule_count > MAX_PACK_REGEX_RULES:
                    raise ValueError("unsafe_regex_pack_rule_cap_exceeded")
                compiled = validate_safe_regex(pat)
                ce_by_term.setdefault(ce_tid, []).append(
                    _CompiledCounterExample(mode="regex", substr_lower="", regex=compiled, reason=reason)
                )
            else:
                raise ValueError(f"unsupported_counter_example_mode:{mode}")

        grouped: dict[tuple[str, str, str, str, str], list[_CompiledTerm]] = {}
        for r in rows:
            tid = str(r["term_id"])
            req_ctx_raw = str(r["require_context_regex"] or "").strip()
            req_ctx_re = None
            if req_ctx_raw:
                regex_rule_count += 1
                if regex_rule_count > MAX_PACK_REGEX_RULES:
                    raise ValueError("unsafe_regex_pack_rule_cap_exceeded")
                req_ctx_re = validate_safe_regex(req_ctx_raw)

            raw_surfaces = [str(r["src_text"])]
            try:
                aliases = json.loads(str(r["aliases_json"] or "[]"))
                if isinstance(aliases, list):
                    raw_surfaces.extend(str(a) for a in aliases if str(a).strip())
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid_aliases_json:{tid}") from exc

            seen_norm: set[str] = set()
            comp_surfaces: list[_CompiledSurface] = []
            for surf in sorted(set(raw_surfaces), key=len, reverse=True):
                s_clean = surf.strip()
                if not s_clean:
                    continue
                s_norm, _, _ = normalize_surface_with_map(s_clean, lower=False)
                s_low, _, _ = normalize_surface_with_map(s_clean, lower=True)
                if not s_norm or s_low in seen_norm:
                    continue
                seen_norm.add(s_low)
                comp_surfaces.append(_CompiledSurface(raw_surface=s_clean, norm_surface=s_norm, norm_lower=s_low))

            lock_el = bool(int(r["lock_eligible"]))
            if has_direct_col:
                direct_el = bool(int(r["direct_eligible"]))
            else:
                direct_el = lock_el if self.schema_version == 1 else False
            amb_status = str(r["ambiguity_status"] or "ok") if has_amb_col else "ok"

            ct = _CompiledTerm(
                term_id=tid,
                src_text=str(r["src_text"]),
                tgt_text=str(r["tgt_text"]),
                category=str(r["category"]),
                lock_eligible=lock_el,
                direct_eligible=direct_el,
                ambiguity_status=amb_status,
                case_sensitive=bool(int(r["case_sensitive"])),
                req_ctx_regex=req_ctx_re,
                surfaces=tuple(comp_surfaces),
                counter_examples=tuple(ce_by_term.get(tid, ())),
            )
            key = (
                str(r["scope_type"]).strip().lower(),
                str(r["scope_id"]).strip().lower(),
                str(r["patch_version"]).strip(),
                str(r["src_lang"]).strip().lower(),
                str(r["tgt_lang"]).strip().lower(),
            )
            grouped.setdefault(key, []).append(ct)

        return {k: tuple(v) for k, v in grouped.items()}

    def close(self) -> None:
        conn = self.conn
        self.conn = None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def _scope_tuple(self, scope: ScopeKey) -> tuple[str, str, str] | None:
        return resolve_scope_tuple(scope, strict=(self._mode == "active"))

    def match(
        self,
        text: str,
        *,
        scope: ScopeKey,
        src_lang: str = "en",
        tgt_lang: str = "zh-CN",
        context: str = "",
        allow_direct: bool = False,
    ) -> KnowledgeMatchPlan:
        # #18: Strict boolean gate for allow_direct (reject non-bool strings like "false")
        allow_direct_bool = allow_direct is True
        plan = KnowledgeMatchPlan(pack_sha256=self.db_sha256)
        st = self._scope_tuple(scope)
        if st is None:
            return plan
        scope_type, scope_id, patch_version = st
        terms = self._terms_by_scope.get(
            (scope_type, scope_id, patch_version, src_lang.strip().lower(), tgt_lang.strip().lower())
        )
        if not terms:
            return plan

        raw_text = str(text or "")
        # P1-11 (#11): Separate exact-case and lower-folded maps so Unicode expansion NEVER causes IndexError!
        norm_cs, starts_cs, ends_cs = normalize_surface_with_map(raw_text, lower=False)
        norm_ci, starts_ci, ends_ci = normalize_surface_with_map(raw_text, lower=True)
        src_norm_full = normalize_term(raw_text)
        evidence_text = (f"{raw_text}\n{context}" if context else raw_text)[:MAX_EVIDENCE_CHARS]
        evidence_low = evidence_text.lower()

        candidates: list[tuple[int, int, MatchedTerm]] = []
        exact_direct_targets: list[str] = []

        for ct in terms:
            term_spans: list[tuple[int, int]] = []
            exact_hit = False
            hay = norm_cs if ct.case_sensitive else norm_ci
            m_starts = starts_cs if ct.case_sensitive else starts_ci
            m_ends = ends_cs if ct.case_sensitive else ends_ci
            for surf in ct.surfaces:
                if src_norm_full and surf.norm_lower == src_norm_full:
                    if not ct.case_sensitive or surf.norm_surface == norm_cs.strip():
                        exact_hit = True
                ndl = surf.norm_surface if ct.case_sensitive else surf.norm_lower
                for ns, ne in _find_all_substrings(hay, ndl):
                    os_i = m_starts[ns]
                    oe_i = m_ends[ne - 1]
                    while os_i < oe_i and raw_text[os_i].isspace():
                        os_i += 1
                    while oe_i > os_i and raw_text[oe_i - 1].isspace():
                        oe_i -= 1
                    if os_i < oe_i and _has_latin_boundaries(raw_text, os_i, oe_i):
                        term_spans.append((os_i, oe_i))

            if not term_spans and not exact_hit:
                continue

            plan.surface_match_count += len(term_spans) if term_spans else 1

            veto_reason = self._check_veto_compiled(evidence_text, evidence_low, ct.counter_examples)
            if veto_reason:
                plan.context_veto_count += 1
                plan.vetoed_terms.append({"term_id": ct.term_id, "src": ct.src_text, "reason": veto_reason})
                continue

            if ct.req_ctx_regex is not None and not ct.req_ctx_regex.search(evidence_text):
                plan.context_veto_count += 1
                plan.vetoed_terms.append({"term_id": ct.term_id, "src": ct.src_text, "reason": "missing_positive_context"})
                continue

            if exact_hit and ct.lock_eligible and ct.direct_eligible and ct.ambiguity_status == "ok":
                exact_direct_targets.append(ct.tgt_text)

            seen_spans: set[tuple[int, int]] = set()
            for s_i, e_i in term_spans:
                if (s_i, e_i) in seen_spans:
                    continue
                seen_spans.add((s_i, e_i))
                morph_reason = _check_entity_morphology_boundary(raw_text, s_i, e_i, raw_text[s_i:e_i])
                lock_ok = ct.lock_eligible and (morph_reason is None)
                mt = MatchedTerm(
                    term_id=ct.term_id,
                    src_surface=raw_text[s_i:e_i],
                    canonical_src=ct.src_text,
                    tgt_text=ct.tgt_text,
                    start=s_i,
                    end=e_i,
                    category=ct.category,
                    lock_eligible=ct.lock_eligible,
                    lock_action="lock" if lock_ok else "glossary_only",
                    downgrade_reason=morph_reason or ("" if ct.lock_eligible else "term_not_lock_eligible"),
                    ambiguity_status=ct.ambiguity_status,
                )
                candidates.append((e_i - s_i, -s_i, mt))

        if len(exact_direct_targets) == 1:
            plan.direct_hit_eligible = True
            if allow_direct_bool and not self._force_no_direct:
                plan.direct_hit_zh = exact_direct_targets[0]

        candidates.sort(key=lambda x: (x[0], x[1]), reverse=True)
        occupied: list[tuple[int, int]] = []
        selected: list[MatchedTerm] = []
        for _ln, _neg_s, mt in candidates:
            if any(not (mt.end <= os_i or mt.start >= oe_i) for os_i, oe_i in occupied):
                continue
            occupied.append((mt.start, mt.end))
            selected.append(mt)

        selected.sort(key=lambda m: m.start)
        plan.matched_terms = selected
        plan.lock_eligible_count = sum(1 for m in selected if m.lock_eligible)
        return plan

    @staticmethod
    def _check_veto_compiled(
        evidence_text: str,
        evidence_low: str,
        counter_examples: tuple[_CompiledCounterExample, ...],
    ) -> str | None:
        for ce in counter_examples:
            if ce.mode == "substr":
                if ce.substr_lower in evidence_low:
                    return ce.reason
            elif ce.regex is not None:
                if ce.regex.search(evidence_text):
                    return ce.reason
        return None


def apply_entity_locks(
    text: str,
    matched_terms: list[MatchedTerm],
    arena: PlaceholderArena,
) -> tuple[str, list[MatchedTerm], list[MatchedTerm]]:
    """Lock eligible non-overlapping terms into unified `[[k]]` tokens via arena."""
    locked = [m for m in matched_terms if m.lock_action == "lock"]
    glossary_only = [m for m in matched_terms if m.lock_action != "lock"]
    if not locked:
        return text, [], glossary_only

    parts: list[str] = []
    cursor = 0
    for m in sorted(locked, key=lambda x: x.start):
        if m.start < cursor:
            continue
        parts.append(text[cursor:m.start])
        entry = arena.allocate(
            kind="ENTITY",
            original_span=m.src_surface,
            replacement_text=m.tgt_text,
            meta={"term_id": m.term_id, "category": m.category},
        )
        parts.append(entry.token)
        cursor = m.end
    parts.append(text[cursor:])
    return "".join(parts), locked, glossary_only
