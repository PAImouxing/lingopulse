(()=>{
const embedded=window!==top
// P0-7: Remove single-site player.twitch.tv whitelist; all frames discover candidates and
// Service Worker arbitrates one winner by tabId + frameId + documentId + mediaSessionId.
// NOTE: opaque-origin about:blank/blob:/data: iframes are intentionally excluded from blanket match_origin_as_fallback.
if(globalThis.__dragonAuto)return
const newMediaSessionId=()=>crypto?.randomUUID?.()||('ms-'+Date.now()+'-'+Math.random().toString(36).slice(2,8))
let frameMediaSessionId=newMediaSessionId()
const drmVideos=new WeakSet()
let heldPage=null
const held=()=>heldPage!==null&&heldPage===location.href
globalThis.__dragonAuto=true
let cfg={autoVoice:false,locked:false},current=null,starting=false,blocked=null,until=0
let mediaEpoch=0,startSeq=0,lastPrimaryVideo=null,lastPrimarySrc='',lastAdState=false
let lastHbAt=0,lastCaptionProbeAt=0,captionChannelReachableAt=0,captionChannelConfirmedAt=0,captionChannelSessionId=''
let liveUserRequested=false,livePausedByUser=false,liveStoppedByUser=false,liveResumeOnVisible=false
let voiceUiState='idle',voiceUiMessage='',voiceLiveConfirmed=false,connectingSince=0
let widgetCollapsed=false,widgetPos=null,widgetEl=null,widgetDragging=null
let widgetHovering=false,widgetManualExpand=false,widgetDimTimer=0,widgetCollapseTimer=0,widgetLastMode='',widgetRightAlign=true
const WIDGET_DOT_PX=18,WIDGET_DIM_DELAY_MS=2000,WIDGET_COLLAPSE_DELAY_MS=600
const WIDGET_EASE='cubic-bezier(0.23,1,0.32,1)'
const site=location.hostname
const send=m=>chrome.runtime.sendMessage(m).catch(()=>null)

const discoveredShadowRoots=new Set()
const boundShadowMediaRoots=new WeakSet()
let lastDeepSrScanAt=0
function collectOpenShadowRoots(force){
  const now=Date.now()
  for(const sr of discoveredShadowRoots){
    if(sr?.host&&!sr.host.isConnected)discoveredShadowRoots.delete(sr)
  }
  if(force||!lastDeepSrScanAt||now-lastDeepSrScanAt>=3000){
    lastDeepSrScanAt=now
    const seen=new Set()
    const visit=root=>{
      if(!root?.querySelectorAll||seen.has(root))return
      seen.add(root)
      for(const el of root.querySelectorAll('*')){
        const sr=el?.shadowRoot
        if(sr){
          if(!discoveredShadowRoots.has(sr)){
            if(!sr.host||sr.host.isConnected){
              discoveredShadowRoots.add(sr)
              if(typeof bindMediaListeners==='function')bindMediaListeners(sr)
            }
          }else if(typeof bindMediaListeners==='function'){
            bindMediaListeners(sr)
          }
          visit(sr)
        }
      }
    }
    visit(document)
    for(const sr of [...discoveredShadowRoots])visit(sr)
  }
  return discoveredShadowRoots
}
function queryAllDeep(sel){
  const out=[],seen=new Set()
  const addFrom=root=>{
    if(!root?.querySelectorAll)return
    for(const el of root.querySelectorAll(sel)){
      if(!seen.has(el)){seen.add(el);out.push(el)}
    }
  }
  addFrom(document)
  for(const sr of collectOpenShadowRoots(false))addFrom(sr)
  return out
}

// Track last time real visible DOM captions updated (prevents stale/hidden caption nodes from permanently disabling ASR!)
let lastDomCaptionAt=0,lastDomCaptionText=''
function inspectVisibleDomCaptions(){
  const shared=globalThis.__dragonMediaArb?.getVisibleDomCaptionEntries?.()
  let joined=''
  if(shared&&typeof shared.text==='string'){
    joined=shared.text.trim()
  }else{
    const selectors=[
      '.ytp-caption-segment',
      '[data-a-target="player-closed-caption-text"]',
      '[data-e2e="video-caption-text"]',
      '[class*="caption-text" i]'
    ]
    const texts=[]
    for(const sel of selectors){
      for(const el of queryAllDeep(sel)){
        if(el.closest('[data-dragon]'))continue
        if(globalThis.__dragonMediaArb?.isPlayerCaptionElement&&!globalThis.__dragonMediaArb.isPlayerCaptionElement(el))continue
        const r=el.getBoundingClientRect()
        if(r.width<6||r.height<6)continue
        const cs=getComputedStyle(el)
        if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity||'1')<0.05)continue
        const t=(el.textContent||'').trim()
        if(t&&texts[texts.length-1]!==t)texts.push(t)
      }
    }
    joined=texts.join(' ').trim()
  }
  if(joined){
    if(joined!==lastDomCaptionText){
      lastDomCaptionText=joined
      lastDomCaptionAt=Date.now()
    }
    return {visible:true,text:joined,fresh:(Date.now()-lastDomCaptionAt)<14000}
  }
  return {visible:false,text:'',fresh:false}
}

function isForeignText(s){
  const t=(s||'').trim()
  if(!t)return false
  return /[\p{L}]/u.test(t.replace(/\p{Script=Han}/gu,''))
}

function hasUsableTextTrack(v){
  if(globalThis.__dragonMediaArb?.pickNativeTrack)return !!globalThis.__dragonMediaArb.pickNativeTrack(v)
  if(!v?.textTracks)return false
  const nowT=Number(v.currentTime||0)
  for(const t of [...v.textTracks]){
    if(t.mode!=='showing'&&t.mode!=='hidden')continue
    if(!['captions','subtitles',undefined,''].includes(t.kind))continue
    // Ignore Chinese target tracks so we don't mistakenly treat empty or already-Chinese tracks as foreign timed captions
    if(/^zh\b/i.test(t.language||''))continue
    const active=[...(t.activeCues||[])].map(c=>(c.text||'').trim()).filter(Boolean)
    if(active.some(isForeignText))return true
    const cues=[...(t.cues||[])]
    if(cues.length){
      // Verify at least one non-empty foreign cue exists near current playback time (not an empty stub track!)
      const hasUpcoming=cues.some(c=>Number(c.endTime||0)>=Math.max(0,nowT-2)&&Number(c.startTime||0)<=nowT+35&&isForeignText(c.text))
      if(hasUpcoming)return true
    }
  }
  return false
}

function isCaptionChannelReady(v,hasNative,hasDom){
  if(!embedded)return true
  const now=Date.now()
  if(captionChannelConfirmedAt>0&&captionChannelSessionId===frameMediaSessionId&&now-captionChannelConfirmedAt<12000)return true
  if(now-lastCaptionProbeAt>=2000){
    lastCaptionProbeAt=now
    const r=v?.getBoundingClientRect?.()||{width:0,height:0}
    const area=Math.max(0,Math.round((r.width||0)*(r.height||0)))
    const probeMsId=frameMediaSessionId
    send({
      op:'captionChannelProbe',
      mediaSessionId:probeMsId,
      area,
      playing:!!(v&&!v.paused&&v.readyState>=2),
      muted:!!(v&&(v.muted||!v.volume)),
      drmProtected:!!(v&&(v.mediaKeys||drmVideos.has(v))),
      isAd:isAdPlaying(),
      hasNative:!!hasNative,
      hasDom:!!hasDom
    }).then(res=>{
      if(probeMsId!==frameMediaSessionId)return
      if(!res||res.mediaSessionId!==probeMsId)return
      if(res.ok&&res.winner&&res.channelReachable===true&&res.relayReady===true){
        captionChannelReachableAt=Date.now()
        captionChannelSessionId=probeMsId
      }else{
        captionChannelReachableAt=0
        captionChannelConfirmedAt=0
        captionChannelSessionId=''
      }
    }).catch(()=>{
      if(probeMsId===frameMediaSessionId){
        captionChannelReachableAt=0
        captionChannelConfirmedAt=0
        captionChannelSessionId=''
      }
    })
  }
  return false
}

function hasCaptions(v){
  if(!v)return false
  const hasNative=hasUsableTextTrack(v)
  const domCap=hasNative?{visible:false,fresh:false,text:''}:inspectVisibleDomCaptions()
  const hasDom=!hasNative&&domCap.visible&&domCap.fresh&&isForeignText(domCap.text)
  if(!hasNative&&!hasDom)return false
  // P1-5: cross-origin iframe must NOT suppress ASR until caption relay channel is confirmed winning & ready.
  return isCaptionChannelReady(v,hasNative,hasDom)
}

const readable=v=>!!(v&&(v.captureStream||v.srcObject?.getAudioTracks))

function isAdPlaying(){
  return !!document.querySelector('.html5-video-player.ad-showing,.ad-interrupting,[data-a-target="video-ad-label"]')
}

function player(){
  if(document.hidden||!cfg)return null
  let best=null,bestScore=0
  const cx=innerWidth/2,cy=innerHeight/2
  for(const v of queryAllDeep('video')){
    if(v.ended)continue
    const r=v.getBoundingClientRect()
    const w=Math.min(innerWidth,r.right)-Math.max(0,r.left)
    const h=Math.min(innerHeight,r.bottom)-Math.max(0,r.top)
    if(w<180||h<90)continue
    const cs=getComputedStyle(v)
    if(cs.visibility==='hidden'||cs.display==='none'||parseFloat(cs.opacity||'1')<0.05)continue
    // Center-proximity bonus ensures TikTok / Shorts multi-video feeds lock strictly onto the active centered video
    const vcx=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2
    const vcy=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2
    const dist=Math.hypot((vcx-cx)/Math.max(1,innerWidth),(vcy-cy)/Math.max(1,innerHeight))
    const centerFactor=Math.max(0.35,1.25-dist)
    const playFactor=(v.paused||v.readyState<2)?0.02:1.0
    const audioFactor=(v.muted||!v.volume)?0.35:1.0
    const score=w*h*playFactor*audioFactor*centerFactor
    if(score>bestScore){best=v;bestScore=score}
  }
  return best
}

// Comprehensive playback classification (player + page state + media timeline; NEVER relies on domain or duration=Infinity alone!)
function classifyMedia(v){
  if(!v){
    const frame=document.querySelector('iframe[src*="player.twitch.tv"],iframe[src*="youtube.com/embed/"],iframe[src*="youtube-nocookie.com/embed/"]')
    if(frame?.src){
      try{
        const url=new URL(frame.src)
        if(url.hostname==='player.twitch.tv')return {mode:url.searchParams.has('video')?'video':'live',certainty:'high',embedded:true}
        if(/(^|\.)youtube(?:-nocookie)?\.com$/.test(url.hostname))return {mode:'video',certainty:'medium',embedded:true}
      }catch{}
    }
    return {mode:'page',certainty:'high'}
  }
  const host=location.hostname.toLowerCase()
  const path=location.pathname||''
  const isTwitch=/(^|\.)twitch\.tv$/.test(host)
  const isYouTube=/(^|\.)youtube\.com$/.test(host)
  const isTikTok=/(^|\.)tiktok\.com$/.test(host)

  // Explicit VOD / short-form routes (Twitch VODs/clips -> VOD; YouTube Shorts/clips -> VOD; TikTok videos -> VOD)
  const explicitVodRoute=(isTwitch&&/^\/(videos\/\d+|[^/]+\/clip\/|clip\/)/i.test(path))
    ||(isYouTube&&/^\/(shorts\/|clip\/)/i.test(path))
    ||(isTikTok&&!/\/live(\/|$)/i.test(path))
  if(explicitVodRoute)return {mode:'video',certainty:'high'}

  const playerScope=v.closest?.('.video-player,.html5-video-player,[data-a-target="video-player"],[class*="player" i]')||document
  const liveBadge=!!(playerScope.querySelector?.(
    '[data-a-target="player-live-indicator"],.tw-channel-status-text-indicator,.html5-video-player.ytp-live,.ytp-live-badge[aria-disabled="true"],[data-e2e="live-tag"]'
  )||playerScope.matches?.('.html5-video-player.ytp-live'))
  const schemaLive=!!document.querySelector('[itemprop="isLiveBroadcast"][content="True"]')
  const schemaEnded=!!document.querySelector('[itemprop="endDate"]')
  const finiteDur=Number.isFinite(v.duration)&&v.duration>0
  const infDur=v.duration===Infinity
  const readyMeta=v.readyState>=1

  // YouTube Live vs YouTube VOD (including ended live DVR/VOD replays)
  if(isYouTube){
    if(liveBadge||(schemaLive&&!schemaEnded&&infDur))return {mode:'live',certainty:'high'}
    if(finiteDur&&!liveBadge)return {mode:'video',certainty:'high'}
  }
  // Twitch Live channel vs Twitch VOD
  if(isTwitch){
    if(liveBadge||(!explicitVodRoute&&/^\/[a-z0-9_]+\/?$/i.test(path)&&(infDur||!finiteDur)))return {mode:'live',certainty:'high'}
    if(finiteDur)return {mode:'video',certainty:'high'}
  }
  // TikTok Live
  if(isTikTok&&/\/live(\/|$)/i.test(path))return {mode:'live',certainty:'high'}

  // Generic multi-signal check
  if(liveBadge&&(infDur||!finiteDur))return {mode:'live',certainty:'high'}
  if(finiteDur&&!liveBadge)return {mode:'video',certainty:'high'}
  if(readyMeta&&infDur&&!liveBadge)return {mode:'uncertain',certainty:'low'}
  if(!readyMeta)return {mode:'uncertain',certainty:'low'}
  return {mode:'video',certainty:'medium'}
}

function mediaState(){
  const v=player()
  const cls=classifyMedia(v)
  if(!v)return {...cls,playing:false,captions:false,fallback:false,muted:false,protected:false,uiState:voiceUiState}
  const playing=!v.paused&&v.readyState>=2
  const captions=hasCaptions(v)
  const muted=!!(v.muted||!v.volume)
  const isProtected=!!(v.mediaKeys||drmVideos.has(v))
  const fallback=playing&&!muted&&!captions&&!isProtected&&(!readable(v)||blocked===v&&Date.now()<until)
  return {
    ...cls,
    playing,
    captions,
    fallback,
    muted,
    protected:isProtected,
    uiState:voiceUiState,
    liveUserRequested,
    livePausedByUser,
    liveStoppedByUser
  }
}

function audioLang(v){
  // 废除不可靠页面 meta/video lang 默认强锁；用户显式选定非 auto 语种最高优先（支持 2 位 ISO / yue / BCP-47），否则一律发 auto
  const chosen=String(cfg?.voiceLang||cfg?.lang||'auto').trim().split(/[-_]/)[0].toLowerCase()
  if(chosen&&chosen!=='auto'&&(/^[a-z]{2}$/.test(chosen)||chosen==='yue'))return chosen
  return 'auto'
}

function setVoiceUi(state,msg=''){
  voiceUiState=state
  voiceUiMessage=msg
  connectingSince=state==='connecting'?(connectingSince||Date.now()):0
  renderWidget()
}

function end(reason='ended',opts={}){
  startSeq++
  const c=current
  if(c){
    current=null
    try{c.node.onaudioprocess=null;c.node.disconnect();c.src.disconnect()}catch{}
    try{c.stream.getTracks().forEach(t=>t.stop())}catch{}
    try{c.ctx.close().catch(()=>{})}catch{}
    const keepArbitration=!!opts.keepArbitration||reason==='captions_active'||reason==='arbitration_revoked'
    send({
      op:'autoEnd',
      session:c.session,
      mediaSessionId:c.mediaSessionId||frameMediaSessionId,
      arbToken:Number(c.arbToken)||0,
      arbInstanceId:typeof c.arbInstanceId==='string'?c.arbInstanceId:'',
      reason,
      keepArbitration,
      explicit:!!opts.explicit,
      paused:opts.paused!==undefined?!!opts.paused:(!!c.v.paused&&!c.v.ended&&!document.hidden&&c.page===location.href)
    })
  }
  voiceLiveConfirmed=false
  if(opts.uiState)setVoiceUi(opts.uiState,opts.uiMsg||'')
}

let activeArbToken=0,activeArbInstanceId=''

function resetMediaSession(reason='switch'){
  const oldMsId=frameMediaSessionId
  mediaEpoch++
  startSeq++
  end(reason,{explicit:reason==='user_stop'})
  activeArbToken=0
  activeArbInstanceId=''
  const nextMsId=newMediaSessionId()
  lastHbAt=0
  lastCaptionProbeAt=0
  captionChannelReachableAt=0
  captionChannelConfirmedAt=0
  captionChannelSessionId=''
  liveUserRequested=false
  livePausedByUser=false
  liveStoppedByUser=false
  liveResumeOnVisible=false
  lastDomCaptionText=''
  lastDomCaptionAt=0
  voiceLiveConfirmed=false
  setVoiceUi('idle','')
  // W7-P1-5: strictly send reset with OLD mediaSessionId BEFORE rotating frameMediaSessionId.
  send({op:'mediaSessionReset',reason,epoch:mediaEpoch,mediaSessionId:oldMsId,nextMediaSessionId:nextMsId})
  frameMediaSessionId=nextMsId
}

// =========================================================================
// Player-scoped Floating Live Voice Widget (LingoPulse Micro-Glow Dot)
// Strictly confined inside main player area, fullscreen-safe, draggable,
// auto-morphs into an 18px frosted breathing dot on connecting/listening,
// dims after 2s idle, expands on hover/click with right-edge anchoring.
// =========================================================================
function ensureWidgetStyle(){
  if(embedded||document.querySelector('style[data-dragon="live-voice-style"]'))return
  const st=document.createElement('style')
  st.dataset.dragon='live-voice-style'
  st.textContent=`
@keyframes lp-ring-pulse{
  0%{transform:scale(1);opacity:.58}
  70%{transform:scale(1.85);opacity:0}
  100%{transform:scale(1.85);opacity:0}
}
@keyframes lp-fade-breathe{
  0%,100%{opacity:.92}
  50%{opacity:.58}
}
[data-dragon="live-voice-widget"][data-mode="dot"] [data-part="dot"]{
  position:relative;
}
[data-dragon="live-voice-widget"][data-pulse="true"] [data-part="dot"]::after{
  content:"";
  position:absolute;
  inset:-1px;
  border-radius:50%;
  background:var(--lp-color,#34d399);
  opacity:.5;
  pointer-events:none;
  animation:lp-ring-pulse 2.2s cubic-bezier(0.23,1,0.32,1) infinite;
}
[data-dragon="live-voice-widget"] button[data-part="primary"],
[data-dragon="live-voice-widget"] button[data-part="fold"]{
  transition:transform 140ms cubic-bezier(0.23,1,0.32,1),background-color 140ms ease,opacity 140ms ease;
}
[data-dragon="live-voice-widget"] button[data-part="primary"]:active,
[data-dragon="live-voice-widget"] button[data-part="fold"]:active{
  transform:scale(0.95);
}
@media(hover:hover) and (pointer:fine){
  [data-dragon="live-voice-widget"][data-mode="dot"]:hover{
    opacity:1!important;
    box-shadow:inset 0 1px 0 rgba(255,255,255,0.16),0 0 0 3px rgba(255,255,255,.10),0 6px 18px -4px rgba(0,0,0,.58)!important;
  }
  [data-dragon="live-voice-widget"] button[data-part="fold"]:hover{
    background:rgba(255,255,255,.12)!important;
    color:#F4F5F7!important;
  }
  [data-dragon="live-voice-widget"] button[data-part="primary"]:hover{
    filter:brightness(1.06);
  }
}
@media(prefers-reduced-motion:reduce){
  [data-dragon="live-voice-widget"],
  [data-dragon="live-voice-widget"] button{
    transition:opacity 180ms ease!important;
  }
  [data-dragon="live-voice-widget"][data-pulse="true"] [data-part="dot"]::after{
    animation:none!important;
    opacity:0!important;
  }
  [data-dragon="live-voice-widget"][data-pulse="true"] [data-part="dot"]{
    animation:lp-fade-breathe 2.6s ease-in-out infinite!important;
  }
}
`
  ;(document.head||document.documentElement)?.append(st)
}

function reducedMotion(){
  try{return !!window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches}catch{return false}
}

function clearWidgetDimTimer(){
  if(widgetDimTimer){clearTimeout(widgetDimTimer);widgetDimTimer=0}
}

function clearWidgetCollapseTimer(){
  if(widgetCollapseTimer){clearTimeout(widgetCollapseTimer);widgetCollapseTimer=0}
}

function shouldUseDotMode(){
  if(voiceUiState==='needs_auth'||voiceUiState==='unreadable')return false
  if(widgetHovering||widgetManualExpand)return false
  if(voiceUiState==='connecting'||voiceUiState==='listening')return true
  return !!widgetCollapsed
}

function scheduleWidgetDim(el){
  clearWidgetDimTimer()
  if(!el)return
  el.style.opacity='1'
  el.dataset.dimmed='false'
  if(!shouldUseDotMode()||widgetDragging)return
  widgetDimTimer=setTimeout(()=>{
    widgetDimTimer=0
    if(!widgetEl||!shouldUseDotMode()||widgetHovering||widgetManualExpand||widgetDragging)return
    widgetEl.style.opacity='0.45'
    widgetEl.dataset.dimmed='true'
  },WIDGET_DIM_DELAY_MS)
}

function animateWidgetMorph(el,mode){
  if(!el||widgetLastMode===mode)return
  const prev=widgetLastMode
  widgetLastMode=mode
  if(!prev||reducedMotion()||typeof el.animate!=='function')return
  try{
    const fromScale=mode==='dot'?1.18:0.9
    el.animate(
      [
        {transform:`scale(${fromScale})`,opacity:0.78},
        {transform:'scale(1)',opacity:1}
      ],
      {duration:220,easing:WIDGET_EASE}
    )
  }catch{}
}

function ensureWidget(){
  if(widgetEl||embedded)return widgetEl
  ensureWidgetStyle()
  const el=document.createElement('div')
  el.dataset.dragon='live-voice-widget'
  el.dataset.mode='pill'
  el.dataset.dimmed='false'
  el.dataset.expanded='true'
  el.translate=false
  el.style.cssText=[
    'all:initial',
    'position:fixed!important',
    'box-sizing:border-box',
    'z-index:2147483646',
    'display:none',
    'align-items:center',
    'justify-content:center',
    'gap:7px',
    'padding:4px 5px 4px 10px',
    'border-radius:8px',
    'background:rgba(18,20,23,0.82)',
    'color:#F4F5F7',
    'border:1px solid rgba(255,255,255,0.10)',
    'backdrop-filter:blur(18px) saturate(180%)',
    '-webkit-backdrop-filter:blur(18px) saturate(180%)',
    'box-shadow:inset 0 1px 0 rgba(255,255,255,0.08),0 12px 28px -8px rgba(0,0,0,0.60)',
    'font:600 12px/1.2 -apple-system,"SF Pro Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif',
    'user-select:none',
    'touch-action:none',
    'cursor:grab',
    `transition:opacity 220ms ${WIDGET_EASE}, transform 220ms ${WIDGET_EASE}, background-color 180ms ease, box-shadow 180ms ease, border-radius 180ms ${WIDGET_EASE}`
  ].join(';')
  el.innerHTML=''
  const dot=document.createElement('span')
  dot.dataset.part='dot'
  dot.style.cssText='width:7px;height:7px;border-radius:50%;background:#8A8F98;flex:none;display:inline-block'
  const label=document.createElement('span')
  label.dataset.part='label'
  label.style.cssText='white-space:nowrap;max-width:180px;overflow:hidden;text-overflow:ellipsis;color:#F4F5F7;font-size:11.5px;font-weight:550;font-variant-numeric:tabular-nums'
  const btnPrimary=document.createElement('button')
  btnPrimary.type='button';btnPrimary.dataset.part='primary'
  btnPrimary.style.cssText='all:unset;cursor:pointer;display:inline-flex;align-items:center;height:22px;padding:0 9px;border-radius:6px;background:#34D399;color:#07130F;font-weight:650;font-size:11.5px;line-height:1;white-space:nowrap'
  const btnFold=document.createElement('button')
  btnFold.type='button';btnFold.dataset.part='fold'
  btnFold.title='收起为小圆点'
  btnFold.textContent='−'
  btnFold.style.cssText='all:unset;cursor:pointer;width:22px;height:22px;text-align:center;line-height:22px;border-radius:6px;color:#8A8F98;font-size:13px;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.06)'
  el.append(dot,label,btnPrimary,btnFold)

  el.addEventListener('pointerenter',()=>{
    clearWidgetCollapseTimer()
    clearWidgetDimTimer()
    widgetHovering=true
    if(el.dataset.mode==='dot'){
      renderWidget()
    }else{
      el.style.opacity='1'
      el.dataset.dimmed='false'
    }
  })
  el.addEventListener('pointerleave',()=>{
    if(widgetDragging)return
    clearWidgetCollapseTimer()
    widgetCollapseTimer=setTimeout(()=>{
      widgetCollapseTimer=0
      widgetHovering=false
      if(voiceUiState==='connecting'||voiceUiState==='listening'||widgetCollapsed){
        widgetManualExpand=false
        renderWidget()
      }
    },WIDGET_COLLAPSE_DELAY_MS)
  })

  el.addEventListener('pointerdown',e=>{
    if(e.target.closest('button')||e.button!==0)return
    clearWidgetCollapseTimer()
    clearWidgetDimTimer()
    el.style.opacity='1'
    el.dataset.dimmed='false'
    const r=el.getBoundingClientRect()
    widgetDragging={
      dx:e.clientX-r.left,
      dy:e.clientY-r.top,
      sx:e.clientX,
      sy:e.clientY,
      moved:false,
      canMove:!cfg?.locked
    }
    if(!cfg?.locked){
      e.preventDefault();e.stopPropagation()
      try{el.setPointerCapture?.(e.pointerId)}catch{}
      el.style.cursor='grabbing'
    }
  })
  el.addEventListener('pointermove',e=>{
    if(!widgetDragging||!widgetDragging.canMove||!el._playerBox)return
    if(!widgetDragging.moved&&Math.hypot(e.clientX-widgetDragging.sx,e.clientY-widgetDragging.sy)<=4)return
    widgetDragging.moved=true
    const b=el._playerBox
    const w=el.offsetWidth||120,h=el.offsetHeight||30
    const nx=Math.max(b.x+8,Math.min(b.x+b.w-w-8,e.clientX-widgetDragging.dx))
    const ny=Math.max(b.y+8,Math.min(b.y+b.h-h-76,e.clientY-widgetDragging.dy))
    widgetRightAlign=(nx+w/2)>=(b.x+b.w/2)
    widgetPos={
      rx:(nx-b.x)/Math.max(1,b.w),
      rr:(nx+w-b.x)/Math.max(1,b.w),
      ry:(ny-b.y)/Math.max(1,b.h)
    }
    el.style.left=Math.round(nx)+'px'
    el.style.top=Math.round(ny)+'px'
  })
  const stopDrag=()=>{
    if(!widgetDragging)return
    const wasMoved=widgetDragging.moved
    widgetDragging=null
    el.style.cursor=el.dataset.mode==='dot'?'pointer':(cfg?.locked?'default':'grab')
    if(!wasMoved&&el.dataset.mode==='dot'){
      // Single click on dot cleanly expands status & Stop button (prevents accidental stream cutoff!)
      clearWidgetCollapseTimer()
      clearWidgetDimTimer()
      widgetManualExpand=true
      if(voiceUiState!=='connecting'&&voiceUiState!=='listening')widgetCollapsed=false
      renderWidget()
      return
    }
    if(shouldUseDotMode())scheduleWidgetDim(el)
  }
  el.addEventListener('pointerup',stopDrag)
  el.addEventListener('pointercancel',stopDrag)

  btnPrimary.addEventListener('click',e=>{
    e.preventDefault();e.stopPropagation()
    onWidgetPrimaryClick()
  })
  btnFold.addEventListener('click',e=>{
    e.preventDefault();e.stopPropagation()
    clearWidgetCollapseTimer()
    widgetHovering=false
    widgetManualExpand=false
    if(voiceUiState==='connecting'||voiceUiState==='listening'){
      // Fold immediately back to the breathing dot without stopping live audio
      renderWidget()
      return
    }
    widgetCollapsed=!widgetCollapsed
    renderWidget()
  })
  widgetEl=el
  return el
}

function onWidgetPrimaryClick(){
  const v=player()
  if(!v)return
  if(v.mediaKeys){
    setVoiceUi('unreadable','受保护视频不支持听译')
    return
  }
  if(v.muted||!v.volume){
    setVoiceUi('unreadable','视频已静音，取消静音后可听译')
    return
  }
  if(voiceUiState==='listening'||voiceUiState==='connecting'){
    // One clean click stops or cancels immediately — no redundant pause/stop or dead "连接中" button!
    onWidgetStopClick()
    return
  }
  if(voiceUiState==='needs_auth'){
    // Guide user explicitly: tabCapture requires toolbar action click per Chrome API
    setVoiceUi('needs_auth','请点右上角灵译图标开启')
    send({op:'requestToolbarAuthHint'})
    return
  }
  // Start or resume live voice immediately — morphs right into breathing dot!
  liveStoppedByUser=false
  livePausedByUser=false
  liveResumeOnVisible=false
  liveUserRequested=true
  widgetCollapsed=false
  widgetHovering=false
  widgetManualExpand=false
  clearWidgetCollapseTimer()
  blocked=null;until=0
  setVoiceUi('connecting','连接中…')
  check()
}

function onWidgetStopClick(){
  startSeq++
  liveUserRequested=false
  livePausedByUser=false
  liveStoppedByUser=true
  liveResumeOnVisible=false
  widgetHovering=false
  widgetManualExpand=false
  clearWidgetCollapseTimer()
  clearWidgetDimTimer()
  end('user_stop',{explicit:true,paused:false,uiState:'stopped',uiMsg:'听译已停止'})
}

function placeWidget(v){
  if(!widgetEl||!v)return
  const root=document.fullscreenElement||document.documentElement
  if(widgetEl.parentNode!==root)root.append(widgetEl)
  const r=v.getBoundingClientRect()
  const x=Math.max(0,r.left),y=Math.max(0,r.top)
  const w=Math.min(innerWidth,r.right)-x,h=Math.min(innerHeight,r.bottom)-y
  if(w<180||h<100){widgetEl.style.display='none';return}
  widgetEl._playerBox={x,y,w,h}
  if(widgetDragging)return
  const isDot=widgetEl.dataset.mode==='dot'
  const ew=widgetEl.offsetWidth||(isDot?WIDGET_DOT_PX:140)
  const eh=widgetEl.offsetHeight||(isDot?WIDGET_DOT_PX:30)
  // Anchor right edge when on the right half so dot->pill expands smoothly inward (never clips off-screen!)
  let rawLeft
  if(widgetPos){
    if(widgetRightAlign&&typeof widgetPos.rr==='number')rawLeft=x+w*widgetPos.rr-ew
    else rawLeft=x+w*widgetPos.rx
  }else{
    rawLeft=x+w-ew-14
  }
  const left=Math.max(x+8,Math.min(x+w-ew-8,rawLeft))
  const top=widgetPos
    ? Math.max(y+8,Math.min(y+h-eh-76,y+h*widgetPos.ry))
    : Math.max(y+8,Math.min(y+h-eh-76,y+12))
  widgetEl.style.left=Math.round(left)+'px'
  widgetEl.style.top=Math.round(top)+'px'
  widgetEl.style.transformOrigin=widgetRightAlign?'right center':'left center'
  widgetEl.style.cursor=isDot?'pointer':(cfg?.locked?'default':'grab')
}

function renderWidget(){
  if(embedded)return
  const v=player()
  const cls=classifyMedia(v)
  // Show floating widget on live streams, uncertain streams, or whenever user explicitly needs auth/status on a player
  const needWidget=!!v&&!document.hidden&&(
    cls.mode==='live'
    ||cls.mode==='uncertain'
    ||voiceUiState==='needs_auth'
    ||voiceUiState==='unreadable'
    ||voiceUiState==='connecting'
    ||voiceUiState==='listening'
    ||voiceUiState==='paused'
  )
  if(!needWidget){
    clearWidgetDimTimer()
    clearWidgetCollapseTimer()
    if(widgetEl)widgetEl.style.display='none'
    return
  }
  const el=ensureWidget()
  if(!el)return
  // Locked mode hides controls unobtrusively when idle, keeping only minimal status if active
  if(cfg?.locked&&voiceUiState==='idle'&&cls.mode!=='live'){
    clearWidgetDimTimer()
    el.style.display='none'
    return
  }
  ensureWidgetStyle()
  el.style.display='flex'
  el.dataset.voiceState=voiceUiState
  const dot=el.querySelector('[data-part="dot"]')
  const label=el.querySelector('[data-part="label"]')
  const btnPrimary=el.querySelector('[data-part="primary"]')
  const btnFold=el.querySelector('[data-part="fold"]')

  const colors={
    idle:'#9aa3b2',
    connecting:'#fbbf24',
    listening:'#34d399',
    paused:'#60a5fa',
    unreadable:'#f87171',
    needs_auth:'#f59e0b',
    stopped:'#9aa3b2'
  }
  const activeColor=colors[voiceUiState]||'#9aa3b2'
  dot.style.background=activeColor
  el.style.setProperty?.('--lp-color',activeColor)
  const shouldPulse=voiceUiState==='connecting'||voiceUiState==='listening'
  el.dataset.pulse=shouldPulse?'true':'false'

  const dotMode=shouldUseDotMode()
  const nextMode=dotMode?'dot':'pill'
  el.dataset.mode=nextMode
  el.dataset.expanded=dotMode?'false':'true'

  if(dotMode){
    el.style.width=WIDGET_DOT_PX+'px'
    el.style.height=WIDGET_DOT_PX+'px'
    el.style.padding='0'
    el.style.gap='0'
    el.style.borderRadius='999px'
    el.style.background='rgba(22,25,31,0.82)'
    el.style.border='1px solid rgba(255,255,255,0.14)'
    el.style.boxShadow=`inset 0 1px 0 rgba(255,255,255,0.12), 0 0 12px ${activeColor}5c, 0 4px 12px rgba(0,0,0,0.48)`
    dot.style.display='inline-block'
    dot.style.width='8px'
    dot.style.height='8px'
    dot.style.boxShadow=`0 0 8px ${activeColor}`
    label.style.display='none'
    btnPrimary.style.display='none'
    btnFold.style.display='none'
    const tipPrefix=voiceUiState==='listening'?(voiceUiMessage||'听译中'):voiceUiState==='connecting'?(voiceUiMessage||'连接中…'):'已收起'
    el.title=`灵译 · ${tipPrefix}（悬停或单击展开 / 停止）`
    el.setAttribute?.('aria-label',el.title)
    scheduleWidgetDim(el)
  }else{
    clearWidgetDimTimer()
    el.style.width='auto'
    el.style.height='auto'
    el.style.opacity='1'
    el.dataset.dimmed='false'
    el.style.padding='4px 5px 4px 10px'
    el.style.gap='7px'
    el.style.borderRadius='8px'
    el.style.background='rgba(22,25,31,0.88)'
    el.style.border='1px solid rgba(255,255,255,0.08)'
    el.style.boxShadow='inset 0 1px 0 rgba(255,255,255,0.08), 0 12px 28px -8px rgba(0,0,0,0.60)'
    dot.style.display='inline-block'
    dot.style.width='7px'
    dot.style.height='7px'
    dot.style.boxShadow=shouldPulse?`0 0 6px ${activeColor}`:'none'
    btnFold.style.display=''
    btnFold.textContent='−'
    btnFold.title=shouldPulse?'收起为小圆点':'收起'
    btnFold.style.width='22px'
    btnFold.style.height='22px'
    btnFold.style.lineHeight='22px'
    btnFold.style.borderRadius='6px'
    btnFold.style.background='rgba(255,255,255,0.06)'
    btnFold.style.color='#8A8F98'
    el.title=''
    el.setAttribute?.('aria-label','灵译实时听译控制')
    if(voiceUiState==='connecting'){
      label.style.display=''
      label.textContent=voiceUiMessage||'连接中…'
      btnPrimary.style.display=''
      btnPrimary.textContent='取消'
      btnPrimary.style.background='rgba(255,255,255,0.10)'
      btnPrimary.style.border='1px solid rgba(255,255,255,0.10)'
      btnPrimary.style.color='#F4F5F7'
    }else if(voiceUiState==='listening'){
      label.style.display=''
      label.textContent=voiceUiMessage||'听译中'
      btnPrimary.style.display=''
      btnPrimary.textContent='停止'
      btnPrimary.style.background='rgba(248,113,113,0.16)'
      btnPrimary.style.border='1px solid rgba(248,113,113,0.28)'
      btnPrimary.style.color='#F87171'
    }else if(voiceUiState==='needs_auth'){
      label.style.display=''
      label.textContent='需点右上角灵译图标'
      btnPrimary.style.display=''
      btnPrimary.textContent='去开启'
      btnPrimary.style.background='#FBBF24'
      btnPrimary.style.border='1px solid transparent'
      btnPrimary.style.color='#161108'
    }else if(voiceUiState==='unreadable'){
      label.style.display=''
      label.textContent=voiceUiMessage||'暂不可听译'
      const canRetry=!/受保护/.test(voiceUiMessage||'')
      btnPrimary.style.display=canRetry?'':'none'
      btnPrimary.textContent='重试'
      btnPrimary.style.background='rgba(255,255,255,0.12)'
      btnPrimary.style.border='1px solid rgba(255,255,255,0.10)'
      btnPrimary.style.color='#F4F5F7'
    }else{
      // Clean single CTA for idle / stopped / paused — zero duplicate labels!
      label.style.display='none'
      btnPrimary.style.display=''
      btnPrimary.textContent='开始听译'
      btnPrimary.style.background='#34D399'
      btnPrimary.style.border='1px solid transparent'
      btnPrimary.style.color='#0D1412'
    }
  }
  animateWidgetMorph(el,nextMode)
  placeWidget(v)
}

function selected(){
  const v=player()
  if(!v)return null
  const cls=classifyMedia(v)
  // Detect player switch, same-element src change, or ad-to-main transition
  const curSrc=v.currentSrc||v.src||''
  const adNow=isAdPlaying()
  if(lastPrimaryVideo&&(v!==lastPrimaryVideo||curSrc!==lastPrimarySrc||adNow!==lastAdState)){
    resetMediaSession(adNow!==lastAdState?'ad_transition':'video_switch')
  }
  lastPrimaryVideo=v
  lastPrimarySrc=curSrc
  lastAdState=adNow

  if(v.paused||v.readyState<2){
    if(cls.mode==='live'&&!liveUserRequested&&!livePausedByUser&&!liveStoppedByUser)renderWidget()
    else if(liveUserRequested)setVoiceUi('connecting',v.paused?'等待播放…':'缓冲中…')
    return null
  }
  if(v.mediaKeys){
    if(cls.mode==='live'||liveUserRequested)setVoiceUi('unreadable','受保护视频不支持听译')
    return null
  }
  if(v.muted||!v.volume){
    if(!hasCaptions(v)&&(cls.mode==='live'||liveUserRequested))setVoiceUi('unreadable','视频静音且无字幕')
    return null
  }
  if(hasCaptions(v)){
    if(current||voiceUiState==='connecting'||voiceUiState==='listening')end('captions_active',{paused:true,keepArbitration:true,uiState:'paused',uiMsg:'原生字幕接管中'})
    return null
  }
  // CRITICAL P0-A #1: Live/uncertain streams (and all media when autoVoice is false) NEVER capture audio automatically before user clicks "开始听译"!
  if(cls.mode==='live'||cls.mode==='uncertain'||cfg?.autoVoice===false){
    if(!liveUserRequested){
      if(!livePausedByUser&&!liveStoppedByUser&&voiceUiState!=='needs_auth'&&voiceUiState!=='unreadable')setVoiceUi('idle','')
      else renderWidget()
      return null
    }
  }else if(liveStoppedByUser||livePausedByUser){
    renderWidget()
    return null
  }
  if(!readable(v)){
    setVoiceUi('needs_auth','音轨受限，请点右上角灵译图标授权')
    return null
  }
  return v
}

// Metadata-only warmup for VOD watch pages only; NEVER capture live stream audio before user clicks!
let warmedPage=''
function preload(){
  if(!cfg||cfg.autoVoice===false||document.hidden||current||starting||location.href===warmedPage)return
  const v=player()
  if(!v)return
  const cls=classifyMedia(v)
  if(cls.mode!=='video')return
  if(!v.paused||v.currentTime>0&&v.played?.length||v.muted||!v.volume||v.mediaKeys||!readable(v)||hasCaptions(v))return
  const r=v.getBoundingClientRect()
  if(r.width<480||r.height<240)return
  warmedPage=location.href
  send({op:'warmVideo'})
}

async function check(){
  if(held()){end('held');return}
  heldPage=null
  if(starting)return
  if(!chrome.runtime?.id){end('ext_gone');clearInterval(interval);return}
  const v=selected()
  if(!v&&!current){preload();renderWidget();return}
  if(current&&current.v===v&&current.page===location.href&&current.url===(v.currentSrc||v.src||'')&&current.mediaSessionId===frameMediaSessionId&&current.track.readyState==='live'){
    // P1-6: active winner refreshes arbitration heartbeat so worker never expires activeKey or misses revocations.
    const nowHb=Date.now()
    if(nowHb-lastHbAt>=2500){
      lastHbAt=nowHb
      const hbRect=v.getBoundingClientRect()
      const hbArea=Math.max(0,Math.round(hbRect.width*hbRect.height))
      const hbMsId=frameMediaSessionId
      const hbSession=current.session
      send({
        op:'mediaCandidate',
        mediaSessionId:hbMsId,
        area:hbArea,
        playing:!v.paused&&v.readyState>=2,
        muted:!!(v.muted||!v.volume),
        hasAudio:readable(v),
        drmProtected:!!(v.mediaKeys||drmVideos.has(v)),
        isAd:isAdPlaying(),
        captionState:hasUsableTextTrack(v)?'native_track':(inspectVisibleDomCaptions().fresh?'dom_caption':'none'),
        url:v.currentSrc||v.src||'',
        mediaMode:classifyMedia(v).mode,
        heartbeat:true
      }).then(res=>{
        if(!res)return
        if(res.winner===true&&hbMsId===frameMediaSessionId&&current&&current.session===hbSession){
          // P3-11 / P3-17: atomically validate and commit the full arbitration pair on heartbeat.
          const rawHbTok=res.arbToken
          const hbTok=typeof rawHbTok==='number'
            ?((Number.isSafeInteger(rawHbTok)&&rawHbTok>0)?rawHbTok:0)
            :(typeof rawHbTok==='string'&&/^\d+$/.test(rawHbTok.trim())&&Number.isSafeInteger(Number(rawHbTok.trim()))&&Number(rawHbTok.trim())>0?Number(rawHbTok.trim()):0)
          const hbInst=(typeof res.arbInstanceId==='string')?res.arbInstanceId.trim():''
          if(hbTok>0&&hbInst){
            activeArbToken=hbTok
            activeArbInstanceId=hbInst
            current.arbToken=hbTok
            current.arbInstanceId=hbInst
          }
        }else if(res.winner===false&&hbMsId===frameMediaSessionId&&current&&current.session===hbSession){
          end('arbitration_revoked',{keepArbitration:true})
        }
      }).catch(()=>{})
    }
    if(voiceUiState==='connecting'&&connectingSince&&!voiceLiveConfirmed){
      const elapsed=Date.now()-connectingSince
      if(elapsed>60000){
        setVoiceUi('unreadable','连接超时，请点重试')
      }else if(elapsed>12000&&voiceUiMessage!=='正在加载语音模型…'){
        setVoiceUi('connecting','正在加载语音模型…')
      }
    }
    placeWidget(v)
    return
  }
  if(current)end('target_changed')
  if(!v)return
  if(blocked===v&&Date.now()<until){
    if(liveUserRequested)setVoiceUi('needs_auth','音轨不可读，请点右上角灵译图标授权')
    return
  }
  starting=true
  let cls=null,isStartStillValid=null,stream,ctx
  const reqSeq=++startSeq
  const epochAtStart=mediaEpoch
  const msIdAtStart=frameMediaSessionId
  try{
    // P1-4 / W9-01 / W10-01: capture identity & cancellation sequence in try/catch-shared scope BEFORE awaiting arbitration.
    cls=classifyMedia(v)
    isStartStillValid=()=>reqSeq===startSeq&&epochAtStart===mediaEpoch&&msIdAtStart===frameMediaSessionId&&!held()&&!document.hidden&&!liveStoppedByUser&&!livePausedByUser&&((cls?.mode!=='live'&&cls?.mode!=='uncertain'&&cfg?.autoVoice!==false)||liveUserRequested)
    const rect=v.getBoundingClientRect()
    const area=Math.max(0,Math.round(rect.width*rect.height))
    const isDrm=!!(v.mediaKeys||drmVideos.has(v))
    const ad=isAdPlaying()
    const arb=await send({
      op:'mediaCandidate',
      mediaSessionId:msIdAtStart,
      area,
      playing:!v.paused&&v.readyState>=2,
      muted:!!(v.muted||!v.volume),
      hasAudio:readable(v),
      drmProtected:isDrm,
      isAd:ad,
      captionState:hasUsableTextTrack(v)?'native_track':(inspectVisibleDomCaptions().fresh?'dom_caption':'none'),
      url:v.currentSrc||v.src||'',
      mediaMode:cls.mode
    })
    if(!isStartStillValid())return
    lastHbAt=Date.now()
    // W12-01 / P3-01: fail closed on missing/null/errored arbitration response or non-strict positive integer token/instanceId.
    const rawArbTok=arb?.arbToken
    const arbTokenAtStart=typeof rawArbTok==='number'
      ?((Number.isSafeInteger(rawArbTok)&&rawArbTok>0)?rawArbTok:0)
      :(typeof rawArbTok==='string'&&/^\d+$/.test(rawArbTok.trim())&&Number.isSafeInteger(Number(rawArbTok.trim()))&&Number(rawArbTok.trim())>0?Number(rawArbTok.trim()):0)
    const arbInstanceIdAtStart=typeof arb?.arbInstanceId==='string'?arb.arbInstanceId.trim():''
    if(!arb||arb.winner!==true||arbTokenAtStart<=0||!arbInstanceIdAtStart){
      if(isDrm)setVoiceUi('unreadable','此视频受 DRM 保护，无法读取音轨')
      return
    }
    activeArbToken=arbTokenAtStart
    activeArbInstanceId=arbInstanceIdAtStart
    if(isDrm){
      setVoiceUi('unreadable','此视频受 DRM 保护，无法读取音轨')
      return
    }
    if(cls.mode==='live'||liveUserRequested)setVoiceUi('connecting','连接中…')
    try{
      stream=v.srcObject?.getAudioTracks?new MediaStream(v.srcObject.getAudioTracks().map(t=>t.clone())):v.captureStream()
      const track=stream.getAudioTracks()[0]
      if(track?.muted)await new Promise(r=>setTimeout(r,350))
      if(!isStartStillValid()){
        try{stream?.getTracks().forEach(t=>t.stop())}catch{}
        stream=null
        return
      }
      if(!track||track.muted)throw Error('没有可读取音轨')
      ctx=new AudioContext({sampleRate:16000})
      if(ctx.state!=='running')await Promise.race([ctx.resume(),new Promise(r=>setTimeout(r,800))])
      if(!isStartStillValid()){
        try{stream?.getTracks().forEach(t=>t.stop())}catch{}
        try{ctx?.close().catch(()=>{})}catch{}
        stream=null;ctx=null
        return
      }
      if(ctx.state!=='running'||selected()!==v||!isStartStillValid())throw Error('播放尚未激活')
      const src=ctx.createMediaStreamSource(new MediaStream([track])),node=ctx.createScriptProcessor(1024,1,1)
      blocked=null;until=0
      const session=crypto.randomUUID()
      current={page:location.href,session,v,ctx,src,node,stream,track,url:v.currentSrc||v.src||'',epoch:epochAtStart,mediaSessionId:msIdAtStart,arbToken:arbTokenAtStart,arbInstanceId:arbInstanceIdAtStart}
      if(voiceLiveConfirmed&&voiceUiState==='connecting')setVoiceUi('listening','听译中')
      const useVad=globalThis.dragonLabFlag?.('useSileroVad')!==false
      const pcm=new Int16Array(64000)
      const streamChunk=1536 // 96 ms = 3 x 32 ms Silero VAD frames
      const streamBuf=new Int16Array(streamChunk)
      let streamPos=0,seq=0,sampleCursor=0,chunkPow=0,chunkPeak=0,firstDataNotified=false
      let n=0,voice=0,quiet=0,power=0,peak=0,low=0,trimming=false
      function encodeI16(arr,len){
        let raw=''
        const bytes=new Uint8Array(arr.buffer,0,len*2)
        for(let j=0;j<bytes.length;j+=16384)raw+=String.fromCharCode(...bytes.subarray(j,j+16384))
        return btoa(raw)
      }
      node.onaudioprocess=e=>{
        if(current?.session!==session||current?.page!==location.href||current?.url!==(v.currentSrc||v.src||'')||v.paused||v.muted||document.hidden)return
        const input=e.inputBuffer.getChannelData(0)
        if(useVad){
          for(const x of input){
            const ax=Math.abs(x)
            chunkPow+=x*x
            if(ax>chunkPeak)chunkPeak=ax
            streamBuf[streamPos++]=Math.max(-32768,Math.min(32767,x*32767))
            if(streamPos===streamChunk){
              const sStart=sampleCursor
              sampleCursor+=streamChunk
              const rms=Math.sqrt(chunkPow/streamChunk)
              const hasVoice=rms>=0.008||chunkPeak>=0.025
              if(!firstDataNotified&&chunkPeak>0.0002){
                firstDataNotified=true
                if(voiceLiveConfirmed)setVoiceUi('listening','听译中')
              }
              send({
                op:'autoPcm',
                pcm:encodeI16(streamBuf,streamChunk),
                seq:++seq,
                session,
                mediaSessionId:msIdAtStart,
                arbToken:current?.arbToken||arbTokenAtStart,
                arbInstanceId:current?.arbInstanceId||arbInstanceIdAtStart,
                lang:audioLang(v),
                page:location.href,
                samples:streamChunk,
                sampleStart:sStart,
                sampleEnd:sampleCursor,
                rms:Number(rms.toFixed(5)),
                hasVoice
              })
              streamPos=0;chunkPow=0;chunkPeak=0
            }
          }
          return
        }
        for(const x of input){
          pcm[n++]=Math.max(-32768,Math.min(32767,x*32767))
          power+=x*x
          if(Math.abs(x)>.013)voice++
          if(n%320)continue
          const rms=Math.sqrt(power/320)
          power=0
          low=rms<.003?low+320:0
          if(low===n&&voice===0&&(n>=16000||trimming)){
            trimming=true
            pcm.copyWithin(0,n-4800,n)
            n=low=4800
            quiet=voice=peak=0
            continue
          }
          trimming=false
          peak=Math.max(peak,rms)
          quiet=rms<Math.min(.014,Math.max(.004,peak*.16))?quiet+320:0
          if(n===64000||n>=21120&&low>=2880||n>=33600&&quiet>=4480||n>=40000&&quiet>=3200){
            if(voice>250){
              send({op:'autoAudio',audio:encodeI16(pcm,n),session,mediaSessionId:msIdAtStart,arbToken:current?.arbToken||arbTokenAtStart,arbInstanceId:current?.arbInstanceId||arbInstanceIdAtStart,lang:audioLang(v)})
            }
            n=quiet=voice=peak=low=0
          }
        }
      }
      src.connect(node);node.connect(ctx.destination)
      send({op:'autoPrepare',session,mediaSessionId:msIdAtStart,arbToken:arbTokenAtStart,arbInstanceId:arbInstanceIdAtStart,lang:audioLang(v),streamPcm:useVad,page:location.href,url:current.url,mediaMode:cls.mode})
    }catch(err){
      try{stream?.getTracks().forEach(t=>t.stop())}catch{}
      try{ctx?.close().catch(()=>{})}catch{}
      current=null
      if(!isStartStillValid?.())return
      blocked=v;until=Date.now()+10000
      if(cls?.mode==='live'||liveUserRequested){
        const msg=String(err?.message||'')
        if(/音轨|Security|CORS|NotAllowed/i.test(msg))setVoiceUi('needs_auth','音轨受限，请点右上角灵译图标授权')
        else setVoiceUi('unreadable',msg||'无法读取音频')
      }
    }
  }finally{starting=false}
}

chrome.runtime.onMessage?.addListener((m,s,reply)=>{
  if(m.op==='revokeMedia'){
    if(!m.mediaSessionId||m.mediaSessionId===frameMediaSessionId){
      const revTok=Number(m.arbToken)||0
      const revInst=typeof m.arbInstanceId==='string'?m.arbInstanceId:''
      const curTok=Number(current?.arbToken)||activeArbToken||0
      const curInst=(typeof current?.arbInstanceId==='string'&&current.arbInstanceId)?current.arbInstanceId:activeArbInstanceId
      // W11-01: ignore late revokeMedia from an older arbitration token or superseded worker instance.
      const staleToken=revTok>0&&curTok>0&&(revTok!==curTok||(revInst&&curInst&&revInst!==curInst))
      if(!staleToken){
        captionChannelReachableAt=0
        captionChannelConfirmedAt=0
        captionChannelSessionId=''
        activeArbToken=0
        activeArbInstanceId=''
        end('arbitration_revoked',{keepArbitration:true})
      }
    }
    reply?.({ok:true})
  }
  if(m.op==='captionChannelAck'){
    if(typeof m.mediaSessionId==='string'&&m.mediaSessionId===frameMediaSessionId){
      if(m.ok!==false&&m.winner!==false&&m.channelReachable!==false&&m.relayReady===true&&m.delivered===true){
        captionChannelReachableAt=Date.now()
        captionChannelConfirmedAt=Date.now()
        captionChannelSessionId=m.mediaSessionId
      }else if(m.delivered===false||m.relayReady===false||m.channelReachable===false||m.winner===false){
        captionChannelReachableAt=0
        captionChannelConfirmedAt=0
        captionChannelSessionId=''
      }
    }
    reply?.({ok:true})
  }
  if(m.op==='holdVoice'){
    heldPage=m.hold?location.href:null
    if(m.hold){
      liveUserRequested=false
      end('held',{explicit:true})
      if(m.manualActive){voiceLiveConfirmed=true;setVoiceUi('listening','标签页听译中')}
      else if(m.userStopped){liveStoppedByUser=true;setVoiceUi('stopped','听译已停止')}
    }else{
      liveStoppedByUser=false
      check()
    }
    reply?.({ok:true})
  }
  if(m.op==='voiceStatus'){
    if(m.state==='listening'){
      voiceLiveConfirmed=true
      if(current||held())setVoiceUi('listening',m.message||'听译中')
    }else if(m.state==='connecting'){
      setVoiceUi('connecting',m.message||'连接中…')
    }else if(m.state==='captions_active'||(m.temporary&&m.reason==='captions_active')){
      // W8-P1-1 / W11-01: temporary caption takeover MUST preserve liveUserRequested AND active caption arbitration.
      voiceLiveConfirmed=false
      if(current)end('captions_active',{paused:true,keepArbitration:true})
      setVoiceUi('paused',m.message||'原生字幕接管中')
    }else if(m.state==='arbitration_revoked'||(m.temporary&&m.reason==='switched_media_winner')){
      // W12-02: temporary winner switch stops ONLY the matching audio session and never clears unrelated liveUserRequested.
      const revMs=typeof m.mediaSessionId==='string'?m.mediaSessionId:''
      const revTok=Number(m.arbToken)||0
      const revInst=typeof m.arbInstanceId==='string'?m.arbInstanceId:''
      const curTok=Number(current?.arbToken)||0
      const curInst=typeof current?.arbInstanceId==='string'?current.arbInstanceId:''
      const msMatch=!revMs||!current||current.mediaSessionId===revMs
      const tokMatch=!(revTok>0&&curTok>0)||revTok===curTok
      const instMatch=!(revInst&&curInst)||revInst===curInst
      if(current&&msMatch&&tokMatch&&instMatch){
        voiceLiveConfirmed=false
        end('arbitration_revoked',{keepArbitration:true})
      }
    }else if(m.state==='paused'){
      const stVs=typeof m.voiceSessionId==='string'?m.voiceSessionId:''
      if(stVs&&current&&current.session&&stVs!==current.session)return
      voiceLiveConfirmed=false
      if(m.explicit===true){
        startSeq++
        livePausedByUser=true
        liveUserRequested=false
        liveResumeOnVisible=false
        if(current)end('user_pause',{explicit:true,paused:true})
      }
      if(!document.hidden&&!liveResumeOnVisible)setVoiceUi('paused',m.message||'已暂停')
    }else if(m.state==='stopped'){
      const stVs=typeof m.voiceSessionId==='string'?m.voiceSessionId:''
      if(stVs&&current&&current.session&&stVs!==current.session)return
      voiceLiveConfirmed=false
      const msg=String(m.message||'')
      if(msg&&msg!=='已停止'){
        liveUserRequested=false
        liveResumeOnVisible=false
        const friendly=/lab_host_error|timeout|超时|退出/i.test(msg)?'本地助手未响应，请点重试':msg
        setVoiceUi('unreadable',friendly)
      }else{
        setVoiceUi('stopped','已停止')
      }
    }else if(m.state==='needs_auth'){
      voiceLiveConfirmed=false
      setVoiceUi('needs_auth',m.message||'请点右上角灵译图标授权')
    }else if(m.state==='unreadable'){
      voiceLiveConfirmed=false
      setVoiceUi('unreadable',m.message||'音轨不可读')
    }
  }
  if(m.op==='appearance'||m.op==='apply'){
    if(m.cfg){cfg=m.cfg;renderWidget()}
  }
  if(m.op==='mediaState')reply?.({...mediaState(),held:held()})
})

document.addEventListener('visibilitychange',()=>{
  if(document.hidden){
    if((liveUserRequested||current||voiceUiState==='listening'||voiceUiState==='connecting')&&!liveStoppedByUser&&!livePausedByUser){
      liveResumeOnVisible=true
    }
    end('hidden',{paused:true})
    if(widgetEl)widgetEl.style.display='none'
  }else{
    send({op:'flushLiveSync',reason:'visibility_return'})
    if(liveResumeOnVisible&&!liveStoppedByUser&&!livePausedByUser){
      liveResumeOnVisible=false
      liveUserRequested=true
      setVoiceUi('connecting','恢复听译…')
    }
    check()
  }
})
document.addEventListener('fullscreenchange',()=>renderWidget())
window.addEventListener('resize',()=>renderWidget())
const MEDIA_EVENTS=['loadedmetadata','loadeddata','canplay','pause','ended','seeking','seeked','volumechange','playing','emptied','encrypted']
function onMediaEvent(e){
  const event=e.type
  if(event==='encrypted'&&e.target?.tagName==='VIDEO'){drmVideos.add(e.target);if(current?.v===e.target)end('drm',{uiState:'unreadable',uiMsg:'此视频受 DRM 保护，无法读取音轨'});return}
  if(event==='playing'&&e.target===blocked)until=0
  if(['pause','ended'].includes(event)&&e.target?.tagName==='VIDEO'&&(!player()||player()===e.target)&&!selected()){
    const endMsg={op:'mediaEnded',mediaSessionId:frameMediaSessionId}
    if(activeArbToken>0&&activeArbInstanceId){endMsg.arbToken=activeArbToken;endMsg.arbInstanceId=activeArbInstanceId}
    send(endMsg)
  }
  if(event==='emptied'&&e.target?.tagName==='VIDEO'){
    // W21-02: even with no active voice capture (e.g. native <track> caption relay in cross-origin iframe),
    // immediately reset/revoke this media session so top-frame captions clear right away instead of waiting 6.2s.
    const curPlayer=player()
    const isTargetVideo=e.target===current?.v||e.target===lastPrimaryVideo||e.target===curPlayer||(!curPlayer&&!current)
    if(isTargetVideo){
      if(e.target===lastPrimaryVideo){lastPrimaryVideo=null;lastPrimarySrc=''}
      resetMediaSession('emptied')
      check()
      return
    }
  }
  if(e.target===current?.v&&(event==='seeking'||event==='seeked'||event==='pause'||event==='ended'||event==='loadedmetadata'||event==='emptied')){
    end(event,{paused:event==='pause'})
  }
  check()
}
function bindMediaListeners(root){
  if(!root?.addEventListener||boundShadowMediaRoots.has(root))return
  boundShadowMediaRoots.add(root)
  for(const event of MEDIA_EVENTS)root.addEventListener(event,onMediaEvent,true)
}
bindMediaListeners(document)
// Mount the live voice widget immediately when a <video> enters the DOM (no 800ms polling lag!)
let videoMountTimer=0
const scheduleFastCheck=()=>{
  if(videoMountTimer)return
  videoMountTimer=setTimeout(()=>{videoMountTimer=0;renderWidget();check()},60)
}
try{
  const videoObs=new MutationObserver(muts=>{
    for(const mu of muts){
      for(const n of mu.addedNodes){
        if(n.nodeType===1&&(n.tagName==='VIDEO'||n.querySelector?.('video')||n.shadowRoot||(typeof n.tagName==='string'&&n.tagName.includes('-')))){
          lastDeepSrScanAt=0
          scheduleFastCheck();return
        }
      }
    }
  })
  if(document.documentElement)videoObs.observe(document.documentElement,{childList:true,subtree:true})
}catch{}
window.addEventListener('pagehide',()=>resetMediaSession('pagehide'))
window.addEventListener('popstate',()=>resetMediaSession('popstate'))
window.addEventListener('hashchange',()=>resetMediaSession('hashchange'))

// Expose testable pure helpers for unit verification
globalThis.__dragonAutoHelpers={
  classifyMedia,
  hasCaptions,
  hasUsableTextTrack,
  inspectVisibleDomCaptions,
  mediaState,
  shouldUseDotMode,
  getMediaSessionId:()=>frameMediaSessionId,
  confirmCaptionChannel:(res,expectedMsId)=>{
    const reqMsId=typeof expectedMsId==='string'&&expectedMsId?expectedMsId:frameMediaSessionId
    if(reqMsId!==frameMediaSessionId)return false
    if(!res||res.mediaSessionId!==frameMediaSessionId)return false
    if(res.ok&&res.winner&&res.channelReachable!==false&&res.relayReady===true&&res.delivered===true){
      captionChannelReachableAt=Date.now()
      captionChannelConfirmedAt=Date.now()
      captionChannelSessionId=frameMediaSessionId
      return true
    }
    captionChannelReachableAt=0
    captionChannelConfirmedAt=0
    captionChannelSessionId=''
    return false
  },
  invalidateCaptionChannel:(reason,expectedMsId)=>{
    if(expectedMsId&&expectedMsId!==frameMediaSessionId)return false
    captionChannelReachableAt=0
    captionChannelConfirmedAt=0
    captionChannelSessionId=''
    if(liveUserRequested&&!liveStoppedByUser&&!livePausedByUser&&!current&&!starting){
      Promise.resolve().then(()=>check()).catch(()=>{})
    }
    return true
  },
  isCaptionChannelConfirmed:()=>captionChannelConfirmedAt>0&&captionChannelSessionId===frameMediaSessionId&&Date.now()-captionChannelConfirmedAt<12000,
  resetMediaSession,
  isStarting:()=>starting,
  getWidgetState:()=>({
    mode:widgetEl?.dataset.mode||null,
    voiceUiState,
    voiceUiMessage,
    dimmed:widgetEl?.dataset.dimmed==='true',
    expanded:widgetEl?.dataset.expanded==='true',
    pulse:widgetEl?.dataset.pulse==='true',
    collapsed:widgetCollapsed
  })
}

const interval=setInterval(check,800)
renderWidget()
check()
send({op:'prefs'}).then(c=>{if(c)cfg=c;renderWidget();check()})
})()
