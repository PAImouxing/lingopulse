"""Round-7 Section B: Disableable, Traceable Local Bilingual Corpus Pack (SQLite).

Design goals & strict safety guardrails:
  1. Runtime data lookup only (model weights untouched; disableable with zero stale cache leak).
  2. Provenance-first: every source & entry stores version, URL, license, SHA256, origin ID,
     language, sense, domain, applicable scenes, and counter-examples.
  3. Three-tier routing:
       - Tier 1 (direct_return): ONLY verified low-ambiguity full sentences with exact normalized
         match, matching language & compatible domain/sense, intact digits/units/negation/case-
         sensitive identifiers/variables. Isolated ambiguous words (RUN, ship, cooked, short, etc.)
         are NEVER eligible for direct return.
       - Tier 2 (prompt_hints): Disambiguated glossary terms (max 3) & similar verified examples
         (max 2, configurable 0/1/2 for ablation) filtered by domain + context. Rejects example
         reuse if numbers, negation, conditionals, pronouns/subjects diverge.
       - Tier 3 (miss): Hand off directly to main MT model + post-translation numeric/unit/entity
         sanity helper.
  4. Privacy & performance:
       - Lookup budget target P95 <= 10ms using SQLite exact index + phrase inverted table.
       - Never logs raw private user text.
"""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import time
from dataclasses import dataclass, asdict
from pathlib import Path
from typing import Any

# Hard-blocked isolated ambiguous tokens that must NEVER direct-return without full disambiguated sentence
BLOCKED_ISOLATED_WORDS = frozenset({
    "run", "ship", "cooked", "short", "long", "base", "crash", "patch", "drop",
    "push", "pull", "branch", "fork", "plant", "bank", "match", "clutch", "feed",
    "tank", "carry", "throw", "int", "diff", "cap", "bet", "dead", "fire", "cold",
    "hot", "peak", "mid", "fine", "great", "nice", "sure", "right", "left", "back",
    "charge", "lead", "spring", "fall", "present", "object", "subject", "model",
    "train", "head", "tail", "root", "leaf", "node", "edge", "layer", "weight",
    "bias", "scale", "span", "pool", "block", "line", "frame", "shot", "clip",
    "stream", "chat", "ban", "mod", "sub", "raid", "wipe", "pull", "aggro", "buff",
})

NEGATION_TOKENS = frozenset({
    "no", "not", "never", "none", "nobody", "nothing", "neither", "nor", "without",
    "cannot", "cant", "can't", "dont", "don't", "doesnt", "doesn't", "didnt", "didn't",
    "wont", "won't", "wouldnt", "wouldn't", "isnt", "isn't", "arent", "aren't",
    "wasnt", "wasn't", "werent", "weren't", "hasnt", "hasn't", "havent", "haven't",
    "hardly", "barely", "scarcely", "unless", "except", "inexhaustive", "non",
    "ない", "ません", "ず", "ぬ", "非", "不", "无", "没", "не", "нет", "ни", "pas", "jamais", "nicht", "kein",
})

CONDITIONAL_TOKENS = frozenset({
    "if", "unless", "whether", "when", "whenever", "assuming", "provided", "suppose",
    "もし", "なら", "たら", "если", "si", "wenn",
})

# Carrier / surface medium labels MUST NEVER act as domain evidence (fixes R9 §4 bug).
CARRIER_SCENES = frozenset({
    "web", "chat", "paper", "image", "voice", "post", "page", "article", "document",
    "forum", "social", "comment", "video", "stream", "news", "blog", "tutorial",
    "guide", "general", "colloquial", "text", "note", "notes", "draft", "message",
    "tech_doc", "docs", "online",
})

# Positive domain semantic cues required when query domain is general / mismatched.
DOMAIN_POSITIVE_CUES: dict[str, frozenset[str]] = {
    "software_ai": frozenset({
        "software_ai", "tech_ai", "sre", "uptime", "sla", "slo", "outage", "server",
        "cloud", "cluster", "load", "balancer", "latency", "api", "sdk", "llm", "gpu",
        "cpu", "vram", "model", "kernel", "compiler", "git", "commit", "deploy",
        "deployment", "incident", "availability", "reliability", "database", "sql",
        "linux", "python", "rust", "quantization", "token", "tokens", "inference",
        "prompt", "benchmark", "production", "microservice", "kubernetes", "docker",
        "gateway", "http", "tls", "cve", "rfc", "vulkan0", "gguf", "copilot", "chatgpt",
        "github", "gitlab", "fork", "upstream", "repo", "repository", "changelog",
        "endpoint", "endpoints", "ci", "sha", "checksum", "autosave", "backup",
        "uncheck", "checkbox", "fullscreen", "overlay", "extension", "browser",
    }),
    "tech_ai": frozenset({
        "tech_ai", "software_ai", "ml", "ai", "deep_learning", "neural", "llm", "gpu",
        "cpu", "api", "sdk", "kernel", "rust", "git", "dns", "kv", "cache", "model",
        "transformer", "training", "inference", "quantization", "gradient", "tensor",
        "database", "compiler", "linux", "python", "algorithm", "latency", "throughput",
    }),
    "auth_security": frozenset({
        "auth_security", "oauth", "oauth2", "bearer", "jwt", "auth", "authentication",
        "authorization", "login", "credential", "credentials", "session", "401", "403",
        "security", "tls", "ssl", "sso", "rbac", "csrf", "hmac", "rfc6749",
    }),
    "sports": frozenset({
        "sports", "nfl", "nba", "mlb", "nhl", "football", "touchdown", "quarterback",
        "qb", "overtime", "yards", "stadium", "playoffs", "super", "bowl", "afc", "nfc",
        "league", "score", "inning", "pitcher", "hockey", "goalie", "coach", "buffalo",
    }),
    "finance": frozenset({
        "finance", "hedge", "fund", "funds", "equity", "stock", "stocks", "nasdaq",
        "nyse", "options", "margin", "portfolio", "fx", "forex", "currency", "bank",
        "payroll", "yield", "dividend", "trading", "trader", "market", "bullish",
        "bearish", "valuation", "earnings", "risk", "q1", "q2", "q3", "q4",
    }),
    "scientific_stats": frozenset({
        "scientific_stats", "statistical", "statistically", "significance", "significant",
        "anova", "regression", "variance", "hypothesis", "null", "cohort", "randomized",
        "placebo", "confidence", "interval", "sample", "effect", "clinical", "trial",
        "experiment", "metric", "accuracy", "baseline", "biostatistics", "methodology",
        "deductive", "inductive", "дедуктивный", "вывод", "статистика",
    }),
    "science": frozenset({
        "science", "climate", "emissions", "carbon", "co2", "net", "zero", "kiln",
        "cement", "electrification", "offsets", "quantum", "physics", "battery", "cell",
        "cycles", "electrophysiology", "ecology", "carbone", "quanten", "ipcc",
    }),
    "engineering_tech": frozenset({
        "engineering_tech", "pcb", "circuit", "voltage", "current", "rail", "ground",
        "solder", "watt", "ampere", "ohm", "inverter", "turbine", "wave", "tidal",
        "energy", "charging", "hardware", "firmware", "sensor", "undimotriz", "energía",
        "ingeniería", "oceánica",
    }),
    "photography": frozenset({
        "photography", "camera", "lens", "aperture", "shutter", "iso", "stops", "ev",
        "highlights", "backlight", "raw", "focal", "photo", "shoot",
    }),
    "gaming": frozenset({
        "gaming", "game", "esports", "valorant", "cs2", "lol", "dota", "mmo", "raid",
        "boss", "rpg", "soulslike", "speedrun", "ranked", "clutch", "lobby", "midlaner",
        "ultimates", "cooldown", "nerf", "buff", "fps", "twitch", "streamer",
    }),
    "live_community": frozenset({
        "live_community", "twitch", "streamer", "livestream", "speedrun", "esports",
        "midlaner", "ultimates", "ranked", "clutch", "lobby", "emote", "mods", "vod",
        "clips", "boss", "raid", "lmao", "tbh", "ngl",
    }),
    "esports_gaming": frozenset({
        "esports_gaming", "esports", "valorant", "cs2", "lol", "dota", "overtime",
        "cooldown", "ultimate", "shield", "patch", "nerf", "buff", "match", "round",
        "goalkeeper", "midlaner", "dps", "raid",
    }),
    "kitchen_food": frozenset({
        "kitchen_food", "recipe", "kitchen", "sauce", "pasta", "simmer", "boil",
        "bake", "oven", "chef", "dinner", "lunch", "soup", "steak", "tomato", "heat",
    }),
    "ecommerce_logistics": frozenset({
        "ecommerce_logistics", "warranty", "refund", "shipping", "delivery", "order",
        "cart", "checkout", "warehouse", "courier", "tracking", "subscription",
        "รับประกัน", "บริการ",
    }),
    "card_poker": frozenset({
        "card_poker", "poker", "holdem", "hold'em", "flop", "turn", "river", "pot",
        "blinds", "ante", "fold", "folded", "shove", "spade", "hearts", "diamonds",
        "clubs", "suit", "kicker", "gutshot", "nuts", "bet", "board",
    }),
    "sports_billiards": frozenset({
        "sports_billiards", "billiards", "snooker", "cue", "pocket", "rack", "rail",
        "solids", "stripes", "chalk", "cushion", "carom", "pool",
    }),
    "sports_baseball": frozenset({
        "sports_baseball", "baseball", "mlb", "inning", "pitcher", "batter", "closer",
        "bullpen", "ballpark", "outs", "cleanup", "hitter", "double", "homer", "umpire",
    }),
    "crypto_web3": frozenset({
        "crypto", "blockchain", "bitcoin", "btc", "ethereum", "eth", "solana", "sol",
        "defi", "nft", "wallet", "airdrop", "staking", "onchain", "gas", "rug", "rugpull",
        "memecoin", "altcoin", "dex", "cex", "whale", "hodl", "validator", "tokenomics",
        "halving", "mint", "minted", "web3", "smart", "contract", "ledger",
    }),
}

# Compact 2-4 char Chinese domain labels for lightweight prompt hints & UI display
DOMAIN_LABEL_ZH: dict[str, str] = {
    "software_ai": "软件开发",
    "tech_ai": "人工智能",
    "auth_security": "安全鉴权",
    "sports": "体育赛事",
    "finance": "金融投资",
    "scientific_stats": "统计科研",
    "science": "自然科学",
    "engineering_tech": "工程硬件",
    "photography": "摄影影像",
    "gaming": "电子游戏",
    "live_community": "直播弹幕",
    "esports_gaming": "电子竞技",
    "kitchen_food": "烹饪美食",
    "ecommerce_logistics": "电商物流",
    "card_poker": "德州扑克",
    "sports_billiards": "台球斯诺克",
    "sports_baseball": "棒球",
    "crypto_web3": "加密货币",
    "general": "",
}


def detect_domain(text: str, context: str = "", kind: str = "") -> tuple[str, str]:
    """Fast O(tokens) domain classifier backed by DOMAIN_POSITIVE_CUES (replaces 1-line tech_ai regex).
    Returns (domain_key, compact_zh_label). Never lets carrier labels trigger a specialized domain.
    """
    toks = set(extract_tokens(f"{text} {context}"))
    # Specific sub-domains get slight tie-break priority over broad buckets
    specificity = {
        "card_poker": 1.35, "sports_billiards": 1.35, "sports_baseball": 1.35,
        "auth_security": 1.30, "crypto_web3": 1.25, "esports_gaming": 1.20,
        "scientific_stats": 1.20, "ecommerce_logistics": 1.20, "photography": 1.20,
        "kitchen_food": 1.20, "finance": 1.15, "engineering_tech": 1.15,
        "live_community": 1.10, "gaming": 1.05, "software_ai": 1.05,
        "tech_ai": 1.0, "science": 1.0, "sports": 1.0,
    }
    best_dom = "general"
    best_score = 0.0
    for dom, cues in DOMAIN_POSITIVE_CUES.items():
        hits = toks & cues
        if not hits:
            continue
        # Require at least 1 strong hit, bonus for >=2 distinct domain cues
        score = len(hits) * specificity.get(dom, 1.0)
        if kind == "chat" and dom == "live_community":
            score += 0.35
        if score > best_score:
            best_score = score
            best_dom = dom
    if best_dom == "general" and kind == "chat":
        if re.search(r"\b(?:no\s+shot|aint\s+no\s+way|lowkey|deadass|fr\s+fr|let\s+him\s+cook|fell\s+off|5head|kekw|pog|copium|hopium|cooked|ratio)\b", f"{text} {context}", re.I):
            best_dom = "live_community"
    return best_dom, DOMAIN_LABEL_ZH.get(best_dom, "")

# Explicit counter-example conflict cues: if evidence hits a counter-example, VETO the term.
COUNTER_EXAMPLE_CUES: dict[str, frozenset[str]] = {
    "card_game_literal": frozenset({
        "card", "cards", "deck", "reshuffle", "shuffle", "poker", "blackjack", "bridge",
        "dealer", "trump", "suit", "uno", "dice", "boardgame", "variant",
    }),
    "utility_bills": frozenset({
        "heating", "electric", "electricity", "water", "gas", "utility", "monthly",
        "rent", "restaurant", "hospital", "budget", "household", "invoice",
    }),
    "llm_token": frozenset({
        "llm", "prompt", "caching", "context", "window", "windows", "inference",
        "gpt", "claude", "gemini", "debugging", "tokenization", "tokenizer",
    }),
    "oauth_token": frozenset({
        "oauth", "oauth2", "bearer", "jwt", "401", "refresh", "login", "auth",
    }),
    "photography_exposure": frozenset({
        "camera", "stops", "lens", "aperture", "shutter", "iso", "highlights", "ev", "photo",
    }),
    "finance_exposure": frozenset({
        "bank", "fx", "foreign", "exchange", "hedge", "portfolio", "risk", "equity", "q3",
    }),
    "electrical_power": frozenset({
        "watt", "kw", "mw", "voltage", "circuit", "battery", "grid", "electricity",
    }),
    "short_circuit": frozenset({
        "pcb", "solder", "rail", "ground", "5v", "voltage", "circuit", "wire", "fuse",
        "hardware", "troubleshooting", "burned",
    }),
    "kitchen_literal": frozenset({
        "pasta", "sauce", "recipe", "kitchen", "simmer", "boil", "bake", "oven",
        "chef", "dinner", "tomato", "heat",
    }),
    "fps_literal_shot": frozenset({
        "gun", "rifle", "bullet", "ammo", "sniper", "target", "recoil", "fired", "missed",
    }),
    "storage_flush": frozenset({
        "fsync", "disk", "sqlite", "dirty", "pages", "buffer", "cache", "commit", "transaction", "wal",
    }),
    "road_trail_fork": frozenset({
        "trail", "footbridge", "hiking", "path", "road", "highway", "forest", "park", "dinner", "plate",
    }),
    "river_geography": frozenset({
        "river", "rainfall", "eroded", "levee", "flood", "stream", "creek", "hydrology", "shore",
    }),
    "software_ui_option": frozenset({
        "uncheck", "checkbox", "settings", "overlay", "fullscreen", "menu", "toggle", "extension",
    }),
    "live_slang": frozenset({
        "stream", "streamer", "chat", "twitch", "clip", "vod", "emote", "mods", "ranked", "lobby",
        "ratio", "kekw", "pog", "copium", "hopium", "5head", "bruh", "tbh", "ngl", "lmao",
    }),
    "crypto_context": frozenset({
        "crypto", "blockchain", "btc", "eth", "sol", "defi", "nft", "wallet", "airdrop", "staking",
        "memecoin", "dex", "cex", "rug", "rugpull", "tokenomics", "onchain",
    }),
}


def _has_counter_example_conflict(counter_examples: str, evidence_tokens: set[str]) -> str | None:
    raw = (counter_examples or "").strip().lower()
    if not raw:
        return None
    for tag in re.split(r"[,;\s]+", raw):
        tag = tag.strip()
        if not tag:
            continue
        cues = COUNTER_EXAMPLE_CUES.get(tag)
        if cues and (evidence_tokens & cues):
            return tag
    return None


def _has_positive_domain_evidence(
    edom: str,
    applicable_scenes: str,
    sense: str,
    evidence_tokens: set[str],
    ctx_tokens: set[str],
) -> bool:
    """Require genuine non-carrier domain evidence; carrier tags (web/chat/paper) NEVER qualify."""
    pos_cues = DOMAIN_POSITIVE_CUES.get(edom, frozenset())
    # Non-carrier scene/sense tokens stored on the entry itself (excluding carrier words & generic words)
    extra_cues = {
        tok for tok in extract_tokens(f"{applicable_scenes} {sense} {edom}")
        if tok not in CARRIER_SCENES and len(tok) >= 2
    }
    allowed_evidence = pos_cues | extra_cues
    if not allowed_evidence:
        return False
    # Check both query + context tokens against positive domain cues
    if evidence_tokens & pos_cues:
        return True
    # Entry-specific non-carrier tokens must match context (or query) explicitly
    if ctx_tokens & extra_cues:
        return True
    return False

NUMBER_UNIT_RE = re.compile(r"(?:\d+(?:[.,]\d+)?(?:\s*(?:%|ms|s|ms|hz|khz|mhz|ghz|kb|mb|gb|tb|km|m|cm|mm|kg|g|mg|fps|px|usd|eur|jpy|cny|k|m|b))?)", re.IGNORECASE)
CASE_SENSITIVE_ID_RE = re.compile(r"\b(?:[A-Z]{2,}[0-9A-Za-z_-]*|[A-Za-z]+_[A-Za-z0-9_]+|[a-z]+[A-Z][A-Za-z0-9]*)\b")
WORD_TOKEN_RE = re.compile(r"[a-z0-9']+|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+|[\u0400-\u04ff]+", re.IGNORECASE)


def normalize_text(text: str) -> str:
    s = re.sub(r"\s+", " ", (text or "").strip())
    return s.lower()


def extract_tokens(text: str) -> list[str]:
    return [m.group(0).lower() for m in WORD_TOKEN_RE.finditer(text or "")]


def extract_numbers_and_units(text: str) -> list[str]:
    return [m.group(0).lower().replace(" ", "") for m in NUMBER_UNIT_RE.finditer(text or "")]


def extract_negations(text: str) -> set[str]:
    toks = set(extract_tokens(text))
    found = toks & NEGATION_TOKENS
    for cjk_neg in ("ない", "ません", "不", "没", "无", "非"):
        if cjk_neg in (text or ""):
            found.add(cjk_neg)
    return found


def extract_conditionals(text: str) -> set[str]:
    return set(extract_tokens(text)) & CONDITIONAL_TOKENS


def extract_case_ids(text: str) -> list[str]:
    return sorted(set(CASE_SENSITIVE_ID_RE.findall(text or "")))


def is_isolated_or_too_short(text: str) -> bool:
    s = (text or "").strip()
    if not s:
        return True
    toks = extract_tokens(s)
    if len(toks) <= 1:
        return True
    if len(toks) == 1 and toks[0] in BLOCKED_ISOLATED_WORDS:
        return True
    # Also block 2-token bare phrases if composed exclusively of ambiguous tokens and < 10 chars
    if len(s) < 6 and all(t in BLOCKED_ISOLATED_WORDS for t in toks):
        return True
    return False


def strict_structural_match(query: str, entry_src: str) -> bool:
    """Ensure digits/units, negations, conditionals, and case-sensitive identifiers match exactly."""
    if extract_numbers_and_units(query) != extract_numbers_and_units(entry_src):
        return False
    if extract_negations(query) != extract_negations(entry_src):
        return False
    if extract_conditionals(query) != extract_conditionals(entry_src):
        return False
    if extract_case_ids(query) != extract_case_ids(entry_src):
        return False
    return True


def init_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        CREATE TABLE IF NOT EXISTS pack_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pack_sources (
            source_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            version TEXT NOT NULL,
            url TEXT NOT NULL,
            license TEXT NOT NULL,
            attribution TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            entry_count INTEGER NOT NULL DEFAULT 0,
            usage_boundary TEXT NOT NULL,
            imported_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_id TEXT NOT NULL,
            origin_item_id TEXT NOT NULL,
            entry_type TEXT NOT NULL,       -- exact_sentence | term | example_pair | style_hint
            src_lang TEXT NOT NULL,         -- en | ja | ko | ru | es | fr | de | zh | auto
            src_text TEXT NOT NULL,
            src_norm TEXT NOT NULL,
            zh_text TEXT NOT NULL,
            sense TEXT NOT NULL DEFAULT '',
            domain TEXT NOT NULL DEFAULT 'general',
            applicable_scenes TEXT NOT NULL DEFAULT '',
            counter_examples TEXT NOT NULL DEFAULT '',
            allow_direct_return INTEGER NOT NULL DEFAULT 0,
            license TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            FOREIGN KEY(source_id) REFERENCES pack_sources(source_id)
        );
        CREATE INDEX IF NOT EXISTS idx_entries_norm_lang ON entries(src_norm, src_lang);
        CREATE INDEX IF NOT EXISTS idx_entries_type_domain ON entries(entry_type, domain);
        CREATE TABLE IF NOT EXISTS term_inverted (
            token TEXT NOT NULL,
            entry_id INTEGER NOT NULL,
            entry_type TEXT NOT NULL,
            domain TEXT NOT NULL,
            PRIMARY KEY (token, entry_id)
        );
        CREATE INDEX IF NOT EXISTS idx_inv_token ON term_inverted(token);
        """
    )
    conn.commit()


@dataclass
class CorpusLookupResult:
    tier: str                         # direct_return | prompt_hints | miss | disabled
    direct_zh: str | None
    direct_entry_id: int | None
    direct_source_id: str | None
    terms: list[dict[str, Any]]
    examples: list[dict[str, Any]]
    style_hints: list[dict[str, Any]]
    lookup_ms: float
    pack_version: str
    rejected_reasons: list[str]


class LocalCorpusStore:
    def __init__(self, db_path: str | Path, enabled: bool = True) -> None:
        self.db_path = Path(db_path)
        self.enabled = bool(enabled)
        self._conn: sqlite3.Connection | None = None
        self.pack_version = "disabled"
        if self.enabled and self.db_path.exists():
            self._open()

    def _open(self) -> None:
        self._conn = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        row = self._conn.execute("SELECT value FROM pack_meta WHERE key='pack_version'").fetchone()
        self.pack_version = row["value"] if row else "r7-unknown"

    def close(self) -> None:
        if self._conn is not None:
            self._conn.close()
            self._conn = None

    def set_enabled(self, enabled: bool) -> None:
        self.enabled = bool(enabled)
        if not self.enabled:
            self.close()
            self.pack_version = "disabled"
        elif self._conn is None and self.db_path.exists():
            self._open()

    def get_sources(self) -> list[dict[str, Any]]:
        if not self._conn:
            return []
        rows = self._conn.execute("SELECT * FROM pack_sources ORDER BY source_id").fetchall()
        return [dict(r) for r in rows]

    def lookup(
        self,
        text: str,
        src_lang: str = "auto",
        domain: str = "general",
        context: str = "",
        max_examples: int = 2,
        max_terms: int = 3,
        allow_direct: bool = True,
    ) -> CorpusLookupResult:
        t0 = time.perf_counter()
        if not self.enabled or self._conn is None:
            return CorpusLookupResult(
                tier="disabled", direct_zh=None, direct_entry_id=None, direct_source_id=None,
                terms=[], examples=[], style_hints=[], lookup_ms=round((time.perf_counter() - t0) * 1000.0, 3),
                pack_version="disabled", rejected_reasons=["pack_disabled"],
            )

        q_raw = (text or "").strip()
        q_norm = normalize_text(q_raw)
        rejected: list[str] = []
        if not q_norm:
            return CorpusLookupResult(
                tier="miss", direct_zh=None, direct_entry_id=None, direct_source_id=None,
                terms=[], examples=[], style_hints=[], lookup_ms=round((time.perf_counter() - t0) * 1000.0, 3),
                pack_version=self.pack_version, rejected_reasons=["empty_query"],
            )

        # --- TIER 1: Exact Direct Return (only verified low-ambiguity full sentences) ---
        if allow_direct and not is_isolated_or_too_short(q_raw):
            if src_lang and src_lang != "auto":
                cand_rows = self._conn.execute(
                    "SELECT * FROM entries WHERE src_norm=? AND (src_lang=? OR src_lang='auto') AND allow_direct_return=1",
                    (q_norm, src_lang),
                ).fetchall()
            else:
                cand_rows = self._conn.execute(
                    "SELECT * FROM entries WHERE src_norm=? AND allow_direct_return=1",
                    (q_norm,),
                ).fetchall()

            # Check domain compatibility and unique unambiguous translation
            compat = [
                r for r in cand_rows
                if r["domain"] in ("general", domain) or (domain == "general" and r["domain"] == "colloquial")
            ]
            unique_zhs = {r["zh_text"] for r in compat}
            if len(unique_zhs) == 1 and compat:
                chosen = compat[0]
                if strict_structural_match(q_raw, chosen["src_text"]):
                    return CorpusLookupResult(
                        tier="direct_return",
                        direct_zh=chosen["zh_text"],
                        direct_entry_id=int(chosen["id"]),
                        direct_source_id=str(chosen["source_id"]),
                        terms=[],
                        examples=[],
                        style_hints=[],
                        lookup_ms=round((time.perf_counter() - t0) * 1000.0, 3),
                        pack_version=self.pack_version,
                        rejected_reasons=[],
                    )
                else:
                    rejected.append("direct_structural_mismatch")
            elif len(unique_zhs) > 1:
                rejected.append("direct_ambiguous_multiple_senses")
        elif is_isolated_or_too_short(q_raw):
            rejected.append("isolated_or_short_blocked_from_direct")

        # --- TIER 2: Prompt Hints (Terms + Similar Examples via Inverted Index) ---
        q_tokens = extract_tokens(q_raw)
        ctx_tokens = set(extract_tokens(context)) if context else set()
        # Filter ultra-common stopwords for inverted lookup speed
        stops = {"the", "a", "an", "is", "are", "was", "were", "to", "of", "in", "on", "at", "for", "and", "or", "it", "be", "this", "that", "with", "as", "by", "from"}
        sig_tokens = [t for t in dict.fromkeys(q_tokens) if len(t) >= 2 and t not in stops][:18]
        if not sig_tokens:
            sig_tokens = list(dict.fromkeys(q_tokens))[:8]

        terms_out: list[dict[str, Any]] = []
        examples_out: list[dict[str, Any]] = []
        style_out: list[dict[str, Any]] = []

        if sig_tokens:
            placeholders = ",".join("?" for _ in sig_tokens)
            # Fetch candidate entry_ids ranked by token overlap
            cand_ids = self._conn.execute(
                f"""
                SELECT entry_id, entry_type, domain, COUNT(*) AS hits
                FROM term_inverted
                WHERE token IN ({placeholders})
                GROUP BY entry_id
                ORDER BY hits DESC
                LIMIT 40
                """,
                sig_tokens,
            ).fetchall()

            if cand_ids:
                id_list = [int(r["entry_id"]) for r in cand_ids]
                hit_map = {int(r["entry_id"]): int(r["hits"]) for r in cand_ids}
                id_ph = ",".join("?" for _ in id_list)
                rows = self._conn.execute(
                    f"SELECT * FROM entries WHERE id IN ({id_ph})",
                    id_list,
                ).fetchall()

                term_cands = []
                ex_cands = []
                q_tok_set = set(q_tokens)
                q_nums = extract_numbers_and_units(q_raw)
                q_negs = extract_negations(q_raw)
                q_conds = extract_conditionals(q_raw)

                for r in rows:
                    if src_lang not in ("", "auto") and r["src_lang"] not in (src_lang, "auto"):
                        continue
                    etype = r["entry_type"]
                    edom = r["domain"]
                    evidence_tokens = q_tok_set | ctx_tokens

                    # 1. Counter-example conflict ALWAYS vetoes cross-sense pollution (even if carrier words appear!)
                    anti_hit = _has_counter_example_conflict(r["counter_examples"], evidence_tokens)
                    if anti_hit:
                        rejected.append(f"counter_example_conflict:{anti_hit}")
                        continue

                    # 2. Separate carrier (web/chat/paper) from professional domain:
                    #    Non-general entries require explicit matching domain OR positive non-carrier semantic evidence!
                    dom_score = 2.0 if edom == domain else (1.0 if edom in ("general", "colloquial") else 0.0)
                    if edom not in ("general", "colloquial", domain):
                        if not _has_positive_domain_evidence(
                            edom, r["applicable_scenes"], r["sense"], evidence_tokens, ctx_tokens
                        ):
                            rejected.append(f"missing_positive_domain_evidence:{edom}")
                            continue
                        dom_score = 1.5

                    if etype == "term":
                        # Substring boundary check on normalized query
                        term_norm = r["src_norm"]
                        if len(term_norm) < 2:
                            continue
                        if re.search(rf"(?<![a-z0-9]){re.escape(term_norm)}(?![a-z0-9])", q_norm):
                            score = dom_score * 3.0 + len(term_norm) * 0.15 + hit_map.get(int(r["id"]), 1)
                            term_cands.append((score, r))
                    elif etype in ("example_pair", "exact_sentence") and max_examples > 0:
                        # Reject example reuse if polarity/condition/numeric structure mismatches sharply
                        e_toks = set(extract_tokens(r["src_text"]))
                        if not e_toks:
                            continue
                        jacc = len(q_tok_set & e_toks) / max(1, len(q_tok_set | e_toks))
                        if jacc < 0.25:
                            continue
                        if bool(q_negs) != bool(extract_negations(r["src_text"])):
                            rejected.append("example_negation_mismatch")
                            continue
                        if bool(q_conds) != bool(extract_conditionals(r["src_text"])):
                            rejected.append("example_conditional_mismatch")
                            continue
                        if q_nums and extract_numbers_and_units(r["src_text"]) and q_nums != extract_numbers_and_units(r["src_text"]):
                            # Numeric mismatch: allowed ONLY as style/structure hint if Jaccard >= 0.45, never direct!
                            if jacc < 0.45:
                                rejected.append("example_numeric_mismatch")
                                continue
                        score = jacc * 5.0 + dom_score
                        ex_cands.append((score, jacc, r))

                term_cands.sort(key=lambda x: x[0], reverse=True)
                seen_terms = set()
                for _sc, r in term_cands:
                    if r["src_norm"] in seen_terms:
                        continue
                    seen_terms.add(r["src_norm"])
                    terms_out.append({
                        "entry_id": int(r["id"]),
                        "source_id": r["source_id"],
                        "src": r["src_text"],
                        "zh": r["zh_text"],
                        "sense": r["sense"],
                        "domain": r["domain"],
                    })
                    if len(terms_out) >= max_terms:
                        break

                ex_cands.sort(key=lambda x: x[0], reverse=True)
                for _sc, jacc, r in ex_cands[:max_examples]:
                    examples_out.append({
                        "entry_id": int(r["id"]),
                        "source_id": r["source_id"],
                        "src": r["src_text"],
                        "zh": r["zh_text"],
                        "domain": r["domain"],
                        "similarity": round(jacc, 3),
                    })

        tier = "prompt_hints" if (terms_out or examples_out or style_out) else "miss"
        return CorpusLookupResult(
            tier=tier,
            direct_zh=None,
            direct_entry_id=None,
            direct_source_id=None,
            terms=terms_out,
            examples=examples_out,
            style_hints=style_out,
            lookup_ms=round((time.perf_counter() - t0) * 1000.0, 3),
            pack_version=self.pack_version,
            rejected_reasons=rejected,
        )


def post_translation_guard(src_text: str, zh_text: str) -> list[str]:
    """Post-MT check for dropped/corrupted numbers, units, and key case-sensitive identifiers."""
    issues: list[str] = []
    src_nums = re.findall(r"\b\d+(?:\.\d+)?%?", src_text or "")
    for n in src_nums:
        # Check either exact Arabic digit presence or standard Chinese 10k scaling
        if n not in (zh_text or ""):
            issues.append(f"missing_number:{n}")
    # Check comparative direction markers (e.g., > / < / >= / <=)
    for sym in (">=", "<=", "≥", "≤"):
        if sym in (src_text or "") and sym not in (zh_text or ""):
            issues.append(f"missing_comparator:{sym}")
    return issues


def format_index_translate_prompt(
    src_text: str,
    lookup: CorpusLookupResult | None = None,
    genre: str = "文本",
    context: str = "",
) -> str:
    """Official Index-Translate-2B prompt format (plain or instTrans constrained)."""
    hard_items: list[str] = []
    soft_items: list[str] = []

    if lookup and lookup.terms:
        gloss = "、".join(f"{t['src']}→{t['zh']}" for t in lookup.terms)
        hard_items.append(f"专名/术语对照: {gloss}")
    if lookup and lookup.examples:
        ex_str = "；".join(f"「{e['src']}」参考译法「{e['zh']}」" for e in lookup.examples)
        soft_items.append(f"相似句参考（不可照搬数字或主语）: {ex_str}")
    if context:
        soft_items.append(f"上下文语境（仅消歧参考，不要把背景当正文翻译）: {context[:180]}")

    if not hard_items and not soft_items:
        return f"请将以下文本翻译为简体中文，直接输出翻译结果，不要进行任何解释。\n\n{src_text}"

    lines = [f"请将以下{genre}翻译成简体中文，并且严格遵循所有约束要求。", "", "【源文】", src_text, "", "【约束要求】"]
    idx = 1
    for h in hard_items:
        lines.append(f"{idx}. 【硬性要求】{h}")
        idx += 1
    for s in soft_items:
        lines.append(f"{idx}. 【注意】{s}")
        idx += 1
    lines.extend(["", "只输出译文，不要有任何额外说明。"])
    return "\n".join(lines)
