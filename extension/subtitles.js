let priorLang='',prior='',previous='',seenAt=0,turn=0,queue=[],ticker,chain=Promise.resolve()
let utteranceSeq=0,lastFinalSeq=0,lastFinalAt=0,lastFinalSampleStart=-1,lastRenderedAt=0
const finalizedSamples=new Set()
const LIVE_QUEUE_MAX=2,LIVE_STALE_MS=3200,LIVE_MIN_HOLD_MS=900
const subtitleLedger={
  asrReceived:0,
  dedupSkipped:0,
  mtSubmitted:0,
  mtCompleted:0,
  mtStreamPartials:0,
  mtTimedOut:0,
  mtError:0,
  queueDropped:0,
  expiredDropped:0,
  stalePreviewDropped:0,
  renderedCues:0,
  previewRevsTotal:0,
  lastOnsetToFirstCharMs:null,
  lastSpeechEndToFinalMs:null,
  lastOnsetToFirstZhMs:null,
  lastSpeechEndToFinalZhMs:null,
  onsetToFirstZhCount:0,
  speechEndToFinalZhCount:0
}
const activeVoiceStream=new Map()
const utteranceMetrics=new Map()
function getUtteranceMetric(mKey){
 let rec=utteranceMetrics.get(mKey)
 if(!rec){
   rec={firstZhRecorded:false,finalExpected:0,finalRendered:0,finalFailed:false,finalSettled:false,maxFinalElapsedMs:0}
   utteranceMetrics.set(mKey,rec)
   if(utteranceMetrics.size>64)utteranceMetrics.delete(utteranceMetrics.keys().next().value)
 }
 return rec
}
function markUtteranceFailed(mKey){
 if(!mKey)return
 const rec=utteranceMetrics.get(mKey)
 if(rec)rec.finalFailed=true
}
function isValidTranslatedVoice(tr,srcText='',srcLang=''){
 if(!tr||typeof tr!=='object'||tr.error||tr.untranslated===true)return false
 const out=typeof tr.value==='string'?tr.value.replace(/（原文数字 [^）]*）/g,'').trim():''
 if(!out)return false
 const src=String(srcText||'').trim()
 const lg=String(srcLang||'').trim().split(/[-_]/)[0].toLowerCase()
 const foreignScriptRe=/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/
 const jpKanaRe=/[\u3040-\u30ff]/
 const norm=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'')
 const outNorm=norm(out),srcNorm=norm(src)
 const sameAsSrc=!!srcNorm&&outNorm===srcNorm
 if(foreignScriptRe.test(out)&&(sameAsSrc||foreignScriptRe.test(src)))return false
 if((lg==='ja'||jpKanaRe.test(src))&&outNorm&&srcNorm.includes(outNorm))return false
 if(/[\u3400-\u9fff]/.test(out))return true
 if(!src)return false
 const exactNorm=s=>s.trim().replace(/\s+/g,' ').replace(/\.$/,'')
 if(exactNorm(out)!==exactNorm(src))return false
 if(!/\p{L}/u.test(src))return /\d/.test(out)
 if(/[%％\p{Sc}]/u.test(src)||/[%％\p{Sc}]/u.test(out))return false
 if(!foreignScriptRe.test(src)){
   const words=exactNorm(src).split(' ').filter(Boolean)
   const strictTechBrand=/^(?:NVIDIA|GeForce|AMD|Radeon|Intel|Ryzen|Xeon|RTX|GTX|RX|CUDA|ROCm|CPU|GPU|NPU|TPU|VRAM|GGUF|ONNX|DirectX|Vulkan|OpenGL)$/
   const isStrictCode=w=>/^(?:v\d+(?:\.\d+)+|(?:RTX|GTX|RX|CUDA|DDR|FP|BF|INT|IQ|Q)\d[A-Za-z0-9_]*)$/.test(w)
   const isCamelOrDotted=w=>/(?:[a-z][A-Z]|[A-Za-z0-9]\.[a-z]{1,4}$)/.test(w)&&/^[A-Za-z0-9._+\-/]{2,28}$/.test(w)
   const isModelNum=w=>/^\d{3,4}(?:Ti|XT|XTX|Super)?$/i.test(w)
   if(words.length>=1&&words.length<=3){
     const allStrictCode=words.every(w=>isStrictCode(w)||isCamelOrDotted(w))
     const hasStrictBrand=words.some(w=>strictTechBrand.test(w))
     const allBrandModel=hasStrictBrand&&words.every(w=>strictTechBrand.test(w)||isStrictCode(w)||isCamelOrDotted(w)||isModelNum(w))
     if(allStrictCode||allBrandModel)return true
   }
 }
 return false
}
function isDisplayConfirmed(res){
 return !!(res&&typeof res==='object'&&(res.delivered===true||res.displayed===true))
}
function settleDisplayResult(showRet,onResult){
 if(showRet&&typeof showRet.then==='function'){
   showRet.then(res=>onResult(isDisplayConfirmed(res)),()=>onResult(false))
 }else{
   onResult(isDisplayConfirmed(showRet))
 }
}
function mergeVoiceIdentityMeta(base,voiceId){
 const out={...(base||{})}
 const vid=voiceId||(typeof snapshotVoiceIdentity==='function'?snapshotVoiceIdentity(host):null)
 if(vid&&typeof vid==='object'){
   if(typeof vid.voiceSessionId==='string'&&vid.voiceSessionId)out.voiceSessionId=vid.voiceSessionId
   if(vid.mediaSessionId)out.mediaSessionId=vid.mediaSessionId
   if(Number.isFinite(vid.sourceFrameId))out.sourceFrameId=vid.sourceFrameId
   if(vid.documentId)out.documentId=vid.documentId
   if(Number.isFinite(vid.arbToken)&&vid.arbToken>0)out.arbToken=vid.arbToken
   if(typeof vid.arbInstanceId==='string'&&vid.arbInstanceId)out.arbInstanceId=vid.arbInstanceId
   if(typeof vid.isStillValid==='function')out.isStillValid=vid.isStillValid
 }
 return out
}
function handleVoiceMtPartial(traceId,partialZh,originalText){
 if(!traceId||!partialZh)return
 const meta=activeVoiceStream.get(traceId)
 if(!meta||meta.turn!==turn||meta.host!==host||meta.done||queue.length)return
 if(typeof meta.voiceIdentity?.isStillValid==='function'&&!meta.voiceIdentity.isStillValid())return
 if(meta.seq<lastFinalSeq)return
 const txt=String(partialZh).trim()
 if(!txt||!/[\u3400-\u9fff]/.test(txt))return
 const origForCheck=originalText||meta.text
 const validPartialZh=isValidTranslatedVoice({value:txt},origForCheck,meta.lang||'')
 subtitleLedger.mtStreamPartials++
 const streamTurn=meta.turn,streamHost=meta.host
 const showRet=show(txt,origForCheck,false,mergeVoiceIdentityMeta({isPreview:true,isMtStream:true,utteranceKey:meta.utteranceKey,holdMs:3600},meta.voiceIdentity))
 settleDisplayResult(showRet,confirmed=>{
   if(!confirmed||!validPartialZh||turn!==streamTurn||host!==streamHost)return
   if(typeof meta.voiceIdentity?.isStillValid==='function'&&!meta.voiceIdentity.isStillValid())return
   const um=meta.metricKey?utteranceMetrics.get(meta.metricKey):null
   if(um&&!um.firstZhRecorded&&Number.isFinite(meta.onsetToFirstCharMs)){
     um.firstZhRecorded=true
     subtitleLedger.lastOnsetToFirstCharMs=meta.onsetToFirstCharMs
     subtitleLedger.lastOnsetToFirstZhMs=Math.round((meta.onsetToFirstCharMs+Math.max(0,Date.now()-meta.startedAt))*10)/10
     subtitleLedger.onsetToFirstZhCount++
   }
 })
}
if(typeof globalThis!=='undefined')globalThis.onVoiceMtPartial=handleVoiceMtPartial
function getSubtitleLedger(){return {...subtitleLedger,queued:queue.length}}
function clearCues(){
 priorLang='';prior='';previous='';seenAt=0;turn++;queue=[];clearTimeout(ticker);ticker=null;chain=Promise.resolve()
 utteranceSeq=0;lastFinalSeq=0;lastFinalAt=0;lastFinalSampleStart=-1;lastRenderedAt=0;finalizedSamples.clear();activeVoiceStream.clear();utteranceMetrics.clear()
}
function flushLiveSync(){
 for(const item of queue)markUtteranceFailed(item?.metricKey)
 const dropped=queue.length
 queue=[]
 if(dropped)subtitleLedger.expiredDropped+=dropped
 clearTimeout(ticker);ticker=null;turn++;prior='';previous='';seenAt=0;lastRenderedAt=0
}
function trimOverlapPrefix(prevText,nextText){
 if(!prevText||!nextText)return nextText
 const p=String(prevText).trim(),n=String(nextText).trim()
 const maxK=Math.min(28,p.length,n.length)
 for(let k=maxK;k>=4;k--){
   if(p.slice(-k).toLowerCase()===n.slice(0,k).toLowerCase()){
     const rest=n.slice(k).replace(/^[\s,，.。;；:：!！?？]+/,'').trim()
     if(rest.length>=2)return rest
   }
 }
 return n
}
function clean(t){
 return t.replace(/\s+/g,' ').trim()
 .replace(/\b(oh no)(?:-[a-z])?(?:[ ,!-]+oh no(?:-[a-z])?)+/ig,'$1!')
 .replace(/\b([a-z]+(?: [a-z]+){0,5})(?:[,.!?\s-]+\1\b){1,}/ig,'$1')
 .replace(/^\s*(?:uh+|um+|hmm+)[,.… ]*/i,'')
 .replace(/\bfort ?knights?\b|\bfortnites\b/ig,'Fortnite')
 .replace(/\bhill,? climb,? loop\b/ig,'hill climb loop')
}
function shortLines(t){
 let lines=[]
 const width=s=>s.replace(/[^\x00-\xff]/g,'xx').length
 while(width(t)>116){
   let end=0
   for(const ch of t){if(width(t.slice(0,end)+ch)>108)break;end+=ch.length}
   const clause=t.slice(0,end).match(/^.*[。！？；，、]|^.*[.!?;,](?=\s)/u)?.[0]
   const space=t.lastIndexOf(' ',width(t)<138?Math.round(end*.78):end)
   if(clause&&clause.length>end*.36&&t.length-clause.length>=8)end=clause.length
   else if(space>end*.55)end=space
   lines.push(t.slice(0,end).trim());t=t.slice(end).trim()
 }
 return [...lines,t].filter(Boolean)
}
function advance(){
 ticker=null
 const now=Date.now()
 while(queue.length&&now-queue[0].at>LIVE_STALE_MS){
   const expired=queue.shift()
   markUtteranceFailed(expired?.metricKey)
   subtitleLedger.expiredDropped++
 }
 if(!queue.length)return
 // 900ms 最小驻留防闪（积压超过 2.6s 需立刻追实时时除外）
 const backlogAge=now-queue[0].at
 if(lastRenderedAt>0&&now-lastRenderedAt<LIVE_MIN_HOLD_MS&&backlogAge<=2600){
   ticker=setTimeout(advance,LIVE_MIN_HOLD_MS-(now-lastRenderedAt))
   return
 }
 const next=queue.shift()
 if(!next)return
 if(typeof next.voiceIdentity?.isStillValid==='function'&&!next.voiceIdentity.isStillValid()){
   markUtteranceFailed(next.metricKey)
   subtitleLedger.stalePreviewDropped++
   if(queue.length)advance()
   return
 }
 lastRenderedAt=Date.now()
 subtitleLedger.renderedCues++
 const zhLen=(next.value||'').length
 const holdMs=queue.length>=1
   ?Math.min(2000,Math.max(LIVE_MIN_HOLD_MS,850+zhLen*42))
   :Math.min(4600,Math.max(1700,1200+zhLen*85))
 const itemTurn=Number.isFinite(next.turn)?next.turn:turn
 const itemPort=next.port
 const showRet=show(next.value,next.text,false,mergeVoiceIdentityMeta({isPreview:false,utteranceKey:next.utteranceKey,holdMs:holdMs+1400},next.voiceIdentity))
 settleDisplayResult(showRet,confirmed=>{
   const um=next.metricKey?utteranceMetrics.get(next.metricKey):null
   if(!um)return
   if(!confirmed||turn!==itemTurn||(itemPort!==undefined&&host!==itemPort)){
     um.finalFailed=true
     return
   }
   if(typeof next.voiceIdentity?.isStillValid==='function'&&!next.voiceIdentity.isStillValid()){
     um.finalFailed=true
     return
   }
   if(!next.validZh){
     um.finalFailed=true
     return
   }
   const confirmedElapsedMs=Math.max(0,Date.now()-next.at)
   if(confirmedElapsedMs>um.maxFinalElapsedMs)um.maxFinalElapsedMs=confirmedElapsedMs
   if(!um.firstZhRecorded&&Number.isFinite(next.onsetToFirstCharMs)){
     um.firstZhRecorded=true
     subtitleLedger.lastOnsetToFirstCharMs=next.onsetToFirstCharMs
     subtitleLedger.lastOnsetToFirstZhMs=Math.round((next.onsetToFirstCharMs+confirmedElapsedMs)*10)/10
     subtitleLedger.onsetToFirstZhCount++
   }
   um.finalRendered++
   if(!um.finalSettled&&!um.finalFailed&&um.finalExpected>0&&um.finalRendered>=um.finalExpected&&Number.isFinite(next.speechEndToFinalMs)){
     um.finalSettled=true
     subtitleLedger.lastSpeechEndToFinalZhMs=Math.round((next.speechEndToFinalMs+um.maxFinalElapsedMs)*10)/10
     subtitleLedger.speechEndToFinalZhCount++
   }
 })
 ticker=setTimeout(advance,holdMs)
}
// Refine an unfinished cue only when the following window completes it.
function completePhrase(prev,next){
 if(!prev||prev.length+next.length>90||/[.!?…]$/.test(prev))return next
 if(/\bUnreal$/i.test(prev)&&/^engine\b/i.test(next))
   return prev+' '+next.replace(/^engine/i,'Engine')
 if((/\bVisual Studio$/i.test(prev)&&/^Code\b/i.test(next))||
    (/\bGitHub$/i.test(prev)&&/^Copilot\b/i.test(next))||
    (/\bAdobe$/i.test(prev)&&/^Photoshop\b/i.test(next)))return prev+' '+next
 if(/^(?:using|with|use|without|instead of|because of|based on|according to|such as)$/i.test(prev)&&
    !/^(?:and|or|but|so|yes|no|why|what|how|i|he|she|they|we|you)\b/i.test(next))
   return prev+' '+next
 return next
}
function enqueueSpeech(text,lang,port,meta={}){
 const now=Date.now(),current=turn
 const voiceId=meta.voiceIdentity||(typeof snapshotVoiceIdentity==='function'?snapshotVoiceIdentity(port):null)
 const sStart=Number.isFinite(meta.sampleStart)?meta.sampleStart:null
 const hasUttId=(meta.utteranceId!==undefined&&meta.utteranceId!==null&&meta.utteranceId!=='')
 const sharedMetricKey=hasUttId?('t'+current+'-u'+meta.utteranceId):(sStart!==null?('t'+current+'-s'+sStart):null)
 if(meta.isPreview){
   if(sStart!==null&&(sStart<=lastFinalSampleStart||finalizedSamples.has(sStart))){subtitleLedger.stalePreviewDropped++;return}
   const p=clean(text)
   if(!p||p.length<4)return
   subtitleLedger.previewRevsTotal++
   const pSeq=++utteranceSeq
   const uKey=sStart!==null?('u-'+sStart):('p-'+pSeq)
   const mKey=sharedMetricKey||('t'+current+'-p'+pSeq)
   const um=getUtteranceMetric(mKey)
   if(!um.firstZhRecorded&&Number.isFinite(meta.onsetToFirstCharMs))subtitleLedger.lastOnsetToFirstCharMs=meta.onsetToFirstCharMs
   const pStartAt=Date.now()
   call({op:'translate',kind:'voice',text:p,lang,context:'',emotion:meta.emotion||'',traceId:(meta.traceId||('vp-'+now))+'-p',source:'voice_preview'}).then(tr=>{
     if(host!==port||turn!==current||!isValidTranslatedVoice(tr,p,lang)||queue.length)return
     if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid()){subtitleLedger.stalePreviewDropped++;return}
     // Block late truncated preview drafts from overwriting an already-rendered final cue!
     if(pSeq<lastFinalSeq||(sStart!==null&&(sStart<=lastFinalSampleStart||finalizedSamples.has(sStart)))||(lastFinalAt>0&&now<=lastFinalAt)){
       subtitleLedger.stalePreviewDropped++;return
     }
     const showRet=show(tr.value,p,false,mergeVoiceIdentityMeta({isPreview:true,utteranceKey:uKey,holdMs:3600},voiceId))
     settleDisplayResult(showRet,confirmed=>{
       if(!confirmed||host!==port||turn!==current)return
       if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid())return
       if(!um.firstZhRecorded&&Number.isFinite(meta.onsetToFirstCharMs)){
         um.firstZhRecorded=true
         subtitleLedger.lastOnsetToFirstCharMs=meta.onsetToFirstCharMs
         subtitleLedger.lastOnsetToFirstZhMs=Math.round((meta.onsetToFirstCharMs+Math.max(0,Date.now()-pStartAt))*10)/10
         subtitleLedger.onsetToFirstZhCount++
       }
     })
   }).catch(()=>{})
   return
 }
 subtitleLedger.asrReceived++
 if(Number.isFinite(meta.speechEndToFinalMs))subtitleLedger.lastSpeechEndToFinalMs=meta.speechEndToFinalMs
 let t=clean(text)
 const key=t.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
 if(!key||key===previous&&now-seenAt<5800){subtitleLedger.dedupSkipped++;return}
 if(previous.endsWith(key)&&key.length>10&&now-seenAt<4700){subtitleLedger.dedupSkipped++;return}
 const fSeq=++utteranceSeq
 lastFinalSeq=fSeq
 lastFinalAt=now
 if(sStart!==null){
   if(sStart>lastFinalSampleStart)lastFinalSampleStart=sStart
   finalizedSamples.add(sStart)
   if(finalizedSamples.size>256)finalizedSamples.delete(finalizedSamples.values().next().value)
 }
 const uKey=sStart!==null?('u-'+sStart):('f-'+fSeq)
 const mKey=sharedMetricKey||('t'+current+'-f'+fSeq)
 const um=getUtteranceMetric(mKey)
 if(!um.firstZhRecorded&&Number.isFinite(meta.onsetToFirstCharMs))subtitleLedger.lastOnsetToFirstCharMs=meta.onsetToFirstCharMs
 if(now-seenAt>=5500||priorLang!==lang)prior=''
 if(lang==='en'&&now-seenAt<4500)t=completePhrase(prior,t)
 else if(prior&&now-seenAt<4500)t=trimOverlapPrefix(prior,t)
 const prevPriorForCtx=(prior&&now-seenAt<4500)?prior.slice(-60):''
 priorLang=lang
 previous=key;seenAt=now
 if(lang==='en'&&/\bnot\b/i.test(t)&&/\b(?:un|in)distinguishable\b/i.test(t)){
   resetSpeech();t=joinSpeech(t,lang);resetSpeech()
 }
 const baseTrace=meta.traceId||('vc-'+now+'-'+current)
 // Keep one natural clause together (up to 140 chars EN) so multi-line captions read smoothly without mid-sentence chopping.
 const lines=t.startsWith('Correction:')?[t]:t.split(/(?<!\b(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|e\.g|i\.e)\.)(?<!\b[A-Z]\.)(?<=[.!?。！？])\s+(?=[A-Z])/u)
   .flatMap(s=>lang==='en'&&s.length<=140?[s]:shortLines(s))
 um.finalExpected=lines.length
 um.finalRendered=0
 um.finalFailed=false
 um.finalSettled=false
 let partIdx=0
 for(const line of lines){
   const tid=baseTrace+'-'+(++partIdx)
   // 全语种 4.5s 内轻量承接上一句末尾 60 字上下文
   const context=partIdx===1?prevPriorForCtx:prior.slice(-60)
   prior=line.slice(-60)
   subtitleLedger.mtSubmitted++
   const cueKey=partIdx===1?uKey:(uKey+'-'+partIdx)
   const streamMeta={turn,host,seq:fSeq,text:line,lang,utteranceKey:cueKey,voiceIdentity:voiceId,metricKey:mKey,onsetToFirstCharMs:meta.onsetToFirstCharMs,startedAt:now,done:false}
   activeVoiceStream.set(tid,streamMeta)
   if(activeVoiceStream.size>24)activeVoiceStream.delete(activeVoiceStream.keys().next().value)
   const job=call({op:'translate',kind:'voice',text:line,lang,context,emotion:meta.emotion||'',traceId:tid,source:'voice_main'}).catch(()=>null)
   chain=chain.then(async()=>{
     let timer
     const tr=await Promise.race([job,new Promise(resolve=>{timer=setTimeout(()=>resolve({__timedOut:true}),Math.max(0,now+4200-Date.now()))})])
     clearTimeout(timer)
     streamMeta.done=true
     activeVoiceStream.delete(tid)
     if(host!==port||turn!==current){um.finalFailed=true;return}
     if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid()){um.finalFailed=true;subtitleLedger.stalePreviewDropped++;return}
     if(!tr||tr.__timedOut||Date.now()-now>LIVE_STALE_MS+1000){
       um.finalFailed=true
       subtitleLedger.mtTimedOut++
       return
     }
     if(tr.error){
       um.finalFailed=true
       subtitleLedger.mtError++;last='听译 · '+tr.error
       return
     }
     const validZh=isValidTranslatedVoice(tr,line,lang)
     if(!validZh)um.finalFailed=true
     subtitleLedger.mtCompleted++
     // 直播实时字幕严禁录像回放：队列上限 2 句，丢旧保新
     while(queue.length>=LIVE_QUEUE_MAX){
       const dropped=queue.shift()
       markUtteranceFailed(dropped?.metricKey)
       subtitleLedger.queueDropped++
     }
     queue.push({text:line,value:tr.value||line,validZh,turn:current,port,at:now,traceId:tid,utteranceKey:cueKey,metricKey:mKey,onsetToFirstCharMs:meta.onsetToFirstCharMs,speechEndToFinalMs:meta.speechEndToFinalMs,vadEmitMs:meta.vadEmitMs??null,asrMs:meta.asrMs??null,voiceIdentity:voiceId})
     if(!ticker)advance()
   }).catch(()=>{um.finalFailed=true})
 }
}
