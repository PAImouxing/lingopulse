// 灵译 · LingoPulse 跨刷新轻量本地缓存（IndexedDB + 内存镜像，20MB 软上限 + LRU 淘汰）
// v2 严格隔离键：v2 + translationEpoch + kind + lang + glossaryVersion + corpusVersion + domainHint + contextHash + textHash
(() => {
  if (globalThis.__lingoLocalCache) return
  const DB_NAME = 'lingopulse-local-cache-v1'
  const STORE_NAME = 'entries'
  const MAX_BYTES = 20 * 1024 * 1024
  const MAX_ENTRIES = 6000
  const EPOCH_RE = /^ep-[0-9a-f]{16}$/
  const mem = new Map()
  let dbPromise = null
  let totalBytesEst = 0
  let pruning = false

  function fnv1a(str) {
    let h = 0x811c9dc5
    const s = String(str || '')
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return (h >>> 0).toString(36)
  }

  function makeKey({ kind = 'page', lang = 'auto', glossaryVer = '', corpusVersion = '', domainHint = '', translationEpoch = undefined, context = '', text = '' }) {
    const ep = String(translationEpoch !== undefined ? translationEpoch : (globalThis.DRAGON_LAB_TRANSLATION_EPOCH || '')).trim()
    if (!EPOCH_RE.test(ep)) return ''
    const gv = glossaryVer || globalThis.DRAGON_LAB_GLOSSARY_VERSION || 'r6-g1'
    const cv = corpusVersion || globalThis.DRAGON_LAB_CORPUS_VERSION || 'off'
    const dh = String(domainHint || '').trim().toLowerCase()
    return `v2|${ep}|${kind}|${lang}|${gv}|${cv}|${dh}|${fnv1a(context)}|${fnv1a(text)}|${String(text).length}`
  }

  function openDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null)
    if (dbPromise) return dbPromise
    dbPromise = new Promise(resolve => {
      try {
        const req = indexedDB.open(DB_NAME, 1)
        req.onupgradeneeded = () => {
          const db = req.result
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const st = db.createObjectStore(STORE_NAME, { keyPath: 'k' })
            st.createIndex('at', 'at', { unique: false })
          }
        }
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
    return dbPromise
  }

  function memPut(key, entry) {
    if (mem.has(key)) mem.delete(key)
    mem.set(key, entry)
    if (mem.size > 1500) mem.delete(mem.keys().next().value)
  }

  function clearMem() {
    mem.clear()
  }

  async function getWithMeta(key) {
    if (!key || !key.startsWith('v2|')) return null
    if (mem.has(key)) {
      const hit = mem.get(key)
      mem.delete(key); mem.set(key, hit)
      return hit
    }
    const db = await openDb()
    if (!db) return null
    return new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly')
        const req = tx.objectStore(STORE_NAME).get(key)
        req.onsuccess = () => {
          const row = req.result
          if (row?.v) {
            const entry = { v: row.v, noFrontendRetry: Boolean(row.noFrontendRetry) }
            memPut(key, entry)
            try {
              const tx2 = db.transaction(STORE_NAME, 'readwrite')
              tx2.objectStore(STORE_NAME).put({ ...row, at: Date.now() })
            } catch {}
            resolve(entry)
          } else {
            resolve(null)
          }
        }
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }

  async function get(key) {
    const entry = await getWithMeta(key)
    return entry ? entry.v : null
  }

  async function pruneIfNeeded(db) {
    if (pruning || !db) return
    pruning = true
    try {
      await new Promise(resolve => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        const st = tx.objectStore(STORE_NAME)
        const idx = st.index('at')
        const rows = []
        let bytes = 0
        idx.openCursor().onsuccess = e => {
          const cur = e.target.result
          if (!cur) {
            totalBytesEst = bytes
            let dropCount = Math.max(0, rows.length - Math.floor(MAX_ENTRIES * 0.85))
            let i = 0
            while ((dropCount > 0 || bytes > MAX_BYTES * 0.85) && i < rows.length) {
              st.delete(rows[i].k)
              bytes -= rows[i].sz
              dropCount--
              i++
            }
            totalBytesEst = bytes
            resolve()
            return
          }
          const sz = Number(cur.value?.sz || 0)
          bytes += sz
          rows.push({ k: cur.value.k, sz })
          cur.continue()
        }
      })
    } catch {} finally {
      pruning = false
    }
  }

  async function set(key, value, meta = null) {
    if (!key || !key.startsWith('v2|') || value == null) return
    const payload = typeof value === 'string' ? value : value
    const sz = typeof payload === 'string' ? payload.length * 2 : JSON.stringify(payload).length * 2
    if (sz > 1_500_000) return
    const noFrontendRetry = Boolean(meta?.noFrontendRetry)
    memPut(key, { v: payload, noFrontendRetry })
    const db = await openDb()
    if (!db) return
    try {
      await new Promise(resolve => {
        const tx = db.transaction(STORE_NAME, 'readwrite')
        tx.objectStore(STORE_NAME).put({ k: key, v: payload, noFrontendRetry, sz, at: Date.now() })
        tx.oncomplete = resolve
        tx.onerror = resolve
      })
      totalBytesEst += sz
      if (totalBytesEst > MAX_BYTES) pruneIfNeeded(db)
    } catch {}
  }

  const api = { makeKey, fnv1a, get, getWithMeta, set, clearMem, MAX_BYTES }
  globalThis.__lingoLocalCache = api
  if (typeof module !== 'undefined' && module.exports) module.exports = api
})()
