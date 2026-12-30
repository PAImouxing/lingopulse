let priorLang='',prior='',previous='',seenAt=0,turn=0,queue=[],ticker,chain=Promise.resolve()
let utteranceSeq=0,lastFinalSeq=0,lastFinalAt=0,lastFinalSampleStart=-1,lastRenderedAt=0
let currentCue=null,activeAsrEpoch=-1
const finalizedSamples=new Set()
const LIVE_QUEUE_MAX=2,LIVE_STALE_MS=4500,LIVE_BACKLOG_STALE_MS=3200,PREVIEW_STALE_MS=1800,LIVE_MIN_HOLD_MS=1500
const HOLD_MIN_MS=1500,HOLD_MAX_MS=4600,HOLD_BACKLOG_CAP_MS=2600
const NO_SPACE_LANGS=new Set(['zh','yue','ja','th','lo','my','km'])
const CJK_OR_NO_SPACE_RE=/[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f\u0e80-\u0eff\u1000-\u109f\u1780-\u17ff]/
const HAN_CHAR_RE=/[\u3400-\u9fff]/g
const NON_ZH_FOREIGN_SCRIPT_RE=/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0370-\u03ff\u0590-\u05ff]/
const TECH_TOKEN_RE=/^(?:[A-Z]{2,8}|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|v?\d+(?:\.\d+)+|(?:RTX|GTX|RX|CUDA|DDR|FP|BF|INT|IQ|Q)\d[A-Za-z0-9_]*|[A-Za-z0-9._-]+\.(?:js|ts|py|md|json|exe|dll|zip|gguf|onnx|html|css|sh|ps1))$/
function isChineseWithoutForeignClause(text,lang=''){
 const s=String(text||'').trim()
 if(!s)return false
 const rawLg=String(lang||'').trim().replaceAll('_','-').toLowerCase()
 let lg=(rawLg==='zh-yue'||rawLg.startsWith('zh-yue-'))?'yue':rawLg.split('-')[0]
 if(lg==='cmn'||lg==='zho'||lg==='chi')lg='zh'
 else if(lg==='jpn')lg='ja'
 else if(lg==='kor')lg='ko'
 // 日/韩/俄/泰/粤等显式非普通话语种不直接跳过翻译（防止日语纯汉字词误判）
 if(lg&&lg!=='auto'&&lg!=='zh')return false
 if(NON_ZH_FOREIGN_SCRIPT_RE.test(s))return false
 const hanCount=(s.match(HAN_CHAR_RE)||[]).length
 if(hanCount<2&&!(lg==='zh'&&hanCount>=1))return false
 // 提取非中文连续字母词（剔除 URL、纯数字、缩写与技术代码词）
 const cleaned=s.replace(/https?:\/\/\S+/gi,' ')
 const rawTokens=cleaned.match(/[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9._+-]*/g)||[]
 const latinWords=rawTokens
   .filter(w=>w.length>=2&&!TECH_TOKEN_RE.test(w)&&!/^(?:ok|okay|hi|hey|gg|vs|pm|am|id|ui|ux|ai|os|pc|tv|ip)$/i.test(w))
 const ordinaryCount=latinWords.length
 const nonHanLetters=latinWords.reduce((sum,w)=>sum+((w.match(/\p{L}/gu)||[]).length),0)
 // 若存在 2+ 个普通外语词（如 “我觉得 this feature is awesome” 或 “他讲了 really good”），交回翻译
 const hasForeignPhrase=/(?:^|[\s,，:："'“”「」（）()])([a-zÀ-ÖØ-öø-ÿ]{2,}\s+[a-zÀ-ÖØ-öø-ÿ]+(?:\s+[a-zÀ-ÖØ-öø-ÿ]+)?)(?:$|[\s,，.。!！?？"'“”「」（）()])/i.test(cleaned)
 if(hasForeignPhrase&&ordinaryCount>=2)return false
 if(ordinaryCount>=3)return false
 if(lg==='zh')return ordinaryCount<=2&&hanCount>=nonHanLetters*0.25
 return hanCount>=2&&ordinaryCount<=2&&hanCount/(hanCount+nonHanLetters)>=0.45
}
const FULLWIDTH_RE=/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/
const WIDE_READ_RE=/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0e00-\u0e7f]/
function displayWidth(s){
 let w=0
 for(const ch of String(s||'')){
   if(/\p{M}/u.test(ch))continue
   w+=FULLWIDTH_RE.test(ch)?2:1
 }
 return w
}
function readableUnits(s){
 const cleanText=String(s||'').replace(/\s+/g,'')
 let wide=0,narrow=0
 for(const ch of cleanText){
   if(/\p{M}/u.test(ch))continue
   if(WIDE_READ_RE.test(ch))wide++
   else narrow++
 }
 return wide+narrow/2.2
}
function computeCueHoldMs(text,hasBacklog=false){
 const base=Math.min(HOLD_MAX_MS,Math.max(HOLD_MIN_MS,Math.round(1000+readableUnits(text)*95)))
 return hasBacklog?Math.min(HOLD_BACKLOG_CAP_MS,base):base
}
function getPreviewAgeMs(meta,now){
 const recAt=Number.isFinite(meta?.receivedAt)?meta.receivedAt:now
 const asrWall=Number.isFinite(meta?.asrTotalWallMs)?Math.max(0,meta.asrTotalWallMs):0
 return asrWall+Math.max(0,now-recAt)
}
function getFinalAgeMs(item,now){
 const recAt=Number.isFinite(item?.asrReceivedAt)?item.asrReceivedAt:(Number.isFinite(item?.at)?item.at:now)
 const speechAge=Number.isFinite(item?.speechEndToFinalMs)?Math.max(0,item.speechEndToFinalMs):0
 return speechAge+Math.max(0,now-recAt)
}
function isStaleAsrEpoch(ep){
 return Number.isInteger(ep)&&ep>=0&&activeAsrEpoch>=0&&ep<activeAsrEpoch
}
function noteAsrEpoch(ep){
 if(Number.isInteger(ep)&&ep>activeAsrEpoch)activeAsrEpoch=ep
}
function canShowPreviewCue(meta,pSeq,sStart,uKey,now){
 if(isStaleAsrEpoch(meta?.epoch))return false
 if(sStart!==null&&(sStart<=lastFinalSampleStart||finalizedSamples.has(sStart)))return false
 if(pSeq<lastFinalSeq)return false
 if(lastFinalAt>0&&Number.isFinite(meta?.startedAt)&&meta.startedAt<lastFinalAt)return false
 if(getPreviewAgeMs(meta,now)>PREVIEW_STALE_MS)return false
 if(queue.length>0)return false
 if(currentCue?.isFinal){
   if((uKey&&currentCue.utteranceKey&&uKey===currentCue.utteranceKey)||(sStart!==null&&currentCue.sampleStart!==null&&sStart===currentCue.sampleStart))return false
   if(now<currentCue.protectedUntil)return false
 }
 return true
}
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
 const now=Date.now()
 if(isStaleAsrEpoch(meta.epoch)||meta.seq<lastFinalSeq)return
 if(currentCue?.isFinal&&((meta.utteranceKey&&currentCue.utteranceKey===meta.utteranceKey)||(meta.sampleStart!==null&&currentCue.sampleStart!==null&&meta.sampleStart===currentCue.sampleStart)||now<currentCue.protectedUntil))return
 if(getPreviewAgeMs(meta,now)>PREVIEW_STALE_MS)return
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
 utteranceSeq=0;lastFinalSeq=0;lastFinalAt=0;lastFinalSampleStart=-1;lastRenderedAt=0;currentCue=null;activeAsrEpoch=-1
 finalizedSamples.clear();activeVoiceStream.clear();utteranceMetrics.clear()
}
function flushLiveSync(opts={}){
 const resetSamples=opts?.resetSamples!==false
 for(const item of queue)markUtteranceFailed(item?.metricKey)
 const dropped=queue.length
 queue=[]
 if(dropped)subtitleLedger.expiredDropped+=dropped
 clearTimeout(ticker);ticker=null;turn++;chain=Promise.resolve()
 prior='';previous='';seenAt=0;lastRenderedAt=0;currentCue=null
 activeVoiceStream.clear()
 if(resetSamples){
   utteranceSeq=0;lastFinalSeq=0;lastFinalAt=0;lastFinalSampleStart=-1;activeAsrEpoch=-1
   finalizedSamples.clear();utteranceMetrics.clear()
 }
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
function clean(t,lang=''){
 const rawLg=String(lang||'').trim().replaceAll('_','-').toLowerCase()
 let lg=(rawLg==='zh-yue'||rawLg.startsWith('zh-yue-'))?'yue':rawLg.split('-')[0]
 if(lg==='cmn'||lg==='zho'||lg==='chi')lg='zh'
 else if(lg==='jpn')lg='ja'
 else if(lg==='kor')lg='ko'
 let s=String(t||'').replace(/\s+/g,' ').trim()
 if(!lg||lg==='en'){
   s=s.replace(/\b(oh no)(?:-[a-z])?(?:[ ,!-]+oh no(?:-[a-z])?)+/ig,'$1!')
      .replace(/\b([a-z]+(?: [a-z]+){0,5})(?:[,.!?\s-]+\1\b){1,}/ig,'$1')
      .replace(/^\s*(?:uh+|um+|hmm+)[,.… ]*/i,'')
      .replace(/\bfort ?knights?\b|\bfortnites\b/ig,'Fortnite')
      .replace(/\bhill,? climb,? loop\b/ig,'hill climb loop')
 }
 return s.trim()
}
function isNoSpaceScript(text,lang=''){
 const rawLg=String(lang||'').trim().replaceAll('_','-').toLowerCase()
 let lg=(rawLg==='zh-yue'||rawLg.startsWith('zh-yue-'))?'yue':rawLg.split('-')[0]
 if(lg==='cmn'||lg==='zho'||lg==='chi')lg='zh'
 else if(lg==='jpn')lg='ja'
 else if(lg==='kor')lg='ko'
 if(NO_SPACE_LANGS.has(lg))return true
 if(lg==='ko')return true
 return CJK_OR_NO_SPACE_RE.test(String(text||''))
}
function splitMultilingualSentences(text,lang=''){
 const raw=String(text||'').trim()
 if(!raw)return []
 const abbrev=/^(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|e\.g|i\.e|etc|z\.B|d\.h|M|Mme|Mlle|[A-Z])\.$/u
 const parts=[]
 let start=0
 const chars=[...raw]
 let pos=0
 const offsets=[]
 for(const ch of chars){offsets.push(pos);pos+=ch.length}
 offsets.push(pos)
 for(let i=0;i<chars.length;i++){
   const ch=chars[i]
   const endPos=offsets[i+1]
   // CJK / fullwidth sentence enders split with or without trailing whitespace
   if(/[。！？]/.test(ch)){
     const next=chars[i+1]||''
     if(/[。！？）」』”’"]/.test(next))continue
     const seg=raw.slice(start,endPos).trim()
     if(seg)parts.push(seg)
     start=endPos
     while(start<raw.length&&/\s/.test(raw[start]))start++
     continue
   }
   // Space-delimited sentence enders (. ! ?) across Latin, Cyrillic, Greek, accented scripts, etc.
   if(/[.!?]/.test(ch)){
     const nextCh=chars[i+1]||''
     if(/[.!?'"”’)\]]/.test(nextCh))continue
     const afterWs=raw.slice(endPos).match(/^\s+/)
     if(!afterWs)continue
     const nextNonWs=raw.slice(endPos+afterWs[0].length,endPos+afterWs[0].length+4)
     if(!/^[\p{L}\p{N}¿¡"'“‘(]/u.test(nextNonWs))continue
     const beforeTok=raw.slice(start,endPos).match(/([^\s]+)$/)?.[1]||''
     if(ch==='.'&&abbrev.test(beforeTok))continue
     const seg=raw.slice(start,endPos).trim()
     if(seg)parts.push(seg)
     start=endPos+afterWs[0].length
   }
 }
 const tail=raw.slice(start).trim()
 if(tail)parts.push(tail)
 return parts.length?parts:[raw]
}
function mergeShortSentences(sentences,lang=''){
 if(!sentences||sentences.length<=1)return sentences||[]
 const out=[]
 for(const seg of sentences){
   const s=String(seg||'').trim()
   if(!s)continue
   if(!out.length){out.push(s);continue}
   const prev=out[out.length-1]
   const noSpace=NO_SPACE_LANGS.has(String(lang||'').split(/[-_]/)[0].toLowerCase())&&CJK_OR_NO_SPACE_RE.test(prev+s)
   const joined=noSpace?(prev+s):(prev+' '+s)
   const limit=isNoSpaceScript(joined,lang)?80:92
   if(displayWidth(joined)<=limit)out[out.length-1]=joined
   else out.push(s)
 }
 return out
}
function shortLines(t,lang=''){
 const s=String(t||'').trim()
 if(!s)return []
 const cjkMode=isNoSpaceScript(s,lang)
 const maxW=cjkMode?84:94
 const targetW=cjkMode?78:90
 const lines=[]
 let rest=s
 while(displayWidth(rest)>maxW){
   let end=0,acc=0
   for(const ch of rest){
     const cw=/\p{M}/u.test(ch)?0:(FULLWIDTH_RE.test(ch)?2:1)
     if(acc+cw>targetW&&end>0)break
     acc+=cw
     end+=ch.length
   }
   const head=rest.slice(0,end)
   let cut=-1
   // 1) Prefer natural clause / sentence punctuation
   const puncMatch=cjkMode
     ?head.match(/^.*[。！？；，、・：]|^.*[.!?;,:](?=\s)/u)
     :head.match(/^.*[.!?;,—–](?=\s)|^.*,(?=\s)/u)
   if(puncMatch&&puncMatch[0].length>=end*0.38&&rest.length-puncMatch[0].length>=4){
     cut=puncMatch[0].length
   }
   // 2) For space-delimited languages (or Korean / embedded Latin words), break on word boundary
   if(cut<0){
     const minSpaceRatio=cjkMode?0.52:0.4
     const lastSpace=head.lastIndexOf(' ')
     if(lastSpace>=Math.floor(end*minSpaceRatio))cut=lastSpace
   }
   // 3) For mixed CJK+Latin text, avoid chopping inside an ASCII/Latin word
   if(cut<0&&cjkMode){
     const nextCh=rest[end]||''
     if(/[A-Za-z0-9]/.test(rest[end-1]||'')&&/[A-Za-z0-9]/.test(nextCh)){
       let back=end
       while(back>Math.floor(end*0.45)&&/[A-Za-z0-9]/.test(rest[back-1]||''))back--
       if(back>Math.floor(end*0.45))cut=back
     }
   }
   // 4) Hard fallback on code-point boundary (never mid-surrogate, never infinite loop)
   if(cut<=0)cut=end>0?end:(rest.codePointAt(0)>0xffff?2:1)
   const piece=rest.slice(0,cut).trim()
   if(piece)lines.push(piece)
   rest=rest.slice(cut).trim()
 }
 if(rest)lines.push(rest)
 return lines
}
function chunkFinalText(text,lang=''){
 const s=String(text||'').trim()
 if(!s)return []
 if(s.startsWith('Correction:'))return [s]
 const sentences=mergeShortSentences(splitMultilingualSentences(s,lang),lang)
 return sentences.flatMap(seg=>{
   const limit=isNoSpaceScript(seg,lang)?84:94
   return displayWidth(seg)<=limit?[seg]:shortLines(seg,lang)
 })
}
function advance(){
 ticker=null
 const now=Date.now()
 while(queue.length){
   const age=getFinalAgeMs(queue[0],now)
   const isColdFirstCue=subtitleLedger.renderedCues===0&&queue.length===1&&Math.max(0,now-(queue[0].asrReceivedAt||queue[0].at||now))<1800
   const staleCap=queue.length>1?LIVE_BACKLOG_STALE_MS:LIVE_STALE_MS
   if(age>staleCap&&!isColdFirstCue){
     const expired=queue.shift()
     markUtteranceFailed(expired?.metricKey)
     subtitleLedger.expiredDropped++
     continue
   }
   break
 }
 if(!queue.length)return
 const head=queue[0]
 // 严格丢弃已过期或乱序倒退的旧句（保留同一句后续 partIndex）
 if(currentCue?.isFinal){
   const sameSample=head.sampleStart!==null&&currentCue.sampleStart!==null&&head.sampleStart===currentCue.sampleStart
   const olderSample=head.sampleStart!==null&&currentCue.sampleStart!==null&&head.sampleStart<currentCue.sampleStart
   const olderSeq=!sameSample&&head.sampleStart===null&&Number.isFinite(head.seq)&&Number.isFinite(currentCue.seq)&&head.seq<currentCue.seq
   const staleSamePart=sameSample&&Number.isFinite(head.partIndex)&&Number.isFinite(currentCue.partIndex)&&head.partIndex<=currentCue.partIndex
   if(olderSample||olderSeq||staleSamePart){
     const dropped=queue.shift()
     markUtteranceFailed(dropped?.metricKey)
     subtitleLedger.stalePreviewDropped++
     if(queue.length)advance()
     return
   }
   // 统一阅读保护期：严禁积压绕过最小 1500ms 保护
   if(now<currentCue.protectedUntil){
     ticker=setTimeout(advance,Math.max(16,currentCue.protectedUntil-now))
     return
   }
 }else if(lastRenderedAt>0&&now-lastRenderedAt<LIVE_MIN_HOLD_MS){
   ticker=setTimeout(advance,Math.max(16,LIVE_MIN_HOLD_MS-(now-lastRenderedAt)))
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
 const shownAt=Date.now()
 lastRenderedAt=shownAt
 subtitleLedger.renderedCues++
 const holdMs=computeCueHoldMs(next.value||next.text||'',queue.length>=1)
 const protectedUntil=shownAt+LIVE_MIN_HOLD_MS
 const prevCue=currentCue
 currentCue={
   sampleStart:next.sampleStart??null,
   utteranceKey:next.utteranceKey||null,
   partIndex:Number.isFinite(next.partIndex)?next.partIndex:1,
   seq:Number.isFinite(next.seq)?next.seq:0,
   isFinal:true,
   shownAt,
   protectedUntil,
   holdMs
 }
 const itemTurn=Number.isFinite(next.turn)?next.turn:turn
 const itemPort=next.port
 const showRet=show(next.value,next.text,false,mergeVoiceIdentityMeta({isPreview:false,utteranceKey:next.utteranceKey,holdMs:holdMs+1400},next.voiceIdentity))
 const myCueRef=currentCue
 settleDisplayResult(showRet,confirmed=>{
   if(!confirmed){
     if(currentCue===myCueRef)currentCue=prevCue
   }else if(currentCue===myCueRef){
     const ackAt=Date.now()
     myCueRef.shownAt=ackAt
     myCueRef.protectedUntil=ackAt+LIVE_MIN_HOLD_MS
   }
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
 if(isStaleAsrEpoch(meta.epoch)){subtitleLedger.stalePreviewDropped++;return}
 noteAsrEpoch(meta.epoch)
 const asrReceivedAt=Number.isFinite(meta.receivedAt)?meta.receivedAt:now
 const voiceId=meta.voiceIdentity||(typeof snapshotVoiceIdentity==='function'?snapshotVoiceIdentity(port):null)
 const sStart=Number.isFinite(meta.sampleStart)?meta.sampleStart:null
 const hasUttId=(meta.utteranceId!==undefined&&meta.utteranceId!==null&&meta.utteranceId!=='')
 const sharedMetricKey=hasUttId?('t'+current+'-u'+meta.utteranceId):(sStart!==null?('t'+current+'-s'+sStart):null)
 if(meta.isPreview){
   const pSeq=++utteranceSeq
   const uKey=sStart!==null?('u-'+sStart):('p-'+pSeq)
   const previewMeta={epoch:meta.epoch,asrTotalWallMs:meta.asrTotalWallMs,receivedAt:asrReceivedAt,startedAt:now}
   // 在发起 MT 翻译前直接丢弃过期/被保护期挡掉的预览，省掉无效 GPU 翻译负载
   if(!canShowPreviewCue(previewMeta,pSeq,sStart,uKey,now)){subtitleLedger.stalePreviewDropped++;return}
   const p=clean(text,lang)
   if(!p||displayWidth(p)<4)return
   // 纯中文（或仅夹杂少量品牌/型号/缩写词）预览直接展示中文，不调 MT 翻中文
   if(isChineseWithoutForeignClause(p,lang)){
     subtitleLedger.previewRevsTotal++
     const showRet=show(p,'',false,mergeVoiceIdentityMeta({isPreview:true,utteranceKey:uKey,holdMs:3600},voiceId))
     settleDisplayResult(showRet,confirmed=>{
       if(!confirmed||host!==port||turn!==current)return
       if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid())return
       if(!currentCue?.isFinal){
         currentCue={sampleStart:sStart,utteranceKey:uKey,partIndex:0,seq:pSeq,isFinal:false,shownAt:Date.now(),protectedUntil:0,holdMs:0}
       }
     })
     return
   }
   subtitleLedger.previewRevsTotal++
   const mKey=sharedMetricKey||('t'+current+'-p'+pSeq)
   const um=getUtteranceMetric(mKey)
   if(!um.firstZhRecorded&&Number.isFinite(meta.onsetToFirstCharMs))subtitleLedger.lastOnsetToFirstCharMs=meta.onsetToFirstCharMs
   const pStartAt=Date.now()
   call({op:'translate',kind:'voice',text:p,lang,context:'',emotion:meta.emotion||'',traceId:(meta.traceId||('vp-'+now))+'-p',source:'voice_preview'}).then(tr=>{
     const doneNow=Date.now()
     if(host!==port||turn!==current||!isValidTranslatedVoice(tr,p,lang))return
     if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid()){subtitleLedger.stalePreviewDropped++;return}
     if(!canShowPreviewCue(previewMeta,pSeq,sStart,uKey,doneNow)){
       subtitleLedger.stalePreviewDropped++;return
     }
     const showRet=show(tr.value,p,false,mergeVoiceIdentityMeta({isPreview:true,utteranceKey:uKey,holdMs:3600},voiceId))
     settleDisplayResult(showRet,confirmed=>{
       if(!confirmed||host!==port||turn!==current)return
       if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid())return
       if(!currentCue?.isFinal){
         currentCue={sampleStart:sStart,utteranceKey:uKey,partIndex:0,seq:pSeq,isFinal:false,shownAt:Date.now(),protectedUntil:0,holdMs:0}
       }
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
 let t=clean(text,lang)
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
 const lines=chunkFinalText(t,lang)
 um.finalExpected=lines.length
 um.finalRendered=0
 um.finalFailed=false
 um.finalSettled=false
 let partIdx=0
 for(const line of lines){
   const myPartIdx=++partIdx
   const tid=baseTrace+'-'+myPartIdx
   // 全语种 4.5s 内轻量承接上一句末尾 60 字上下文
   const context=myPartIdx===1?prevPriorForCtx:prior.slice(-60)
   prior=line.slice(-60)
   const cueKey=myPartIdx===1?uKey:(uKey+'-'+myPartIdx)
   // 纯中文（或仅夹杂少量品牌/缩写/型号）跳过 MT，直接按正常阅读保护队列展示单行中文
   if(isChineseWithoutForeignClause(line,lang)){
     const cueText=line
     chain=chain.then(async()=>{
       if(host!==port||turn!==current){um.finalFailed=true;return}
       if(typeof voiceId?.isStillValid==='function'&&!voiceId.isStillValid()){um.finalFailed=true;subtitleLedger.stalePreviewDropped++;return}
       while(queue.length>=LIVE_QUEUE_MAX){
         const dropped=queue.shift()
         markUtteranceFailed(dropped?.metricKey)
         subtitleLedger.queueDropped++
       }
       queue.push({text:'',value:cueText,validZh:true,turn:current,port,at:now,asrReceivedAt,seq:fSeq,sampleStart:sStart,partIndex:myPartIdx,epoch:meta.epoch,traceId:tid,utteranceKey:cueKey,metricKey:mKey,onsetToFirstCharMs:meta.onsetToFirstCharMs,speechEndToFinalMs:meta.speechEndToFinalMs,vadEmitMs:meta.vadEmitMs??null,asrMs:meta.asrMs??null,asrTotalWallMs:meta.asrTotalWallMs??null,voiceIdentity:voiceId})
       if(!ticker)advance()
     }).catch(()=>{um.finalFailed=true})
     continue
   }
   subtitleLedger.mtSubmitted++
   const streamMeta={turn,host,seq:fSeq,sampleStart:sStart,epoch:meta.epoch,asrTotalWallMs:meta.asrTotalWallMs,receivedAt:asrReceivedAt,text:line,lang,utteranceKey:cueKey,voiceIdentity:voiceId,metricKey:mKey,onsetToFirstCharMs:meta.onsetToFirstCharMs,startedAt:now,done:false}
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
     queue.push({text:line,value:tr.value||line,validZh,turn:current,port,at:now,asrReceivedAt,seq:fSeq,sampleStart:sStart,partIndex:myPartIdx,epoch:meta.epoch,traceId:tid,utteranceKey:cueKey,metricKey:mKey,onsetToFirstCharMs:meta.onsetToFirstCharMs,speechEndToFinalMs:meta.speechEndToFinalMs,vadEmitMs:meta.vadEmitMs??null,asrMs:meta.asrMs??null,asrTotalWallMs:meta.asrTotalWallMs??null,voiceIdentity:voiceId})
     if(!ticker)advance()
   }).catch(()=>{um.finalFailed=true})
 }
}
