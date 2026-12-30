"""Round-12 Stage 3: Local L0 (Sub-ms SQLite/TSV) + L1 (0-VRAM Dragon-L1-Nano CT2 INT8) Tier Router.

Graceful, zero-regression design:
  - L0 (`phrases.sqlite`): read-only WITHOUT ROWID exact lookup for low-ambiguity
    UI / chat / verified sentences (<0.2 ms). Never short-circuits `image` or `voice` lanes,
    and verifies digit + placeholder parity before returning.
  - L1 (`dragon-l1-nano-ct2-int8/`): auto-activates ONLY when a distilled `model.bin` +
    tokenizer files exist on disk AND the request is a short, context-free English UI/chat line.
    When L1 weights are not present yet, seamlessly returns None so the caller uses L2 (HY-MT1.5-1.8B).
"""
from __future__ import annotations

import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

APP_ROOT = Path(os.environ.get("LINGOPULSE_HOME") or Path(__file__).resolve().parent.parent).resolve()


def resolve_app_path(raw: str | Path | None) -> Path | None:
    if raw is None or not str(raw).strip():
        return None
    p = Path(str(raw))
    return p if p.is_absolute() else (APP_ROOT / p).resolve()

PLACEHOLDER_RE = re.compile(r"(\{\{[^}]+\}\}|\{[A-Za-z0-9_]+\}|ZXQ[A-Z]QXZ|%[sd]|\$[A-Za-z_]\w*)")
DIGIT_RE = re.compile(r"\d+(?:\.\d+)?")
HAN_RE = re.compile(r"[\u3400-\u9fff]")
JA_KANA_RE = re.compile(r"[\u3040-\u30ff]")
KO_HANGUL_RE = re.compile(r"[\uac00-\ud7af]")
RU_CYRILLIC_RE = re.compile(r"[\u0400-\u04ff]")
TH_THAI_RE = re.compile(r"[\u0e00-\u0e7f]")
NLLB_LANG_MAP = {
    "en": "eng_Latn",
    "ja": "jpn_Jpan",
    "ko": "kor_Hang",
    "fr": "fra_Latn",
    "de": "deu_Latn",
    "es": "spa_Latn",
    "ru": "rus_Cyrl",
    "th": "tha_Thai",
    "pt": "por_Latn",
    "it": "ita_Latn",
}
NLLB_TGT_LANG = "zho_Hans"
# Pure-English L1-Nano safety gates: reject non-English scripts/diacritics, foreign ASCII stopwords,
# and live-chat/gaming slang so 77M EN->ZH L1 only handles high-confidence regular short English UI.
NON_EN_CHAR_RE = re.compile(r"[^\x00-\x7f\u2018\u2019\u201c\u201d\u2013\u2014\u2026\u00b7]")
EN_ALPHA_RE = re.compile(r"[A-Za-z]")
SLANG_OR_CHAT_RE = re.compile(
    r"\b(?:no\s+shot|no\s+cap|fr\s+fr|frfr|aint\s+no\s+way|ain't\s+no\s+way|"
    r"let\s+(?:him|her|them|em)\s+cook|bro\s+is\s+cooking|he'?s\s+cooking|chat\s+is\s+cooked|"
    r"i'?m\s+cooked|we'?re\s+cooked|cooked|griefing|griefer|skill\s+issue|deadass|lowkey|"
    r"glazing|crash\s?out|copium|hopium|seethe|ratio|bruh|lmao|lmfao|poggers|pogu|pog|"
    r"kekw|omegalul|monkas|monkaw|clueless|copege|sus|based|cringe|rizz|gyatt|bussin|"
    r"on\s+god|ong|ngl|tbh|idk|smh|ikr|lmk|ts\s+pmo|sybau|icl|smurf(?:ing)?|"
    r"int(?:ing)?|diff|washed|fell\s+off|ez\s+clap|ragequit|aimbot|pwned)\b",
    re.IGNORECASE,
)
FOREIGN_ASCII_RE = re.compile(
    r"\b(?:bonjour|merci|beaucoup|parametres|rechercher|connexion|deconnexion|accueil|"
    r"enregistrer|supprimer|modifier|fermer|retour|suivant|charger|telecharger|"
    r"der|die|das|und|ein|eine|nicht|mit|von|fur|auf|aus|einstellungen|hilfe|danke|"
    r"speichern|abbrechen|schliessen|suchen|anmelden|abmelden|herunterladen|konto|"
    r"hola|gracias|iniciar|sesion|configuracion|buscar|guardar|cancelar|cerrar|ayuda|"
    r"descargar|cuenta|salir|siguiente|atras|para|por|con|los|las|del|una|"
    r"ciao|grazie|impostazioni|salva|annulla|cerca|chiudi|accedi|esci|scarica|"
    r"ola|obrigado|configuracoes|pesquisar|salvar|baixar|sair|entrar|ajuda|"
    r"instellingen|opslaan|annuleren|zoeken|sluiten|inloggen|uitloggen|"
    r"pengaturan|simpan|batal|cari|tutup|masuk|keluar|unduh|bantuan|"
    r"les|des|pour|avec|est|sur|une|che|per|gli|het|een|van|dan|yang|untuk|tidak|bisa)\b",
    re.IGNORECASE,
)
EN_UI_ANCHOR_RE = re.compile(
    r"\b(?:open|close|save|cancel|delete|remove|edit|create|add|new|copy|paste|cut|"
    r"download|upload|export|import|share|send|reply|post|submit|apply|reset|retry|"
    r"refresh|reload|search|filter|sort|settings|preferences|account|profile|privacy|"
    r"security|help|about|home|back|next|previous|continue|finish|done|view|show|hide|"
    r"enable|disable|install|update|upgrade|sign\s+in|sign\s+out|sign\s+up|log\s+in|log\s+out|"
    r"login|logout|select|choose|zoom\s+in|zoom\s+out|check\s+in|check\s+out|"
    r"clear|undo|redo|zoom|play|pause|stop|mute|unmute|volume|fullscreen|captions|subtitle|"
    r"change|changes|project|file|files|folder|history|latest|version|branch|release|issues|"
    r"downloads|subscribe|watch|star|fork|notifications|messages|bookmarks|library|dashboard|"
    r"billing|payments|team|members|status|details|more|less|all|none|ok|yes|no|confirm)\b",
    re.IGNORECASE,
)
# Structural UI role tags emitted by ui-labels.js (e.g. "代码开发·操作按钮") are NOT conflicting
# disambiguation overrides; allow L0/L1 to accelerate them!
UI_ROLE_CTX_RE = re.compile(
    r"^(?:播放器|创作者后台|账户资金|代码开发|云主机配置|社交平台|账号管理|网站界面)"
    r"·(?:标签栏选项|操作按钮|导航菜单项|界面链接)$"
)


def _has_semantic_context(context: str, kind: str) -> bool:
    ctx = (context or "").strip()
    if not ctx:
        return False
    if kind == "ui" and UI_ROLE_CTX_RE.match(ctx):
        return False
    return True


def _is_high_confidence_en_ui(text: str, lang_low: str, kind: str, domain: str) -> bool:
    """Only allow high-confidence, non-slang, regular English short UI lines into 77M EN->ZH L1."""
    if kind != "ui":
        return False
    if (domain or "").lower() == "live_community":
        return False
    if lang_low not in ("en", "auto"):
        return False
    if NON_EN_CHAR_RE.search(text) or not EN_ALPHA_RE.search(text):
        return False
    if SLANG_OR_CHAT_RE.search(text):
        return False
    if FOREIGN_ASCII_RE.search(text):
        return False
    # For lang="auto", require positive English UI evidence so unknown pure-ASCII foreign words
    # (e.g. "Ustawienia", "Nastaveni", "Parametri") fall through to the 33-language L2 model.
    if lang_low == "auto" and not EN_UI_ANCHOR_RE.search(text):
        return False
    return True


def _norm_key(text: str) -> str:
    t = (text or "").strip().lower().replace("\u2019", "'")
    return re.sub(r"\s+", " ", t).strip()


def _parity_ok(src: str, zh: str) -> bool:
    if not zh or not HAN_RE.search(zh):
        return False
    if sorted(PLACEHOLDER_RE.findall(src)) != sorted(PLACEHOLDER_RE.findall(zh)):
        return False
    if sorted(DIGIT_RE.findall(src)) != sorted(DIGIT_RE.findall(zh)):
        return False
    return True


class L0LookupStore:
    def __init__(self, db_path: Path | None) -> None:
        self.db_path = resolve_app_path(db_path) if db_path else None
        self._conn: sqlite3.Connection | None = None
        self._lock = threading.Lock()
        self.pack_version = "off"
        self._conflict_keys: set[tuple[str, str]] = set()
        self.stats: dict[str, int] = {
            "attempts": 0,
            "hits_exact": 0,
            "hits_general_safe": 0,
            "skipped_auto": 0,
            "skipped_conflict": 0,
            "skipped_semantic_ctx": 0,
            "misses": 0,
        }
        if self.db_path and self.db_path.exists():
            try:
                uri = f"file:{self.db_path}?mode=ro&immutable=1"
                conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
                row = conn.execute("SELECT val FROM l0_meta WHERE key='pack_version'").fetchone()
                self.pack_version = str(row[0]) if row else "r12-l0"
                # Preload cross-domain conflicting (lang, norm_src) pairs so fallback NEVER cross-translates them.
                conflicts = conn.execute(
                    "SELECT lang, norm_src FROM l0_exact GROUP BY lang, norm_src HAVING COUNT(DISTINCT zh) > 1"
                ).fetchall()
                self._conflict_keys = {(str(r[0]), str(r[1])) for r in conflicts}
                self._conn = conn
            except Exception:
                self._conn = None

    @property
    def available(self) -> bool:
        return self._conn is not None

    def get_stats(self) -> dict[str, Any]:
        with self._lock:
            snap = dict(self.stats)
            conflict_cnt = len(self._conflict_keys)
        hits = snap["hits_exact"] + snap["hits_general_safe"]
        attempts = snap["attempts"]
        return {
            **snap,
            "hits_total": hits,
            "hit_rate": round(hits / attempts, 4) if attempts > 0 else 0.0,
            "conflict_keys_count": conflict_cnt,
        }

    def lookup(self, text: str, lang: str = "en", domain: str = "general") -> tuple[str, float] | None:
        if not self._conn:
            return None
        t0 = time.perf_counter()
        lang_key = (lang or "").lower().split("-")[0].strip()
        # P0-5: NEVER silently map lang="auto" to "en" (prevents cross-language collisions).
        if not lang_key or lang_key == "auto":
            with self._lock:
                self.stats["attempts"] += 1
                self.stats["skipped_auto"] += 1
            return None
        norm = _norm_key(text)
        if not norm or len(norm) > 120:
            return None
        dom_key = (domain or "general").lower().strip() or "general"
        with self._lock:
            self.stats["attempts"] += 1
            row = self._conn.execute(
                "SELECT zh FROM l0_exact WHERE lang=? AND domain=? AND norm_src=? LIMIT 1",
                (lang_key, dom_key, norm),
            ).fetchone()
            hit_kind = "hits_exact"
            if row is None:
                # P0-5: Unconstrained cross-domain `LIMIT 1` fallback is disabled.
                # Only allow fallback to `general` for non-UI domains when (lang, norm_src) has NO conflicts.
                if (lang_key, norm) in self._conflict_keys:
                    self.stats["skipped_conflict"] += 1
                    return None
                if dom_key not in ("general", "ui"):
                    row = self._conn.execute(
                        "SELECT zh FROM l0_exact WHERE lang=? AND domain='general' AND norm_src=? LIMIT 1",
                        (lang_key, norm),
                    ).fetchone()
                    hit_kind = "hits_general_safe"
            if not row:
                self.stats["misses"] += 1
                return None
            zh = str(row[0])
            if not _parity_ok(text, zh):
                self.stats["misses"] += 1
                return None
            self.stats[hit_kind] += 1
        return zh, round((time.perf_counter() - t0) * 1000.0, 3)

    def close(self) -> None:
        with self._lock:
            if self._conn is not None:
                try:
                    self._conn.close()
                except Exception:
                    pass
                self._conn = None


def _resolve_nllb_src_lang(text: str, lang_low: str, kind: str, domain: str) -> str | None:
    """Resolve NLLB-200 source language code for short, non-slang UI lines; return None if unsafe."""
    if kind != "ui" or (domain or "").lower() == "live_community":
        return None
    if SLANG_OR_CHAT_RE.search(text):
        return None
    if lang_low in NLLB_LANG_MAP:
        return NLLB_LANG_MAP[lang_low]
    if lang_low != "auto":
        return None
    if JA_KANA_RE.search(text):
        return "jpn_Jpan"
    if KO_HANGUL_RE.search(text):
        return "kor_Hang"
    if RU_CYRILLIC_RE.search(text):
        return "rus_Cyrl"
    if TH_THAI_RE.search(text):
        return "tha_Thai"
    if _is_high_confidence_en_ui(text, "auto", kind, domain):
        return "eng_Latn"
    return None


class L1NanoEngine:
    """Lazy 0-VRAM CPU CTranslate2 INT8 engine supporting both NLLB-200 multilingual and legacy Opus-MT."""

    def __init__(self, model_dir: Path | None) -> None:
        self.model_dir = resolve_app_path(model_dir) if model_dir else None
        self._lock = threading.Lock()
        self._translator: Any = None
        self._sp_src: Any = None
        self._sp_tgt: Any = None
        self._mode: str = ""  # "nllb" | "opus"
        self._load_failed = False

    @property
    def is_nllb(self) -> bool:
        if not self.model_dir or not self.model_dir.exists():
            return False
        return (self.model_dir / "model.bin").exists() and (self.model_dir / "sentencepiece.bpe.model").exists()

    @property
    def weights_present(self) -> bool:
        if not self.model_dir or not self.model_dir.exists() or not (self.model_dir / "model.bin").exists():
            return False
        if (self.model_dir / "sentencepiece.bpe.model").exists():
            return True
        return (self.model_dir / "source.spm").exists() and (self.model_dir / "target.spm").exists()

    def _ensure_loaded(self) -> bool:
        if self._load_failed or not self.weights_present:
            return False
        with self._lock:
            if self._translator is not None:
                return True
            try:
                import ctranslate2
                import sentencepiece as spm
                assert self.model_dir is not None
                if (self.model_dir / "sentencepiece.bpe.model").exists():
                    self._sp_src = spm.SentencePieceProcessor(
                        model_proto=(self.model_dir / "sentencepiece.bpe.model").read_bytes()
                    )
                    self._sp_tgt = self._sp_src
                    self._mode = "nllb"
                else:
                    self._sp_src = spm.SentencePieceProcessor(
                        model_proto=(self.model_dir / "source.spm").read_bytes()
                    )
                    self._sp_tgt = spm.SentencePieceProcessor(
                        model_proto=(self.model_dir / "target.spm").read_bytes()
                    )
                    self._mode = "opus"
                self._translator = ctranslate2.Translator(
                    str(self.model_dir), device="cpu", compute_type="int8", intra_threads=4
                )
                return True
            except Exception:
                self._load_failed = True
                return False

    def translate(self, text: str, src_lang: str = "eng_Latn", timeout_unused: float = 2.0) -> tuple[str, float] | None:
        if not self._ensure_loaded():
            return None
        t0 = time.perf_counter()
        if self._mode == "nllb":
            nllb_src = NLLB_LANG_MAP.get(src_lang.lower().split("-")[0], src_lang)
            tokens = [nllb_src] + self._sp_src.encode(text, out_type=str) + ["</s>"]
            res = self._translator.translate_batch(
                [tokens],
                target_prefix=[[NLLB_TGT_LANG]],
                beam_size=1,
                max_decoding_length=128,
            )
            if not res or not res[0].hypotheses:
                return None
            hyp = [t for t in res[0].hypotheses[0] if t not in (NLLB_TGT_LANG, "</s>", "<pad>")]
            zh = self._sp_tgt.decode(hyp).strip()
        else:
            tokens = self._sp_src.encode(text, out_type=str) + ["</s>"]
            res = self._translator.translate_batch([tokens], beam_size=1, max_decoding_length=128)
            if not res or not res[0].hypotheses:
                return None
            hyp = [t for t in res[0].hypotheses[0] if t not in ("</s>", "<pad>")]
            zh = self._sp_tgt.decode(hyp).strip()
        if not _parity_ok(text, zh):
            return None
        return zh, round((time.perf_counter() - t0) * 1000.0, 2)

    def close(self) -> None:
        with self._lock:
            self._translator = None
            self._sp_src = None
            self._sp_tgt = None
            self._mode = ""


class R12TierRouter:
    """Unified L0 -> L1 -> (None => L2) fast router."""

    def __init__(
        self,
        l0_db_path: Path | None = None,
        l1_model_dir: Path | None = None,
        enable_l0: bool = True,
        enable_l1: bool = False,
    ) -> None:
        self.l0 = L0LookupStore(l0_db_path) if enable_l0 else L0LookupStore(None)
        self.l1 = L1NanoEngine(l1_model_dir) if enable_l1 else L1NanoEngine(None)

    def status(self) -> dict[str, Any]:
        return {
            "l0_available": self.l0.available,
            "l0_version": self.l0.pack_version,
            "l0_stats": self.l0.get_stats(),
            "l1_weights_present": self.l1.weights_present,
            "l1_mode": "nllb" if self.l1.is_nllb else ("opus" if self.l1.weights_present else "off"),
            "l1_loaded": self.l1._translator is not None,
        }

    def try_translate(
        self,
        text: str,
        *,
        lang: str = "auto",
        kind: str = "",
        domain: str = "general",
        domain_hint: str = "",
        context: str = "",
        image: bool = False,
    ) -> tuple[str, float, bool, str] | None:
        if image or kind == "voice":
            return None
        s = (text or "").strip()
        if not s:
            return None

        # P0-5: Explicitly separate domainHint (routing enum) from semantic context (disambiguation prose).
        raw_hint = (domain_hint or "").strip().lower()
        eff_domain = raw_hint if raw_hint else ((domain or "general").strip().lower() or "general")
        if kind == "ui" and eff_domain == "general":
            eff_domain = "ui"
        has_sem_ctx = _has_semantic_context(context, kind)

        # L0: sub-millisecond exact lookup (domainHint NEVER counts as conflicting semantic context)
        if self.l0.available:
            if has_sem_ctx:
                with self.l0._lock:
                    self.l0.stats["skipped_semantic_ctx"] += 1
            else:
                hit = self.l0.lookup(s, lang=lang, domain=eff_domain)
                if hit is not None:
                    zh, ms = hit
                    return zh, ms, True, "l0_exact"

        # L1: 0-VRAM CPU CTranslate2 INT8 (NLLB-200 multilingual OR legacy Opus-MT EN-only)
        lang_low = (lang or "auto").lower().split("-")[0]
        if self.l1.weights_present and not has_sem_ctx and len(s) <= 96 and not PLACEHOLDER_RE.search(s):
            if self.l1.is_nllb:
                nllb_src = _resolve_nllb_src_lang(s, lang_low, kind, eff_domain)
                if nllb_src:
                    l1_hit = self.l1.translate(s, src_lang=nllb_src)
                    if l1_hit is not None:
                        zh, ms = l1_hit
                        return zh, ms, True, "l1_nllb"
            elif _is_high_confidence_en_ui(s, lang_low, kind, eff_domain):
                l1_hit = self.l1.translate(s)
                if l1_hit is not None:
                    zh, ms = l1_hit
                    return zh, ms, True, "l1_nano"

        return None

    def close(self) -> None:
        self.l0.close()
        self.l1.close()
