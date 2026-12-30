const $ = id => document.getElementById(id)
const send = m => chrome.runtime.sendMessage(m)
const LANG_NAMES = {
  auto: '自动识别', en: '英语', ja: '日语', ko: '韩语',
  de: '德语', ru: '俄语', fr: '法语', es: '西班牙语'
}
$('version').textContent = 'v' + chrome.runtime.getManifest().version

function setState(text, mode = 'ready') {
  $('live').textContent = text
  document.body.dataset.state = mode
}

// 构建 voice-session 声波条
;(() => {
  const wb = $('waveBars')
  if (!wb) return
  ;[8, 15, 11, 18, 10, 14, 7].forEach((h, i) => {
    const b = document.createElement('span')
    b.className = 'v-bar'
    b.style.height = h + 'px'
    b.style.animationDelay = (i * 95) + 'ms'
    wb.append(b)
  })
})()

function fillCascade(el, count, color, activeCount) {
  if (!el) return
  el.textContent = ''
  const clamped = Math.max(0, Math.min(count, Math.round(activeCount)))
  for (let i = 0; i < count; i++) {
    const s = document.createElement('span')
    s.className = 'mc-sq'
    s.style.background = color
    s.style.opacity = i < clamped ? (0.45 + ((i * 29) % 55) / 100).toFixed(2) : '0.12'
    el.append(s)
  }
}

function renderCascade(stats, listening) {
  const live = stats?.live || {}
  const ocr = stats?.ocr || {}
  const submitted = Number(live.submitted || 0)
  const cacheHits = Number(live.cacheHits || 0)
  const completed = Number(live.completed || 0)
  const rtt = Number(live.aimdRttEwma || 0)
  const ocrDone = Number(ocr.completed || ocr.calls || ocr.requests || 0)

  const l0Ratio = submitted > 0 ? Math.min(1, cacheHits / Math.max(1, submitted)) : 0
  const l0Active = cacheHits > 0 ? Math.max(2, Math.round(l0Ratio * 14)) : (submitted > 0 ? 1 : 0)
  const l2Active = completed > 0 ? Math.min(14, Math.max(2, Math.round(completed / 4) + (listening ? 4 : 0))) : (listening ? 2 : 0)
  const ocrActive = ocrDone > 0 ? Math.min(14, Math.max(2, ocrDone)) : 0

  fillCascade($('mcL0'), 14, 'var(--accent)', l0Active)
  fillCascade($('mcL2'), 14, 'var(--indigo)', l2Active)
  fillCascade($('mcOcr'), 14, 'var(--emerald)', ocrActive)

  $('mcL0Val').textContent = cacheHits > 0 ? `${cacheHits} 命中` : '待命'
  $('mcL2Val').textContent = rtt > 0 && completed > 0 ? `${rtt}ms` : (listening ? '预热中' : '待命')
  $('mcOcrVal').textContent = ocrDone > 0 ? `${ocrDone} 张` : 'CPU'
  $('cascadeMeta').textContent = completed > 0 ? `已译 ${completed} 条` : '0 云端流量'
}

let activeTab = 'page'
let tabPinnedByUser = false
function setTab(next, byUser = false) {
  if (byUser) tabPinnedByUser = true
  activeTab = next === 'voice' ? 'voice' : 'page'
  $('seg').dataset.tab = activeTab
  $('tabPage').dataset.active = String(activeTab === 'page')
  $('tabVoice').dataset.active = String(activeTab === 'voice')
  $('tabPage').setAttribute('aria-selected', String(activeTab === 'page'))
  $('tabVoice').setAttribute('aria-selected', String(activeTab === 'voice'))
  $('panePage').classList.toggle('hidden', activeTab !== 'page')
  $('paneVoice').classList.toggle('hidden', activeTab !== 'voice')
}

function clampSize(v) {
  return Math.max(14, Math.min(54, Math.round(Number(v) || 32)))
}

function render(c) {
  const px = clampSize(c.size ?? 32)
  $('px').textContent = px + 'px'
  $('dual').checked = !!c.dual
  if ($('autoImages')) $('autoImages').checked = !!c.images
  const bi = c.bilingual !== false
  $('tgBi').dataset.on = String(bi)
  $('tgZh').dataset.on = String(!bi)
  $('btnLock').dataset.on = String(!!c.locked)
  const lang = c.voiceLang || c.lang || 'auto'
  $('voiceLangHint').textContent = LANG_NAMES[lang] || lang
  for (const btn of $('voiceLangGroup').querySelectorAll('.aui-lang-btn')) {
    btn.dataset.on = String(btn.dataset.lang === lang)
  }
}

async function init() {
  renderCascade(null, false)
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!/^https?:/.test(t?.url || '')) {
    setState('等待网页', 'idle')
    $('site').textContent = '请打开普通网页'
    $('voiceHint').textContent = '浏览器内置页面不支持扩展运行'
    document.querySelectorAll('button,input').forEach(el => { el.disabled = true })
    return
  }
  const site = new URL(t.url).hostname
  $('site').textContent = site
  const connected = await send({ op: 'connect', id: t.id }).catch(() => ({ error: '请检查网站访问权限' }))
  const read = () => send({ op: 'popupPrefs', id: t.id })
  let cfg = await read().catch(() => ({}))
  let issue = '', saving = Promise.resolve(), updates = 0
  render(cfg)

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[site] && !updates) {
      const nv = changes[site].newValue || {}
      Object.assign(cfg, {
        locked: !!nv.locked,
        bilingual: nv.bilingual !== false,
        size: nv.size ?? 32,
        dual: !!nv.dual,
        images: !!nv.images,
        lang: nv.lang || 'auto',
        voiceLang: nv.voiceLang || nv.lang || 'auto',
        x: nv.x,
        y: nv.y
      })
      render(cfg)
    }
  })

  function save(patch, apply = false) {
    Object.assign(cfg, patch)
    render(cfg)
    updates++
    saving = saving.then(async () => {
      const next = { ...(await read()), ...patch }
      await chrome.storage.local.set({ [site]: next })
      await chrome.tabs.sendMessage(t.id, { op: apply ? 'apply' : 'appearance', cfg: next }, apply ? {} : { frameId: 0 })
    }).catch(() => { issue = '请检查当前网站的访问权限' }).finally(() => updates--)
    return saving
  }

  $('tabPage').onclick = () => setTab('page', true)
  $('tabVoice').onclick = () => setTab('voice', true)

  $('dual').onchange = () => save({ dual: $('dual').checked }, true)
  if ($('autoImages')) $('autoImages').onchange = () => save({ images: $('autoImages').checked }, true)

  $('szDec').onclick = () => save({ size: clampSize((cfg.size ?? 32) - 2) })
  $('szInc').onclick = () => save({ size: clampSize((cfg.size ?? 32) + 2) })
  $('tgBi').onclick = () => save({ bilingual: true })
  $('tgZh').onclick = () => save({ bilingual: false })
  $('btnLock').onclick = () => save({ locked: !cfg.locked })

  $('voiceLangGroup').onclick = e => {
    const btn = e.target.closest?.('.aui-lang-btn')
    if (!btn) return
    const nextLang = btn.dataset.lang || 'auto'
    save({ voiceLang: nextLang, lang: nextLang })
    send({ op: 'setVoiceLang', id: t.id, lang: nextLang }).catch(() => {})
    $('footHint').textContent = `主播语种已设为：${LANG_NAMES[nextLang] || nextLang}`
    setTimeout(() => { $('footHint').textContent = '按 Esc 随时取消框选' }, 1600)
  }

  $('preview').onclick = async () => {
    const r = await send({ op: 'preview', id: t.id }).catch(() => ({ error: '当前页面无法预览字幕' }))
    if (r?.error) { issue = r.error; $('status').textContent = issue; return }
    window.close()
  }

  let resetTimer = 0
  $('reset').onclick = async () => {
    await save({ x: 0.5, y: 0.8 })
    await send({ op: 'center', id: t.id }).catch(() => {})
    await send({ op: 'preview', id: t.id }).catch(() => {})
    $('reset').textContent = '已居中'
    clearTimeout(resetTimer)
    resetTimer = setTimeout(() => { $('reset').textContent = '居中' }, 1200)
  }

  $('quickPick').onclick = async () => {
    try {
      await chrome.tabs.sendMessage(t.id, { op: 'pick', code: 'auto' }, { frameId: 0 })
      window.close()
    } catch {
      issue = '此页面暂不支持框选译图'
      $('status').textContent = issue
    }
  }

  $('actRetranslate').onclick = async () => {
    $('footHint').textContent = '正在重新扫描当前网页…'
    try {
      await chrome.tabs.sendMessage(t.id, { op: 'retranslate' }, { frameId: 0 })
      setTimeout(() => { $('footHint').textContent = '按 Esc 随时取消框选' }, 1400)
    } catch {
      issue = '此页面暂不支持重新扫描'
      $('status').textContent = issue
    }
  }

  let activeHere = false, busy = false, revision = 0
  async function listen(stopNow) {
    if (busy) return
    busy = true; revision++; issue = ''
    $('fallback').disabled = true
    $('voiceHint').textContent = stopNow ? '正在停止听译…' : '正在启动标签页听译…'
    try {
      const lang = cfg.voiceLang || cfg.lang || 'auto'
      const r = await send({ op: 'fallback', id: t.id, windowId: t.windowId, url: t.url, lang, end: stopNow })
      issue = /invoked|activeTab|permission/i.test(r?.error || '')
        ? '请从 Chrome 工具栏重新点开灵译，再开启听译'
        : r?.error || ''
    } catch {
      issue = '未获得标签页音频权限，请重新打开灵译再试'
    } finally {
      busy = false
      await refresh()
    }
  }
  $('fallback').onclick = () => listen(activeHere)

  async function refresh() {
    if (busy) return
    const seq = ++revision
    const [r, media, active, stats] = await Promise.all([
      send({ op: 'status', id: t.id }).catch(() => ({})),
      chrome.tabs.sendMessage(t.id, { op: 'mediaState' }, { frameId: 0 }).catch(() => null),
      chrome.tabs.get?.(t.id).catch(() => null),
      send({ op: 'labStats' }).catch(() => null)
    ])
    if (seq !== revision) return
    const here = r?.tab === t.id
    activeHere = here
    const hasMedia = here || media?.mode === 'live' || media?.mode === 'video' || media?.mode === 'uncertain' || !!active?.audible
    const label = media?.mode === 'live' ? '直播' : media?.mode === 'video' ? '视频' : (here || active?.audible) ? '音频' : '网页'
    $('site').textContent = site + ' · ' + label

    if (!tabPinnedByUser) {
      setTab(hasMedia ? 'voice' : 'page', false)
    }

    $('voiceBox').classList.toggle('voice-live', here)
    $('fallback').disabled = !here && !!media?.protected
    $('fallback').classList.toggle('danger', here)
    $('fallback').textContent = here ? '停止听译' : '开始听译'
    $('voiceLatency').textContent = here ? (stats?.live?.aimdRttEwma ? `~${stats.live.aimdRttEwma}ms · 本地` : '实时中') : '待命'

    $('voiceHint').textContent = here ? (r.last || '正在听译当前标签页声音')
      : !hasMedia ? '当前为普通网页，未检测到音频'
      : media?.protected ? '受保护的视频暂不支持听译'
      : (media?.muted || active?.mutedInfo?.muted) ? '视频已静音，取消静音后再点开始'
      : (media?.playing && media?.captions) ? '已检测到原文字幕，正在自动翻译'
      : '未点击前绝不捕获音轨'

    renderCascade(stats, here)

    if (connected.error) setState('连接受限', 'warn')
    else if (here) setState('听译中', 'ready')
    else if (media?.held) setState('已停止', 'idle')
    else if (media?.playing && media.captions) setState('字幕翻译', 'ready')
    else if (media?.playing && media.fallback) setState('待授权', 'warn')
    else if (media?.mode === 'page' && active?.audible) setState('检测到声音', 'ready')
    else if (media?.mode === 'page') setState('网页翻译', 'ready')
    else if (media?.playing && media.muted) setState('已静音', 'idle')
    else if (media?.playing && media.protected) setState('受保护', 'idle')
    else if (media?.playing) setState('直播就绪', 'idle')
    else setState('已就绪', 'ready')

    $('status').textContent = issue || connected.error || r?.error || (!r?.tab && r?.last && /超时|退出|失败|错误|不支持|请先/.test(r.last) ? r.last : '') || r?.chat || r?.page || ''
  }

  await refresh()
  setInterval(refresh, 1100)
}

init().catch(() => {
  setState('连接异常', 'warn')
  $('status').textContent = '请在扩展管理页重新加载灵译'
})
