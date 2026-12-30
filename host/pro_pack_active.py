""" Step 3 (A2) Controlled Single-Shot Active Pro Pack Controller.

Hard guarantees:
  - Only imported when `proPackEnabled=true` and `proPackShadowMode=false`.
  - Loads pack strictly via the 6-step zero-TOCTOU `:memory:` deserialize sequence in
    `ReadOnlyKnowledgePack(..., mode="active", allow_legacy_v1=False, close_after_snapshot=True)`.
  - Never accepts `allow_synthetic_fixture` from user config JSON (Python test kwarg only).
  - Never executes `direct_hit` or unverified text delivery.
  - Projects and sanitizes glossary pairs (`project_glossary_pairs`), runs full final prompt
    budget preflight (degrading glossary -> context, NEVER dropping placeholder instructions),
    and exits Active BEFORE first generation (`active_skipped_budget`) if budget is insufficient.
  - Runs at most ONE controlled generation (`max_generation_attempts=1`, no chunking, no
    transport retry, no echo retry, no partial emit).
  - Thread-safe graceful `stop(timeout_s=2.0)` waiting for in-flight requests to drain outside locks.
  - Fixed-whitelist JSONL telemetry written to `logs/pro-pack-active.jsonl` via `SafeJsonlTelemetryWriter`.
"""
from __future__ import annotations

import importlib.util
import inspect
import re
import secrets
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import pro_pack_routing as _routing
import pro_pack_telemetry as _telemetry

HOST_DIR = Path(__file__).resolve().parent
LAB_ROOT = HOST_DIR.parent
PRO_PACK_DIR = HOST_DIR / "pro_pack"
DEFAULT_ACTIVE_LOG_PATH = LAB_ROOT / "logs" / "pro-pack-active.jsonl"
ACTIVE_LOG_MAX_BYTES = _telemetry.LOG_MAX_BYTES

MAX_ACTIVE_WORK_CHARS = 1200
MAX_ACTIVE_CONTEXT_CHARS = 256
MAX_GLOSSARY_PAIRS = 6
MAX_GLOSSARY_TOTAL_CHARS = 180
MAX_GLOSSARY_TERM_LEN = 64

_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_UNSAFE_MARKER_RE = re.compile(r"(?:<|>|＜|＞|\[参考|【|】|<｜|<\||\[\[\d*\]*|\[\])")

_MOD_LOCK = threading.Lock()
_LOADED_ACTIVE_MODS: tuple[Any, Any, Any, Any] | None = None


def _load_one_pro_module(mod_name: str, file_path: Path) -> Any:
    existing = sys.modules.get(mod_name)
    if existing is not None:
        return existing
    spec = importlib.util.spec_from_file_location(mod_name, str(file_path))
    if spec is None or spec.loader is None:
        raise ImportError(f"cannot_load:{mod_name}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    return mod


def _load_active_pro_modules() -> tuple[Any, Any, Any, Any]:
    global _LOADED_ACTIVE_MODS
    if _LOADED_ACTIVE_MODS is not None:
        return _LOADED_ACTIVE_MODS
    with _MOD_LOCK:
        if _LOADED_ACTIVE_MODS is not None:
            return _LOADED_ACTIVE_MODS
        paths_mod = _load_one_pro_module("pro_pack_policy_paths", PRO_PACK_DIR / "pro_pack_policy_paths.py")
        pol = _load_one_pro_module("pro_policy", PRO_PACK_DIR / "pro_policy.py")
        kn = _load_one_pro_module("pro_knowledge", PRO_PACK_DIR / "pro_knowledge.py")
        ver = _load_one_pro_module("pro_verifier", PRO_PACK_DIR / "pro_verifier.py")
        _LOADED_ACTIVE_MODS = (paths_mod, pol, kn, ver)
        return _LOADED_ACTIVE_MODS


def _load_academic_guard_module() -> Any:
    with _MOD_LOCK:
        return _load_one_pro_module("academic_guard", PRO_PACK_DIR / "academic_guard.py")


def _map_load_exception_to_code(exc: BaseException) -> str:
    if isinstance(exc, FileNotFoundError):
        msg = str(exc).lower()
        return "manifest_missing" if "manifest" in msg else ("registry_missing" if "registry" in msg else "pack_path_missing")
    if isinstance(exc, PermissionError):
        return "license_not_approved"
    msg = str(exc).lower()
    if "registry_invalid_json" in msg:
        return "registry_invalid_json"
    if "manifest_invalid_json" in msg:
        return "manifest_invalid_json"
    if "pack_file_too_large" in msg:
        return "pack_file_too_large"
    if "sha-256" in msg or "sha256" in msg:
        return "sha256_mismatch"
    if "schema_unsupported" in msg:
        return "schema_unsupported"
    if "identity_mismatch" in msg:
        return "identity_mismatch"
    if "unsafe_regex" in msg or "unsupported_counter_example_mode" in msg or "invalid_counter_example" in msg:
        return "invalid_regex_policy"
    return "sqlite_open_failed"


def project_glossary_pairs(
    terms: list[Any] | tuple[Any, ...],
    *,
    max_pairs: int = MAX_GLOSSARY_PAIRS,
    max_total_chars: int = MAX_GLOSSARY_TOTAL_CHARS,
    exclude_ambiguous: bool = False,
) -> list[tuple[str, str]]:
    """Project and sanitize matched terms into safe `(src, tgt)` glossary pairs ().

    Drops empty values, control chars, angle brackets, prompt template markers, `[[...]]`
    placeholder collisions, overly long entries, and case-insensitive duplicates.
    When `exclude_ambiguous=True` (used for strict pre-instruction `hy_official` intervention),
    also skips polysemous entries whose `ambiguity_status != "ok"` (e.g. `context_guarded`)
    so document-level co-occurrence cannot override puns or everyday senses.
    """
    out: list[tuple[str, str]] = []
    seen_src: set[str] = set()
    used_chars = 0
    for m in terms or ():
        if exclude_ambiguous:
            amb = str(getattr(m, "ambiguity_status", "ok") or "ok").strip().lower()
            if amb != "ok":
                continue
        src = str(getattr(m, "canonical_src", "") or getattr(m, "src_surface", "") or "").strip()
        tgt = str(getattr(m, "tgt_text", "") or "").strip()
        if not src or not tgt:
            continue
        if len(src) > MAX_GLOSSARY_TERM_LEN or len(tgt) > MAX_GLOSSARY_TERM_LEN:
            continue
        if _CTRL_RE.search(src) or _CTRL_RE.search(tgt):
            continue
        if _UNSAFE_MARKER_RE.search(src) or _UNSAFE_MARKER_RE.search(tgt):
            continue
 # Reject comma/semicolon/arrow separators that could break prompt glossary syntax
        if any(sep in src or sep in tgt for sep in ("→", "、", "；", ";", "\n", "\r")):
            continue
        key = src.lower()
        if key in seen_src:
            continue
        pair_cost = len(src) + len(tgt) + 2
        if len(out) >= max_pairs or (used_chars + pair_cost) > max_total_chars:
            break
        seen_src.add(key)
        out.append((src, tgt))
        used_chars += pair_cost
    return out


def _uses_official_glossary_block(mt_obj: Any) -> bool:
    if mt_obj is None:
        return False
    gs = str(getattr(mt_obj, "glossary_style", "bracket") or "bracket").strip().lower()
    ps = str(getattr(mt_obj, "prompt_style", "") or "").strip().lower()
    return gs == "hy_official" or ps == "hy7b"


def _mt_preflight_fingerprint(mt_obj: Any) -> tuple[int, str, str, int, str]:
    return (
        id(mt_obj),
        str(getattr(mt_obj, "prompt_style", "hy") or "hy"),
        str(getattr(mt_obj, "glossary_style", "bracket") or "bracket"),
        int(getattr(mt_obj, "slot_n_ctx", 0) or 0),
        str(getattr(mt_obj, "model_path", "") or ""),
    )


def _inspect_prompt_builder_caps(prompt_builder: Callable[..., str]) -> tuple[bool, bool]:
    """Inspect prompt_builder signature WITHOUT catching arbitrary internal TypeErrors."""
    try:
        sig = inspect.signature(prompt_builder)
    except (TypeError, ValueError):
        return False, False
    params = list(sig.parameters.values())
    has_var_pos = any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params)
    has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params)
    pos_count = sum(
        1 for p in params if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    )
    accepts_pairs = ("glossary_pairs" in sig.parameters) or has_var_kw
    accepts_gs = has_var_pos or (pos_count >= 6) or ("glossary_style" in sig.parameters) or has_var_kw
    return accepts_pairs, accepts_gs


def _fn_accepts_kw(fn: Callable[..., Any], kw_name: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    if kw_name in sig.parameters:
        return True
    return any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())


def _compose_active_context(base_ctx: str, glossary_pairs: list[tuple[str, str]]) -> str:
    parts: list[str] = []
    bc = base_ctx.strip()
    if bc:
        parts.append(bc)
    if glossary_pairs:
        parts.append("术语参考：" + "、".join(f"{s}→{t}" for s, t in glossary_pairs))
    return "；".join(parts)


@dataclass(frozen=True)
class ProPackActiveValidatedConfig:
    mode: str  # "off" | "active" | "disabled"
    error_code: str
    db_path: Path | None = None
    manifest_path: Path | None = None
    profile: str = "off"
    scope_id: str = ""
    patch_version: str = ""
    strategy: str = "hybrid_lock_plus_glossary"


def validate_pro_pack_active_config(switches: dict[str, Any]) -> ProPackActiveValidatedConfig:
    """Strictly validate Active Pro Pack switches (never trusts dev-unapproved flags)."""
    if not isinstance(switches, dict):
        return ProPackActiveValidatedConfig(mode="off", error_code="")
    raw_en = switches.get("proPackEnabled", False)
    raw_sh = switches.get("proPackShadowMode", False)
    if type(raw_en) is not bool or type(raw_sh) is not bool:
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not raw_en and not raw_sh:
        return ProPackActiveValidatedConfig(mode="off", error_code="")
    if raw_en and raw_sh:
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_conflict_both_enabled")
    if not raw_en and raw_sh:
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")

    str_fields = (
        "proPackDbPath",
        "proPackManifestPath",
        "proPackProfile",
        "proPackGameId",
        "proPackPatchVersion",
        "proPackStrategy",
    )
    for k in str_fields:
        if k not in switches or type(switches[k]) is not str:
            return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")

    profile = switches["proPackProfile"].strip()
    strategy = switches["proPackStrategy"].strip()
    scope_id = switches["proPackGameId"].strip().lower()
    patch_version = switches["proPackPatchVersion"].strip()
    db_str = switches["proPackDbPath"].strip()
    mf_str = switches["proPackManifestPath"].strip()

    if profile not in _routing.VALID_PRO_PROFILES or strategy != "hybrid_lock_plus_glossary":
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not _routing.GAME_ID_RE.fullmatch(scope_id):
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not _routing.is_valid_patch_for_profile(profile, patch_version):
        return ProPackActiveValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not db_str:
        return ProPackActiveValidatedConfig(mode="disabled", error_code="pack_path_missing")
    if not mf_str:
        return ProPackActiveValidatedConfig(mode="disabled", error_code="manifest_missing")

    raw_db = Path(db_str)
    raw_mf = Path(mf_str)
    db_p = raw_db if raw_db.is_absolute() else (LAB_ROOT / raw_db)
    mf_p = raw_mf if raw_mf.is_absolute() else (LAB_ROOT / raw_mf)
    if not db_p.is_file():
        return ProPackActiveValidatedConfig(mode="disabled", error_code="pack_path_missing")
    if not mf_p.is_file():
        return ProPackActiveValidatedConfig(mode="disabled", error_code="manifest_missing")

    return ProPackActiveValidatedConfig(
        mode="active",
        error_code="",
        db_path=db_p,
        manifest_path=mf_p,
        profile=profile,
        scope_id=scope_id,
        patch_version=patch_version,
        strategy=strategy,
    )


class ProPackActiveController:
    """Synchronous verified single-shot Active Pro Pack controller with graceful drain shutdown."""

    def __init__(
        self,
        config: ProPackActiveValidatedConfig,
        *,
        log_path: Path | None = None,
        registry_path: Path | None = None,
        allow_custom_registry_root: bool = False,
        allow_synthetic_fixture: bool = False,
    ) -> None:
        self.config = config
        self.log_path = Path(log_path) if log_path is not None else DEFAULT_ACTIVE_LOG_PATH
        self._writer = _telemetry.SafeJsonlTelemetryWriter(self.log_path, max_bytes=ACTIVE_LOG_MAX_BYTES)
        self._run_id = secrets.token_hex(6)
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._closed = False
        self._inflight_count = 0
        self._seq = 0

        self._state = "FAILED"
        self._init_error = config.error_code
        self._pack_version = ""
        self._pack_sha256_12 = ""
        self.identity_token = ""
        self._pack: Any = None
        self._scope: Any = None
        self._arena_cls: Any = None
        self._apply_entity_locks: Any = None
        self._verify_and_restore: Any = None
        self._academic_guard: Any = None

        self._stats: dict[str, int] = {
            "active_verified_pass": 0,
            "active_verify_failed": 0,
            "active_infra_error": 0,
            "active_skipped_budget": 0,
            "active_skipped_size": 0,
            "active_skipped_route": 0,
            "active_skipped_image": 0,
            "active_skipped_closed": 0,
            "locked_terms_total": 0,
            "glossary_pairs_total": 0,
            "log_write_failed": 0,
        }

        if config.mode != "active":
            self._state = "STOPPED"
            return

        try:
            _, pol_mod, kn_mod, ver_mod = _load_active_pro_modules()
            pack = kn_mod.ReadOnlyKnowledgePack(
                config.db_path,
                config.manifest_path,
                allow_legacy_v1=False,
                mode="active",
                registry_path=Path(registry_path) if registry_path is not None else None,
                allow_custom_registry_root=allow_custom_registry_root is True,
                allow_synthetic_fixture=allow_synthetic_fixture is True,
                expected_profile=config.profile,
                expected_scope_type=_routing.profile_to_scope_type(config.profile),
                expected_scope_id=config.scope_id,
                expected_patch_version=config.patch_version,
                expected_src_lang="en",
                expected_tgt_lang="zh-cn",
                close_after_snapshot=True,
            )
            acad_mod = _load_academic_guard_module() if config.profile == "academic_strict" else None
            pv = str(pack.manifest.get("pack_version") or "")
            self._pack = pack
            self._scope = _routing.build_scope_key(
                pol_mod.ScopeKey,
                profile=config.profile,
                scope_id=config.scope_id,
                patch_version=config.patch_version,
                pack_sha256=pack.db_sha256,
            )
            self._arena_cls = kn_mod.PlaceholderArena
            self._apply_entity_locks = kn_mod.apply_entity_locks
            self._verify_and_restore = ver_mod.verify_and_restore
            self._academic_guard = acad_mod
            self._pack_version = pv if _telemetry.V2_PACK_VERSION_RE.fullmatch(pv) else ""
            self._pack_sha256_12 = pack.db_sha256[:12]
            self.identity_token = (
                f"{self._pack_version}:{self._pack_sha256_12}:{config.profile}:{config.scope_id}:{config.patch_version}"
            )
            self._init_error = ""
            self._state = "RUNNING"
        except BaseException as exc:
            self._state = "FAILED"
            self._init_error = _map_load_exception_to_code(exc)

    def is_running(self) -> bool:
        with self._lock:
            return self._state == "RUNNING" and not self._closed

    def is_candidate(self, *, kind: str, lang: Any, domain_hint: Any, image: bool = False) -> bool:
        """Shared routing check used by `lab_daemon.py` (including `batchTranslate` pre-split)."""
        if image or not self.is_running():
            return False
        return _routing.is_request_routable_for_pro_pack(
            kind=kind,
            lang=lang,
            domain_hint=domain_hint,
            profile=self.config.profile,
            scope_id=self.config.scope_id,
            patch_version=self.config.patch_version,
            expected_src_lang="en",
        )

    def _write_log(self, rec: dict[str, Any]) -> None:
        safe = {
            "ts": _telemetry.safe_float(time.time(), 3),
            "run_id": self._run_id,
            "active_seq": int(rec.get("active_seq", 0)),
            "kind": _telemetry.sanitize_enum(rec.get("kind", ""), _telemetry.ALLOWED_KINDS, "other"),
            "outcome": _telemetry.sanitize_enum(rec.get("outcome", "active_infra_error"), _telemetry.ALLOWED_ACTIVE_OUTCOMES, "active_infra_error"),
            "pack_version": self._pack_version if _telemetry.V2_PACK_VERSION_RE.fullmatch(self._pack_version) else "",
            "pack_sha256_12": self._pack_sha256_12,
            "issue_codes": _telemetry.sanitize_issue_codes(rec.get("issue_codes", ())),
            "risk_codes": _telemetry.sanitize_risk_codes(rec.get("risk_codes", ())),
            "error_code": _telemetry.sanitize_enum(rec.get("error_code", ""), _telemetry.ALLOWED_ERROR_CODES, "worker_exception"),
            "locked_count": max(0, int(rec.get("locked_count", 0))),
            "glossary_count": max(0, int(rec.get("glossary_count", 0))),
            "degraded_glossary": bool(rec.get("degraded_glossary", False)),
            "degraded_context": bool(rec.get("degraded_context", False)),
            "match_ms": _telemetry.safe_float(rec.get("match_ms", 0.0), 2),
            "infer_ms": _telemetry.safe_float(rec.get("infer_ms", 0.0), 2),
            "verify_ms": _telemetry.safe_float(rec.get("verify_ms", 0.0), 2),
            "text_len": max(0, int(rec.get("text_len", 0))),
            "out_len": max(0, int(rec.get("out_len", 0))),
        }
        if not self._writer.write_record(safe):
            with self._lock:
                self._stats["log_write_failed"] += 1

    @staticmethod
    def _min_predict_for(protected_src: str) -> int:
        return max(16, min(192, int(len(protected_src) * 0.35) + 12))

    def _preflight_budget(
        self,
        *,
        protected_src: str,
        base_context: str,
        glossary_pairs: list[tuple[str, str]],
        kind: str,
        emotion: str,
        mt_obj: Any,
        prompt_builder: Callable[..., str],
        deadline_mono: float | None,
    ) -> tuple[bool, str, list[tuple[str, str]], bool, bool]:
        """Full final prompt budget preflight (degrade glossary -> context; never drop placeholders)."""
        min_req = self._min_predict_for(protected_src)
        pb_accepts_pairs, pb_accepts_gs = _inspect_prompt_builder_caps(prompt_builder)

        def _fits(ctx_s: str, pairs_s: list[tuple[str, str]]) -> bool:
            ps = str(getattr(mt_obj, "prompt_style", "hy"))
            gs = str(getattr(mt_obj, "glossary_style", "bracket") or "bracket")
            if pb_accepts_pairs:
                if pb_accepts_gs:
                    prompt_str = prompt_builder(
                        protected_src, ctx_s, kind, emotion, ps, gs, glossary_pairs=pairs_s
                    )
                else:
                    prompt_str = prompt_builder(
                        protected_src, ctx_s, kind, emotion, ps, glossary_pairs=pairs_s
                    )
            else:
                composed_s = _compose_active_context(ctx_s, pairs_s)
                if pb_accepts_gs and gs != "bracket":
                    prompt_str = prompt_builder(protected_src, composed_s, kind, emotion, ps, gs)
                else:
                    prompt_str = prompt_builder(protected_src, composed_s, kind, emotion, ps)
            if hasattr(mt_obj, "_compute_n_predict"):
                n_pred = int(mt_obj._compute_n_predict(prompt_str, protected_src, min_pred=min_req, deadline_mono=deadline_mono))
                return n_pred >= min_req
 # Fallback matching IsolatedLlamaServer estimate semantics for MockLlamaServer
            slot_ctx = int(getattr(mt_obj, "slot_n_ctx", 256) or 256)
            est_tok = max(1, (len(prompt_str) + 1) // 2)
            return (slot_ctx - (est_tok + 8)) >= min_req

        def _ret_ctx(ctx_s: str, pairs_s: list[tuple[str, str]]) -> str:
 # Physically keep trusted glossary_pairs separate from external base_context when builder supports it.
            return ctx_s if pb_accepts_pairs else _compose_active_context(ctx_s, pairs_s)

        cur_pairs = list(glossary_pairs)
        cur_ctx = base_context.strip()[:MAX_ACTIVE_CONTEXT_CHARS]
        degraded_g = False
        degraded_c = False

 # 1) Full glossary + context
        if _fits(cur_ctx, cur_pairs):
            return True, _ret_ctx(cur_ctx, cur_pairs), cur_pairs, False, False

 # 2) Drop optional glossary pairs one by one until empty
        while cur_pairs:
            cur_pairs.pop()
            degraded_g = True
            if _fits(cur_ctx, cur_pairs):
                return True, _ret_ctx(cur_ctx, cur_pairs), cur_pairs, degraded_g, False

 # 3) Shrink/remove optional context
        if cur_ctx:
            degraded_c = True
            half = cur_ctx[: len(cur_ctx) // 2].strip()
            if half and _fits(half, []):
                return True, half, [], degraded_g, True
            if _fits("", []):
                return True, "", [], degraded_g, True

 # 4) Even with empty glossary & context it does not fit -> exit Active BEFORE generation!
        return False, "", [], degraded_g, degraded_c

    def execute_request(
        self,
        *,
        text: str,
        context: str,
        kind: str,
        lang: str,
        domain_hint: str,
        image: bool,
        emotion: str,
        timeout: float,
        cancel_handle: Any,
        slot_id_override: int | None,
        deadline_mono: float | None,
        infer_prepared_fn: Callable[..., tuple[str, float, bool, str, Any, Any]],
        prompt_builder: Callable[..., str],
        non_cacheable_snap_fn: Callable[[], Any],
        mt_probe_fn: Callable[[], Any],
    ) -> tuple[str, float, bool, str, Any, bool, str] | None:
        """Execute single-shot verified Active flow.

        Returns `None` when safely skipped BEFORE generation (caller proceeds with normal baseline).
        Returns `(zh, ms, ok, tier, snap, terminal, reason)` once Active takes ownership of generation.
        """
        with self._lock:
            if self._closed or self._state != "RUNNING":
                self._stats["active_skipped_closed"] += 1
                return None
            self._inflight_count += 1
            self._seq += 1
            seq = self._seq
        try:
            if image:
                with self._lock:
                    self._stats["active_skipped_image"] += 1
                return None
            if not _routing.is_request_routable_for_pro_pack(
                kind=kind,
                lang=lang,
                domain_hint=domain_hint,
                profile=self.config.profile,
                scope_id=self.config.scope_id,
                patch_version=self.config.patch_version,
                expected_src_lang="en",
            ):
                with self._lock:
                    self._stats["active_skipped_route"] += 1
                return None
            if len(text) > MAX_ACTIVE_WORK_CHARS:
                with self._lock:
                    self._stats["active_skipped_size"] += 1
                self._write_log({
                    "active_seq": seq,
                    "kind": kind,
                    "outcome": "active_skipped_size",
                    "text_len": len(text),
                })
                return None

            t_m = time.perf_counter()
            safe_ctx = context[:MAX_ACTIVE_CONTEXT_CHARS] if type(context) is str else ""
            arena = self._arena_cls(text)
            if self.config.profile == "academic_strict" and self._academic_guard is not None:
                prot_res = self._academic_guard.protect_academic_spans(text, arena)
                protected_src = prot_res.protected_text
                plan = self._pack.match(
                    text,
                    scope=self._scope,
                    src_lang="en",
                    tgt_lang="zh-cn",
                    context=safe_ctx,
                    allow_direct=False,
                )
                locked_terms: list[Any] = []
                glossary_terms = list(plan.matched_terms)
            else:
                plan = self._pack.match(
                    text,
                    scope=self._scope,
                    src_lang="en",
                    tgt_lang="zh-cn",
                    context=safe_ctx,
                    allow_direct=False,
                )
                protected_src, locked_terms, glossary_terms = self._apply_entity_locks(
                    text, plan.matched_terms, arena
                )
            mt_probe = mt_probe_fn()
            pb_accepts_pairs, _ = _inspect_prompt_builder_caps(prompt_builder)
            exclude_amb = _uses_official_glossary_block(mt_probe)
            glossary_pairs = project_glossary_pairs(glossary_terms, exclude_ambiguous=exclude_amb)
            match_ms = (time.perf_counter() - t_m) * 1000.0

            min_req_tokens = self._min_predict_for(protected_src)
            preflight_box: dict[str, Any] = {
                "final_pairs": list(glossary_pairs),
                "deg_g": False,
                "deg_c": False,
            }
            probe_fp = _mt_preflight_fingerprint(mt_probe) if mt_probe is not None else None
            if mt_probe is not None:
                fits, final_ctx, final_pairs, deg_g, deg_c = self._preflight_budget(
                    protected_src=protected_src,
                    base_context=safe_ctx,
                    glossary_pairs=glossary_pairs,
                    kind=kind,
                    emotion=emotion,
                    mt_obj=mt_probe,
                    prompt_builder=prompt_builder,
                    deadline_mono=deadline_mono,
                )
                if not fits:
                    with self._lock:
                        self._stats["active_skipped_budget"] += 1
                    self._write_log({
                        "active_seq": seq,
                        "kind": kind,
                        "outcome": "active_skipped_budget",
                        "error_code": "active_budget_exceeded",
                        "locked_count": len(locked_terms),
                        "glossary_count": len(final_pairs),
                        "degraded_glossary": deg_g,
                        "degraded_context": deg_c,
                        "match_ms": match_ms,
                        "text_len": len(text),
                    })
                    return None
                preflight_box["final_pairs"] = final_pairs
                preflight_box["deg_g"] = deg_g
                preflight_box["deg_c"] = deg_c
            else:
                final_pairs = list(glossary_pairs)
                final_ctx = safe_ctx if pb_accepts_pairs else _compose_active_context(safe_ctx, glossary_pairs)

 # Always verify inside real MT lease (covers BOTH cold-start AND hot-path profile/model switches).
            def _lease_preflight(real_mt: Any) -> tuple[bool, str, list[tuple[str, str]]]:
                if probe_fp is not None and _mt_preflight_fingerprint(real_mt) == probe_fp:
                    return True, final_ctx, list(preflight_box["final_pairs"])
                exclude_amb_r = _uses_official_glossary_block(real_mt)
                pairs_for_mt = project_glossary_pairs(glossary_terms, exclude_ambiguous=exclude_amb_r)
                fits_r, ctx_r, pairs_r, dg_r, dc_r = self._preflight_budget(
                    protected_src=protected_src,
                    base_context=safe_ctx,
                    glossary_pairs=pairs_for_mt,
                    kind=kind,
                    emotion=emotion,
                    mt_obj=real_mt,
                    prompt_builder=prompt_builder,
                    deadline_mono=deadline_mono,
                )
                preflight_box["final_pairs"] = pairs_r
                preflight_box["deg_g"] = dg_r
                preflight_box["deg_c"] = dc_r
                return fits_r, ctx_r, pairs_r

 # Single-shot controlled generation (max_attempts=1, no chunk/retry/echo-retry/partial)
            infer_kwargs: dict[str, Any] = {
                "protected_src": protected_src,
                "context": final_ctx,
                "kind": kind,
                "emotion": emotion,
                "timeout": timeout,
                "cancel_handle": cancel_handle,
                "slot_id_override": slot_id_override,
                "deadline_mono": deadline_mono,
            }
            if _fn_accepts_kw(infer_prepared_fn, "glossary_pairs"):
                infer_kwargs["glossary_pairs"] = list(preflight_box["final_pairs"])
            if _fn_accepts_kw(infer_prepared_fn, "preflight_fn"):
                infer_kwargs["preflight_fn"] = _lease_preflight
                infer_kwargs["min_predict_tokens"] = min_req_tokens
            elif getattr(infer_prepared_fn, "__name__", "") == "_infer_prepared_request":
                infer_kwargs["min_predict_tokens"] = min_req_tokens

            raw_zh, infer_ms, infer_ok, lease_err, snap, _mt_used = infer_prepared_fn(**infer_kwargs)
            final_pairs = preflight_box["final_pairs"]
            deg_g = bool(preflight_box["deg_g"])
            deg_c = bool(preflight_box["deg_c"])

            if not infer_ok and lease_err == "active_budget_exceeded":
                with self._lock:
                    self._stats["active_skipped_budget"] += 1
                self._write_log({
                    "active_seq": seq,
                    "kind": kind,
                    "outcome": "active_skipped_budget",
                    "error_code": "active_budget_exceeded",
                    "locked_count": len(locked_terms),
                    "glossary_count": len(final_pairs),
                    "degraded_glossary": deg_g,
                    "degraded_context": deg_c,
                    "match_ms": match_ms,
                    "text_len": len(text),
                })
                return None

            if not infer_ok:
                mt_stats = _mt_used.get_last_stats() if _mt_used is not None and hasattr(_mt_used, "get_last_stats") else {}
                is_limit = isinstance(mt_stats, dict) and str(mt_stats.get("stop_type") or "") == "limit"
                err_code = "pro_active_output_limit" if is_limit else "pro_active_infra_error"
                with self._lock:
                    self._stats["active_infra_error"] += 1
                self._write_log({
                    "active_seq": seq,
                    "kind": kind,
                    "outcome": "active_infra_error",
                    "error_code": err_code,
                    "locked_count": len(locked_terms),
                    "glossary_count": len(final_pairs),
                    "degraded_glossary": deg_g,
                    "degraded_context": deg_c,
                    "match_ms": match_ms,
                    "infer_ms": infer_ms,
                    "text_len": len(text),
                })
                return (
                    "",
                    infer_ms,
                    False,
                    "pro_active_infra_error",
                    non_cacheable_snap_fn(),
                    True,
                    "pro_active_output_limit" if is_limit else (lease_err or err_code),
                )

            t_v = time.perf_counter()
            vrep = self._verify_and_restore(
                raw_source=text,
                protected_source=protected_src,
                candidate_raw_output=raw_zh,
                arena=arena,
                trim_cjk_entity_spaces=True,
            )
            verify_ms = (time.perf_counter() - t_v) * 1000.0

            if vrep.passed:
                with self._lock:
                    self._stats["active_verified_pass"] += 1
                    self._stats["locked_terms_total"] += len(locked_terms)
                    self._stats["glossary_pairs_total"] += len(final_pairs)
                self._write_log({
                    "active_seq": seq,
                    "kind": kind,
                    "outcome": "active_verified_pass",
                    "risk_codes": vrep.semantic_risk_flags,
                    "locked_count": len(locked_terms),
                    "glossary_count": len(final_pairs),
                    "degraded_glossary": deg_g,
                    "degraded_context": deg_c,
                    "match_ms": match_ms,
                    "infer_ms": infer_ms,
                    "verify_ms": verify_ms,
                    "text_len": len(text),
                    "out_len": len(vrep.restored_text),
                })
                return (
                    vrep.restored_text,
                    infer_ms,
                    True,
                    "pro_active_verified",
                    snap,
                    False,
                    "",
                )

            with self._lock:
                self._stats["active_verify_failed"] += 1
            self._write_log({
                "active_seq": seq,
                "kind": kind,
                "outcome": "active_verify_failed",
                "issue_codes": vrep.all_blocking_issues,
                "risk_codes": vrep.semantic_risk_flags,
                "error_code": "pro_verify_failed",
                "locked_count": len(locked_terms),
                "glossary_count": len(final_pairs),
                "degraded_glossary": deg_g,
                "degraded_context": deg_c,
                "match_ms": match_ms,
                "infer_ms": infer_ms,
                "verify_ms": verify_ms,
                "text_len": len(text),
                "out_len": len(raw_zh),
            })
            return (
                "",
                infer_ms,
                False,
                "pro_verify_failed",
                non_cacheable_snap_fn(),
                True,
                "pro_verify_failed",
            )
        except BaseException:
            with self._lock:
                self._stats["active_infra_error"] += 1
            self._write_log({
                "active_seq": seq,
                "kind": kind,
                "outcome": "active_infra_error",
                "error_code": "pro_active_infra_error",
                "text_len": len(text),
            })
            return (
                "",
                0.0,
                False,
                "pro_active_infra_error",
                non_cacheable_snap_fn(),
                True,
                "pro_active_infra_error",
            )
        finally:
            with self._cond:
                self._inflight_count = max(0, self._inflight_count - 1)
                if self._inflight_count == 0:
                    self._cond.notify_all()

    def health_snapshot(self) -> dict[str, Any]:
        with self._lock:
            return {
                "mode": self.config.mode,
                "state": self._state,
                "active": (self._state == "RUNNING" and not self._closed),
                "error_code": _telemetry.sanitize_enum(self._init_error, _telemetry.ALLOWED_ERROR_CODES, "worker_exception"),
                "pack_version": self._pack_version if _telemetry.V2_PACK_VERSION_RE.fullmatch(self._pack_version) else "",
                "pack_sha256_12": self._pack_sha256_12,
                "worker_alive": (self._inflight_count > 0),
                "stats": {k: int(v) for k, v in self._stats.items()},
            }

    def stop(self, timeout_s: float = 2.0) -> dict[str, Any]:
        """Idempotent bounded drain waiting for in-flight Active requests outside hub locks ()."""
        deadline = time.monotonic() + max(0.05, float(timeout_s))
        with self._cond:
            self._closed = True
            if self._state != "FAILED":
                self._state = "STOPPING"
            while self._inflight_count > 0:
                rem = deadline - time.monotonic()
                if rem <= 0.0:
                    break
                self._cond.wait(timeout=rem)
            still_inflight = self._inflight_count > 0
            if not still_inflight and self._state != "FAILED":
                self._state = "STOPPED"
        return {
            "pro_pack_stop_ok": not still_inflight,
            "pro_pack_worker_alive": still_inflight,
            "pro_pack_stop_error": "active_stop_timeout" if still_inflight else "",
        }
