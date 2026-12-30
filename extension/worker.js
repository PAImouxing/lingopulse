importScripts('lab-flags.js','disambig.js','context.js','subtitles.js','desktop.js','offline.js','live.js','native-ocr.js')
let droppedAudioChunks=0,voiceChunkSeq=0
const PCM_STARTUP_QUEUE_CAP=84   // ~8.0s bounded startup buffer (covers cold CT2 load without silent voice drop)
const PCM_STEADY_QUEUE_CAP=64    // ~6.1s bounded steady buffer (never unbounded)
const PCM_STEADY_EXPIRE_MS=2500  // steady-state stale guard (fresh livestream audio only)
const PCM_RESUME_EXPIRE_MS=2200  // resume-state stale guard
const PCM_RESUME_KEEP_MS=1800    // keep only the freshest 1.5-2.0s tail on resume
const audioLedger={
  totalReceivedChunks:0,
  totalReceivedSamples:0,
  voiceChunksReceived:0,
  voiceSamplesReceived:0,
  sentChunks:0,
  sentSamples:0,
  droppedStartupSilent:0,
  droppedStartupVoice:0,
  droppedStartupVoiceSamples:0,
  droppedSteadySilent:0,
  droppedSteadyVoice:0,
  droppedSteadyVoiceSamples:0,
  droppedExpiredSilent:0,
  droppedExpiredVoice:0,
  droppedExpiredVoiceSamples:0,
  droppedCancelledChunks:0,
  droppedCancelledVoiceSamples:0,
  queuePeakChunks:0,
  backlogStartedAt:null,
  backlogRecoveryCount:0,
  maxBacklogRecoveryMs:0,
  lastBacklogRecoveryMs:0,
  asrResultsReceived:0,
  asrStaleDropped:0
}
function resetAudioLedger(){
  droppedAudioChunks=0
  for(const k of Object.keys(audioLedger))audioLedger[k]=k==='backlogStartedAt'?null:0
}
function chunkSamples(item){
  if(Number.isFinite(item?.samples)&&item.samples>0)return item.samples
  if(Number.isFinite(item?.sampleEnd)&&Number.isFinite(item?.sampleStart)&&item.sampleEnd>item.sampleStart)return item.sampleEnd-item.sampleStart
  return item?.pcm?1536:16000
}
function recordAudioDrop(item,phase,reason){
  const samples=chunkSamples(item)
  const isVoice=item?.hasVoice!==false
  if(reason==='cancelled'){
    audioLedger.droppedCancelledChunks++
    if(isVoice)audioLedger.droppedCancelledVoiceSamples+=samples
    return
  }
  droppedAudioChunks++
  if(reason==='expired'){
    if(isVoice){audioLedger.droppedExpiredVoice++;audioLedger.droppedExpiredVoiceSamples+=samples}
    else audioLedger.droppedExpiredSilent++
    return
  }
  if(phase==='startup'){
    if(isVoice){audioLedger.droppedStartupVoice++;audioLedger.droppedStartupVoiceSamples+=samples}
    else audioLedger.droppedStartupSilent++
  }else{
    if(isVoice){audioLedger.droppedSteadyVoice++;audioLedger.droppedSteadyVoiceSamples+=samples}
    else audioLedger.droppedSteadySilent++
  }
}
function updateAudioBacklog(qLen){
  if(qLen>audioLedger.queuePeakChunks)audioLedger.queuePeakChunks=qLen
  const now=Date.now()
  if(qLen>=4&&audioLedger.backlogStartedAt===null){
    audioLedger.backlogStartedAt=now
  }else if(qLen===0&&audioLedger.backlogStartedAt!==null){
    const rec=Math.max(0,now-audioLedger.backlogStartedAt)
    audioLedger.backlogRecoveryCount++
    audioLedger.lastBacklogRecoveryMs=rec
    if(rec>audioLedger.maxBacklogRecoveryMs)audioLedger.maxBacklogRecoveryMs=rec
    audioLedger.backlogStartedAt=null
  }
}
function getAudioLedgerSnapshot(){
  return {
    ...audioLedger,
    droppedAudioChunks,
    inputTotalSeconds:Number((audioLedger.totalReceivedSamples/16000).toFixed(3)),
    inputVoiceSeconds:Number((audioLedger.voiceSamplesReceived/16000).toFixed(3)),
    sentTotalSeconds:Number((audioLedger.sentSamples/16000).toFixed(3)),
    lostVoiceSeconds:Number(((audioLedger.droppedStartupVoiceSamples+audioLedger.droppedSteadyVoiceSamples+audioLedger.droppedExpiredVoiceSamples)/16000).toFixed(3)),
    cancelledVoiceSeconds:Number((audioLedger.droppedCancelledVoiceSamples/16000).toFixed(3)),
    currentQueueChunks:autoQueue.length+(opening?.queue?.length||0),
    subtitleLedger:typeof getSubtitleLedger==='function'?getSubtitleLedger():null
  }
}
function preferences(saved={}){
 const {bilingual=true,locked=false,size=32,dual=false,images=false,mtProfile='fast',lang='auto',voiceLang,x,y}=saved||{}
 const rawLang=(typeof voiceLang==='string'&&voiceLang)?voiceLang:(typeof lang==='string'&&lang?lang:'auto')
 const resolvedLang=normalizeVoiceLang(rawLang)
 return {page:true,chat:true,images:!!images,autoVoice:false,focus:true,model:'turbo',lang:resolvedLang,voiceLang:resolvedLang,source:'auto',ocrLang:'auto',bilingual,locked,size,dual,mtProfile:mtProfile==='quality'?'quality':'fast',x,y}
}
function normalizeVoiceLang(raw){
 const s=String(raw||'auto').trim().split(/[-_]/)[0].toLowerCase()
 return (s&&s!=='auto'&&(/^[a-z]{2}$/.test(s)||s==='yue'))?s:'auto'
}
let preparing=null,opening=null,pendingAutoStart=null,activeStartOwner=null
let voiceLaunchSeq=0,activeLaunchToken=null,deferredAutoPrepare=null
let deferredResumeSeq=0,pendingDeferredResume=null
function cancelPendingDeferred(tabId){
 if(deferredAutoPrepare&&(tabId===undefined||deferredAutoPrepare.tabId===tabId)){
   deferredAutoPrepare.cancelled=true;deferredAutoPrepare=null
 }
 if(pendingDeferredResume&&(tabId===undefined||pendingDeferredResume.tabId===tabId)){
   pendingDeferredResume.cancelled=true;pendingDeferredResume=null
 }
}
function cancelManualStart(tabId){
 if(activeStartOwner?.kind==='manual'&&(tabId===undefined||activeStartOwner.tabId===tabId))activeStartOwner.cancelled=true
 cancelPendingDeferred(tabId)
}
let autoId=null,manualSession='',autoQueue=[],autoBusy=false,starting=false
let mediaReady=false,modelReady=false
let sampled='',matches=0,reuse=0,activeVoiceLangOverride=null
let creating, host=null, tab, voiceFrameId=0, voiceDocId='', voiceMediaSessionId='', voiceArbToken=0, voiceArbInstanceId='', last='', deadline, cold=true, ct2LoadingShown=false, voiceSeq=0, mode='normal'
function sendVoiceStatus(id,payload,onlyFrameId){
 if(!id)return
 if(typeof onlyFrameId==='number'&&onlyFrameId>=0){
   chrome.tabs.sendMessage(id,payload,{frameId:onlyFrameId}).catch(()=>{})
   return
 }
 chrome.tabs.sendMessage(id,payload,{frameId:0}).catch(()=>{})
 if(voiceFrameId>0)chrome.tabs.sendMessage(id,payload,{frameId:voiceFrameId}).catch(()=>{})
}
const key='liveTab'
function labVoiceOptions(){
 return {
   asrBackend:globalThis.dragonLabFlag?.('asrBackend')||'auto',
   useSileroVad:globalThis.dragonLabFlag?.('useSileroVad')!==false,
   vadThreshold:Number(globalThis.dragonLabFlag?.('vadThreshold')??0.42),
   vadMinSilenceMs:Number(globalThis.dragonLabFlag?.('vadMinSilenceMs')??500),
   vadSpeechPadMs:Number(globalThis.dragonLabFlag?.('vadSpeechPadMs')??320),
   rollingPrompt:globalThis.dragonLabFlag?.('rollingPrompt')!==false,
   langLock:globalThis.dragonLabFlag?.('langLock')!==false,
   incrementalPreview:globalThis.dragonLabFlag?.('incrementalPreview')===true,
   streamingPrefix:globalThis.dragonLabFlag?.('streamingPrefix')!==false,
   streamingMode:globalThis.dragonLabFlag?.('streamingMode')||'single_preview',
   streamingStepMs:Number(globalThis.dragonLabFlag?.('streamingStepMs')||950),
   streamingMinSpeechMs:Number(globalThis.dragonLabFlag?.('streamingMinSpeechMs')||950),
   streamingMaxPartials:Number(globalThis.dragonLabFlag?.('streamingMaxPartials')??1)
 }
}
let hostEpoch=-1,awaitingResetEpoch=false,resetEpochFloor=-1
function resetEpochTracking(){
 hostEpoch=-1;awaitingResetEpoch=false;resetEpochFloor=-1
}
function trimQueueToFreshTail(queue,keepMs=PCM_RESUME_KEEP_MS,phase='resume'){
 if(!Array.isArray(queue)||!queue.length)return 0
 let keptMs=0,keepFrom=queue.length
 for(let i=queue.length-1;i>=0;i--){
   const itemMs=(chunkSamples(queue[i])/16000)*1000
   if(keepFrom<queue.length&&keptMs+itemMs>keepMs)break
   keptMs+=itemMs
   keepFrom=i
 }
 if(keepFrom<=0)return 0
 const dropped=queue.splice(0,keepFrom)
 for(const item of dropped)recordAudioDrop(item,phase,'expired')
 updateAudioBacklog(queue.length)
 return dropped.length
}
function activeSessionId(){return autoId||manualSession||''}
function resetHostSession(port,reason='reset'){
 lastStablePrefix=''
 sampled='';matches=0;reuse=0
 if(hostEpoch>=0){resetEpochFloor=hostEpoch;awaitingResetEpoch=true}
 else{resetEpochFloor=-1;awaitingResetEpoch=false}
 if(!port)return
 try{port.postMessage({op:'resetSession',session:activeSessionId(),reason})}catch{}
}
function snapshotVoiceIdentity(port){
 const curTab=tab, curSession=activeSessionId()
 const curFrame=voiceFrameId||0, curDoc=voiceDocId||'', curMs=voiceMediaSessionId||''
 const curTok=parseStrictPosInt(voiceArbToken), curInst=voiceArbInstanceId||''
 const isAuto=!!autoId
 const targetPort=port||host
 return Object.freeze({
   tabId:curTab,
   session:curSession,
   voiceSessionId:curSession||undefined,
   port:targetPort,
   mediaSessionId:curMs||undefined,
   sourceFrameId:curFrame,
   documentId:curDoc||undefined,
   arbToken:curTok>0?curTok:undefined,
   arbInstanceId:curInst||undefined,
   isStillValid:()=>{
     if(!curTab||tab!==curTab||!host||host!==targetPort)return false
     if(curSession&&activeSessionId()!==curSession)return false
     if(isAuto&&(curTok>0||curInst||mediaArbitrator.has(curTab))){
       return isStrictArbitratedWinner(curTab,curFrame,curDoc||'doc0',curMs||'default',curTok>0?curTok:undefined,curInst||undefined)
     }
     return true
   }
 })
}
function show(text,original,notice=false,meta=null){
 if(!tab)return Promise.resolve({delivered:false,reason:'no_tab'})
 if(typeof meta?.isStillValid==='function'&&!meta.isStillValid())return Promise.resolve({delivered:false,reason:'stale_winner'})
 const id=tab
 if(!notice&&text){
   const baseMeta=(meta&&typeof meta==='object')?{...meta}:{}
   if(!baseMeta.arbToken&&!baseMeta.mediaSessionId&&!baseMeta.voiceSessionId&&(voiceArbToken>0||voiceMediaSessionId||voiceArbInstanceId||activeSessionId())){
     const snap=snapshotVoiceIdentity(host)
     baseMeta.voiceSessionId=baseMeta.voiceSessionId||snap.voiceSessionId
     baseMeta.mediaSessionId=baseMeta.mediaSessionId||snap.mediaSessionId
     baseMeta.sourceFrameId=Number.isFinite(baseMeta.sourceFrameId)?baseMeta.sourceFrameId:snap.sourceFrameId
     baseMeta.documentId=baseMeta.documentId||snap.documentId
     baseMeta.arbToken=baseMeta.arbToken||snap.arbToken
     baseMeta.arbInstanceId=baseMeta.arbInstanceId||snap.arbInstanceId
     baseMeta.isStillValid=baseMeta.isStillValid||snap.isStillValid
   }
   if(typeof baseMeta.isStillValid==='function'&&!baseMeta.isStillValid())return Promise.resolve({delivered:false,reason:'stale_winner'})
   // W13-02 / W14-03: only emit legacy {op:'desktop'} clear signal when standalone desktop mode is explicitly enabled,
   // attaching valid session/arbitration identity without synthesizing invalid arbToken:0 / blank arbInstanceId pairs.
   if(globalThis.dragonLabFlag?.('preferBrowserInPageLyrics')===false){
     const deskPayload={
       op:'desktop',
       voiceSessionId:typeof baseMeta.voiceSessionId==='string'?baseMeta.voiceSessionId:(activeSessionId()||''),
       mediaSessionId:baseMeta.mediaSessionId||'',
       sourceFrameId:Number.isFinite(baseMeta.sourceFrameId)?baseMeta.sourceFrameId:0,
       sourceDocId:baseMeta.documentId||''
     }
     const dTok=parseStrictPosInt(baseMeta.arbToken)
     const dInst=(typeof baseMeta.arbInstanceId==='string')?baseMeta.arbInstanceId.trim():''
     if(dTok>0&&dInst){deskPayload.arbToken=dTok;deskPayload.arbInstanceId=dInst}
     chrome.tabs.sendMessage(id,deskPayload,{frameId:0}).catch(()=>{})
   }
   return lyrics(id,text,original,false,false,baseMeta).catch(()=>({delivered:false,reason:'lyrics_error'}))
 }
 const extra=(meta&&typeof meta==='object')?{isPreview:!!meta.isPreview,utteranceKey:meta.utteranceKey||undefined,holdMs:Number.isFinite(meta.holdMs)?meta.holdMs:undefined}:{}
 return chrome.tabs.sendMessage(id,{op:'subtitle',text,original,notice,...extra},{frameId:0})
   .then(ack=>({delivered:ack?.displayed===true,reason:ack?.reason||(ack?.displayed===true?'displayed':'unconfirmed')}))
   .catch(()=>{
     if(tab===id){
       return connect(id)
         .then(()=>chrome.tabs.sendMessage(id,{op:'subtitle',text,original,notice,...extra},{frameId:0}))
         .then(ack=>({delivered:ack?.displayed===true,reason:ack?.reason||(ack?.displayed===true?'displayed':'unconfirmed')}))
         .catch(()=>{stop('页面不允许显示字幕');return {delivered:false,reason:'send_failed'}})
     }
     return {delivered:false,reason:'send_failed'}
   })
}
async function engine(){
 if(creating)return creating
 if(!(await chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT']})).length){
   creating??=chrome.offscreen.createDocument({url:'engine.html',reasons:['USER_MEDIA','WORKERS'],justification:'处理标签页音频和本地语言模型数据'}).finally(()=>creating=null)
 }
 if(creating)await creating
}
async function call(m,beforeSend){
 await engine()
 if(typeof beforeSend==='function'&&!beforeSend())return {cancelled:true,error:'启动已取消'}
 return chrome.runtime.sendMessage({...m,dest:'engine'})
}
let parked=null
const discardedAudio=new WeakSet()
const discardedAudioMeta=new WeakMap()
function releaseParked(){
 if(!parked)return
 const item=parked;parked=null
 clearTimeout(item.timer);item.port.disconnect()
}
function stop(reason='',pause=false,explicit=false,keepArbitration=false){
 const release=host&&!autoId&&!explicit
 const retain=pause&&autoId&&host&&modelReady&&!(autoBusy&&discardedAudio.has(host))
 const old=host, id=tab, oldSession=activeSessionId()
 const oldLaunchSeq=(typeof activeLaunchToken!=='undefined'&&activeLaunchToken?.seq)||0
 if(retain&&autoBusy){
   discardedAudio.add(host)
   if(typeof discardedAudioMeta!=='undefined')discardedAudioMeta.set(host,{kind:'paused',session:oldSession,launchSeq:oldLaunchSeq})
 }
 const oldFrame=voiceFrameId, oldDoc=voiceDocId, oldMs=voiceMediaSessionId, oldTok=voiceArbToken, oldInst=voiceArbInstanceId
 activeLaunchToken=null
 if(!keepArbitration&&id&&typeof cancelPendingDeferred==='function')cancelPendingDeferred(id)
 if(old&&oldSession)resetHostSession(old,pause?'pause':'stop')
 for(const qItem of autoQueue)recordAudioDrop(qItem,modelReady?'steady':'startup','cancelled')
 autoId=null;manualSession='';autoQueue=[];autoBusy=false;lastStablePrefix='';ct2LoadingShown=false
 sampled='';matches=0;reuse=0;activeVoiceLangOverride=null
 resetEpochTracking()
 updateAudioBacklog(0)
 clearTimeout(deadline);clearCues();endDesk()
 host=null;tab=null;last=reason
 if(retain){
   releaseParked()
   parked={id,port:old,ready:true,timer:setTimeout(releaseParked,30000)}
 }else old?.disconnect()
 chrome.storage.session.remove(key)
 chrome.runtime.sendMessage({dest:'engine',op:'end'}).catch(()=>{})
 if(release&&id)chrome.tabs.sendMessage(id,{op:'holdVoice',hold:false}).catch(()=>{})
 if(id){
   if(reason==='captions_active'){
     sendVoiceStatus(id,{op:'voiceStatus',state:'captions_active',temporary:true,reason:'captions_active',message:'原生字幕接管中'})
   }else if(reason==='switched_media_winner'){
     // W12-02: internal media-winner takeover MUST NOT emit a plain subtitle or generic fault voiceStatus.
     // Top-frame captions are revoked exclusively by subtitleRevoke; notify ONLY the superseded voice frame.
     sendVoiceStatus(id,{
       op:'voiceStatus',
       state:'arbitration_revoked',
       temporary:true,
       reason:'switched_media_winner',
       mediaSessionId:oldMs||'',
       sourceFrameId:oldFrame||0,
       sourceDocId:oldDoc||'',
       arbToken:oldTok||0,
       arbInstanceId:oldInst||'',
       message:'已切换到新播放视频'
     },oldFrame||0)
   }else{
     // W14-03: normal voice stop carries captured session/arbitration identity so late stops never clear a newer winner.
     const stopPayload={op:'subtitle',text:reason,voiceStop:true}
     if(oldSession)stopPayload.voiceSessionId=oldSession
     if(oldMs){
       stopPayload.mediaSessionId=oldMs
       stopPayload.sourceFrameId=oldFrame||0
       stopPayload.sourceDocId=oldDoc||''
     }
     const sTok=parseStrictPosInt(oldTok)
     const sInst=(typeof oldInst==='string')?oldInst.trim():''
     if(sTok>0&&sInst){
       stopPayload.arbToken=sTok
       stopPayload.arbInstanceId=sInst
     }
     chrome.tabs.sendMessage(id,stopPayload,{frameId:0}).catch(()=>{})
     const statusPayload={op:'voiceStatus',state:pause?'paused':'stopped',message:reason||(pause?'已暂停':'已停止')}
     if(oldSession)statusPayload.voiceSessionId=oldSession
     if(oldMs)statusPayload.mediaSessionId=oldMs
     if(sTok>0&&sInst){statusPayload.arbToken=sTok;statusPayload.arbInstanceId=sInst}
     sendVoiceStatus(id,statusPayload)
   }
 }
 voiceFrameId=0;voiceDocId='';voiceMediaSessionId='';voiceArbToken=0;voiceArbInstanceId=''
 if(id&&!keepArbitration)releaseMediaArbitration(id)
 chrome.action.setBadgeText({text:(reason&&reason!=='captions_active'&&reason!=='switched_media_winner')?'!':''})
}
// P0-7 / P1-6: Cross-frame unique media arbitration keyed by tabId + frameId + documentId + mediaSessionId.
// Winner takeover explicitly revokes the old frame/session BEFORE accepting the new winner.
const mediaArbitrator=new Map()
let arbEpochSeq=0
// W17-01 / W17-04: monotonic per-tab document lifecycle epoch prevents cross-navigation caption delivery & stale arbitration.
const tabDocEpochs=new Map()
let docEpochSeq=0
function ensureTabDocEpoch(tabId){
 if(tabId==null)return 0
 let ep=tabDocEpochs.get(tabId)
 if(!ep){ep=++docEpochSeq;tabDocEpochs.set(tabId,ep)}
 return ep
}
function bumpTabDocEpoch(tabId){
 if(tabId==null)return 0
 const next=++docEpochSeq
 tabDocEpochs.set(tabId,next)
 return next
}
function isTabDocCurrent(tabId,expectedDocEpoch){
 if(tabId==null||!expectedDocEpoch)return false
 return tabDocEpochs.get(tabId)===expectedDocEpoch
}
function matchesExpectedArb(itemTok,itemInst,expectedArbToken,expectedArbInstanceId){
 if(expectedArbInstanceId!==undefined){
   if(typeof expectedArbInstanceId!=='string'||!expectedArbInstanceId||expectedArbInstanceId!==(itemInst||arbInstanceId))return false
 }
 if(expectedArbToken!==undefined){
   const expTok=parseStrictPosInt(expectedArbToken)
   if(expTok<=0)return false
   if(itemTok>0&&itemTok!==expTok)return false
 }
 return true
}
function resetTabLifecycle(tabId,opts={}){
 if(tabId==null)return
 if(opts.remove)tabDocEpochs.delete(tabId)
 else bumpTabDocEpoch(tabId)
 if(typeof cancelManualStart==='function')cancelManualStart(tabId)
 if(typeof cancelPendingAutoStartIfMatches==='function')cancelPendingAutoStartIfMatches(tabId,()=>true)
 if(typeof parked!=='undefined'&&parked?.id===tabId&&typeof releaseParked==='function')releaseParked()
 releaseMediaArbitration(tabId)
 if(opts.remove){
   if(typeof tab!=='undefined'&&tab===tabId&&typeof stop==='function')stop()
   if(typeof owner!=='undefined'&&owner===tabId&&typeof endDesk==='function')endDesk()
 }else{
   if(opts.dismissDesktop!==false&&typeof owner!=='undefined'&&owner===tabId&&typeof dismissView==='function')dismissView()
   if(opts.stopHost!==false&&typeof tab!=='undefined'&&tab===tabId&&typeof stop==='function')stop()
 }
}
// W10-08: unique per-Service-Worker-instance ID prevents token collisions across worker restarts.
const arbInstanceId=(typeof crypto!=='undefined'&&crypto?.randomUUID)?crypto.randomUUID():`${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
function parseStrictPosInt(raw){
 if(typeof raw==='number')return (Number.isSafeInteger(raw)&&raw>0)?raw:0
 if(typeof raw==='string'){
   const s=raw.trim()
   if(!/^\d+$/.test(s))return 0
   const n=Number(s)
   return (Number.isSafeInteger(n)&&n>0)?n:0
 }
 return 0
}
function matchesCandidateIdentity(tabId,frameId,docId,msId,tok,inst,cand){
 if(!cand)return false
 if((frameId||0)!==(cand.frameId||0))return false
 if(docId&&cand.docId&&docId!==cand.docId)return false
 if(msId&&cand.mediaSessionId&&msId!==cand.mediaSessionId)return false
 const cTok=parseStrictPosInt(cand.arbToken)
 const sTok=parseStrictPosInt(tok)
 if(cTok>0&&sTok>0&&cTok!==sTok)return false
 if(inst&&cand.arbInstanceId&&inst!==cand.arbInstanceId)return false
 return true
}
function cancelPendingAutoStartIfMatches(tabId,pred){
 const ctx=(typeof pendingAutoStart!=='undefined')?pendingAutoStart:null
 if(!ctx||ctx.tabId!==tabId)return false
 if(!pred(ctx))return false
 ctx.cancelled=true
 // W13-01 / W14-02: release pendingAutoStart & starting lock ONLY if owned by this ctx (never clobber a manual start).
 pendingAutoStart=null
 if(typeof activeStartOwner!=='undefined'){
   if(activeStartOwner===ctx){
     activeStartOwner=null
     if(typeof starting!=='undefined')starting=false
   }
 }else if(typeof starting!=='undefined'){
   starting=false
 }
 if(typeof preparing!=='undefined'&&preparing===ctx.session)preparing=null
 if(typeof opening!=='undefined'&&opening&&(opening.ctx===ctx||(!opening.ctx&&opening.id===tabId))){
   for(const qItem of (opening.queue||[]))recordAudioDrop(qItem,'startup','cancelled')
   opening=null
 }
 return true
}
function mediaKeyOf(tabId,frameId,docId,mediaSessionId){
 return `${tabId}:${frameId||0}:${docId||'doc0'}:${mediaSessionId||'default'}`
}
function scoreCandidate(c){
 if(!c||c.isAd||c.drmProtected)return -1
 if(!Number.isFinite(c.area)||c.area<16200)return -1
 return (c.playing?10000000:0)+(!c.muted?1000000:0)+Math.min(5000000,Math.round(c.area))
}
function shouldCandidateTakeOver(cand,cur){
 if(!cur)return true
 if(!!cand.playing!==!!cur.playing)return !!cand.playing
 if(!!cand.muted!==!!cur.muted)return !cand.muted
 return (Number(cand.area)||0)>(Number(cur.area)||0)*1.15
}
function revokePreviousWinner(tabId,oldKey,oldCand,newKey){
 if(!oldKey||oldKey===newKey)return
 if(typeof chrome!=='undefined'&&chrome.tabs?.sendMessage&&oldCand){
   const oldInst=oldCand.arbInstanceId||arbInstanceId
   try{chrome.tabs.sendMessage(tabId,{op:'revokeMedia',oldKey,newKey,mediaSessionId:oldCand.mediaSessionId||'',arbToken:oldCand.arbToken||0,arbInstanceId:oldInst},{frameId:oldCand.frameId||0}).catch(()=>{})}catch{}
   // W9-02 / W10-02: also notify top frame so any dragged/delayed or already-displayed caption from previous winner is discarded.
   try{
     chrome.tabs.sendMessage(tabId,{
       op:'subtitleRevoke',
       reason:'switched_media_winner',
       mediaSessionId:oldCand.mediaSessionId||'',
       sourceFrameId:oldCand.frameId||0,
       sourceDocId:oldCand.docId||'doc0',
       arbToken:oldCand.arbToken||0,
       arbInstanceId:oldInst
     },{frameId:0}).catch(()=>{})
   }catch{}
 }
 // W12-01: cancel any in-flight async automatic() start or deferred recovery belonging to the superseded winner.
 if(oldCand){
   cancelPendingAutoStartIfMatches(tabId,ctx=>matchesCandidateIdentity(tabId,ctx.frameId,ctx.docId,ctx.mediaSessionId,ctx.arbToken,ctx.arbInstanceId,oldCand))
   if(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&deferredAutoPrepare.tabId===tabId&&matchesCandidateIdentity(tabId,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId,deferredAutoPrepare.arbToken,deferredAutoPrepare.arbInstanceId,oldCand)){
     deferredAutoPrepare.cancelled=true;deferredAutoPrepare=null
   }
   if(typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume&&pendingDeferredResume.tabId===tabId&&matchesCandidateIdentity(tabId,pendingDeferredResume.dp.frameId,pendingDeferredResume.dp.docId,pendingDeferredResume.dp.mediaSessionId,pendingDeferredResume.dp.arbToken,pendingDeferredResume.dp.arbInstanceId,oldCand)){
     pendingDeferredResume.cancelled=true;pendingDeferredResume=null
   }
 }
 // W12-02: remove unconditional `||oldCand`; stop ONLY if active voice session strictly matches oldCand.
 if(typeof tab!=='undefined'&&tab===tabId&&typeof autoId!=='undefined'&&autoId&&oldCand&&typeof stop==='function'){
   const vFrame=(typeof voiceFrameId==='number')?voiceFrameId:0
   const vDoc=(typeof voiceDocId==='string')?voiceDocId:''
   const vMs=(typeof voiceMediaSessionId==='string')?voiceMediaSessionId:''
   const vTok=(typeof voiceArbToken==='number')?voiceArbToken:0
   const vInst=(typeof voiceArbInstanceId==='string')?voiceArbInstanceId:''
   if(matchesCandidateIdentity(tabId,vFrame,vDoc,vMs,vTok,vInst,oldCand)){
     stop('switched_media_winner',false,false,true)
   }
 }
}
function arbitrateMediaCandidate(m,s){
 const tabId=s.tab?.id
 if(tabId==null)return {winner:false,reason:'no_tab'}
 const frameId=s.frameId||0
 const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
 const mediaSessionId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
 const key=mediaKeyOf(tabId,frameId,docId,mediaSessionId)
 const now=Date.now()
 let state=mediaArbitrator.get(tabId)
 if(!state){state={activeKey:'',activeAt:0,activeArbToken:0,activeWinner:null,activeVoiceSession:'',candidates:new Map()};mediaArbitrator.set(tabId,state)}
 for(const [k,v] of state.candidates)if(now-v.updatedAt>10000)state.candidates.delete(k)
 const prevEntry=state.candidates.get(key)
 const score=scoreCandidate(m)
 const entry={frameId,docId,mediaSessionId,score,playing:!!m.playing,muted:!!m.muted,drmProtected:!!m.drmProtected,isAd:!!m.isAd,area:Number(m.area)||0,updatedAt:now,arbToken:state.activeKey===key?(state.activeArbToken||prevEntry?.arbToken||0):(prevEntry?.arbToken||0),arbInstanceId}
 state.candidates.set(key,entry)
 if(m.drmProtected||m.isAd||score<0||!entry.playing){
   if(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&deferredAutoPrepare.tabId===tabId&&mediaKeyOf(tabId,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId)===key){
     deferredAutoPrepare.cancelled=true;deferredAutoPrepare=null
   }
   if(typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume&&pendingDeferredResume.tabId===tabId&&mediaKeyOf(tabId,pendingDeferredResume.dp.frameId,pendingDeferredResume.dp.docId,pendingDeferredResume.dp.mediaSessionId)===key){
     pendingDeferredResume.cancelled=true;pendingDeferredResume=null
   }
   if(typeof cancelPendingAutoStartIfMatches==='function'){
     cancelPendingAutoStartIfMatches(tabId,ctx=>!!(ctx.deferredOrigin||ctx.requireArb)&&mediaKeyOf(tabId,ctx.frameId,ctx.docId,ctx.mediaSessionId)===key)
   }
 }
 if(m.drmProtected||m.isAd||score<0){
   if(state.activeKey===key){
     state.activeKey='';state.activeAt=0;state.activeArbToken=0;state.activeWinner=null;state.activeVoiceSession=''
   }
   if(m.drmProtected)return {winner:false,reason:'drm_protected'}
   if(m.isAd)return {winner:false,reason:'ad_playing'}
   return {winner:false,reason:'ineligible'}
 }
 const cur=state.activeKey?state.candidates.get(state.activeKey):null
 const curFresh=cur&&(now-cur.updatedAt<6000)&&cur.playing&&!cur.isAd&&!cur.drmProtected
 if(state.activeKey===key){
   state.activeAt=now
   if(!state.activeArbToken)state.activeArbToken=++arbEpochSeq
   entry.arbToken=state.activeArbToken
   state.activeWinner={key,frameId,docId,mediaSessionId,arbToken:state.activeArbToken,arbInstanceId}
   return {winner:true,key,arbToken:state.activeArbToken,arbInstanceId}
 }
 if(!curFresh||shouldCandidateTakeOver(m,cur)){
   const prevKey=state.activeKey
   // W10-02: preserve independent activeWinner snapshot so candidate eviction (>10s) NEVER drops revocation.
   const prevCand=state.activeWinner
     ?{...state.activeWinner}
     :(cur?{...cur,arbToken:cur.arbToken||state.activeArbToken||0,arbInstanceId:cur.arbInstanceId||arbInstanceId}:null)
   const nextTok=++arbEpochSeq
   state.activeKey=key;state.activeAt=now;state.activeArbToken=nextTok;state.activeVoiceSession=''
   entry.arbToken=nextTok
   state.activeWinner={key,frameId,docId,mediaSessionId,arbToken:nextTok,arbInstanceId}
   if(prevKey&&prevKey!==key)revokePreviousWinner(tabId,prevKey,prevCand,key)
   return {winner:true,key,arbToken:nextTok,arbInstanceId,revokedKey:prevKey||''}
 }
 return {winner:false,reason:'active_elsewhere',activeKey:state.activeKey}
}
function isArbitratedWinner(tabId,frameId,docId,mediaSessionId){
 const state=mediaArbitrator.get(tabId)
 if(!state||!state.activeKey)return true
 return state.activeKey===mediaKeyOf(tabId,frameId,docId,mediaSessionId)
}
function isStrictArbitratedWinner(tabId,frameId,docId,mediaSessionId,expectedArbToken,expectedArbInstanceId){
 const state=mediaArbitrator.get(tabId)
 if(!state||!state.activeKey)return false
 if(state.activeKey!==mediaKeyOf(tabId,frameId,docId,mediaSessionId))return false
 if(expectedArbInstanceId!==undefined){
   if(typeof expectedArbInstanceId!=='string'||!expectedArbInstanceId||expectedArbInstanceId!==arbInstanceId)return false
 }
 if(expectedArbToken!==undefined){
   const tok=parseStrictPosInt(expectedArbToken)
   if(tok<=0)return false
   if(state.activeArbToken!==tok)return false
 }
 return true
}
function isEligibleFreshWinner(tabId,frameId,docId,mediaSessionId,expectedArbToken,expectedArbInstanceId){
 if(!isStrictArbitratedWinner(tabId,frameId,docId,mediaSessionId,expectedArbToken,expectedArbInstanceId))return false
 const state=mediaArbitrator.get(tabId)
 const key=mediaKeyOf(tabId,frameId,docId,mediaSessionId)
 const cand=state?.candidates?.get(key)
 if(!cand)return false
 if(Date.now()-cand.updatedAt>=6000)return false
 if(!cand.playing||cand.isAd||cand.drmProtected||cand.score<0)return false
 return true
}
function isFreshCaptionWinner(tabId,frameId,docId,mediaSessionId,expectedArbToken,expectedArbInstanceId){
 if(!isStrictArbitratedWinner(tabId,frameId,docId,mediaSessionId,expectedArbToken,expectedArbInstanceId))return false
 const state=mediaArbitrator.get(tabId)
 const key=mediaKeyOf(tabId,frameId,docId,mediaSessionId)
 const cand=state?.candidates?.get(key)
 if(!cand)return false
 if(Date.now()-cand.updatedAt>=6000)return false
 if(cand.isAd||cand.drmProtected||cand.score<0)return false
 return true
}
function releaseMediaArbitration(tabId,onlyKey,expectedArbToken,expectedArbInstanceId){
 if(!onlyKey){
   if(typeof cancelPendingDeferred==='function')cancelPendingDeferred(tabId)
   mediaArbitrator.delete(tabId);return
 }
 // W17-04: validate expected arbitration identity BEFORE cancelling deferred entries or deleting state so stale receipts never clobber a newer generation.
 if(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&deferredAutoPrepare.tabId===tabId&&mediaKeyOf(tabId,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId)===onlyKey){
   if(matchesExpectedArb(deferredAutoPrepare.arbToken,deferredAutoPrepare.arbInstanceId,expectedArbToken,expectedArbInstanceId)){
     deferredAutoPrepare.cancelled=true;deferredAutoPrepare=null
   }
 }
 if(typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume&&pendingDeferredResume.tabId===tabId&&mediaKeyOf(tabId,pendingDeferredResume.dp.frameId,pendingDeferredResume.dp.docId,pendingDeferredResume.dp.mediaSessionId)===onlyKey){
   if(matchesExpectedArb(pendingDeferredResume.dp.arbToken,pendingDeferredResume.dp.arbInstanceId,expectedArbToken,expectedArbInstanceId)){
     pendingDeferredResume.cancelled=true;pendingDeferredResume=null
   }
 }
 const state=mediaArbitrator.get(tabId)
 if(!state)return
 if(state.activeKey===onlyKey){
   if(!matchesExpectedArb(state.activeArbToken,arbInstanceId,expectedArbToken,expectedArbInstanceId))return
   state.candidates.delete(onlyKey)
   state.activeKey='';state.activeAt=0;state.activeArbToken=0;state.activeWinner=null;state.activeVoiceSession=''
   return
 }
 const cand=state.candidates.get(onlyKey)
 if(cand&&!matchesExpectedArb(cand.arbToken||0,cand.arbInstanceId||arbInstanceId,expectedArbToken,expectedArbInstanceId))return
 state.candidates.delete(onlyKey)
}
try{chrome.tabs.onRemoved?.addListener(tid=>{tabDocEpochs.delete(tid);mediaArbitrator.delete(tid)})}catch{}
async function connect(id){
 const ping=()=>chrome.tabs.sendMessage(id,{op:'check'},{frameId:0}).catch(()=>null)
 if((await ping())?.ready)return
 await chrome.scripting.executeScript({target:{tabId:id},files:['lab-flags.js','phrases.js','vendor/social-zh.js','ui-labels.js','entity-guard.js','disambig.js','content.js','images.js','auto.js']})
 if(!(await ping())?.ready)throw Error('此页面不允许加载字幕，请检查网站访问权限')
}
// Warm the first decoder run with one second of zeros, never with captured audio.
// The port is serial. Ignore the synthetic reply even if playback starts meanwhile.
function primeDecoder(port){
 if(parked?.port!==port||!parked.ready||host||starting||discardedAudio.has(port))return
 discardedAudio.add(port)
 if(typeof discardedAudioMeta!=='undefined')discardedAudioMeta.set(port,{kind:'prime',session:'',launchSeq:0})
 try{port.postMessage({mode:'normal',lang:'en',audio:'A'.repeat(42667)+'='})}
 catch{discardedAudio.delete(port);if(typeof discardedAudioMeta!=='undefined')discardedAudioMeta.delete(port);releaseParked()}
}
function watchSpeech(port,detectLanguage){
   port.onDisconnect.addListener(()=>{let e=chrome.runtime.lastError;if(parked?.port===port){clearTimeout(parked.timer);parked=null}if(host===port)stop(e?.message||'助手已退出')})
   port.onMessage.addListener(async r=>{
     // The native host processes chunks serially. A final reply may cross pause/resume.
     if(discardedAudio.delete(port)){
       const dMeta=(typeof discardedAudioMeta!=='undefined')?discardedAudioMeta.get(port):null
       if(typeof discardedAudioMeta!=='undefined')discardedAudioMeta.delete(port)
       if(r.error){
         if(parked?.port===port){
           releaseParked()
         }else if(activeLaunchToken&&host===port){
           // W16-01: a discarded prime/paused reply with empty or mismatched session MUST NOT kill a new winner reusing the port.
           const curSess=activeSessionId()
           const hasRespSess=Object.prototype.hasOwnProperty.call(r,'session')
           const respSess=(typeof r.session==='string')?r.session.trim():''
           const isPrimeDiscard=dMeta?.kind==='prime'
           const isFatalPortErr=(r.fatal===true)||(!isPrimeDiscard&&!hasRespSess)
           const isCurrentSessErr=!!(hasRespSess&&curSess&&respSess===curSess)
           if(isFatalPortErr||isCurrentSessErr)stop(r.error)
         }
       }
       return
     }
     if(parked?.port===port){
       if(r.error)releaseParked()
       else if(r.ready&&!parked.ready){
         parked.ready=true
         setTimeout(()=>primeDecoder(port),100)
       }
       return
     }
     if(host!==port)return
     // W16-01: strict session guard for both results AND request-scoped errors (including empty-session prime errors).
     const curSess=activeSessionId()
     const hasRespSess=Object.prototype.hasOwnProperty.call(r,'session')
     const respSess=(typeof r.session==='string')?r.session.trim():''
     const allowEmptyReady=!!(r.ready&&!r.error&&!respSess&&!modelReady)
     if(curSess&&hasRespSess&&respSess!==curSess&&!allowEmptyReady){
       if(r.error||r.text||r.is_preview||r.queued||r.resetAck)audioLedger.asrStaleDropped++
       return
     }
     if(r.text&&r.lang&&detectLanguage&&reuse===0){
       const detSub=String(r.lang||'').trim().split(/[-_]/)[0].toLowerCase()
       const normDet=(detSub&&detSub!=='auto'&&(/^[a-z]{2}$/.test(detSub)||detSub==='yue'))?detSub:''
       if(normDet){
         matches=normDet===sampled?matches+1:1
         sampled=normDet
         if(matches>=2)reuse=4
       }
     }
     if(r.asr_status){
       const isLoadingCt2=r.asr_status==='loading_ct2'
       const statusMsg=String(r.message||(isLoadingCt2?'正在加载高精度语音模型…':'已切回轻量语音模型'))
       ct2LoadingShown=isLoadingCt2
       last=statusMsg
       if(tab)sendVoiceStatus(tab,{op:'voiceStatus',state:isLoadingCt2?'connecting':'listening',message:statusMsg})
       return
     }
     clearTimeout(deadline)
     if(r.error)return stop(r.error)
     if(r.ready){
       ct2LoadingShown=false
       last='模型已就绪，等待语音'
       chrome.action.setBadgeText({text:'ON'})
       if(tab)sendVoiceStatus(tab,{op:'voiceStatus',state:'listening',message:'听译中'})
     }
     modelReady=true;if(autoId){autoBusy=false;flushAuto()}else if(mediaReady)chrome.runtime.sendMessage({dest:'engine',op:'next'}).catch(()=>{})
     if(r.ready)return
     if(r.resetAck){
       if(Number.isInteger(r.epoch)&&r.epoch>=0){
         if(r.epoch>hostEpoch)hostEpoch=r.epoch
         resetEpochFloor=r.epoch
         awaitingResetEpoch=false
       }
       return
     }
     if(r.queued)return
     const respEpoch=(Number.isInteger(r.epoch)&&r.epoch>=0)?r.epoch:null
     if(respEpoch!==null){
       if((awaitingResetEpoch&&resetEpochFloor>=0&&respEpoch<=resetEpochFloor)||(hostEpoch>=0&&respEpoch<hostEpoch)){
         audioLedger.asrStaleDropped++
         return
       }
       if(awaitingResetEpoch&&respEpoch>resetEpochFloor)awaitingResetEpoch=false
       if(respEpoch>hostEpoch)hostEpoch=respEpoch
     }
     const asrReceivedAt=Date.now()
     if(r.is_preview){
       if(ct2LoadingShown){ct2LoadingShown=false;if(tab)sendVoiceStatus(tab,{op:'voiceStatus',state:'listening',message:'听译中'})}
       const prefix=typeof r.stable_prefix==='string'?r.stable_prefix.trim():''
       if(prefix&&prefix!==lastStablePrefix&&prefix.length>=4){
         lastStablePrefix=prefix
         cold=false;last='流式预览中'
         enqueueSpeech(prefix,r.lang,port,{traceId:r.traceId||'',epoch:respEpoch??undefined,receivedAt:asrReceivedAt,asrTotalWallMs:r.asr_total_wall_ms,vadEmitMs:r.vad_emit_ms,asrMs:r.asr_ms,emotion:r.emotion||'',sampleStart:r.sample_start,sampleEnd:r.sample_end,seqStart:r.seq_start,seqEnd:r.seq_end,utteranceId:r.utterance_id,previewRev:r.preview_rev,onsetToFirstCharMs:r.onset_to_first_char_ms,asrEngine:r.asr_engine||'',autoFallbackCt2:!!r.auto_fallback_ct2,isPreview:true,voiceIdentity:snapshotVoiceIdentity(port)})
       }
       return
     }
     lastStablePrefix=''
     if(ct2LoadingShown){ct2LoadingShown=false;if(tab)sendVoiceStatus(tab,{op:'voiceStatus',state:'listening',message:'听译中'})}
     cold=false;last=r.text?'听译中':'等待清晰人声'
     if(!r.text||/^(um+|uh+|hmm+)[.!… ]*$/i.test(r.text))return
     audioLedger.asrResultsReceived++
     enqueueSpeech(r.text,r.lang,port,{traceId:r.traceId||'',epoch:respEpoch??undefined,receivedAt:asrReceivedAt,asrTotalWallMs:r.asr_total_wall_ms,vadEmitMs:r.vad_emit_ms,asrMs:r.asr_ms,emotion:r.emotion||'',sampleStart:r.sample_start,sampleEnd:r.sample_end,seqStart:r.seq_start,seqEnd:r.seq_end,utteranceId:r.utterance_id,previewRevs:r.preview_revs,onsetToFirstCharMs:r.onset_to_first_char_ms,speechEndToFinalMs:r.speech_end_to_final_ms,asrEngine:r.asr_engine||'',autoFallbackCt2:!!r.auto_fallback_ct2,voiceIdentity:snapshotVoiceIdentity(port)})
   })
}
let lastStablePrefix=''
async function warmVideo(id){
 if(host||starting||parked||!await foreground(id,viewEpoch))return
 if(host||starting||parked)return
 const port=chrome.runtime.connectNative('local.dragon.lab')
 parked={id,port,ready:false,timer:setTimeout(releaseParked,30000)}
 watchSpeech(port,true)
 try{port.postMessage({model:'turbo'})}catch{releaseParked();return}
 ensureLive()
 await engine()
}
// Popup focus changes can invalidate desktop cues without changing the selected tab.
async function manualTarget(id,expected){
 const t=await chrome.tabs.get(id)
 if(!/^https?:/.test(t.url))throw Error('此页面不支持听译')
 if(!t.active||t.windowId!==expected.windowId||t.url!==expected.url||t.pendingUrl&&t.pendingUrl!==t.url)
   throw Error('标签页已切换或正在跳转，请在目标页重新点开灵译')
 const w=await chrome.windows.get(t.windowId)
 if(w.state==='minimized')throw Error('请先还原视频窗口')
 if(!w.focused&&(await chrome.windows.getLastFocused()).id!==t.windowId)
   throw Error('请切回播放视频的 Chrome 窗口')
 if(t.mutedInfo?.muted)throw Error('请先取消标签页静音')
}
async function start(m){
 // W14-01: verify start validity BEFORE mutating ANY shared state (mediaReady/modelReady/mode/resetSpeech/clearCues/host).
 const checkValid=()=>{if(typeof m.isStillValid==='function'&&!m.isStillValid())throw Error('启动已取消')}
 checkValid()
 if(host)throw Error('请先停止正在翻译的直播')
 const epoch=viewEpoch
 await connect(m.id)
 checkValid()
 if(host)throw Error('请先停止正在翻译的直播')
 const stream=m.auto?null:m.stream
 if(m.manual)await manualTarget(m.id,m.manual)
 else if(!await foreground(m.id,epoch))throw Error('请在当前视频页开启听译')
 checkValid()
 if(host)throw Error('请先停止正在翻译的直播')
 mediaReady=modelReady=false
 sampled='';matches=reuse=0;activeVoiceLangOverride=null
 mode=m.focus?'focus':'normal';resetSpeech();clearCues()
 cold=true;ct2LoadingShown=false;tab=m.id;voiceFrameId=Number(m.frameId||0);voiceDocId=typeof m.docId==='string'?m.docId:'';voiceMediaSessionId=typeof m.mediaSessionId==='string'?m.mediaSessionId:'';voiceArbToken=parseStrictPosInt(m.arbToken);voiceArbInstanceId=typeof m.arbInstanceId==='string'?m.arbInstanceId:'';last='正在加载语音模型'
 autoId=m.auto||null
 manualSession=autoId?'':(m.session||('manual-'+Date.now()+'-'+Math.random().toString(36).slice(2,8)))
 const myTab=tab, mySession=manualSession
 const resume=parked&&m.auto&&parked.id===m.id&&m.model==='turbo'
 if(!resume)releaseParked()
 const port=host=resume?parked.port:chrome.runtime.connectNative('local.dragon.lab')
 const launchToken={seq:++voiceLaunchSeq,tabId:myTab,session:activeSessionId(),port}
 activeLaunchToken=launchToken
 const isCurrentLaunch=()=>activeLaunchToken===launchToken&&host===port&&(typeof m.isStillValid!=='function'||m.isStillValid())
 if(typeof m.isStillValid==='function'&&!m.isStillValid()){
   if(activeLaunchToken===launchToken&&host===port)stop('switched_media_winner',false,false,true)
   else if(!resume)try{port.disconnect()}catch{}
   throw Error('启动已取消')
 }
 if(resume){
   modelReady=parked.ready
   clearTimeout(parked.timer);parked=null
   if(typeof flushLiveSync==='function')flushLiveSync({resetSamples:true})
   trimQueueToFreshTail(autoQueue,PCM_RESUME_KEEP_MS,'resume')
   resetHostSession(port,'resume')
   if(modelReady){
     cold=false;last='模型已就绪，等待语音'
     chrome.action.setBadgeText({text:'ON'})
     sendVoiceStatus(m.id,{op:'voiceStatus',state:'listening',message:'听译中'})
   }else{
     sendVoiceStatus(m.id,{op:'voiceStatus',state:'connecting',message:'连接中…'})
   }
 }else{
   watchSpeech(port,m.lang==='auto')
 }
 try{
   if(!modelReady)deadline=setTimeout(()=>{if(activeLaunchToken===launchToken&&host===port)stop('语音助手启动超时')},60000)
   if(!resume)port.postMessage({model:m.model||'turbo',session:activeSessionId(),...labVoiceOptions()})
   if(typeof setLiveMtProfile==='function')setLiveMtProfile('fast')
   // 启动听译无论任何语种一律预热翻译模型
   ensureLive()
   await chrome.storage.session.set({[key]:myTab})
   if(!isCurrentLaunch()){
     if(activeLaunchToken===launchToken&&host===port){
       if(m.auto){
         stop('启动已取消',false,false,true)
       }else{
         stop('启动已取消')
       }
     }
     throw Error('启动已取消')
   }
   if(m.auto)return {ok:true}
   const result=await call({op:'begin',stream,lang:m.lang,session:mySession,streamPcm:labVoiceOptions().useSileroVad},isCurrentLaunch)
   if(result?.cancelled){
     if(activeLaunchToken===launchToken&&host===port)stop('启动已取消')
     throw Error(last||'启动已取消')
   }
   if(activeLaunchToken!==launchToken||host!==port){
     if(mySession)chrome.runtime.sendMessage({dest:'engine',op:'end',session:mySession}).catch(()=>{})
     throw Error(last||'启动已取消')
   }
   if(typeof m.isStillValid==='function'&&!m.isStillValid()){
     stop('启动已取消')
     throw Error('启动已取消')
   }
   if(result?.error)throw Error(result.error)
   mediaReady=true
   if(modelReady)chrome.runtime.sendMessage({dest:'engine',op:'next'}).catch(()=>{})
   return {ok:true}
 }catch(e){
   if(activeLaunchToken===launchToken&&host===port){
     const hasValidDeferred=!!(!m.auto&&typeof m.isStillValid==='function'&&m.isStillValid()&&typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&!deferredAutoPrepare.cancelled&&deferredAutoPrepare.tabId===myTab&&isEligibleFreshWinner(deferredAutoPrepare.tabId,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId,deferredAutoPrepare.arbToken,deferredAutoPrepare.arbInstanceId))
     stop(e.message,false,false,hasValidDeferred)
   }
   throw e
 }
}
function flushAuto(){
 if(!autoId||!modelReady||autoBusy||!autoQueue.length||!host)return
 const now=Date.now()
 while(autoQueue.length){
   const head=autoQueue[0]
   const maxAge=head.phase==='startup'?Math.max(PCM_STEADY_EXPIRE_MS,12000):(head.phase==='resume'?PCM_RESUME_EXPIRE_MS:PCM_STEADY_EXPIRE_MS)
   if(now-head.received<=maxAge)break
   autoQueue.shift()
   recordAudioDrop(head,head.phase||'steady','expired')
 }
 updateAudioBacklog(autoQueue.length)
 if(!autoQueue.length)return
 const next=autoQueue.shift()
 updateAudioBacklog(autoQueue.length)
 audioLedger.sentChunks++
 audioLedger.sentSamples+=chunkSamples(next)
 if(next.pcm){
   pcmChunk(next)
   if(autoQueue.length)queueMicrotask(flushAuto)
   return
 }
 autoBusy=true
 audioChunk(next)
}
function bufferAudio(queue,m,phase='steady'){
 const samples=Number.isFinite(m.samples)&&m.samples>0?m.samples:(m.pcm?1536:16000)
 const hasVoice=typeof m.hasVoice==='boolean'?m.hasVoice:true
 audioLedger.totalReceivedChunks++
 audioLedger.totalReceivedSamples+=samples
 if(hasVoice){audioLedger.voiceChunksReceived++;audioLedger.voiceSamplesReceived+=samples}
 const cap=m.pcm?(phase==='startup'?PCM_STARTUP_QUEUE_CAP:PCM_STEADY_QUEUE_CAP):4
 if(queue.length>=cap){
   // Prefer dropping the oldest confirmed-silent chunk over active voice before dropping voice
   const silentIdx=queue.findIndex(item=>item.hasVoice===false)
   const [victim]=queue.splice(silentIdx>=0?silentIdx:0,1)
   recordAudioDrop(victim,phase,'overflow')
 }
 if(m.pcm){
   queue.push({
     pcm:m.pcm,
     seq:m.seq||0,
     session:m.session,
     received:Date.now(),
     phase,
     samples,
     sampleStart:Number.isFinite(m.sampleStart)?m.sampleStart:null,
     sampleEnd:Number.isFinite(m.sampleEnd)?m.sampleEnd:null,
     rms:Number.isFinite(m.rms)?m.rms:null,
     hasVoice,
     lang:activeVoiceLangOverride!==null?activeVoiceLangOverride:normalizeVoiceLang(m.lang),
     traceId:m.traceId||('vp-'+(++voiceChunkSeq))
   })
 }else{
   queue.push({
     audio:m.audio,
     session:m.session,
     received:Date.now(),
     phase,
     samples,
     hasVoice:true,
     lang:activeVoiceLangOverride!==null?activeVoiceLangOverride:normalizeVoiceLang(m.lang),
     traceId:m.traceId||('v-'+(++voiceChunkSeq))
   })
 }
 updateAudioBacklog(queue.length)
}
async function automatic(m,s){
 const t=s.tab
 const replyFrame=s.frameId||0
 const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
 const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
 const reqTok=parseStrictPosInt(m.arbToken)
 const reqInst=typeof m.arbInstanceId==='string'?m.arbInstanceId:''
 const deferredOrigin=arguments[2]?.deferredOrigin||null
 const notify=(state,message)=>{
   chrome.tabs.sendMessage(t.id,{op:'voiceStatus',state,message},{frameId:0}).catch(()=>{})
   if(replyFrame>0)chrome.tabs.sendMessage(t.id,{op:'voiceStatus',state,message},{frameId:replyFrame}).catch(()=>{})
 }
 if(m.op==='autoEnd'){
   const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
   const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
   const expTok=hasTok?m.arbToken:undefined
   const expInst=hasInst?m.arbInstanceId:undefined
   // W12-01 / W17-04: verify expected arbitration identity before cancelling pending/deferred starts so stale receipts never hurt a newer winner.
   cancelPendingAutoStartIfMatches(t.id,ctx=>ctx.session===m.session&&matchesExpectedArb(ctx.arbToken,ctx.arbInstanceId,expTok,expInst))
   if(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&deferredAutoPrepare.tabId===t.id&&deferredAutoPrepare.m.session===m.session&&matchesExpectedArb(deferredAutoPrepare.arbToken,deferredAutoPrepare.arbInstanceId,expTok,expInst)){
     deferredAutoPrepare.cancelled=true;deferredAutoPrepare=null
   }
   if(typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume&&pendingDeferredResume.tabId===t.id&&pendingDeferredResume.dp.m.session===m.session&&matchesExpectedArb(pendingDeferredResume.dp.arbToken,pendingDeferredResume.dp.arbInstanceId,expTok,expInst)){
     pendingDeferredResume.cancelled=true;pendingDeferredResume=null
   }
   if(preparing===m.session&&opening?.id===t.id&&(!opening.ctx||matchesExpectedArb(opening.ctx.arbToken||0,opening.ctx.arbInstanceId||'',expTok,expInst))){
     for(const qItem of (opening.queue||[]))recordAudioDrop(qItem,'startup','cancelled')
     preparing=null;opening=null
   }
   const canRetain=(m.paused===true||m.reason==='ended')&&t.active
   // W11-01 / W21 (8.1): keepArbitration=true because route() already performed session- and token-scoped arbitration release;
   // also verify expected arbitration identity before stopping a published voice session.
   if(tab===t.id&&autoId===m.session&&matchesExpectedArb(voiceArbToken,voiceArbInstanceId,expTok,expInst))stop('',canRetain,false,true)
   return {}
 }
 if(!t.active||t.mutedInfo?.muted||!m.session){
   if(t.mutedInfo?.muted)notify('unreadable','标签页已静音，请取消静音')
   return {}
 }
 if(m.op==='autoAudio'&&(typeof m.audio!=='string'||m.audio.length>171000))return {}
 if(m.op==='autoPcm'&&(typeof m.pcm!=='string'||m.pcm.length>32000))return {}
 if(starting){
   const curOwner=(typeof activeStartOwner!=='undefined')?activeStartOwner:null
   const curPending=(typeof pendingAutoStart!=='undefined')?pendingAutoStart:null
   // W14-02 / W15-03 / W17-03: never treat an in-flight manual start as stale; defer a valid eligible winning autoPrepare so manual failure won't starve auto capture.
   if((curOwner&&curOwner.kind==='manual')||(!curPending&&!curOwner)){
     if(curOwner&&curOwner.kind==='manual'&&m.op==='autoPrepare'&&reqTok>0&&reqInst.trim()&&isEligibleFreshWinner(t.id,replyFrame,docId,msId,reqTok,reqInst)){
       if(typeof deferredAutoPrepare!=='undefined'){
         const stBind=mediaArbitrator.get(t.id)
         if(stBind&&stBind.activeKey===mediaKeyOf(t.id,replyFrame,docId,msId)&&stBind.activeArbToken===reqTok){
           stBind.activeVoiceSession=m.session
         }
         deferredAutoPrepare={
           m:{...m},s,tabId:t.id,frameId:replyFrame,docId,mediaSessionId:msId,
           arbToken:reqTok,arbInstanceId:reqInst,epoch:viewEpoch,
           docEpoch:typeof ensureTabDocEpoch==='function'?ensureTabDocEpoch(t.id):0,
           at:Date.now()
         }
         return {ok:false,deferred:true,reason:'manual_starting'}
       }
     }
     return {}
   }
   if(curPending&&!curPending.cancelled&&m.op==='autoPrepare'&&curPending.session!==m.session&&typeof curPending.isStartValid==='function'&&!curPending.isStartValid()){
     cancelPendingAutoStartIfMatches(curPending.tabId,c=>c===curPending)
   }else if(curPending&&curPending.cancelled){
     if(!curOwner||curOwner===curPending){
       if(typeof activeStartOwner!=='undefined')activeStartOwner=null
       if(pendingAutoStart===curPending)pendingAutoStart=null
       starting=false
     }else{
       return {}
     }
   }else{
     if(opening?.id===t.id&&preparing===m.session&&opening.ctx===curPending&&(m.op==='autoAudio'||m.op==='autoPcm'))bufferAudio(opening.queue,m,'startup')
     return {}
   }
 }
 if(host&&!autoId){
   if(await foreground(t.id,viewEpoch))notify('unreadable','已有手动听译正在运行')
   else notify('paused','请切回视频标签页')
   return {}
 }
 if(!host||tab!==t.id||autoId!==m.session){
   // W12-01 / W13-01: only autoPrepare may initiate a new automatic session; stale autoAudio/autoPcm must NOT resurrect one.
   if(m.op!=='autoPrepare')return {}
   const requireArb=m._requireArb===true||reqTok>0||!!reqInst||mediaArbitrator.has(t.id)
   // W14-03: when arbitration is required, reject autoPrepare missing strict positive token or instanceId.
   if(requireArb&&(reqTok<=0||!reqInst.trim()))return {}
   const epoch=deferredOrigin?deferredOrigin.epoch:viewEpoch
   const startDocEpoch=deferredOrigin?(deferredOrigin.docEpoch||0):(typeof ensureTabDocEpoch==='function'?ensureTabDocEpoch(t.id):0)
   // W12-01 / W13-01 / W14-02 / W17-03: register cancellable start context BEFORE the very first await, binding eligibility, freshness, 15s deadline, docEpoch & viewEpoch into ONE guard.
   const startCtx={
     kind:'auto',
     session:m.session,
     tabId:t.id,
     frameId:replyFrame,
     docId,
     mediaSessionId:msId,
     arbToken:reqTok,
     arbInstanceId:reqInst,
     requireArb,
     epoch,
     docEpoch:startDocEpoch,
     deferredOrigin,
     cancelled:false,
     isStartValid:null
   }
   const isStartValid=()=>{
     if(startCtx.cancelled||pendingAutoStart!==startCtx||preparing!==startCtx.session||viewEpoch!==startCtx.epoch)return false
     if(typeof activeStartOwner!=='undefined'&&activeStartOwner!==startCtx)return false
     if(typeof isTabDocCurrent==='function'&&startCtx.docEpoch>0&&!isTabDocCurrent(startCtx.tabId,startCtx.docEpoch))return false
     if(startCtx.deferredOrigin){
       if(Date.now()-startCtx.deferredOrigin.at>=15000)return false
       const expTok=startCtx.arbToken>0?startCtx.arbToken:undefined
       const expInst=startCtx.arbInstanceId?startCtx.arbInstanceId:undefined
       if(!isEligibleFreshWinner(startCtx.tabId,startCtx.frameId,startCtx.docId,startCtx.mediaSessionId,expTok,expInst))return false
       return true
     }
     if(startCtx.requireArb){
       const expTok=startCtx.arbToken>0?startCtx.arbToken:undefined
       const expInst=startCtx.arbInstanceId?startCtx.arbInstanceId:undefined
       if(!isStrictArbitratedWinner(startCtx.tabId,startCtx.frameId,startCtx.docId,startCtx.mediaSessionId,expTok,expInst))return false
     }
     return true
   }
   startCtx.isStartValid=isStartValid
   const stBind=mediaArbitrator.get(t.id)
   if(stBind&&stBind.activeKey===mediaKeyOf(t.id,replyFrame,docId,msId)&&(reqTok<=0||stBind.activeArbToken===reqTok)){
     stBind.activeVoiceSession=m.session
   }
   const myOpening={id:t.id,queue:[],ctx:startCtx}
   starting=true;preparing=m.session;pendingAutoStart=startCtx
   if(typeof activeStartOwner!=='undefined')activeStartOwner=startCtx
   opening=myOpening
   try{
     if(!isStartValid())return {}
     if(!await foreground(t.id,epoch)){
       if(isStartValid())notify('paused','请切回视频标签页')
       return {}
     }
     if(!isStartValid())return {}
     const site=new URL(t.url).hostname
     const cfg=preferences((await chrome.storage.local.get(site))[site])
     if(!isStartValid())return {}
     if(!await foreground(t.id,epoch)||!isStartValid()){
       if(!startCtx.cancelled&&pendingAutoStart===startCtx&&preparing===m.session)notify('paused','标签页状态已变更')
       return {}
     }
     if(host)stop('',false,false,true)
     const rawEff=(cfg.voiceLang&&cfg.voiceLang!=='auto')?cfg.voiceLang:((cfg.lang&&cfg.lang!=='auto')?cfg.lang:(m.lang||'auto'))
     const effSub=String(rawEff||'auto').trim().split(/[-_]/)[0].toLowerCase()
     const effLang=(effSub&&effSub!=='auto'&&(/^[a-z]{2}$/.test(effSub)||effSub==='yue'))?effSub:'auto'
     await start({
       id:t.id,
       frameId:replyFrame,
       docId,
       mediaSessionId:msId,
       arbToken:reqTok,
       arbInstanceId:reqInst,
       auto:m.session,
       lang:effLang,
       model:cfg.model||'turbo',
       focus:cfg.focus!==false,
       isStillValid:isStartValid
     })
     if(!isStartValid()){
       if(autoId===m.session&&tab===t.id)stop('switched_media_winner',false,false,true)
       return {}
     }
     if(opening===myOpening&&autoId===m.session&&tab===t.id){
       autoQueue=myOpening.queue
       if(parked===null&&modelReady)trimQueueToFreshTail(autoQueue,PCM_RESUME_KEEP_MS,'resume')
       flushAuto()
     }
   }catch(e){
     if(isStartValid())notify('unreadable',String(e?.message||'启动听译失败'))
   }finally{
     // W13-01 / W14-02: a cancelled/superseded startCtx MUST NEVER clear a newer auto or manual owner's starting/preparing/opening state.
     if(pendingAutoStart===startCtx)pendingAutoStart=null
     if(typeof activeStartOwner!=='undefined'){
       if(activeStartOwner===startCtx){
         activeStartOwner=null
         starting=false
       }
     }else if(!pendingAutoStart){
       starting=false
     }
     if(preparing===startCtx.session&&!pendingAutoStart)preparing=null
     if(opening===myOpening)opening=null
   }
   return {}
 }
 if((m.op==='autoAudio'||m.op==='autoPcm')&&tab===t.id&&autoId===m.session){
   bufferAudio(autoQueue,m,modelReady?'steady':'startup');flushAuto()
 }
 return {}
}
async function route(m,s){
 if(m.op==='warmVideo'&&s.frameId===0&&s.tab?.active&&!s.tab.mutedInfo?.muted&&/^https?:\/\//i.test(s.tab.url||'')){
   await warmVideo(s.tab.id);return {}
 }
 if(s.tab&&m.op==='mediaCandidate'){
   return arbitrateMediaCandidate(m,s)
 }
 if(s.tab&&m.op==='verifyCaptionWinner'){
   const docId=typeof m.sourceDocId==='string'&&m.sourceDocId?m.sourceDocId:(typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0')
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
   const fId=Number.isFinite(Number(m.sourceFrameId))?Number(m.sourceFrameId):(s.frameId||0)
   const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
   const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
   return {ok:true,valid:isStrictArbitratedWinner(s.tab.id,fId,docId,msId,hasTok?m.arbToken:undefined,hasInst?m.arbInstanceId:undefined)}
 }
 if(s.tab&&(m.op==='autoPrepare'||m.op==='autoAudio'||m.op==='autoPcm'||m.op==='autoEnd')){
   const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
   if(m.op==='autoEnd'){
     const frameId=s.frameId||0
     const key=mediaKeyOf(s.tab.id,frameId,docId,msId)
     const keepArb=m.keepArbitration===true||m.reason==='captions_active'||m.reason==='arbitration_revoked'
     const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
     const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
     const expTok=hasTok?m.arbToken:undefined
     const expInst=hasInst?m.arbInstanceId:undefined
     const matchDeferred=(dp)=>!!(dp&&m.session&&dp.tabId===s.tab.id&&dp.m?.session===m.session&&dp.frameId===frameId&&dp.docId===docId&&dp.mediaSessionId===msId&&matchesExpectedArb(dp.arbToken,dp.arbInstanceId,expTok,expInst))
     const deferredMatch=typeof deferredAutoPrepare!=='undefined'&&matchDeferred(deferredAutoPrepare)
     const resumeMatch=typeof pendingDeferredResume!=='undefined'&&!!pendingDeferredResume&&matchDeferred(pendingDeferredResume.dp)
     const pendingMatch=!!(m.session&&pendingAutoStart&&pendingAutoStart.tabId===s.tab.id&&pendingAutoStart.session===m.session&&pendingAutoStart.frameId===frameId&&pendingAutoStart.docId===docId&&pendingAutoStart.mediaSessionId===msId&&matchesExpectedArb(pendingAutoStart.arbToken,pendingAutoStart.arbInstanceId,expTok,expInst))
     const activeMatch=!!(m.session&&((tab===s.tab.id&&autoId===m.session)||(preparing===m.session&&opening?.id===s.tab.id)))
     const sessionActive=activeMatch||pendingMatch||deferredMatch||resumeMatch
     // W17-04 / W18: also release arbitration when a bound session's deferred/pending start was already rejected/cancelled
     // (e.g. 15s deadline, 6s stale, or pause), provided strict arbitration identity & bound session match and no other session owns the key.
     const arbSt=mediaArbitrator.get(s.tab.id)
     const otherSessionOnKey=!!(
       (tab===s.tab.id&&autoId&&autoId!==m.session)||
       (preparing&&preparing!==m.session&&opening?.id===s.tab.id)||
       (pendingAutoStart&&pendingAutoStart.tabId===s.tab.id&&mediaKeyOf(s.tab.id,pendingAutoStart.frameId,pendingAutoStart.docId,pendingAutoStart.mediaSessionId)===key&&pendingAutoStart.session!==m.session)||
       (typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&deferredAutoPrepare.tabId===s.tab.id&&mediaKeyOf(s.tab.id,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId)===key&&deferredAutoPrepare.m?.session!==m.session)||
       (typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume&&pendingDeferredResume.tabId===s.tab.id&&mediaKeyOf(s.tab.id,pendingDeferredResume.dp.frameId,pendingDeferredResume.dp.docId,pendingDeferredResume.dp.mediaSessionId)===key&&pendingDeferredResume.dp.m?.session!==m.session)
     )
     const boundRejectedMatch=!!(
       !otherSessionOnKey&&
       m.session&&hasTok&&hasInst&&
       isStrictArbitratedWinner(s.tab.id,frameId,docId,msId,expTok,expInst)&&
       arbSt?.activeVoiceSession===m.session
     )
     // W11-01 / W12-01 / W17-04: release arbitration for active, pending, deferred, or bound-rejected matching sessions unless explicitly kept.
     if(!keepArb&&(sessionActive||boundRejectedMatch)){
       releaseMediaArbitration(s.tab.id,key,expTok,expInst)
     }
     if(autoId&&autoId!==m.session&&tab===s.tab.id&&!pendingMatch&&!deferredMatch&&!resumeMatch)return {}
     return automatic(m,s)
   }
   const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
   const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
   let effTok=hasTok?m.arbToken:undefined
   let effInst=hasInst?m.arbInstanceId:undefined
   if(m.op==='autoPrepare'){
     const st=mediaArbitrator.get(s.tab.id)
     const key=mediaKeyOf(s.tab.id,s.frameId||0,docId,msId)
     if(st?.activeKey&&st.activeKey!==key){
       const cur=st.candidates.get(st.activeKey)
       const curFresh=cur&&(Date.now()-cur.updatedAt<6000)&&cur.playing&&!cur.isAd&&!cur.drmProtected
       if(curFresh)return {}
     }
     if(!st?.candidates.has(key)){
       const arb=arbitrateMediaCandidate({mediaSessionId:msId,area:Number(m.area)||320*180,playing:true,muted:false,isAd:false,drmProtected:false},s)
       if(!arb.winner)return {}
       if(effTok===undefined)effTok=arb.arbToken
       if(effInst===undefined)effInst=arb.arbInstanceId
     }else{
       // W14-03: existing arbitration candidate MUST supply strict positive arbToken and non-empty arbInstanceId.
       if(parseStrictPosInt(effTok)<=0||typeof effInst!=='string'||!effInst.trim())return {}
     }
   }
   // W12-01: autoPrepare/autoAudio/autoPcm routed via runtime MUST match live strict arbitration winner (no empty-map bypass).
   if(!isStrictArbitratedWinner(s.tab.id,s.frameId||0,docId,msId,effTok,effInst))return {}
   // P1-6: newly crowned winning child frame may take over even if a previous autoId belonged to another session.
   return automatic({...m,arbToken:effTok,arbInstanceId:effInst,_requireArb:true},s)
 }
 if(s.tab&&m.op==='captionChannelProbe'){
   const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
   const frameId=s.frameId||0
   const arb=arbitrateMediaCandidate(m,s)
   const win=!!arb.winner
   if(!win)return {ok:true,winner:false,channelReachable:false,relayReady:false,delivered:false,mediaSessionId:msId}
   const arbTok=arb.arbToken||0
   const arbInst=arb.arbInstanceId||arbInstanceId
   const startViewEpoch=viewEpoch
   const startDocEpoch=typeof ensureTabDocEpoch==='function'?ensureTabDocEpoch(s.tab.id):0
   let ping=null
   try{
     ping=await chrome.tabs.sendMessage(s.tab.id,{op:'captionChannelPing',mediaSessionId:msId,sourceFrameId:frameId},{frameId:0})
   }catch{ping=null}
   const docOk=!(typeof isTabDocCurrent==='function'&&startDocEpoch>0&&!isTabDocCurrent(s.tab.id,startDocEpoch))
   const stillWin=viewEpoch===startViewEpoch&&docOk&&isFreshCaptionWinner(s.tab.id,frameId,docId,msId,arbTok,arbInst)
   const reachable=!!(stillWin&&ping?.ok&&ping?.topReady===true)
   return {ok:true,winner:stillWin,channelReachable:reachable,relayReady:reachable,delivered:false,mediaSessionId:msId}
 }
 if(s.tab&&m.op==='frameCaptionLine'&&typeof m.text==='string'&&m.text.length<=4000){
   const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:'default'
   const frameId=s.frameId||0
   const arb=arbitrateMediaCandidate({mediaSessionId:msId,area:Number(m.area)||320*180,playing:m.playing!==false,muted:!!m.muted,isAd:!!m.isAd,drmProtected:!!m.drmProtected},s)
   if(!arb.winner)return {ok:false,winner:false,channelReachable:false,relayReady:false,delivered:false,mediaSessionId:msId}
   const arbTok=arb.arbToken||0
   const arbInst=arb.arbInstanceId||arbInstanceId
   const startViewEpoch=viewEpoch
   const startDocEpoch=typeof ensureTabDocEpoch==='function'?ensureTabDocEpoch(s.tab.id):0
   const initialAutoId=(tab===s.tab.id&&autoId)?autoId:null
   const isCaptionStillValid=()=>{
     if(viewEpoch!==startViewEpoch)return false
     if(typeof isTabDocCurrent==='function'&&startDocEpoch>0&&!isTabDocCurrent(s.tab.id,startDocEpoch))return false
     if(initialAutoId&&tab===s.tab.id&&autoId&&autoId!==initialAutoId)return false
     return isFreshCaptionWinner(s.tab.id,frameId,docId,msId,arbTok,arbInst)
   }
   const canStopAutoForCaption=()=>{
     if(!(tab===s.tab.id&&autoId))return false
     if(initialAutoId)return autoId===initialAutoId
     return voiceFrameId===frameId&&voiceDocId===docId&&voiceMediaSessionId===msId&&(voiceArbToken===0||voiceArbToken===arbTok)&&(!voiceArbInstanceId||voiceArbInstanceId===arbInst)
   }
   // W7-P1-1 / W7-P1-5 / W17-01 / W17-02: NEVER deliver across tab navigation/viewEpoch changes or stop a newer unrelated voice session.
   const tr=await call({op:'translate',kind:'voice',text:m.text,lang:m.lang})
   if(!isCaptionStillValid()){
     return {ok:false,winner:false,channelReachable:false,relayReady:false,delivered:false,stale:true,reason:'stale_winner',mediaSessionId:msId}
   }
   if(tr?.value&&tr.value!==m.text){
     const lyr=await lyrics(s.tab.id,tr.value,m.text,false,true,{
       utteranceKey:m.utteranceKey,
       isPreview:!!m.isPreview,
       mediaSessionId:msId,
       sourceFrameId:frameId,
       documentId:docId,
       arbToken:arbTok,
       arbInstanceId:arbInst,
       viewEpoch:startViewEpoch,
       allowSupersedeAuto:canStopAutoForCaption(),
       isStillValid:isCaptionStillValid
     })
     const stillWin=isCaptionStillValid()
     if(stillWin&&lyr?.delivered===true){
       if(canStopAutoForCaption())stop('captions_active',false,false,true)
       return {ok:true,winner:true,channelReachable:true,relayReady:true,delivered:true,mediaSessionId:msId}
     }
     return {ok:true,winner:stillWin,channelReachable:false,relayReady:false,delivered:false,stale:!stillWin,reason:stillWin?(lyr?.reason||'not_delivered'):'stale_winner',mediaSessionId:msId}
   }
   return {ok:true,winner:true,channelReachable:false,relayReady:false,delivered:false,reason:'translate_empty',mediaSessionId:msId}
 }
 if(s.tab?.active&&s.frameId===0&&m.op==='warmPage'&&/^https?:\/\//i.test(s.tab.url||'')){
   ensureLive();await engine();return {ok:true}
 }
 if(s.tab?.active&&s.frameId===0&&m.op==='warmPosts'&&/^https:\/\/(?:www\.)?(?:x|twitter)\.com\//i.test(s.tab.url)){
   ensureLive();warmOCR(8000);await engine();return {}
 }
 if(m.op==='translate'&&typeof m.text==='string'&&m.text.length<=4000){
   // 后台不可见标签页零偷跑：拒绝非激活标签页抢占 GPU 槽位（语音听译除外）
   if(s.tab&&s.tab.active===false&&m.kind!=='voice'){
     return {skippedBackground:true}
   }
   if(s.tab?.active&&(m.kind==='post'||m.kind==='page'))ensureLive()
   const fwdChat=globalThis.dragonLabFlag?.('chatContextForward')!==false
   const context=(m.kind==='post'||m.kind==='page'||m.kind==='ui'||(fwdChat&&m.kind==='chat'))&&typeof m.context==='string'?m.context.slice(-160):''
   const _rawDh=typeof m.domainHint==='string'?m.domainHint.trim().toLowerCase():''
   const domainHint=_rawDh.length<=64?_rawDh:''
   const _rawPlh=typeof m.pageLangHint==='string'?m.pageLangHint.trim().replaceAll('_','-').toLowerCase():''
   const pageLangHint=_rawPlh.length<=16?_rawPlh:''
   const source=typeof m.source==='string'&&m.source?m.source:(s.tab?.url?(()=>{try{return new URL(s.tab.url).hostname}catch{return m.kind}})():m.kind)
   const r=await call({op:'translate',text:m.text,lang:m.lang,pageLangHint,kind:m.kind,context,domainHint,postId:m.postId,traceId:m.traceId,source,streamTabId:s.tab?.id,streamFrameId:s.frameId||0})
   if(s.tab&&r?.error&&['page','chat'].includes(m.kind)){
     await chrome.storage.session.set({recentIssue:{id:s.tab.id,time:Date.now(),kind:m.kind,error:r.error}})
   }
   return r
 }
 if(s.tab&&m.op==='position'&&s.frameId===0){
   const site=new URL(s.tab.url).hostname
   const cfg=preferences((await chrome.storage.local.get(site))[site])
   await chrome.storage.local.set({[site]:{...cfg,x:m.x,y:m.y}})
   return {}
 }
 if(s.tab&&m.op==='appearance'&&s.frameId===0&&Number.isFinite(Number(m.size))){
   const site=new URL(s.tab.url).hostname
   const cfg=preferences((await chrome.storage.local.get(site))[site])
   const nextSize=Math.max(14,Math.min(54,Math.round(Number(m.size))))
   await chrome.storage.local.set({[site]:{...cfg,size:nextSize}})
   return {size:nextSize}
 }
 if(s.tab?.active&&m.op==='warmImage'){warmOCR();await engine();return {}}
 if(s.tab&&(m.op==='image'||m.op==='region')){
   if(m.op==='image'&&s.tab.active===false)return {skippedBackground:true}
   warmOCR()
   let data=m.data
   if(m.op==='region'){
     const [active]=await chrome.tabs.query({active:true,windowId:s.tab.windowId})
     if(s.frameId!==0||active?.id!==s.tab.id)throw Error('请在当前标签页框选')
     data=await chrome.tabs.captureVisibleTab(s.tab.windowId,{format:'png'})
   }
   if(!data?.startsWith('data:image/')||data.length>25000000)throw Error('图片过大，请改用框选翻译')
   await engine()
   return chrome.runtime.sendMessage({dest:'ocr',data,code:m.code,crop:m.crop,jobId:m.jobId||'',tabId:s.tab.id,frameId:s.frameId||0})
 }
 if(s.tab&&m.op==='flushLiveSync'){
   const reason=String(m.reason||'flush_live')
   const senderFrame=s.frameId||0
   const senderDoc=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const isActiveTab=!!(tab&&s.tab.id===tab)
   const isParkedTab=!!(!tab&&parked?.id===s.tab.id)
   const isOwnerFrame=isActiveTab&&(senderFrame===voiceFrameId&&(!voiceDocId||senderDoc===voiceDocId))
   const isTopVisibilityReturn=(isActiveTab||isParkedTab)&&senderFrame===0&&reason==='visibility_return'
   if(!isOwnerFrame&&!isTopVisibilityReturn){
     return {ok:false,ignored:'not_voice_owner'}
   }
   if(reason==='window_focus'||reason==='window_focus_changed'){
     return {ok:true,keptSession:true}
   }
   if(typeof flushLiveSync==='function')flushLiveSync({resetSamples:!!host})
   if(host){
     if(reason==='visibility_return'||reason==='resume')trimQueueToFreshTail(autoQueue,PCM_RESUME_KEEP_MS,'resume')
     else{autoQueue=[];updateAudioBacklog(0)}
     resetHostSession(host,reason)
   }
   return {ok:true}
 }
 if(m.op==='setVoiceLang'){
   const nextLang=normalizeVoiceLang(m.lang)
   const sameTab=(!m.id||tab===m.id)
   if(host&&sameTab){
     activeVoiceLangOverride=nextLang
     autoQueue=[];updateAudioBacklog(0)
     if(typeof flushLiveSync==='function')flushLiveSync()
     resetHostSession(host,'lang_switch:'+nextLang)
     chrome.runtime.sendMessage({dest:'engine',op:'setVoiceLang',lang:nextLang}).catch(()=>{})
   }else{
     sampled='';matches=0;reuse=0
     if(sameTab)activeVoiceLangOverride=null
   }
   return {ok:true,lang:nextLang}
 }
 if(s.tab&&m.op==='mediaSessionReset'){
   const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:''
   const topNav=s.frameId===0&&(!msId||m.reason==='popstate'||m.reason==='hashchange'||m.reason==='pagehide')
   const isWin=topNav||isStrictArbitratedWinner(s.tab.id,s.frameId||0,docId,msId)
   if(!isWin){
     if(msId){
       chrome.tabs.sendMessage(s.tab.id,{op:'subtitleRevoke',reason:m.reason||'switch',mediaSessionId:msId,sourceDocId:docId,documentId:docId,sourceFrameId:s.frameId||0},{frameId:0}).catch(()=>{})
     }
     return {ok:false,ignored:'not_winner'}
   }
   const resetState=mediaArbitrator.get(s.tab.id)
   const resetTok=(!topNav&&resetState?.activeKey===mediaKeyOf(s.tab.id,s.frameId||0,docId,msId))?parseStrictPosInt(resetState.activeArbToken):0
   if(topNav){
     if(typeof bumpTabDocEpoch==='function')bumpTabDocEpoch(s.tab.id)
     cancelManualStart(s.tab.id)
     cancelPendingAutoStartIfMatches(s.tab.id,()=>true)
     releaseMediaArbitration(s.tab.id)
   }else{
     cancelPendingAutoStartIfMatches(s.tab.id,ctx=>ctx.frameId===(s.frameId||0)&&ctx.docId===docId&&ctx.mediaSessionId===msId)
     releaseMediaArbitration(s.tab.id,mediaKeyOf(s.tab.id,s.frameId||0,docId,msId))
   }
   if(tab===s.tab.id)stop('',false,false)
   if(owner===s.tab.id)dismissView()
   const resetMsg={op:'mediaSessionReset',reason:m.reason||'switch',mediaSessionId:msId,documentId:docId,sourceFrameId:s.frameId||0}
   if(resetTok>0){resetMsg.arbToken=resetTok;resetMsg.arbInstanceId=arbInstanceId}
   chrome.tabs.sendMessage(s.tab.id,resetMsg,{frameId:0}).catch(()=>{})
   return {ok:true}
 }
 if(s.tab&&s.frameId===0&&m.op==='requestToolbarAuthHint'){
   chrome.action.setBadgeText({text:'点我'})
   setTimeout(()=>{if(!tab)chrome.action.setBadgeText({text:''})},6000)
   return {ok:true}
 }
 if(s.tab&&s.frameId===0&&m.op==='mediaEnded'){
   const docId=typeof s.documentId==='string'&&s.documentId?s.documentId:'doc0'
   const msId=typeof m.mediaSessionId==='string'&&m.mediaSessionId?m.mediaSessionId:''
   const st=mediaArbitrator.get(s.tab.id)
   const cur=st?.activeKey?st.candidates?.get(st.activeKey):null
   const curAt=cur?.updatedAt||st?.activeAt||0
   const hasActiveWinner=!!(st?.activeKey&&(Date.now()-curAt<6000)&&(!cur||(!cur.isAd&&!cur.drmProtected&&cur.score>=0)))
   if(hasActiveWinner){
     const senderMatches=!!msId&&isStrictArbitratedWinner(s.tab.id,s.frameId||0,docId,msId,m.arbToken,m.arbInstanceId)
     if(!senderMatches)return {ok:false,ignored:'not_winner'}
   }
   if(tab===s.tab.id&&!autoId)stop()
   if(owner===s.tab.id)dismissView()
   return {}
 }
 if(s.tab&&m.op==='track'&&s.frameId===0&&!tab&&s.tab.active&&typeof m.text==='string'&&m.text.length<=4000){
   const epoch=viewEpoch
   const startDocEpoch=typeof ensureTabDocEpoch==='function'?ensureTabDocEpoch(s.tab.id):0
   const isTrackValid=()=>viewEpoch===epoch&&!(typeof isTabDocCurrent==='function'&&startDocEpoch>0&&!isTabDocCurrent(s.tab.id,startDocEpoch))
   const tr=await call({op:'translate',kind:'voice',text:m.text,lang:m.lang})
   if(tr?.value&&tr.value!==m.text&&!tab&&isTrackValid()&&await foreground(s.tab.id,epoch)){
     await lyrics(s.tab.id,tr.value,m.text,false,true,{viewEpoch:epoch,isStillValid:isTrackValid})
   }
   return {}
 }
 if(s.tab&&m.op==='prefs'){
   const name=new URL(s.tab.url).hostname
   return preferences((await chrome.storage.local.get(name))[name])
 }
 if(s.tab&&m.op==='readTiles'&&Array.isArray(m.tiles)&&m.tiles.length===1){
   if(s.tab.active===false)return {results:[],skippedBackground:true}
   const t0=m.tiles[0]
   if(t0&&t0.block===false&&t0.w>0&&t0.w<=1280&&t0.h>0&&t0.h<=1280&&typeof t0.z==='string'&&t0.z.length<=2000000){
     warmOCR(8000)
     const budgetMs=Number.isFinite(Number(m.budgetMs))?Number(m.budgetMs):900
     const regionKey=typeof m.regionKey==='string'&&m.regionKey?m.regionKey:`vd:${s.tab.id}:${s.frameId||0}`
     return readTiles(m.tiles,{budgetMs,regionKey})
   }
   return {results:[]}
 }
 if(s.tab&&m.op==='cancelImageJob'&&typeof m.jobId==='string'&&m.jobId){
   cancelOcr('img:'+m.jobId)
   chrome.runtime.sendMessage({dest:'ocr',op:'cancelImageJob',jobId:m.jobId}).catch(()=>{})
   return {ok:true}
 }
 if(s.tab&&m.op==='cancelOcr'&&typeof m.regionKey==='string'&&m.regionKey){
   return {cancelled:cancelOcr(m.regionKey)}
 }
 if(s.tab&&m.op==='cancelLive'&&typeof m.traceId==='string'&&m.traceId){
   return {cancelled:cancelLive(m.traceId)}
 }
 if(!s.url?.startsWith(chrome.runtime.getURL('')))return {}
 switch(m.op){
 case 'readTiles':{
   const budgetMs=Number.isFinite(Number(m.budgetMs))?Number(m.budgetMs):10000
   const regionKey=typeof m.regionKey==='string'?m.regionKey:''
   const result=await readTiles(m.tiles,{budgetMs,regionKey})
   if(!host&&Array.isArray(m.tiles)&&m.tiles.length>0&&m.tiles.length<=32&&m.tiles.some(t=>t?.documentHint===true&&t.w*t.h>=180000)){
     try{ensureLive()}catch{}
   }
   return result
 }
 case 'cancelOcr':return {cancelled:cancelOcr(m.regionKey)}
 case 'takeChat':return takeChat(m.id)
 case 'cancelLive':return {cancelled:cancelLive(m.traceId)}
 case 'ocrProgress':{
   if(m.tabId!=null&&m.jobId&&m.overlay){
     chrome.tabs.sendMessage(m.tabId,{op:'ocrProgress',jobId:m.jobId,overlay:m.overlay,count:m.count,firstBlockMs:m.firstBlockMs,done:!!m.done},{frameId:m.frameId||0}).catch(()=>{})
   }
   return {ok:true}
 }
 case 'labStats':return {droppedAudioChunks,audioLedger:getAudioLedgerSnapshot(),live:getLabLiveStats(),ocr:typeof getOcrStats==='function'?getOcrStats():null,flags:globalThis.DRAGON_LAB_FLAGS}
 case 'setLabFlag':{
   if(m.key&&Object.hasOwn(globalThis.DRAGON_LAB_FLAGS,m.key)){globalThis.DRAGON_LAB_FLAGS[m.key]=m.value}
   return {flags:globalThis.DRAGON_LAB_FLAGS}
 }
 case 'setMtProfile':{
   const prof=m.profile==='quality'?'quality':'fast'
   if(typeof setLiveMtProfile==='function')setLiveMtProfile(prof)
   const st=typeof getTranslationEpochState==='function'?getTranslationEpochState():{confirmedMtProfile:'fast',switching:true}
   return {ok:true,accepted:true,desiredProfile:prof,confirmedProfile:st.confirmedMtProfile||'fast',switching:true}
 }
 case 'getTranslationEpoch':{
   return typeof getTranslationEpochState==='function'
     ?getTranslationEpochState()
     :{translationEpoch:'',ready:false,switching:false,hostSupportsEpoch:false,confirmedMtProfile:'fast',desiredMtProfile:'fast'}
 }
 case 'streamTranslate':return streamTranslate(m)
 case 'offline':if(typeof m.text==='string'&&m.text.length<=10000){
   if(m.text.length<=360&&['voice','chat','post','page','image','ui'].includes(m.kind))return streamTranslate(m)
   return offline(m)
 }break
 case 'preview':await lyrics(m.id,'故事还没讲完。','There’s more to the story.',true);break
 case 'center':if(desk&&owner===m.id)desk.postMessage({lyrics:'1',reset:'1'});break
 case 'popupPrefs':{
   const site=new URL((await chrome.tabs.get(m.id)).url).hostname
   return preferences((await chrome.storage.local.get(site))[site])
 }
 case 'connect':await connect(m.id);break
 case 'status':{
   const warning=(await chrome.storage.session.get('recentIssue')).recentIssue
   const info=warning?.id===m.id&&Date.now()-warning.time<9000?{[warning.kind]:warning.error}:{}
   return {...info,tab,automatic:!!autoId,last}
 }
 case 'fallback':{
   if(s.url!==chrome.runtime.getURL('popup.html'))return {}
   const hold=(enabled,extra={})=>chrome.tabs.sendMessage(m.id,{op:'holdVoice',hold:enabled,...extra}).catch(()=>null)
   if(m.end){
     cancelManualStart(m.id)
     cancelPendingAutoStartIfMatches(m.id,()=>true)
     if(tab===m.id)stop('',false,true)
     else releaseMediaArbitration(m.id)
     await hold(true,{userStopped:true})
     return {}
   }
   if(starting||(typeof activeStartOwner!=='undefined'&&activeStartOwner))throw Error('正在启动听译，请稍后再试')
   if(host&&tab!==m.id)throw Error('另一个标签页正在听译')
   if(host&&!autoId)return {ok:true}
   // W16-03: a new manual start must never inherit a stale deferred recovery queued from a prior attempt.
   if(typeof cancelPendingDeferred==='function')cancelPendingDeferred(m.id)
   // W14-02 / W15-02 / W15-03 / W16-03: track manual start with explicit owner object, honour stop cancellation at every await,
   // and replay a deferred valid autoPrepare only when manual start fails without user cancellation.
   const manualOwner={
     kind:'manual',
     tabId:m.id,
     cancelled:false,
     isStartValid:()=>!manualOwner.cancelled&&(typeof activeStartOwner==='undefined'||activeStartOwner===manualOwner)
   }
   starting=true
   if(typeof activeStartOwner!=='undefined')activeStartOwner=manualOwner
   let manualSucceeded=false
   try{
     const manual={windowId:m.windowId,url:m.url}
     await manualTarget(m.id,manual)
     if(!manualOwner.isStartValid())throw Error('启动已取消')
     const media=await chrome.tabs.sendMessage(m.id,{op:'mediaState'},{frameId:0}).catch(()=>null)
     if(!manualOwner.isStartValid())throw Error('启动已取消')
     if(media?.protected)throw Error('受保护的视频不支持听译')
     const stream=await chrome.tabCapture.getMediaStreamId({targetTabId:m.id})
     await manualTarget(m.id,manual)
     if(!manualOwner.isStartValid())throw Error('启动已取消')
     if(host)stop('',false,false,!!(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare&&!deferredAutoPrepare.cancelled&&deferredAutoPrepare.tabId===m.id&&isEligibleFreshWinner(deferredAutoPrepare.tabId,deferredAutoPrepare.frameId,deferredAutoPrepare.docId,deferredAutoPrepare.mediaSessionId,deferredAutoPrepare.arbToken,deferredAutoPrepare.arbInstanceId)))
     if(!manualOwner.isStartValid())throw Error('启动已取消')
     await hold(true,{manualActive:true})
     if(!manualOwner.isStartValid())throw Error('启动已取消')
     const chosenLang=(typeof m.lang==='string'&&m.lang)?m.lang:'auto'
     try{
       const res=await start({id:m.id,frameId:0,stream,manual,lang:chosenLang,model:'turbo',focus:true,isStillValid:manualOwner.isStartValid})
       if(res?.ok){manualSucceeded=true;if(typeof cancelPendingDeferred==='function')cancelPendingDeferred(m.id)}
       return res
     }catch(error){
       if(!manualOwner.cancelled)await hold(false)
       throw error
     }
   }finally{
     if(typeof activeStartOwner!=='undefined'){
       if(activeStartOwner===manualOwner){
         activeStartOwner=null
         starting=false
       }
     }else{
       starting=false
     }
     if(!manualSucceeded&&!manualOwner.cancelled&&!host&&!starting&&typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare){
       const dp=deferredAutoPrepare
       deferredAutoPrepare=null
       const docOk=!(typeof isTabDocCurrent==='function'&&dp.docEpoch>0&&!isTabDocCurrent(dp.tabId,dp.docEpoch))
       if(!dp.cancelled&&docOk&&Date.now()-dp.at<15000&&viewEpoch===dp.epoch&&isEligibleFreshWinner(dp.tabId,dp.frameId,dp.docId,dp.mediaSessionId,dp.arbToken,dp.arbInstanceId)){
         const resumeToken={seq:++deferredResumeSeq,tabId:dp.tabId,cancelled:false,dp}
         pendingDeferredResume=resumeToken
         queueMicrotask(()=>{
           if(pendingDeferredResume===resumeToken)pendingDeferredResume=null
           if(resumeToken.cancelled||dp.cancelled)return
           if(host||starting||(typeof activeStartOwner!=='undefined'&&activeStartOwner))return
           if(typeof isTabDocCurrent==='function'&&dp.docEpoch>0&&!isTabDocCurrent(dp.tabId,dp.docEpoch))return
           if(Date.now()-dp.at>=15000||viewEpoch!==dp.epoch)return
           if(!isEligibleFreshWinner(dp.tabId,dp.frameId,dp.docId,dp.mediaSessionId,dp.arbToken,dp.arbInstanceId))return
           automatic(dp.m,dp.s,{deferredOrigin:{at:dp.at,epoch:dp.epoch,docEpoch:dp.docEpoch||0,resumeSeq:resumeToken.seq}}).catch(()=>{})
         })
       }
     }else if(manualSucceeded&&typeof cancelPendingDeferred==='function'){
       cancelPendingDeferred(m.id)
     }
   }
 }
 case 'stop':{
   const stopTabId=m.id??tab??(typeof activeStartOwner!=='undefined'&&activeStartOwner?.tabId)??(typeof pendingAutoStart!=='undefined'&&pendingAutoStart?.tabId)??(typeof deferredAutoPrepare!=='undefined'&&deferredAutoPrepare?.tabId)??(typeof pendingDeferredResume!=='undefined'&&pendingDeferredResume?.tabId)
   cancelManualStart()
   if(typeof pendingAutoStart!=='undefined'&&pendingAutoStart)cancelPendingAutoStartIfMatches(pendingAutoStart.tabId,()=>true)
   if(!host&&stopTabId!=null)releaseMediaArbitration(stopTabId)
   stop()
   break
 }
 case 'lost':if(host)stop(m.error||'音频已停止');break
 case 'audio':if(host&&!autoId)audioChunk(m);break
 case 'pcmChunk':if(host&&!autoId&&m.session===manualSession)pcmChunk(m);break
 case 'resetSession':if(host)resetHostSession(host,m.reason||'manual');break
 case 'prepared':chrome.runtime.sendMessage({dest:'engine',op:'reset'}).catch(()=>{});await chrome.storage.session.remove(['page','chat']);break
 case 'issue':break
 }
 return {}
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
 if(m.dest)return
 route(m,s).then(reply,e=>reply({error:e.message}));return true
})
globalThis.onLiveTranslationEpochChange=payload=>{
 try{chrome.runtime.sendMessage({dest:'engine',op:'syncTranslationEpoch',...payload}).catch?.(()=>{})}catch{}
}
chrome.tabs.onRemoved.addListener(id=>{resetTabLifecycle(id,{remove:true})})
chrome.windows?.onFocusChanged?.addListener(winId=>{
 if(winId!==chrome.windows.WINDOW_ID_NONE&&host&&autoQueue.length){
   // 普通窗口失焦/重聚焦（页面仍可见）不再重置宿主 VAD 或清空 rollingPrompt，仅裁剪明显过期音频。
   const now=Date.now()
   while(autoQueue.length&&now-autoQueue[0].received>(autoQueue[0].phase==='startup'?12000:PCM_STEADY_EXPIRE_MS)){
     const expired=autoQueue.shift()
     recordAudioDrop(expired,expired.phase||'steady','expired')
   }
   updateAudioBacklog(autoQueue.length)
 }
})
chrome.tabs.onActivated.addListener(async({tabId,windowId})=>{
 if(parked&&parked.id!==tabId)releaseParked()
 if(deskWindow===windowId&&owner!==tabId)dismissView()
 if(tab&&tab!==tabId){
   const prior=tab
   const old=await chrome.tabs.get(prior).catch(()=>null)
   if(tab===prior&&(!old||old.windowId===windowId))stop('',true,false)
 }
 try{const t=await chrome.tabs.get(tabId);if(/^https?:/.test(t.url))await connect(tabId)}catch{}
})
chrome.tabs.onUpdated.addListener((id,info,t)=>{
 if(info.status!=='loading'&&!info.url)return
 resetTabLifecycle(id)
})
chrome.runtime.onInstalled.addListener(async()=>{for(const t of await chrome.tabs.query({active:true}))if(/^https?:/.test(t.url))connect(t.id).catch(()=>{})})




function audioChunk(m){
   clearTimeout(deadline)
   last='正在识别语音';deadline=setTimeout(()=>stop('识别超时'),cold?240000:30000)
   let lang=activeVoiceLangOverride!==null?activeVoiceLangOverride:normalizeVoiceLang(m.lang)
   if(lang==='auto'&&reuse>0){lang=sampled;reuse--;if(!reuse)matches=0}
   host.postMessage({op:'audio',session:m.session||activeSessionId(),mode,audio:m.audio,lang,traceId:m.traceId||'',...labVoiceOptions()})
 }
function pcmChunk(m){
   if(!host||!m.pcm)return
   clearTimeout(deadline)
   last='流式听译中';deadline=setTimeout(()=>stop('识别超时'),cold?240000:45000)
   const lang=activeVoiceLangOverride!==null?activeVoiceLangOverride:normalizeVoiceLang(m.lang)
   host.postMessage({
     op:'pcm',
     session:m.session||activeSessionId(),
     seq:m.seq||0,
     sampleStart:m.sampleStart??null,
     sampleEnd:m.sampleEnd??null,
     hasVoice:m.hasVoice!==false,
     mode,
     pcm:m.pcm,
     lang,
     traceId:m.traceId||'',
     ...labVoiceOptions()
   })
 }









