// Unified feature switches for Dragon Lab (0.10.0-lab).
// Every optimization can be independently disabled to roll back to production-equivalent behavior.
(()=>{
  const defaults = {
    asrBackend: 'auto',                 // 'auto' (SenseVoice 0-VRAM + bounded-probe CT2 fallback) | 'ct2' | 'whispercpp'
    useSileroVad: true,                 // true -> stream continuous 96ms PCM to daemon Silero VAD v6 (cut ONCE); false -> legacy 20ms RMS
    rollingPrompt: true,
    langLock: true,
    incrementalPreview: false,          // default OFF until preview median gain beats final latency
    streamingPrefix: true,              // Round-11 sparse single_preview (950ms cap=1, idle single slot, RTF 0.46-0.52)
    streamingMode: 'single_preview',
    streamingStepMs: 950,
    streamingMinSpeechMs: 950,
    streamingMaxPartials: 1,
    overlapSep: false,                  // default OFF (gated bypass only; 2/4 clean FP on energy ratio)
    disambigV2: true,                   // zero-VRAM domain classification + entity disambig
    chatContextForward: true,           // fix worker.js stripping chat context
    firstMentionGloss: true,            // codename first-mention gloss with postId dedup
    zhOriginalGuard: true,              // skip MT for Chinese-original posts
    streamOcr: true,                    // whole-image OCR + TRUE progressive per-block push & paint
    ocrTableWholeImage: true,           // never band-split dense financial tables
    ocrQualityGuard: true,              // block hallucinated/mistranslated first chunks & decimal loss
    aimdScheduler: true,                // adaptive concurrency + voice priority lane
    tempoScheduler: true,               // Round-7 Tempo multi-class deadline & slack admission scheduler
    danmakuBatch: false,                // kept OFF: measured Step 2C micro-batch regressed vs native -np continuous batching
    danmakuBatchMax: 4,                 // retained for reproducible negative-result experiment
    shortPageUiBatch: false,            // R13 measured: SlangPro-Q6_K emits eos after line [1]; keep OFF and use -np 4 native continuous batching (20/20 ok)
    siteEnhance: true,                  // allow disabling site-specific selectors for pure generic retest
    cancelOffscreen: true,              // abort stale offscreen image/post jobs
    preventDuplicateEngineOnTimeout: true, // avoid double GPU/CPU inference after timeout
    preferBrowserInPageLyrics: true,    // standalone desktop client retired: render in-page bilingual subtitles directly without handshake wait
    chatNegativeCache: true             // Round-6 10s negative cache for untranslatable emotes/uppercase spam tokens
  };
  globalThis.DRAGON_LAB_GLOSSARY_VERSION = 'r6-g1';
  globalThis.DRAGON_LAB_FLAGS = Object.assign({}, defaults, globalThis.DRAGON_LAB_FLAGS || {});
  globalThis.dragonLabFlag = name => Object.hasOwn(globalThis.DRAGON_LAB_FLAGS, name)
    ? globalThis.DRAGON_LAB_FLAGS[name]
    : defaults[name];
})();
