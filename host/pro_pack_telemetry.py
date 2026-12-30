"""Shared thread-safe fixed-whitelist JSONL telemetry writer for Pro Pack Shadow & Active ().

Hard privacy invariants:
  - Fixed enum whitelists for kind, corpus_tier, outcome, issue_codes, risk_codes, error_codes.
  - Strict `b-[0-9a-f]{16}` pack_version format.
  - NEVER logs raw text, translation text, context, external traceId, matched surfaces,
    exception text, or local filesystem paths.
  - Independent write lock, monotonic seq, 5 MiB rotation cap, silent failure accounting
    (`log_write_failed`) so logging can never affect user-facing translations.
"""
from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from pathlib import Path
from typing import Any

LOG_MAX_BYTES = 5 * 1024 * 1024  # 5 MiB rotation cap
V2_PACK_VERSION_RE = re.compile(r"^b-[0-9a-f]{16}$")

ALLOWED_KINDS = frozenset({"voice", "chat", "post", "page", "image", "ui", "offline", "translateText", ""})
ALLOWED_CORPUS_TIERS = frozenset({
    "off", "miss", "l0_exact", "l1_nano", "direct_return", "prompt_hints",
    "budget_exhausted", "cancelled", "mt_load_failed", "mt_switch_busy",
    "hub_closed", "slot_out_of_range", "mt_generation_mismatch", "mt_exception",
    "pro_active_verified", "pro_verify_failed", "pro_active_infra_error",
})
ALLOWED_SHADOW_OUTCOMES = frozenset({
    "baseline_failed",
    "shadow_skipped_image",
    "shadow_skipped_size",
    "shadow_skipped_age",
    "shadow_skipped_batch",
    "shadow_skipped_starting",
    "shadow_skipped_failed",
    "shadow_dropped_full",
    "shadow_dropped_shutdown",
    "shadow_worker_error",
    "shadow_verified_pass",
    "shadow_verified_fail",
})
ALLOWED_ACTIVE_OUTCOMES = frozenset({
    "active_verified_pass",
    "active_verify_failed",
    "active_infra_error",
    "active_skipped_budget",
    "active_skipped_size",
    "active_skipped_route",
    "active_skipped_image",
    "active_skipped_closed",
})
ALLOWED_OUTCOMES = ALLOWED_SHADOW_OUTCOMES | ALLOWED_ACTIVE_OUTCOMES

ALLOWED_ISSUE_CODES = frozenset({
    "empty_output",
    "prompt_echo_or_leak",
    "malformed_placeholder",
    "missing_placeholder",
    "duplicate_placeholder",
    "fabricated_placeholder",
    "post_restore_missing_span",
    "missing_quantity",
    "missing_version",
    "extra_version",
    "missing_comparator",
    "missing_negation_cue",
    "missing_expected_term",
    "truncated",
    "raw_inference_not_ok",
})
ALLOWED_RISK_CODES = frozenset({"conditional_or_boundary_cue"})
ALLOWED_ERROR_CODES = frozenset({
    "",
    "config_invalid_type",
    "config_conflict_both_enabled",
    "pro_pack_active_deferred_w54",
    "pack_path_missing",
    "manifest_missing",
    "manifest_invalid_json",
    "registry_missing",
    "registry_invalid_json",
    "pack_not_approved",
    "pack_file_too_large",
    "sha256_mismatch",
    "identity_mismatch",
    "schema_unsupported",
    "license_not_approved",
    "invalid_regex_policy",
    "sqlite_open_failed",
    "worker_exception",
    "log_write_failed",
    "shadow_join_timeout",
    "shadow_stop_error",
    "active_stop_timeout",
    "active_stop_error",
    "active_budget_exceeded",
    "pro_verify_failed",
    "pro_active_infra_error",
    "pro_active_output_limit",
})


def sanitize_enum(value: Any, allowed: frozenset[str], fallback: str) -> str:
    s = value if type(value) is str else ""
    return s if s in allowed else fallback


def sanitize_issue_codes(raw_issues: list[str] | tuple[str, ...]) -> list[str]:
    out: list[str] = []
    for item in raw_issues or ():
        if type(item) is not str:
            code = "unknown_issue"
        else:
            prefix = item.split(":", 1)[0].strip()
            code = prefix if prefix in ALLOWED_ISSUE_CODES else "unknown_issue"
        out.append(code)
    return out


def sanitize_risk_codes(raw_flags: list[str] | tuple[str, ...]) -> list[str]:
    out: list[str] = []
    for item in raw_flags or ():
        if type(item) is not str:
            code = "unknown_risk"
        else:
            prefix = item.split(":", 1)[0].strip()
            code = prefix if prefix in ALLOWED_RISK_CODES else "unknown_risk"
        out.append(code)
    return out


def safe_float(v: Any, digits: int = 2) -> float:
    try:
        f = float(v)
        return round(f, digits) if math.isfinite(f) and f >= 0.0 else 0.0
    except Exception:
        return 0.0


class SafeJsonlTelemetryWriter:
    """Thread-safe rotating JSONL writer with independent lock and silent failure counting."""

    def __init__(self, log_path: Path, *, max_bytes: int = LOG_MAX_BYTES) -> None:
        self.log_path = Path(log_path)
        self.max_bytes = max(1024, int(max_bytes))
        self._lock = threading.Lock()
        self._write_seq = 0
        self._log_write_failed = 0

    @property
    def failed_count(self) -> int:
        with self._lock:
            return self._log_write_failed

    def write_record(self, payload: dict[str, Any]) -> bool:
        with self._lock:
            self._write_seq += 1
            rec = dict(payload)
            rec.setdefault("write_seq", self._write_seq)
            try:
                self.log_path.parent.mkdir(parents=True, exist_ok=True)
                if self.log_path.exists() and self.log_path.stat().st_size >= self.max_bytes:
                    bak = self.log_path.with_name(self.log_path.name + ".1")
                    os.replace(str(self.log_path), str(bak))
                line = json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n"
                with self.log_path.open("a", encoding="utf-8") as fh:
                    fh.write(line)
                return True
            except Exception:
                self._log_write_failed += 1
                return False
