""" Stage 1 CPU-only Pro Pack Shadow Controller & Strict Whitelist Privacy Serializer.

Hard guarantees:
  - Never imported when `proPackEnabled=false` and `proPackShadowMode=false` (default off).
  - Never imports `pro_pipeline`, `academic_guard`, or `pro_model_adapter` (P2-14).
  - Explicit lifecycle state machine: `STARTING -> RUNNING -> STOPPING -> STOPPED` / `FAILED`.
    Submissions are ONLY accepted & enqueued atomically under `_state_lock` when `state == "RUNNING"`.
  - Single daemon worker thread opens read-only v2 SQLite via validated `DevUnapprovedShadowContext`,
    compiles frozen in-memory snapshot, and closes SQLite immediately on that same thread.
  - Strict fixed-whitelist JSONL telemetry: internal `run_id + shadow_seq` only, strict `b-[0-9a-f]{16}`
    `pack_version`, NEVER logs external `traceId`, raw text, translation text, context, matched surfaces,
    exception text, or local host file paths.
"""
from __future__ import annotations

import importlib.util
import json
import queue
import secrets
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pro_pack_routing as _routing
import pro_pack_telemetry as _telemetry

HOST_DIR = Path(__file__).resolve().parent
LAB_ROOT = HOST_DIR.parent
PRO_PACK_DIR = HOST_DIR / "pro_pack"
DEFAULT_SHADOW_LOG_PATH = LAB_ROOT / "logs" / "pro-pack-shadow.jsonl"
SHADOW_LOG_MAX_BYTES = _telemetry.LOG_MAX_BYTES

MAX_SHADOW_WORK_CHARS = 4000
MAX_SHADOW_OUT_CHARS = 8000
MAX_SHADOW_CONTEXT_CHARS = 256
MAX_SHADOW_AGE_MS = 5000.0
MAX_META_STR_LEN = _routing.MAX_META_STR_LEN

GAME_ID_RE = _routing.GAME_ID_RE
PATCH_RE = _routing.GAME_PATCH_RE
V2_PACK_VERSION_RE = _telemetry.V2_PACK_VERSION_RE

ALLOWED_KINDS = _telemetry.ALLOWED_KINDS
ALLOWED_CORPUS_TIERS = _telemetry.ALLOWED_CORPUS_TIERS
ALLOWED_OUTCOMES = _telemetry.ALLOWED_SHADOW_OUTCOMES
ALLOWED_ISSUE_CODES = _telemetry.ALLOWED_ISSUE_CODES
ALLOWED_RISK_CODES = _telemetry.ALLOWED_RISK_CODES
ALLOWED_ERROR_CODES = _telemetry.ALLOWED_ERROR_CODES

_sanitize_enum = _telemetry.sanitize_enum
_sanitize_issue_codes = _telemetry.sanitize_issue_codes
_sanitize_risk_codes = _telemetry.sanitize_risk_codes
_safe_float = _telemetry.safe_float


def _map_load_exception_to_code(exc: BaseException) -> str:
    if isinstance(exc, FileNotFoundError):
        msg = str(exc).lower()
        return "manifest_missing" if "manifest" in msg else "pack_path_missing"
    if isinstance(exc, json.JSONDecodeError):
        return "manifest_invalid_json"
    if isinstance(exc, PermissionError):
        return "license_not_approved"
    msg = str(exc).lower()
    if "registry_invalid_json" in msg:
        return "registry_invalid_json"
    if "pack_file_too_large" in msg:
        return "pack_file_too_large"
    if "sha-256" in msg or "sha256" in msg:
        return "sha256_mismatch"
    if "schema_unsupported" in msg:
        return "schema_unsupported"
    if "identity_mismatch" in msg:
        return "identity_mismatch"
    if "unsafe_regex" in msg or "unsupported_counter_example_mode" in msg:
        return "invalid_regex_policy"
    if "manifest_invalid_json" in msg:
        return "manifest_invalid_json"
    return "sqlite_open_failed"


_MOD_LOCK = threading.Lock()
_LOADED_PRO_MODS: tuple[Any, Any, Any, Any] | None = None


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


def _load_policy_paths_module() -> Any:
    with _MOD_LOCK:
        return _load_one_pro_module("pro_pack_policy_paths", PRO_PACK_DIR / "pro_pack_policy_paths.py")


def _load_academic_guard_module() -> Any:
    """Lazily load `academic_guard` ONLY when profile == `academic_strict`."""
    with _MOD_LOCK:
        return _load_one_pro_module("academic_guard", PRO_PACK_DIR / "academic_guard.py")


def _load_stage1_pro_modules() -> tuple[Any, Any, Any, Any]:
    """Lazily load ONLY `pro_pack_policy_paths`, `pro_policy`, `pro_knowledge`, and `pro_verifier`
    without polluting sys.path and without importing `pro_pipeline`/`academic_guard`/`pro_model_adapter`."""
    global _LOADED_PRO_MODS
    if _LOADED_PRO_MODS is not None:
        return _LOADED_PRO_MODS
    with _MOD_LOCK:
        if _LOADED_PRO_MODS is not None:
            return _LOADED_PRO_MODS
        paths_mod = _load_one_pro_module("pro_pack_policy_paths", PRO_PACK_DIR / "pro_pack_policy_paths.py")
        pol = _load_one_pro_module("pro_policy", PRO_PACK_DIR / "pro_policy.py")
        kn = _load_one_pro_module("pro_knowledge", PRO_PACK_DIR / "pro_knowledge.py")
        ver = _load_one_pro_module("pro_verifier", PRO_PACK_DIR / "pro_verifier.py")
        _LOADED_PRO_MODS = (paths_mod, pol, kn, ver)
        return _LOADED_PRO_MODS


@dataclass(frozen=True)
class ProPackValidatedConfig:
    mode: str  # "off" | "shadow" | "disabled"
    error_code: str
    db_path: Path | None = None
    manifest_path: Path | None = None
    profile: str = "off"
    game_id: str = ""
    patch_version: str = ""
    strategy: str = "hybrid_lock_plus_glossary"
    queue_max: int = 4
    allow_unapproved_dev_shadow: bool = False
    dev_scratch_root: Path | None = None


def validate_pro_pack_config(switches: dict[str, Any]) -> ProPackValidatedConfig:
    """Strictly validate all Pro Pack switches with zero implicit type coercion ()."""
    if not isinstance(switches, dict):
        return ProPackValidatedConfig(mode="off", error_code="")

    raw_en = switches.get("proPackEnabled", False)
    raw_sh = switches.get("proPackShadowMode", False)
    raw_dev = switches.get("proPackAllowUnapprovedDevShadow", False)
    if type(raw_en) is not bool or type(raw_sh) is not bool or type(raw_dev) is not bool:
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")

    if not raw_en and not raw_sh:
        return ProPackValidatedConfig(mode="off", error_code="")
    if raw_en and raw_sh:
        return ProPackValidatedConfig(mode="disabled", error_code="config_conflict_both_enabled")
    if raw_en and not raw_sh:
        return ProPackValidatedConfig(mode="disabled", error_code="pro_pack_active_deferred_w54")

    raw_qmax = switches.get("proPackShadowQueueMax", 4)
    if type(raw_qmax) is not int or not (1 <= raw_qmax <= 64):
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")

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
            return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")

    raw_scratch = switches.get("proPackDevScratchRoot", "")
    if type(raw_scratch) is not str:
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")

    profile = switches["proPackProfile"].strip()
    strategy = switches["proPackStrategy"].strip()
    game_id = switches["proPackGameId"].strip().lower()
    patch_version = switches["proPackPatchVersion"].strip()
    db_str = switches["proPackDbPath"].strip()
    mf_str = switches["proPackManifestPath"].strip()
    scratch_str = raw_scratch.strip()

    if profile not in _routing.VALID_PRO_PROFILES or strategy != "hybrid_lock_plus_glossary":
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not GAME_ID_RE.fullmatch(game_id):
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not _routing.is_valid_patch_for_profile(profile, patch_version):
        return ProPackValidatedConfig(mode="disabled", error_code="config_invalid_type")
    if not db_str:
        return ProPackValidatedConfig(mode="disabled", error_code="pack_path_missing")
    if not mf_str:
        return ProPackValidatedConfig(mode="disabled", error_code="manifest_missing")

    raw_db = Path(db_str)
    raw_mf = Path(mf_str)
    db_p = raw_db if raw_db.is_absolute() else (LAB_ROOT / raw_db)
    mf_p = raw_mf if raw_mf.is_absolute() else (LAB_ROOT / raw_mf)
    if not db_p.is_file():
        return ProPackValidatedConfig(mode="disabled", error_code="pack_path_missing")
    if not mf_p.is_file():
        return ProPackValidatedConfig(mode="disabled", error_code="manifest_missing")

    dev_root_p: Path | None = None
    if raw_dev:
 # Delegate to single unified policy module ( / #20)
        pp = _load_policy_paths_module()
        if not scratch_str or patch_version != pp.AUTHORIZED_DEV_PATCH:
            return ProPackValidatedConfig(mode="disabled", error_code="license_not_approved")
        cand_root = Path(scratch_str)
        if pp.has_link_or_reparse_component(pp.AUTHORIZED_DEV_SCRATCH_ROOT) or pp.has_link_or_reparse_component(cand_root):
            return ProPackValidatedConfig(mode="disabled", error_code="license_not_approved")
        try:
            resolved_root = cand_root.resolve()
            expected_root = pp.AUTHORIZED_DEV_SCRATCH_ROOT.resolve()
        except OSError:
            return ProPackValidatedConfig(mode="disabled", error_code="license_not_approved")
        if resolved_root != expected_root:
            return ProPackValidatedConfig(mode="disabled", error_code="license_not_approved")
        try:
            pp.assert_authorized_riot_path(db_p, kind="packs")
            pp.assert_authorized_riot_path(mf_p, kind="packs")
        except PermissionError:
            return ProPackValidatedConfig(mode="disabled", error_code="license_not_approved")
        dev_root_p = resolved_root

    return ProPackValidatedConfig(
        mode="shadow",
        error_code="",
        db_path=db_p,
        manifest_path=mf_p,
        profile=profile,
        game_id=game_id,
        patch_version=patch_version,
        strategy=strategy,
        queue_max=raw_qmax,
        allow_unapproved_dev_shadow=raw_dev,
        dev_scratch_root=dev_root_p,
    )


def _domain_hint_matches(
    domain_hint: str,
    game_id: str,
    patch_version: str,
    *,
    profile: str = "game_pro",
) -> bool:
    """Shared explicit domain_hint gate delegated to `pro_pack_routing` ()."""
    return _routing.domain_hint_matches_scope(
        domain_hint,
        profile=profile,
        scope_id=game_id,
        patch_version=patch_version,
    )


@dataclass(frozen=True)
class _ShadowJob:
    shadow_seq: int
    enqueued_mono: float
    work: str
    core_zh: str
    kind: str
    lang: str
    domain_hint: str
    corpus_tier: str
    context: str = ""  # In-memory bounded <=256 chars ONLY; NEVER persisted or logged!
    route_admitted: bool | None = None  # Precomputed from raw un-sanitized/un-truncated inputs in submit_outcome


class ProPackShadowController:
    """Thread-safe Stage 1 CPU-only shadow worker with explicit lifecycle & atomic submit/shutdown."""

    def __init__(
        self,
        config: ProPackValidatedConfig,
        *,
        log_path: Path | None = None,
        test_hooks: dict[str, Any] | None = None,
        allow_synthetic_fixture: bool = False,
        registry_path: Path | None = None,
        allow_custom_registry_root: bool = False,
    ) -> None:
        self.config = config
        self.log_path = Path(log_path) if log_path is not None else DEFAULT_SHADOW_LOG_PATH
        self._writer = _telemetry.SafeJsonlTelemetryWriter(self.log_path, max_bytes=SHADOW_LOG_MAX_BYTES)
        self._hooks = dict(test_hooks or {})
        self._allow_synthetic_fixture = allow_synthetic_fixture is True
        self._registry_path = Path(registry_path) if registry_path is not None else None
        self._allow_custom_registry_root = allow_custom_registry_root is True
        self._run_id = secrets.token_hex(6)
        self._state_lock = threading.Lock()
 # Explicit lifecycle state machine: STARTING -> RUNNING -> STOPPING -> STOPPED | FAILED
        self._state: str = "STARTING" if config.mode == "shadow" else "STOPPED"
        self._stop_event = threading.Event()
        self._ready_event = threading.Event()
        self._seq = 0
        self._init_error = config.error_code
        self._pack_version = ""
        self._pack_sha256_12 = ""
        self._queue: queue.Queue[_ShadowJob | None] = queue.Queue(maxsize=max(1, config.queue_max))
        self._worker: threading.Thread | None = None

        self._stats: dict[str, Any] = {
            "submitted": 0,
            "baseline_failed": 0,
            "shadow_skipped_image": 0,
            "shadow_skipped_size": 0,
            "shadow_skipped_age": 0,
            "shadow_skipped_batch": 0,
            "shadow_skipped_starting": 0,
            "shadow_skipped_failed": 0,
            "shadow_dropped_full": 0,
            "shadow_dropped_shutdown": 0,
            "shadow_worker_error": 0,
            "shadow_verified_pass": 0,
            "shadow_verified_fail": 0,
            "scope_matched_count": 0,
            "log_write_failed": 0,
            "direct_hit_executed": 0,
            "by_tier": {},
        }

        if config.mode == "shadow":
            self._worker = threading.Thread(
                target=self._worker_main,
                name="pro-pack-shadow",
                daemon=True,
            )
            self._worker.start()
        else:
            self._ready_event.set()

    def wait_ready(self, timeout_s: float = 5.0) -> bool:
        return self._ready_event.wait(timeout=max(0.05, float(timeout_s)))

    def record_batch_skip(self) -> None:
        with self._state_lock:
            if self._state in ("STARTING", "RUNNING"):
                self._stats["shadow_skipped_batch"] += 1

    def submit_outcome(
        self,
        *,
        work: str,
        core_zh: str,
        ok: bool,
        corpus_tier: str,
        kind: str,
        lang: str,
        domain_hint: str,
        image: bool,
        context: str = "",
    ) -> None:
        """Atomic non-blocking shadow sampling entrypoint (only enqueues when state == RUNNING)."""
        if self.config.mode != "shadow":
            return
 # Compute routing admission on RAW inputs BEFORE telemetry enum sanitization or length truncation.
        raw_kind = kind if type(kind) is str else ""
        raw_dh = domain_hint if type(domain_hint) is str else ""
        route_admitted = _routing.is_request_routable_for_pro_pack(
            kind=raw_kind,
            lang=lang,
            domain_hint=raw_dh,
            profile=self.config.profile,
            scope_id=self.config.game_id,
            patch_version=self.config.patch_version,
            expected_src_lang="en",
        )
 # Telemetry fields remain independently sanitized and bounded.
        safe_kind = _sanitize_enum(kind, ALLOWED_KINDS, "other")
        safe_tier = _sanitize_enum(corpus_tier, ALLOWED_CORPUS_TIERS, "other")
        safe_lang = _routing.normalize_source_lang(lang)
        safe_dh = _routing.normalize_pro_domain_hint(raw_dh)
        safe_ctx = context[:MAX_SHADOW_CONTEXT_CHARS] if type(context) is str else ""

 # Single atomic critical section prevents post-shutdown queue residual (P1 #8 & #9)
        with self._state_lock:
            if self._state == "STARTING":
                self._stats["shadow_skipped_starting"] += 1
                return
            if self._state == "FAILED":
                self._stats["shadow_skipped_failed"] += 1
                return
            if self._state != "RUNNING" or self._stop_event.is_set():
                return
 # Accounting order (#14): explicit baseline failure BEFORE image policy skip
            if not ok:
                self._stats["baseline_failed"] += 1
                return
            if image:
                self._stats["shadow_skipped_image"] += 1
                return
            w_s = work if type(work) is str else ""
            z_s = core_zh if type(core_zh) is str else ""
            if len(w_s) > MAX_SHADOW_WORK_CHARS or len(z_s) > MAX_SHADOW_OUT_CHARS:
                self._stats["shadow_skipped_size"] += 1
                return
            self._seq += 1
            job = _ShadowJob(
                shadow_seq=self._seq,
                enqueued_mono=time.monotonic(),
                work=w_s,
                core_zh=z_s,
                kind=safe_kind,
                lang=safe_lang,
                domain_hint=safe_dh,
                corpus_tier=safe_tier,
                context=safe_ctx,
                route_admitted=route_admitted,
            )
            try:
                self._queue.put_nowait(job)
                self._stats["submitted"] += 1
            except queue.Full:
                self._stats["shadow_dropped_full"] += 1

    def _write_sanitized_log(self, rec: dict[str, Any]) -> None:
        """Fixed-whitelist JSONL writer with strict `b-[0-9a-f]{16}` pack_version & 5 MiB rotation."""
        safe = {
            "ts": _safe_float(time.time(), 3),
            "run_id": self._run_id,
            "shadow_seq": int(rec.get("shadow_seq", 0)),
            "kind": _sanitize_enum(rec.get("kind", ""), ALLOWED_KINDS, "other"),
            "corpus_tier": _sanitize_enum(rec.get("corpus_tier", "off"), ALLOWED_CORPUS_TIERS, "other"),
            "outcome": _sanitize_enum(rec.get("outcome", "shadow_worker_error"), ALLOWED_OUTCOMES, "shadow_worker_error"),
            "scope_matched": bool(rec.get("scope_matched", False)),
            "pack_version": self._pack_version if V2_PACK_VERSION_RE.fullmatch(self._pack_version) else "",
            "pack_sha256_12": self._pack_sha256_12,
            "issue_codes": _sanitize_issue_codes(rec.get("issue_codes", ())),
            "risk_codes": _sanitize_risk_codes(rec.get("risk_codes", ())),
            "error_code": _sanitize_enum(rec.get("error_code", ""), ALLOWED_ERROR_CODES, "worker_exception"),
            "surface_match_count": max(0, int(rec.get("surface_match_count", 0))),
            "context_veto_count": max(0, int(rec.get("context_veto_count", 0))),
            "lock_eligible_count": max(0, int(rec.get("lock_eligible_count", 0))),
            "locked_count": max(0, int(rec.get("locked_count", 0))),
            "glossary_count": max(0, int(rec.get("glossary_count", 0))),
            "downgrade_count": max(0, int(rec.get("downgrade_count", 0))),
            "direct_hit_eligible": bool(rec.get("direct_hit_eligible", False)),
            "direct_hit_executed": 0,
            "match_ms": _safe_float(rec.get("match_ms", 0.0), 2),
            "verify_ms": _safe_float(rec.get("verify_ms", 0.0), 2),
            "text_len": max(0, int(rec.get("text_len", 0))),
            "out_len": max(0, int(rec.get("out_len", 0))),
        }
        if not self._writer.write_record(safe):
            with self._state_lock:
                self._stats["log_write_failed"] += 1

    def _drain_queue_on_exit(self) -> None:
        """Shared final queue drain guaranteeing zero lingering jobs or None sentinels after exit (#9)."""
        dropped = 0
        while True:
            try:
                item = self._queue.get_nowait()
                if item is not None:
                    dropped += 1
            except queue.Empty:
                break
        if dropped:
            with self._state_lock:
                self._stats["shadow_dropped_shutdown"] += dropped

    def _worker_main(self) -> None:
        pack = None
        entered_running = False
        try:
            on_init_enter = self._hooks.get("on_init_enter")
            if callable(on_init_enter):
                on_init_enter()
            if self._stop_event.is_set():
                return

            paths_mod, pol_mod, kn_mod, ver_mod = _load_stage1_pro_modules()
            ScopeKey = pol_mod.ScopeKey
            PlaceholderArena = kn_mod.PlaceholderArena
            ReadOnlyKnowledgePack = kn_mod.ReadOnlyKnowledgePack
            apply_entity_locks = kn_mod.apply_entity_locks
            verify_and_restore = ver_mod.verify_and_restore

            dev_ctx = None
            if self.config.allow_unapproved_dev_shadow and self.config.dev_scratch_root is not None:
                dev_ctx = paths_mod.DevUnapprovedShadowContext(
                    scratch_root=self.config.dev_scratch_root,
                    patch_version=self.config.patch_version,
                    read_only_shadow=True,
                )

            pack = ReadOnlyKnowledgePack(
                self.config.db_path,
                self.config.manifest_path,
                allow_legacy_v1=False,
                mode="shadow",
                registry_path=self._registry_path,
                allow_custom_registry_root=self._allow_custom_registry_root,
                allow_synthetic_fixture=self._allow_synthetic_fixture,
                expected_profile=self.config.profile,
                expected_scope_type=_routing.profile_to_scope_type(self.config.profile),
                expected_scope_id=self.config.game_id,
                expected_patch_version=self.config.patch_version,
                expected_src_lang="en",
                expected_tgt_lang="zh-cn",
                dev_shadow_context=dev_ctx,
                close_after_snapshot=True,
            )
            acad_guard_mod = _load_academic_guard_module() if self.config.profile == "academic_strict" else None

            pv = str(pack.manifest.get("pack_version") or "")
            with self._state_lock:
                if self._stop_event.is_set() or self._state != "STARTING":
                    return
                self._pack_version = pv if V2_PACK_VERSION_RE.fullmatch(pv) else ""
                self._pack_sha256_12 = pack.db_sha256[:12]
                self._init_error = ""
                self._state = "RUNNING"
                entered_running = True
            self._ready_event.set()

            scope = _routing.build_scope_key(
                ScopeKey,
                profile=self.config.profile,
                scope_id=self.config.game_id,
                patch_version=self.config.patch_version,
                pack_sha256=pack.db_sha256,
            )

            while not self._stop_event.is_set():
                try:
                    job = self._queue.get(timeout=0.25)
                except queue.Empty:
                    continue
                if job is None:
                    break
                if self._stop_event.is_set():
                    with self._state_lock:
                        self._stats["shadow_dropped_shutdown"] += 1
                    break
                try:
                    on_job_start = self._hooks.get("on_job_start")
                    if callable(on_job_start):
                        on_job_start(job.shadow_seq)
                    if self._stop_event.is_set():
                        with self._state_lock:
                            self._stats["shadow_dropped_shutdown"] += 1
                        break

                    age_ms = (time.monotonic() - job.enqueued_mono) * 1000.0
                    if age_ms > MAX_SHADOW_AGE_MS:
                        with self._state_lock:
                            self._stats["shadow_skipped_age"] += 1
                        self._write_sanitized_log({
                            "shadow_seq": job.shadow_seq,
                            "kind": job.kind,
                            "corpus_tier": job.corpus_tier,
                            "outcome": "shadow_skipped_age",
                            "text_len": len(job.work),
                            "out_len": len(job.core_zh),
                        })
                        continue

                    scope_matched = False
                    surface_match_count = 0
                    context_veto_count = 0
                    lock_eligible_count = 0
                    locked_count = 0
                    glossary_count = 0
                    downgrade_count = 0
                    direct_hit_eligible = False
                    match_ms = 0.0

                    admitted = (
                        job.route_admitted
                        if job.route_admitted is not None
                        else _routing.is_request_routable_for_pro_pack(
                            kind=job.kind,
                            lang=job.lang,
                            domain_hint=job.domain_hint,
                            profile=self.config.profile,
                            scope_id=self.config.game_id,
                            patch_version=self.config.patch_version,
                            expected_src_lang="en",
                        )
                    )
                    if admitted:
                        scope_matched = True
                        t_m = time.perf_counter()
                        arena_match = PlaceholderArena(job.work)
                        if self.config.profile == "academic_strict" and acad_guard_mod is not None:
                            acad_guard_mod.protect_academic_spans(job.work, arena_match)
                            plan = pack.match(
                                job.work,
                                scope=scope,
                                src_lang="en",
                                tgt_lang="zh-cn",
                                context=job.context,
                                allow_direct=False,
                            )
                            locked_terms = []
                            glossary_terms = list(plan.matched_terms)
                        else:
                            plan = pack.match(
                                job.work,
                                scope=scope,
                                src_lang="en",
                                tgt_lang="zh-cn",
                                context=job.context,
                                allow_direct=False,
                            )
                            _, locked_terms, glossary_terms = apply_entity_locks(job.work, plan.matched_terms, arena_match)
                        match_ms = (time.perf_counter() - t_m) * 1000.0
                        surface_match_count = plan.surface_match_count
                        context_veto_count = plan.context_veto_count
                        lock_eligible_count = plan.lock_eligible_count
                        locked_count = len(locked_terms)
                        glossary_count = len(glossary_terms)
                        downgrade_count = sum(1 for m in glossary_terms if m.downgrade_reason)
                        direct_hit_eligible = bool(plan.direct_hit_eligible)

                    t_v = time.perf_counter()
                    arena_verify = PlaceholderArena(job.work)
                    vrep = verify_and_restore(
                        raw_source=job.work,
                        protected_source=job.work,
                        candidate_raw_output=job.core_zh,
                        arena=arena_verify,
                    )
                    verify_ms = (time.perf_counter() - t_v) * 1000.0
                    outcome = "shadow_verified_pass" if vrep.passed else "shadow_verified_fail"

                    with self._state_lock:
                        self._stats[outcome] += 1
                        if scope_matched:
                            self._stats["scope_matched_count"] += 1
                        tier_bucket = self._stats["by_tier"].setdefault(job.corpus_tier, {"pass": 0, "fail": 0})
                        tier_bucket["pass" if vrep.passed else "fail"] += 1

                    self._write_sanitized_log({
                        "shadow_seq": job.shadow_seq,
                        "kind": job.kind,
                        "corpus_tier": job.corpus_tier,
                        "outcome": outcome,
                        "scope_matched": scope_matched,
                        "issue_codes": vrep.all_blocking_issues,
                        "risk_codes": vrep.semantic_risk_flags,
                        "error_code": "",
                        "surface_match_count": surface_match_count,
                        "context_veto_count": context_veto_count,
                        "lock_eligible_count": lock_eligible_count,
                        "locked_count": locked_count,
                        "glossary_count": glossary_count,
                        "downgrade_count": downgrade_count,
                        "direct_hit_eligible": direct_hit_eligible,
                        "match_ms": match_ms,
                        "verify_ms": verify_ms,
                        "text_len": len(job.work),
                        "out_len": len(job.core_zh),
                    })
                    on_job_done = self._hooks.get("on_job_done")
                    if callable(on_job_done):
                        on_job_done(job.shadow_seq)
                except BaseException:
                    with self._state_lock:
                        self._stats["shadow_worker_error"] += 1
                    self._write_sanitized_log({
                        "shadow_seq": job.shadow_seq,
                        "kind": job.kind,
                        "corpus_tier": job.corpus_tier,
                        "outcome": "shadow_worker_error",
                        "error_code": "worker_exception",
                        "text_len": len(job.work),
                        "out_len": len(job.core_zh),
                    })
        except BaseException as exc:
            err_code = _map_load_exception_to_code(exc) if not entered_running else "worker_exception"
            with self._state_lock:
                self._state = "FAILED"
                if not self._init_error:
                    self._init_error = err_code
                self._stats["shadow_worker_error"] += 1
 # Drain any pending items on fatal failure so no text lingers
            while True:
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    break
        finally:
            if pack is not None:
                try:
                    pack.close()
                except Exception:
                    pass
 # P1 (#9): Drain any leftover jobs or None sentinels right before worker exits
 # so even after an initial stop() join timeout, natural worker exit leaves qsize()==0!
            self._drain_queue_on_exit()
            with self._state_lock:
                if self._state != "FAILED":
                    self._state = "STOPPED"
            self._ready_event.set()

    def health_snapshot(self) -> dict[str, Any]:
        with self._state_lock:
            by_tier_copy = {k: dict(v) for k, v in self._stats["by_tier"].items()}
            return {
                "mode": self.config.mode,
                "state": self._state,
                "active": (self._state == "RUNNING"),
                "error_code": _sanitize_enum(self._init_error, ALLOWED_ERROR_CODES, "worker_exception"),
                "pack_version": self._pack_version if V2_PACK_VERSION_RE.fullmatch(self._pack_version) else "",
                "pack_sha256_12": self._pack_sha256_12,
                "worker_alive": bool(self._worker is not None and self._worker.is_alive()),
                "stats": {
                    k: (by_tier_copy if k == "by_tier" else int(v))
                    for k, v in self._stats.items()
                },
            }

    def stop(self, timeout_s: float = 2.0) -> dict[str, Any]:
        """Idempotent bounded shutdown sealing submissions atomically under `_state_lock` before join."""
        with self._state_lock:
            if self._state not in ("STOPPED", "FAILED"):
                self._state = "STOPPING"
            self._stop_event.set()
            worker = self._worker

 # Now no new submit_outcome can enqueue because state != RUNNING under _state_lock!
        self._drain_queue_on_exit()
        if worker is not None and worker.is_alive():
            try:
                self._queue.put_nowait(None)
            except queue.Full:
                pass
            worker.join(timeout=max(0.05, float(timeout_s)))

        still_alive = bool(worker is not None and worker.is_alive())
        if not still_alive:
            self._drain_queue_on_exit()
            with self._state_lock:
                if self._state != "FAILED":
                    self._state = "STOPPED"
        return {
            "pro_pack_stop_ok": not still_alive,
            "pro_pack_worker_alive": still_alive,
            "pro_pack_stop_error": "shadow_join_timeout" if still_alive else "",
        }
