"""Shared single-source-of-truth routing & domain identity helpers for Pro Pack ().

Zero heavy imports (no sqlite3, no torch, no network, no pro_pipeline).
Used identically by `host/pro_pack_shadow.py`, `host/pro_pack_active.py`, and
`host/lab_daemon.py` (including `batchTranslate` split checks) so Shadow, Active,
and Daemon routing never diverge.
"""
from __future__ import annotations

import re
from typing import Any

MAX_META_STR_LEN = 64

GAME_ID_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
GAME_PATCH_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){1,3}$")
VERSION_PATCH_RE = re.compile(r"^(?:v[0-9]+(?:\.[0-9]+){0,2}|[0-9]+(?:\.[0-9]+){1,3})$")

VALID_PRO_PROFILES = ("game_pro", "academic_strict", "tech_dev")
PROFILE_TO_SCOPE_TYPE: dict[str, str] = {
    "game_pro": "game",
    "academic_strict": "academic",
    "tech_dev": "tech",
}
_SCOPE_TYPE_VALUES = frozenset(PROFILE_TO_SCOPE_TYPE.values())

# Fail-closed exact bare-key aliases from extension/entity-guard.js inferDomainHint().
# Keeps phrases.sqlite, corpus_store.py, and existing JS contracts untouched.
BROWSER_DOMAIN_HINT_ALIASES: dict[str, str] = {
    "software_ai": "tech",
    "science": "academic",
}


def profile_to_scope_type(profile: str) -> str:
    """Map Pro Pack profile to canonical `scope_type`, or empty string if unsupported."""
    return PROFILE_TO_SCOPE_TYPE.get(str(profile or "").strip(), "")


def is_valid_patch_for_profile(profile: str, patch_version: str) -> bool:
    p = str(profile or "").strip()
    pv = str(patch_version or "").strip()
    if p == "game_pro":
        return bool(GAME_PATCH_RE.fullmatch(pv))
    if p in ("academic_strict", "tech_dev"):
        return bool(VERSION_PATCH_RE.fullmatch(pv))
    return False


def normalize_source_lang(lang: Any) -> str:
    """Normalize incoming language code to bare primary lowercase subtag (<=12 chars)."""
    if type(lang) is not str:
        return "auto"
    raw = lang.strip().lower().replace("_", "-")
    if not raw:
        return "auto"
    return raw.split("-", 1)[0][:12]


def normalize_pro_domain_hint(domain_hint: Any) -> str:
    """Normalize `domain_hint` and map exact bare browser enums to canonical Pro scope types."""
    if type(domain_hint) is not str:
        return ""
    dh = domain_hint.strip().lower()
    if not dh or len(dh) > MAX_META_STR_LEN:
        return ""
    return BROWSER_DOMAIN_HINT_ALIASES.get(dh, dh)


def is_pro_domain_hint(domain_hint: Any) -> bool:
    """Return True if `domain_hint` targets an explicit or aliased Pro Pack scope (`game:`, `academic`, `tech`)."""
    dh = normalize_pro_domain_hint(domain_hint)
    if not dh:
        return False
    return (
        dh.startswith("game:")
        or dh == "academic"
        or dh.startswith("academic:")
        or dh == "tech"
        or dh.startswith("tech:")
    )


def domain_hint_matches_scope(
    domain_hint: Any,
    *,
    profile: str,
    scope_id: str,
    patch_version: str,
) -> bool:
    """Strict domain_hint gate aligned across all three Pro Pack profiles.

    - `game_pro`:        `game:<scope_id>` or `game:<scope_id>:<exact_patch>`
    - `academic_strict`: `academic`, `academic:<scope_id>`, `academic:<scope_id>:<exact_patch>`, or bare alias `science`
    - `tech_dev`:        `tech`, `tech:<scope_id>`, `tech:<scope_id>:<exact_patch>`, or bare alias `software_ai`
    """
    dh = normalize_pro_domain_hint(domain_hint)
    if not dh:
        return False
    st = profile_to_scope_type(profile)
    sid = str(scope_id or "").strip().lower()
    pv = str(patch_version or "").strip().lower()
    if not st or not sid or not pv:
        return False

    parts = dh.split(":")
    if st == "game":
        if len(parts) == 2:
            return parts[0] == "game" and parts[1] == sid
        if len(parts) == 3:
            return parts[0] == "game" and parts[1] == sid and parts[2] == pv
        return False

 # academic / tech allow bare scope_type, scope_type:scope_id, or scope_type:scope_id:exact_patch
    if len(parts) == 1:
        return parts[0] == st
    if len(parts) == 2:
        return parts[0] == st and parts[1] == sid
    if len(parts) == 3:
        return parts[0] == st and parts[1] == sid and parts[2] == pv
    return False


def build_scope_key(
    scope_key_cls: Any,
    *,
    profile: str,
    scope_id: str,
    patch_version: str,
    pack_sha256: str,
) -> Any:
    """Construct canonical `ScopeKey` for `game_pro`, `academic_strict`, or `tech_dev`."""
    p = str(profile or "").strip()
    sid = str(scope_id or "").strip().lower()
    pv = str(patch_version or "").strip()
    sha = str(pack_sha256 or "").strip().lower()
    if p == "game_pro":
        return scope_key_cls(profile=p, game_id=sid, patch_version=pv, pack_sha256=sha)
    if p in ("academic_strict", "tech_dev"):
        return scope_key_cls(profile=p, discipline=sid, patch_version=pv, pack_sha256=sha)
    raise ValueError(f"unsupported_profile:{p!r}")


def active_route_aliases_for_profile(profile: str) -> list[str]:
    """Return sorted exact bare browser domainHint aliases for a canonical Pro profile."""
    st = profile_to_scope_type(profile)
    if not st:
        return []
    return sorted(alias for alias, target in BROWSER_DOMAIN_HINT_ALIASES.items() if target == st)


def build_active_route_capability(
    *,
    enabled: bool,
    profile: str = "",
    source_lang: str = "en",
) -> dict[str, Any]:
    """Authoritative IPC `activeRoute` capability payload derived from live controller state."""
    p = str(profile or "").strip()
    if not enabled or p not in PROFILE_TO_SCOPE_TYPE:
        return {"enabled": False, "profile": "off", "sourceLang": "", "aliases": []}
    return {
        "enabled": True,
        "profile": p,
        "sourceLang": normalize_source_lang(source_lang),
        "aliases": active_route_aliases_for_profile(p),
    }


def is_request_routable_for_pro_pack(
    *,
    kind: Any,
    lang: Any,
    domain_hint: Any,
    profile: str,
    scope_id: str,
    patch_version: str,
    expected_src_lang: str = "en",
) -> bool:
    """Unified language + kind + domain_hint admission check shared by Shadow & Active."""
    raw_kind = kind if type(kind) is str else ""
    if raw_kind.strip().lower() in ("voice", "image"):
        return False
    exp_src = normalize_source_lang(expected_src_lang)
    if normalize_source_lang(lang) != exp_src:
        return False
    return domain_hint_matches_scope(
        domain_hint,
        profile=profile,
        scope_id=scope_id,
        patch_version=patch_version,
    )
