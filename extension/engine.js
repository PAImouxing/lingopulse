const send=m=>chrome.runtime.sendMessage(m)
const models=new Map(), cache=new Map()
const recent=globalThis.QuickLRU?new QuickLRU({maxSize:2400,maxAge:180000}):new Map()
const pendingChat=new Map()
const ENGINE_EPOCH_RE=/^ep-[0-9a-f]{16}$/
let currentEngineEpoch=''
let engineCacheFrozen=true
const ENGINE_DISABLED_ACTIVE_ROUTE=Object.freeze({enabled:false,profile:'off',sourceLang:'',aliases:Object.freeze([])})
const ENGINE_VALID_ACTIVE_PROFILES=new Set(['game_pro','academic_strict','tech_dev'])
let currentEngineActiveRoute=ENGINE_DISABLED_ACTIVE_ROUTE
let engineHostSupportsActiveRoute=false
let engineRevision=0
let lastAppliedEpochSeq=-1
let sawEpochBroadcast=false
const MAX_RETIRED_BOOT_IDS=32
let currentWorkerBootId=''
let currentWorkerBootGen=0
let ownerConflictFrozen=false
const retiredWorkerBootIds=new Set()
let retiredOverflowed=false
const activeColdTrackers=new Set()
function isUsableResp(x){return Boolean(x&&x.ok!==false&&!x.error&&!x.staleEpoch&&!x.expired&&!x.cancelled&&!x.dropped&&!x.fallback&&!x.terminal)}
function isColdTrackerStale(t){
 return Boolean(t&&(t.stale||(t.boundEpoch&&(engineCacheFrozen||t.boundRevision!==engineRevision||t.boundEpoch!==currentEngineEpoch||!ENGINE_EPOCH_RE.test(currentEngineEpoch)))))
}
function retireWorkerBootId(id){
 if(!id||retiredWorkerBootIds.has(id))return
 if(retiredWorkerBootIds.size>=MAX_RETIRED_BOOT_IDS){
   retiredOverflowed=true
   return
 }
 retiredWorkerBootIds.add(id)
}
function freezeEngineEpoch(){
 engineRevision++
 engineCacheFrozen=true
 currentEngineEpoch=''
 currentEngineActiveRoute=ENGINE_DISABLED_ACTIVE_ROUTE
 engineHostSupportsActiveRoute=false
 globalThis.DRAGON_LAB_TRANSLATION_EPOCH=''
 for(const t of activeColdTrackers){if(t.boundEpoch)t.stale=true}
 clearEngineCaches()
}
function normalizeEngineDomainHint(dh){
 const s=typeof dh==='string'?dh.trim().toLowerCase():''
 return s.length<=64?s:''
}
function normalizeEngineLang(lang){
 const s=typeof lang==='string'?lang.trim().toLowerCase().replaceAll('_','-'):''
 if(!s)return 'auto'
 return s.split('-',1)[0].slice(0,12)
}
function parseEngineActiveRoute(raw){
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||typeof raw.enabled!=='boolean'){
   return {supported:false,route:ENGINE_DISABLED_ACTIVE_ROUTE}
 }
 if(raw.enabled!==true)return {supported:true,route:ENGINE_DISABLED_ACTIVE_ROUTE}
 const profile=typeof raw.profile==='string'?raw.profile.trim():''
 const rawLang=typeof raw.sourceLang==='string'?raw.sourceLang.trim():''
 if(!rawLang||rawLang.length>16||!/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})*$/.test(rawLang)){
   return {supported:false,route:ENGINE_DISABLED_ACTIVE_ROUTE}
 }
 const sourceLang=normalizeEngineLang(rawLang)
 if(!ENGINE_VALID_ACTIVE_PROFILES.has(profile)||!sourceLang||sourceLang==='auto'){
   return {supported:false,route:ENGINE_DISABLED_ACTIVE_ROUTE}
 }
 if(!Array.isArray(raw.aliases)){
   return {supported:false,route:ENGINE_DISABLED_ACTIVE_ROUTE}
 }
 const seen=new Set(),aliases=[]
 for(const a of raw.aliases){
   if(typeof a!=='string'||!a||a.length>64||!/^[a-z0-9_]+$/.test(a))return {supported:false,route:ENGINE_DISABLED_ACTIVE_ROUTE}
   if(!seen.has(a)){seen.add(a);aliases.push(a)}
 }
 return {supported:true,route:Object.freeze({enabled:true,profile,sourceLang,aliases:Object.freeze(aliases)})}
}
function engineActiveRouteSig(route){
 if(!route||route.enabled!==true)return 'off'
 return `${route.profile}|${route.sourceLang}|${[...route.aliases].sort().join(',')}`
}
function isProDomainHintStr(dh){
 const s=normalizeEngineDomainHint(dh)
 return Boolean(s&&/^(?:game:|academic(?::|$)|tech(?::|$))/.test(s))
}
function isEngineActiveRouteAliasMatch(dh,lang,kind,route=currentEngineActiveRoute){
 if(kind==='voice'||kind==='image')return false
 if(!route||route.enabled!==true||!route.sourceLang||!Array.isArray(route.aliases)||!route.aliases.length)return false
 const s=normalizeEngineDomainHint(dh)
 if(!s||!route.aliases.includes(s))return false
 return normalizeEngineLang(lang)===route.sourceLang
}
function canUseEngineCache(){return !engineCacheFrozen&&ENGINE_EPOCH_RE.test(currentEngineEpoch)}
function clearEngineCaches(){
 recent.clear?.()
 cache.clear()
 pendingChat.clear()
 globalThis.__lingoLocalCache?.clearMem?.()
}
function applyTranslationEpochSync(m,isBroadcast=false){
 const rawBootId=typeof m?.workerBootId==='string'?m.workerBootId.trim():''
 const bootId=rawBootId&&rawBootId.length<=128?rawBootId:''
 const hasGen=Number.isSafeInteger(m?.workerBootGen)&&m.workerBootGen>0
 const bootGen=hasGen?m.workerBootGen:0
 const hasSeq=Number.isInteger(m?.stateSeq)&&m.stateSeq>=0
 // Once a valid Worker owner is established, reject missing/blank/oversized identity updates.
 if(currentWorkerBootId&&!bootId)return
 if(bootId&&retiredWorkerBootIds.has(bootId))return
 if(currentWorkerBootGen>0){
   if(hasGen&&bootGen<currentWorkerBootGen)return
   if(!hasGen||(bootGen===currentWorkerBootGen&&bootId!==currentWorkerBootId)){
     // Ambiguous un-generationed or colliding-generation different owner (e.g. storage write failed):
     // refuse ownership takeover AND fail closed by freezing cache rather than trusting old owner's cache.
     if(isBroadcast||!sawEpochBroadcast){
       ownerConflictFrozen=true
       freezeEngineEpoch()
     }
     return
   }
 }
 const higherGen=hasGen&&bootGen>currentWorkerBootGen
 if(ownerConflictFrozen&&!higherGen)return
 const ownerChanged=Boolean(bootId&&currentWorkerBootId&&bootId!==currentWorkerBootId)
 if(isBroadcast){
   sawEpochBroadcast=true
   if(ownerChanged){
     if(higherGen){
       // Monotonic workerBootGen proves a strictly newer Service Worker instance in O(1) memory.
       retiredWorkerBootIds.clear()
       retiredOverflowed=false
       ownerConflictFrozen=false
       currentWorkerBootGen=bootGen
       currentWorkerBootId=bootId
       lastAppliedEpochSeq=-1
       freezeEngineEpoch()
     }else{
       // Without monotonic generation, never evict retired IDs back into trust; fail closed on cap.
       if(retiredOverflowed||retiredWorkerBootIds.size>=MAX_RETIRED_BOOT_IDS){
         retiredOverflowed=true
         freezeEngineEpoch()
         return
       }
       retireWorkerBootId(currentWorkerBootId)
       currentWorkerBootId=bootId
       lastAppliedEpochSeq=-1
       freezeEngineEpoch()
     }
   }else{
     if(bootId&&!currentWorkerBootId)currentWorkerBootId=bootId
   }
   if(hasSeq){
     if(m.stateSeq<lastAppliedEpochSeq)return
     lastAppliedEpochSeq=m.stateSeq
   }
   if(!ownerChanged&&higherGen){
     ownerConflictFrozen=false
     currentWorkerBootGen=bootGen
   }
 }else{
   if(ownerChanged){
     if(sawEpochBroadcast)return
     if(higherGen){
       retiredWorkerBootIds.clear()
       retiredOverflowed=false
       ownerConflictFrozen=false
       currentWorkerBootGen=bootGen
       currentWorkerBootId=bootId
       lastAppliedEpochSeq=-1
       freezeEngineEpoch()
     }else{
       if(retiredOverflowed||retiredWorkerBootIds.size>=MAX_RETIRED_BOOT_IDS){
         retiredOverflowed=true
         freezeEngineEpoch()
         return
       }
       retireWorkerBootId(currentWorkerBootId)
       currentWorkerBootId=bootId
       lastAppliedEpochSeq=-1
       freezeEngineEpoch()
     }
   }else{
     if(bootId&&!currentWorkerBootId)currentWorkerBootId=bootId
   }
   // Reject delayed initial getTranslationEpoch replies if any newer broadcast or higher stateSeq already arrived.
   if(hasSeq&&m.stateSeq<lastAppliedEpochSeq)return
   if(sawEpochBroadcast&&(!hasSeq||m.stateSeq<=lastAppliedEpochSeq))return
   if(hasSeq)lastAppliedEpochSeq=m.stateSeq
   if(!ownerChanged&&higherGen){
     ownerConflictFrozen=false
     currentWorkerBootGen=bootGen
   }
 }
 if(retiredOverflowed&&!hasGen){
   freezeEngineEpoch()
   return
 }
 const ep=typeof m?.translationEpoch==='string'?m.translationEpoch:''
 const ok=Boolean(m?.ready)&&!m?.switching&&ENGINE_EPOCH_RE.test(ep)
 if(!ok){
   freezeEngineEpoch()
   return
 }
 const parsedRoute=parseEngineActiveRoute(m?.activeRoute)
 const routeChanged=engineActiveRouteSig(parsedRoute.route)!==engineActiveRouteSig(currentEngineActiveRoute)
 if(ep!==currentEngineEpoch||routeChanged){engineRevision++;clearEngineCaches()}
 currentEngineEpoch=ep
 currentEngineActiveRoute=parsedRoute.route
 engineHostSupportsActiveRoute=parsedRoute.supported
 globalThis.DRAGON_LAB_TRANSLATION_EPOCH=ep
 engineCacheFrozen=false
 for(const t of activeColdTrackers){
   if(!t.boundEpoch){t.boundEpoch=ep;t.boundRevision=engineRevision;t.boundRoute=currentEngineActiveRoute}
   else if(t.boundEpoch!==ep||t.boundRevision!==engineRevision){t.stale=true}
 }
}
try{send({op:'getTranslationEpoch'}).then(r=>applyTranslationEpochSync(r,false)).catch(()=>{})}catch{}

let detector,warning='',detectReady
function hint(e,kind){
 if(e!==warning){warning=e;send({op:'issue',error:e,kind})}
}
const EN_STRONG_STOPWORDS=new Set([
 'the','and','for','with','from','this','that','not','are','was','were','have','has','had',
 'you','your','their','they','which','what','when','where','should','would','could','does',
 'did','will','into','about','between','before','after','during','without','because','through',
 'using','mean','always','never','every','other','also','only','both','each','more','most',
 'than','then','here','there','these','those','cannot','while','being',
 'our','of','to','by','we','it','its','been','own','any','such','how','why','who','whom','whose'
])
const NON_ASCII_LETTER_RE=/(?![A-Za-z])\p{L}/u
const NON_EN_ASCII_STOPWORDS=new Set([
 'das','der','und','mit','ein','eine','einer','einem','einen','nicht','ist','sind','ich','wir','sie','ihr','oder','auch','aber','fuer','verbessern','werden','kann','muss','haben','zum','zur','vom','beim','auf','nach','bei',
 'el','los','las','una','unos','unas','que','del','por','para','con','pero','esta','este','estos','estas','muy','sin','sobre','todo','todos','estamos','puede','hacer','entre','hasta','fue',
 'les','des','dans','avec','pour','sont','mais','pas','sur','nous','vous','ils','elles','cette','tout','tous','sans',
 'uma','nao','com','dos','das','pelos','pelas','isso','esse','essa','muito','tambem','voce','estao','sao'
])
function isStrongEnglishProseHint(t){
 const cleaned=String(t||'')
   .replace(/```[\s\S]*?```/g,' ')
   .replace(/`[^`\n]+`/g,' ')
   .replace(/(?:https?:\/\/|www\.)\S+/gi,' ')
   .replace(/(^|[\s([{"'“‘])[@#][A-Za-z0-9_.-]+/g,'$1 ')
 if(NON_ASCII_LETTER_RE.test(cleaned))return false
 const rawWords=cleaned.match(/[A-Za-z]{2,}(?:'[A-Za-z]+)?/g)||[]
 if(rawWords.length<5)return false
 const foreignHits=new Set()
 const hits=new Set()
 for(const rw of rawWords){
   const w=rw.toLowerCase()
   if(NON_EN_ASCII_STOPWORDS.has(w)){
     foreignHits.add(w)
     if(foreignHits.size>=2)return false
   }
   // Avoid treating German ALL-CAPS acronym "IT" as English pronoun "it"
   if(w==='it'&&rw==='IT')continue
   if(EN_STRONG_STOPWORDS.has(w))hits.add(w)
 }
 return hits.size>=2
}
async function detect(t,pageLangHint=''){
 const rawHint=String(pageLangHint||'').trim().replaceAll('_','-').toLowerCase()
 const hintTag=(rawHint==='zh-yue'||rawHint.startsWith('zh-yue-'))?'yue':rawHint.split('-')[0]
 const hanAmbigHint=(hintTag==='ja'||hintTag==='jpn'||hintTag==='ko'||hintTag==='kor'||hintTag==='yue')?hintTag:''
 if(!hanAmbigHint&&/^[\u3400-\u9fff\s，。！？、…0-9]+$/u.test(t))return 'zh'
 if(/[\u3040-\u30ff]/u.test(t))return 'ja'
 if(/[가-힣]/u.test(t))return 'ko'
 if(/\p{Script=Thai}/u.test(t))return 'th'
 if(!detectReady&&globalThis.LanguageDetector)detectReady=LanguageDetector.availability().then(a=>a==='available').catch(()=>false)
 if(await detectReady)try{
   detector??=await LanguageDetector.create()
   const guesses=await detector.detect(t)
   const guess=Array.isArray(guesses)?guesses[0]:null
   const lang=typeof guess?.detectedLanguage==='string'?guess.detectedLanguage.trim():''
   if(lang&&lang!=='und'&&Number.isFinite(guess?.confidence)&&guess.confidence>(t.length<28 ? .91 : .72)){
     return lang
   }
 }catch{detectReady=Promise.resolve(false)}
 if(!hanAmbigHint&&/[\u4e00-\u9fff]/u.test(t)&&(!globalThis.dragonDisambig?.isChineseOriginal||globalThis.dragonDisambig.isChineseOriginal(t)))return 'zh'
 if(/[а-яё]/iu.test(t))return 'ru'
 // Unified conservative fallback whenever detector is unavailable, throws, returns empty/und, or has low confidence
 const normHint=normalizeEngineLang(pageLangHint)
 if(normHint==='en'&&isStrongEnglishProseHint(t))return 'en'
 if(NON_ASCII_LETTER_RE.test(t)||/[^\x00-\x7f]/.test(t)||t.length>14)return 'auto'
 // Allow only exact standalone English UI labels/phrases (outer punctuation ok); reject mixed short phrases like "le code" or "Mon code !"
 const normUi=t.trim().replace(/^[\s"'`“”‘’()[\]{}:;.,!?¡¿\-—–]+|[\s"'`“”‘’()[\]{}:;.,!?¡¿\-—–]+$/g,'').toLowerCase()
 if(/^(?:open|close|save|cancel|edit|delete|settings|home|search|sign\s+(?:in|out|up)|log\s+(?:in|out)|watch|star|fork|code|issues|downloads|releases|subscribe|share|reply|post|help|more|back|next)$/.test(normUi))return 'en'
 return 'auto'
}
const terms={'unreal engine':'虚幻引擎',blender:'Blender',fortnite:'《堡垒之夜》',codex:'Codex',mcp:'MCP',pbr:'PBR','hill climb loop':'循环迭代优化','self auditing':'自我检查','yoink skill':'Yoink 技能','hypercook skill':'Hypercook 技能','one to one':'一比一','indistinguishable':'几乎分不出来','unrecognizable':'认不出原样'}
const slang=new Map(Object.entries({
 'yes':'对','no':'不','true':'确实','nah':'不是吧','nahh':'不是吧','finally':'终于来了','ez':'轻轻松松','sus':'有点可疑','huh':'啊？','hesright':'他说得对','classic':'太典了','alright':'行吧','banger':'太赞了','cinema':'太精彩了','mhm':'嗯嗯','caught':'被逮到了','yep':'是的','yup':'对','real':'确实','same':'我也是','what':'什么？','why':'为什么？','wait':'等等','stop':'停','facts':'说得对','wth':'什么情况？','omg':'天啊','bruh':'不是吧','idk':'我不知道','ngl':'说真的','fr':'真的','rip':'寄了','nt':'尽力了',
 'no shot':'不可能吧！','no way':'不会吧！','we are cooked':'我们完了。',"we're cooked":'我们完了。',
 'lock in':'专心点！','what a throw':'这都能送掉！','ggs':'打得好！','gg wp':'打得好！',
 'getout':'出去！','lol':'哈哈哈','lmao':'笑死我了','lmfao':'笑死我了','wtf':'什么鬼？',
 'lets go':'冲啊！',"let's go":'冲啊！','fr fr':'真的，没骗你。','bro what':'哥们，啥情况？',
 'nice shot':'好枪！','clutch':'极限翻盘！','hes one': '他只剩一丝血了！',"he's one":'他只剩一丝血了！'
}))
function isUntranslatedVoiceEcho(srcText,outText,srcLang=''){
 const out=String(outText||'').replace(/（原文数字 [^）]*）/g,'').trim()
 if(!out)return true
 const src=String(srcText||'').trim()
 const lg=String(srcLang||'').trim().split(/[-_]/)[0].toLowerCase()
 const foreignScriptRe=/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f]/
 const jpKanaRe=/[\u3040-\u30ff]/
 const norm=s=>s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'')
 const outNorm=norm(out),srcNorm=norm(src)
 const sameAsSrc=!!srcNorm&&outNorm===srcNorm
 // 1. Before any Han-character pass: block foreign-script echoes AND Japanese verbatim kanji/prefix echoes (both kana-bearing and explicit lang==='ja' kanji-only inputs).
 if(foreignScriptRe.test(out)&&(sameAsSrc||foreignScriptRe.test(src)))return true
 if((lg==='ja'||jpKanaRe.test(src))&&outNorm&&srcNorm.includes(outNorm))return true
 // 2. Valid Chinese output containing Han characters (with no residual foreign script or Japanese verbatim kanji echo).
 if(/[\u3400-\u9fff]/.test(out))return false
 // 3. Output has zero Han characters: MUST preserve exact token/punctuation/unit semantics (no mangled chars, no shifted decimals, no dropped units).
 if(!src)return true
 const exactNorm=s=>s.trim().replace(/\s+/g,' ').replace(/\.$/,'')
 if(exactNorm(out)!==exactNorm(src))return true
 if(!/\p{L}/u.test(src))return !/\d/.test(out)
 if(/[%％\p{Sc}]/u.test(src)||/[%％\p{Sc}]/u.test(out))return true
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
     if(allStrictCode||allBrandModel)return false
   }
 }
 return true
}
async function translate(msg){
 // In live speech "chat," addresses the audience. Keep ordinary subjects
 // ("chat is down") and quoted text on the normal translation path.
 if((msg.kind==='chat'||msg.kind==='voice')&&(!msg.lang||msg.lang==='en'||msg.lang==='auto')){
   const call=msg.text.trim().match(/^chat[,!，]\s+((?:he|she|they|you|we|i|it|this|that)\b.+)$/i)
   if(call){
     const body=call[1]
     const praise=body.match(/^(he|she)(?: is|['’]s) (?:really |actually )?cooking[.!?]*$/i)
     if(praise&&!/\b(?:food|cuisine|kitchen|recipe|chef|dinner|cooking)\b|做饭|烹饪|美食/i.test(msg.context||'')){
       return {value:'大家，'+(praise[1].toLowerCase()==='she'?'她':'他')+'这波真秀！'}
     }
     const r=await translateText({...msg,text:body})
     return r?.value&&!r.untranslated?{...r,value:'大家，'+r.value}:r
   }
 }

 if(msg.kind!=='chat')return translateText(msg)
 let text=msg.text.normalize('NFC').replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
 if(!msg.lang||msg.lang==='auto'||msg.lang==='en'){
   // Collapse only exact repeated multiword messages, not stutters or changed clauses.
   const repeated=text.length<=480&&text.replace(/[.! ]+$/,'').match(/^(.{5,110}?)(?: \1){1,9}$/u)
   if(repeated&&repeated[1].includes(' ')){
     const count=Math.round((text.replace(/[.! ]+$/,'').length+1)/(repeated[1].length+1))
     const one=await translate({...msg,text:repeated[1]})
     if(!one?.value||one.untranslated||one.value===repeated[1]){
       if(one?.terminal||one?.noFrontendRetry||one?.staleEpoch)return {...one,value:msg.text,untranslated:true,cacheable:false}
       return {value:msg.text,untranslated:true}
     }
     return {...one,value:one.value+' ×'+count}
   }

   // Strip known trailing emotes before phrase lookup and in-flight coalescing.
   text=text.replace(/(?:\s+(?:wideOmE|NotLikeThis|BeerCat|PogU|PagBounce|PepeLaugh|Aware|Kappa))+$/,'')
   const phrase=globalThis.chatPhrase?.(text)
   // Lab guard: never let static gaming slang override explicit literal kitchen/cooking context!
   const bypassCookingSlang=globalThis.dragonLabFlag?.('disambigV2')&&/\bcooking\b/i.test(text)&&/\b(?:pasta|recipe|kitchen|dinner|lunch|chef|food|soup|meal|steak|sauce|bake|stove|simmer(?:ing)?)\b|做饭|烹饪|美食|食谱|厨房|汤/i.test(msg.context||'')
   if(phrase&&!bypassCookingSlang)return {value:phrase}
 }
 const capturedChatEpoch=canUseEngineCache()?currentEngineEpoch:''
 const capturedChatRevision=engineRevision
 const capturedChatActiveRoute=currentEngineActiveRoute
 const useChatCache=Boolean(capturedChatEpoch)
 const chatColdTracker=useChatCache?null:{boundEpoch:'',boundRevision:-1,stale:false}
 if(chatColdTracker)activeColdTrackers.add(chatColdTracker)
 const id=globalThis.dragonDisambig?.buildContextCacheKey
   ?globalThis.dragonDisambig.buildContextCacheKey('chat',msg.lang||'auto',text,msg.context||'',{domainHint:msg.domainHint||'',translationEpoch:capturedChatEpoch})
   :JSON.stringify([msg.lang||'auto',msg.domainHint||'',text,msg.context||'',capturedChatEpoch])
 if(useChatCache){
   const hit=recent.get(id)||pendingChat.get(id)
   if(hit)return hit
 }
 const makeChatStale=()=>(isProDomainHintStr(msg.domainHint)||isEngineActiveRouteAliasMatch(msg.domainHint,msg.lang,msg.kind,capturedChatActiveRoute)||isEngineActiveRouteAliasMatch(msg.domainHint,msg.lang,msg.kind,chatColdTracker?.boundRoute))
   ?{value:msg.text,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,noFrontendRetry:true,reason:'pro_stale_epoch'}
   :{value:msg.text,untranslated:true,fallback:true,staleEpoch:true,cacheable:false}
 const isChatStale=()=>useChatCache
   ?(engineCacheFrozen||capturedChatRevision!==engineRevision||capturedChatEpoch!==currentEngineEpoch||!ENGINE_EPOCH_RE.test(currentEngineEpoch))
   :isColdTrackerStale(chatColdTracker)
 const result=translateText({...msg,text}).then(r=>{
   if(r?.terminal===true)return r
   if(isChatStale())return makeChatStale()
   if(r?.untranslated)return {...r,value:msg.text}
   const canWrite=useChatCache&&!engineCacheFrozen&&capturedChatRevision===engineRevision&&capturedChatEpoch===currentEngineEpoch&&isUsableResp(r)&&r?.value&&r?.cacheable===true&&r?.translationEpoch===currentEngineEpoch
   if(canWrite){
     recent.set(id,r)
   }
   return r
 }).finally(()=>{
   if(chatColdTracker)activeColdTrackers.delete(chatColdTracker)
   if(pendingChat.get(id)===result)pendingChat.delete(id)
 })
 if(useChatCache)pendingChat.set(id,result)
 return result
}
// Only unambiguous standalone replies, never a substring of another post.
const postIdioms=new Map(Object.entries({
 "go figure":"真让人想不通。","i second that":"我也赞成。","hard pass":"我果断拒绝。","good riddance":"总算摆脱了。","that tracks":"这就说得通了。","what a reach":"这也太牵强了。","you do you":"你自己决定吧。","i'm all ears":"我洗耳恭听。","i'm sold":"我被说服了。","i'm in":"算我一个。","no pun intended":"我没想玩双关。","pun intended":"这个双关是故意的。","i call bs":"我看这就是胡扯。","well said":"说得好。","thanks for the heads up":"谢谢提醒。","thanks for the heads-up":"谢谢提醒。","you made my day":"你让我今天心情特别好。","it's not that deep":"没必要想那么复杂。","agree to disagree":"咱们保留各自的看法吧。","not gonna lie":"说实话。",

 "couldn't agree more":"完全同意。","i couldn't agree more":"我完全同意。","i stand corrected":"我之前说错了。","you nailed it":"你说到点子上了。","fair enough":"有道理。","that's a stretch":"这说法有点牵强。","that checks out":"这就说得通了。","my bad":"是我的错。","you lost me":"我没听懂你的意思。","beats me":"我也不知道。","couldn't have said it better myself":"说得太到位了。"
}))
const nbaTeams={nuggets:'Denver Nuggets',heat:'Miami Heat',warriors:'Golden State Warriors',nets:'Brooklyn Nets',bucks:'Milwaukee Bucks',suns:'Phoenix Suns',bulls:'Chicago Bulls',jazz:'Utah Jazz',magic:'Orlando Magic',rockets:'Houston Rockets',kings:'Sacramento Kings',celtics:'Boston Celtics',clippers:'Los Angeles Clippers',lakers:'Los Angeles Lakers'}
async function translateText(msg){
 const audio=/\b(?:audio effects?|sound effects?|sound design|audio tracks?|stereo|sound generation)\b/i.test(msg.text)
 const r=await translateNamed(audio?{...msg,context:[msg.context,'音频制作语境，layer 作动词指叠加音轨，ambience 指环境音。'].filter(Boolean).join(' ').slice(-160)}:msg)
 if(!r?.value||r.untranslated||r.terminal===true||r.noFrontendRetry===true)return r
 let value=r.value
 if(/\bhigh[- ]fidelity stereo\b/i.test(msg.text))value=value.replace(/高(?:效|度|质量|保真)的?立体(?:音频|声音|声)/g,'高保真立体声')
 if(/\binstrumental music\b/i.test(msg.text))value=value.replace(/乐器音乐/g,'器乐')
 if(audio){
   if(/\b(?:create|generate|record|mix) and layer\b/i.test(msg.text))
     value=value.replace(/(创建|生成|录制|混合)(?:和|与|并)层(?!次)/g,'$1并叠加')
   if(/\brealistic (?:audio|sound) effects?\b/i.test(msg.text))
     value=value.replace(/(?:现实|真实)(?:的)?(?:音频效果|声音效果|音效)/g,'逼真的音效')
   if(/\bambience\b/i.test(msg.text))value=value.replace(/(?:氛围|环境)(?=[，,、])/g,'环境音')
   if(/\bsound generation\b/i.test(msg.text))value=value.replace(/(?:声音|音频)生成(?=[。.！!]|$)/g,'音频生成功能')
 }
 return value===r.value?r:{...r,value}
}
async function translateNamed(msg){
 if(['voice','post','chat'].includes(msg.kind)&&(!msg.lang||msg.lang==='auto'||msg.lang==='en')){
     const tool=msg.text.trim().match(/^(using|use|with|without)\s+(?:the\s+)?(Blender|Unreal Engine|Codex|MCP|ChatGPT|GitHub Copilot|Visual Studio Code|Adobe Photoshop)(?:\s+(\d+(?:\.\d+)*))?[.!]?$/i)
     if(tool){
       const action={using:'使用',use:'用',with:'用',without:'不用'}[tool[1].toLowerCase()]
       return {value:action+' '+(terms[tool[2].toLowerCase()]||tool[2])+(tool[3]?' '+tool[3]:'')}
     }
 }
 const plan=globalThis.dragonNames?.(msg.text)
 if(!plan)return translateBody(msg)
 if(plan.direct)return {value:plan.direct}
 const names=plan.hits.map(h=>h.name)
 const checkFidelity=(val)=>{
   if(!globalThis.dragonLabFlag?.('disambigV2')||!globalThis.dragonDisambig?.verifyTranslationFidelity)return {ok:true,reasons:[],hint:''}
   return globalThis.dragonDisambig.verifyTranslationFidelity(msg.text,val,{names})
 }
 // Always mask identified entity boundaries first when model names include element/codename suffixes
 // so small MT models cannot split e.g. "Gemini 4 Neon" into "Gemini 4 的亮度".
const hasRiskyCodename=names.some(n=>/\b(?:Neon|Argon|Krypton|Xenon|Radon|Helium|Lithium|Carbon|Silicon)\b/.test(n)||/\bHY-MT\d/.test(n)||(!/^(?:OpenAI\s+)?(?:GPT|Claude|Gemini|DeepSeek|Qwen|Llama|Grok|Mistral)\b/i.test(n)&&/\b[A-Z][a-z]{2,}-\d/.test(n)))
 const makeNamedStale=()=>({value:msg.text,untranslated:true,fallback:true,staleEpoch:true,cacheable:false})
 if(hasRiskyCodename){
   const applyGloss=val=>(globalThis.dragonLabFlag?.('firstMentionGloss')&&labGlossTracker)?labGlossTracker.apply(msg.postId,val,msg.kind):val
   const makeMaskedTerminal=r=>({
     value:msg.text,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,
     noFrontendRetry:true,reason:r?.reason||'pro_name_restore_failed'
   })
   const maskedCtx=[msg.context,'请翻译句子并原样保留所有占位符（如 ZXQAQXZ），严禁删改比较方向、否定、单位与数字。'].filter(Boolean).join(' ').slice(-160)
   const maskedFirst=await translateBody({...msg,text:plan.masked,context:maskedCtx})
   if(maskedFirst?.terminal===true)return makeMaskedTerminal(maskedFirst)
   if(maskedFirst?.staleEpoch===true)return makeNamedStale()
   if(maskedFirst?.noFrontendRetry===true){
     const restoredNoRetry=isUsableResp(maskedFirst)&&maskedFirst.value?plan.restore(maskedFirst.value):null
     if(restoredNoRetry&&/\p{Script=Han}/u.test(restoredNoRetry)&&!restoredNoRetry.includes('ZXQAQXZ')){
       return {...maskedFirst,value:applyGloss(restoredNoRetry)}
     }
     return makeMaskedTerminal(maskedFirst)
   }
   const restored=isUsableResp(maskedFirst)&&maskedFirst?.value&&plan.restore(maskedFirst.value)
   if(restored&&/\p{Script=Han}/u.test(restored)){
     const f1=checkFidelity(restored)
     if(f1.ok)return {...maskedFirst,value:applyGloss(restored)}
     const retryCtx=[msg.context,f1.hint].filter(Boolean).join(' ').slice(-160)
     const maskedRetry=await translateBody({...msg,text:plan.masked,context:retryCtx})
     if(maskedRetry?.terminal===true)return makeMaskedTerminal(maskedRetry)
     if(maskedRetry?.staleEpoch===true)return makeNamedStale()
     if(maskedRetry?.noFrontendRetry===true){
       const restoredRetryNoRetry=isUsableResp(maskedRetry)&&maskedRetry.value?plan.restore(maskedRetry.value):null
       if(restoredRetryNoRetry&&/\p{Script=Han}/u.test(restoredRetryNoRetry)&&!restoredRetryNoRetry.includes('ZXQAQXZ')){
         return {...maskedRetry,value:applyGloss(restoredRetryNoRetry)}
       }
       return makeMaskedTerminal(maskedRetry)
     }
     const restored2=isUsableResp(maskedRetry)&&maskedRetry?.value&&plan.restore(maskedRetry.value)
     if(restored2&&/\p{Script=Han}/u.test(restored2)&&checkFidelity(restored2).ok)return {...maskedRetry,value:applyGloss(restored2)}
     return {value:msg.text,untranslated:true,fallback:true,fidelityFailed:f1.reasons}
   }
 }
 const context=[msg.context,'以下专名和版本请原样保留：'+[...new Set(names)].join('、')].filter(Boolean).join(' ').slice(-160)
 const first=await translateBody({...msg,context})
 if(first?.terminal===true)return {...first,value:msg.text,untranslated:true,fallback:true}
 if(first?.staleEpoch===true)return makeNamedStale()
 if(first?.noFrontendRetry===true){
   return isUsableResp(first)&&first.value?first:{value:msg.text,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,noFrontendRetry:true,reason:first?.reason||'pro_verify_failed'}
 }
 if(isUsableResp(first)&&first?.value&&names.every(name=>first.value.includes(name))){
   const f=checkFidelity(first.value)
   if(f.ok)return first
   const retryCtx=[msg.context,f.hint].filter(Boolean).join(' ').slice(-160)
   const retryF=await translateBody({...msg,text:plan.masked,context:retryCtx})
   if(retryF?.terminal===true)return {...retryF,value:msg.text,untranslated:true,fallback:true}
   if(retryF?.staleEpoch===true)return makeNamedStale()
   const valueF=isUsableResp(retryF)&&retryF?.value&&plan.restore(retryF.value)
   if(valueF&&/\p{Script=Han}/u.test(valueF)&&!valueF.includes('ZXQAQXZ')&&(retryF?.noFrontendRetry===true||checkFidelity(valueF).ok))return {...retryF,value:valueF}
   if(retryF?.noFrontendRetry===true)return {value:msg.text,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,noFrontendRetry:true,reason:retryF?.reason||'pro_name_restore_failed'}
   return {value:msg.text,untranslated:true,fallback:true,fidelityFailed:f.reasons}
 }
 if(!isUsableResp(first)||!first?.value)return first
 // Retry only when a name was lost. Reject missing or duplicated placeholders.
 const retry=await translateBody({...msg,text:plan.masked,context:msg.context})
 if(retry?.terminal===true)return {...retry,value:msg.text,untranslated:true,fallback:true}
 if(retry?.staleEpoch===true)return makeNamedStale()
 const value=isUsableResp(retry)&&retry?.value&&plan.restore(retry.value)
 if(value&&/\p{Script=Han}/u.test(value)&&!value.includes('ZXQAQXZ')&&(retry?.noFrontendRetry===true||checkFidelity(value).ok))return {...retry,value}
 if(retry?.noFrontendRetry===true)return {value:msg.text,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,noFrontendRetry:true,reason:retry?.reason||'pro_name_restore_failed'}
 return {value:msg.text,untranslated:true,fallback:true}
}
async function raceChat(id,text,local){
 const usable=r=>isUsableResp(r)&&typeof r.value==='string'&&!r.untranslated&&/[\u3400-\u9fff]/.test(r.value)&&!/[⁇�]|<\/?think>|^(译文|翻译结果)[:：]/i.test(r.value)
 const digits=s=>(s.match(/\d+(?:\.\d+)?/g)||[]).sort().join('|')
 const primary=send({op:'takeChat',id}).catch(()=>null).then(r=>{
   if(!usable(r)||digits(text)!==digits(r.value))return null
   return {value:r.value}
 })
 const backup=local().catch(error=>({error:error.message}))
 const first=await Promise.race([primary,backup])
 if(usable(first))return first
 if(!first)return backup
 // A rejected backup should not hold a chat line behind a stuck GPU for 16 seconds.
 let timer
 try{
   return await Promise.race([primary,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2400)})])||first
 }finally{clearTimeout(timer)}
}
const labGlossTracker=globalThis.dragonDisambig?new globalThis.dragonDisambig.FirstMentionTracker():null
async function translateBody({text,lang,pageLangHint='',kind,context='',domainHint='',emotion='',postId='',traceId='',source='',streamTabId,streamFrameId}){
 const originalInput=text
 const normDomHint=normalizeEngineDomainHint(domainHint)
 const isProHint=isProDomainHintStr(normDomHint)
 const capturedActiveRouteAtEntry=currentEngineActiveRoute
 let isProRequest=isProHint&&kind!=='voice'&&kind!=='image'
 let resolvedSrc=lang&&lang!=='auto'?lang:'auto'
 const capturedEpoch=canUseEngineCache()?currentEngineEpoch:''
 const capturedRevision=engineRevision
 const coldTracker=capturedEpoch?null:{boundEpoch:'',boundRevision:-1,stale:false}
 if(coldTracker)activeColdTrackers.add(coldTracker)
 const makeTerminal=r=>({
   value:originalInput,untranslated:true,fallback:true,terminal:true,retryable:false,cacheable:false,
   noFrontendRetry:true,reason:r?.reason||'pro_verify_failed'
 })
 const isStaleAnyEpoch=()=>capturedEpoch
   ?(engineCacheFrozen||capturedRevision!==engineRevision||capturedEpoch!==currentEngineEpoch||!ENGINE_EPOCH_RE.test(currentEngineEpoch))
   :isColdTrackerStale(coldTracker)
 const isBoundProRequest=()=>isProRequest||isEngineActiveRouteAliasMatch(normDomHint,resolvedSrc,kind,coldTracker?.boundRoute)
 const makeStaleResult=()=>isBoundProRequest()?makeTerminal({reason:'pro_stale_epoch'}):{value:originalInput,untranslated:true,fallback:true,staleEpoch:true,cacheable:false}
 try{
 let labMeta=null
 if(globalThis.dragonLabFlag?.('disambigV2')&&globalThis.dragonDisambig){
   const rawLangCheck=String((lang&&lang!=='auto'?lang:pageLangHint)||'').trim().replaceAll('_','-').toLowerCase()
   const zhLangHint=/^(?:zh-yue|yue|ja|jpn|ko|kor|zh|cmn|zho|chi)(?:[-_]|$)/.test(rawLangCheck)?rawLangCheck:''
   labMeta=globalThis.dragonDisambig.classifyAndPrepare(text,context,kind,{zhOriginalGuard:globalThis.dragonLabFlag?.('zhOriginalGuard')!==false,lang:zhLangHint})
   if(labMeta.skipMt&&labMeta.directZh){
     if(labMeta.domain==='zh_original'){
       return {value:labMeta.directZh,labDomain:labMeta.domain,labGuard:labMeta.guardNote,skippedMt:true,untranslated:true}
     }
     const guarded=globalThis.dragonLabFlag?.('firstMentionGloss')&&labGlossTracker
       ?labGlossTracker.apply(postId,labMeta.directZh,kind):labMeta.directZh
     return {value:guarded,labDomain:labMeta.domain,labGuard:labMeta.guardNote,skippedMt:true}
   }
   text=labMeta.text
   if(labMeta.hint)context=[context,labMeta.hint].filter(Boolean).join(' ').slice(-160)
 }
 if(kind==='image'&&/^(?:[\w-]+\.)+(?:js|ts|jsx|tsx|py|cpp|dll|exe|json|html|css|com|org|net|io)$/i.test(text.trim()))return {value:text,untranslated:true}
 if(kind==='post'){
   const lead=text.match(/^(?:(?:@[a-z0-9_]{1,15}|#[\p{L}\p{N}_]+)\s+)+/iu)?.[0]||''
   const tail=text.slice(lead.length).match(/(?:[\s|]+(?:[@#][\p{L}\p{N}_]+|https?:\/\/\S+))+(?:…|\.\.\.)?$/u)?.[0]||''
   if(lead||tail){
     const body=text.slice(lead.length,text.length-tail.length)
     if(!body.trim())return {value:text}
     // A leading topic can disambiguate a numbered list of names.
     const topic=lead.match(/#[\p{L}\p{N}_]+/gu)?.at(-1)
     const hints=[context,topic]
     if(/#(?:sarcasm|sarcastic|irony)\b/i.test(lead+' '+tail))hints.push('原帖明确标注了反讽，请保留原句的反话语气，不解释。')
     const hint=hints.filter(Boolean).join(' ').slice(-160)
     const r=await translateText({text:body,lang,pageLangHint,kind,context:hint,domainHint,postId,traceId,source,streamTabId,streamFrameId})
     if(isStaleAnyEpoch())return makeStaleResult()
     return r?.value?{...r,value:lead+r.value+tail}:r
   }
 }
 if(kind==='post'&&lang==='en'&&!context){
   const phrase=text.trim().toLowerCase().replace(/[.!]+$/,'').replaceAll('’',"'")
   if(postIdioms.has(phrase))return {value:postIdioms.get(phrase)}
 }
 if(kind==='chat'||kind==='voice'){
   text=text.replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
   if(kind==='voice'&&lang==='en'){
     const token=text.match(/^(?:(?:bro|dude|man),?\s+)?we(?:'ve| have)?\s+(?:already\s+)?(?:burn(?:ed|t)?(?: through)?|used|spent)\s+([\d,.]+[kKmM]?)\s+tokens?\b[.!?]*$/i)
     if(token)return {value:'我们已经用掉了 '+token[1]+' 个 token。'}
     const correction=text.match(/^Correction: not "(.+)", but "(.+)"[.!]?$/)
     if(correction){
       const [before,after]=await Promise.all(correction.slice(1).map(t=>terms[t.toLowerCase()]?{value:terms[t.toLowerCase()]}:translate({text:t,lang:'en'})))
       if(isStaleAnyEpoch())return makeStaleResult()
       return {value:'更正：不是“'+before.value+'”，而是“'+after.value+'”。'}
     }
     const standalone=text.toLowerCase().replace(/[.!?]+$/,'').replaceAll('-',' ')
     if(Object.hasOwn(terms,standalone))return {value:terms[standalone]}
   }
   const term=text.toLowerCase().replace(/[.!?]+$/g,'').replaceAll('’',"'")
   if((!lang||lang==='en')&&slang.has(term))return {value:slang.get(term)}
   if(kind==='voice'&&lang==='en'){
     text=text.replace(/^(?:chat[,! ]+)+/i,'Viewers, ').replace(/\b(I|the|you|we)(?:[,\s-]+\1){2,}\b/gi,'$1')
   }
 }

 if((!lang||lang==='en'||lang==='auto')&&['post','voice','chat'].includes(kind)){
   const literal=/\b(?:goalkeeper|goalie|soccer|football|hockey|goalpost)\b/i.test(text)
   if(!literal&&kind==='voice'&&/\bgate-?keeping\b/i.test(text)&&/\b(?:art|artists?|arts|music|games?)\b/i.test(text)){
     context='gatekeeping 在讨论艺术和兴趣时指给别人设门槛，like 表示仿佛。'
   }else if(!literal)text=text.replace(/\b(?:gatekeeping|gate-keeping)\b/ig,'excluding others by setting arbitrary standards')
 }
 // Keep the same meaning when the preferred model is busy.
 if(kind==='chat'&&(!lang||lang==='auto'||lang==='en')&&/[a-z]/i.test(text)){
   text=text.replace(/\blowkey\b/ig,'kind of')
     .replace(/\brn(?:\s+now)?\b/ig,'right now')
     .replace(/\bthere(?:'s|s| is) no shot (?=(?:he|she|they|you|we|it|this|that|i)\b)/ig,'there is no way ')
     .replace(/\bwhy is chat\b/ig,'why are the viewers')
     .replace(/^who (?:t|to) watch\b/i,'Who should I watch?')
     .replace(/\bim (?=kind of|bored|going|watching)/ig,"I'm ")
     .trim()
 }
 if((kind==='post'||kind==='chat'||kind==='voice')&&(!lang||lang==='en'||lang==='auto')){
   const sports=/\b(?:nba|playoffs?|basketball|roster|dunk|mvp|overtime|(?:plays?|players?|bums|guys|guards?) (?:for|on) the|(?:lost to|swept by) the)\b/i.test(text)
   if(sports&&!/\b(?:chicken|fried|food|meal|order|eat|sauce|weather|summer|temperature|nfl|nhl|mlb)\b/i.test(text)){
     const expanded=text.replace(/\bthe ([a-z]+)\b/ig,(name,team)=>Object.hasOwn(nbaTeams,team.toLowerCase())?'the '+nbaTeams[team.toLowerCase()]:name)
     if(expanded!==text){
       text=expanded
       context=(context+' 这是篮球比赛讨论，球队名用常见中文队名，get cooked 指在比赛中被打爆。').slice(-160)
     }
   }
   if(kind==='chat'&&/\b(?:ur|you(?:'re| are)) (?:getting )?cancel+ed\b/i.test(text)&&!/\b(?:flight|subscription|order|booking|service)\b/i.test(text))
     context="在网络聊天中，you're cancelled 表示你遭到抵制或封杀，不是行程取消。"
   if(kind==='chat'&&/\b(?:fell off|falling off)\b/i.test(text)&&/\b(?:streamer|channel|show|band|franchise|game|series|content|career)\b/i.test(text)&&!/\b(?:off (?:a|the|my|his|her)|cliff|table|shelf|bike)\b/i.test(text))
     context='在讨论作品或人气，fell off 表示不如以前。'
 }
 const effPageLangHint=(kind==='page'||kind==='post')?pageLangHint:''
 const src=lang&&lang!=='auto'?lang:await detect(text,effPageLangHint)
 resolvedSrc=src
 if(!isProRequest&&(isEngineActiveRouteAliasMatch(normDomHint,src,kind,currentEngineActiveRoute)||isEngineActiveRouteAliasMatch(normDomHint,src,kind,capturedActiveRouteAtEntry))){
   isProRequest=true
 }
 if(isStaleAnyEpoch())return makeStaleResult()
 if((src==='zh'||src==='zh-Hans')&&(!globalThis.dragonDisambig?.isChineseOriginal||globalThis.dragonDisambig.isChineseOriginal(originalInput,'auto')))return {value:text}
 const glossaryVer=globalThis.DRAGON_LAB_GLOSSARY_VERSION||'r6-g1'
 const useMemCache=kind!=='chat'&&Boolean(capturedEpoch)
 const key=globalThis.dragonDisambig?.buildContextCacheKey
   ?globalThis.dragonDisambig.buildContextCacheKey(kind,src,originalInput,context,{domainHint:normDomHint,translationEpoch:capturedEpoch})
   :JSON.stringify([kind,src,glossaryVer,normDomHint,text,context,capturedEpoch])
 const finalizeGloss=res=>{
   if(!res?.value||res.fallback||res.error||res.terminal||res.noFrontendRetry||!globalThis.dragonLabFlag?.('firstMentionGloss')||!labGlossTracker)return res
   const glossed=labGlossTracker.apply(postId,res.value,kind)
   return glossed===res.value?res:{...res,value:glossed}
 }
 if(useMemCache&&cache.has(key)){
   const cachedRes=await cache.get(key)
   return isStaleAnyEpoch()?makeStaleResult():finalizeGloss(cachedRes)
 }
 const persistKey=Boolean(capturedEpoch)&&(kind==='page'||kind==='post'||kind==='ui'||kind==='image')&&globalThis.__lingoLocalCache
   ?globalThis.__lingoLocalCache.makeKey({kind,lang:src,glossaryVer,domainHint:normDomHint,translationEpoch:capturedEpoch,context,text:originalInput})
   :''
 const isPromptLeak=s=>globalThis.dragonDisambig?.PROMPT_LEAK_RE?.test(String(s||''))||/(?:【?背景参考|严禁(?:将其)?翻译|【待译正文】|请只将下面|只输出(?:正文)?译文|不要额外解释|保留原文中的双中括号数字占位符(?:原样不动)?|(?:^|\n)\s*参考下[面方](?:的)?翻译[:：])/.test(String(s||''))
 const hasForeignText=s=>/\p{L}/u.test(String(s||'').replace(/\p{Script=Han}/gu,''))
 const isValidZhOutput=(val,srcText)=>{
   if(typeof val!=='string')return false
   const t=val.trim()
   if(!t)return false
   if(/[⁇\uFFFD]/u.test(t)||/<\/?think>|^(译文|翻译结果)[:：]/i.test(t)||isPromptLeak(t))return false
   if(hasForeignText(srcText)&&!/[\u3400-\u9fff]/.test(t))return false
   return true
 }
 const checkProResp=(resp,srcText,allowLateChat=false)=>{
   if(!resp||resp.terminal===true||resp.error||resp.ok===false||resp.cancelled===true||resp.dropped===true||resp.expired===true||resp.staleEpoch===true){
     return {done:true,result:makeTerminal({reason:resp?.reason||(resp?.error?'pro_transport_error':(resp?.staleEpoch?'pro_stale_epoch':'pro_transport_unknown'))})}
   }
   if(resp.noFrontendRetry===true){
     if(resp.fallback!==true&&isValidZhOutput(resp.value,srcText)){
       return {done:true,result:{value:resp.value,labDomain:labMeta?.domain,labRewrite:labMeta?.rewrite,noFrontendRetry:true,translationEpoch:resp.translationEpoch||'',cacheable:Boolean(resp.cacheable)}}
     }
     return {done:true,result:makeTerminal({reason:resp.reason||'pro_invalid_response'})}
   }
   if(resp.fallback===true){
     if(allowLateChat&&kind==='chat'&&resp.late)return {done:false,lateChatOnly:true}
     return {done:true,result:makeTerminal({reason:resp.reason||'pro_transport_failed'})}
   }
   if(!isValidZhOutput(resp.value,srcText)){
     if(allowLateChat&&kind==='chat'&&resp.late)return {done:false,lateChatOnly:true}
     return {done:true,result:makeTerminal({reason:resp.reason||(typeof resp.value==='string'&&resp.value.trim()?'pro_invalid_response':'pro_transport_unknown')})}
   }
   return {done:false,lateChatOnly:false}
 }
 const job=(async()=>{
   if(persistKey){
     const hitEntry=globalThis.__lingoLocalCache.getWithMeta
       ?await globalThis.__lingoLocalCache.getWithMeta(persistKey)
       :(await globalThis.__lingoLocalCache.get(persistKey).then(v=>v?{v,noFrontendRetry:false}:null))
     // Re-verify lifecycle revision, epoch & freeze state AFTER async IndexedDB await:
     // abort stale task completely so it cannot hit old cache OR submit translation under a new epoch/freeze!
     if(engineCacheFrozen||capturedRevision!==engineRevision||capturedEpoch!==currentEngineEpoch||!ENGINE_EPOCH_RE.test(currentEngineEpoch)){
       return isProRequest
         ?makeTerminal({reason:'pro_stale_epoch'})
         :{value:originalInput,untranslated:true,fallback:true,staleEpoch:true,cacheable:false}
     }
     if(hitEntry&&typeof hitEntry.v==='string'&&/[\u3400-\u9fff]/.test(hitEntry.v)){
       return {value:hitEntry.v,persistentCacheHit:true,noFrontendRetry:Boolean(hitEntry.noFrontendRetry),translationEpoch:currentEngineEpoch,cacheable:true}
     }
   }
   // Route ALL non-Chinese supported languages (HY-MT1.5 supports 33 languages) and kind==='page'
   // through the fast concurrent liveModel lane instead of trapping them on single-threaded offline!
   const hasForeignLetters=hasForeignText(text)
   const stream=(kind==='ui'||kind==='chat'||kind==='voice'||kind==='post'||kind==='page'||kind==='image')&&text.length<=360&&hasForeignLetters
   let late
   let liveRejectedVerify=false
   if(stream){
     const wantStream=(kind==='voice'&&text.length>=8)||((kind==='post'||kind==='page')&&text.length>60&&Number.isInteger(streamTabId))
     const r=await send({op:'streamTranslate',kind,lang:src,text,context,domainHint:normDomHint,emotion,postId,traceId,source:source||kind,stream:wantStream,streamTabId,streamFrameId}).catch(()=>null)
     if(isStaleAnyEpoch())return makeStaleResult()
     if(r?.terminal===true)return makeTerminal(r)
     if(!isProRequest&&r?.staleEpoch===true)return makeStaleResult()
     if(kind==='chat')late=r?.late
     let proLateChatOnly=false
     if(isProRequest){
       const chk=checkProResp(r,text,true)
       if(chk.done)return chk.result
       proLateChatOnly=Boolean(chk.lateChatOnly)
     }else if(r?.noFrontendRetry===true){
       if(isUsableResp(r)&&isValidZhOutput(r.value,text)){
         return {value:r.value,labDomain:labMeta?.domain,labRewrite:labMeta?.rewrite,noFrontendRetry:true,translationEpoch:r.translationEpoch||'',cacheable:Boolean(r.cacheable)}
       }
       return makeTerminal(r)
     }
     if(!proLateChatOnly&&isUsableResp(r)&&typeof r?.value==='string'&&isValidZhOutput(r.value,text)){
       const amounts=s=>{
         let x=String(s||'').normalize('NFKC')
         x=x.replace(/(?<=\d)[\u00a0 ](?=\d{3}(?:\D|$))/g,'')
         x=x.replace(/(?<=\d),(?=\d{3}(?:\D|$))/g,'')
         x=x.replace(/(?<=\d),(?=\d{1,2}(?!\d))/g,'.')
         return JSON.stringify((x.match(/\d+(?:\.\d+)?/g)||[]).sort())
       }
       // Use normalized equivalence (leading-zero, month words, million/万/亿) for prose/pages while keeping image strict!
       const half=(kind==='post'||kind==='page')&&/\b1\/2\s+[a-z]/i.test(text)&&/半/.test(r.value)&&!/[¥$€£%]/.test(text)
       const normalized=(kind==='post'||kind==='page')?r.value.replace(/第([一二三四五六七八九])(?=[天次周年月季集名场局盘回节])/g,(_,n)=>'第'+'零一二三四五六七八九'.indexOf(n)):r.value
       const checkNums=(srcText,zhText)=>globalThis.dragonDisambig?.numbersEquivalent
         ?globalThis.dragonDisambig.numbersEquivalent(srcText,zhText,{kind})
         :(amounts(srcText)===amounts(zhText)||amounts(srcText)===amounts(normalized)||half&&amounts(srcText.replace(/\b1\/2\s+(?=[a-z])/i,''))===amounts(zhText))
       const intact=checkNums(text,r.value)
       if(!intact&&kind==='post'&&/^\d+[.)]\s/.test(text)){
         // Preserve numbering when a model invents or merges entries. Avoid a second cold model.
         const items=text.split(/(\d+[.)]\s+)/g)
         if(items.length>=5&&items.length<=17){
           for(let i=2;i<items.length;i+=2){
             const item=items[i].trim()
             if(!item)continue
             if(isProRequest&&!hasForeignText(item))continue
             const part=await send({op:'streamTranslate',kind,lang:src,text:item,context,domainHint:normDomHint,postId,traceId,source:source||kind}).catch(()=>null)
             if(isStaleAnyEpoch())return makeStaleResult()
             if(part?.terminal===true)return makeTerminal(part)
             if(!isProRequest&&part?.staleEpoch===true)return makeStaleResult()
             if(isProRequest){
               const pChk=checkProResp(part,item,false)
               if(pChk.done){
                 if(part?.noFrontendRetry===true&&!pChk.result?.terminal){
                   if(amounts(part.value)!==amounts(item))return makeTerminal({reason:'pro_number_check_failed'})
                   items[i]=part.value.trim()+' '
                   continue
                 }
                 return pChk.result
               }
             }
             if(!isUsableResp(part)||typeof part?.value!=='string'||!isValidZhOutput(part.value,item)||amounts(part.value)!==amounts(item))return isProRequest?makeTerminal({reason:typeof part?.value!=='string'?'pro_invalid_response':'pro_number_check_failed'}):{value:text,untranslated:true,fallback:true}
             items[i]=part.value.trim()+' '
           }
           return {value:items.join('').trim()}
         }
       }
       const alreadyRetriedNums=String(context||'').includes('请完整保留原文所有阿拉伯数字')
       if(!intact&&kind==='post'&&!alreadyRetriedNums&&(!context||!isProRequest)){
         const retryCtx=[context,'请完整保留原文所有阿拉伯数字、分数及编号，逐句翻译。'].filter(Boolean).join(' ').slice(-160)
         const retry=await send({op:'streamTranslate',kind,lang:src,text,context:retryCtx,domainHint:normDomHint,postId,traceId,source:source||kind}).catch(()=>null)
         if(isStaleAnyEpoch())return makeStaleResult()
         if(retry?.terminal===true)return makeTerminal(retry)
         if(!isProRequest&&retry?.staleEpoch===true)return makeStaleResult()
         if(isProRequest){
           const rtChk=checkProResp(retry,text,false)
           if(rtChk.done)return rtChk.result
         }else if(retry?.noFrontendRetry===true){
           if(isUsableResp(retry)&&isValidZhOutput(retry.value,text))return {value:retry.value,noFrontendRetry:true,translationEpoch:retry.translationEpoch||'',cacheable:Boolean(retry.cacheable)}
           return makeTerminal(retry)
         }
         const retryOk=isUsableResp(retry)&&typeof retry?.value==='string'&&isValidZhOutput(retry.value,text)&&checkNums(text,retry.value)
         if(retryOk)return {value:retry.value,translationEpoch:retry.translationEpoch||'',cacheable:Boolean(retry.cacheable)}
         if(isProRequest)return makeTerminal({reason:typeof retry?.value!=='string'?'pro_invalid_response':'pro_number_check_failed'})
       }
       if(!intact&&kind==='image')return {value:text,untranslated:true,fallback:true}
       if(!intact&&kind==='post')liveRejectedVerify=true
       if(intact){
         const keepAuthToken=labMeta?.domain==='auth_security'||/\b(?:oauth2?|bearer|jwt|auth(?:entication)?|session|refresh|access\s+token|csrf)\b/i.test(text+' '+context)
         let value=/\btokens?\b/i.test(text)&&!keepAuthToken&&!/\b(crypto|coin|blockchain|wallet)\b/i.test(text)?r.value.replace(/代币|令牌/g,' token '):r.value
         if(kind==='image'&&globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig){
           const check=globalThis.dragonDisambig.validateOcrTranslation(originalInput,value)
           if(!check.ok)return {value:originalInput,untranslated:true,fallback:true,rejectedReason:check.reason}
         }
         // Fidelity check for non-masked plain inputs (comparison direction, negation, pp, anti-fabrication)
         if(globalThis.dragonLabFlag?.('disambigV2')&&globalThis.dragonDisambig?.verifyTranslationFidelity&&!/ZXQ[A-Z]QXZ/.test(text)){
           const fv=globalThis.dragonDisambig.verifyTranslationFidelity(originalInput,value,{lang:src,kind})
           if(!fv.ok){
             const r2=await send({op:'streamTranslate',kind,lang:src,text,context:[context,fv.hint].filter(Boolean).join(' ').slice(-160),domainHint:normDomHint,postId,traceId,source:source||kind}).catch(()=>null)
             if(isStaleAnyEpoch())return makeStaleResult()
             if(r2?.terminal===true)return makeTerminal(r2)
             if(!isProRequest&&r2?.staleEpoch===true)return makeStaleResult()
             if(isProRequest){
               const r2Chk=checkProResp(r2,text,false)
               if(r2Chk.done)return r2Chk.result
             }else if(r2?.noFrontendRetry===true){
               if(isUsableResp(r2)&&isValidZhOutput(r2.value,text))return {value:r2.value,noFrontendRetry:true,translationEpoch:r2.translationEpoch||'',cacheable:Boolean(r2.cacheable)}
               return makeTerminal(r2)
             }
             const r2Clean=isUsableResp(r2)&&isValidZhOutput(r2?.value,text)
             if(r2Clean&&globalThis.dragonDisambig.verifyTranslationFidelity(originalInput,r2.value,{lang:src,kind}).ok){
               let v2=/\btokens?\b/i.test(text)&&!keepAuthToken&&!/\b(crypto|coin|blockchain|wallet)\b/i.test(text)?r2.value.replace(/代币|令牌/g,' token '):r2.value
               if(kind==='image'&&globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig){
                 const chk2=globalThis.dragonDisambig.validateOcrTranslation(originalInput,v2)
                 if(!chk2.ok)return {value:originalInput,untranslated:true,fallback:true,rejectedReason:chk2.reason}
               }
               return {value:v2,labDomain:labMeta?.domain,labRewrite:labMeta?.rewrite,translationEpoch:r2.translationEpoch||'',cacheable:Boolean(r2.cacheable)}
             }else{
               if(isProRequest){
                 return {...makeTerminal({reason:!r2?.value?'pro_transport_unknown':'pro_fidelity_failed'}),fidelityFailed:fv.reasons}
               }
               return {value:originalInput,untranslated:true,fallback:true,fidelityFailed:fv.reasons}
             }
           }
         }
         return {value,labDomain:labMeta?.domain,labRewrite:labMeta?.rewrite,translationEpoch:r.translationEpoch||'',cacheable:Boolean(r.cacheable)}
       }
     }
     // Pro-scoped retained chat ticket (explicit or Active-route alias): exclusive wait on takeChat, NEVER raceChat or local() fallback!
     if(late&&isProRequest){
       const tk=await send({op:'takeChat',id:late}).catch(()=>null)
       if(isStaleAnyEpoch())return makeStaleResult()
       if(tk?.terminal===true)return makeTerminal(tk)
       if(tk?.noFrontendRetry===true){
         if(isUsableResp(tk)&&isValidZhOutput(tk.value,text))return {value:tk.value,noFrontendRetry:true,translationEpoch:tk.translationEpoch||'',cacheable:Boolean(tk.cacheable)}
         return makeTerminal(tk)
       }
       if(isUsableResp(tk)&&isValidZhOutput(tk?.value,text)){
         return {value:tk.value,translationEpoch:tk.translationEpoch||'',cacheable:Boolean(tk.cacheable)}
       }
       return makeTerminal({reason:tk?.reason||(tk?.staleEpoch?'pro_stale_epoch':'pro_late_chat_failed')})
     }
     if(isProRequest){
       return makeTerminal({reason:r?.reason||(r?.value?'pro_verify_failed':'pro_transport_unknown')})
     }
   }
   if(isProRequest){
     return makeTerminal({reason:'pro_local_fallback_blocked'})
   }
   if(liveRejectedVerify&&kind==='post'){
     return {value:originalInput,untranslated:true,fallback:true,cacheable:false,reason:'live_verify_failed'}
   }
   const local=async()=>{
     if(isStaleAnyEpoch())return makeStaleResult()
     const localText=kind==='chat'&&src==='en'?text.replace(/\bbc (?=i['’]?ve|i am|he is|she is|they are|it is)/ig,'because ').replace(/\bive (?=been|got|seen|never|already)/ig,"I've "):text
     const suffix=kind==='chat'&&src==='en'&&localText.match(/([?,!])\s*(what did i miss|what game is this)[?!]*$/i)
     const ending=suffix&&globalThis.chatPhrase?.(suffix[2])
     const sourceText=ending&&suffix.index>0?localText.slice(0,suffix.index)+suffix[1]:kind==='voice'&&src==='en'&&/\bgate-?keeping\b/i.test(text)&&/\b(?:art|artists?|arts|music|games?)\b/i.test(text)
       ?text.replace(/\bgate-?keeping(?: it)? like (?:there's|there is)\b/ig,'setting barriers for others as if there is'):localText
     const r=await send({op:'offline',text:sourceText,lang:src,kind,context,domainHint:normDomHint,traceId,source:source||kind})
     if(isStaleAnyEpoch())return makeStaleResult()
     if(r?.terminal===true)return makeTerminal(r)
     if(r?.staleEpoch===true)return makeStaleResult()
     if(r?.noFrontendRetry===true){
       if(isUsableResp(r)&&typeof r.value==='string'&&isValidZhOutput(r.value,text))return {value:r.value,noFrontendRetry:true,translationEpoch:r.translationEpoch||'',cacheable:Boolean(r.cacheable)}
       return makeTerminal(r)
     }
     if(/^暂不支持 [a-zA-Z_-]+$/.test(r?.error||'')&&['chat','page','post','voice'].includes(kind)){
       if(src!=='en'&&/\b(?:the|they|this|that|bro|chat|you|what|is|are|have|with|and|my|your|lol|lmao)\b/i.test(text))
         return translate({text,kind,lang:'en'})
       return {value:text,untranslated:true}
     }
     if(!r?.value)throw Error(r?.error||'未收到离线译文')
     if(!isUsableResp(r))return {value:originalInput,untranslated:true,fallback:true,cacheable:false}
     if((kind==='chat'||kind==='post'||kind==='voice')&&/[⁇�]/u.test(r.value)&&!/[⁇�]/u.test(text))
       return {value:originalInput,untranslated:true,fallback:true}
     let value=r.value.replace(/今天天天气/g,'今天天气')
     if(ending&&suffix.index>0)value+=ending
     const rawVoiceEcho=(kind==='voice'&&isUntranslatedVoiceEcho(originalInput,value,src))
     const quantities=text.match(/\d{1,3}(?:,\d{3})+(?:\.\d+)?/g)
     if(quantities?.some(q=>!value.replaceAll(',','').includes(q.replaceAll(',',''))))
       value+='（原文数字 '+quantities.join('、')+'）'
     if(kind==='image'&&globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig?.validateOcrTranslation){
       const chk=globalThis.dragonDisambig.validateOcrTranslation(originalInput,value)
       if(!chk.ok)return {value:originalInput,untranslated:true,fallback:true,rejectedReason:chk.reason}
     }
     if(rawVoiceEcho||(kind==='voice'&&isUntranslatedVoiceEcho(originalInput,value,src)))
       return {value,untranslated:true,fallback:true}
     return {value,fallback:stream,translationEpoch:r.translationEpoch||'',cacheable:Boolean(r.cacheable)}
   }
   const takeLateOnly=async()=>{
     if(isStaleAnyEpoch())return makeStaleResult()
     const tk=await send({op:'takeChat',id:late}).catch(()=>null)
     if(tk?.terminal===true)return makeTerminal(tk)
     if(isStaleAnyEpoch())return makeStaleResult()
     if(tk?.staleEpoch===true)return makeStaleResult()
     if(tk?.noFrontendRetry===true){
       if(isUsableResp(tk)&&isValidZhOutput(tk.value,text))return {value:tk.value,noFrontendRetry:true,translationEpoch:tk.translationEpoch||'',cacheable:Boolean(tk.cacheable)}
       return makeTerminal(tk)
     }
     const digits=s=>(String(s||'').match(/\d+(?:\.\d+)?/g)||[]).sort().join('|')
     if(isUsableResp(tk)&&typeof tk?.value==='string'&&isValidZhOutput(tk.value,text)&&digits(text)===digits(tk.value)){
       return {value:tk.value,translationEpoch:tk.translationEpoch||'',cacheable:Boolean(tk.cacheable)}
     }
     return {value:originalInput,untranslated:true,fallback:true,cacheable:false}
   }
   const fallbackReason=!stream?(text.length>360?'gt_360':'no_stream'):'live_failed'
   const logFallback=(via)=>{try{console.info('[lingopulse:fallback]',{kind,src,textLen:text.length,reason:fallbackReason,via})}catch{}}
   const fallback=()=>isStaleAnyEpoch()?makeStaleResult():(late?(kind==='chat'&&stream?takeLateOnly():(logFallback('raceChat'),raceChat(late,text,local))):(logFallback('local'),local()))
   if(late&&kind==='chat'&&stream)return takeLateOnly()
   if(kind==='post'&&stream)return fallback()
   if(src==='auto'||src.includes('_')||!globalThis.Translator)return fallback()
   const opts={sourceLanguage:src,targetLanguage:'zh'}
   if(!models.has(src)){
     if(await Translator.availability(opts).catch(()=>null)!=='available')return fallback()
     logFallback('chrome_ondevice')
     if(!models.has(src))models.set(src,Translator.create(opts).catch(e=>{models.delete(src);throw e}))
   }else{
     logFallback('chrome_ondevice')
   }
   let value
   try{value=await (await models.get(src)).translate(text)}catch{return fallback()}
   if(isStaleAnyEpoch())return makeStaleResult()
   const keepAuthToken=labMeta?.domain==='auth_security'||/\b(?:oauth2?|bearer|jwt|auth(?:entication)?|session|refresh|access\s+token|csrf)\b/i.test(text+' '+context)
   if(/\btokens?\b/i.test(text)&&!keepAuthToken&&!/\b(crypto|coin|blockchain|wallet)\b/i.test(text))value=value.replace(/代币|令牌/g,' token ')
   if(kind==='image'&&globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig?.validateOcrTranslation){
     const chk=globalThis.dragonDisambig.validateOcrTranslation(originalInput,value)
     if(!chk.ok)return {value:originalInput,untranslated:true,fallback:true,rejectedReason:chk.reason}
   }
   if(kind==='voice'&&isUntranslatedVoiceEcho(originalInput,value,src))
     return {value,untranslated:true,fallback:true}
   return {value,fallback:stream,cacheable:false}
 })()
 if(useMemCache)cache.set(key,job)
 if(cache.size>1500)cache.delete(cache.keys().next().value)
 try{
   const r=await job
   if(isStaleAnyEpoch()){
     if(cache.get(key)===job)cache.delete(key)
     return r?.terminal===true?r:makeStaleResult()
   }
   const canPersistAndKeep=useMemCache&&!engineCacheFrozen&&capturedRevision===engineRevision&&capturedEpoch===currentEngineEpoch&&ENGINE_EPOCH_RE.test(currentEngineEpoch)&&isUsableResp(r)&&!r?.untranslated&&r?.cacheable===true&&r?.translationEpoch===currentEngineEpoch
   if(!canPersistAndKeep){
     if(cache.get(key)===job)cache.delete(key)
   }else if(persistKey&&!r?.persistentCacheHit&&r?.value&&/[\u3400-\u9fff]/.test(r.value)){
     globalThis.__lingoLocalCache.set(persistKey,r.value,{noFrontendRetry:Boolean(r?.noFrontendRetry)}).catch(()=>{})
   }
   return finalizeGloss(r)
 }catch(e){
   if(cache.get(key)===job)cache.delete(key)
   throw e
 }
 }finally{
   if(coldTracker)activeColdTrackers.delete(coldTracker)
 }
}
let ctx,stream,node,ready=false,waiting=[],language,sessionId='',streamMode=true,epoch=0
function end(targetSession){
 if(typeof targetSession==='string'&&targetSession&&sessionId&&sessionId!==targetSession)return
 epoch++;ready=false;waiting=[];sessionId=''
 node?.disconnect();node=null
 stream?.getTracks().forEach(t=>t.stop());stream=null
 ctx?.close();ctx=null
}
function bytesToB64(buf){
 const bytes=new Uint8Array(buf)
 let str=''
 for(let j=0;j<bytes.length;j+=16384)str+=String.fromCharCode(...bytes.subarray(j,j+16384))
 return btoa(str)
}
function flush(){
 if(!ready||!waiting.length)return
 ready=false
 const item=waiting.shift()
 if(item.stream){
   send({op:'pcmChunk',lang:language,session:sessionId,seq:item.seq,pcm:bytesToB64(item.pcm)})
   // Continuous PCM mode doesn't wait for full ASR sentence reply before pushing the next 96ms frame
   ready=true
   if(waiting.length)queueMicrotask(flush)
 }else{
   send({op:'audio',lang:language,session:sessionId,audio:bytesToB64(item.pcm)})
 }
}
async function begin(m){
 if(typeof m?.session!=='string'||!m.session.trim())return {error:'missing_session'}
 end();const token=epoch
 language=m.lang
 sessionId=m.session.trim()
 streamMode=m.streamPcm!==false&&globalThis.dragonLabFlag?.('useSileroVad')!==false
 const input=await navigator.mediaDevices.getUserMedia({audio:{mandatory:{chromeMediaSource:'tab',chromeMediaSourceId:m.stream}},video:false})
 if(token!==epoch){input.getTracks().forEach(t=>t.stop());return}
 stream=input
 input.getAudioTracks()[0].onended=()=>{if(token===epoch)send({op:'lost'})}
 ctx=new AudioContext()
 const src=ctx.createMediaStreamSource(input)
 src.connect(ctx.destination)
 await ctx.audioWorklet.addModule('pcm.js')
 if(token!==epoch)return
 node=new AudioWorkletNode(ctx,'pcm',{numberOfOutputs:0,channelCount:1,channelCountMode:'explicit',processorOptions:{stream:streamMode}})
 node.port.onmessage=e=>{
   if(token!==epoch)return
   const item=e.data?.pcm?e.data:{pcm:e.data,seq:0,stream:false}
   const maxQ=item.stream?12:2
   if(waiting.length>=maxQ)waiting.shift()
   waiting.push(item);flush()
 }
 src.connect(node)
 await ctx.resume()
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
 if(m.dest!=='engine')return
 if(m.op==='syncTranslationEpoch'){applyTranslationEpochSync(m,true);reply({ok:true});return}
 if(m.op==='reset'){detectReady=null;warning='';return}
 if(m.op==='end'){end(m.session);return}
 if(m.op==='setVoiceLang'){language=m.lang||'auto';waiting=[];return}
 if(m.op==='next'){ready=true;flush();return}
 const job=m.op==='begin'?begin(m):translate(m)
 job.then(r=>reply(r||{}),e=>{if(m.op==='translate')hint(e.message,m.kind);reply({error:e.message})})
 return true
})



