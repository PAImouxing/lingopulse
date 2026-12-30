#!/usr/bin/env python3
"""Route C Three-Layer Translation Verifier (Infra / Structural / Semantic Risk).

Implements P0-4 & P1:
  - Excludes placeholder indices `[[0]]` and protected span internals from numeric parity
    checks (prevents false positives).
  - Handles thousand-separators (`1,280`), decimals (`0.05`), percentages (`4%`), signed
    numbers (`+40`), ranges (`6-12`), and comparator symbols (`>=`, `<=`, `<`, `>`).
  - Detects prompt/glossary echo & leakage across all model prompt templates.
  - Flags conditional/negation polarity risk (`before/after/until/unless/without/not`)
    and escalates explicit missing negation/comparator cues to structural errors.
"""
from __future__ import annotations

from collections import Counter
import re
from dataclasses import dataclass, field

from pro_knowledge import PLACEHOLDER_RE, PlaceholderArena

PROMPT_LEAK_PATTERNS = (
    "[参考：",
    "[参考:",
    "【约束要求】",
    "【源文】",
    "专名/术语对照",
    "相似句参考",
    "只输出译文",
    "不要额外解释",
    "原样保留[[0]]",
    "原样保留双中括号数字编号",
    "Glossary:",
    "Terms:",
)

# Explicit v/V-prefixed dotted version tokens (e.g. v3.1.2, V2.0.10, v3.1) verified separately
# so semver strings are never torn into bogus decimals (1.2 vs 3.1/2.0) while mutations/drops still fail.
VERSION_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])[vV]\d+(?:\.\d+)+(?![A-Za-z0-9_])(?!\.\d)"
)

# Matrix / dimension expressions (e.g. `3x4`, `3 x 4`, `3 × 4`, `3 乘 4`, `128x128x64`) verified
# as ordered float tuples BEFORE scalar quantity extraction so `3x4 -> 5x8` fails and `3 x 4 -> 3 × 4` passes.
# Excludes hex literals such as `0x10` / `0xff`.
MATRIX_DIM_EN_RE = re.compile(
    r"(?<![A-Za-z0-9_.])(?!0x[0-9A-Fa-f]+\b)"
    r"(?P<expr>(?:\d+(?:\.\d+)?|(?<!\d|\.)\.\d+)(?:\s*[xX×]\s*(?:\d+(?:\.\d+)?|(?<!\d|\.)\.\d+))+)"
    r"(?![A-Za-z0-9_]|\.\d)"
)
MATRIX_DIM_ZH_RE = re.compile(
    r"(?<![A-Za-z0-9_.])(?!0x[0-9A-Fa-f]+\b)"
    r"(?P<expr>(?:\d+(?:\.\d+)?|(?<!\d|\.)\.\d+|[零一二两三四五六七八九十])(?:\s*(?:[xX×]|乘)\s*(?:\d+(?:\.\d+)?|(?<!\d|\.)\.\d+|[零一二两三四五六七八九十]))+)"
    r"(?![A-Za-z0-9_]|\.\d)"
)
MATRIX_SEP_SPLIT_RE = re.compile(r"\s*(?:[xX×]|乘)\s*")

# Structured numeric quantities including currency/magnitude ($750M, $1.85 billion), leading decimals (.5 seconds),
# and tight/spaced attached units (300s, 3.5 s, 3.5 %, 500ms, 4%).
# Note: require >=1 comma group in comma-formatted branch so `1200` is NEVER split as `120`+`0`,
# and forbid treating a range hyphen `5-7` as a negative sign!
QUANTITY_TOKEN_RE = re.compile(
    r"(?<![A-Za-z0-9_])"
    r"(?P<pre_sign>负|(?<!\d)[+-])?"
    r"(?P<cur>[$€£¥])?"
    r"(?P<num>(?:(?<!\d)[+-])?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|(?<!\d|\.)\.\d+))"
    r"(?!\.\d)"
    r"(?:(?P<mag_short>[KMBkmb])(?![A-Za-z0-9_])|\s+(?P<mag_word>thousand|million|billion|trillion)\b)?"
    r"(?:(?P<unit_tight>%|ms|s|[xX×])|\s+(?P<unit_spaced>ms|sec|seconds?|s|times)\b|\s+(?P<unit_spaced_pct>%)|\s+(?P<unit_spaced_x>[xX×])(?![A-Za-z0-9_])(?!\s*\d))?"
    r"(?![A-Za-z0-9_])"
)
ZH_QUANTITY_RE = re.compile(
    r"(?P<pre_sign>负|(?<!\d)[+-])?"
    r"(?P<pre_cur>[$€£¥]|美元|美金|欧元|英镑|人民币)?"
    r"(?P<pre_pct>百分之)?"
    r"(?P<mid_sign>负)?"
    r"(?P<num>(?:(?<!\d)[+-])?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?|(?<!\d|\.)\.\d+))"
    r"(?!\.\d)"
    r"\s*(?P<mag>亿|万|百万|十亿|千|[KMBkmb](?![A-Za-z0-9_]))?"
    r"\s*(?P<post_cur>美元|美金|欧元|英镑|人民币|美刀|刀)?"
    r"\s*(?P<unit>%|％|毫秒|ms|秒|s(?![A-Za-z])|倍|次|[xX×](?![A-Za-z0-9_]))?"
)
ZH_CN_SMALL_INT_RE = re.compile(
    r"(?P<pre_sign>负|(?<!\d)[+-])?"
    r"(?P<pre_cur>[$€£¥]|美元|美金|欧元|英镑|人民币)?"
    r"(?P<pre_pct>百分之)?"
    r"(?P<sign>负|(?<!\d)[+-])?"
    r"(?<![零一二两三四五六七八九十百千万亿])(?P<cn>[零一二两三四五六七八九十])(?![零一二两三四五六七八九十百千万亿])"
    r"\s*(?P<post_cur>美元|美金|欧元|英镑|人民币|美刀|刀)?"
    r"\s*(?P<unit>%|％|毫秒|ms|秒|s(?![A-Za-z])|倍|次|[xX×](?![A-Za-z0-9_]))?"
)
CN_SMALL_VAL: dict[str, float] = {
    "零": 0.0, "一": 1.0, "二": 2.0, "两": 2.0, "三": 3.0, "四": 4.0,
    "五": 5.0, "六": 6.0, "七": 7.0, "八": 8.0, "九": 9.0, "十": 10.0,
}

CUR_NORM: dict[str, str] = {
    "$": "USD",
    "美元": "USD",
    "美金": "USD",
    "美刀": "USD",
    "刀": "USD",
    "€": "EUR",
    "欧元": "EUR",
    "£": "GBP",
    "英镑": "GBP",
    "¥": "CNY_JPY",
    "人民币": "CNY_JPY",
}

MAG_MULT: dict[str, float] = {
    "k": 1e3,
    "thousand": 1e3,
    "千": 1e3,
    "万": 1e4,
    "m": 1e6,
    "million": 1e6,
    "百万": 1e6,
    "亿": 1e8,
    "b": 1e9,
    "billion": 1e9,
    "十亿": 1e9,
    "t": 1e12,
    "trillion": 1e12,
}

NEGATION_SRC_RE = re.compile(
    r"\b(?:not|never|no\s+longer|without|cannot|can't|don't|doesn't|didn't|won't|wouldn't|shouldn't|neither|nor|unless)\b",
    flags=re.IGNORECASE,
)
DOUBLE_NEG_PREREQ_RE = re.compile(
    r"\b(?:never|do\s+not|don't|cannot|can't)\b[^.!?;]{1,80}\b(?:without|unless)\b",
    flags=re.IGNORECASE,
)
NEGATION_ZH_RE = re.compile(r"(?:不|没|无|非|未|别|勿|禁|免|除非|否则|绝不|并非|而非|不能|不会|不要|不可|尚未|毫无)")
MANDATORY_PREREQ_ZH_RE = re.compile(r"(?:务必|必须|一定要|先确保|确保有|前提是)")

CONDITION_RISK_RE = re.compile(
    r"\b(?:before|after|until|unless|only\s+if|only\s+when|strictly\s+above|strictly\s+below|except|without)\b",
    flags=re.IGNORECASE,
)

COMPARATOR_CHECKS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (">=", (">=", "≥", "大于等于", "不低于", "不少于", "至少", "或更高", "及以上", "以上")),
    ("<=", ("<=", "≤", "小于等于", "不超过", "不高于", "至多", "或更低", "及以下", "以下")),
    ("≥", (">=", "≥", "大于等于", "不低于", "不少于", "至少", "或更高", "及以上", "以上")),
    ("≤", ("<=", "≤", "小于等于", "不超过", "不高于", "至多", "或更低", "及以下", "以下")),
    ("at least", ("至少", "不少于", "不低于", "起码", ">=", "≥", "及以上")),
    ("at most", ("至多", "最多", "不超过", "不高于", "<=", "≤", "及以下")),
    ("strictly above", ("严格高于", "严格大于", "高于", "大于", ">")),
    ("strictly below", ("严格低于", "严格小于", "低于", "小于", "<")),
)


@dataclass
class VerificationReport:
    passed: bool
    infra_errors: list[str] = field(default_factory=list)
    structural_errors: list[str] = field(default_factory=list)
    semantic_risk_flags: list[str] = field(default_factory=list)
    restored_text: str = ""

    @property
    def all_blocking_issues(self) -> list[str]:
        return list(self.infra_errors) + list(self.structural_errors)


@dataclass(frozen=True)
class QuantitySpec:
    raw: str
    value: float
    is_percent: bool
    unit_kind: str  # "", "%", "s", "ms", "x", "times", "count"
    currency: str  # "", "USD", "EUR", "GBP", "CNY_JPY"


def _extract_unprotected_versions(text_with_placeholders: str) -> list[str]:
    """Extract normalized v/V-prefixed dotted version tokens outside `[[k]]` placeholders."""
    stripped = PLACEHOLDER_RE.sub(" ", str(text_with_placeholders or ""))
    return [m.group(0).lower() for m in VERSION_TOKEN_RE.finditer(stripped)]


def _parse_matrix_dim_token(tok: str) -> float | None:
    t = tok.strip()
    if t in CN_SMALL_VAL:
        return CN_SMALL_VAL[t]
    try:
        return float(t)
    except ValueError:
        return None


def _extract_matrix_dims(text_with_placeholders: str, *, allow_zh_mul: bool) -> list[tuple[str, tuple[float, ...]]]:
    """Extract ordered matrix dimensions outside `[[k]]` placeholders and `vX.Y` version tokens."""
    stripped = VERSION_TOKEN_RE.sub(" ", PLACEHOLDER_RE.sub(" ", str(text_with_placeholders or "")))
    pat = MATRIX_DIM_ZH_RE if allow_zh_mul else MATRIX_DIM_EN_RE
    out: list[tuple[str, tuple[float, ...]]] = []
    for m in pat.finditer(stripped):
        expr = m.group("expr").strip()
        parts = [_parse_matrix_dim_token(p) for p in MATRIX_SEP_SPLIT_RE.split(expr)]
        if len(parts) >= 2 and all(v is not None for v in parts):
            out.append((expr, tuple(float(v) for v in parts if v is not None)))
    return out


def _mask_matrix_dims(text: str, *, allow_zh_mul: bool) -> str:
    pat = MATRIX_DIM_ZH_RE if allow_zh_mul else MATRIX_DIM_EN_RE
    return pat.sub(" ", text)


def _matrix_dims_equal(a: tuple[float, ...], b: tuple[float, ...]) -> bool:
    if len(a) != len(b):
        return False
    for va, vb in zip(a, b):
        tol = max(abs(va), abs(vb)) * 1e-4 if (va != 0 or vb != 0) else 1e-12
        if abs(va - vb) > tol:
            return False
    return True


def _extract_unprotected_quantities(text_with_placeholders: str) -> list[QuantitySpec]:
    """Extract structured quantities outside `[[k]]` tokens, binding currency, magnitude, unit, and sign."""
    stripped = VERSION_TOKEN_RE.sub(" ", PLACEHOLDER_RE.sub(" ", str(text_with_placeholders or "")))
    stripped = _mask_matrix_dims(stripped, allow_zh_mul=False)
    out: list[QuantitySpec] = []
    for m in QUANTITY_TOKEN_RE.finditer(stripped):
        raw = m.group(0).strip()
        num_str = m.group("num").replace(",", "")
        try:
            base_val = float(num_str)
        except ValueError:
            continue
        if m.group("pre_sign") in ("-", "负") and base_val > 0:
            base_val = -base_val
        mag = (m.group("mag_short") or m.group("mag_word") or "").strip().lower()
        mult = MAG_MULT.get(mag, 1.0)
        unit_raw = (
            m.group("unit_tight")
            or m.group("unit_spaced")
            or m.group("unit_spaced_pct")
            or m.group("unit_spaced_x")
            or ""
        ).strip().lower()
        if unit_raw == "%":
            u_kind = "%"
        elif unit_raw == "ms":
            u_kind = "ms"
        elif unit_raw in ("s", "sec", "second", "seconds"):
            u_kind = "s"
        elif unit_raw in ("x", "×"):
            u_kind = "x"
        elif unit_raw == "times":
            u_kind = "times"
        else:
            u_kind = ""
        cur_kind = CUR_NORM.get((m.group("cur") or "").strip(), "")
        out.append(
            QuantitySpec(
                raw=raw,
                value=base_val * mult,
                is_percent=(u_kind == "%"),
                unit_kind=u_kind,
                currency=cur_kind,
            )
        )
    return out


def _extract_zh_quantities(zh_text: str) -> list[tuple[float, str, str]]:
    """Extract per-quantity (signed_value, unit_kind, currency_kind) tuples bound to each matched number."""
    cleaned_zh = _mask_matrix_dims(VERSION_TOKEN_RE.sub(" ", str(zh_text or "")), allow_zh_mul=True)
    out: list[tuple[float, str, str]] = []
    for m in ZH_QUANTITY_RE.finditer(cleaned_zh):
        num_str = m.group("num").replace(",", "")
        try:
            base_val = float(num_str)
        except ValueError:
            continue
        if (m.group("pre_sign") in ("-", "负") or m.group("mid_sign") == "负") and base_val > 0:
            base_val = -base_val
        mag = (m.group("mag") or "").strip()
        mult = MAG_MULT.get(mag.lower(), MAG_MULT.get(mag, 1.0))
        u_raw = (m.group("unit") or "").strip().lower()
        if m.group("pre_pct") or u_raw in ("%", "％"):
            u_kind = "%"
        elif u_raw in ("毫秒", "ms"):
            u_kind = "ms"
        elif u_raw in ("秒", "s"):
            u_kind = "s"
        elif u_raw in ("倍", "x", "×"):
            u_kind = "x"
        elif u_raw == "次":
            u_kind = "count"
        else:
            u_kind = ""
        cur_raw = (m.group("pre_cur") or m.group("post_cur") or "").strip()
        cur_kind = CUR_NORM.get(cur_raw, "")
        out.append((base_val * mult, u_kind, cur_kind))

    # Parse standalone Chinese small integers (零..十) into the SAME strict (signed_value, unit_kind, currency_kind) pipeline!
    for m in ZH_CN_SMALL_INT_RE.finditer(cleaned_zh):
        base_val = CN_SMALL_VAL[m.group("cn")]
        if m.group("pre_sign") in ("-", "负") or m.group("sign") in ("-", "负"):
            base_val = -base_val
        u_raw = (m.group("unit") or "").strip().lower()
        if m.group("pre_pct") or u_raw in ("%", "％"):
            u_kind = "%"
        elif u_raw in ("毫秒", "ms"):
            u_kind = "ms"
        elif u_raw in ("秒", "s"):
            u_kind = "s"
        elif u_raw in ("倍", "x", "×"):
            u_kind = "x"
        elif u_raw == "次":
            u_kind = "count"
        else:
            u_kind = ""
        cur_raw = (m.group("pre_cur") or m.group("post_cur") or "").strip()
        cur_kind = CUR_NORM.get(cur_raw, "")
        out.append((base_val, u_kind, cur_kind))
    return out


def _mask_reserved_placeholders(text: str, arena: PlaceholderArena) -> str:
    """Mask source-reserved `[[n]]` tokens before target numeric extraction so literal `[[0]]` digits
    cannot falsely satisfy an unprotected numeric parity check."""
    if not arena.reserved_multiset:
        return str(text or "")

    def _sub(match: re.Match[str]) -> str:
        tok = match.group(0)
        return " " if tok in arena.reserved_multiset else tok

    return PLACEHOLDER_RE.sub(_sub, str(text or ""))


def _unit_kinds_compatible(src_u: str, zh_u: str) -> bool:
    """Bidirectional strict unit equivalence:
    - English `times` accepts both multiplier (倍/x/×) and count (次).
    - Bare English counts (e.g. `3 retries`) may take the Chinese measure word `次` (e.g. `3 次重试`),
      while still strictly rejecting multipliers/percents/durations (`倍/%/秒/毫秒`).
    - Explicit English multipliers (`2.1x`, `2.1 x`) strictly require `倍/x/×` and reject `次`.
    """
    if src_u == "times":
        return zh_u in ("x", "count")
    if src_u == "":
        return zh_u in ("", "count")
    return zh_u == src_u


def _match_quantity_index_in_zh(
    q: QuantitySpec,
    zh_vals: list[tuple[float, str, str]],
    used_indices: set[int],
) -> int | None:
    """Strictly verify per-quantity signed value, bidirectional unit, and bidirectional currency equivalence,
    enforcing 1-to-1 consumption so one target number cannot satisfy multiple source quantities."""
    target = q.value
    for idx, (val, u_kind, cur_kind) in enumerate(zh_vals):
        if idx in used_indices:
            continue
        # Reject any non-zero opposite sign BEFORE tolerance check (+1e-7 vs -1e-7!)
        if (val > 0 and target < 0) or (val < 0 and target > 0):
            continue
        tol = abs(target) * 1e-4 if target != 0 else 1e-12
        if abs(val - target) <= tol:
            # Bidirectional strict unit & currency match (+40 NEVER matches 40% or 40美元!)
            if not _unit_kinds_compatible(q.unit_kind, u_kind):
                continue
            if cur_kind != q.currency:
                continue
            return idx
    return None


def verify_and_restore(
    *,
    raw_source: str,
    protected_source: str,
    candidate_raw_output: str,
    arena: PlaceholderArena,
    infra_errors: list[str] | None = None,
    expected_terms: list[tuple[str, str]] | None = None,
    enforce_term_presence: bool = False,
    trim_cjk_entity_spaces: bool = False,
) -> VerificationReport:
    """Run full 3-layer verification and single-pass placeholder restoration."""
    inf_errs = list(infra_errors or [])
    struct_errs: list[str] = []
    risk_flags: list[str] = []

    cand = str(candidate_raw_output or "").strip()
    if inf_errs:
        return VerificationReport(
            passed=False,
            infra_errors=inf_errs,
            structural_errors=[],
            semantic_risk_flags=[],
            restored_text="",
        )

    if not cand:
        inf_errs.append("empty_output")
        return VerificationReport(passed=False, infra_errors=inf_errs)

    # 1) Prompt / glossary leak detection
    for pat in PROMPT_LEAK_PATTERNS:
        if pat in cand:
            struct_errs.append(f"prompt_echo_or_leak:{pat}")

    # 2) Placeholder multiset check + single-pass restore (P0-1)
    restored, ph_issues = arena.restore_single_pass(
        cand,
        trim_cjk_entity_spaces=trim_cjk_entity_spaces,
    )
    struct_errs.extend(ph_issues)

    # 3) Explicit dotted version multiset parity + structured quantity parity on UNPROTECTED text ONLY (P0-2):
    #    Mask ALL `[[k]]` placeholders on BOTH `protected_source` AND pre-restore `cand` so neither
    #    reserved `[[n]]` digits nor digits inside restored protected spans (e.g. `Model 50`) can
    #    ever masquerade as missing unprotected quantities!
    src_ver_counts = Counter(_extract_unprotected_versions(protected_source))
    zh_ver_counts = Counter(_extract_unprotected_versions(cand))
    for ver, exp_cnt in src_ver_counts.items():
        if zh_ver_counts.get(ver, 0) < exp_cnt:
            struct_errs.append(f"missing_version:{ver}")
    for ver, got_cnt in zh_ver_counts.items():
        if got_cnt > src_ver_counts.get(ver, 0):
            struct_errs.append(f"extra_version:{ver}")

    src_matrices = _extract_matrix_dims(protected_source, allow_zh_mul=False)
    zh_matrices = _extract_matrix_dims(cand, allow_zh_mul=True)
    used_mat_indices: set[int] = set()
    for raw_expr, dims in src_matrices:
        matched_mat = None
        for idx, (_z_expr, z_dims) in enumerate(zh_matrices):
            if idx in used_mat_indices:
                continue
            if _matrix_dims_equal(dims, z_dims):
                matched_mat = idx
                break
        if matched_mat is None:
            struct_errs.append(f"missing_quantity:{raw_expr}")
        else:
            used_mat_indices.add(matched_mat)

    src_quantities = _extract_unprotected_quantities(protected_source)
    zh_unprotected = PLACEHOLDER_RE.sub(" ", cand)
    zh_vals = _extract_zh_quantities(zh_unprotected)
    used_zh_indices: set[int] = set()
    for q in src_quantities:
        matched_idx = _match_quantity_index_in_zh(q, zh_vals, used_zh_indices)
        if matched_idx is None:
            struct_errs.append(f"missing_quantity:{q.raw}")
        else:
            used_zh_indices.add(matched_idx)

    # 4) Explicit comparator direction preservation (outside protected spans)
    unprotected_src_low = PLACEHOLDER_RE.sub(" ", protected_source).lower()
    for sym, zh_cues in COMPARATOR_CHECKS:
        if sym in unprotected_src_low and not any(c in restored for c in zh_cues):
            struct_errs.append(f"missing_comparator:{sym}")

    # 5) Explicit negation polarity check (P0-4: escalate clear negation loss; allow valid double-negative
    #    prerequisite equivalence like "Never X without Y" -> "务必确保有 Y")
    unprotected_src = PLACEHOLDER_RE.sub(" ", protected_source)
    if NEGATION_SRC_RE.search(unprotected_src) and not NEGATION_ZH_RE.search(restored):
        if not (DOUBLE_NEG_PREREQ_RE.search(unprotected_src) and MANDATORY_PREREQ_ZH_RE.search(restored)):
            struct_errs.append("missing_negation_cue")

    # 6) Optional strict term presence check (for locked terms, already verified by post_restore; for glossary terms if enforced)
    if enforce_term_presence and expected_terms:
        for src_t, tgt_t in expected_terms:
            if tgt_t and tgt_t not in restored:
                struct_errs.append(f"missing_expected_term:{src_t}->{tgt_t}")

    # 7) Layer 3: Advisory semantic risk flags (NEVER auto-fail just for containing 'before'/'unless')
    for m in CONDITION_RISK_RE.finditer(raw_source):
        tok = m.group(0).lower()
        flag = f"conditional_or_boundary_cue:{tok}"
        if flag not in risk_flags:
            risk_flags.append(flag)

    passed = (len(inf_errs) == 0 and len(struct_errs) == 0)
    return VerificationReport(
        passed=passed,
        infra_errors=inf_errs,
        structural_errors=struct_errs,
        semantic_risk_flags=risk_flags,
        restored_text=restored,
    )
