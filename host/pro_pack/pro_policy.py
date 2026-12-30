#!/usr/bin/env python3
"""Route C Professional Translation Policy, Scope Isolation, and Cache Keys.

Self-contained zero-dependency policy module.
Enforces P0-2 (separate ScopeKey vs TranslationCacheKey with SHA-256, strict
scope validation) and P0-4 (explicit TranslationResult failure contract).
"""
from __future__ import annotations

import copy
import hashlib
import json
from dataclasses import dataclass, field
from typing import Any

POLICY_VERSION = "rc_pro_v1"

VALID_PROFILES = ("general_spoken", "game_pro", "academic_strict", "tech_dev")
VALID_STRATEGIES = ("none", "prompt_glossary", "entity_or_span_lock", "hybrid_lock_plus_glossary")
VALID_STATUSES = ("OK", "DIRECT_HIT", "VERIFICATION_FAILED", "INFRA_ERROR")


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_file(path: Any) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


@dataclass(frozen=True)
class ScopeKey:
    """Business and knowledge-pack isolation scope (NOT sufficient alone as result cache key)."""

    profile: str
    game_id: str = ""
    patch_version: str = ""
    discipline: str = ""
    doc_session_id: str = ""
    pack_sha256: str = ""
    policy_version: str = POLICY_VERSION

    def to_canonical_dict(self) -> dict[str, str]:
        return {
            "profile": str(self.profile or "").strip(),
            "game_id": str(self.game_id or "").strip().lower(),
            "patch_version": str(self.patch_version or "").strip(),
            "discipline": str(self.discipline or "").strip().lower(),
            "doc_session_id": str(self.doc_session_id or "").strip(),
            "pack_sha256": str(self.pack_sha256 or "").strip().lower(),
            "policy_version": str(self.policy_version or POLICY_VERSION).strip(),
        }

    def validate(
        self,
        *,
        require_pack_for_game: bool = False,
        require_doc_session_for_memory: bool = False,
        require_scope_id: bool = False,
    ) -> None:
        if self.profile not in VALID_PROFILES:
            raise ValueError(f"Unsupported profile: {self.profile!r}")
        if self.profile == "game_pro":
            if not self.game_id.strip() or not self.patch_version.strip():
                raise ValueError("game_pro requires non-empty game_id and patch_version")
            if require_pack_for_game and not self.pack_sha256.strip():
                raise ValueError("game_pro requires pack_sha256 when loading a knowledge pack")
        if self.profile == "academic_strict":
            if require_scope_id and (not self.discipline.strip() or not self.patch_version.strip()):
                raise ValueError("academic_strict requires non-empty discipline and patch_version")
            if require_doc_session_for_memory and not self.doc_session_id.strip():
                raise ValueError("academic_strict document memory requires non-empty doc_session_id")
        if self.profile == "tech_dev" and require_scope_id:
            if not self.discipline.strip() or not self.patch_version.strip():
                raise ValueError("tech_dev requires non-empty discipline and patch_version")


@dataclass(frozen=True)
class TranslationCacheKey:
    """Deterministic SHA-256 translation result cache key (P0-2).

    Strictly separates results by scope, language pair, exact source & context,
    model fingerprint, prompt version, injection strategy, decode config, and
    session glossary revision. Never uses Python runtime hash().
    """

    scope: ScopeKey
    src_lang: str
    tgt_lang: str
    src_text: str
    context_text: str = ""
    model_sha256: str = ""
    prompt_version: str = ""
    injection_strategy: str = "none"
    decode_config: dict[str, Any] = field(default_factory=dict)
    glossary_revision: int = 0
    allow_direct: bool = False
    kind: str = ""

    def canonical_payload(self) -> dict[str, Any]:
        return {
            "scope": self.scope.to_canonical_dict(),
            "src_lang": str(self.src_lang or "").strip().lower(),
            "tgt_lang": str(self.tgt_lang or "").strip().lower(),
            "src_sha256": sha256_text(str(self.src_text or "")),
            "context_sha256": sha256_text(str(self.context_text or "")),
            "model_sha256": str(self.model_sha256 or "").strip().lower(),
            "prompt_version": str(self.prompt_version or "").strip(),
            "injection_strategy": str(self.injection_strategy or "none").strip(),
            "decode_config": dict(self.decode_config or {}),
            "glossary_revision": int(self.glossary_revision),
            "allow_direct": bool(self.allow_direct),
            "kind": str(self.kind or "").strip().lower(),
        }

    def digest(self) -> str:
        raw = json.dumps(self.canonical_payload(), sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        return sha256_text(raw)


@dataclass
class TranslationResult:
    """Explicit delivery contract (P0-4): never silently delivers unverified text on failure."""

    status: str
    text: str
    fallback_text: str
    candidate_text: str = ""
    issues: list[str] = field(default_factory=list)
    semantic_risk_flags: list[str] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)

    def __post_init__(self) -> None:
        if self.status not in VALID_STATUSES:
            raise ValueError(f"Invalid TranslationResult status: {self.status!r}")
        if self.status in ("VERIFICATION_FAILED", "INFRA_ERROR"):
            # Enforce safe fallback delivery contract
            self.text = self.fallback_text


class InMemoryScopedCache:
    """Strictly in-memory translation result cache with deep-copy isolation & session cleanup.

    Disabled by default during evaluation runs (P0-2).
    Stores and returns independent deep copies so caller mutations cannot pollute cached entries (P0-1).
    """

    def __init__(self, *, enabled: bool = False) -> None:
        self.enabled = bool(enabled)
        self._store: dict[str, TranslationResult] = {}
        self._by_doc_session: dict[str, set[str]] = {}

    def get(self, key: TranslationCacheKey) -> TranslationResult | None:
        if not self.enabled:
            return None
        cached = self._store.get(key.digest())
        if cached is None or cached.status != "OK":
            return None
        return copy.deepcopy(cached)

    def put(self, key: TranslationCacheKey, result: TranslationResult) -> None:
        if not self.enabled:
            return
        # P0-1: NEVER cache DIRECT_HIT results so direct-return gating (kind / allow_direct)
        # can never be bypassed by a prior cache entry; in-memory lookup is already sub-ms.
        if result.status != "OK":
            return
        d = key.digest()
        self._store[d] = copy.deepcopy(result)
        sid = key.scope.doc_session_id.strip()
        if sid:
            self._by_doc_session.setdefault(sid, set()).add(d)

    def clear_doc_session(self, doc_session_id: str) -> int:
        keys = self._by_doc_session.pop(doc_session_id.strip(), set())
        for k in keys:
            self._store.pop(k, None)
        return len(keys)

    def clear_all(self) -> None:
        self._store.clear()
        self._by_doc_session.clear()
