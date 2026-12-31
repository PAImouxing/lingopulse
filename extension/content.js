(()=>{
if(globalThis.__dragoncontent)return
globalThis.__dragoncontent=true
const send=m=>chrome.runtime.sendMessage(m)
const room='yt-live-chat-text-message-renderer,yt-live-chat-paid-message-renderer,.vod-message,.video-chat__message,[data-a-target="chat-message-text"],.chat-line__message,[data-a-target="chat-line-message"],[data-e2e="chat-message"],[data-e2e="chat-room"],[role="log"],.chat-message'
const EXPLICIT_CAPTION_SELECTOR='.ytp-caption-segment,.ytp-caption-window-container,[data-a-target="player-closed-caption-text"],[data-e2e="video-caption-text"]'
const GENERIC_CAPTION_SELECTOR='[class*="caption-text" i],[class*="subtitle-text" i]'
const DOM_CAPTION_SELECTOR=EXPLICIT_CAPTION_SELECTOR+','+GENERIC_CAPTION_SELECTOR
const CAPTION_PLAYER_SCOPE='.video-player,.html5-video-player,[data-a-target="video-player"],[data-e2e*="player" i],[class*="video-player" i],[class*="jw-" i],[class*="vjs-" i],[class*="plyr" i],[class*="shaka-" i],[class*="player" i]'
const omit=EXPLICIT_CAPTION_SELECTOR+',script,style,noscript,code,pre,kbd,samp,var,textarea,input,input[type="password"],select,option,svg,canvas,math,.katex,mjx-container,.MathJax,[data-dragon-skip],[contenteditable]:not([contenteditable=false]),[role="textbox"],[role="combobox"],[role="searchbox"],.cm-editor,.monaco-editor,.CodeMirror,.ace_editor,.blob-code,.blob-wrapper,.react-code-lines,[translate=no],.notranslate,[data-dragon],#author-name,yt-live-chat-author-chip,[data-a-target="chat-message-username"],.chat-author__display-name,.video-chat__message-author,.mention-fragment,.vod-message__header time,[data-e2e*="user-name"],[data-e2e*="nickname"],[class*="Badge"],[class*="Username"],.hnuser,a[href^="user?id="],time,[data-testid="reply"],[data-testid="retweet"],[data-testid="unretweet"],[data-testid="like"],[data-testid="unlike"],[data-testid="bookmark"],[data-testid="removeBookmark"],[data-testid="app-text-transition-container"]'
function isPlayerCaptionElement(el){
 if(!el||el.nodeType!==1||!el.closest)return false
 if(el.closest(EXPLICIT_CAPTION_SELECTOR))return true
 const generic=el.closest(GENERIC_CAPTION_SELECTOR)
 if(!generic||generic.closest('[data-dragon]'))return false
 const playerScope=generic.closest(CAPTION_PLAYER_SCOPE)
 if(!playerScope)return false
 if(playerScope.querySelector?.('video'))return true
 return typeof pickCaptionOwnerVideo==='function'&&!!pickCaptionOwnerVideo([generic],true)
}
let voiceAt=0
let cfg={},version=0,pageEpoch=0,reqSerial=0,active=0,layer,timer
const original=new Map(), pending=new Map(), chat=new Set(), page=new Set(), blockState=new Map(), blockQueue=new Set()
const inFlightTraces=new Set(), observedIframes=new WeakSet(), boundSlots=new WeakSet(), trackedShadowRoots=new Set(), nodeGen=new WeakMap()
let observedRoots=new WeakSet(), cachedPageDomain='', cachedPageDomainEpoch=-1
const bumpNodeGen=el=>{if(el)nodeGen.set(el,(nodeGen.get(el)||0)+1)}
const getNodeGen=el=>el?(nodeGen.get(el)||0):0
function getPageDomainHint(el,kind,isChat){
 if(isChat||kind==='chat')return 'live_community'
 if(kind==='ui')return 'ui'
 if(cachedPageDomainEpoch!==pageEpoch){
   cachedPageDomainEpoch=pageEpoch
   cachedPageDomain=globalThis.dragonEntityGuard?.inferDomainHint?.(el,'page',false)||'general'
 }
 return cachedPageDomain||'general'
}
function splitChunks(text,maxChars=320){
 if(globalThis.dragonEntityGuard?.splitTranslationChunks)return globalThis.dragonEntityGuard.splitTranslationChunks(text,maxChars)
 const raw=String(text||'')
 if(!raw||raw.length<=maxChars)return raw?[raw]:[]
 const parts=[]
 for(const unit of raw.split(/(?<=[.!?。！？])\s+/)){
   if(parts.length&&parts.at(-1).length+unit.length<maxChars-10)parts[parts.length-1]+=' '+unit
   else parts.push(...(unit.match(new RegExp(`[\\s\\S]{1,${maxChars}}(?:\\s+|$)|[\\s\\S]{1,${maxChars}}`,'g'))||[]))
 }
 return parts
}
let blockActive=0
const nextTraceId=p=>(p||'pg')+'-'+pageEpoch+'-'+(++reqSerial)
const siteSource=()=>location.hostname||'unknown-site'
// Some quote cards carry only a language and direction, without a post test id.
const quoteBody='article [role=link] [data-testid="tweetText"],article [role=link] :is(div,p)[lang][dir]:not([data-dragon],[data-testid="User-Name"],[data-testid="UserName"],[data-testid="User-Name"] *),article [role=link] :is(div,p)[dir="auto"]:not([data-dragon],[data-testid="User-Name"],[data-testid="UserName"],[data-testid="User-Name"] *,time,time *)'
const socialSelector=quoteBody+',[data-testid="tweetText"],[data-testid="postText"],.status__content p,shreddit-post [slot="text-body"] p,shreddit-comment [slot="comment"] p,.cooked > p,.postMessage,.comment-body .markdown-body > p'
const activeSocialSelector=()=>globalThis.dragonLabFlag?.('siteEnhance')===false?'[data-dragon-none]':socialSelector
const genericBlockSelector='p,li,blockquote,h1,h2,h3,h4,td,figcaption,dd'
const inlineTagSet=new Set(['A','B','STRONG','EM','I','SPAN','MARK','ABBR','SMALL','SUB','SUP','TIME','CODE','KBD','SAMP','VAR','BR','Q','CITE','DFN','BDI','BDO','WBR','S','U','DEL','INS'])
const nonContentInlineSkipTags=new Set(['STYLE','SCRIPT','NOSCRIPT','TEMPLATE','LINK'])
const socialState=new Map(), socialQueue=new Set()
let socialActive=0
const retries=new WeakMap(),chatRetries=new WeakMap()
function decodeHtmlEntities(s){
 if(!s||!s.includes('&'))return s
 if(globalThis.dragonDisambig?.decodeHtmlEntities)return globalThis.dragonDisambig.decodeHtmlEntities(s)
 return String(s)
   .replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
   .replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&ldquo;/gi,'“').replace(/&rdquo;/gi,'”')
   .replace(/&lsquo;/gi,'‘').replace(/&rsquo;/gi,'’').replace(/&mdash;/gi,'—').replace(/&ndash;/gi,'–')
   .replace(/&trade;/gi,'™').replace(/&reg;/gi,'®').replace(/&copy;/gi,'©')
   .replace(/&#x([0-9a-f]+);/gi,(_,h)=>String.fromCodePoint(parseInt(h,16)))
   .replace(/&#(\d+);/g,(_,d)=>String.fromCodePoint(parseInt(d,10)))
}
function postOwnOrig(tn){
 const post=tn?.parentElement?.closest?.(activeSocialSelector())
 const rec=post&&socialState.get(post)
 if(!rec?.changed)return null
 for(const [n,orig,shown] of rec.changed)if(n===tn&&tn.data===shown)return orig
 return null
}
const LAYOUT_BLOCK_TAGS=new Set(['P','DIV','LI','BLOCKQUOTE','PRE','H1','H2','H3','H4','H5','H6','SECTION','ARTICLE','HEADER','FOOTER','ASIDE','MAIN','NAV','FIGURE','FIGCAPTION','DD','DT','TR'])
function isBlockLayoutEl(el){
 if(!el||el.nodeType!==1)return false
 const tag=String(el.tagName||'').toUpperCase()
 if(!LAYOUT_BLOCK_TAGS.has(tag))return false
 if(tag==='DIV'||tag==='SECTION'||tag==='ARTICLE'||tag==='P'){
   try{
     const d=(el.style?.display||(el.isConnected&&typeof getComputedStyle==='function'?getComputedStyle(el).display:'')).toLowerCase()
     if(d==='inline'||d==='inline-block'||d==='inline-flex'||d==='inline-grid'||d==='contents')return false
   }catch{}
 }
 return true
}
function postText(el,values,useOrig=false){
 if(!el)return ''
 if(el.nodeType===1&&(isHiddenIgnoredEl(el)||isSocialTimeElement(el,el)))return ''
 const copy=el.cloneNode(true)
 const textMap=new Map(),toRemove=[],inlineCopies=new Set()
 const syncPair=(origNode,copyNode)=>{
   if(!origNode||!copyNode)return
   const origKids=origNode.childNodes,copyKids=copyNode.childNodes
   if(!origKids||!copyKids)return
   const len=Math.min(origKids.length,copyKids.length)
   for(let i=0;i<len;i++){
     const oc=origKids[i],cc=copyKids[i]
     if(oc.nodeType===3){
       textMap.set(oc,cc)
       if(useOrig){
         const origRec=original.get(oc)
         if(origRec&&oc.data===origRec.shown)cc.data=origRec.text
         else{const po=postOwnOrig(oc);if(po!==null)cc.data=po}
       }
     }else if(oc.nodeType===1){
       if(isHiddenIgnoredEl(oc)||isSocialTimeElement(oc,el)){toRemove.push(cc);continue}
       if(!isBlockLayoutEl(oc))inlineCopies.add(cc)
       syncPair(oc,cc)
     }else{
       toRemove.push(cc)
     }
   }
 }
 syncPair(el,copy)
 if(values){
   const origNodes=postNodes(el)
   if(textMap.size){
     origNodes.forEach((n,i)=>{const cn=textMap.get(n);if(cn&&i<values.length)cn.data=values[i]})
   }else{
     postNodes(copy,el).forEach((n,i)=>{if(i<values.length)n.data=values[i]})
   }
 }
 for(const rm of toRemove)rm.remove()
 for(const block of copy.querySelectorAll('p,div,li,blockquote,h1,h2,h3,h4,h5,h6,section,article'))if(!inlineCopies.has(block)&&block.nextSibling)block.after('\n')
 for(const br of copy.querySelectorAll('br'))br.replaceWith('\n')
 for(const img of copy.querySelectorAll('img[alt]'))img.replaceWith(img.alt)
 // Prevent adjacent inline wrappers (e.g. GitHub nav spans) from gluing Latin words together
 for(const sp of copy.querySelectorAll('span,a,strong,em,b,code')){
   const prev=sp.previousSibling
   if(prev&&/[A-Za-z0-9]$/.test(prev.textContent||'')&&/^[A-Za-z0-9]/.test(sp.textContent||''))sp.before(' ')
 }
 return decodeHtmlEntities(copy.textContent).replace(/\p{Cf}/gu,'').trim()
}
// Extract scoped local context ONLY for the same chat room / post / video title.
// Never leak adjacent posts or unrelated body text into another item's prompt.
function chatContext(el){
 if(!globalThis.dragonLabFlag?.('chatContextForward'))return ''
 const parts=[]
 const title=document.querySelector('[data-a-target="stream-title"],h1.ytd-watch-metadata')?.textContent?.trim()
 const category=document.querySelector('[data-a-target="stream-game-link"]')?.textContent?.trim()
 if(category)parts.push(category)
 if(title)parts.push(title.slice(0,80))
 return parts.join(' | ').slice(0,120)
}
function getPostId(el){
 const art=el.closest?.('article')
 const link=art?.querySelector?.('a[href*="/status/"]')
 if(link?.href)return link.href.match(/\/status\/(\d+)/)?.[1]||link.href.slice(-32)
 return art?.dataset?.dragonPostId||el.dataset?.dragonPostId||''
}
function quoteContext(el){
 const article=el.closest('article')
 if(!article||el.closest('[role=link]')||!el.matches('[data-testid="tweetText"]'))return ''
 const parts=[]
 const quotes=article.querySelectorAll('[role=link] [data-testid="tweetText"],'+quoteBody)
 if(quotes.length===1&&quotes[0].closest('article')===article){
   parts.push(socialState.get(quotes[0])?.text||postText(quotes[0]))
 }
 const localCtx=article.querySelector('.x-ctx,[data-testid="socialContext"]')
 if(localCtx&&localCtx.closest('article')===article){
   const ct=postText(localCtx,null,true)
   if(ct)parts.push(ct)
 }
 return parts.filter(Boolean).join(' | ').slice(-160)
}
// Extract strictly local section heading or figure caption context (never mix unrelated sibling paragraphs!)
function localSectionContext(el){
 if(!el||!el.closest)return ''
 const parts=[]
 const fig=el.closest('figure')
 if(fig){
   const cap=fig.querySelector('figcaption')
   if(cap&&cap!==el){const t=(cap.textContent||'').trim();if(t&&t.length<=90)parts.push(t)}
 }
 const sec=el.closest('section,article,blockquote,aside')
 if(sec){
   const h=sec.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > header h1, :scope > header h2')
   if(h&&h!==el&&!h.contains(el)){
     const ht=(h.textContent||'').trim()
     if(ht&&ht.length<=80)parts.push(ht)
   }
 }
 const prev=el.previousElementSibling
 if(!parts.length&&prev&&/^H[1-4]$/.test(prev.tagName)&&!prev.matches('[data-dragon]')){
   const pt=(prev.textContent||'').trim()
   if(pt&&pt.length>=3&&pt.length<=80)parts.push(pt)
 }
 return parts.filter(Boolean).join(' | ').slice(0,120)
}
function undoPost(el){
 const old=socialState.get(el)
 if(!old)return
 socialState.delete(el)
 bumpNodeGen(el)
 old.extra?.remove()
 for(const [n,raw,shown] of old.changed)if(n.data===shown)n.data=raw
}
const HIDDEN_IGNORED_SELECTOR='[data-dragon],script,style,noscript,template,button,svg,[hidden]'
function isHiddenIgnoredEl(node){
 if(!node||node.nodeType!==1)return false
 if(node.matches?.(HIDDEN_IGNORED_SELECTOR))return true
 const st=node.style
 if(st&&(String(st.display||'').toLowerCase()==='none'||String(st.visibility||'').toLowerCase()==='hidden'))return true
 const styleAttr=node.getAttribute?.('style')
 if(styleAttr&&/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(styleAttr))return true
 try{
   if(typeof getComputedStyle==='function'&&node.isConnected){
     const cs=getComputedStyle(node)
     if(cs&&(cs.display==='none'||cs.visibility==='hidden'))return true
   }
 }catch{}
 return false
}
function isInsideHiddenIgnored(n,stopEl){
 let cur=n?.nodeType===3?n.parentElement:n
 while(cur){
   if(isHiddenIgnoredEl(cur))return true
   if(cur===stopEl)break
   cur=cur.parentElement
 }
 return false
}
function normalizeCompactText(s){
 return String(s||'').replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
}
function visibleCandidateText(el){
 if(!el)return ''
 const walk=(node,isRoot)=>{
   if(!node)return ''
   if(node.nodeType===3)return node.data||''
   if(node.nodeType===1){
     if(!isRoot&&isHiddenIgnoredEl(node))return ''
     if(node.childNodes){
       let out=''
       for(const ch of node.childNodes)out+=walk(ch,false)
       return out
     }
     return node.textContent||''
   }
   return ''
 }
 return normalizeCompactText(walk(el,true))
}
function isLocalExplicitTimeNode(el,rawT){
 const t=normalizeCompactText(rawT)
 if(!t||!/^\d{1,3}\s*(?:s|m|h|d|w|mo|y|yr|min|hr)$/i.test(t))return false
 const sel='time,relative-time,local-time'
 const timeEl=el?.closest?.(sel)
 if(!timeEl)return false
 const vis=visibleCandidateText(timeEl)
 return !vis||vis===t||/^\d{1,3}\s*(?:s|m|h|d|w|mo|y|yr|min|hr)$/i.test(vis)
}
function isSocialTimeLinkSafe(el,anchor,rawT,scopeEl){
 const t=normalizeCompactText(rawT)
 if(!t)return false
 if(globalThis.dragonEntityGuard?.isSocialTimeLink)return !!globalThis.dragonEntityGuard.isSocialTimeLink(el,anchor,t,scopeEl)
 if(/^\d{1,3}\s*(?:s|m|h|d|w|mo|y|yr|min|hr)$/i.test(t)){
   const sel='time,relative-time,local-time'
   if(el?.closest?.(sel))return true
   if(anchor&&el===anchor&&typeof anchor.querySelectorAll==='function'){
     const timeEls=[...anchor.querySelectorAll(sel)]
     if(timeEls.length){
       const timeText=normalizeCompactText(timeEls.map(node=>visibleCandidateText(node)).join(' '))
       if(timeText&&timeText===t)return true
     }
   }
 }
 return false
}
function isSocialTimeElement(cand,scopeEl){
 if(!cand||cand.nodeType!==1||!cand.matches?.('time,relative-time,local-time,a[href]'))return false
 const ct=visibleCandidateText(cand)
 if(!ct)return false
 const anchor=cand.matches?.('a[href]')?cand:cand.closest?.('a[href]')
 return isSocialTimeLinkSafe(cand,anchor,ct,scopeEl)
}
function isEmbeddedSocialTimeNode(n,rootEl,scopeEl=rootEl){
 const p=n?.parentElement
 if(!p)return false
 const cand=p.closest?.('time,relative-time,local-time,a[href]')
 if(!cand)return false
 if(rootEl&&cand!==rootEl&&typeof rootEl.contains==='function'&&!rootEl.contains(cand))return false
 return isSocialTimeElement(cand,scopeEl)
}
function postNodes(el,scopeEl=el){
 const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT),nodes=[]
 while(walker.nextNode()){
   const n=walker.currentNode
   if(!isInsideHiddenIgnored(n,el)&&!isEmbeddedSocialTimeNode(n,el,scopeEl))nodes.push(n)
 }
 return nodes
}
function samePost(el,record){
 const nodes=postNodes(el)
 return nodes.length===record.snapshot.length&&nodes.every((n,i)=>record.snapshot[i][0]===n&&record.snapshot[i][1]===n.data)
}
function requestPost(el){
 if(el.matches(quoteBody)&&!el.matches('[data-testid="tweetText"],[data-testid="postText"]')&&el.querySelector('[data-testid="tweetText"],[data-testid="User-Name"],[data-testid="UserName"]'))return
 if(!cfg.page||!el.isConnected||el.isContentEditable||el.closest('[contenteditable=true],[data-dragon]'))return
 const known=socialState.get(el)
 if(known&&samePost(el,known)&&known.context===quoteContext(el)&&(known.pending||known.skipped||known.extra||known.changed?.length))return
 undoPost(el)
 if(!postText(el))return
 const r=el.getBoundingClientRect()
 if(r.bottom<-400||r.top>innerHeight+400){watch.observe(el);return}
 socialQueue.add(el)
 queueMicrotask(pumpPosts)
}
function pickClosestToCenter(q){
 if(!q.size)return null
 if(q.size===1){const item=q.values().next().value;q.delete(item);return item}
 const mid=innerHeight/2
 let best=null,bestDist=Infinity
 for(const item of q){
   const el=item.nodeType===3?item.parentElement:item
   if(!el||!el.isConnected){q.delete(item);continue}
   let dist=mid
   try{
     const r=el.getBoundingClientRect()
     dist=Math.abs((r.top+r.bottom)/2-mid)
   }catch{}
   if(dist<bestDist){bestDist=dist;best=item}
 }
 if(best!==null)q.delete(best)
 return best
}
function pumpPosts(){
 while(socialActive<4&&socialQueue.size){
  const el=pickClosestToCenter(socialQueue)
  if(!el)continue
  if(!el.isConnected||socialState.has(el))continue
  const r=el.getBoundingClientRect()
  if(r.bottom<-400||r.top>innerHeight+400){watch.observe(el);continue}
  socialActive++
  translatePost(el).catch(()=>{}).finally(()=>{socialActive--;pumpPosts()})
 }
}
// Normalize presentation alphabets only. NFKC on an entire post can alter units, fractions and names.
function plainLetters(s){
 return s.replace(/[\u{1D400}-\u{1D7FF}\uFF21-\uFF3A\uFF41-\uFF5A\u2102\u210B-\u210E\u2110-\u2113\u2115\u2119-\u211D\u2124\u2128\u212C-\u212D\u212F-\u2131\u2133-\u2134]/gu,c=>c.normalize('NFKC'))
}
function normalizeDeclaredLang(raw){
 const s=String(raw||'').trim().replaceAll('_','-').toLowerCase()
 if(s==='zh-yue'||s.startsWith('zh-yue-'))return 'yue'
 const tag=s.split('-',1)[0].trim()
 if(tag==='in')return 'id'
 if(tag==='jpn')return 'ja'
 if(tag==='kor')return 'ko'
 if(tag==='cmn'||tag==='zho'||tag==='chi')return 'zh'
 return (/^[a-z]{2}$/.test(tag)||tag==='yue'||tag==='tha')?tag:''
}
function getDeclaredLangHint(el){
 const raw=el?.closest?.('[lang]')?.getAttribute?.('lang')||el?.getAttribute?.('lang')||document.documentElement?.lang||''
 return normalizeDeclaredLang(raw)
}
function getHanAmbigLangHint(el){
 const d=getDeclaredLangHint(el)
 return (d==='ja'||d==='ko'||d==='yue')?d:''
}
function isTerminalTranslationFailure(r){
 return Boolean(r&&(r.terminal===true||r.staleEpoch===true||r.untranslated===true||(r.noFrontendRetry===true&&(r.fallback===true||r.error||!r.value))))
}
function scriptLanguage(text){
 if(/\p{Script=Thai}/u.test(text))return 'th'
 if(/\p{Script=Hangul}/u.test(text))return 'ko'
 if(/[\u3040-\u30ff]/u.test(text))return 'ja'
 return undefined
}
function hasConflictingScriptOrNonAsciiLetter(text){
 return /(?![A-Za-z])\p{L}/u.test(String(text||''))
}
function postLanguage(text,declared){
 const sc=scriptLanguage(text)
 if(sc)return sc
 const d=normalizeDeclaredLang(declared)
 if(!d)return undefined
 if(d==='zh'&&!/\p{Script=Han}/u.test(text))return undefined
 if(d==='en'){
   // Never let untrusted DOM lang="en" override conflicting scripts, accented Latin, or short ASCII foreign words.
   if(hasConflictingScriptOrNonAsciiLetter(text))return undefined
   const words=String(text||'').toLowerCase().match(/[a-z]{2,}(?:'[a-z]+)?/g)||[]
   if(words.length<5)return undefined
   const enStops=new Set(['the','and','for','with','from','this','that','not','are','was','were','have','has','had','you','your','their','they','which','what','when','where','should','would','could','does','did','will','into','about','between','before','after','during','without','because','through','using','mean','always','never','every','other','also','only','both','each','more','most','than','then','here','there','these','those','cannot','while','being','our','of','to','by','we','it','its','been','own','any','such','how','why','who','whom','whose'])
   const hits=new Set()
   for(const w of words)if(enStops.has(w)){hits.add(w);if(hits.size>=2)return 'en'}
   return undefined
 }
 if(hasConflictingScriptOrNonAsciiLetter(text))return undefined
 return d
}
const durationUnits={day:'天',days:'天',month:'个月',months:'个月',year:'年',years:'年','วัน':'天','เดือน':'个月','ปี':'年',hari:'天',bulan:'个月',tahun:'年'}
const shopTerms=new Map(Object.entries({
 'ส่วนตัว':'个人专用','รายเดือน':'按月','รายปี':'按年','พร้อมส่ง':'现货','ราคา':'价格','สนใจสั่งซื้อ':'有意购买请联系','ต่อเมลได้':'可用原邮箱续订','แอคไทยแท้':'泰国本区账号',
 'พร้อมใช้งาน':'即开即用','สอบถามเพิ่มเติม':'详情请咨询','ติดต่อ':'联系','ประกัน':'保障','รับประกัน':'提供保障','สั่งซื้อ':'下单','สินค้าหมด':'售罄','ส่งฟรี':'免运费'
}))
// Thai listings often omit spaces between words. Match complete service clauses only.
function serviceClause(s){
 const support=s.match(/^(?:ดูแล|รับประกัน)(?:ตลอดการใช้งาน|ตลอดอายุการใช้งาน)(?:\s+(.+))?$/u)
 if(support){
   const tail=support[1]&&serviceClause(support[1])
   if(!support[1]||tail)return '使用期间全程提供售后服务'+(tail?'，'+tail:'')
 }
 const claim=s.match(/^(เมล|อีเมล|แอค|บัญชี)(?:ปิด|โดนปิด|ถูกปิด)\s*(รับเคลม|ไม่รับเคลม)$/u)
 if(claim)return (/เมล/u.test(claim[1])?'邮箱':'账号')+'被停用'+(claim[2]==='รับเคลม'?'可申请售后':'不予受理售后')
 const renew=s.match(/^(?:เบื่อ(แอค|บัญชี)หลุด\s*)?(?:ต้องลอง|ลอง)(?:แบบ)?ต่อ(?:เมล|อีเมล)(?:เดิม)?$/u)
 if(renew)return (renew[1]?'不想账号老掉线？':'')+'试试用原邮箱续订'
}
function labelLine(s,shop){
 if(shop){
   const service=serviceClause(s)
   if(service)return service
   const term=shopTerms.get(s.replace(/\s*[:：]$/,''))
   if(term)return term+(/[:：]$/.test(s)?'：':'')
   const duration=s.match(/^(\d+)\s*(days?|months?|years?|วัน|เดือน|ปี|hari|bulan|tahun)$/i)
   if(duration)return duration[1]+' '+durationUnits[duration[2].toLowerCase()]
 }
 if(/^(?:hi|hello|hey)[!.]?$/i.test(s))return '你好'
 const offer=s.match(/^(wts|wtb|wtt)\b\s*[:：-]?\s*(.+)$/i)
 if(offer&&/\b(?:netflix|canva|disney|chat\s*gpt|premium|youtube|spotify|subscription|account|tickets?|usd)\b|[$€£฿]|\d+\s*(?:gb|months?)/i.test(offer[2]))
   return ({wts:'出售',wtb:'求购',wtt:'求换'})[offer[1].toLowerCase()]+'：'+offer[2]
 if(/^(?:chat\s*gpt|gemini|claude|youtube|spotify|netflix)(?:\s+(?:plus|premium|pro|go|team))*[+ .]*$/i.test(s))return s.replace(/^chat\s*gpt/i,'ChatGPT')
 return ''
}
function planPost(nodes,shop,el){
 const rows=[],jobs=[]
 for(const n of nodes){
   if(isEmbeddedSocialTimeNode(n,el)){rows.push([]);continue}
   const locked=n.parentElement.closest('a,time,relative-time,local-time,code,pre,kbd,samp,var,[translate=no]')
   if(locked&&(!el||locked!==el&&el.contains(locked))){rows.push([n.data]);continue}
   const row=[]
   rows.push(row)
   // Keep delimiters verbatim and translate only the parts between them.
   for(const raw of n.data.split(/(\r?\n|\d+[ \t]*(?:days?|months?|years?|วัน|เดือน|ปี|hari|bulan|tahun)(?=[ \t]*(?:[฿$€£¥₹₩]|[\d.,]+[ \t]*[฿$€£¥₹₩]))|[\d.,]+[ \t]*[฿$€£¥₹₩]|[฿$€£¥₹₩][ \t]*\d[\d.,]*|https?:\/\/[^\s]+|www\.\S+|(?:[\w-]+\.)+[a-z]{2,}\/\S+|[@#][\p{L}\p{M}\p{N}_]+|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)/giu)){
     const at=row.push(raw)-1
     if(!raw.trim()||/^(?:https?:\/\/|www\.|(?:[\w-]+\.)+[a-z]{2,}\/|[@#])/i.test(raw))continue
     const text=plainLetters(raw.replace(/\p{Cf}/gu,'').trim())
     if(!/\p{L}/u.test(text.replace(/\p{Script=Han}/gu,'')))continue
     const put=value=>{row[at]=raw.replace(raw.trim(),()=>value)}
     const local=labelLine(text,shop)
     if(local){put(local);continue}
     jobs.push({text,put,_row:row,_at:at})
   }
 }
 return {rows,jobs}
}
function formatReadableParagraphs(zh,kind='page'){
 const txt=String(zh||'').trim()
 if(!txt||txt.includes('\n\n')||(kind!=='post'&&kind!=='page'))return txt
 const hanCount=(txt.match(/[\u3400-\u9fff]/g)||[]).length
 const minHan=kind==='post'?75:150
 if(hanCount<minHan)return txt
 const sents=[]
 let buf='',inQuote=false
 for(let i=0;i<txt.length;i++){
   const ch=txt[i]
   buf+=ch
   if(ch==='“'||ch==='「'||ch==='『')inQuote=true
   else if(ch==='”'||ch==='」'||ch==='』')inQuote=false
   else if(!inQuote&&/[。！？!?]/.test(ch)){
     const next=txt[i+1]||''
     if(/[。！？!?…"'”’」』]/.test(next))continue
     if(buf.trim())sents.push(buf.trim())
     buf=''
   }
 }
 if(buf.trim())sents.push(buf.trim())
 const minSents=kind==='post'?3:4
 if(sents.length<minSents)return txt
 const pivotRe=/^(?:那|但是|不过|然而|而且|另外|此外|总之|最后|现在|顺便|话说|其实|所以|因此|换句话说|另一方面|总结一下|总的来说|回到)/
 if(kind==='post'){
   // 社交长帖：引子 → 展开 → 收尾，每 2-4 句或转折句前插入空行，极短句合并避免太碎
   const merged=[]
   for(const s of sents){
     if(merged.length&&merged[merged.length-1].length<14&&!pivotRe.test(s))merged[merged.length-1]+=' '+s
     else merged.push(s)
   }
   const out=[]
   let groupCount=0
   for(let i=0;i<merged.length;i++){
     const s=merged[i]
     if(i>0){
       if(groupCount>=3||(groupCount>=2&&pivotRe.test(s))||(i===1&&s.length>=20&&merged.length>=4)) {
         out.push('\n\n');groupCount=0
       }else{
         out.push('\n')
       }
     }
     out.push(s);groupCount++
   }
   return out.join('').trim()
 }
 // 正式长文段落：按 110-150 汉字或逻辑转折句插入空行，不拆碎成单行
 const paras=[];let cur=''
 for(const s of sents){
   const curHan=(cur.match(/[\u3400-\u9fff]/g)||[]).length
   if(cur&&(curHan>=110||(curHan>=80&&pivotRe.test(s)))){
     paras.push(cur.trim());cur=s
   }else{
     cur+=s
   }
 }
 if(cur.trim())paras.push(cur.trim())
 return paras.join('\n\n')
}
function isWindowsOsContext(text,scopeText=''){
 const all=String(text||'')+' '+String(scopeText||'')
 return /\bWindows\s+(?:1[01]|[78]|XP|Vista|NT|Server|Phone|CE|Home|Pro|Enterprise|Subsystem|Terminal|Defender|Update|Store|Hello)\b/i.test(all)
   ||/\bMicrosoft\s+Windows\b/i.test(all)
   ||/\b(?:on|for|under|using|install(?:ed)?\s+on|runs?\s+on|built\s+for)\s+Windows\b/i.test(all)
   ||/\b(?:macOS|Linux|Ubuntu|Debian|iOS|Android|WSL)\b/i.test(all)
}
const dynamicTickMap=new WeakMap()
function isDynamicCounterText(n,t){
 if(/^\s*\d{1,3}:\d{2}(?::\d{2})?\s*$/.test(t))return true
 if(/^\s*[\d,.]+\s*(?:[KMBkmb]|千|万|億|억|천|만)?\s*(?:viewers?|watching|likes?|reposts?|retweets?|repl(?:y|ies)|comments?|bookmarks?|views?|shares?|impressions?|online|subscribers?|followers?|观众|人正在观看|点赞|转发|回复|评论|收藏|浏览|次观看)\s*$/i.test(t))return true
 if(/^\s*[\d,.]+\s*(?:[KMBkmb]|千|万|億|억|천|만)\s*$/.test(t)){
   const p=n?.nodeType===1?n:n?.parentElement
   if(!p||p.closest?.('[role="group"],button,[role="button"],a[href*="/analytics"],[data-testid="app-text-transition-container"],[data-testid="reply"],[data-testid="retweet"],[data-testid="unretweet"],[data-testid="like"],[data-testid="unlike"],[data-testid="bookmark"],[data-testid="removeBookmark"]'))return true
 }
 const now=Date.now()
 const rec=dynamicTickMap.get(n)
 if(rec&&now-rec.start<2000){
   if(rec.last!==t){rec.count++;rec.last=t;if(rec.count>=3)return true}
 }else{
   dynamicTickMap.set(n,{start:now,last:t,count:1})
 }
 return false
}
function isNavCapsuleControl(el){
 return !!el?.closest?.('nav a,aside a,button,[role=tab],[role=menuitem],[aria-current]')
}
function hasCompactCapsuleStyle(el){
 if(!el||typeof getComputedStyle!=='function')return false
 if(isNavCapsuleControl(el))return true
 try{
   const cs=getComputedStyle(el)
   const rad=parseFloat(cs.borderTopLeftRadius||'0')
   const hasBorder=parseFloat(cs.borderTopWidth||'0')>0||parseFloat(cs.borderBottomWidth||'0')>0
   const fixedH=cs.height&&cs.height!=='auto'&&parseFloat(cs.height)<=46
   const maxH=cs.maxHeight&&cs.maxHeight!=='none'&&parseFloat(cs.maxHeight)<=52
   return (rad>=6&&hasBorder)||(fixedH||maxH)
 }catch{return false}
}
function appendPost(el,record,value){
 const formatted=formatReadableParagraphs(value,el?.closest?.(activeSocialSelector())?'post':'page')
 const extra=document.createElement('span')
 extra.dataset.dragon='';extra.lang='zh-Hans';extra.dir='ltr'
 extra.style.cssText='display:block;margin-top:.45em;white-space:pre-line;overflow-wrap:anywhere;line-height:1.56;color:inherit'
 extra.textContent=formatted;record.extra=extra;el.append(extra)
}
function breakSeparatorBetween(root,a,b){
 if(!root||!a||!b||a===b)return ''
 let seenA=false,brCount=0,blockBreak=false
 const walk=node=>{
   if(node===a){seenA=true;return false}
   if(node===b)return true
   if(node.nodeType===1){
     if(node!==root&&isHiddenIgnoredEl(node))return false
     const tag=String(node.tagName||'').toUpperCase()
     if(seenA){
       if(tag==='BR'){brCount++;return false}
       if(isBlockLayoutEl(node))blockBreak=true
     }
     if(node.childNodes){
       for(const ch of node.childNodes){if(walk(ch))return true}
     }
     if(seenA&&node!==root&&isBlockLayoutEl(node))blockBreak=true
   }
   return false
 }
 walk(root)
 if(brCount>0)return '\n'.repeat(brCount)
 return blockBreak?'\n':''
}
function hasBreakBetween(root,a,b){
 return !!breakSeparatorBetween(root,a,b)
}
async function translateLayout(el,record,nodes,lang){
 const ep=pageEpoch,v=version,gen=getNodeGen(el)
 const pageDomHint=getPageDomainHint(el,'post',false)
 const domHint=globalThis.dragonEntityGuard?.inferPostDomainHint?.(record.text,pageDomHint)||pageDomHint
 const shop=/(?:\d\s*[฿$€£¥₹₩]|[฿$€£¥₹₩]\s*\d|\b(?:wts|wtb|wtt|usd|eur|idr|thb)\b)/i.test(record.text)
 const {rows,jobs}=planPost(nodes,shop,el)
 const valid=()=>ep===pageEpoch&&v===version&&getNodeGen(el)===gen&&socialState.get(el)===record&&el.isConnected&&samePost(el,record)
 let failed=false,terminalStop=false
 const pendingLines=new Map()
 const initial=nodes.map(n=>n.data)
 function renderRows(){
   const values=rows.map((row,i)=>row.length?row.join(''):initial[i])
   if(values.every((s,i)=>s===initial[i]))return
   if(cfg.dual){
     const value=postText(el,values)
     if(!record.extra)appendPost(el,record,value)
     else if(record.extra.textContent!==value)record.extra.textContent=value
     return
   }
   record.changed=nodes.flatMap((n,i)=>initial[i]===values[i]?[]:[[n,initial[i],values[i]]])
   for(const [n,,shown] of record.changed)if(n.data!==shown)n.data=shown
   record.snapshot=nodes.map(n=>[n,n.data])
 }
 if(!jobs.length){
   if(valid())renderRows()
   retries.delete(el)
   return
 }
 const PURE_EMOJI_RE=/^(?:\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*)+$/u
 const hasNonEmojiProtected=()=>Boolean(el.querySelector('a,code,time,relative-time,local-time,[translate=no],.x-ctx,[data-testid="socialContext"]'))
 function buildPackFromStreams(streams){
   const parts=[],phMap=[],items=[]
   for(const st of streams){
     if(st.kind==='sep'){
       if(parts.length){
         const tailNl=(parts[parts.length-1].match(/\n+$/)||[''])[0].length
         const need=st.nl-tailNl
         if(need>0)parts.push('\n'.repeat(need))
       }
       continue
     }
     if(st.kind==='job'){
       parts.push(st.lead+st.job.text+st.trail)
       items.push({kind:'job',job:st.job,rIdx:st.rIdx,j:st.j})
     }else if(st.kind==='ws'){
       parts.push(st.tok)
     }else if(st.kind==='ph'){
       const ph=`[[${phMap.length}]]`
       phMap.push({ph,tok:st.tok})
       items.push({kind:'ph',ph,tok:st.tok,rIdx:st.rIdx,j:st.j})
       parts.push(ph)
     }
   }
   let text=parts.join('')
   const edgePh=[]
   // Peel pure leading/trailing emoji tokens out of text so models never drop a trailing [[0]] and trigger fallback.
   let leadTok='',trailTok=''
   while(items.length&&items[0].kind==='ph'&&PURE_EMOJI_RE.test(items[0].tok.trim())){
     const it=items.shift()
     const idx=text.indexOf(it.ph)
     if(idx>=0&&!text.slice(0,idx).trim()){
       leadTok+=text.slice(0,idx)+it.tok
       text=text.slice(idx+it.ph.length)
       edgePh.push(it.ph)
     }else{items.unshift(it);break}
   }
   while(items.length&&items[items.length-1].kind==='ph'&&PURE_EMOJI_RE.test(items[items.length-1].tok.trim())){
     const it=items.pop()
     const idx=text.lastIndexOf(it.ph)
     if(idx>=0&&!text.slice(idx+it.ph.length).trim()){
       trailTok=it.tok+text.slice(idx+it.ph.length)+trailTok
       text=text.slice(0,idx)
       edgePh.push(it.ph)
     }else{items.push(it);break}
   }
   const activePh=phMap.filter(p=>!edgePh.includes(p.ph))
   const reindexedPh=[]
   let cleanText=text.trim()
   if(activePh.length){
     const remap=new Map()
     activePh.forEach((p,idx)=>{
       const np=`[[${idx}]]`
       remap.set(p.ph,np)
       reindexedPh.push({ph:np,tok:p.tok})
     })
     for(const it of items)if(it.kind==='ph'&&remap.has(it.ph))it.ph=remap.get(it.ph)
     cleanText=cleanText.replace(/\[\[\d+\]\]/g,m=>remap.get(m)||m)
   }
   return {text:cleanText,phMap:reindexedPh,items,leadTok,trailTok,rawText:parts.join('').trim()}
 }
 const allStreams=[]
 let prevRowIdx=-1
 for(let rIdx=0;rIdx<rows.length;rIdx++){
   const row=rows[rIdx]
   const rowStreams=[]
   for(let j=0;j<row.length;j++){
     const tok=row[j]
     const job=jobs.find(x=>x._row===row&&x._at===j)
     if(job){
       rowStreams.push({kind:'job',job,rIdx,j,lead:tok.match(/^[ \t]*/)[0],trail:tok.match(/[ \t]*$/)[0]})
     }else if(/^\r?\n$/.test(tok)){
       const prev=rowStreams[rowStreams.length-1]
       if(prev?.kind==='sep')prev.nl++
       else rowStreams.push({kind:'sep',nl:1})
     }else if(!tok){
       continue
     }else if(!tok.trim()){
       rowStreams.push({kind:'ws',tok})
     }else{
       rowStreams.push({kind:'ph',tok,rIdx,j})
     }
   }
   if(rowStreams.length){
     if(prevRowIdx>=0&&allStreams.length){
       const sep=breakSeparatorBetween(el,nodes[prevRowIdx],nodes[rIdx])
       if(sep){
         const prev=allStreams[allStreams.length-1]
         if(prev?.kind==='sep')prev.nl=Math.max(prev.nl,sep.length)
         else allStreams.push({kind:'sep',nl:sep.length})
       }
     }
     for(const st of rowStreams){
       const prev=allStreams[allStreams.length-1]
       if(st.kind==='sep'&&prev?.kind==='sep')prev.nl+=st.nl
       else allStreams.push(st)
     }
     prevRowIdx=rIdx
   }
 }
 function applyPackToRows(pack,outText){
   const activePh=pack.phMap
   const positions=[]
   let scan=0
   for(const p of activePh){
     const idx=outText.indexOf(p.ph,scan)
     if(idx<0||outText.indexOf(p.ph,idx+p.ph.length)>=0)return false
     positions.push({start:idx,end:idx+p.ph.length})
     scan=idx+p.ph.length
   }
   const segs=[]
   let pos=0
   for(const p of positions){segs.push(outText.slice(pos,p.start));pos=p.end}
   segs.push(outText.slice(pos))
   const gaps=[]
   let cur=[]
   for(const it of pack.items){
     if(it.kind==='ph'){gaps.push(cur);cur=[]}
     else cur.push(it)
   }
   gaps.push(cur)
   if(gaps.length!==segs.length)return false
   // Check every non-empty text gap has a writable job slot before mutating rows.
   for(let g=0;g<segs.length;g++){
     const cleanSeg=segs[g].replace(/^\n+|\n+$/g,'')
     if(!gaps[g].length&&/\p{L}/u.test(cleanSeg))return false
   }
   const written=new Set()
   for(let g=0;g<segs.length;g++){
     const gapJobs=gaps[g]
     if(!gapJobs.length)continue
     let seg=segs[g].replace(/^\n+|\n+$/g,'').replace(/([。！？!?.][ \t]*\n+)[，,、；;]+[ \t]*/g,'$1')
     const prevPhEnd=g>0&&/[。！？!?.]\s*$/.test(activePh[g-1].tok)
     if((prevPhEnd||/^\s*\n/.test(segs[g]))&&/^[，,、；;]/.test(seg)&&!/^[，,、；;]/.test(gapJobs[0].job.text))seg=seg.replace(/^[，,、；;]+\s*/,'')
     if(gapJobs.length===1){
       const {job}=gapJobs[0]
       const raw=job._row[job._at]
       const lead=raw.match(/^[ \t]*/)[0]
       const trail=raw.match(/[ \t]*$/)[0]
       job._row[job._at]=(lead&&!/^[ \t]/.test(seg)?lead:'')+seg.trim()+(trail&&!/[ \t]$/.test(seg)?trail:'')
       written.add(job)
       continue
     }
     const sameRow=gapJobs.every(x=>x.rIdx===gapJobs[0].rIdx)
     if(sameRow){
       const row=gapJobs[0].job._row
       const lo=gapJobs[0].j,hi=gapJobs[gapJobs.length-1].j
       for(let k=lo;k<=hi;k++)row[k]=k===lo?seg:''
       gapJobs.forEach(x=>written.add(x.job))
       continue
     }
     const parts=seg.split(/\n+/)
     if(parts.length===gapJobs.length){
       gapJobs.forEach((x,i)=>{x.job.put(parts[i].trim());written.add(x.job)})
     }else{
       gapJobs[0].job.put(seg.trim())
       written.add(gapJobs[0].job)
       for(let i=1;i<gapJobs.length;i++){gapJobs[i].job._row[gapJobs[i].j]='';written.add(gapJobs[i].job)}
     }
   }
   return written
 }
 const filledJobs=new Set()
 const wholePack=buildPackFromStreams(allStreams)
 // Round-11: whole-post placeholder batching! Prevents shattering a multi-line/emoji/fancy post into
 // 5-12 context-less fragments (which flooded queues & caused half-translated tweets like WIN->胜利).
 if(jobs.length>=2){
   const wholeText=wholePack.text
   const phMap=wholePack.phMap
   if(wholeText&&wholeText.length<=340&&phMap.length<=12&&/\p{L}/u.test(wholeText.replace(/\[\[\d+\]\]|\p{Script=Han}/gu,''))){
     let sendWhole=wholeText
     const vocMap=[]
     if(globalThis.dragonEntityGuard?.protectDirectVocatives){
       const vr=globalThis.dragonEntityGuard.protectDirectVocatives(wholeText,el)
       if(vr.phMap?.length){sendWhole=vr.text;vocMap.push(...vr.phMap)}
     }
     const pTid=nextTraceId('pw')
     const allPh=[...phMap,...vocMap]
     streamTargets.set(pTid,{el,record,phMap:allPh})
     const reqWholeLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(wholeText)
     const r=await send({op:'translate',kind:'post',postId:getPostId(el),traceId:pTid,source:siteSource(),text:sendWhole,lang:reqWholeLang,pageLangHint:lang,context:record.context||(shop?'商品或订阅的价格与服务说明，保留品牌和数字。':''),domainHint:domHint}).catch(()=>null)
     clearStreamPreview(pTid,record)
     if(!valid())return
     if(r?.skippedBackground){if(socialState.get(el)===record)socialState.delete(el);retries.delete(el);return}
     if(isTerminalTranslationFailure(r)||r?.skippedMt){record.skipped=true;retries.delete(el);return}
     if(r?.value&&!r.error&&/\p{Script=Han}/u.test(r.value)){
       const rawOut=r.value.trim()
       let vocOut=rawOut
       const vocIntact=vocMap.every(p=>vocOut.includes(p.ph))
       if(vocIntact){
         for(const p of vocMap)vocOut=vocOut.replace(p.ph,()=>p.tok)
       }
       const allPhIntact=vocIntact&&phMap.every(p=>vocOut.includes(p.ph))
       if(allPhIntact){
         let outVal=wholePack.leadTok+vocOut+wholePack.trailTok
         for(const p of phMap)outVal=outVal.replace(p.ph,()=>p.tok)
         if(outVal.replace(/\s+/g,' ')===record.text.replace(/\s+/g,' ')){retries.delete(el);return}
         const srcNums=(record.text.match(/\d+(?:[.,]\d+)*/g)||[]).join('|')
         const outNums=(outVal.match(/\d+(?:[.,]\d+)*/g)||[]).join('|')
         const numsOk=!srcNums||(globalThis.dragonDisambig?.numbersEquivalent?globalThis.dragonDisambig.numbersEquivalent(record.text,outVal,{kind:'post'}):srcNums===outNums)||phMap.some(p=>/\d/.test(p.tok))
         if(numsOk){
           const keepsNewlines=!outVal.includes('\n')||(typeof getComputedStyle==='function'&&el.isConnected&&/^pre/.test(getComputedStyle(el).whiteSpace||''))
           if(!cfg.dual&&keepsNewlines){
             const applied=applyPackToRows(wholePack,vocOut)
             if(applied&&applied.size){renderRows();retries.delete(el);return}
             if(!hasNonEmojiProtected()){
               const safeNodes=nodes.filter(n=>!isEmbeddedSocialTimeNode(n,el))
               if(safeNodes.length===nodes.length){
                 const edits=[]
                 safeNodes.forEach((n,idx)=>{const shown=idx===0?outVal:'';if(n.data!==shown)edits.push([n,n.data,shown])})
                 record.changed=edits
                 for(const [n,,shown] of edits)n.data=shown
                 record.snapshot=nodes.map(n=>[n,n.data])
                 retries.delete(el);return
               }
             }
           }
           if(cfg.dual||el.querySelector('a,img,br,code,time,relative-time,local-time,[translate=no],p,div,li,blockquote,h1,h2,h3,h4,h5,h6,section,article,.x-ctx,[data-testid="socialContext"]')){
             appendPost(el,record,outVal)
           }else{
             const edits=[]
             const safeNodes=nodes.filter(n=>!isEmbeddedSocialTimeNode(n,el))
             if(safeNodes.length!==nodes.length){
               appendPost(el,record,outVal)
             }else{
               safeNodes.forEach((n,idx)=>{const shown=idx===0?outVal:'';if(n.data!==shown)edits.push([n,n.data,shown])})
               record.changed=edits
               for(const [n,,shown] of edits)n.data=shown
               record.snapshot=nodes.map(n=>[n,n.data])
             }
           }
           retries.delete(el)
           return
         }
       }
     }
     if(r?.noFrontendRetry===true){retries.delete(el);return}
   }
   // Paragraph/logical-line placeholder batching for long posts (>340 chars / >12 placeholders) or whole-post miss.
   // Splits on blank lines first and single newlines only if a paragraph exceeds 340 chars, keeping "I asked @Figma's agent" intact!
   const splitStreamBySep=(streamList,minNl)=>{
     const chunks=[];let cur=[]
     for(const st of streamList){
       if(st.kind==='sep'&&st.nl>=minNl){
         if(cur.some(x=>x.kind==='job'))chunks.push(cur)
         cur=[]
       }else{
         cur.push(st)
       }
     }
     if(cur.some(x=>x.kind==='job'))chunks.push(cur)
     return chunks
   }
   const groups=[]
   for(const para of splitStreamBySep(allStreams,2)){
     const pk=buildPackFromStreams(para)
     if(pk.text.length<=340&&pk.phMap.length<=12){
       groups.push(pk)
     }else{
       for(const line of splitStreamBySep(para,1)){
         groups.push(buildPackFromStreams(line))
       }
     }
   }
   for(const pk of groups){
     if(!valid()||terminalStop)break
     const grpJobs=pk.items.filter(it=>it.kind==='job').map(it=>it.job)
     if(!pk.phMap.length&&grpJobs.length<=1)continue
     if(!pk.text||pk.text.length>340||pk.phMap.length>12||!/\p{L}/u.test(pk.text.replace(/\[\[\d+\]\]|\p{Script=Han}/gu,'')))continue
     const reqGrpLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(pk.text)
     const r=await send({op:'translate',kind:'post',postId:getPostId(el),traceId:nextTraceId('pp'),source:siteSource(),text:pk.text,lang:reqGrpLang,pageLangHint:lang,context:record.context||(shop?'商品或订阅的价格与服务说明，保留品牌和数字。':''),domainHint:domHint}).catch(()=>null)
     if(!valid())return
     if(r?.skippedBackground){terminalStop=true;if(socialState.get(el)===record)socialState.delete(el);retries.delete(el);return}
     if(isTerminalTranslationFailure(r)||r?.skippedMt){continue}
     if(r?.value&&!r.error&&/\p{Script=Han}/u.test(r.value)){
       const grpOut=r.value.trim()
       if(pk.phMap.every(p=>grpOut.includes(p.ph))){
         const grpNumsOk=globalThis.dragonDisambig?.numbersEquivalent?globalThis.dragonDisambig.numbersEquivalent(pk.text,grpOut,{kind:'post'}):true
         if(grpNumsOk){
           const applied=applyPackToRows(pk,grpOut)
           if(applied&&applied.size)for(const jb of applied)filledJobs.add(jb)
         }
       }
     }
   }
   if(terminalStop){retries.delete(el);return}
   if(filledJobs.size===jobs.length){
     if(valid())renderRows()
     retries.delete(el)
     return
   }
 }
 let cursor=0
 const wholeCtx=(record.context||(shop?'商品或订阅的价格与服务说明，保留品牌和数字。':''))
 async function next(){
   while(cursor<jobs.length&&valid()&&!terminalStop){
     const {text,put}=jobs[cursor++]
     if(filledJobs.has(jobs[cursor-1]))continue
     if(!pendingLines.has(text))pendingLines.set(text,(async()=>{
       const parts=splitChunks(text,320)
       const out=[]
       for(const part of parts){
         if(terminalStop||!valid())return
         const reqPartLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(part)
         const r=await send({op:'translate',kind:'post',postId:getPostId(el),traceId:nextTraceId('pl'),source:siteSource(),text:part,lang:reqPartLang,pageLangHint:lang,context:wholeCtx||(shop?'商品或订阅的价格与服务说明，保留品牌和数字。':''),domainHint:domHint}).catch(()=>null)
         if(isTerminalTranslationFailure(r)){terminalStop=true;record.skipped=true;failed=false;retries.delete(el);return}
         if(r?.skippedBackground){terminalStop=true;if(socialState.get(el)===record)socialState.delete(el);retries.delete(el);return}
         if(terminalStop||r?.skippedMt)return
         if(!r?.value||r.error){failed=true;return}
         out.push(r.value.trim())
       }
       const value=out.join(' ')
       if(!/\p{Script=Han}/u.test(value))return
       const numbers=s=>(s.match(/\d+(?:[.,]\d+)*/g)||[]).join('|')
       const lineNumsOk=globalThis.dragonDisambig?.numbersEquivalent?globalThis.dragonDisambig.numbersEquivalent(text,value,{kind:'post'}):numbers(text)===numbers(value)
       if(!lineNumsOk)return
       if(/[฿$€£¥]/.test(text)&&!/[฿$€£¥]|泰铢|美元|欧元|英镑|日元|人民币/.test(value))return
       return value
     })())
     const result=await pendingLines.get(text)
     if(!terminalStop&&result&&valid()){put(result)}
   }
 }
 await Promise.all([next(),next()])
 if(terminalStop){retries.delete(el);return}
 if(!valid())return
 renderRows()
 if(failed&&retries.get(el)!==record.text){
   retries.set(el,record.text)
   setTimeout(()=>{if(valid()){undoPost(el);requestPost(el)}},1500)
 }else if(!failed)retries.delete(el)

}
async function translatePost(el){
 const ep=pageEpoch,v=version,gen=getNodeGen(el)
 const nodes=postNodes(el)
 const snapshot=()=>nodes.map(n=>[n,n.data])
 const text=postText(el),context=quoteContext(el)
 const record={text,context,snapshot:snapshot(),changed:[],pending:true,skipped:false}
 socialState.set(el,record)
 try{
 const pageDomHint=getPageDomainHint(el,'post',false)
 const domHint=globalThis.dragonEntityGuard?.inferPostDomainHint?.(record.text,pageDomHint)||pageDomHint

 if(!text||isSocialTimeLinkSafe(el,el.closest?.('a[href]'),text,el)||!/[\p{L}]/u.test(text.replace(/https?:\/\/\S+|[@#]\S+|[\p{Script=Han}]/gu,''))){record.skipped=true;return}
 if(globalThis.dragonLabFlag?.('zhOriginalGuard')!==false&&globalThis.dragonDisambig?.isChineseOriginal?.(text,getHanAmbigLangHint(el))){record.skipped=true;return}
 const lang=getDeclaredLangHint(el)
 if(/[\r\n]|\p{Extended_Pictographic}/u.test(text)||el.querySelector('br,img[alt],li,p,div')||plainLetters(text)!==text)
   return await translateLayout(el,record,nodes,lang)
 // L2 direct-reply vocative guard: lock non-common direct-reply target names in vocative position only.
 const voc=globalThis.dragonEntityGuard?.protectDirectVocatives?globalThis.dragonEntityGuard.protectDirectVocatives(text,el):{text,phMap:[]}
 const pieces=splitChunks(voc.text,320)
 const out=[]
 for(const part of pieces){
   const reqPartLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(part)
   const r=await send({op:'translate',kind:'post',postId:getPostId(el),traceId:nextTraceId('ps'),source:siteSource(),text:part,context:out.length?pieces[out.length-1].slice(-160):context,domainHint:domHint,lang:reqPartLang,pageLangHint:lang}).catch(()=>null)
   if(ep!==pageEpoch||v!==version||getNodeGen(el)!==gen||socialState.get(el)!==record||!el.isConnected||!samePost(el,record)){if(socialState.get(el)===record)socialState.delete(el);return}
   if(r?.skippedBackground){if(socialState.get(el)===record)socialState.delete(el);retries.delete(el);return}
   if(isTerminalTranslationFailure(r)||r?.skippedMt){record.skipped=true;retries.delete(el);return}
   if(!r?.value||r.error){
     if(retries.get(el)!==text){
       retries.set(el,text)
       setTimeout(()=>{if(ep===pageEpoch&&v===version&&getNodeGen(el)===gen&&socialState.get(el)===record){undoPost(el);requestPost(el)}},1500)
     }
     return
   }
   out.push(r.value)
 }
 retries.delete(el)
 let value=out.join(' ').trim()
 if(voc.phMap?.length){
   // Reject output if model dropped/corrupted any [[n]] vocative placeholder instead of leaking broken tokens
   if(!voc.phMap.every(p=>value.includes(p.ph)))return
   for(const p of voc.phMap)value=value.replace(p.ph,()=>p.tok)
 }
 for(const n of nodes){
   if(!n.parentElement.closest('a')||!/^@[a-z0-9_]+$/i.test(n.data)||value.includes(n.data))continue
   const bare=n.data.slice(1),idx=value.indexOf(bare)
   if(idx>=0&&value.lastIndexOf(bare)===idx&&!/[a-z0-9_]/i.test((value[idx-1]||'')+(value[idx+bare.length]||'')))value=value.slice(0,idx)+'@'+value.slice(idx)
 }
 if(value===text||!/[\u3400-\u9fff]/.test(value))return
 const edits=planInlineDistribute(el,value,'a,time,relative-time,local-time,code,[translate=no]')
 if(edits){
   record.changed=edits
   for(const [n,,shown] of edits)n.data=shown
   record.snapshot=snapshot()
 }else{
   appendPost(el,record,value)
 }
 }finally{
   record.pending=false
 }
}
function planInlineDistribute(el,value,keepSel){
 const edits=[]
 let pos=0,group=[],groupSawText=false,sawBoundaryAfterText=false,crossedProtected=false
 function distribute(fragment){
   if(crossedProtected)return false
   if(!group.length)return !fragment.trim()
   const lead=group[0].data.match(/^[ \t]*/)[0]
   const trail=group[group.length-1].data.match(/[ \t]*$/)[0]
   const shown=fragment?((lead&&!/^[ \t]/.test(fragment)?lead:'')+fragment+(trail&&!/[ \t]$/.test(fragment)?trail:'')):''
   group.forEach((n,i)=>edits.push([n,n.data,i?'':shown]))
   group=[]
   groupSawText=false
   sawBoundaryAfterText=false
   return true
 }
 let ok=!cfg.dual&&!el.querySelector('img,br')
 if(ok){
   const walker=document.createTreeWalker(el,NodeFilter.SHOW_TEXT)
   while(walker.nextNode()&&ok){
     const n=walker.currentNode
     if(isInsideHiddenIgnored(n,el))continue
     if(isEmbeddedSocialTimeNode(n,el)){
       if(groupSawText)sawBoundaryAfterText=true
       else group=[]
       continue
     }
     if(n.parentElement?.closest?.('.x-ctx,[data-testid="socialContext"]')){
       if(n.data.trim()){crossedProtected=true;ok=false;break}
       if(groupSawText)sawBoundaryAfterText=true
       continue
     }
     const isKeep=!!n.parentElement.closest(keepSel)
     if(!isKeep){
       const hasText=!!n.data.trim()
       if(sawBoundaryAfterText){
         if(hasText){crossedProtected=true;ok=false;break}
         continue
       }
       if(hasText)groupSawText=true
       group.push(n)
       continue
     }
     if(sawBoundaryAfterText){crossedProtected=true;ok=false;break}
     const index=value.indexOf(n.data,pos)
     if(index<0||!distribute(value.slice(pos,index))){ok=false;break}
     pos=index+n.data.length
   }
 }
 if(ok&&!crossedProtected&&distribute(value.slice(pos)))return edits
 return null
}

function restore(n){
 const r=original.get(n)
 if(!r)return
 bumpNodeGen(n)
 if(r.extra)r.extra.remove()
 if(n.data===r.shown)n.data=r.text
 original.delete(n)
}
const techKeepStandalone=/^(?:Linux|macOS|MacOS|Ubuntu|Debian|Alpine|Docker|Kubernetes|GPU|CPU|vCPU|VCPU|TPU|NPU|VRAM|SSD|NVMe|HDD|SSH|API|SDK|URL|HTTP|HTTPS|TCP|UDP|DNS|IP|JSON|SQL|HTML|CSS|GiB|MiB|KiB|TiB|GB|MB|KB|TB|\d+(?:\.\d+)?\s*(?:v?CPUs?|GiB|MiB|KiB|TiB|GB|MB|KB|TB|GHz|MHz|ms|fps|Mbps|Gbps))$/
const techSpecLineRe=/^\s*\d+(?:\.\d+)?\s*v?CPUs?\s*[·•|/]\s*\d+(?:\.\d+)?\s*(?:GiB|GB|MiB|MB)(?:\s*[·•|/]\s*\d+(?:\.\d+)?\s*(?:GiB|GB|TB|TiB))?\s*$/i
function quickTechGuard(el,t){
 if(!t||t.length>42)return null
 if(techKeepStandalone.test(t)||techSpecLineRe.test(t))return {keep:true}
 const scopeText=((el?.closest?.('form,section,aside,dialog,[role=dialog],[role=tabpanel]')?.textContent)||document.title||'').slice(0,400)
 if(t==='Windows'&&isWindowsOsContext(t,scopeText))return {keep:true}
 const low=t.toLowerCase()
 const isCloud=/\b(?:vcpu|gib|mib|linux|macos|windows|machine|instance|vm|gpu|ram|outbound network|docker)\b/i.test(scopeText)
 if(isCloud){
   const map={ram:'内存',image:'系统镜像',review:'配置核对',region:'区域',disk:'磁盘',storage:'存储',resources:'资源',available:'可用',included:'已包含',small:'小型',medium:'中型',large:'大型','outbound network':'出站网络','create machine':'创建云主机'}
   if(Object.hasOwn(map,low))return {value:map[low]}
 }
 return null
}
function inspect(n){
 if(document.hidden)return
 const el=n.parentElement
 if(!el||!n.isConnected)return
 if(!n.data.trim()){
   if(cfg.page&&!el.closest('[data-dragon]')&&!el.isContentEditable&&!el.closest(room)){
     const post=el.closest(activeSocialSelector())
     if(post&&socialState.has(post)){requestPost(post);return}
     if(!el.closest(omit)&&!isPlayerCaptionElement(el)){
       const blk=el.closest(genericBlockSelector)
       if(blk&&blockState.has(blk)&&!blk.closest(omit)&&!isPlayerCaptionElement(blk)&&!blk.closest('[data-dragon]')&&!blk.closest(room))requestBlock(blk)
     }
   }
   return
 }
 const old=original.get(n)
 if(old&&n.data===old.shown)return
 if(old)restore(n)
 if(el.closest('[data-dragon],[data-testid="User-Name"],[data-testid="UserName"],[data-testid="UserAvatar-Container"],[data-testid="SideNav_AccountSwitcher_Button"],[data-testid*="account-switcher" i]'))return
 const post=el.closest(activeSocialSelector())
 if(post){
   if(isEmbeddedSocialTimeNode(n,post,post)||isSocialTimeLinkSafe(el,el.closest?.('a[href]'),n.data,post))return
   if(!el.closest('[data-dragon]'))requestPost(post);return
 }
 if(el.closest(omit)||isPlayerCaptionElement(el)||el.isContentEditable)return
 const isChat=!!el.closest(room)
 if(!(isChat?cfg.chat:cfg.page))return
 // Generic semantic inline block reassembly for unfamiliar websites (keeps <a>/<b>/<em> intact!)
 if(!isChat){
   const blk=el.closest(genericBlockSelector)
   if(blk&&!blk.closest(omit)&&!isPlayerCaptionElement(blk)&&!blk.closest('[data-dragon]')&&!blk.closest(room)){
     if(blockState.has(blk)){requestBlock(blk);return}
     if(!blk.querySelector?.('[data-dragon]')&&isFragmentedInlineBlock(blk)){
       if(globalThis.dragonEntityGuard?.shouldSkipBlock(blk))return
       requestBlock(blk);return
     }
   }
 }
 if(el.querySelector?.('[data-dragon]')||n.nextSibling?.nodeType===1&&n.nextSibling.matches?.('[data-dragon]'))return
 const t=n.data.trim().replace(/\p{Cf}/gu,'').trim()
 if(isDynamicCounterText(n,t))return
 if(!isChat&&(isLocalExplicitTimeNode(el,t)||globalThis.dragonEntityGuard?.shouldSkipText(el,t)))return
 if(isChat&&globalThis.dragonEntityGuard?.isHotkey(t))return
 if(isChat&&(/^!\w+/.test(t)||/^(?:(?:PepeHands|PogU|Clueless|Copege|FeelsStrongMan|WideSpeedLaugh|PagMan|monkaW|monkaOMEGA|omE[a-z0-9]+|xqxi|BeerCat|Pffttt|Kapp|Saj)(?:\s+|$))+$/i.test(t)))return
 if(isChat&&/^(?:(?:Aware|omE|OMEGALUL|KEKW|PogChamp|Pog|Kappa|LUL|PepeLaugh|Sadge|monkaS|xqc\w+|o7|W|L|OOOO|ome20)(?:\s+|$))+$/i.test(t))return
 if(!/[^\p{Script=Han}\p{P}\p{N}\p{Z}\p{S}\s]/u.test(t)||!/\p{L}/u.test(t)||/^(https?:\/\/|www\.|@\S+$|GG$|gg$)/.test(t))return
 if(pending.get(n)===n.data)return
 if(isChat){
   // A known reply never waits behind a full model queue — UNLESS local kitchen context contradicts gaming slang!
   const localCtx=chatContext(n.parentElement)
   const cookingConflict=globalThis.dragonLabFlag?.('disambigV2')&&/\bcooking\b/i.test(t)&&/\b(?:pasta|recipe|kitchen|dinner|lunch|chef|food|soup|meal|steak|sauce|bake|stove|simmer(?:ing)?)\b|做饭|烹饪|美食|食谱|厨房|汤/i.test(localCtx)
   if(!cfg.dual&&!cookingConflict&&t.length<=256&&(!cfg.source||cfg.source==='auto'||cfg.source==='en')){
     const fast=globalThis.chatPhrase?.(t)
     if(fast&&fast!==t){
       const raw=n.data,shown=raw.replace(raw.trim(),()=>fast)
       original.set(n,{text:raw,shown});n.data=shown;return
     }
   }
   if(chat.size>=320)chat.delete(chat.values().next().value)
   chat.add(n)
 }else{
   if(!el.getClientRects().length)return
   const r=el.getBoundingClientRect()
   if(r.bottom<-100||r.top>innerHeight+250){watch.observe(el);return}
   // Resolve known controls, deterministic 0ms templates & standalone tech/cloud specs before any slow model request.
   const tech=quickTechGuard(el,t)
   if(tech?.keep)return
   if(tech?.value){translate(n,false,tech).catch(()=>{});return}
   const tpl=globalThis.dragonTemplateTranslate?.(t)
   if(tpl){translate(n,false,{value:tpl,templateHit:true}).catch(()=>{});return}
   const label=globalThis.dragonLabel?.(el,t)
   if(label?.keep)return
   if(label?.value){translate(n,false,label).catch(()=>{});return}
   if(isUiPopupNode(el))uiQueue.add(n)
   else page.add(n)
 }
}
const uiPopupSelector='[role="menu"],[role="dialog"],[role="listbox"],[aria-modal="true"],[data-a-target*="menu" i],[data-a-target*="popover" i],[data-a-target*="settings" i]'
const uiQueue=new Set()
let uiActive=0,pageActive=0,chatActive=0
function isUiPopupNode(el){
 return !!el?.closest?.(uiPopupSelector)
}
function isFragmentedInlineBlock(el){
 if(!el||!el.children?.length)return false
 // 导航/目录/选项卡内的纯单链接条目绝不走块级 translateBlock，防止锁死 <a> 后塞块级译文造成双份显示与破版！
 if(el.closest?.('nav,aside,[role=navigation],[role=tablist],[role=menu]'))return false
 let contentChildren=0,onlyChild=null,inlineCount=0,spanCount=0
 for(const ch of el.children){
   if(nonContentInlineSkipTags.has(ch.tagName))continue
   contentChildren++
   if(contentChildren>64)return false
   onlyChild=ch
   if(!inlineTagSet.has(ch.tagName))return false
   if(ch.tagName==='SPAN')spanCount++
   if(ch.tagName==='A'||ch.tagName==='B'||ch.tagName==='STRONG'||ch.tagName==='EM'||ch.tagName==='I'||ch.tagName==='MARK'||ch.tagName==='CODE'||ch.tagName==='KBD'||ch.tagName==='SAMP'||ch.tagName==='VAR')inlineCount++
 }
 if(!contentChildren||(inlineCount<1&&spanCount<2))return false
 const hasNonContent=!!el.querySelector?.('style,script,noscript,template,link')
 const txt=hasNonContent?postText(el):(el.textContent||'').trim()
 if(contentChildren===1&&onlyChild?.tagName==='A'&&!txt.replace((onlyChild.textContent||'').trim(),'').trim())return false
 if(txt.length<12||txt.length>2400||!/\p{L}/u.test(txt.replace(/\p{Script=Han}/gu,'')))return false
 if(globalThis.dragonEntityGuard?.shouldSkipBlock(el))return false
 // Pure multi-span sentences should have natural word separation or punctuation (avoid UI badge stacks)
 if(inlineCount<1&&!/[\s,.!?;:]/.test(txt))return false
 return true
}
function undoBlock(el){
 const old=blockState.get(el)
 if(!old)return
 blockState.delete(el)
 bumpNodeGen(el)
 old.extra?.remove()
 for(const [n,raw,shown] of old.changed)if(n.data===shown)n.data=raw
}
function requestBlock(el){
 if(document.hidden||!cfg.page||!el?.isConnected||el.isContentEditable||el.closest('[contenteditable=true],[data-dragon]')||el.closest(omit)||isPlayerCaptionElement(el))return
 const known=blockState.get(el)
 if(known){
   if(samePost(el,known))return
   undoBlock(el)
 }
 if(el.querySelector?.('[data-dragon]')||globalThis.dragonEntityGuard?.shouldSkipBlock(el))return
 if(!postText(el))return
 const r=el.getBoundingClientRect()
 if(r.width===0&&r.height===0)return
 if(r.bottom<-250||r.top>innerHeight+250){watch.observe(el);return}
 blockQueue.add(el)
 queueMicrotask(pumpBlocks)
}
function pumpBlocks(){
 while(blockActive<4&&blockQueue.size){
   const el=pickClosestToCenter(blockQueue)
   if(!el)continue
   if(!el.isConnected||blockState.has(el))continue
   blockActive++
   translateBlock(el).catch(()=>{}).finally(()=>{blockActive--;pumpBlocks()})
 }
}
async function translateBlock(el){
 const ep=pageEpoch,v=version,gen=getNodeGen(el)
 const nodes=postNodes(el)
 if(!nodes.length)return
 const rawText=postText(el)
 if(!rawText||!/\p{L}/u.test(rawText.replace(/\p{Script=Han}/gu,'')))return
 if(globalThis.dragonLabFlag?.('zhOriginalGuard')!==false&&globalThis.dragonDisambig?.isChineseOriginal?.(rawText,getHanAmbigLangHint(el)))return
 const record={text:rawText,snapshot:nodes.map(n=>[n,n.data]),changed:[]}
 blockState.set(el,record)
 const domHint=getPageDomainHint(el,'page',false)
 const keep=nodes.map(n=>!!n.parentElement?.closest('a,code,kbd,samp,var,button,[translate=no]'))
 const codeLocked=nodes.map(n=>!!n.parentElement?.closest('code,kbd,samp,var')||(!n.parentElement?.closest('button')&&!!globalThis.dragonEntityGuard?.shouldSkipText(n.parentElement,n.data)))
 // Round-11: lock inline <code>/<kbd> spans with [[i]] placeholders so HY-MT translates the full sentence coherently
 const phMap=[]
 let queryText=rawText
 if(codeLocked.some(Boolean)){
   queryText=nodes.map((n,i)=>{
     if(!codeLocked[i])return n.data
     const ph=`[[${phMap.length}]]`
     phMap.push({ph,idx:i,tok:n.data})
     return ph
   }).join('').replace(/\s+/g,' ').trim()
 }
 const pageLangHint=getDeclaredLangHint(el)
 // P0-6: Lossless sentence/clause chunking eliminates the 600 -> 360 silent truncation!
 const chunks=splitChunks(queryText,320)
 const tid=nextTraceId('blk')
 inFlightTraces.add(tid)
 if(chunks.length===1)streamTargets.set(tid,{el,record,phMap})
 let applied=false
 try{
   const baseCtx=localSectionContext(el)
   const outParts=[]
   for(let ci=0;ci<chunks.length;ci++){
     const part=chunks[ci]
     const chunkTid=chunks.length===1?tid:nextTraceId('blk')
     inFlightTraces.add(chunkTid)
     const prevCtx=baseCtx
     const reqChunkLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(part)
     let r
     try{
       r=await send({op:'translate',kind:'page',text:part,lang:reqChunkLang,pageLangHint,context:prevCtx,domainHint:domHint,traceId:chunkTid,source:siteSource()}).catch(()=>null)
     }finally{if(chunkTid!==tid)inFlightTraces.delete(chunkTid)}
     if(chunks.length===1)clearStreamPreview(tid,record)
     if(ep!==pageEpoch||v!==version||getNodeGen(el)!==gen||blockState.get(el)!==record||!el.isConnected||el.closest(omit)||isPlayerCaptionElement(el)||!samePost(el,record))return
     if(!r?.value||r.error||r.skippedMt||r.skippedBackground||isTerminalTranslationFailure(r))return
     outParts.push(r.value.trim())
   }
   let value=outParts.join(' ').trim()
   if(!value||value===rawText||!/[\u3400-\u9fff]/.test(value))return
   if(phMap.length){
     if(!phMap.every(p=>value.includes(p.ph)))return
     for(const p of phMap)value=value.replace(p.ph,()=>p.tok)
   }
   // Preserve all original links, buttons, formatting & copy UX by rendering aligned translation or safe inline swap
   const edits=planInlineDistribute(el,value,'a,time,relative-time,local-time,code,kbd,samp,var,button,[translate=no]')
   if(edits){
     record.changed=edits
     for(const [n,,shown] of edits)n.data=shown
     record.snapshot=nodes.map(n=>[n,n.data])
     applied=true
   }else{
     appendPost(el,record,value)
     applied=true
   }
 }finally{
   inFlightTraces.delete(tid)
   if(!applied&&blockState.get(el)===record)blockState.delete(el)
 }
}
// Open Shadow Root incremental observer (dedup, disconnect GC, anti-<slot> rescan).
// NOTE: Closed Shadow Roots and <canvas> bitmaps are intentionally outside ordinary DOM coverage.
function observeRoot(root){
 if(!root||observedRoots.has(root))return
 if(root.nodeType===11&&root.host&&!root.host.isConnected)return
 observedRoots.add(root)
 if(root.nodeType===11&&root.host)trackedShadowRoots.add(root)
 try{observer.observe(root,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['lang','dir','role','data-testid','hidden','aria-hidden','aria-expanded','data-state','open','href','title','aria-label']})}catch{}
}
function scan(root,seen){
 if(document.hidden)return
 if(!root?.isConnected&&root?.nodeType!==11)return
 if(root.nodeType===11&&root.host&&!root.host.isConnected)return
 const visited=seen||new WeakSet()
 if(visited.has(root))return
 visited.add(root)
 if(root.nodeType===3)inspect(root)
 else if(root.nodeType===1||root.nodeType===11){
   if(root.nodeType===1&&(root.closest?.(omit)||isPlayerCaptionElement(root)))return
   if(root.nodeType===1&&root.shadowRoot){observeRoot(root.shadowRoot);scan(root.shadowRoot,visited)}
   const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT|NodeFilter.SHOW_ELEMENT)
   while(walker.nextNode()){
     const node=walker.currentNode
     if(visited.has(node))continue
     visited.add(node)
     if(node.nodeType===3){
       // Light-DOM nodes assigned to a <slot> are scanned once in their host tree; skip <slot> fallback subtrees too.
       if(node.parentElement?.closest?.('slot'))continue
       inspect(node)
     }else if(node.nodeType===1){
       if(node.closest?.('slot')&&node.tagName!=='SLOT')continue
       if(node.tagName==='SLOT'){
         if(!boundSlots.has(node)){
           boundSlots.add(node)
           node.addEventListener?.('slotchange',()=>{
             if(document.hidden||(!cfg.page&&!cfg.chat))return
             const slotSeen=new WeakSet()
             for(const assigned of node.assignedNodes?.({flatten:false})||[]){
               if(assigned?.isConnected&&!original.has(assigned)&&!socialState.has(assigned)&&!blockState.has(assigned)){
                 scan(assigned,slotSeen)
               }
             }
             pump()
           })
         }
         continue
       }
       if(node.shadowRoot){observeRoot(node.shadowRoot);scan(node.shadowRoot,visited)}
       if(node.tagName==='IFRAME'&&!observedIframes.has(node)){
         observedIframes.add(node)
         try{
           const doc=node.contentDocument
           if(doc?.body){observeRoot(doc.documentElement||doc.body);scan(doc.body,visited)}
         }catch{}
         node.addEventListener?.('load',()=>{try{const doc=node.contentDocument;if(doc?.body){observeRoot(doc.documentElement||doc.body);scan(doc.body)}}catch{}})
       }
     }
   }
 }
}
function onSpaNavigate(){
 pageEpoch++
 for(const tid of inFlightTraces){send({op:'cancelLive',traceId:tid}).catch(()=>{})}
 inFlightTraces.clear()
 for(const el of blockState.keys())undoBlock(el)
 blockQueue.clear()
 if(cfg.page||cfg.chat)setTimeout(()=>{scan(document.body);pump()},80)
}
try{
 for(const fnName of ['pushState','replaceState']){
   const orig=history[fnName]
   if(typeof orig==='function'&&!orig.__dragonHooked){
     const wrapped=function(...a){const ret=orig.apply(this,a);onSpaNavigate();return ret}
     wrapped.__dragonHooked=true;history[fnName]=wrapped
   }
 }
 window.addEventListener('popstate',onSpaNavigate)
}catch{}
const watch=new IntersectionObserver(list=>{
 for(const e of list)if(e.isIntersecting){watch.unobserve(e.target);scan(e.target)}
 pump()
},{rootMargin:'450px'})
let scrollRescanTimer=0
function rescanVisiblePosts(){
 if(document.hidden||!cfg.page)return
 const sel=activeSocialSelector()
 if(!sel)return
 for(const el of document.querySelectorAll(sel)){
   if(!el.isConnected||el.closest?.(omit)||el.closest?.('[data-dragon]'))continue
   const r=el.getBoundingClientRect()
   if(r.width<=0||r.height<=0||r.bottom<-250||r.top>innerHeight+250)continue
   const known=socialState.get(el)
   if(known&&(known.pending||known.skipped||(samePost(el,known)&&known.context===quoteContext(el)&&(known.extra||known.changed?.length))))continue
   requestPost(el)
 }
 pumpPosts()
}
window.addEventListener('scroll',()=>{
 if(!cfg.page||scrollRescanTimer)return
 scrollRescanTimer=setTimeout(()=>{scrollRescanTimer=0;rescanVisiblePosts()},160)
},{passive:true})
function scheduleChatRetry(n,raw,v,ep){
 if(!n||!n.isConnected||n.data!==raw||v!==version||ep!==pageEpoch)return
 if(chatRetries.get(n)===raw)return
 const el=n.parentElement
 if(!el?.getBoundingClientRect)return
 const r=el.getBoundingClientRect()
 if(r.bottom<-60||r.top>innerHeight+60)return
 chatRetries.set(n,raw)
 setTimeout(()=>{
   if(v!==version||ep!==pageEpoch||!n.isConnected||n.data!==raw||original.has(n)||pending.has(n))return
   const rr=n.parentElement?.getBoundingClientRect?.()
   if(!rr||rr.bottom<-60||rr.top>innerHeight+60)return
   chat.add(n);pump()
 },2500)
}
async function translate(n,isChat,knownLabel){
 if(document.hidden)return
 const v=version,ep=pageEpoch,gen=getNodeGen(n),raw=n.data,t=decodeHtmlEntities(raw).trim()
 if(original.has(n)||n.parentElement?.closest('[data-dragon]')||n.parentElement?.querySelector?.('[data-dragon]'))return
 if(!isChat&&(isLocalExplicitTimeNode(n.parentElement,t)||globalThis.dragonEntityGuard?.shouldSkipText?.(n.parentElement,t)))return
 if(globalThis.dragonLabFlag?.('zhOriginalGuard')!==false&&globalThis.dragonDisambig?.isChineseOriginal?.(t,getHanAmbigLangHint(n.parentElement)))return
 const inPopup=!isChat&&isUiPopupNode(n.parentElement)
 pending.set(n,raw)
 const tid=nextTraceId(isChat?'ch':(knownLabel||inPopup)?'ui':'pg')
 inFlightTraces.add(tid)
 try{
   const label=knownLabel||!isChat&&globalThis.dragonLabel?.(n.parentElement,t)
   if(label?.keep)return
   const effKind=isChat?'chat':(label||inPopup)?'ui':'page'
   const domHint=label?.domainHint||getPageDomainHint(n.parentElement,effKind,isChat)
   // Windows 语境消歧：普通句子主语如 "Windows can move around..." 提示译为「窗口」
   let winHint=''
   if(/\bWindows\b/.test(t)&&!isWindowsOsContext(t,localSectionContext(n.parentElement))){
     winHint='Windows=窗口（此处指界面窗口，不是操作系统）'
   }
   // Unified lossless sentence/clause chunking so long paragraphs stay on concurrent fast liveModel without truncation!
   const parts=splitChunks(t,320)
   let value=''
   for(const part of parts){
    const quick=label?.value||isChat&&(!cfg.source||cfg.source==='auto'||cfg.source==='en')&&globalThis.chatPhrase?.(part)
    const baseCtx=isChat?chatContext(n.parentElement):(label?.context||localSectionContext(n.parentElement))
    const ctx=[baseCtx,winHint].filter(Boolean).join(' | ').slice(-160)
    const declaredLang=(!isChat&&effKind==='page')?getDeclaredLangHint(n.parentElement):''
    const reqLang=(cfg.source&&cfg.source!=='auto')?cfg.source:scriptLanguage(part)
    const r=quick?{value:quick}:await send({op:'translate',text:part,lang:reqLang,pageLangHint:declaredLang,kind:effKind,context:ctx,domainHint:domHint,traceId:tid,source:siteSource()})
    if(r?.skippedBackground)return
    if(isTerminalTranslationFailure(r)||r?.skippedMt)return
    if(!r?.value||r.error){if(isChat)scheduleChatRetry(n,raw,v,ep);return}
    value+=r.value
   }
   if(v!==version||ep!==pageEpoch||getNodeGen(n)!==gen||!n.isConnected||n.parentElement?.closest?.(omit)||isPlayerCaptionElement(n.parentElement)||raw!==n.data||t===value.trim())return
   if(!isChat&&(isLocalExplicitTimeNode(n.parentElement,t)||globalThis.dragonEntityGuard?.shouldSkipText?.(n.parentElement,t)))return
   if(isChat)chatRetries.delete(n)
   const formatted=isChat?value:formatReadableParagraphs(value,'page')
   const record={text:raw,shown:raw}
   original.set(n,record)
   const isCapsule=!isChat&&hasCompactCapsuleStyle(n.parentElement)
   if(cfg.dual&&!isCapsule){
     const extra=document.createElement('span')
     extra.dataset.dragon='';extra.textContent=' '+formatted
     extra.style.cssText='color:inherit;opacity:.84;font-size:.95em;white-space:pre-line;display:'+(isChat?'inline':'block')
     record.extra=extra;n.after(extra)
   }else{
     if(!isChat&&formatted.includes('\n')&&n.parentElement?.style&&!isCapsule){
       n.parentElement.style.whiteSpace='pre-line'
     }
     if(cfg.dual&&isCapsule&&n.parentElement?.setAttribute&&!n.parentElement.getAttribute('title')){
       n.parentElement.setAttribute('title',t)
     }
     n.data=record.shown=raw.replace(t,()=>formatted)
   }
 }finally{inFlightTraces.delete(tid);if(pending.get(n)===raw)pending.delete(n)}
}
function pump(){
 if(document.hidden)return
 // Guaranteed independent lanes so heavy chat floods NEVER starve popup menus (uiQueue) or page content!
 while(uiQueue.size&&uiActive<4){
   const n=pickClosestToCenter(uiQueue)
   if(!n)continue
   if(!n.isConnected||pending.get(n)===n.data||original.has(n))continue
   uiActive++;active++
   translate(n,false).catch(()=>{}).finally(()=>{uiActive--;active--;pump()})
 }
 while(page.size&&pageActive<2){
   const n=pickClosestToCenter(page)
   if(!n)continue
   if(!n.isConnected||pending.get(n)===n.data||original.has(n))continue
   pageActive++;active++
   translate(n,false).catch(()=>{}).finally(()=>{pageActive--;active--;pump()})
 }
 while(chat.size&&chatActive<10){
   const n=chat.values().next().value
   chat.delete(n)
   if(!n.isConnected||pending.get(n)===n.data||original.has(n))continue
   chatActive++;active++
   translate(n,true).catch(()=>{}).finally(()=>{chatActive--;active--;pump()})
 }
 while(page.size&&pageActive<4&&active<12){
   const n=pickClosestToCenter(page)
   if(!n)continue
   if(!n.isConnected||pending.get(n)===n.data||original.has(n))continue
   pageActive++;active++
   translate(n,false).catch(()=>{}).finally(()=>{pageActive--;active--;pump()})
 }
}
const observer=new MutationObserver(entries=>{
 const changedQuotes=new Set()
 for(const e of entries){
   const target=e.target.nodeType===3?e.target.parentElement:e.target
   const article=target?.closest?.('article')
   const isOwnWrite=e.type==='characterData'&&(original.get(e.target)?.shown===e.target.data||postOwnOrig(e.target)!==null)
   if(article&&cfg.page&&!isOwnWrite&&(target.closest('[role=link],.x-ctx,[data-testid="socialContext"]')||[...e.addedNodes,...e.removedNodes].some(n=>
     n.nodeType===1&&(n.matches('[role=link],.x-ctx,[data-testid="socialContext"]')||n.querySelector('[role=link] [data-testid="tweetText"],.x-ctx,[data-testid="socialContext"]')))))changedQuotes.add(article)
   if(e.type==='childList'&&e.target.closest?.(activeSocialSelector()))requestPost(e.target.closest(activeSocialSelector()))
   if(e.type==='childList'&&e.removedNodes?.length&&cfg.page&&target&&!target.closest?.('[data-dragon]')){
     const hasRealRemoval=[...e.removedNodes].some(n=>!(n.nodeType===1&&n.matches?.('[data-dragon]')))
     if(hasRealRemoval){
       const remBlk=target.closest?.(genericBlockSelector)
       if(remBlk&&blockState.has(remBlk))requestBlock(remBlk)
     }
   }
   if(e.type==='attributes'){
     if(cfg.page&&target&&!target.closest?.('[data-dragon]')&&(e.attributeName==='href'||e.attributeName==='title'||e.attributeName==='aria-label'||e.attributeName==='hidden')){
       const attrPost=target.closest?.(activeSocialSelector())
       if(attrPost){requestPost(attrPost);continue}
       if(e.attributeName==='href'||e.attributeName==='title'||e.attributeName==='aria-label'||e.attributeName==='hidden'){
         const artCtx=target.closest?.('.x-ctx,[data-testid="socialContext"]')?.closest?.('article')
         if(artCtx)changedQuotes.add(artCtx)
       }
       if(target.matches?.('a,time,relative-time,local-time')||target.closest?.('a,time,relative-time,local-time')){
         const w=document.createTreeWalker(target,NodeFilter.SHOW_TEXT)
         while(w.nextNode()){
           const tn=w.currentNode,old=original.get(tn)
           const rawNow=old?old.text:tn.data
           const skipNow=isLocalExplicitTimeNode(tn.parentElement,rawNow)||!!globalThis.dragonEntityGuard?.shouldSkipText?.(tn.parentElement,rawNow)
           if(skipNow){bumpNodeGen(tn);if(old)restore(tn)}
         }
         scan(target);continue
       }
     }
     if(target?.closest('article [role=link]')&&!target.closest('[data-dragon]')){
       if(target.matches(activeSocialSelector()))requestPost(target)
       else if(target.matches('[role=link]'))scan(target)
     }else if(cfg.page&&target&&!target.closest('[data-dragon]')&&(target.matches?.(uiPopupSelector)||target.closest?.(uiPopupSelector))){
       scan(target)
     }
     continue
   }
   if(e.type==='characterData')scan(e.target)
   else for(const n of e.addedNodes)scan(n)
 }
 // Quote cards can arrive after their parent, or be replaced while a translation is in flight.
 for(const article of changedQuotes){
   for(const el of article.querySelectorAll('[data-testid="tweetText"]'))
     if(!el.closest('[role=link]')&&el.closest('article')===article)requestPost(el)
 }
 pump()
})
function scanVisiblePopups(){
 if(!cfg.page)return
 for(const el of document.querySelectorAll(uiPopupSelector)){
   if(el.closest('[data-dragon]'))continue
   const r=el.getBoundingClientRect()
   if(r.width>10&&r.height>10){scan(el)}
 }
 pump()
}
document.addEventListener('click',e=>{
 if(!cfg.page)return
 const btn=e.target?.closest?.('button,[role="button"],[aria-haspopup],[role="menuitem"]')
 if(!btn||btn.closest('[data-dragon]'))return
 setTimeout(scanVisiblePopups,90)
 setTimeout(scanVisiblePopups,280)
},true)
function apply(p){
 version++;pageEpoch++;cfg=p;observer.disconnect();watch.disconnect()
 // Reset observedRoots so open Shadow Roots are re-observed cleanly after apply() disconnects observer.
 observedRoots=new WeakSet();trackedShadowRoots.clear();lastDeepSrScanAt=0;cachedPageDomainEpoch=-1
 socialQueue.clear();blockQueue.clear();uiQueue.clear()
 for(const el of socialState.keys())undoPost(el)
 for(const el of blockState.keys())undoBlock(el)
 chat.clear();page.clear();pending.clear()
 for(const n of original.keys())restore(n)
 if(cfg.page||cfg.chat){
   observeRoot(document.documentElement)
   scan(document.body);pump()
 }
}
setInterval(()=>{
 for(const el of socialState.keys())if(!el.isConnected)undoPost(el)
 for(const el of blockState.keys())if(!el.isConnected)undoBlock(el)
 for(const n of original.keys())if(!n.isConnected)restore(n)
 for(const sr of trackedShadowRoots)if(sr.host&&!sr.host.isConnected)trackedShadowRoots.delete(sr)
},10000)
let follow,fadeTimer,currentUtteranceKey=null,toolbarHideTimer=null,subtitleHovered=false
function clampSubtitleSize(sz){
 return Math.max(14,Math.min(54,Math.round(Number(sz)||28)))
}
function saveSubtitleSize(nextSize){
 const s=clampSubtitleSize(nextSize)
 if(cfg.size===s)return
 cfg.size=s
 place()
 send({op:'appearance',size:s}).catch(()=>{})
}
let lastDeepSrScanAt=0
const boundShadowMediaRoots=new WeakSet()
const observedCaptionRoots=new WeakSet()
const inFlightCaptionVideos=new Map() // videoEl -> Set<token>
const captionInFlightMeta=new Map() // traceId -> {video:Element|null,key:string}
const captionInFlightByVideo=new Map() // videoEl -> Map<key,Promise<string>>
const captionVideoEpochs=new WeakMap() // videoEl -> number
let lastCaptionOwner=null
function getCaptionVideoEpoch(v){return (v&&typeof captionVideoEpochs!=='undefined')?(captionVideoEpochs.get(v)||0):0}
function bumpCaptionVideoEpoch(v){if(v&&typeof captionVideoEpochs!=='undefined')captionVideoEpochs.set(v,(captionVideoEpochs.get(v)||0)+1)}
function hasCaptionInFlightForVideo(v){
 if(!v)return false
 if(typeof inFlightCaptionVideos!=='undefined'&&inFlightCaptionVideos.has(v))return true
 if(typeof captionInFlightMeta!=='undefined'){
   for(const meta of captionInFlightMeta.values()){if(meta.video===v)return true}
 }
 return false
}
function hasAnyCaptionInFlight(){
 if(typeof inFlightCaptionVideos!=='undefined'&&inFlightCaptionVideos.size>0)return true
 if(typeof captionInFlightMeta!=='undefined'){
   for(const meta of captionInFlightMeta.values()){if(meta.video)return true}
 }
 return false
}
function observeCaptionRoot(sr){
 if(!sr||typeof captionDomObs==='undefined'||!captionDomObs||observedCaptionRoots.has(sr))return false
 if(sr.nodeType===11&&sr.host&&!sr.host.isConnected)return false
 observedCaptionRoots.add(sr)
 try{captionDomObs.observe(sr,{childList:true,subtree:true,characterData:true});return true}catch{return false}
}
function isAudibleVideo(v){
 return !!v&&!v.muted&&(v.volume===undefined||v.volume>0)
}
function isNonRootContainer(node){
 if(!node)return false
 if(node.nodeType===11)return true
 if(node.nodeType!==1)return false
 if(typeof document!=='undefined'&&(node===document.body||node===document.documentElement))return false
 const tn=node.tagName
 return tn!=='BODY'&&tn!=='HTML'
}
function captionVideoContainerDist(v,capNodes){
 if(!v||!capNodes?.length)return Infinity
 const vAnc=new Set()
 let vc=v
 while(vc){
   if(isNonRootContainer(vc))vAnc.add(vc)
   if(vc.nodeType===11&&vc.host){vc=vc.host;continue}
   const p=vc.parentNode
   if(!p||p===vc||p.nodeType===9)break
   vc=p
 }
 if(!vAnc.size)return Infinity
 let best=Infinity
 for(const cap of capNodes){
   let cur=cap,depth=0
   while(cur&&depth<best){
     if(vAnc.has(cur)){best=depth;break}
     if(cur.nodeType===11&&cur.host){cur=cur.host;depth++;continue}
     const p=cur.parentNode
     if(!p||p===cur||p.nodeType===9)break
     cur=p;depth++
   }
 }
 return best
}
function pickCaptionOwnerVideo(capNodes,allowAmbiguous){
 const playing=queryAllDeep('video').filter(x=>!x.paused&&!x.ended&&x.clientWidth>180)
 if(!playing.length)return null
 if(playing.length===1)return playing[0]
 const scored=playing.map(v=>{
   const r=v.getBoundingClientRect?.()
   const w=(r&&r.width>0?r.width:v.clientWidth)||0
   const h=(r&&r.height>0?r.height:v.clientHeight)||0
   return {
     v,
     dist:captionVideoContainerDist(v,capNodes),
     audible:isAudibleVideo(v)?1:0,
     ready:(v.readyState===undefined||v.readyState>=2)?1:0,
     area:w*h
   }
 })
 const hasLocal=scored.some(s=>s.dist<Infinity)
 scored.sort((a,b)=>{
   if(hasLocal&&a.dist!==b.dist)return a.dist-b.dist
   if(a.audible!==b.audible)return b.audible-a.audible
   if(a.ready!==b.ready)return b.ready-a.ready
   return b.area-a.area
 })
 const top1=scored[0],top2=scored[1]
 const tied=(!hasLocal||top1.dist===top2.dist)&&top1.audible===top2.audible&&top1.ready===top2.ready&&top1.area===top2.area
 if(tied&&!allowAmbiguous)return null
 return top1.v
}
function handleMediaEvent(e){
 if(e.target?.tagName==='VIDEO'){
   if(e.type==='loadedmetadata')bindVideoTextTracks(e.target)
   const directVid=(typeof lastDirectCaptionVideo!=='undefined')?lastDirectCaptionVideo:null
   const hasInFlight=(typeof hasAnyCaptionInFlight==='function')?hasAnyCaptionInFlight():((typeof inFlightCaptionVideos!=='undefined')&&inFlightCaptionVideos.size>0)
   const targetOwnsInFlight=(typeof hasCaptionInFlightForVideo==='function')?hasCaptionInFlightForVideo(e.target):(hasInFlight&&inFlightCaptionVideos.has(e.target))
   const hasKnownOwner=!!directVid||hasInFlight
   const targetIsOwner=(directVid&&e.target===directVid)||targetOwnsInFlight
   const otherActive=queryAllDeep('video').some(x=>x!==e.target&&!x.paused&&!x.ended&&!x.muted&&(x.volume??1)>0&&x.clientWidth>180&&(x.readyState===undefined||x.readyState>=2))
   if(targetIsOwner){
     if(typeof invalidateCaptionForVideo==='function')invalidateCaptionForVideo(e.target)
     else invalidateCaptionPrefetch()
   }else if(!hasKnownOwner&&!otherActive){
     invalidateCaptionPrefetch()
   }
   if(e.type==='emptied'&&window===top&&!activeSubtitleMeta&&!dragging&&!delayed&&!pendingDragVerifyMeta){
     if(directVid){
       if(e.target!==directVid)return
       lastDirectCaptionVideo=null
       caption({})
       return
     }
     if(hasInFlight&&!targetOwnsInFlight)return
     if(!otherActive)caption({})
   }
 }
}
function bindShadowMediaListeners(sr){
 if(!sr||boundShadowMediaRoots.has(sr)||!sr.addEventListener)return
 boundShadowMediaRoots.add(sr)
 for(const ev of ['seeking','emptied','loadedmetadata'])sr.addEventListener(ev,handleMediaEvent,true)
}
function discoverOpenShadowRoots(startNode,captionSel){
 let foundCaption=false
 const seen=new Set()
 const visit=root=>{
   if(!root||seen.has(root))return
   seen.add(root)
   const checkEl=el=>{
     const sr=el?.shadowRoot
     if(!sr)return
     const isNewTracked=!trackedShadowRoots.has(sr)
     if(isNewTracked){
       if(!sr.host||sr.host.isConnected){
         trackedShadowRoots.add(sr)
         bindShadowMediaListeners(sr)
         const newlyObs=observeCaptionRoot(sr)
         if(cfg.page||cfg.chat)observeRoot(sr)
         if(captionSel&&(newlyObs||isNewTracked)&&sr.querySelector?.(captionSel))foundCaption=true
       }
     }else{
       bindShadowMediaListeners(sr)
       const newlyObs=observeCaptionRoot(sr)
       if(captionSel&&newlyObs&&sr.querySelector?.(captionSel))foundCaption=true
     }
     visit(sr)
   }
   if(root.nodeType===1)checkEl(root)
   if(root.querySelectorAll){
     for(const el of root.querySelectorAll('*'))checkEl(el)
   }
 }
 visit(startNode)
 return foundCaption
}
function collectOpenShadowRoots(force){
 const now=Date.now()
 for(const sr of trackedShadowRoots){
   if(sr?.host&&!sr.host.isConnected)trackedShadowRoots.delete(sr)
 }
 if(force||!lastDeepSrScanAt||now-lastDeepSrScanAt>=3000){
   lastDeepSrScanAt=now
   discoverOpenShadowRoots(document)
   for(const sr of [...trackedShadowRoots])discoverOpenShadowRoots(sr)
 }
 return trackedShadowRoots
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
function findPrimaryVideoBox(){
 const r=queryAllDeep('video,iframe').map(el=>{
   const rect=el.getBoundingClientRect()
   const width=Math.min(innerWidth,rect.right)-Math.max(0,rect.left)
   const height=Math.min(innerHeight,rect.bottom)-Math.max(0,rect.top)
   const weight=el.localName==='video'?(el.paused?2:8):1
   return {w:width,h:height,x:Math.max(0,rect.left),y:Math.max(0,rect.top),score:weight*width*height}
 }).filter(a=>a.w>180&&a.h>100).sort((a,b)=>b.score-a.score)[0]
 return r||null
}
function place(){
 if(!layer)return
 const fsEl=document.fullscreenElement
 const root=fsEl||document.documentElement
 if(layer.parentNode!==root)root.append(layer)
 const vp={x:0,y:0,w:innerWidth,h:innerHeight}
 const videoBox=findPrimaryVideoBox()
 const box=vp
 const size=clampSubtitleSize(cfg.size||28)
 const locked=!!cfg.locked
 layer.box=box
 const charsLimit=fsEl?26:24
 const baseW=videoBox?Math.min(videoBox.w*.88,innerWidth*.88):innerWidth*.88
 const maxW=Math.max(240,Math.round(Math.min(baseW,size*charsLimit+32)))
 Object.assign(layer.style,{
   maxWidth:maxW+'px',
   width:'fit-content',
   fontSize:size+'px',
   cursor:locked?'default':'grab',
   pointerEvents:locked?'none':'auto'
 })
 const en=layer._enLine,zh=layer._zhLine
 en.hidden=cfg.bilingual===false||!en.textContent
 en.style.fontSize=Math.round(size*.72)+'px'
 zh.style.fontSize=size+'px'
 if(layer._sizeBadge)layer._sizeBadge.textContent=size+'px'
 const w=layer.offsetWidth||160,h=layer.offsetHeight||48
 let cx,cy
 if(fsEl){
   cx=Math.max(w/2+8,Math.min(innerWidth-w/2-8,innerWidth*(cfg.x??.5)))
   cy=Math.max(h/2+8,Math.min(innerHeight-h/2-8,innerHeight*(cfg.y??.84)))
 }else if(typeof cfg.x==='number'&&typeof cfg.y==='number'){
   cx=Math.max(w/2+8,Math.min(innerWidth-w/2-8,innerWidth*cfg.x))
   cy=Math.max(h/2+8,Math.min(innerHeight-h/2-8,innerHeight*cfg.y))
 }else if(videoBox){
   cx=Math.max(w/2+8,Math.min(innerWidth-w/2-8,videoBox.x+videoBox.w*.5))
   cy=Math.max(h/2+8,Math.min(innerHeight-h/2-8,videoBox.y+videoBox.h*.84))
 }else{
   cx=Math.max(w/2+8,Math.min(innerWidth-w/2-8,innerWidth*.5))
   cy=Math.max(h/2+8,Math.min(innerHeight-h/2-8,innerHeight*.82))
 }
 layer.style.left=Math.round(cx)+'px'
 layer.style.top=Math.round(cy)+'px'
}
document.addEventListener('fullscreenchange',place)
let dragging,delayed,activeSubtitleMeta=null,dragReleaseSeq=0
function setToolbarVisible(show){
 if(!layer?._toolbar)return
 clearTimeout(toolbarHideTimer)
 if(show&&!cfg.locked){
   layer._toolbar.style.opacity='1'
   layer._toolbar.style.transform='translateX(-50%) translateY(0)'
   layer._toolbar.style.pointerEvents='auto'
 }else{
   toolbarHideTimer=setTimeout(()=>{
     if(layer?._toolbar&&!subtitleHovered&&!dragging){
       layer._toolbar.style.opacity='0'
       layer._toolbar.style.transform='translateX(-50%) translateY(4px)'
       layer._toolbar.style.pointerEvents='none'
     }
   },140)
 }
}
const revokedMediaSessions=new Set()
const revokedArbTokens=new Set()
let pendingDragVerifyMeta=null
let fadeGen=0
let activeViewEpoch=-1
let activeViewInstanceId=''
let lastDirectCaptionVideo=null
const retiredViewInstances=new Set()
function rememberRetiredViewInstance(inst){
 if(!inst||typeof inst!=='string')return
 retiredViewInstances.add(inst)
 if(retiredViewInstances.size>128){
   const oldest=retiredViewInstances.values().next().value
   if(oldest!==undefined)retiredViewInstances.delete(oldest)
 }
}
function parseValidViewInstanceId(v){
 return (typeof v==='string'&&v.trim())?v.trim():''
}
function adoptViewInstance(nextInst,nextEpoch){
 if(!nextInst)return
 if(activeViewInstanceId&&activeViewInstanceId!==nextInst)rememberRetiredViewInstance(activeViewInstanceId)
 for(const cand of [activeSubtitleMeta,delayed,pendingDragVerifyMeta]){
   if(cand?.viewInstanceId&&cand.viewInstanceId!==nextInst)rememberRetiredViewInstance(cand.viewInstanceId)
 }
 if(activeViewInstanceId!==nextInst){
   activeViewInstanceId=nextInst
   activeViewEpoch=(typeof nextEpoch==='number'&&Number.isSafeInteger(nextEpoch)&&nextEpoch>=0)?nextEpoch:-1
 }
}
function parsePosIntToken(tok){
 if(typeof tok==='number')return (Number.isSafeInteger(tok)&&tok>0)?tok:0
 if(typeof tok==='string'){
   const s=tok.trim()
   if(!/^\d+$/.test(s))return 0
   const n=Number(s)
   return (Number.isSafeInteger(n)&&n>0)?n:0
 }
 return 0
}
function arbRevokeKey(tok,instId){
 const n=parsePosIntToken(tok)
 if(!n)return ''
 const inst=typeof instId==='string'&&instId?instId:''
 return inst?`${inst}:${n}`:`legacy:${n}`
}
function rememberRevokedSession(msId){
 if(!msId||typeof msId!=='string')return
 revokedMediaSessions.add(msId)
 if(revokedMediaSessions.size>128){
   const oldest=revokedMediaSessions.values().next().value
   if(oldest!==undefined)revokedMediaSessions.delete(oldest)
 }
}
function rememberRevokedArbToken(tok,instId){
 const key=arbRevokeKey(tok,instId)
 if(!key)return
 revokedArbTokens.add(key)
 if(revokedArbTokens.size>128){
   const oldest=revokedArbTokens.values().next().value
   if(oldest!==undefined)revokedArbTokens.delete(oldest)
 }
}
function matchesRevokeMeta(target,rev,opts){
 if(!target||!rev)return false
 const tok=parsePosIntToken(rev.arbToken)
 const rInst=typeof rev.arbInstanceId==='string'?rev.arbInstanceId:''
 const tTok=parsePosIntToken(target.arbToken)
 const tInst=typeof target.arbInstanceId==='string'?target.arbInstanceId:''
 const rVs=typeof rev.voiceSessionId==='string'?rev.voiceSessionId:''
 const tVs=typeof target.voiceSessionId==='string'?target.voiceSessionId:''
 const msMatch=!!(rev.mediaSessionId&&target.mediaSessionId===rev.mediaSessionId)
 const docIdRev=rev.sourceDocId||rev.documentId||''
 const srcMatch=msMatch&&(rev.sourceFrameId==null||!Number.isFinite(Number(target.sourceFrameId))||Number(target.sourceFrameId)===Number(rev.sourceFrameId))&&(!docIdRev||!target.sourceDocId||target.sourceDocId===docIdRev)
 // W15-04: voice-session-scoped clears/stops must match voiceSessionId even when (arbInstanceId, arbToken) match.
 if(opts?.requireVoiceSession){
   if(rVs){
     if(!tVs||rVs!==tVs)return false
   }else if(tVs){
     return false
   }
 }else if(rVs&&tVs&&rVs!==tVs){
   return false
 }
 if(tok>0){
   // W10-08: when target carries a token, match strictly by (instance, token) so a late revoke NEVER clears a re-crowned winner.
   if(tTok>0)return tTok===tok&&(rInst===tInst)
   return srcMatch
 }
 // W14-03: a token-bearing target MUST NEVER be cleared by a tokenless legacy media-session revoke/clear signal.
 if(tTok>0)return false
 if(rVs&&tVs)return rVs===tVs
 if(tVs&&!rVs)return false
 return srcMatch
}
function hasTokenBearingMetaForMedia(msId){
 if(!msId)return false
 for(const cand of [activeSubtitleMeta,delayed,pendingDragVerifyMeta]){
   if(cand&&cand.mediaSessionId===msId&&parsePosIntToken(cand.arbToken)>0)return true
 }
 return false
}
function parseValidViewEpoch(v){
 return (typeof v==='number'&&Number.isSafeInteger(v)&&v>=0)?v:-1
}
function maxProtectedViewEpoch(){
 let mx=activeViewEpoch
 for(const cand of [activeSubtitleMeta,delayed,pendingDragVerifyMeta]){
   if(!cand)continue
   if(activeViewInstanceId&&cand.viewInstanceId&&cand.viewInstanceId!==activeViewInstanceId)continue
   const ep=parseValidViewEpoch(cand.viewEpoch)
   if(ep>mx)mx=ep
 }
 return mx
}
function caption(m){
 if(m?.arbToken){
   const rk=arbRevokeKey(m.arbToken,m.arbInstanceId)
   if(rk&&revokedArbTokens.has(rk))return {displayed:false,reason:'session_revoked'}
 }
 if(m?.mediaSessionId&&revokedMediaSessions.has(m.mediaSessionId)){
   return {displayed:false,reason:'session_revoked'}
 }
 if(document.hidden&&m?.text){
   return {displayed:false,reason:'hidden'}
 }
 if(m?.text){
   const hasInstProp=Object.prototype.hasOwnProperty.call(m,'viewInstanceId')&&m.viewInstanceId!==undefined&&m.viewInstanceId!==null
   const incomingInst=parseValidViewInstanceId(m.viewInstanceId)
   if(hasInstProp&&!incomingInst)return {displayed:false,reason:'invalid_view_instance'}
   if(incomingInst&&retiredViewInstances.has(incomingInst))return {displayed:false,reason:'stale_view_instance'}
   if(m._fromDragRelease&&incomingInst&&activeViewInstanceId&&incomingInst!==activeViewInstanceId){
     return {displayed:false,reason:'stale_view_instance'}
   }
   const hasEpProp=Object.prototype.hasOwnProperty.call(m,'viewEpoch')&&m.viewEpoch!==undefined&&m.viewEpoch!==null
   const incomingEp=parseValidViewEpoch(m.viewEpoch)
   if(hasEpProp&&incomingEp<0)return {displayed:false,reason:'invalid_view_epoch'}
   const isNewWorkerInstance=!!(incomingInst&&activeViewInstanceId&&incomingInst!==activeViewInstanceId)
   if(!isNewWorkerInstance){
     const floorEp=maxProtectedViewEpoch()
     if(incomingEp>=0&&floorEp>=0&&incomingEp<floorEp){
       return {displayed:false,reason:'stale_view_epoch'}
     }
   }
   if(incomingInst&&(!activeViewInstanceId||isNewWorkerInstance)){
     adoptViewInstance(incomingInst,incomingEp)
   }
 }
 if(dragging&&m.text){delayed=m;dragReleaseSeq++;pendingDragVerifyMeta=null;return {displayed:false,deferred:true,reason:'dragging'}}
 if(!m._fromDragRelease&&!m._preservePending){dragReleaseSeq++;pendingDragVerifyMeta=null}
 clearTimeout(timer)
 if(!m.text){
   activeSubtitleMeta=null
   lastDirectCaptionVideo=null
   currentUtteranceKey=null
   if(!layer){
     if(!m._preservePending){dragging=delayed=null;pendingDragVerifyMeta=null}
     return {displayed:false,reason:'cleared'}
   }
   // W11-03: when a drag or different-winner verification is active, clear the displayed text WITHOUT removing layer/dragging/delayed.
   if(m._preservePending&&(dragging||delayed||pendingDragVerifyMeta)){
     if(layer._enLine)layer._enLine.textContent=''
     if(layer._zhLine)layer._zhLine.textContent=''
     if(!dragging)layer.style.opacity='0'
     return {displayed:false,reason:'cleared'}
   }
   clearInterval(follow);follow=null
   clearTimeout(fadeTimer)
   layer.style.transition='opacity 350ms ease, transform 350ms cubic-bezier(0.22,1,0.36,1)'
   layer.style.opacity='0'
   layer.style.transform='translate(-50%,-100%) translateY(4px) scale(0.992)'
   const dying=layer
   const myFadeGen=++fadeGen
   fadeTimer=setTimeout(()=>{
     if(layer===dying&&fadeGen===myFadeGen&&!dragging&&!delayed&&!pendingDragVerifyMeta){
       dying.remove();layer=null;dragging=delayed=null;currentUtteranceKey=null;activeSubtitleMeta=null
     }
   },360)
   return {displayed:false,reason:'cleared'}
 }
 clearTimeout(fadeTimer);fadeTimer=null;fadeGen++
 const isNewLayer=!layer
 if(!layer){
  layer=document.createElement('div');layer.dataset.dragon='subtitle';layer.translate=false
  layer.style.cssText='all:initial;position:fixed!important;transform:translate(-50%,-100%);opacity:0;z-index:2147483647;width:fit-content;box-sizing:border-box;background:rgba(10,12,16,0.78);border:1px solid rgba(255,255,255,0.08);border-radius:11px;padding:8px 16px;color:#F2F4F8;text-align:center;font:650 28px/1.33 -apple-system,BlinkMacSystemFont,"SF Pro Display","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;letter-spacing:-0.012em;font-variant-numeric:tabular-nums;user-select:none;touch-action:none;-webkit-text-stroke:clamp(0.6px,0.025em,1.2px) rgba(0,0,0,0.72);paint-order:stroke fill;text-shadow:0 1px 2px rgba(0,0,0,0.45);transition:opacity 140ms ease'
  const toolbar=document.createElement('div')
  toolbar.dataset.dragon='subtitle-toolbar'
  toolbar.style.cssText='position:absolute;left:50%;top:-40px;transform:translateX(-50%) translateY(4px);display:flex;align-items:center;gap:4px;padding:4px 5px;border-radius:8px;background:rgba(22,25,31,0.86);backdrop-filter:blur(18px) saturate(180%);-webkit-backdrop-filter:blur(18px) saturate(180%);border:1px solid rgba(255,255,255,0.08);box-shadow:inset 0 1px 0 rgba(255,255,255,0.07),0 10px 26px -8px rgba(0,0,0,0.64);font:550 11.5px/1 -apple-system,"SF Pro Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;color:#F2F4F8;white-space:nowrap;opacity:0;pointer-events:none;transition:opacity 160ms cubic-bezier(0.22,1,0.36,1), transform 180ms cubic-bezier(0.22,1,0.36,1);text-shadow:none;-webkit-text-stroke:0'
  const mkBtn=(txt,title)=>{
    const b=document.createElement('button');b.type='button';b.textContent=txt;b.title=title
    b.style.cssText='all:unset;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;height:22px;padding:0 7px;border-radius:6px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.06);color:#F4F5F7;font:600 11px/1 -apple-system,"Segoe UI",system-ui,sans-serif;transition:background-color 140ms ease, transform 120ms cubic-bezier(0.23,1,0.32,1)'
    b.onpointerenter=()=>{b.style.background='rgba(255,255,255,0.14)'}
    b.onpointerdown=ev=>{ev.stopPropagation();b.style.transform='scale(0.95)'}
    b.onpointerup=()=>{b.style.transform='scale(1)'}
    b.onpointerleave=()=>{b.style.transform='scale(1)';b.style.background='rgba(255,255,255,0.07)'}
    return b
  }
  const btnMinus=mkBtn('A−','缩小字幕 (Ctrl+滚轮向下)')
  const sizeBadge=document.createElement('span')
  sizeBadge.style.cssText='min-width:36px;text-align:center;font-size:11px;color:#8A8F98;font-weight:600;font-variant-numeric:tabular-nums'
  const btnPlus=mkBtn('A+','放大字幕 (Ctrl+滚轮向上)')
  const dragHint=document.createElement('span')
  dragHint.style.cssText='display:inline-flex;align-items:center;gap:4px;font-size:11px;color:#8A8F98;padding:0 5px 0 7px;border-left:1px solid rgba(255,255,255,0.09);margin-left:2px;height:16px'
  const gripSvg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  gripSvg.setAttribute('viewBox','0 0 12 12');gripSvg.setAttribute('width','10');gripSvg.setAttribute('height','10')
  gripSvg.style.cssText='fill:currentColor;stroke:none;opacity:0.75'
  for(const [cx,cy] of [[4,3],[8,3],[4,6],[8,6],[4,9],[8,9]]){const d=document.createElementNS('http://www.w3.org/2000/svg','circle');d.setAttribute('cx',cx);d.setAttribute('cy',cy);d.setAttribute('r','0.9');gripSvg.append(d)}
  dragHint.append(gripSvg,document.createTextNode('拖动'))
  btnMinus.onclick=ev=>{ev.preventDefault();ev.stopPropagation();saveSubtitleSize((cfg.size||28)-2)}
  btnPlus.onclick=ev=>{ev.preventDefault();ev.stopPropagation();saveSubtitleSize((cfg.size||28)+2)}
  toolbar.append(btnMinus,sizeBadge,btnPlus,dragHint)
  layer.append(toolbar)
  const en=document.createElement('div')
  en.style.cssText='white-space:normal;overflow-wrap:break-word;word-break:break-word;unicode-bidi:plaintext;overflow:visible;text-align:center;color:rgba(235,239,245,0.92);font:inherit;font-weight:500;line-height:1.28;letter-spacing:0.004em;margin-bottom:4px;paint-order:stroke fill'
  const zh=document.createElement('div')
  zh.style.cssText='white-space:normal;overflow-wrap:break-word;word-break:break-word;text-wrap:balance;overflow:visible;text-align:center;color:#FFFFFF;font:inherit;font-weight:700;line-height:1.33;letter-spacing:-0.015em;paint-order:stroke fill'
  layer.append(en,zh)
  layer._toolbar=toolbar;layer._sizeBadge=sizeBadge;layer._enLine=en;layer._zhLine=zh
  layer.onpointerenter=()=>{subtitleHovered=true;setToolbarVisible(true)}
  layer.onpointerleave=()=>{subtitleHovered=false;setToolbarVisible(false)}
  layer.addEventListener('wheel',ev=>{
    if(cfg.locked||!ev.ctrlKey)return
    ev.preventDefault();ev.stopPropagation()
    saveSubtitleSize((cfg.size||28)+(ev.deltaY<0?2:-2))
    setToolbarVisible(true)
  },{passive:false})
  layer.onpointerdown=e=>{
   if(cfg.locked||e.button!==0||e.target?.closest?.('button'))return
   e.preventDefault();e.stopPropagation();clearTimeout(timer)
   layer.setPointerCapture(e.pointerId)
   layer.style.cursor='grabbing'
   dragging={dx:e.clientX-parseFloat(layer.style.left),dy:e.clientY-parseFloat(layer.style.top),pointerId:e.pointerId}
  }
  layer.onpointermove=e=>{
   if(!dragging)return
   cfg.x=Math.max(0.02,Math.min(0.98,(e.clientX-dragging.dx)/Math.max(1,innerWidth)))
   cfg.y=Math.max(0.04,Math.min(0.96,(e.clientY-dragging.dy)/Math.max(1,innerHeight)))
   place()
  }
  layer.onpointerup=layer.onpointercancel=()=>{
   if(!dragging)return
   dragging=null;layer.style.cursor=cfg.locked?'default':'grab'
   send({op:'position',x:cfg.x,y:cfg.y})
   if(delayed){
     const next=delayed;delayed=null
     const needsArbVerify=!next.notice&&(Number(next.arbToken)>0||!!next.mediaSessionId)
     if(needsArbVerify){
       // W10-02 / W11-03: fail-closed positive winner check tracked independently from activeSubtitleMeta.
       const relSeq=++dragReleaseSeq
       const verifyReq={
         op:'verifyCaptionWinner',
         mediaSessionId:next.mediaSessionId||'',
         sourceFrameId:next.sourceFrameId,
         sourceDocId:next.sourceDocId||''
       }
       if(Object.prototype.hasOwnProperty.call(next,'arbToken')&&next.arbToken!==undefined)verifyReq.arbToken=next.arbToken
       if(Object.prototype.hasOwnProperty.call(next,'arbInstanceId')&&next.arbInstanceId!==undefined)verifyReq.arbInstanceId=next.arbInstanceId
       pendingDragVerifyMeta={
         voiceSessionId:typeof next.voiceSessionId==='string'?next.voiceSessionId:'',
         mediaSessionId:next.mediaSessionId||'',
         sourceFrameId:Number.isFinite(Number(next.sourceFrameId))?Number(next.sourceFrameId):undefined,
         sourceDocId:next.sourceDocId||'',
         arbToken:parsePosIntToken(next.arbToken),
         arbInstanceId:typeof next.arbInstanceId==='string'?next.arbInstanceId:'',
         viewInstanceId:parseValidViewInstanceId(next.viewInstanceId),
         viewEpoch:parseValidViewEpoch(next.viewEpoch)
       }
       Promise.resolve(send(verifyReq)).then(res=>{
         if(relSeq===dragReleaseSeq)pendingDragVerifyMeta=null
         if(dragging||relSeq!==dragReleaseSeq)return
         if(res?.valid===true){
           caption({...next,_fromDragRelease:true})
         }else if(!activeSubtitleMeta||matchesRevokeMeta(activeSubtitleMeta,next)){
           caption({})
         }else{
           timer=setTimeout(()=>caption({}),6200)
         }
       }).catch(()=>{
         if(relSeq===dragReleaseSeq)pendingDragVerifyMeta=null
         if(!dragging&&relSeq===dragReleaseSeq){
           if(!activeSubtitleMeta)caption({})
           else timer=setTimeout(()=>caption({}),6200)
         }
       })
     }else{
       caption(next)
     }
   }else if(!activeSubtitleMeta){
     caption({})
   }else timer=setTimeout(()=>caption({}),6200)
  }
  follow=setInterval(place,350)
 }else if(!follow){
  follow=setInterval(place,350)
 }
 activeSubtitleMeta=(m.arbToken||m.mediaSessionId||m.voiceSessionId)?{
   voiceSessionId:typeof m.voiceSessionId==='string'?m.voiceSessionId:'',
   mediaSessionId:m.mediaSessionId||'',
   sourceFrameId:Number.isFinite(Number(m.sourceFrameId))?Number(m.sourceFrameId):undefined,
   sourceDocId:m.sourceDocId||'',
   arbToken:parsePosIntToken(m.arbToken),
   arbInstanceId:typeof m.arbInstanceId==='string'?m.arbInstanceId:'',
   viewInstanceId:parseValidViewInstanceId(m.viewInstanceId),
   viewEpoch:parseValidViewEpoch(m.viewEpoch)
 }:null
 const sameUtterance=!!(m.utteranceKey&&currentUtteranceKey&&m.utteranceKey===currentUtteranceKey)
 currentUtteranceKey=m.utteranceKey||null
 const rawOrig=m.original&&m.original!==m.text?m.original:''
 const nextOrig=rawOrig.length>180?rawOrig.slice(0,179)+'…':rawOrig
 const nextText=m.text.length>140?m.text.slice(0,139)+'…':m.text
 const changed=layer._zhLine.textContent!==nextText||layer._enLine.textContent!==nextOrig
 layer._enLine.textContent=nextOrig
 layer._zhLine.textContent=nextText
 layer._enLine.style.opacity=m.isPreview?'0.82':'0.94'
 layer._zhLine.style.opacity=m.isPreview?'0.88':'1'
 place()
 if(isNewLayer){
   layer.style.transition='none'
   layer.style.opacity='0'
   layer.style.transform='translate(-50%,-100%)'
   void layer.offsetWidth
   layer.style.transition='opacity 140ms ease'
   layer.style.opacity='1'
   layer.style.transform='translate(-50%,-100%)'
 }else{
   // 同一字幕层后续换句与定稿保持固定锚点零位移直接更新
   layer.style.transition='none'
   layer.style.opacity='1'
   layer.style.transform='translate(-50%,-100%)'
 }
 const nextEp=parseValidViewEpoch(m.viewEpoch)
 if(nextEp>activeViewEpoch)activeViewEpoch=nextEp
 const holdMs=Number.isFinite(m.holdMs)&&m.holdMs>0?m.holdMs:(m.notice?12000:Math.min(7200,Math.max(4200,2600+m.text.length*90)))
 timer=setTimeout(()=>caption({}),holdMs)
 return {displayed:true,reason:'displayed'}
}
let voiceHeldAt=null
let captionEpoch=0
const captionPrefetchCache=new Map() // cueKey -> Promise<string>|string
const captionInFlight=new Set()
const observedTracks=new WeakSet()
let lastCaptionKey='',lastCaptionText='',captionDomObs=null,captionUtteranceSeq=0,captionUtteranceKey=''
const captionLatencySamples=[]
function recordCaptionLatency(ms){
 if(!Number.isFinite(ms)||ms<0)return
 captionLatencySamples.push(Math.round(ms*10)/10)
 if(captionLatencySamples.length>120)captionLatencySamples.shift()
}
function pct(arr,p){
 if(!arr.length)return null
 const s=[...arr].sort((a,b)=>a-b)
 return s[Math.min(s.length-1,Math.max(0,Math.ceil(s.length*p)-1))]
}
// Shared P0-7 media & caption helpers (reused by auto.js and standalone unit tests).
// NOTE: `about:blank`/`blob:`/`data:` sandboxed iframes are NOT granted blanket match_origin_as_fallback here.
function isForeignCaptionText(s){
 const t=(s||'').trim()
 return !!t&&/[\p{L}]/u.test(t.replace(/\p{Script=Han}/gu,''))
}
function pickNativeTrack(video,nowSec){
 if(!video?.textTracks)return null
 const nowT=Number.isFinite(nowSec)?nowSec:Number(video.currentTime||0)
 const tracks=[...video.textTracks]
 const rank=t=>{
   if(!t||t.mode==='disabled')return -1
   if(!['captions','subtitles',undefined,''].includes(t.kind))return -1
   if(/^zh\b/i.test(t.language||''))return -1
   if(t.mode!=='showing'&&t.mode!=='hidden')return -1
   const active=[...(t.activeCues||[])].map(c=>(c.text||'').trim()).filter(Boolean)
   const hasActive=active.some(isForeignCaptionText)
   const cues=[...(t.cues||[])]
   const hasNear=cues.length>0&&cues.some(c=>Number(c.endTime||0)>=Math.max(0,nowT-3)&&Number(c.startTime||0)<=nowT+35&&isForeignCaptionText(c.text))
   if(!hasActive&&!hasNear)return -1
   return (t.mode==='showing'?20:10)+(hasActive?5:0)
 }
 let best=null,bestScore=-1
 for(const t of tracks){
   const sc=rank(t)
   if(sc>bestScore){best=t;bestScore=sc}
 }
 return best
}
function mergeRollingCaption(prev,next){
 const p=String(prev||'').replace(/\s+/g,' ').trim()
 const n=String(next||'').replace(/\s+/g,' ').trim()
 if(!n)return {text:'',isIncrementalUpdate:false,isOverlap:false,delta:''}
 if(!p)return {text:n,isIncrementalUpdate:false,isOverlap:false,delta:n}
 if(n.toLowerCase()===p.toLowerCase())return {text:n,isIncrementalUpdate:true,isOverlap:false,delta:''}
 if(n.toLowerCase().startsWith(p.toLowerCase())&&n.length>p.length){
   return {text:n,isIncrementalUpdate:true,isOverlap:false,delta:n.slice(p.length).trim()}
 }
 const pw=p.split(/\s+/),nw=n.split(/\s+/)
 const maxK=Math.min(6,pw.length,nw.length)
 for(let k=maxK;k>=2;k--){
   if(pw.slice(-k).join(' ').toLowerCase()===nw.slice(0,k).join(' ').toLowerCase()){
     const tail=nw.slice(k).join(' ')
     return {text:tail?(p+' '+tail).trim():p,isIncrementalUpdate:true,isOverlap:true,delta:tail}
   }
 }
 return {text:n,isIncrementalUpdate:false,isOverlap:false,delta:n}
}
function createCaptionSourceMachine(opts){
 const hysteresisMs=Number.isFinite(opts?.hysteresisMs)?opts.hysteresisMs:4000
 let active='none',lastNativeAt=0,lastDomAt=0
 return {
   update({hasNative=false,hasDom=false,asrAllowed=true,drmProtected=false,muted=false,isAd=false,now=Date.now()}){
     if(hasNative){lastNativeAt=now;active='native_track';return {source:active,reason:'native_active'}}
     if(active==='native_track'&&now-lastNativeAt<hysteresisMs){return {source:active,reason:'native_hysteresis'}}
     if(hasDom){lastDomAt=now;active='dom_caption';return {source:active,reason:'dom_active'}}
     if(active==='dom_caption'&&now-lastDomAt<hysteresisMs){return {source:active,reason:'dom_hysteresis'}}
     if(isAd){active='none';return {source:active,reason:'ad_playing'}}
     if(drmProtected){active='none';return {source:active,reason:'drm_downgrade'}}
     if(muted){active='none';return {source:active,reason:'muted'}}
     if(asrAllowed){active='asr';return {source:active,reason:'asr_fallback'}}
     active='none';return {source:active,reason:'idle'}
   },
   getSource(){return active},
   reset(){active='none';lastNativeAt=0;lastDomAt=0}
 }
}
function scoreMediaCandidate(c){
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
// Generic chatroom multi-evidence detector (read-only candidate classifier; NEVER auto-enables cfg.chat).
function isLikelyChatRoom(el){
 if(!el||el.nodeType!==1)return false
 // Explicit exclusions: notifications/alerts, terminal/code logs, autocomplete/listboxes, stock tickers
 if(el.matches?.('[role="alert"],[role="listbox"],[role="combobox"],pre,code,.terminal,.console-log,.ticker,.orderbook'))return false
 if(el.closest?.('[role="listbox"],[role="combobox"],[data-testid*="notification" i],[class*="notification" i],[class*="toast" i],[class*="orderbook" i],[class*="ticker" i]'))return false
 const children=[...(el.children||[])].filter(c=>c?.nodeType===1)
 if(children.length<3)return false
 const sigCount=new Map()
 let authorBodyPairs=0,timeMarkers=0,numericOnlyRows=0
 for(const ch of children.slice(-24)){
   const txt=(ch.textContent||'').trim()
   if(txt&&/^[\d.,+\-%$€£¥\s/|:]+$/.test(txt))numericOnlyRows++
   const sig=ch.tagName+':'+(String(ch.getAttribute?.('class')||'').trim().split(/\s+/)[0]||'')
   sigCount.set(sig,(sigCount.get(sig)||0)+1)
   const hasAuth=!!ch.querySelector?.('[rel="author"],[itemprop="author"],[class*="author" i],[class*="user" i],[class*="nick" i],[data-a-target*="username" i]')
   const hasBody=!!ch.querySelector?.('[class*="message" i],[class*="body" i],[class*="text" i],[class*="content" i]')
   if(hasAuth&&hasBody)authorBodyPairs++
   if(ch.querySelector?.('time,[datetime],[class*="time" i]')||/\b\d{1,2}:\d{2}\b/.test(txt))timeMarkers++
 }
 if(numericOnlyRows>=Math.ceil(Math.min(children.length,24)*0.6))return false
 const maxRep=Math.max(0,...sigCount.values())
 let signals=0
 if(maxRep>=3)signals++
 if(authorBodyPairs>=2)signals++
 if(timeMarkers>=2)signals++
 if(el.matches?.('[role="log"],[aria-live="polite"]')||/\b(?:chat|comment|danmaku|live-chat)\b/i.test(String(el.getAttribute?.('class')||'')+' '+String(el.getAttribute?.('id')||'')))signals++
 return signals>=3
}
const captionSourceSm=createCaptionSourceMachine({hysteresisMs:4000})
globalThis.__dragonMediaArb={
 EXPLICIT_CAPTION_SELECTOR,
 GENERIC_CAPTION_SELECTOR,
 DOM_CAPTION_SELECTOR,
 isPlayerCaptionElement,
 getVisibleDomCaptionEntries,
 pickNativeTrack,
 mergeRollingCaption,
 createCaptionSourceMachine,
 scoreMediaCandidate,
 shouldCandidateTakeOver,
 isLikelyChatRoom,
 getCaptionStats:()=>({
   source:captionSourceSm.getSource(),
   samples:captionLatencySamples.length,
   p50_ms:pct(captionLatencySamples,0.5),
   p95_ms:pct(captionLatencySamples,0.95)
 })
}

function invalidateCaptionPrefetch(){
 captionEpoch++
 captionPrefetchCache.clear()
 for(const tid of captionInFlight){send({op:'cancelLive',traceId:tid}).catch(()=>{})}
 captionInFlight.clear()
 if(typeof captionInFlightMeta!=='undefined')captionInFlightMeta.clear()
 if(typeof captionInFlightByVideo!=='undefined')captionInFlightByVideo.clear()
 if(typeof inFlightCaptionVideos!=='undefined')inFlightCaptionVideos.clear()
 if(typeof lastCaptionOwner!=='undefined')lastCaptionOwner=null
 lastCaptionKey='';lastCaptionText='';captionUtteranceKey=''
 captionSourceSm.reset()
}

function invalidateCaptionForVideo(videoEl){
 if(!videoEl){invalidateCaptionPrefetch();return}
 bumpCaptionVideoEpoch(videoEl)
 if(typeof captionInFlightMeta!=='undefined'){
   for(const [tid,meta] of [...captionInFlightMeta.entries()]){
     if(meta.video===videoEl){
       captionInFlightMeta.delete(tid)
       captionInFlight.delete(tid)
       send({op:'cancelLive',traceId:tid}).catch(()=>{})
     }
   }
 }
 if(typeof captionInFlightByVideo!=='undefined')captionInFlightByVideo.delete(videoEl)
 if(typeof inFlightCaptionVideos!=='undefined')inFlightCaptionVideos.delete(videoEl)
 const hasOwnerTrack=typeof lastCaptionOwner!=='undefined'
 const curOwner=hasOwnerTrack?lastCaptionOwner:null
 const noOtherInFlight=(typeof hasAnyCaptionInFlight==='function')?!hasAnyCaptionInFlight():(typeof inFlightCaptionVideos==='undefined'||!inFlightCaptionVideos.size)
 if(curOwner===videoEl||(!curOwner&&noOtherInFlight)){
   lastCaptionKey='';lastCaptionText='';captionUtteranceKey=''
   if(hasOwnerTrack)lastCaptionOwner=null
   captionSourceSm.reset()
 }
}

function cueKeyOf(cue,lang){
 return `${lang||'auto'}|${Math.round((cue.startTime||0)*10)}|${Math.round((cue.endTime||0)*10)}|${(cue.text||'').trim()}`
}

async function translateCaptionText(text,lang,ep,videoEl,vEp){
 if(globalThis.dragonLabFlag?.('zhOriginalGuard')!==false&&globalThis.dragonDisambig?.isChineseOriginal?.(text,lang||''))return ''
 const key=`${lang||'auto'}|${text}`
 const cached=captionPrefetchCache.get(key)
 if(typeof cached==='string')return cached
 const vidJobs=(videoEl&&typeof captionInFlightByVideo!=='undefined')?captionInFlightByVideo.get(videoEl):null
 const inflightJob=videoEl?vidJobs?.get(key):((cached&&typeof cached.then==='function')?cached:null)
 if(inflightJob&&typeof inflightJob.then==='function')return await inflightJob
 const tid=nextTraceId('cap')
 const getVEp=(typeof getCaptionVideoEpoch==='function')?getCaptionVideoEpoch:(()=>0)
 const reqVEp=vEp!==undefined?vEp:getVEp(videoEl)
 captionInFlight.add(tid)
 if(typeof captionInFlightMeta!=='undefined')captionInFlightMeta.set(tid,{video:videoEl||null,key})
 let job
 const clearInFlight=()=>{
   captionInFlight.delete(tid)
   if(typeof captionInFlightMeta!=='undefined')captionInFlightMeta.delete(tid)
   if(videoEl&&typeof captionInFlightByVideo!=='undefined'){
     const m=captionInFlightByVideo.get(videoEl)
     if(m&&m.get(key)===job){m.delete(key);if(!m.size)captionInFlightByVideo.delete(videoEl)}
   }
 }
 job=send({op:'translate',kind:'voice',text,lang:lang||undefined,traceId:tid,source:'caption_track'}).then(r=>{
   clearInFlight()
   if(ep!==captionEpoch||reqVEp!==getVEp(videoEl))return ''
   const v=(r?.value||'').trim()
   if(v&&v!==text){
     if(captionPrefetchCache.size>64)captionPrefetchCache.delete(captionPrefetchCache.keys().next().value)
     captionPrefetchCache.set(key,v)
     return v
   }
   if(captionPrefetchCache.get(key)===job)captionPrefetchCache.delete(key)
   return ''
 }).catch(()=>{
   clearInFlight()
   if(captionPrefetchCache.get(key)===job)captionPrefetchCache.delete(key)
   return ''
 })
 if(videoEl&&typeof captionInFlightByVideo!=='undefined'){
   let m=captionInFlightByVideo.get(videoEl)
   if(!m){m=new Map();captionInFlightByVideo.set(videoEl,m)}
   m.set(key,job)
 }else{
   captionPrefetchCache.set(key,job)
 }
 return await job
}

function prefetchUpcomingCues(track,video){
 if(!track?.cues?.length||!video)return
 const lang=(track.language||'').split('-')[0].toLowerCase()
 if(lang==='zh')return
 const nowT=Number(video.currentTime||0)
 const ep=captionEpoch
 const vEp=(typeof getCaptionVideoEpoch==='function')?getCaptionVideoEpoch(video):0
 let count=0
 for(const cue of [...track.cues]){
   if(count>=3)break
   const st=Number(cue.startTime||0)
   if(st<=nowT+0.15||st>nowT+18)continue
   const txt=(cue.text||'').replace(/\s+/g,' ').trim()
   if(!isForeignCaptionText(txt))continue
   const key=`${lang||'auto'}|${txt}`
   const cached=captionPrefetchCache.get(key)
   const vidJobs=(typeof captionInFlightByVideo!=='undefined')?captionInFlightByVideo.get(video):null
   if(typeof cached!=='string'&&!vidJobs?.has(key)){
     translateCaptionText(txt,lang,ep,video,vEp).catch(()=>{})
   }
   count++
 }
}

async function emitCaptionLine(text,lang,keyTag,videoEl){
 if(voiceHeldAt===location.href||document.hidden||(window===top&&Date.now()-voiceAt<6500))return
 const arrivedAt=performance.now()
 const clean=(text||'').replace(/\s+/g,' ').trim()
 if(!isForeignCaptionText(clean))return
 const hasOwnerTrack=typeof lastCaptionOwner!=='undefined'
 const ownerVal=videoEl||null
 const sameOwner=!hasOwnerTrack||lastCaptionOwner===ownerVal
 if(sameOwner&&(clean===lastCaptionText||(keyTag&&keyTag===lastCaptionKey)))return
 const merged=mergeRollingCaption(sameOwner?lastCaptionText:'',clean)
 lastCaptionText=merged.text
 if(hasOwnerTrack)lastCaptionOwner=ownerVal
 if(merged.isIncrementalUpdate&&!merged.delta)return
 if(!sameOwner||!merged.isIncrementalUpdate||!captionUtteranceKey){
   captionUtteranceKey='cap-'+(++captionUtteranceSeq)
 }
 if(keyTag)lastCaptionKey=keyTag
 const getVEp=(typeof getCaptionVideoEpoch==='function')?getCaptionVideoEpoch:(()=>0)
 const ep=captionEpoch,vEp=getVEp(videoEl),uKey=captionUtteranceKey
 const inflightTok=(videoEl&&typeof inFlightCaptionVideos!=='undefined')?{}:null
 if(inflightTok){
   let s=inFlightCaptionVideos.get(videoEl)
   if(!s){s=new Set();inFlightCaptionVideos.set(videoEl,s)}
   s.add(inflightTok)
 }
 try{
   // P1-5: cross-origin iframes relay local captions through Worker arbitration to top frame instead of dropping them.
   if(window!==top){
     const r=videoEl?.getBoundingClientRect?.()||{width:0,height:0}
     const msId=globalThis.__dragonAutoHelpers?.getMediaSessionId?.()||'default'
     const res=await send({
       op:'frameCaptionLine',
       text:merged.text,
       lang:lang||undefined,
       mediaSessionId:msId,
       utteranceKey:uKey,
       isPreview:merged.isIncrementalUpdate,
       area:Math.max(0,Math.round((r.width||0)*(r.height||0))),
       playing:!!(videoEl&&!videoEl.paused&&videoEl.readyState>=2),
       muted:!!(videoEl&&(videoEl.muted||!videoEl.volume)),
       drmProtected:!!videoEl?.mediaKeys
     }).catch(()=>null)
     const curMsId=globalThis.__dragonAutoHelpers?.getMediaSessionId?.()||'default'
     if(ep!==captionEpoch||vEp!==getVEp(videoEl)||msId!==curMsId)return
     if(res?.ok&&res?.winner&&res?.relayReady===true&&res?.delivered===true&&res?.mediaSessionId===msId){
       globalThis.__dragonAutoHelpers?.confirmCaptionChannel?.(res,msId)
       recordCaptionLatency(performance.now()-arrivedAt)
     }else{
       globalThis.__dragonAutoHelpers?.invalidateCaptionChannel?.(res?.reason||'relay_failed',msId)
     }
     return
   }
   const zh=await translateCaptionText(merged.text,lang,ep,videoEl,vEp)
   if(ep!==captionEpoch||vEp!==getVEp(videoEl)||document.hidden||voiceHeldAt===location.href||Date.now()-voiceAt<6500)return
   if(zh&&zh!==merged.text){
     recordCaptionLatency(performance.now()-arrivedAt)
     lastDirectCaptionVideo=videoEl||null
     caption({text:zh,original:merged.text,utteranceKey:uKey,isPreview:merged.isIncrementalUpdate})
   }
 }finally{
   if(inflightTok){
     const s=inFlightCaptionVideos.get(videoEl)
     if(s){s.delete(inflightTok);if(!s.size)inFlightCaptionVideos.delete(videoEl)}
   }
 }
}

function bindVideoTextTracks(video){
 if(!video?.textTracks)return
 const hookTrack=track=>{
   if(!track||observedTracks.has(track))return
   observedTracks.add(track)
   track.addEventListener?.('cuechange',()=>{
     if((track.mode!=='showing'&&track.mode!=='hidden')||!['captions','subtitles',undefined,''].includes(track.kind))return
     const lang=(track.language||'').split('-')[0].toLowerCase()
     if(lang==='zh')return
     const picked=pickNativeTrack(video)
     if(picked&&picked!==track)return
     const active=[...(track.activeCues||[])]
     if(!active.length)return
     const txt=active.map(c=>(c.text||'').trim()).filter(Boolean).join(' ').trim()
     if(txt){
       captionSourceSm.update({hasNative:true,hasDom:false})
       emitCaptionLine(txt,lang,cueKeyOf(active[0],lang),video).catch(()=>{})
       prefetchUpcomingCues(track,video)
     }
   })
 }
 for(const t of [...video.textTracks])hookTrack(t)
 video.textTracks.addEventListener?.('addtrack',e=>{if(e?.track)hookTrack(e.track)})
 video.textTracks.addEventListener?.('change',()=>{
   for(const t of [...video.textTracks])hookTrack(t)
 })
}

function readVisibleDomCaptions(){
 return getVisibleDomCaptionEntries().text
}
function getVisibleDomCaptionEntries(){
 const nodes=queryAllDeep(DOM_CAPTION_SELECTOR)
 const visible=[]
 for(const el of nodes){
   if(el.closest('[data-dragon]'))continue
   if(!el.closest(EXPLICIT_CAPTION_SELECTOR)&&!isPlayerCaptionElement(el))continue
   const r=el.getBoundingClientRect()
   if(r.width<6||r.height<6)continue
   const cs=getComputedStyle(el)
   if(cs.display==='none'||cs.visibility==='hidden'||parseFloat(cs.opacity||'1')<0.05)continue
   const t=(el.textContent||'').trim()
   if(t)visible.push({el,text:t})
 }
 // 仅保留最内层有效字幕节点，并对相邻完全相同片段去重
 const parts=[],visNodes=[]
 for(let i=0;i<visible.length;i++){
   const cur=visible[i]
   const hasChildMatch=visible.some((other,j)=>j!==i&&cur.el.contains?.(other.el))
   if(hasChildMatch)continue
   if(parts.length&&parts[parts.length-1]===cur.text)continue
   parts.push(cur.text)
   visNodes.push(cur.el)
 }
 return {nodes:visNodes,text:parts.join(' ').trim()}
}

const streamTargets=new Map()
function updateStreamPreview(traceId,partialVal){
 const tgt=streamTargets.get(traceId)
 if(!tgt||!tgt.el?.isConnected)return
 let txt=String(partialVal||'').trim()
 if(!txt||!/[\u3400-\u9fff]/.test(txt))return
 if(tgt.phMap?.length)for(const p of tgt.phMap)txt=txt.replace(p.ph,()=>p.tok)
 if(!tgt.record.streamEl){
   const s=document.createElement('span')
   s.dataset.dragon='';s.dataset.dragonStream='1';s.lang='zh-Hans';s.dir='ltr'
   s.style.cssText='display:block;margin-top:.45em;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;color:inherit;opacity:.9'
   tgt.record.streamEl=s;tgt.el.append(s)
 }
 tgt.record.streamEl.textContent=txt
}
function clearStreamPreview(traceId,record){
 streamTargets.delete(traceId)
 if(record?.streamEl){record.streamEl.remove();record.streamEl=null}
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
 if(m.op==='liveStreamPartial'&&m.traceId&&m.value){updateStreamPreview(m.traceId,m.value);return}
 if(m.op==='holdVoice')voiceHeldAt=m.hold?location.href:null
 if(m.op==='desktop'&&window===top){
   // W13-02 / W14-03: reject explicit invalid/partial arbitration pairs; never allow unauthenticated or mismatched desktop clear to wipe another winner.
   const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
   const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
   const tok=parsePosIntToken(m.arbToken)
   const inst=(typeof m.arbInstanceId==='string')?m.arbInstanceId.trim():''
   if(hasTok&&tok<=0)return
   if(hasInst&&!inst)return
   if((tok>0)!==!!inst)return
   const deskVs=typeof m.voiceSessionId==='string'?m.voiceSessionId.trim():''
   const hasDesktopId=!!(tok>0||(typeof m.mediaSessionId==='string'&&m.mediaSessionId.trim())||deskVs)
   if(hasDesktopId){
     const deskOpts=deskVs?{requireVoiceSession:true}:undefined
     if(matchesRevokeMeta(delayed,m,deskOpts)){delayed=null;dragReleaseSeq++}
     if(matchesRevokeMeta(pendingDragVerifyMeta,m,deskOpts)){pendingDragVerifyMeta=null;dragReleaseSeq++}
     if(matchesRevokeMeta(activeSubtitleMeta,m,deskOpts)){
       const hasOtherPending=!!(dragging||delayed||pendingDragVerifyMeta)
       if(!hasOtherPending)dragReleaseSeq++
       voiceAt=Date.now();caption({_preservePending:hasOtherPending})
     }
   }else if(!dragging&&!delayed&&!pendingDragVerifyMeta&&!activeSubtitleMeta){
     voiceAt=Date.now();caption({})
   }
 }
 if(m.op==='check'&&window===top)reply({ready:true})
 if(m.op==='appearance'){cfg=m.cfg;place()}
 if(m.op==='apply'){apply(m.cfg);place()}
 if(m.op==='retranslate'){apply(cfg);place()}
 if(m.op==='preview')caption({notice:true,text:'拖动字幕，放到你喜欢的位置',original:'Drag to reposition'})
 if(m.op==='captionChannelPing'&&window===top){reply?.({ok:true,topReady:!document.hidden});return}
 if(m.op==='subtitle'&&window===top){
   const hasProtectedState=!!(activeSubtitleMeta||dragging||delayed||pendingDragVerifyMeta)
   if(m.voiceStop!==true&&!m.text&&m.viewDismiss===true){
     const hasInstProp=Object.prototype.hasOwnProperty.call(m,'viewInstanceId')&&m.viewInstanceId!==undefined&&m.viewInstanceId!==null
     const incomingInst=parseValidViewInstanceId(m.viewInstanceId)
     if(hasInstProp&&!incomingInst){
       reply?.({ok:true,displayed:false,deferred:false,reason:'stale_view_dismiss'})
       return
     }
     if(incomingInst&&retiredViewInstances.has(incomingInst)){
       reply?.({ok:true,displayed:false,deferred:false,reason:'stale_view_dismiss'})
       return
     }
     const isNewWorkerInstance=!!(incomingInst&&activeViewInstanceId&&incomingInst!==activeViewInstanceId)
     const latestEpoch=maxProtectedViewEpoch()
     const msgEpoch=parseValidViewEpoch(m.viewEpoch)
     if(msgEpoch<0){
       if(!isNewWorkerInstance&&(hasProtectedState||latestEpoch>=0)){
         reply?.({ok:true,displayed:false,deferred:false,reason:'stale_view_dismiss'})
         return
       }
     }else if(!isNewWorkerInstance&&latestEpoch>=0&&msgEpoch<latestEpoch){
       reply?.({ok:true,displayed:false,deferred:false,reason:'stale_view_dismiss'})
       return
     }
     // W17-05 / W22-03: authorized viewDismiss atomically cancels active drag, pending delayed cue, and in-flight verification so pointerup/late verify cannot resurrect dismissed captions.
     if(incomingInst&&(!activeViewInstanceId||isNewWorkerInstance)){
       adoptViewInstance(incomingInst,msgEpoch)
     }else if(msgEpoch>activeViewEpoch){
       activeViewEpoch=msgEpoch
     }
     if(dragging){
       const dragPid=dragging.pointerId
       dragging=null
       if(layer){
         layer.style.cursor=cfg.locked?'default':'grab'
         if(dragPid!==undefined){try{layer.releasePointerCapture?.(dragPid)}catch{}}
       }
     }
     delayed=null
     pendingDragVerifyMeta=null
     dragReleaseSeq++
     const res=caption({text:''})
     voiceAt=0
     reply?.({ok:true,displayed:!!res?.displayed,deferred:false,reason:res?.reason||'cleared'})
     return
   }else if(m.voiceStop!==true&&!m.text&&!m.forceClear&&hasProtectedState){
     const hasPlainTok=parsePosIntToken(m.arbToken)>0
     const plainInst=(typeof m.arbInstanceId==='string')?m.arbInstanceId.trim():''
     const plainVs=(typeof m.voiceSessionId==='string')?m.voiceSessionId.trim():''
     const plainMs=(typeof m.mediaSessionId==='string')?m.mediaSessionId.trim():''
     if(!hasPlainTok&&!plainInst&&!plainVs&&!plainMs){
       reply?.({ok:true,displayed:false,deferred:false,reason:'stale_empty_subtitle'})
       return
     }
     const plainOpts=plainVs?{requireVoiceSession:true}:undefined
     if(matchesRevokeMeta(delayed,m,plainOpts)){delayed=null;dragReleaseSeq++}
     if(matchesRevokeMeta(pendingDragVerifyMeta,m,plainOpts)){pendingDragVerifyMeta=null;dragReleaseSeq++}
     if(activeSubtitleMeta&&!matchesRevokeMeta(activeSubtitleMeta,m,plainOpts)){
       reply?.({ok:true,displayed:false,deferred:false,reason:'stale_empty_subtitle'})
       return
     }
     const hasOtherPending=!!(dragging||delayed||pendingDragVerifyMeta)
     if(!hasOtherPending)dragReleaseSeq++
     const res=caption({_preservePending:hasOtherPending})
     if(!hasOtherPending)voiceAt=0
     reply?.({ok:true,displayed:!!res?.displayed,deferred:!!res?.deferred,reason:res?.reason||'cleared'})
     return
   }
   if(m.voiceStop===true){
     // W14-03 / W15-04: guard late voice stop clear/error messages against wiping or overwriting a newer active/dragged/verifying winner
     // or a different voiceSessionId sharing the same arbitration pair.
     const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
     const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
     const tok=parsePosIntToken(m.arbToken)
     const inst=(typeof m.arbInstanceId==='string')?m.arbInstanceId.trim():''
     if((hasTok&&tok<=0)||(hasInst&&!inst)||((tok>0)!==!!inst)){
       reply?.({ok:true,displayed:false,deferred:false,reason:'invalid_voice_stop'})
       return
     }
     const hasStopId=!!(tok>0||(typeof m.mediaSessionId==='string'&&m.mediaSessionId.trim())||(typeof m.voiceSessionId==='string'&&m.voiceSessionId.trim()))
     if(hasProtectedState){
       if(!hasStopId){
         reply?.({ok:true,displayed:false,deferred:false,reason:'stale_voice_stop'})
         return
       }
       const stopOpts={requireVoiceSession:true}
       if(m.text){
         if(activeSubtitleMeta&&!matchesRevokeMeta(activeSubtitleMeta,m,stopOpts)){
           reply?.({ok:true,displayed:false,deferred:false,reason:'stale_voice_stop'})
           return
         }
         if(delayed&&!matchesRevokeMeta(delayed,m,stopOpts)){
           reply?.({ok:true,displayed:false,deferred:false,reason:'stale_voice_stop'})
           return
         }
         if(pendingDragVerifyMeta&&!matchesRevokeMeta(pendingDragVerifyMeta,m,stopOpts)){
           reply?.({ok:true,displayed:false,deferred:false,reason:'stale_voice_stop'})
           return
         }
       }else{
         if(matchesRevokeMeta(delayed,m,stopOpts)){delayed=null;dragReleaseSeq++}
         if(matchesRevokeMeta(pendingDragVerifyMeta,m,stopOpts)){pendingDragVerifyMeta=null;dragReleaseSeq++}
         if(activeSubtitleMeta&&!matchesRevokeMeta(activeSubtitleMeta,m,stopOpts)){
           reply?.({ok:true,displayed:false,deferred:false,reason:'stale_voice_stop'})
           return
         }
         const hasOtherPending=!!(dragging||delayed||pendingDragVerifyMeta)
         if(!hasOtherPending)dragReleaseSeq++
         const res=caption({_preservePending:hasOtherPending})
         if(!hasOtherPending)voiceAt=0
         reply?.({ok:true,displayed:!!res?.displayed,deferred:!!res?.deferred,reason:res?.reason||'cleared'})
         return
       }
     }
   }
   const res=caption(m)
   const isVoiceCue=!!(!m.notice&&(m.voiceSessionId||m.mediaSessionId||m.arbToken||m.utteranceKey||m.fromVoice===true))
   if(res?.displayed){
     if(isVoiceCue)voiceAt=Date.now()
     const dispEp=parseValidViewEpoch(m.viewEpoch)
     if(dispEp>activeViewEpoch)activeViewEpoch=dispEp
   }else if(!m.text)voiceAt=0
   reply?.({ok:true,displayed:!!res?.displayed,deferred:!!res?.deferred,reason:res?.reason||'unconfirmed'})
   return
 }
 if(m.op==='subtitleRevoke'&&window===top){
   // P3-02: reject explicitly provided invalid arbToken or blank arbInstanceId instead of downgrading to full-session revoke.
   const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
   const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
   const tok=parsePosIntToken(m.arbToken)
   if(hasTok&&tok<=0)return
   if(hasInst&&(typeof m.arbInstanceId!=='string'||!m.arbInstanceId.trim()))return
   if(tok>0){
     rememberRevokedArbToken(tok,m.arbInstanceId)
   }else if(m.mediaSessionId&&!hasTokenBearingMetaForMedia(m.mediaSessionId)){
     rememberRevokedSession(m.mediaSessionId)
   }
   if(matchesRevokeMeta(delayed,m)){delayed=null;dragReleaseSeq++}
   let revokedPendingVerify=false
   if(matchesRevokeMeta(pendingDragVerifyMeta,m)){pendingDragVerifyMeta=null;dragReleaseSeq++;revokedPendingVerify=true}
   if(matchesRevokeMeta(activeSubtitleMeta,m)){
     // W11-03: revoking the currently displayed winner must NEVER wipe a different winner's drag-deferred or verifying caption.
     const hasOtherPending=!!(dragging||delayed||pendingDragVerifyMeta)
     if(!hasOtherPending)dragReleaseSeq++
     caption({_preservePending:hasOtherPending})
   }else if(revokedPendingVerify&&!dragging&&!delayed){
     if(!activeSubtitleMeta&&layer)caption({})
     else if(activeSubtitleMeta){clearTimeout(timer);timer=setTimeout(()=>caption({}),6200)}
   }
   return
 }
 if(m.op==='mediaSessionReset'){
   const localMsId=globalThis.__dragonAutoHelpers?.getMediaSessionId?.()||''
   if(window===top&&m.mediaSessionId){
     const hasTok=Object.prototype.hasOwnProperty.call(m,'arbToken')&&m.arbToken!==undefined
     const hasInst=Object.prototype.hasOwnProperty.call(m,'arbInstanceId')&&m.arbInstanceId!==undefined
     const tok=parsePosIntToken(m.arbToken)
     const inst=(typeof m.arbInstanceId==='string')?m.arbInstanceId.trim():''
     if((hasTok&&tok<=0)||(hasInst&&!inst)||((tok>0)!==!!inst))return
     if(tok>0){
       rememberRevokedArbToken(tok,inst)
     }else if(!hasTokenBearingMetaForMedia(m.mediaSessionId)){
       rememberRevokedSession(m.mediaSessionId)
     }
     if(matchesRevokeMeta(delayed,m)){delayed=null;dragReleaseSeq++}
     if(matchesRevokeMeta(pendingDragVerifyMeta,m)){pendingDragVerifyMeta=null;dragReleaseSeq++}
     invalidateCaptionPrefetch()
     if(matchesRevokeMeta(activeSubtitleMeta,m)){
       const hasOtherPending=!!(dragging||delayed||pendingDragVerifyMeta)
       if(!hasOtherPending)dragReleaseSeq++
       caption({_preservePending:hasOtherPending})
     }else if(!activeSubtitleMeta&&!dragging&&!delayed&&!pendingDragVerifyMeta){
       caption({})
     }
     return
   }
   if(window===top||!m.mediaSessionId||m.mediaSessionId===localMsId){
     invalidateCaptionPrefetch()
     if(window===top){delayed=null;pendingDragVerifyMeta=null;dragReleaseSeq++;caption({})}
   }
 }
})
// Alt 悬停瞬视原文（单语模式零布局抖动）
let altPeekNode=null,altHoverEl=null
function restoreAltPeek(){
 if(altPeekNode){
   const r=original.get(altPeekNode)
   if(r&&altPeekNode.isConnected)altPeekNode.data=r.shown
   altPeekNode=null
 }
}
function tryAltPeek(ev){
 if(cfg.dual||!ev?.altKey){restoreAltPeek();return}
 const target=ev.target||altHoverEl
 if(!target||target.closest?.('[data-dragon]')){restoreAltPeek();return}
 const walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT)
 while(walker.nextNode()){
   const tn=walker.currentNode
   const rec=original.get(tn)
   if(rec&&rec.text&&rec.text!==rec.shown){
     if(altPeekNode&&altPeekNode!==tn)restoreAltPeek()
     tn.data=rec.text;altPeekNode=tn;return
   }
 }
}
document.addEventListener('pointerover',e=>{altHoverEl=e.target;if(e.altKey)tryAltPeek(e)},true)
document.addEventListener('pointerout',()=>{if(altPeekNode)restoreAltPeek()},true)
document.addEventListener('keydown',e=>{if(e.key==='Alt'&&altHoverEl)tryAltPeek({altKey:true,target:altHoverEl})},true)
document.addEventListener('keyup',e=>{if(e.key==='Alt')restoreAltPeek()},true)
globalThis.__dragonContentHelpers={formatReadableParagraphs,isWindowsOsContext,isDynamicCounterText,isNavCapsuleControl}
document.addEventListener('visibilitychange',()=>{
 invalidateCaptionPrefetch();voiceAt=0;if(window===top)caption({})
 if(window===top&&!document.hidden&&(cfg.page||cfg.chat)){retries.clear();scan(document.body);rescanVisiblePosts();pump()}
})
// P1-5: allow ALL frames (including cross-origin iframes) to detect local native/DOM captions and relay to Worker.
for(const ev of ['seeking','emptied','loadedmetadata']){
 document.addEventListener(ev,handleMediaEvent,true)
}
const onDomCaptionMut=()=>{
 if(voiceHeldAt===location.href||document.hidden||(window===top&&Date.now()-voiceAt<6500))return
 const entries=getVisibleDomCaptionEntries()
 const txt=entries.text
 const v=pickCaptionOwnerVideo(entries.nodes,window!==top)
 if(!v&&!pickCaptionOwnerVideo(entries.nodes,true))return
 const prevOwner=(typeof lastCaptionOwner!=='undefined')?lastCaptionOwner:null
 if(txt&&(txt!==lastCaptionText||prevOwner!==(v||null)))emitCaptionLine(txt,'','dom|'+txt,v).catch(()=>{})
}
const domCaptionObsSel=DOM_CAPTION_SELECTOR
try{
 captionDomObs=new MutationObserver(muts=>{
   let sawCaption=false
   for(const mu of muts){
     if(mu.addedNodes?.length){
       for(const n of mu.addedNodes){
         if(n?.nodeType===1){
           if((n.shadowRoot||(n.children?n.children.length>0:true))&&discoverOpenShadowRoots(n,domCaptionObsSel))sawCaption=true
           if(!sawCaption&&(n.matches?.(domCaptionObsSel)||n.querySelector?.(domCaptionObsSel)))sawCaption=true
         }
       }
     }
     if(!sawCaption){
       const el=mu.target.nodeType===3?mu.target.parentElement:mu.target
       if(el?.closest?.(domCaptionObsSel))sawCaption=true
     }
   }
   if(sawCaption)onDomCaptionMut()
 })
 if(document.documentElement)captionDomObs.observe(document.documentElement,{childList:true,subtree:true,characterData:true})
 for(const sr of collectOpenShadowRoots(true))observeCaptionRoot(sr)
}catch{}
setInterval(()=>{
 if(voiceHeldAt===location.href||document.hidden||(window===top&&Date.now()-voiceAt<6500))return
 const playing=queryAllDeep('video').filter(v=>!v.paused&&!v.ended&&v.clientWidth>180)
 if(!playing.length){lastCaptionText='';captionSourceSm.reset();return}
 for(const pv of playing)bindVideoTextTracks(pv)
 const nativeVid=playing.find(v=>pickNativeTrack(v)?.activeCues?.length)
 const entries=nativeVid?null:getVisibleDomCaptionEntries()
 const video=nativeVid||pickCaptionOwnerVideo(entries.nodes,true)
 if(!video){lastCaptionText='';captionSourceSm.reset();return}
 const track=pickNativeTrack(video)
 if(track&&track.activeCues?.length){
   captionSourceSm.update({hasNative:true,hasDom:false})
   const txt=[...track.activeCues].map(c=>(c.text||'').trim()).filter(Boolean).join(' ').trim()
   if(txt){emitCaptionLine(txt,(track.language||'').split('-')[0].toLowerCase(),cueKeyOf(track.activeCues[0],track.language),video).catch(()=>{});if(window===top)prefetchUpcomingCues(track,video)}
 }else{
   const domTxt=entries.text
   const ownerVideo=pickCaptionOwnerVideo(entries.nodes,window!==top)
   const sm=captionSourceSm.update({hasNative:!!track,hasDom:!!domTxt,drmProtected:!!video.mediaKeys,muted:!!video.muted})
   if(sm.source==='dom_caption'&&domTxt)emitCaptionLine(domTxt,'','dom|'+domTxt,ownerVideo).catch(()=>{})
 }
},400)
async function initializePage(){
 for(const delay of [0,300,1200]){
   if(delay)await new Promise(r=>setTimeout(r,delay))
   if(version||!chrome.runtime?.id)return
   const prefs=await send({op:'prefs'}).catch(()=>null)
   if(prefs&&typeof prefs.page==='boolean'){if(!version)apply(prefs);return}
 }
}
initializePage()
})()



