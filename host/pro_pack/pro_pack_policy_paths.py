#!/usr/bin/env python3
"""Unified Offline Path Isolation & License Policy Gate for Route C Pro Pack (P0-4 / #20).

Zero model, network, or host-runtime dependencies. Shared by `pro_knowledge.py`,
`import_riot_ddragon.py`, and `host/pro_pack_shadow.py` so importer and loader enforce
one identical source of truth for:
  - Authorized dev-only scratch roots (`ddragon/` and `ddragon_packs/`)
  - Strict symlink / Windows junction / reparse-point rejection across every path component
  - Validated `DevUnapprovedShadowContext` and strict v2 license combination checks
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# P0-4 (#5): Keep raw un-resolved authorized roots so a pre-existing junction/reparse point
# on the root or any ancestor is ALWAYS caught BEFORE calling `.resolve()`!
AUTHORIZED_DEV_SCRATCH_ROOT = Path(__file__).resolve().parent.parent.parent / "tmp" / "dev_scratch"
AUTHORIZED_DDRAGON_RAW_ROOT = AUTHORIZED_DEV_SCRATCH_ROOT / "ddragon"
AUTHORIZED_DDRAGON_PACKS_ROOT = AUTHORIZED_DEV_SCRATCH_ROOT / "ddragon_packs"
AUTHORIZED_DEV_PATCH = "16.24.1"

PRO_PACK_ROOT = Path(__file__).resolve().parent
LAB_ROOT = PRO_PACK_ROOT.parent.parent
PROD_ROOT = LAB_ROOT
DEFAULT_APPROVED_REGISTRY_PATH = PRO_PACK_ROOT / "approved_pack_registry.json"
DEFAULT_PROTECTED_MARKERS_PATH = PRO_PACK_ROOT / "workspace_protected_markers.json"

MAX_MANIFEST_BYTES = 256 * 1024        # 256 KiB
MAX_REGISTRY_BYTES = 256 * 1024        # 256 KiB
MAX_POLICY_BYTES = 16 * 1024           # 16 KiB
MAX_SQLITE_BYTES = 64 * 1024 * 1024    # 64 MiB

V2_PACK_VERSION_RE = re.compile(r"^b-[0-9a-f]{16}$")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
PATCH_RE = re.compile(r"^[0-9]+(?:\.[0-9]+){1,3}$")
FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

PROFILE_TO_SCOPE_TYPE: dict[str, str] = {
    "game_pro": "game",
    "academic_strict": "academic",
    "tech_dev": "tech",
}
APPROVED_OPEN_SOURCE_TYPES = frozenset({"curated_open_v2", "open_glossary_v2"})
APPROVED_OPEN_LICENSE_STATUSES = frozenset({
    "approved_mit_open",
    "approved_cc_by_sa",
    "approved_open_glossary",
})
ALLOWED_REGISTRY_MODES = frozenset({"shadow", "active"})
REQUIRED_REGISTRY_ENTRY_STR_FIELDS = (
    "pack_id",
    "source_type",
    "profile",
    "scope_type",
    "scope_id",
    "patch_version",
    "src_lang",
    "tgt_lang",
    "db_sha256",
    "manifest_sha256",
    "license_status",
    "required_attribution",
)


def has_link_or_reparse_component(path: Path) -> bool:
    """Return True if `path` or any existing ancestor is a symlink, Windows junction, or reparse point."""
    cur = path
    while True:
        try:
            if cur.is_symlink():
                return True
            st = os.lstat(cur)
            if stat.S_ISLNK(st.st_mode):
                return True
            attrs = getattr(st, "st_file_attributes", 0)
            if attrs & FILE_ATTRIBUTE_REPARSE_POINT:
                return True
        except FileNotFoundError:
            pass
        except OSError:
            return True
        if cur.parent == cur:
            break
        cur = cur.parent
    return False


def is_strictly_within_root(path: Path, root: Path) -> bool:
    """Strict path containment check rejecting symlinks, junctions, reparse points, and traversal."""
    if has_link_or_reparse_component(path) or has_link_or_reparse_component(root):
        return False
    try:
        rp = path.resolve()
        rr = root.resolve()
        return rp == rr or rp.is_relative_to(rr)
    except (OSError, ValueError):
        return False



    raw_path = Path(path)
    lowered_full = str(raw_path).lower()
    lowered_abs = os.path.normpath(os.path.abspath(str(raw_path))).lower()
    lowered_name = raw_path.name.lower()
    for marker in cleaned:
        if marker in lowered_full or marker in lowered_abs or marker in lowered_name:
            raise PermissionError(err_code)


def assert_authorized_riot_path(path: Path, *, kind: str) -> Path:
    """Enforce authorized scratch containment on any final file or directory touched by Riot importer/loader.

    Checks raw un-resolved authorized root AND candidate path for symlinks/junctions/reparse points
    BEFORE resolving, so a redirected trust anchor is immediately rejected (P0-4 #5).
    """
    if kind == "raw":
        allowed_root = AUTHORIZED_DDRAGON_RAW_ROOT
    elif kind == "packs":
        allowed_root = AUTHORIZED_DDRAGON_PACKS_ROOT
    else:
        raise ValueError(f"invalid_riot_path_kind:{kind!r}")

    if has_link_or_reparse_component(AUTHORIZED_DEV_SCRATCH_ROOT) or has_link_or_reparse_component(allowed_root):
        raise PermissionError(f"riot_authorized_root_link_or_reparse_forbidden:{kind}")
    if has_link_or_reparse_component(path):
        raise PermissionError(f"riot_path_link_or_reparse_forbidden:{kind}")
    if is_strictly_within_root(path, LAB_ROOT):
        raise PermissionError(f"riot_path_forbidden_in_repo_or_prod:{kind}")
    if not is_strictly_within_root(path, allowed_root):
        raise PermissionError(f"riot_path_outside_authorized_scratch:{kind}")
    return path.resolve()


@dataclass(frozen=True)
class DevUnapprovedShadowContext:
    """Explicitly validated development-only exception context for unapproved Riot v2 packs in Stage 1 shadow."""

    scratch_root: Path
    patch_version: str
    read_only_shadow: bool = True

    def validate_for_pack(self, *, db_path: Path, manifest_path: Path, manifest: dict[str, Any]) -> None:
        if not self.read_only_shadow:
            raise PermissionError("license_not_approved")
        if has_link_or_reparse_component(AUTHORIZED_DEV_SCRATCH_ROOT) or has_link_or_reparse_component(self.scratch_root):
            raise PermissionError("license_not_approved")
        try:
            if self.scratch_root.resolve() != AUTHORIZED_DEV_SCRATCH_ROOT.resolve():
                raise PermissionError("license_not_approved")
        except OSError as exc:
            raise PermissionError("license_not_approved") from exc
        if self.patch_version != AUTHORIZED_DEV_PATCH:
            raise PermissionError("license_not_approved")
        assert_authorized_riot_path(db_path, kind="packs")
        assert_authorized_riot_path(manifest_path, kind="packs")
        if (
            manifest.get("source_type") != "riot_data_dragon"
            or manifest.get("license_status") != "pending_riot_policy_review"
            or manifest.get("application_use_approved") is not False
            or manifest.get("redistribution_allowed") is not False
            or manifest.get("patch_version") != AUTHORIZED_DEV_PATCH
        ):
            raise PermissionError("license_not_approved")


def _reject_duplicate_json_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate_json_key:{k}")
        obj[k] = v
    return obj


def _reject_json_constant(token: str) -> Any:
    raise ValueError(f"invalid_json_constant:{token}")


def parse_strict_json_bytes(raw: bytes, *, err_code: str = "manifest_invalid_json") -> dict[str, Any]:
    """Decode UTF-8 JSON object rejecting duplicate keys, NaN/Infinity, and non-object roots."""
    try:
        text = raw.decode("utf-8")
        obj = json.loads(
            text,
            object_pairs_hook=_reject_duplicate_json_pairs,
            parse_constant=_reject_json_constant,
        )
    except (UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
        raise ValueError(err_code) from exc
    if not isinstance(obj, dict):
        raise ValueError(err_code)
    return obj


def read_regular_file_bounded(
    raw_path: Path,
    *,
    max_bytes: int,
    missing_label: str = "file",
    err_too_large: str = "pack_file_too_large",
) -> bytes:
    """Reject symlink/junction/reparse across all ancestors and read a regular file into immutable bytes once."""
    if has_link_or_reparse_component(raw_path):
        raise PermissionError("license_not_approved")
    try:
        st = os.lstat(raw_path)
    except FileNotFoundError as exc:
        raise FileNotFoundError(f"{missing_label} missing: {raw_path}") from exc
    if stat.S_ISLNK(st.st_mode) or (getattr(st, "st_file_attributes", 0) & FILE_ATTRIBUTE_REPARSE_POINT):
        raise PermissionError("license_not_approved")
    if not stat.S_ISREG(st.st_mode):
        raise FileNotFoundError(f"{missing_label} not regular file: {raw_path}")
    if st.st_size > max_bytes:
        raise ValueError(err_too_large)
    with open(raw_path, "rb") as fh:
        data = fh.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ValueError(err_too_large)
    return data


def load_approved_pack_registry(
    registry_path: Path | None = None,
    *,
    allow_custom_registry_root: bool = False,
) -> dict[str, Any]:
    """Load and strictly validate external `approved_pack_registry.json` (P0-08)."""
    if registry_path is None:
        raw_reg_path = DEFAULT_APPROVED_REGISTRY_PATH
        require_in_pro_pack = True
    else:
        raw_reg_path = Path(registry_path)
        require_in_pro_pack = not (allow_custom_registry_root is True)

    if has_link_or_reparse_component(raw_reg_path):
        raise PermissionError("license_not_approved")
    if require_in_pro_pack and not is_strictly_within_root(raw_reg_path, PRO_PACK_ROOT):
        raise PermissionError("license_not_approved")

    raw_bytes = read_regular_file_bounded(
        raw_reg_path,
        max_bytes=MAX_REGISTRY_BYTES,
        missing_label="registry",
        err_too_large="pack_file_too_large",
    )
    reg = parse_strict_json_bytes(raw_bytes, err_code="registry_invalid_json")
    if reg.get("registry_version") != "v1":
        raise ValueError("registry_invalid_json")
    entries = reg.get("entries")
    if not isinstance(entries, list):
        raise ValueError("registry_invalid_json")

    seen_ids: set[str] = set()
    seen_hashes: set[tuple[str, str]] = set()
    validated_entries: list[dict[str, Any]] = []
    for ent in entries:
        if not isinstance(ent, dict):
            raise ValueError("registry_invalid_json")
        clean: dict[str, Any] = {}
        for k in REQUIRED_REGISTRY_ENTRY_STR_FIELDS:
            v = ent.get(k)
            if type(v) is not str or not v.strip():
                raise ValueError("registry_invalid_json")
            clean[k] = v.strip()
        if clean["profile"] not in PROFILE_TO_SCOPE_TYPE:
            raise ValueError("registry_invalid_json")
        if PROFILE_TO_SCOPE_TYPE[clean["profile"]] != clean["scope_type"]:
            raise ValueError("registry_invalid_json")
        clean["db_sha256"] = clean["db_sha256"].lower()
        clean["manifest_sha256"] = clean["manifest_sha256"].lower()
        clean["scope_id"] = clean["scope_id"].lower()
        clean["src_lang"] = clean["src_lang"].lower()
        clean["tgt_lang"] = clean["tgt_lang"].lower()
        if not SHA256_HEX_RE.fullmatch(clean["db_sha256"]) or not SHA256_HEX_RE.fullmatch(clean["manifest_sha256"]):
            raise ValueError("registry_invalid_json")
        am = ent.get("allowed_modes")
        if not isinstance(am, list) or not am or any(type(m) is not str or m not in ALLOWED_REGISTRY_MODES for m in am):
            raise ValueError("registry_invalid_json")
        clean["allowed_modes"] = tuple(dict.fromkeys(am))

        # Hard invariant: Riot Data Dragon can NEVER be approved for Active!
        if clean["source_type"] == "riot_data_dragon" and "active" in clean["allowed_modes"]:
            raise PermissionError("license_not_approved")
        # Hard invariant: synthetic_test_fixture can NEVER appear in the default production registry!
        if require_in_pro_pack and clean["source_type"] == "synthetic_test_fixture":
            raise PermissionError("license_not_approved")

        if clean["pack_id"] in seen_ids:
            raise ValueError("registry_invalid_json")
        hpair = (clean["db_sha256"], clean["manifest_sha256"])
        if hpair in seen_hashes:
            raise ValueError("registry_invalid_json")
        seen_ids.add(clean["pack_id"])
        seen_hashes.add(hpair)
        validated_entries.append(clean)

    return {"registry_version": "v1", "entries": validated_entries}


@dataclass(frozen=True)
class VerifiedPackPayload:
    """Single-read immutable verified pack bundle eliminating disk TOCTOU between hash check and SQLite load."""

    manifest: dict[str, Any]
    manifest_sha256: str
    verified_db_bytes: bytes
    db_sha256: str
    registry_entry: dict[str, Any] | None
    force_no_direct: bool


def validate_v2_license_policy(
    *,
    manifest: dict[str, Any],
    db_path: Path,
    manifest_path: Path,
    dev_shadow_context: DevUnapprovedShadowContext | None,
    mode: str = "shadow",
    allow_synthetic_fixture: bool = False,
) -> bool:
    """Validate v2 pack license & source combination at loader boundary.

    Returns `force_no_direct` (True when loaded under dev-only unapproved shadow exception).
    Raises `PermissionError("license_not_approved")` on any unapproved, contradictory, or unknown license state.
    """
    if mode not in ("shadow", "active"):
        raise PermissionError("license_not_approved")
    src_type = manifest.get("source_type")
    lic_status = manifest.get("license_status")
    approved = manifest.get("application_use_approved")
    redist = manifest.get("redistribution_allowed")
    attr = manifest.get("required_attribution")

    if type(approved) is not bool or type(redist) is not bool:
        raise PermissionError("license_not_approved")
    if type(attr) is not str or not attr.strip():
        raise PermissionError("license_not_approved")

    if src_type == "synthetic_test_fixture":
        if allow_synthetic_fixture is not True:
            raise PermissionError("license_not_approved")
        if (
            lic_status == "synthetic_test_fixture"
            and approved is True
            and redist is False
            and attr == "none_synthetic_test_fixture"
        ):
            return False
        raise PermissionError("license_not_approved")

    if src_type in APPROVED_OPEN_SOURCE_TYPES:
        if lic_status in APPROVED_OPEN_LICENSE_STATUSES and approved is True:
            return False
        raise PermissionError("license_not_approved")

    if src_type == "riot_data_dragon":
        # Riot 16.24.1 is strictly banned from Active mode!
        if mode == "active":
            raise PermissionError("license_not_approved")
        # Contradictory pending + approved is strictly rejected!
        if lic_status == "pending_riot_policy_review" and approved is True:
            raise PermissionError("license_not_approved")
        if lic_status == "pending_riot_policy_review" and approved is False and redist is False:
            if dev_shadow_context is None:
                raise PermissionError("license_not_approved")
            dev_shadow_context.validate_for_pack(db_path=db_path, manifest_path=manifest_path, manifest=manifest)
            return True
        raise PermissionError("license_not_approved")

    # Unknown source_type / license_status -> fail-closed
    raise PermissionError("license_not_approved")


def _match_registry_entry(
    registry: dict[str, Any],
    *,
    manifest: dict[str, Any],
    manifest_sha256: str,
    mode: str,
    profile: str,
    scope_type: str,
    scope_id: str,
    patch_version: str,
    src_lang: str,
    tgt_lang: str,
) -> dict[str, Any] | None:
    mf_db_sha = str(manifest.get("db_sha256") or "").strip().lower()
    for ent in registry["entries"]:
        if ent["manifest_sha256"] != manifest_sha256 or ent["db_sha256"] != mf_db_sha:
            continue
        if mode not in ent["allowed_modes"]:
            raise PermissionError("license_not_approved")
        if (
            ent["source_type"] != str(manifest.get("source_type") or "").strip()
            or ent["license_status"] != str(manifest.get("license_status") or "").strip()
            or ent["required_attribution"] != str(manifest.get("required_attribution") or "").strip()
            or ent["profile"] != profile
            or ent["scope_type"] != scope_type
            or ent["scope_id"] != scope_id
            or ent["patch_version"] != patch_version
            or ent["src_lang"] != src_lang
            or ent["tgt_lang"] != tgt_lang
        ):
            raise ValueError("identity_mismatch:registry_entry")
        return ent
    return None


def verify_approved_pack_for_mode(
    *,
    db_path: Path,
    manifest_path: Path,
    mode: str,
    registry_path: Path | None = None,
    allow_custom_registry_root: bool = False,
    allow_synthetic_fixture: bool = False,
    dev_shadow_context: DevUnapprovedShadowContext | None = None,
    expected_profile: str | None = None,
    expected_scope_type: str | None = None,
    expected_scope_id: str | None = None,
    expected_patch_version: str | None = None,
    expected_src_lang: str | None = None,
    expected_tgt_lang: str | None = None,
) -> VerifiedPackPayload:
    """Execute Steps 1-4 of the zero-TOCTOU sequence BEFORE opening SQLite in memory."""
    if mode not in ("shadow", "active"):
        raise PermissionError("license_not_approved")
    raw_db = Path(db_path)
    raw_mf = Path(manifest_path)

    # Step 1: reject symlink/junction/reparse across raw un-resolved paths and ancestors
    if has_link_or_reparse_component(raw_db) or has_link_or_reparse_component(raw_mf):
        raise PermissionError("license_not_approved")

    # Step 2: bounded manifest read + SHA-256 + strict JSON parse (no duplicate keys)
    mf_bytes = read_regular_file_bounded(
        raw_mf,
        max_bytes=MAX_MANIFEST_BYTES,
        missing_label="manifest",
        err_too_large="pack_file_too_large",
    )
    manifest_sha256 = hashlib.sha256(mf_bytes).hexdigest().lower()
    raw_manifest = parse_strict_json_bytes(mf_bytes, err_code="manifest_invalid_json")

    expected_db_sha = raw_manifest.get("db_sha256")
    if type(expected_db_sha) is not str or not SHA256_HEX_RE.fullmatch(expected_db_sha.strip().lower()):
        raise ValueError("sha256_mismatch")
    expected_db_sha = expected_db_sha.strip().lower()

    sv_mf = raw_manifest.get("schema_version")
    if type(sv_mf) is not int or sv_mf != 2:
        raise ValueError("schema_unsupported")

    # Resolve canonical profile/scope identity from manifest (legacy v2 packs without explicit
    # profile/scope_type default to game_pro/game ONLY outside strict active checks)
    mf_profile_raw = raw_manifest.get("profile")
    mf_scope_type_raw = raw_manifest.get("scope_type")
    if mf_profile_raw is None and mf_scope_type_raw is None:
        if mode == "active":
            raise ValueError("identity_mismatch:manifest_scope_type")
        mf_profile = "game_pro"
        mf_scope_type = "game"
    else:
        if type(mf_profile_raw) is not str or type(mf_scope_type_raw) is not str:
            raise ValueError("identity_mismatch:manifest_scope_type")
        mf_profile = mf_profile_raw.strip()
        mf_scope_type = mf_scope_type_raw.strip().lower()
        if PROFILE_TO_SCOPE_TYPE.get(mf_profile) != mf_scope_type:
            raise ValueError("identity_mismatch:manifest_scope_type")

    mf_scope_id = str(raw_manifest.get("game_id") or "").strip().lower()
    mf_patch = str(raw_manifest.get("patch_version") or "").strip()
    mf_src = str(raw_manifest.get("src_lang") or "").strip().lower()
    mf_tgt = str(raw_manifest.get("tgt_lang") or "").strip().lower()

    if expected_profile is not None and mf_profile != expected_profile.strip():
        raise ValueError("identity_mismatch:expected_profile")
    if expected_scope_type is not None and mf_scope_type != expected_scope_type.strip().lower():
        raise ValueError("identity_mismatch:expected_scope_type")
    if expected_scope_id is not None and mf_scope_id != expected_scope_id.strip().lower():
        raise ValueError("identity_mismatch:expected_scope_id")
    if expected_patch_version is not None and mf_patch != expected_patch_version.strip():
        raise ValueError("identity_mismatch:expected_patch_version")
    if expected_src_lang is not None and mf_src != expected_src_lang.strip().lower():
        raise ValueError("identity_mismatch:expected_src_lang")
    if expected_tgt_lang is not None and mf_tgt != expected_tgt_lang.strip().lower():
        raise ValueError("identity_mismatch:expected_tgt_lang")

    # Step 3: license check & external approved_pack_registry.json gate
    src_type = raw_manifest.get("source_type")
    force_no_direct = validate_v2_license_policy(
        manifest=raw_manifest,
        db_path=raw_db,
        manifest_path=raw_mf,
        dev_shadow_context=dev_shadow_context,
        mode=mode,
        allow_synthetic_fixture=allow_synthetic_fixture,
    )

    registry_entry: dict[str, Any] | None = None
    need_registry = (
        mode == "active"
        or src_type in APPROVED_OPEN_SOURCE_TYPES
        or registry_path is not None
    )
    if mode == "shadow" and src_type in ("riot_data_dragon", "synthetic_test_fixture") and registry_path is None:
        need_registry = False

    if need_registry:
        reg = load_approved_pack_registry(
            registry_path,
            allow_custom_registry_root=allow_custom_registry_root,
        )
        registry_entry = _match_registry_entry(
            reg,
            manifest=raw_manifest,
            manifest_sha256=manifest_sha256,
            mode=mode,
            profile=mf_profile,
            scope_type=mf_scope_type,
            scope_id=mf_scope_id,
            patch_version=mf_patch,
            src_lang=mf_src,
            tgt_lang=mf_tgt,
        )
        if registry_entry is None:
            raise PermissionError("license_not_approved")

    # Step 4: single bounded read of sqlite into immutable bytes + three-way SHA-256 verification
    verified_db_bytes = read_regular_file_bounded(
        raw_db,
        max_bytes=MAX_SQLITE_BYTES,
        missing_label="Knowledge pack DB",
        err_too_large="pack_file_too_large",
    )
    actual_db_sha = hashlib.sha256(verified_db_bytes).hexdigest().lower()
    if actual_db_sha != expected_db_sha:
        raise ValueError(
            f"Knowledge pack SHA-256 mismatch for {raw_db.name}: got={actual_db_sha} expected={expected_db_sha}"
        )
    if registry_entry is not None and actual_db_sha != registry_entry["db_sha256"]:
        raise ValueError("sha256_mismatch")

    return VerifiedPackPayload(
        manifest=raw_manifest,
        manifest_sha256=manifest_sha256,
        verified_db_bytes=verified_db_bytes,
        db_sha256=actual_db_sha,
        registry_entry=registry_entry,
        force_no_direct=force_no_direct,
    )
