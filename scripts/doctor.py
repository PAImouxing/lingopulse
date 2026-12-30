#!/usr/bin/env python3
"""LingoPulse installation health check."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parent.parent


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def main() -> int:
    ap = argparse.ArgumentParser(description="LingoPulse installation check")
    ap.add_argument("--lite", action="store_true")
    ap.add_argument("--no-register", action="store_true")
    args = ap.parse_args()

    print("LingoPulse installation check\n")
    assets = json.loads((APP_ROOT / "scripts" / "assets.json").read_text("utf-8"))
    failed = 0

    def ok(label: str, detail: str = "") -> None:
        print(f"[OK] {label}" + (f" ({detail})" if detail else ""))

    def fail(label: str, detail: str) -> None:
        nonlocal failed
        failed += 1
        print(f"[FAIL] {label}: {detail}")

    def skip(label: str, detail: str) -> None:
        print(f"[SKIP] {label} — {detail}")

    # 1. Python environment
    if sys.version_info >= (3, 10):
        ok("Python environment", f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}")
    else:
        fail("Python environment", f"Python 3.10+ required, got {sys.version}")

    # 2. Browser extension + RSA key -> fixed ID
    mf_path = APP_ROOT / "extension" / "manifest.json"
    try:
        mf = json.loads(mf_path.read_text("utf-8"))
        pub = base64.b64decode(mf["key"])
        ext_id = "".join(chr(ord("a") + int(ch, 16)) for ch in hashlib.sha256(pub).hexdigest()[:32])
        if ext_id == assets["extensionId"]:
            ok("Browser extension", ext_id)
        else:
            fail("Browser extension", f"extension ID mismatch: {ext_id}")
    except Exception as exc:
        fail("Browser extension", str(exc))

    # 3. Native messaging host
    host_exe = APP_ROOT / "host" / "DragonLabHost.exe"
    if host_exe.is_file():
        r = subprocess.run([str(host_exe), "--self-test"], capture_output=True, text=True, timeout=10)
        if r.returncode == 0:
            try:
                info = json.loads(r.stdout.strip())
                if info.get("ok") is True:
                    ok("Native messaging host")
                else:
                    fail("Native messaging host", r.stdout.strip())
            except Exception as exc:
                fail("Native messaging host", f"invalid self-test JSON: {exc}")
        else:
            fail("Native messaging host", f"exit {r.returncode}: {r.stderr.strip()}")
    else:
        fail("Native messaging host", "host/DragonLabHost.exe missing")

    # 4. Translation model (SHA-256)
    mod_path = APP_ROOT / "models" / "translation-q4_k_m.gguf"
    if mod_path.is_file():
        actual = sha256_file(mod_path)
        expected = assets["packages"]["translation"]["modelSha256"].lower()
        if actual == expected:
            ok("Translation model")
        else:
            fail("Translation model", f"SHA-256 mismatch ({actual[:12]} != {expected[:12]})")
    else:
        fail("Translation model", "models/translation-q4_k_m.gguf missing")

    # 5. Translation engine
    llama_exe = APP_ROOT / "bin" / "llama" / "llama-server.exe"
    if llama_exe.is_file():
        ok("Translation engine")
    else:
        fail("Translation engine", "bin/llama/llama-server.exe missing")

    # 6. Phrase dictionary
    db_path = APP_ROOT / "models" / "phrases.sqlite"
    if db_path.is_file():
        try:
            con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            tbls = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
            cnt = max((con.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0] for t in tbls), default=0)
            con.close()
            if cnt == int(assets["packages"]["phrases"]["entries"]):
                ok("Phrase dictionary", f"{cnt} entries")
            else:
                fail("Phrase dictionary", f"expected {assets['packages']['phrases']['entries']} entries, got {cnt}")
        except Exception as exc:
            fail("Phrase dictionary", str(exc))
    else:
        fail("Phrase dictionary", "models/phrases.sqlite missing")

    # 7. Default & Korean OCR
    for key, label in (("ocrDefault", "Image recognition"), ("ocrKorean", "Korean image recognition")):
        missing = [rel for rel in assets["packages"][key]["requiredFiles"] if not (APP_ROOT / rel).is_file()]
        if missing:
            fail(label, f"missing {missing[0]}")
        else:
            ok(label)

    # 8. Optional MIT glossary packs (integrity + default off)
    try:
        sys.path.insert(0, str(APP_ROOT / "host" / "pro_pack"))
        import pro_pack_policy_paths as pp

        reg = pp.load_approved_pack_registry()
        cfg = json.loads((APP_ROOT / "host" / "config.defaults.json").read_text("utf-8-sig")) if (APP_ROOT / "host" / "config.defaults.json").is_file() else {}
        sw = cfg.get("switches", {})
        if sw.get("proPackEnabled", False) or sw.get("proPackShadowMode", False):
            fail("Optional glossaries", "expected default-off")
        else:
            for ent in reg["entries"]:
                pdir = APP_ROOT / "host" / "pro_pack" / "packs" / ent["pack_id"]
                pp.verify_approved_pack_for_mode(
                    db_path=pdir / "knowledge.sqlite",
                    manifest_path=pdir / "manifest.json",
                    mode="active",
                    expected_profile=ent["profile"],
                    expected_scope_type=ent["scope_type"],
                    expected_scope_id=ent["scope_id"],
                    expected_patch_version=ent["patch_version"],
                    expected_src_lang=ent["src_lang"],
                    expected_tgt_lang=ent["tgt_lang"],
                )
            ok("Optional glossaries", f"{len(reg['entries'])} MIT packs verified, default off")
    except Exception as exc:
        fail("Optional glossaries", str(exc))

    # 9. Speech recognition
    if args.lite:
        skip("Speech recognition", "lightweight installation")
    else:
        sv_missing = [rel for rel in assets["packages"]["sensevoice"]["requiredFiles"] if not (APP_ROOT / rel).is_file()]
        w_bin = APP_ROOT / "models" / "whisper-turbo-ct2" / "model.bin"
        if sv_missing:
            fail("Speech recognition", f"SenseVoice missing {sv_missing[0]}")
        elif not w_bin.is_file():
            fail("Speech recognition", "Whisper model.bin missing")
        elif sha256_file(w_bin) != assets["whisper"]["modelSha256"].lower():
            fail("Speech recognition", "Whisper model.bin SHA-256 mismatch")
        else:
            ok("Speech recognition")

    # 10. Chrome registration
    if args.no_register:
        skip("Chrome registration", "skipped (--no-register)")
    else:
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Google\Chrome\NativeMessagingHosts\local.dragon.lab") as k:
                val, _ = winreg.QueryValueEx(k, "")
            expected_json = str((APP_ROOT / "host" / "host.lab.json").resolve())
            if Path(val).resolve() == Path(expected_json):
                ok("Chrome registration")
            else:
                fail("Chrome registration", f"registry points to {val}")
        except Exception as exc:
            fail("Chrome registration", str(exc))

    if failed:
        print(f"\nCheck failed with {failed} issue(s).")
        return 1
    print("\nInstallation complete.")
    print(f"\nLoad the extension directory in Chrome:\n{APP_ROOT / 'extension'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
