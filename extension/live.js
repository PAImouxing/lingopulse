// Dragon Lab isolated live scheduler (0.10.0-lab, Step 2B/2C).
// Isolated Native Host name: 'local.dragon.lab' (never touches production native host).
// Features (toggleable via lab-flags.js):
// - Per-source bounded queues with true round-robin fairness (flood source cannot starve VIP)
// - Anti-starvation fairness between P1 chat and P2 post; P0 voice strictly protected from P3 image
// - Lang + glossaryVersion isolated exact LRU cache & in-flight shared dedup (per-traceId dispatch)
// - Honest terminal accounting (completed, cacheHits, sharedDispatched, expired, cancelled, overflowDropped, fallbackCount)
// - Optional deadline-aware micro-batching (enabled ONLY when flag danmakuBatch === true)
// - Offscreen/stale request cancellation via cancelLive(traceId)
let livePort=null,liveReady=false,liveSerial=0,liveIdle,liveDeadline,nextTry=0,microBatchTimer=null
let serverMtParallel=4
// A1: 4-state connection machine & authoritative translationEpoch isolation
const EPOCH_RE=/^ep-[0-9a-f]{16}$/
const PROFILE_SWITCH_ACK_TIMEOUT_MS=8000
const CANCEL_REAP_TIMEOUT_MS=1500
let connState='DISCONNECTED' // 'DISCONNECTED' | 'HANDSHAKING' | 'READY' | 'SWITCHING'
const workerBootId=globalThis.crypto?.randomUUID?.()||`wb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2,10)}`
let workerBootGen=0
try{
 const st=globalThis.chrome?.storage?.session||globalThis.chrome?.storage?.local
 if(st?.get&&st?.set){
   Promise.resolve(st.get('__lingoWorkerBootGen')).then(got=>{
     if(!got||typeof got!=='object'||Array.isArray(got))return
     const key='__lingoWorkerBootGen'
     const prev=Object.hasOwn(got,key)?got[key]:0
     if(!Number.isSafeInteger(prev)||prev<0)return
     const nextGen=prev+1
     if(!Number.isSafeInteger(nextGen)||nextGen<=0)return
     return Promise.resolve(st.set({__lingoWorkerBootGen:nextGen})).then(()=>{
       workerBootGen=nextGen
       if(connState==='READY'||connState==='SWITCHING')emitEpochSync(connState==='READY',connState==='SWITCHING')
     })
   }).catch(()=>{})
 }
}catch{}
let connectionGeneration=0
let liveEpochSwitchGen=0
let epochStateSeq=0
let currentTranslationEpoch=''
let hostSupportsEpoch=false
const DISABLED_ACTIVE_ROUTE=Object.freeze({enabled:false,profile:'off',sourceLang:'',aliases:Object.freeze([])})
const VALID_ACTIVE_ROUTE_PROFILES=new Set(['game_pro','academic_strict','tech_dev'])
let currentActiveRoute=DISABLED_ACTIVE_ROUTE
let hostSupportsActiveRoute=false
let confirmedMtProfile='fast'
let desiredMtProfile='fast'
let profileSwitchSeq=0
let pendingSwitchSeq=0
let switchAckTimer=null
let reconnectTimer=null
let switchTimeoutStreak=0
function isValidTranslationEpoch(ep){return typeof ep==='string'&&EPOCH_RE.test(ep)}
function normalizeLiveDomainHint(dh){
 const s=typeof dh==='string'?dh.trim().toLowerCase():''
 return s.length<=64?s:''
}
function normalizeLiveLang(lang){
 const s=typeof lang==='string'?lang.trim().toLowerCase().replaceAll('_','-'):''
 if(!s)return 'auto'
 return s.split('-',1)[0].slice(0,12)
}
function cloneActiveRoute(route){
 if(!route||route.enabled!==true)return {enabled:false,profile:'off',sourceLang:'',aliases:[]}
 return {enabled:true,profile:route.profile,sourceLang:route.sourceLang,aliases:[...route.aliases]}
}
function parseActiveRoutePayload(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||typeof raw.enabled!=='boolean'){
   return {supported:false,route:DISABLED_ACTIVE_ROUTE}
 }
 if(raw.enabled!==true)return {supported:true,route:DISABLED_ACTIVE_ROUTE}
 const profile=typeof raw.profile==='string'?raw.profile.trim():''
 const rawLang=typeof raw.sourceLang==='string'?raw.sourceLang.trim():''
 if(!rawLang||rawLang.length>16||!/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/.test(rawLang)){
   return {supported:false,route:DISABLED_ACTIVE_ROUTE}
 }
 const sourceLang=normalizeLiveLang(rawLang)
 if(!VALID_ACTIVE_ROUTE_PROFILES.has(profile)||!sourceLang||sourceLang==='auto'){
   return {supported:false,route:DISABLED_ACTIVE_ROUTE}
 }
 if(!Array.isArray(raw.aliases)){
   return {supported:false,route:DISABLED_ACTIVE_ROUTE}
 }
 const seen=new Set()
 const aliases=[]
 for(const a of raw.aliases){
   if(typeof a!=='string'||!a||a.length>64||!/^[a-z0-9_]+$/.test(a))return {supported:false,route:DISABLED_ACTIVE_ROUTE}
   if(!seen.has(a)){seen.add(a);aliases.push(a)}
 }
 return {supported:true,route:Object.freeze({enabled:true,profile,sourceLang,aliases:Object.freeze(aliases)})}
}
function isProDomainHintStr(dh){
 const s=normalizeLiveDomainHint(dh)
 return Boolean(s&&/^(?:game:|academic(?::|$)|tech(?::|$))/.test(s))
}
function isActiveRouteAliasMatch(dh,lang,kind,route=currentActiveRoute){
 if(kind==='voice'||kind==='image')return false
 if(!route||route.enabled!==true||!route.sourceLang||!Array.isArray(route.aliases)||!route.aliases.length)return false
 const s=normalizeLiveDomainHint(dh)
 if(!s||!route.aliases.includes(s))return false
 return normalizeLiveLang(lang)===route.sourceLang
}
function isProProtectedInput(dh,lang,kind,route=currentActiveRoute){
 if(kind==='voice'||kind==='image')return false
 return isProDomainHintStr(dh)||isActiveRouteAliasMatch(dh,lang,kind,route)
}
function makeProTerminal(reason,traceId,extra={}){
 return {ok:false,value:'',fallback:true,terminal:true,retryable:false,cacheable:false,noFrontendRetry:true,reason,...extra,traceId}
}
function isProSubmittedJob(job){
 return Boolean(job?.submittedToHost&&(job?.proProtected===true||isProDomainHintStr(job?.msg?.domainHint))&&job?.msg?.kind!=='voice'&&job?.msg?.kind!=='image')
}
function clearSwitchTimers(){
 if(switchAckTimer){clearTimeout(switchAckTimer);switchAckTimer=null}
}
function clearReconnectTimer(){
 if(reconnectTimer){clearTimeout(reconnectTimer);reconnectTimer=null}
}
function emitEpochSync(ready,switching){
 const seq=++epochStateSeq
 globalThis.DRAGON_LAB_TRANSLATION_EPOCH=currentTranslationEpoch
 const pubRoute=(ready&&!switching&&hostSupportsEpoch)?cloneActiveRoute(currentActiveRoute):{enabled:false,profile:'off',sourceLang:'',aliases:[]}
 try{globalThis.onLiveTranslationEpochChange?.({workerBootId,workerBootGen,stateSeq:seq,translationEpoch:currentTranslationEpoch,ready:Boolean(ready),switching:Boolean(switching),hostSupportsActiveRoute:Boolean(hostSupportsActiveRoute),activeRoute:pubRoute})}catch{}
}
function getTranslationEpochState(){
 return {
   workerBootId,
   workerBootGen,
   stateSeq:epochStateSeq,
   translationEpoch:currentTranslationEpoch,
   ready:connState==='READY',
   switching:connState==='SWITCHING',
   hostSupportsEpoch,
   hostSupportsActiveRoute,
   activeRoute:connState==='READY'&&hostSupportsEpoch?cloneActiveRoute(currentActiveRoute):{enabled:false,profile:'off',sourceLang:'',aliases:[]},
   confirmedMtProfile,
   desiredMtProfile,
   connState,
 }
}
function canUseLiveCache(){
 return connState==='READY'&&hostSupportsEpoch===true&&Boolean(currentTranslationEpoch)
}
const liveJobs=new Map(),waiting=[]
const priority={voice:0,ui:1,chat:1,post:2,page:2,image:3}
const liveFallback={fallback:true}
const lateChat=new Map()

// AIMD state & honest telemetry counters
let aimdLimit=4,aimdRttEwma=160
let consecutiveChatDispatches=0
const rrCursorByKind=new Map()
const sourceQueueLimits={voice:8,chat:24,chat_main:24,flood_main:20,chat_vip:12,post:28,page:28,image:16,ui:12}
const GLOBAL_MAX_WAITING=96
const inFlightByKey=new Map()
const perSourcePeak={}
const liveCache=new Map()
const LIVE_CACHE_MAX=1200,LIVE_CACHE_TTL_MS=120000
const negativeChatCache=new Map()
const NEG_CACHE_MAX=400,NEG_CACHE_TTL_MS=10000
const liveMetrics={
  submitted:0,completed:0,cacheHits:0,negativeCacheHits:0,expired:0,tempoPreDropped:0,cancelled:0,overflowDropped:0,
  duplicatePrevented:0,sharedDispatched:0,fallbackCount:0,batchedCount:0,batchFallbackCount:0,
  voiceLaneReserved:1,queuePeak:0,retryCount:0,
  profileSwitchTimeouts:0,profileSwitchFailures:0,staleEpochCacheBlocked:0
}
// anonymized stage telemetry ring buffer (NO raw text, NO audio, NO titles)
const stageSamples=[]
const STAGE_SAMPLES_MAX=240
function recordStageSample(s){
// P2-12: merge late host cancel disposition into the existing traceId sample so neither stage is lost nor double-counted
 if(s?.traceId){
   const idx=stageSamples.findIndex(x=>x.traceId===s.traceId)
   if(idx>=0){
     const prev=stageSamples[idx]
     stageSamples[idx]={...prev,...s,frontend_cancel_stage:prev.frontend_cancel_stage||s.frontend_cancel_stage||null,host_cancel_stage:s.host_cancel_stage||prev.host_cancel_stage||null}
     if(Number.isFinite(s.retry_count)&&s.retry_count>0)liveMetrics.retryCount+=Math.max(0,s.retry_count-(prev.retry_count||0))
     return
   }
 }
 if(stageSamples.length>=STAGE_SAMPLES_MAX)stageSamples.shift()
 stageSamples.push(s)
 if(Number.isFinite(s.retry_count)&&s.retry_count>0)liveMetrics.retryCount+=s.retry_count
}
function summarizeStageSamples(){
 const pct=(arr,p)=>{if(!arr.length)return null;const s=[...arr].sort((a,b)=>a-b);return s[Math.min(s.length-1,Math.floor(s.length*p))]}
 const byKind={}
 const cacheTiers={}
 for(const r of stageSamples){
   const ct=r.cache_tier||'none'
   cacheTiers[ct]=(cacheTiers[ct]||0)+1
 }
 for(const k of ['voice','ui','chat','post','page','image']){
   const rows=stageSamples.filter(x=>x.kind===k)
   if(!rows.length)continue
// H3 fix: isolate live model inference percentiles from 0ms cache hits and cancelled requests
   const modelRows=rows.filter(x=>(!x.cancel_stage||x.cancel_stage==='none')&&!['mem_cache','neg_cache','l0_exact','direct_return','inflight_shared'].includes(x.cache_tier||''))
   const nums=f=>modelRows.map(r=>r[f]).filter(v=>Number.isFinite(v))
   const allNums=f=>rows.map(r=>r[f]).filter(v=>Number.isFinite(v))
   byKind[k]={
     n:rows.length,
     model_n:modelRows.length,
     cache_hit_n:rows.filter(x=>['mem_cache','neg_cache','l0_exact','direct_return','inflight_shared'].includes(x.cache_tier||'')).length,
     cancelled_n:rows.filter(x=>x.cancel_stage&&x.cancel_stage!=='none').length,
     frontend_queue_ms_p50:pct(nums('frontend_queue_ms'),0.5),
     frontend_queue_ms_p95:pct(nums('frontend_queue_ms'),0.95),
     host_queue_ms_p50:pct(nums('host_queue_ms'),0.5),
     host_queue_ms_p95:pct(nums('host_queue_ms'),0.95),
     server_wait_ms_p50:pct(nums('server_wait_ms'),0.5),
     server_wait_ms_p95:pct(nums('server_wait_ms'),0.95),
     ttft_ms_p50:pct(nums('ttft_ms'),0.5),
     ttft_ms_p95:pct(nums('ttft_ms'),0.95),
     decode_ms_p50:pct(nums('decode_ms'),0.5),
     decode_ms_p95:pct(nums('decode_ms'),0.95),
     end_to_end_ms_p50:pct(nums('end_to_end_ms'),0.5),
     end_to_end_ms_p95:pct(nums('end_to_end_ms'),0.95),
     all_end_to_end_ms_p50:pct(allNums('end_to_end_ms'),0.5),
     retry_total:allNums('retry_count').reduce((a,b)=>a+b,0),
   }
 }
 return {totalSamples:stageSamples.length,cacheTiers,byKind}
}
// Tempo length-bucketed service-time EWMA (ms) per (kind, bucket) — excludes cache hits!
const tempoEwma=new Map()
const defaultExecMs={voice:420,chat:340,post:480,page:520,image:650,ui:260}
function lenBucketOf(n){return n<=80?'s':n<=180?'m':'l'}
function estimatedServiceMs(kind,textLen){
 const k=kind+':'+lenBucketOf(textLen||0)
 const v=tempoEwma.get(k)
 if(v)return Math.round(v)
 const base=defaultExecMs[kind]||380
 return Math.round(base*(lenBucketOf(textLen||0)==='l'?1.45:lenBucketOf(textLen||0)==='m'?1.18:1.0))
}
function recordTempoService(kind,textLen,ms){
 if(!Number.isFinite(ms)||ms<=0||ms>15000)return
 const k=kind+':'+lenBucketOf(textLen||0)
 const prev=tempoEwma.get(k)
 tempoEwma.set(k,prev==null?ms:prev*0.7+ms*0.3)
}
function glossaryVer(){return globalThis.DRAGON_LAB_GLOSSARY_VERSION||'r6-g1'}
function getLabLiveStats(){
 return {...liveMetrics,inFlight:liveJobs.size,queued:waiting.length,aimdLimit,aimdRttEwma:Math.round(aimdRttEwma),serverMtParallel,perSourcePeak:{...perSourcePeak},tempoSamples:tempoEwma.size,stageTelemetry:summarizeStageSamples(),connState,hostSupportsEpoch,confirmedMtProfile,desiredMtProfile,currentTranslationEpoch}
}
function dedupKeyOf(source,kind,lang,text,context,domainHint='',epochOverride=undefined){
 const base=cacheKeyOf(kind,lang,text,context,domainHint,epochOverride)
 return JSON.stringify([source||kind,base])
}
function cacheKeyOf(kind,lang,text,context,domainHint='',epochOverride=undefined){
 const normDom=String(domainHint||'').trim().toLowerCase()
 const ep=epochOverride!==undefined?String(epochOverride||''):currentTranslationEpoch
 if(globalThis.dragonDisambig?.buildContextCacheKey){
   return globalThis.dragonDisambig.buildContextCacheKey(kind,lang||'auto',text,context||'',{domainHint:normDom,translationEpoch:ep})
 }
 return JSON.stringify([kind,lang||'auto',glossaryVer(),normDom,text,context||'',ep])
}
function isNegativeCacheCandidate(kind,text,value){
 if(kind!=='chat'||!globalThis.dragonLabFlag?.('chatNegativeCache'))return false
 const t=String(text||'').trim()
 if(!t||t.length>40)return false
// Only cache untranslatable pure-emote / uppercase meme spam (no Han output) for short 10s TTL
 const hasHan=typeof value==='string'&&/[\u3400-\u9fff]/.test(value)
 if(hasHan)return false
 return /^[A-Z0-9_!?. ]{2,40}$/.test(t)||/^[A-Za-z0-9_]{3,24}$/.test(t)
}
function readNegativeCache(key){
 if(!globalThis.dragonLabFlag?.('chatNegativeCache'))return null
 const until=negativeChatCache.get(key)
 if(!until)return null
 if(Date.now()>until){negativeChatCache.delete(key);return null}
 return true
}
function writeNegativeCache(key){
 if(!globalThis.dragonLabFlag?.('chatNegativeCache'))return
 if(negativeChatCache.size>=NEG_CACHE_MAX)negativeChatCache.delete(negativeChatCache.keys().next().value)
 negativeChatCache.set(key,Date.now()+NEG_CACHE_TTL_MS)
}
function readLiveCache(key){
 if(!canUseLiveCache())return null
 const hit=liveCache.get(key)
 if(!hit)return null
 if(Date.now()>hit.until){liveCache.delete(key);return null}
 liveCache.delete(key);liveCache.set(key,hit)
 return hit
}
function writeLiveCache(key,value,noFrontendRetry=false){
 if(!canUseLiveCache())return
 if(!value||typeof value!=='string'||!/[\u3400-\u9fff]/.test(value))return
 if(liveCache.size>=LIVE_CACHE_MAX)liveCache.delete(liveCache.keys().next().value)
 liveCache.set(key,{value,until:Date.now()+LIVE_CACHE_TTL_MS,noFrontendRetry:Boolean(noFrontendRetry)})
}
function clearLiveCache(){liveCache.clear();negativeChatCache.clear()}
function markInFlightStaleAndClearDedup(){
 liveEpochSwitchGen++
 for(const j of liveJobs.values()){
   j.staleEpoch=true
   if(j.lateTicket)j.lateTicket.stale=true
 }
 for(const item of lateChat.values()){
   if(item.job?.submittedToHost)item.stale=true
 }
 inFlightByKey.clear()
}
function startCancelReap(job,traceId){
 clearTimeout(job.timer)
 if(!job.cancelSent){
   job.cancelSent=true
   try{livePort?.postMessage({cancelId:job.msg.id,traceId:traceId||job.msg.traceId})}catch{}
 }
 if(!job.cancelReapTimer){
   job.cancelReapTimer=setTimeout(()=>{
     job.cancelReapTimer=null
     if(!liveJobs.has(job.msg.id))return
     liveJobs.delete(job.msg.id)
     if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
     drainLive()
   },CANCEL_REAP_TIMEOUT_MS)
 }
}
function hasRespEpochMismatch(job,r){
 return Boolean(hostSupportsEpoch&&job?.epoch&&typeof r?.translationEpoch==='string'&&r.translationEpoch!==''&&r.translationEpoch!==job.epoch)
}
function isStaleResultJob(job){
 return Boolean(
   job?.staleEpoch||
   job?.connectionGeneration!==connectionGeneration||
   (connState==='READY'&&(job?.epoch||'')!==(currentTranslationEpoch||''))||
   (connState==='SWITCHING'&&job?.submittedToHost&&(job?.msg?.kind!=='voice'||job?.switchGen!==liveEpochSwitchGen))
 )
}
function makeStaleJobResult(job,traceId){
 const base={fallback:true,staleEpoch:true,cacheable:false,traceId:traceId||job?.msg?.traceId}
 return isProSubmittedJob(job)
   ?makeProTerminal('pro_stale_epoch',traceId||job?.msg?.traceId,{staleEpoch:true})
   :base
}
function canAttachInFlight(job,kind){
 return Boolean(
   job&&
   kind!=='voice'&&
   !job.cancelled&&
   !job.staleEpoch&&
   job.epoch===currentTranslationEpoch&&
   job.connectionGeneration===connectionGeneration&&
   job.waiters.length<24
 )
}
function rebuildWaitingKeysForEpoch(){
 inFlightByKey.clear()
 for(const j of waiting){
   j.epoch=currentTranslationEpoch
   j.connectionGeneration=connectionGeneration
   j.switchGen=liveEpochSwitchGen
   if(!j.submittedToHost){
     j.proProtected=isProProtectedInput(j.msg.domainHint,j.msg.lang,j.msg.kind,currentActiveRoute)
   }
   const lc=j.lateTicket||lateChat.get(j.msg.id)
   if(lc&&lc.job===j&&!j.submittedToHost){
     lc.epoch=j.epoch
     lc.connectionGeneration=j.connectionGeneration
     lc.switchGen=liveEpochSwitchGen
     lc.stale=false
   }
   j.cacheKey=cacheKeyOf(j.msg.kind,j.msg.lang||'auto',j.msg.text,j.msg.context||'',j.msg.domainHint||'',currentTranslationEpoch)
   if(j.msg.kind==='voice'||!currentTranslationEpoch){
     j.dedupKey=''
     continue
   }
   const newDKey=dedupKeyOf(j.msg.source||j.msg.kind,j.msg.kind,j.msg.lang||'auto',j.msg.text,j.msg.context||'',j.msg.domainHint||'',currentTranslationEpoch)
   if(inFlightByKey.has(newDKey)){
// Never overwrite an existing leader slot in inFlightByKey!
     j.dedupKey=''
   }else{
     j.dedupKey=newDKey
     inFlightByKey.set(newDKey,j)
   }
 }
}
function scheduleSwitchReconnect(){
 liveMetrics.profileSwitchTimeouts++
 switchTimeoutStreak++
 const delayMs=Math.min(4000,150*(2**Math.min(4,switchTimeoutStreak)))
 dropLive(false)
 clearReconnectTimer()
 reconnectTimer=setTimeout(()=>{
   reconnectTimer=null
   ensureLive()
 },delayMs)
}
function dispatchWaiters(job,res){
 if(job.waiters&&job.waiters.length){
   for(const w of job.waiters){
     if(w.cancelled)continue
     clearTimeout(w.timer)
     const ok=!!(res&&res.value&&!res.fallback&&!res.cancelled)
     if(ok)liveMetrics.sharedDispatched++
     w.resolve({...res,traceId:w.traceId,shared:ok?true:false})
   }
   job.waiters=[]
 }
 if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
}
function recordRtt(ms){
 aimdRttEwma=aimdRttEwma*.75+ms*.25
 const maxCap=Math.max(1,serverMtParallel)
 if(!globalThis.dragonLabFlag?.('aimdScheduler')){aimdLimit=maxCap;return}
 const minFloor=Math.min(2,maxCap)
 if(aimdRttEwma>1800&&waiting.length>18)aimdLimit=Math.max(minFloor,aimdLimit-1)
 else if(aimdRttEwma<1100||waiting.length<=8)aimdLimit=Math.min(maxCap,aimdLimit+0.5)
}
function clearUnclaimedTicket(job){
 const lc=job?.lateTicket
 if(!lc)return
 clearTimeout(lc.timer)
 if(lateChat.get(job.msg.id)===lc)lateChat.delete(job.msg.id)
}
function retainChat(job){
 if(job.msg.kind!=='chat'||lateChat.size>=18)return {...liveFallback,traceId:job.msg.traceId}
 const id=job.msg.id
 const result=new Promise(resolve=>{job.resolve=resolve})
 const timer=setTimeout(()=>{
   if(lateChat.get(id)===ticketItem)lateChat.delete(id)
   const fb=job.proProtected
     ?makeProTerminal('pro_active_timeout',job.msg.traceId,{expired:true})
     :{...liveFallback,expired:true,traceId:job.msg.traceId}
   const wi=waiting.indexOf(job)
   if(wi>=0){
     waiting.splice(wi,1)
     clearTimeout(job.timer)
     job.cancelled=true
     if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
     liveMetrics.expired++
     job.resolve?.(fb)
     dispatchWaiters(job,fb)
     return
   }
   if(liveJobs.has(id)&&!job.cancelled){
     job.cancelled=true
     if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
     liveMetrics.expired++
     job.resolve?.(fb)
     if(!job.waiters||!job.waiters.some(w=>!w.cancelled)){
       startCancelReap(job,job.msg.traceId)
     }
     return
   }
   job.resolve?.(fb)
 },6000)
 const ticketItem={result,timer,job,epoch:job.epoch||'',connectionGeneration:job.connectionGeneration??connectionGeneration,switchGen:job.switchGen??liveEpochSwitchGen,stale:false}
 job.lateTicket=ticketItem
 lateChat.set(id,ticketItem)
 return {fallback:true,late:id,traceId:job.msg.traceId}
}
function takeChat(id){
 const item=lateChat.get(id)
 if(!item)return liveFallback
 clearTimeout(item.timer);lateChat.delete(id)
 const isInvalidTicket=()=>Boolean(
   item.stale||
   connState==='SWITCHING'||
   item.job?.staleEpoch||
   (item.job?.submittedToHost&&item.switchGen!==liveEpochSwitchGen)||
   item.connectionGeneration!==connectionGeneration||
   (item.epoch||'')!==(currentTranslationEpoch||'')
 )
 const makeTicketStale=()=>item.job?.proProtected
   ?makeProTerminal('pro_stale_epoch',item.job?.msg?.traceId,{staleEpoch:true})
   :{fallback:true,staleEpoch:true,cacheable:false}
 if(isInvalidTicket()){
   return makeTicketStale()
 }
 return Promise.resolve(item.result).then(res=>{
   if(isInvalidTicket()||res?.staleEpoch===true){
     return makeTicketStale()
   }
   return res
 })
}
function cancelLive(traceId){
 if(!traceId)return false
// Check waiting queue (lead or waiter)
 const idx=waiting.findIndex(j=>j.msg.traceId===traceId)
 if(idx>=0){
   const job=waiting[idx]
   waiting.splice(idx,1)
   clearTimeout(job.timer);clearUnclaimedTicket(job);job.cancelled=true;liveMetrics.cancelled++
   if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
   recordStageSample({kind:job.msg.kind,frontend_queue_ms:Date.now()-job.arrivedAt,end_to_end_ms:Date.now()-job.arrivedAt,cancel_stage:'frontend_queue',cache_tier:'none',retry_count:0})
   job.resolve({cancelled:true,cancel_stage:'frontend_queue',traceId})
// If other waiters shared this key, re-resolve them cleanly
   dispatchWaiters(job,{fallback:true,cancelled:true,cancel_stage:'frontend_queue'})
   return true
 }
 for(const job of liveJobs.values()){
   if(job.msg.traceId===traceId&&!job.cancelled){
     job.cancelled=true;clearUnclaimedTicket(job);liveMetrics.cancelled++
     if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
// P2-12: record frontend abandon stage separately WITHOUT suppressing late host final cancel_stage!
     job.frontendCancelStage='frontend_inflight'
     recordStageSample({traceId,kind:job.msg.kind,frontend_queue_ms:job.feQueueMs??null,end_to_end_ms:Date.now()-job.arrivedAt,frontend_cancel_stage:'frontend_inflight',cancel_stage:'frontend_inflight',cache_tier:'none',retry_count:0})
     job.resolve({cancelled:true,cancel_stage:'frontend_inflight',frontend_cancel_stage:'frontend_inflight',traceId})
     const hasActiveWaiters=Boolean(job.waiters&&job.waiters.some(w=>!w.cancelled))
     if(!hasActiveWaiters){
       startCancelReap(job,traceId)
     }
     return true
   }
   if(job.waiters){
     const wi=job.waiters.findIndex(w=>w.traceId===traceId)
     if(wi>=0){
       const [w]=job.waiters.splice(wi,1)
       w.cancelled=true;clearTimeout(w.timer);liveMetrics.cancelled++
       recordStageSample({kind:job.msg.kind,cancel_stage:'frontend_waiter',cache_tier:'inflight_shared',retry_count:0})
       w.resolve({cancelled:true,cancel_stage:'frontend_waiter',traceId})
       if(job.cancelled&&!job.waiters.some(x=>!x.cancelled)){
         startCancelReap(job,job.msg.traceId)
       }
       return true
     }
   }
 }
// Waiter inside queued job
 for(const job of waiting){
   if(job.waiters){
     const wi=job.waiters.findIndex(w=>w.traceId===traceId)
     if(wi>=0){
       const [w]=job.waiters.splice(wi,1)
       w.cancelled=true;clearTimeout(w.timer);liveMetrics.cancelled++
       recordStageSample({kind:job.msg.kind,cancel_stage:'frontend_waiter',cache_tier:'inflight_shared',retry_count:0})
       w.resolve({cancelled:true,cancel_stage:'frontend_waiter',traceId})
       return true
     }
   }
 }
 return false
}
function dropLive(retry=false){
 clearSwitchTimers();clearReconnectTimer()
 for(const item of lateChat.values())clearTimeout(item.timer)
 lateChat.clear()
 const p=livePort
 livePort=null;liveReady=false
 connState='DISCONNECTED'
 connectionGeneration++
 pendingSwitchSeq=0
 currentTranslationEpoch=''
 hostSupportsEpoch=false
 hostSupportsActiveRoute=false
 currentActiveRoute=DISABLED_ACTIVE_ROUTE
 clearLiveCache()
 emitEpochSync(false,false)
 clearTimeout(liveIdle);clearTimeout(liveDeadline)
 if(retry)nextTry=Date.now()+60000
 for(const job of liveJobs.values()){
   clearTimeout(job.timer)
   if(job.cancelReapTimer){clearTimeout(job.cancelReapTimer);job.cancelReapTimer=null}
   const dropFb=isProSubmittedJob(job)
     ?makeProTerminal('pro_active_disconnected',job.msg.traceId)
     :{...liveFallback,traceId:job.msg.traceId}
   job.resolve(dropFb)
   dispatchWaiters(job,dropFb)
 }
 liveJobs.clear()
 for(const job of waiting.splice(0)){
   clearTimeout(job.timer)
   job.resolve({...liveFallback,traceId:job.msg.traceId})
   dispatchWaiters(job,liveFallback)
 }
 inFlightByKey.clear()
 p?.disconnect()
}
function keepLive(){
 clearTimeout(liveIdle)
 liveIdle=setTimeout(()=>dropLive(),120000)
}
function sendSetMtProfileSwitch(p,targetProfile){
 connState='SWITCHING'
 liveReady=true
 pendingSwitchSeq=++profileSwitchSeq
 clearLiveCache()
 markInFlightStaleAndClearDedup()
 emitEpochSync(false,true)
 clearSwitchTimers()
 switchAckTimer=setTimeout(()=>{
   switchAckTimer=null
   if(livePort===p&&connState==='SWITCHING')scheduleSwitchReconnect()
 },PROFILE_SWITCH_ACK_TIMEOUT_MS)
 try{p.postMessage({op:'setMtProfile',profile:targetProfile,switchSeq:pendingSwitchSeq})}catch{scheduleSwitchReconnect()}
}
function ensureLive(){
 if(livePort||Date.now()<nextTry)return
 const connGen=++connectionGeneration
 connState='HANDSHAKING'
 currentTranslationEpoch=''
 hostSupportsEpoch=false
 hostSupportsActiveRoute=false
 currentActiveRoute=DISABLED_ACTIVE_ROUTE
 emitEpochSync(false,false)
 const p=livePort=chrome.runtime.connectNative('local.dragon.lab')
 keepLive()
 liveDeadline=setTimeout(()=>dropLive(true),95000)
 p.onDisconnect.addListener(()=>{
   void chrome.runtime.lastError
   if(livePort===p)dropLive(true)
 })
 p.onMessage.addListener(r=>{
   if(livePort!==p||connGen!==connectionGeneration)return
   if(r.busy){
     nextTry=Date.now()+12000
     dropLive()
     return
   }
   if(r.op==='setMtProfileAck'){
     if(connState!=='SWITCHING'||!Number.isInteger(r.switchSeq)||r.switchSeq!==pendingSwitchSeq)return
     clearSwitchTimers()
     clearReconnectTimer()
     switchTimeoutStreak=0
     pendingSwitchSeq=0
     if(r.ok!==true)liveMetrics.profileSwitchFailures++
     if(typeof r.corpusVersion==='string'&&r.corpusVersion!==globalThis.DRAGON_LAB_CORPUS_VERSION){
       globalThis.DRAGON_LAB_CORPUS_VERSION=r.corpusVersion
     }
     const ackProf=(r.mtProfile==='quality'||r.mt_profile==='quality')?'quality':'fast'
     confirmedMtProfile=ackProf
     if(isValidTranslationEpoch(r.translationEpoch)){
       hostSupportsEpoch=true
       currentTranslationEpoch=r.translationEpoch
       if(Object.hasOwn(r,'activeRoute')){
         const parsed=parseActiveRoutePayload(r.activeRoute)
         hostSupportsActiveRoute=parsed.supported
         currentActiveRoute=parsed.route
       }else{
         hostSupportsActiveRoute=false
         currentActiveRoute=DISABLED_ACTIVE_ROUTE
       }
     }else{
       hostSupportsEpoch=false
       currentTranslationEpoch=''
       hostSupportsActiveRoute=false
       currentActiveRoute=DISABLED_ACTIVE_ROUTE
     }
     clearLiveCache()
     rebuildWaitingKeysForEpoch()
     connState='READY'
     emitEpochSync(true,false)
     drainLive()
     return
   }
   if(r.ready){
     liveReady=true
     clearTimeout(liveDeadline)
     if(r.mtParallel>=1)serverMtParallel=r.mtParallel
     if(typeof r.corpusVersion==='string'&&r.corpusVersion!==globalThis.DRAGON_LAB_CORPUS_VERSION){
       globalThis.DRAGON_LAB_CORPUS_VERSION=r.corpusVersion
     }
     if(isValidTranslationEpoch(r.translationEpoch)){
       hostSupportsEpoch=true
       currentTranslationEpoch=r.translationEpoch
       if(Object.hasOwn(r,'activeRoute')){
         const parsed=parseActiveRoutePayload(r.activeRoute)
         hostSupportsActiveRoute=parsed.supported
         currentActiveRoute=parsed.route
       }else{
         hostSupportsActiveRoute=false
         currentActiveRoute=DISABLED_ACTIVE_ROUTE
       }
     }else{
       hostSupportsEpoch=false
       currentTranslationEpoch=''
       hostSupportsActiveRoute=false
       currentActiveRoute=DISABLED_ACTIVE_ROUTE
     }
     const hostProfile=(r.mtProfile==='quality'||r.mt_profile==='quality')?'quality':'fast'
     confirmedMtProfile=hostProfile
     clearLiveCache()
     rebuildWaitingKeysForEpoch()
     aimdLimit=Math.max(1,serverMtParallel)
     if(desiredMtProfile!==hostProfile){
       sendSetMtProfileSwitch(p,desiredMtProfile)
       drainLive()
       return
     }
     clearReconnectTimer()
     switchTimeoutStreak=0
     connState='READY'
     emitEpochSync(true,false)
     drainLive()
     return
   }
   if(r.error&&!r.id){dropLive(true);return}
   const job=liveJobs.get(r.id)
   if(!job)return
   if(r.partial===true&&typeof r.value==='string'){
     if(!job.cancelled&&!isStaleResultJob(job)&&!hasRespEpochMismatch(job,r)){
       if(job.msg.kind==='voice'){
         try{globalThis.onVoiceMtPartial?.(r.traceId||job.msg.traceId,r.value,job.msg.text)}catch{}
       }else if(Number.isInteger(job.streamTabId)){
         chrome.tabs.sendMessage(job.streamTabId,{op:'liveStreamPartial',traceId:r.traceId||job.msg.traceId,value:r.value,partial:true},{frameId:job.streamFrameId||0}).catch(()=>{})
       }
     }
     return
   }
   clearTimeout(job.timer)
   if(job.cancelReapTimer){clearTimeout(job.cancelReapTimer);job.cancelReapTimer=null}
   liveJobs.delete(r.id)
   const rttMs=Date.now()-job.sentAt
   const e2eMs=Date.now()-job.arrivedAt
   recordRtt(rttMs)
   if(r.value&&!r.fallback&&!r.cancelled&&!r.cacheHit)recordTempoService(job.msg.kind,job.msg.text?.length||0,rttMs)
   if(r.batched)liveMetrics.batchedCount++
   if(r.batch_fallback)liveMetrics.batchFallbackCount++
   if(!job.cancelRecorded){
     const hostCancelStage=r.cancel_stage||(job.cancelled?'host_inflight_discard':null)
     recordStageSample({
       traceId:r.traceId||job.msg.traceId,
       kind:job.msg.kind,
       frontend_queue_ms:job.feQueueMs??null,
       host_queue_ms:Number.isFinite(r.host_queue_ms)?r.host_queue_ms:(Number.isFinite(r.queue_ms)?r.queue_ms:null),
       server_wait_ms:Number.isFinite(r.server_wait_ms)?r.server_wait_ms:null,
       prompt_tokens:Number.isFinite(r.prompt_tokens)?r.prompt_tokens:null,
       generated_tokens:Number.isFinite(r.generated_tokens)?r.generated_tokens:null,
       ttft_ms:Number.isFinite(r.ttft_ms)?r.ttft_ms:null,
       decode_ms:Number.isFinite(r.decode_ms)?r.decode_ms:null,
       retry_count:Number.isFinite(r.retry_count)?r.retry_count:0,
       frontend_cancel_stage:job.frontendCancelStage||null,
       host_cancel_stage:hostCancelStage,
       cancel_stage:hostCancelStage||'none',
       cache_tier:r.cache_tier||r.corpusTier||'none',
       end_to_end_ms:e2eMs,
     })
   }
   const hasLiveWaiters=Boolean(job.waiters&&job.waiters.some(w=>!w.cancelled))
   const hasConsumer=!job.cancelled||hasLiveWaiters
   const respEpochMismatch=hasRespEpochMismatch(job,r)
   const staleResult=isStaleResultJob(job)||respEpochMismatch
   const outMsg=staleResult
     ?makeStaleJobResult(job,r.traceId||job.msg.traceId)
     :{...r,frontend_queue_ms:job.feQueueMs??null,end_to_end_ms:e2eMs,traceId:r.traceId||job.msg.traceId}
   const canWriteCache=
     hasConsumer&&
     !staleResult&&
     connState==='READY'&&
     hostSupportsEpoch===true&&
     job.msg.kind!=='voice'&&
     !job.staleEpoch&&
     job.connectionGeneration===connectionGeneration&&
     Boolean(currentTranslationEpoch)&&
     job.epoch===currentTranslationEpoch&&
     typeof r.translationEpoch==='string'&&
     r.translationEpoch===currentTranslationEpoch&&
     r.cacheable===true&&
     r.ok!==false&&!r.error&&!r.staleEpoch&&!r.expired&&
     !r.terminal&&!r.cancelled&&!r.dropped&&!r.fallback
   if(canWriteCache){
     if(r.value&&/[\u3400-\u9fff]/.test(r.value))writeLiveCache(job.cacheKey,r.value,Boolean(r.noFrontendRetry))
     else if(isNegativeCacheCandidate(job.msg.kind,job.msg.text,r.value))writeNegativeCache(job.cacheKey)
   }else if(hasConsumer&&job.msg.kind!=='voice'&&!r.terminal&&!r.cancelled&&!r.dropped&&!r.fallback){
     liveMetrics.staleEpochCacheBlocked++
   }
   if(job.cancelled){dispatchWaiters(job,outMsg);drainLive();return}
   if(outMsg.value&&!outMsg.fallback)liveMetrics.completed++
   else if(outMsg.dropped)liveMetrics.overflowDropped++
   else if(!outMsg.cancelled)liveMetrics.fallbackCount++
   job.resolve(outMsg);dispatchWaiters(job,outMsg);drainLive()
 })
 p.postMessage({liveModel:'1'})
}
function setLiveMtProfile(profile){
 desiredMtProfile=profile==='quality'?'quality':'fast'
 if(livePort&&(connState==='READY'||connState==='SWITCHING')){
   sendSetMtProfileSwitch(livePort,desiredMtProfile)
 }else{
   clearLiveCache()
   emitEpochSync(false,false)
 }
}

// Round-robin fairness inside each priority bucket + anti-starvation for P2 web posts
function pickNextJobIndex(){
 if(!waiting.length)return -1
 const now=Date.now()
 if(connState==='SWITCHING'){
   const vi=waiting.findIndex(j=>j.msg.kind==='voice')
   return vi
 }
 const hasVoiceInFlight=[...liveJobs.values()].some(j=>j.msg.kind==='voice')
 const hasKind=k=>waiting.some(j=>j.msg.kind===k)
 const hasVoiceWaiting=hasKind('voice')
 const hasPostWaiting=hasKind('post')||hasKind('page')
 const hasUiWaiting=hasKind('ui')

// Order of kinds to consider: popup/menu UI labels & waiting web pages never starve behind chat floods!
 let kindOrder=['voice','ui','chat','post','page','image']
 if(hasPostWaiting&&consecutiveChatDispatches>=3){
   kindOrder=['voice','ui','post','page','chat','image']
 }else{
   const oldestPost=waiting.find(j=>j.msg.kind==='post'||j.msg.kind==='page')
   const oldestImg=waiting.find(j=>j.msg.kind==='image')
   if(oldestPost&&(now-oldestPost.arrivedAt)>600){
     kindOrder=['voice','ui','post','page','chat','image']
   }else if(hasUiWaiting){
     kindOrder=['voice','ui','chat','post','page','image']
   }else if(oldestImg&&!hasVoiceWaiting&&!hasVoiceInFlight&&(now-oldestImg.arrivedAt)>1500){
     kindOrder=['voice','image','ui','post','page','chat']
   }
 }
 for(const k of kindOrder){
// Never let P3 background image occupy slots when P0 voice is waiting or running
   if(k==='image'&&(hasVoiceWaiting||hasVoiceInFlight)&&liveJobs.size>=1)continue
   const indices=[]
   for(let i=0;i<waiting.length;i++)if(waiting[i].msg.kind===k)indices.push(i)
   if(!indices.length)continue
// Tempo deadline admission applies ONLY to ephemeral live chat (NEVER pre-drop static web posts/pages/images!)
   if(globalThis.dragonLabFlag?.('tempoScheduler')===true&&k==='chat'){
     const feasible=[]
     for(let j=indices.length-1;j>=0;j--){
       const wi=indices[j],cand=waiting[wi]
       if(cand.cancelled){
         waiting.splice(wi,1);clearTimeout(cand.timer);clearUnclaimedTicket(cand);liveMetrics.cancelled++
         if(cand.dedupKey&&inFlightByKey.get(cand.dedupKey)===cand)inFlightByKey.delete(cand.dedupKey)
         cand.resolve({cancelled:true,traceId:cand.msg.traceId});dispatchWaiters(cand,{cancelled:true})
         continue
       }
       const remMs=cand.until-now
       const estMs=estimatedServiceMs(k,cand.msg.text?.length||0)
// fix for steady 5/s regression (19/20 -> 17/20):
// Use conservative 0.72x floor on EWMA so transient jitter never pre-drops feasible steady-load requests,
// and never pre-drop relaxed deadlines (>=1200ms remaining) when queue is shallow (<=6).
       const infeasibleByTempo=remMs<=0||(!(remMs>=1200&&waiting.length<=6)&&remMs<Math.round(estMs*0.72))
       if(infeasibleByTempo){
         waiting.splice(wi,1);clearTimeout(cand.timer);cand.cancelled=true;clearUnclaimedTicket(cand);liveMetrics.expired++;liveMetrics.tempoPreDropped++
         if(cand.dedupKey&&inFlightByKey.get(cand.dedupKey)===cand)inFlightByKey.delete(cand.dedupKey)
         const fb=cand.proProtected
           ?makeProTerminal('pro_active_timeout',cand.msg.traceId,{expired:true,reason:remMs<=0?'deadline_passed':'tempo_infeasible'})
           :{fallback:true,expired:true,reason:remMs<=0?'deadline_passed':'tempo_infeasible',traceId:cand.msg.traceId}
         cand.resolve(fb);dispatchWaiters(cand,fb)
         continue
       }
       feasible.push(cand)
     }
     if(!feasible.length)continue
// Pick source via round-robin among feasible sources; inside chosen source pick tightest feasible deadline (EDF)
     const fSources=[...new Set(feasible.map(c=>c.msg.source))]
     const lastSrc=rrCursorByKind.get(k)
     let nextPos=0
     if(lastSrc){
       const li=fSources.indexOf(lastSrc)
       if(li>=0)nextPos=(li+1)%fSources.length
     }
     const chosenSrc=fSources[nextPos]
     rrCursorByKind.set(k,chosenSrc)
     let best=null
     for(const c of feasible){
       if(c.msg.source!==chosenSrc)continue
       if(!best||c.until<best.until)best=c
     }
     if(best)return waiting.indexOf(best)
     continue
   }
// Unique sources in this kind, pick by round-robin cursor
   const sources=[...new Set(indices.map(i=>waiting[i].msg.source))]
   const lastSrc=rrCursorByKind.get(k)
   let nextPos=0
   if(lastSrc){
     const li=sources.indexOf(lastSrc)
     if(li>=0)nextPos=(li+1)%sources.length
   }
   const chosenSrc=sources[nextPos]
   rrCursorByKind.set(k,chosenSrc)
   return indices.find(i=>waiting[i].msg.source===chosenSrc)
 }
 return -1
}

function activeSlotsUsed(){
 const seenBatches=new Set()
 let slots=0
 for(const j of liveJobs.values()){
   if(j.batchGroup){
     if(!seenBatches.has(j.batchGroup)){seenBatches.add(j.batchGroup);slots++}
   }else slots++
 }
 return slots
}

function registerInFlightJob(job,timeoutMs){
 if(job.cancelled)return false
 job.sentAt=Date.now()
 job.epoch=currentTranslationEpoch
 job.connectionGeneration=connectionGeneration
 job.switchGen=liveEpochSwitchGen
 if(job.lateTicket){job.lateTicket.epoch=job.epoch;job.lateTicket.connectionGeneration=job.connectionGeneration;job.lateTicket.switchGen=liveEpochSwitchGen}
 job.staleEpoch=false
 job.feQueueMs=Math.max(0,job.sentAt-job.arrivedAt)
 job.msg.feQueueMs=job.feQueueMs
// W7-: strict hard deadline — zero extra grace window, reject <50ms remaining instead of clamping upward.
 job.proProtected=Boolean(job.proProtected||isProProtectedInput(job.msg.domainHint,job.msg.lang,job.msg.kind,currentActiveRoute))
 const remMs=Number.isFinite(job.until)?Math.max(0,Math.round(job.until-job.sentAt)):timeoutMs
 if(remMs<50){
   liveMetrics.fallbackCount++
   job.cancelled=true
   clearUnclaimedTicket(job)
   job.frontendCancelStage='budget_exhausted'
   const fb=job.proProtected
     ?makeProTerminal('pro_active_budget_exhausted',job.msg.traceId,{expired:true,cancel_stage:'budget_exhausted',frontend_cancel_stage:'budget_exhausted'})
     :{fallback:true,expired:true,reason:'budget_exhausted',cancel_stage:'budget_exhausted',frontend_cancel_stage:'budget_exhausted',traceId:job.msg.traceId}
   job.resolve(fb)
   dispatchWaiters(job,fb)
   return false
 }
 const effTimeoutMs=Math.min(timeoutMs,remMs)
 job.msg.deadlineMs=effTimeoutMs
 job.submittedToHost=true
 liveJobs.set(job.msg.id,job)
 const sendHostCancel=()=>{if(job.cancelSent)return;job.cancelSent=true;try{livePort?.postMessage({cancelId:job.msg.id,traceId:job.msg.traceId})}catch{}}
 const preventDup=globalThis.dragonLabFlag?.('preventDuplicateEngineOnTimeout')!==false
 job.timer=setTimeout(()=>{
   if(!liveJobs.has(job.msg.id))return
   if(preventDup&&job.msg.kind!=='voice')liveMetrics.duplicatePrevented++
   const expired=job.resolve
   liveJobs.delete(job.msg.id)
   if(job.cancelReapTimer){clearTimeout(job.cancelReapTimer);job.cancelReapTimer=null}
   if(job.dedupKey&&inFlightByKey.get(job.dedupKey)===job)inFlightByKey.delete(job.dedupKey)
   job.cancelled=true
   clearUnclaimedTicket(job)
   liveMetrics.fallbackCount++
   job.frontendCancelStage='frontend_timeout'
   sendHostCancel()
   const fb=isProSubmittedJob(job)
     ?makeProTerminal('pro_active_timeout',job.msg.traceId,{expired:true,cancel_stage:'frontend_timeout',frontend_cancel_stage:'frontend_timeout'})
     :{fallback:true,expired:true,cancel_stage:'frontend_timeout',frontend_cancel_stage:'frontend_timeout',traceId:job.msg.traceId}
   expired(fb)
   dispatchWaiters(job,fb)
   drainLive()
 },effTimeoutMs)
 return true
}

function collectBatchPeers(lead,maxBatch){
 const peers=[lead]
 const leadKind=lead.msg.kind
 const leadLang=lead.msg.lang||'en'
 const leadCtx=lead.msg.context||''
// Scan across waiting queue respecting round-robin order without breaking on unrelated contexts
 for(let i=0;i<waiting.length&&peers.length<maxBatch;){
   const cand=waiting[i]
   if(cand.msg.kind!==leadKind){i++;continue}
   if(cand.cancelled||Date.now()>=cand.until){
     const wasCancelled=Boolean(cand.cancelled)
     waiting.splice(i,1);clearTimeout(cand.timer);cand.cancelled=true;clearUnclaimedTicket(cand)
     if(cand.dedupKey&&inFlightByKey.get(cand.dedupKey)===cand)inFlightByKey.delete(cand.dedupKey)
     if(wasCancelled){cand.resolve({cancelled:true,traceId:cand.msg.traceId});dispatchWaiters(cand,{cancelled:true})}
     else{
       liveMetrics.expired++
       const fb=cand.proProtected?makeProTerminal('pro_active_timeout',cand.msg.traceId,{expired:true}):{fallback:true,expired:true,traceId:cand.msg.traceId}
       cand.resolve(fb);dispatchWaiters(cand,fb)
     }
     continue
   }
   const maxLen=(leadKind==='page'||leadKind==='ui')?80:140
   if(isProProtectedInput(cand.msg.domainHint,cand.msg.lang,cand.msg.kind,currentActiveRoute)||(cand.msg.lang||'en')!==leadLang||cand.msg.text.length>maxLen||(cand.msg.context||'')!==leadCtx||(cand.msg.domainHint||'')!==(lead.msg.domainHint||'')){i++;continue}
   waiting.splice(i,1)
   clearTimeout(cand.timer)
   peers.push(cand)
 }
 return peers
}

function drainLive(){
 const aimd=globalThis.dragonLabFlag?.('aimdScheduler')!==false
 const useBatch=globalThis.dragonLabFlag?.('danmakuBatch')===true
 const useShortBatch=globalThis.dragonLabFlag?.('shortPageUiBatch')===true
 const batchMax=Math.max(2,Math.min(8,Number(globalThis.dragonLabFlag?.('danmakuBatchMax')||6)))
 const hasVoiceActive=waiting.some(j=>j.msg.kind==='voice')||[...liveJobs.values()].some(j=>j.msg.kind==='voice')
 while(liveReady&&waiting.length){
   const peekIdx=pickNextJobIndex()
   if(peekIdx<0)return
   const peekJob=waiting[peekIdx]
   const kind=peekJob.msg.kind
   const eff=Math.max(1,Math.floor(aimdLimit))
// R13: Reserve +1 elastic slot for P0 voice; unlock image concurrency up to 3 when voice is idle!
   const imageCap=hasVoiceActive?1:Math.max(1,Math.min(eff,3))
   const cap=aimd
     ?(kind==='voice'?Math.max(2,serverMtParallel+1):kind==='image'?imageCap:eff)
     :(kind==='voice'?Math.max(3,serverMtParallel+1):kind==='image'?imageCap:serverMtParallel)
   if(activeSlotsUsed()>=cap)return
   waiting.splice(peekIdx,1)
   clearTimeout(peekJob.timer)
   if(peekJob.cancelled){clearUnclaimedTicket(peekJob);if(peekJob.dedupKey&&inFlightByKey.get(peekJob.dedupKey)===peekJob)inFlightByKey.delete(peekJob.dedupKey);liveMetrics.cancelled++;peekJob.resolve({cancelled:true,traceId:peekJob.msg.traceId});dispatchWaiters(peekJob,{cancelled:true});continue}
   if(Date.now()>=peekJob.until){
     peekJob.cancelled=true;clearUnclaimedTicket(peekJob)
     if(peekJob.dedupKey&&inFlightByKey.get(peekJob.dedupKey)===peekJob)inFlightByKey.delete(peekJob.dedupKey)
     liveMetrics.expired++
     const fb=peekJob.proProtected?makeProTerminal('pro_active_timeout',peekJob.msg.traceId,{expired:true}):{fallback:true,expired:true,traceId:peekJob.msg.traceId}
     peekJob.resolve(fb);dispatchWaiters(peekJob,fb);continue
   }
   keepLive()
   if(kind==='chat')consecutiveChatDispatches++
   else consecutiveChatDispatches=0

// R13: Micro-batch short queued page/ui (<=80 chars, 4-6 per slot) OR opt-in chat batch
// & : Never mix explicit Pro hints OR Active-route aliases into batchTranslate!
   const isProHint=isProProtectedInput(peekJob.msg.domainHint,peekJob.msg.lang,peekJob.msg.kind,currentActiveRoute)
   const canBatchChat=!isProHint&&useBatch&&kind==='chat'&&peekJob.msg.text.length<=160&&waiting.length>0
   const canBatchShort=!isProHint&&useShortBatch&&(kind==='page'||kind==='ui')&&peekJob.msg.text.length<=80&&!peekJob.msg.stream&&waiting.length>0
   if(canBatchChat||canBatchShort){
     const group=collectBatchPeers(peekJob,canBatchShort?6:batchMax)
     if(group.length>=2){
       const batchGroup='bg-'+(++liveSerial)
       const accepted=[]
       for(const g of group){
         g.batchGroup=batchGroup
         if(registerInFlightJob(g,3600))accepted.push(g)
       }
       if(accepted.length>=2){
         const items=accepted.map(g=>({id:g.msg.id,traceId:g.msg.traceId,text:g.msg.text,context:g.msg.context||'',domainHint:g.msg.domainHint||'',kind,lang:g.msg.lang||'en',feQueueMs:g.feQueueMs}))
         const minBatchDeadline=Math.min(...accepted.map(g=>g.msg.deadlineMs||3600))
         try{livePort.postMessage({op:'batchTranslate',items,deadlineMs:minBatchDeadline})}catch{dropLive(true)}
       }else if(accepted.length===1){
         accepted[0].batchGroup=null
         try{livePort.postMessage(accepted[0].msg)}catch{dropLive(true)}
       }
       continue
     }
   }

   const timeoutMs=kind==='voice'?2200:kind==='chat'?4500:10000
   if(!registerInFlightJob(peekJob,timeoutMs))continue
   try{livePort.postMessage(peekJob.msg)}catch{dropLive(true)}
 }
}

async function streamTranslate({kind,text,context,domainHint,emotion,traceId,postId,source,lang,visibleDeadlineMs,stream,streamTabId,streamFrameId}){
 if(!Object.hasOwn(priority,kind)||typeof text!=='string'||text.length>360)return liveFallback
 liveMetrics.submitted++
 const tid=traceId||('tr-'+(++liveSerial))
 const srcKey=source||kind
 const normLang=lang||'auto'
 const normDomainHint=normalizeLiveDomainHint(domainHint)
 const initProProtected=isProProtectedInput(normDomainHint,normLang,kind,currentActiveRoute)
 const cKey=cacheKeyOf(kind,normLang,text,context,normDomainHint)
 const dKey=dedupKeyOf(srcKey,kind,normLang,text,context,normDomainHint)

// 1. Exact cache hit isolated by (kind, lang, glossaryVersion, domainSense, register, text, context, translationEpoch)
// Synchronous 0ms memory cache hits are exempt from async visibleDeadlineMs wait budgets.
 if(kind!=='voice'&&canUseLiveCache()){
   const cached=readLiveCache(cKey)
   if(cached){
     liveMetrics.cacheHits++
     liveMetrics.completed++
     recordStageSample({kind,frontend_queue_ms:0,host_queue_ms:0,server_wait_ms:0,ttft_ms:0,decode_ms:0,retry_count:0,cancel_stage:'none',cache_tier:'mem_cache',end_to_end_ms:0})
     return {value:cached.value,cacheHit:true,noFrontendRetry:Boolean(cached.noFrontendRetry),translationEpoch:currentTranslationEpoch,cacheable:true,cache_tier:'mem_cache',frontend_queue_ms:0,end_to_end_ms:0,traceId:tid}
   }
   if(kind==='chat'&&readNegativeCache(cKey)){
     liveMetrics.negativeCacheHits++
     recordStageSample({kind,frontend_queue_ms:0,host_queue_ms:0,server_wait_ms:0,ttft_ms:0,decode_ms:0,retry_count:0,cancel_stage:'none',cache_tier:'neg_cache',end_to_end_ms:0})
     return {value:text,untranslated:true,negativeCacheHit:true,translationEpoch:currentTranslationEpoch,cacheable:true,cache_tier:'neg_cache',frontend_queue_ms:0,end_to_end_ms:0,traceId:tid}
   }
 }

 ensureLive()
 if(!livePort){liveMetrics.fallbackCount++;return {...liveFallback,traceId:tid}}

// 1.5 Effective wait budget check BEFORE attaching to an in-flight waiter or enqueueing new async work (raw ms, no Math.round)
 if(Number.isFinite(visibleDeadlineMs)&&visibleDeadlineMs<50){
   liveMetrics.fallbackCount++
   return initProProtected
     ?makeProTerminal('pro_active_budget_exhausted',tid,{expired:true,cancel_stage:'budget_exhausted'})
     :{...liveFallback,expired:true,reason:'budget_exhausted',cancel_stage:'budget_exhausted',traceId:tid}
 }

// 2. Exact in-flight duplicate shares inference result & dispatches individually per traceId (only when READY with trusted epoch)
 const existing=canUseLiveCache()?inFlightByKey.get(dKey):null
 if(canAttachInFlight(existing,kind)){
   if(kind==='chat')liveMetrics.duplicatePrevented++
   return new Promise(resolve=>{
     const waiter={traceId:tid,resolve,cancelled:false,timer:null}
     waiter.timer=setTimeout(()=>{
       waiter.cancelled=true
       liveMetrics.expired++
       const wFb=(isProSubmittedJob(existing)||existing.proProtected)
         ?makeProTerminal('pro_active_timeout',tid,{expired:true})
         :{fallback:true,expired:true,traceId:tid}
       resolve(wFb)
     },Math.max(250,existing.until-Date.now()))
     existing.waiters.push(waiter)
   })
 }

 if(!liveReady&&kind==='chat'){
   if(waiting.length>=32||waiting.filter(j=>j.msg.kind==='chat').length>=18||typeof translator!=='undefined'&&translator)return {...liveFallback,traceId:tid}
   const now=Date.now()
   const job={arrivedAt:now,epoch:currentTranslationEpoch,connectionGeneration,staleEpoch:false,proProtected:initProProtected,msg:{id:++liveSerial,traceId:tid,postId,text,kind,context,...(normDomainHint?{domainHint:normDomainHint}:{}),source:srcKey,lang:normLang},dedupKey:canUseLiveCache()?dKey:'',cacheKey:cKey,waiters:[],until:now+6500}
   const ticket=retainChat(job)
   if(!ticket.late)return ticket
   job.timer=setTimeout(()=>{
     const i=waiting.indexOf(job)
     if(i>=0)waiting.splice(i,1)
     clearUnclaimedTicket(job)
     job.cancelled=true
     liveMetrics.expired++
     const fb=job.proProtected?makeProTerminal('pro_active_timeout',tid,{expired:true}):{fallback:true,expired:true,traceId:tid}
     job.resolve(fb);dispatchWaiters(job,fb)
   },6500)
   job.retained=true
   if(canUseLiveCache())inFlightByKey.set(dKey,job)
   waiting.push(job)
   return ticket
 }

 const baseBudget=liveReady?({voice:2400,chat:4800,post:12000,page:12000,image:12000,ui:6000})[kind]:
   ({voice:3500,chat:6500,post:16000,page:16000,image:16000,ui:9000})[kind]
 const budget=(Number.isFinite(visibleDeadlineMs)&&visibleDeadlineMs>0)?Math.min(Math.max(baseBudget,3200),Math.round(visibleDeadlineMs)):baseBudget
 return new Promise(resolve=>{
   const now=Date.now()
   const wantStream=Boolean((kind==='voice'&&text.length>=8)||(stream&&(kind==='post'||kind==='page')&&text.length>60&&Number.isInteger(streamTabId)))
   const job={arrivedAt:now,epoch:currentTranslationEpoch,connectionGeneration,staleEpoch:false,proProtected:initProProtected,resolve,streamTabId:(wantStream&&Number.isInteger(streamTabId))?streamTabId:null,streamFrameId:wantStream?(streamFrameId||0):0,msg:{id:++liveSerial,traceId:tid,postId,text,kind,context,...(normDomainHint?{domainHint:normDomainHint}:{}),...(emotion?{emotion}:{}),source:srcKey,lang:normLang,...(wantStream?{stream:true}:{})},dedupKey:(kind!=='voice'&&canUseLiveCache())?dKey:'',cacheKey:cKey,waiters:[],until:now+budget}
   job.timer=setTimeout(()=>{
     const i=waiting.indexOf(job)
     if(i>=0)waiting.splice(i,1)
     liveMetrics.expired++
     const fb=job.proProtected?makeProTerminal('pro_active_timeout',tid,{expired:true}):{fallback:true,expired:true,traceId:tid}
     resolve(fb);dispatchWaiters(job,fb)
   },budget)

// 3. Per-source bounded queue eviction (fallback by kind so domain sources like x.com/github.com aren't clamped to 8!)
   const srcLimit=sourceQueueLimits[srcKey]??sourceQueueLimits[kind]??(kind==='chat'?20:24)
   const srcItems=waiting.filter(j=>j.msg.source===srcKey)
   if(srcItems.length>=srcLimit){
     const victim=srcItems[0]
     const vi=waiting.indexOf(victim)
     if(vi>=0){
       waiting.splice(vi,1)
       clearTimeout(victim.timer)
       victim.cancelled=true
       clearUnclaimedTicket(victim)
       if(victim.dedupKey&&inFlightByKey.get(victim.dedupKey)===victim)inFlightByKey.delete(victim.dedupKey)
       liveMetrics.overflowDropped++
       const fb=victim.proProtected?makeProTerminal('pro_active_dropped',victim.msg.traceId,{dropped:true}):{fallback:true,dropped:true,traceId:victim.msg.traceId}
       victim.resolve(fb);dispatchWaiters(victim,fb)
     }
   }

// 4. Global safety ceiling (evict oldest from DEEPEST non-voice source to preserve fairness)
   if(waiting.length>=GLOBAL_MAX_WAITING){
     const depths=new Map()
     for(const j of waiting)if(j.msg.kind!=='voice')depths.set(j.msg.source,(depths.get(j.msg.source)||0)+1)
     const deepestSrc=[...depths.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0]
     const vi=deepestSrc?waiting.findIndex(j=>j.msg.source===deepestSrc):-1
     if(vi>=0){
       const [old]=waiting.splice(vi,1)
       clearTimeout(old.timer)
       old.cancelled=true
       clearUnclaimedTicket(old)
       if(old.dedupKey&&inFlightByKey.get(old.dedupKey)===old)inFlightByKey.delete(old.dedupKey)
       liveMetrics.overflowDropped++
       const fb=old.proProtected?makeProTerminal('pro_active_dropped',old.msg.traceId,{dropped:true}):{fallback:true,dropped:true,traceId:old.msg.traceId}
       old.resolve(fb);dispatchWaiters(old,fb)
     }
   }

   if(kind!=='voice'&&canUseLiveCache())inFlightByKey.set(dKey,job)
   waiting.push(job)
   if(waiting.length>liveMetrics.queuePeak)liveMetrics.queuePeak=waiting.length
   const srcDepth=waiting.filter(j=>j.msg.source===srcKey).length
   if(srcDepth>(perSourcePeak[srcKey]||0))perSourcePeak[srcKey]=srcDepth
   const deferShortBatch=!initProProtected&&liveReady&&globalThis.dragonLabFlag?.('shortPageUiBatch')===true&&(kind==='page'||kind==='ui')&&text.length<=80&&!wantStream&&!waiting.some(j=>j.msg.kind==='voice')
   if(deferShortBatch){
     const peerCount=waiting.filter(j=>j.msg.kind===kind&&(j.msg.lang||'auto')===normLang&&(j.msg.context||'')===(context||'')&&(j.msg.domainHint||'')===normDomainHint&&j.msg.text.length<=80).length
     if(peerCount>=4){
       if(microBatchTimer){clearTimeout(microBatchTimer);microBatchTimer=null}
       drainLive()
     }else if(!microBatchTimer){
       microBatchTimer=setTimeout(()=>{microBatchTimer=null;drainLive()},30)
     }
   }else{
     drainLive()
   }
 })
}
