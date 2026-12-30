(()=>{
if(globalThis.__dragonimages)return
globalThis.__dragonimages=true
let options={},observer,resizeObs,changes,revision=0,active=0
let lastScrollY=typeof scrollY==='number'?scrollY:0,lastScrollTs=0,scrollingFast=false,scrollSettleTimer=null
const FAST_SCROLL_PX_PER_MS=1.2
const SCROLL_SETTLE_DELAY_MS=160
const queue=new Map()
const viewportMeta=new Map()
function onScrollVelocity(){
 if(!options.images)return
 const now=performance.now()
 const y=typeof scrollY==='number'?scrollY:0
 const dt=lastScrollTs?Math.max(1,now-lastScrollTs):16
 const vel=Math.abs(y-lastScrollY)/dt
 lastScrollY=y;lastScrollTs=now
 if(vel>=FAST_SCROLL_PX_PER_MS){
   scrollingFast=true
   if(scrollSettleTimer)clearTimeout(scrollSettleTimer)
   scrollSettleTimer=setTimeout(()=>{
     scrollSettleTimer=null
     scrollingFast=false
     pump()
   },SCROLL_SETTLE_DELAY_MS)
 }
}
addEventListener('scroll',onScrollVelocity,{passive:true})
function srcType(url){
 if(!url)return 'none'
 if(url.startsWith('data:'))return 'data'
 try{const u=new URL(url,location.href);return (u.hostname==='127.0.0.1'||u.hostname==='localhost'||u.protocol==='file:')?'local':'network'}catch{return 'network'}
}
function rejectReasonFor(img){
 const r=img.getBoundingClientRect()
 if(!img.complete||!img.naturalWidth)return 'not_loaded'
 if(r.width<144||r.height<58)return `css_too_small:${Math.round(r.width)}x${Math.round(r.height)}`
 if(img.naturalWidth<220||img.naturalHeight<85)return `nat_too_small:${img.naturalWidth}x${img.naturalHeight}`
 if(img.closest('button,[role=button][aria-haspopup],.avatar,[class*=avatar i],[class*=emoji i],[class*=badge i],[data-testid*=avatar i],[data-dragon]')||/\b(avatar|badge|favicon|emoji|icon|emote)\b/i.test(img.className+' '+img.alt))return 'ui_protected'
 return null
}
function writeTelemetry(img,patch){
 let prev={}
 try{if(img.dataset.dragonTelemetry)prev=JSON.parse(img.dataset.dragonTelemetry)}catch{}
 const next={...prev,...patch}
 img.dataset.dragonTelemetry=JSON.stringify(next)
 return next
}
function pickNextFromQueue(){
 let bestImg=null,bestItem=null,bestScore=-1
 for(const [img,item] of queue.entries()){
   if(!img.isConnected||item.rev!==revision){queue.delete(img);continue}
   const r=img.getBoundingClientRect()
   const vw=Math.max(0,Math.min(r.right,innerWidth)-Math.max(r.left,0))
   const vh=Math.max(0,Math.min(r.bottom,innerHeight)-Math.max(r.top,0))
   const visArea=vw*vh
   if(visArea<=0){queue.delete(img);continue}
   const fullArea=Math.max(1,r.width*r.height)
   const ratio=visArea/fullArea
   // Prefer clearly visible large images ahead of barely peeking offscreen thumbnails
   const score=(ratio>=0.25?1e8:0)+ratio*Math.min(visArea,1200*900)
   if(score>bestScore){bestScore=score;bestImg=img;bestItem=item}
 }
 if(bestImg)queue.delete(bestImg)
 return bestImg?[bestImg,bestItem]:null
}
function pump(){
 if(document.hidden||scrollingFast)return
 while(active<2&&queue.size){
   const picked=pickNextFromQueue()
   if(!picked)break
   const [img,item]=picked
   active++
   process(img,item.rev,item.enteredAt).catch(()=>{}).finally(()=>{active--;pump()})
 }
}
const tracked=new Map(),trackedByJob=new Map()
function releaseEntry(img,entry,removeCss=false){
 if(!entry)return
 if(trackedByJob.get(entry.traceId)?.entry===entry)trackedByJob.delete(entry.traceId)
 if(tracked.get(img)===entry){
   tracked.delete(img)
   if(removeCss)entry.remove()
 }
}
async function paintOverlay(img,entry,rev,key,overlayUrl){
 if(!overlayUrl||!overlayUrl.startsWith('data:image/svg+xml;charset=utf-8,'))return false
 if(!eligible(img)||rev!==revision||tracked.get(img)!==entry||!img.isConnected||(img.currentSrc||img.src)!==key)return false
 const decoded=new Image()
 decoded.src=overlayUrl
 await decoded.decode()
 if(!decoded.naturalWidth||rev!==revision||tracked.get(img)!==entry||!img.isConnected||(img.currentSrc||img.src)!==key)return false
 img.style.setProperty('content','url("'+overlayUrl+'")','important')
 entry.css=img.style.getPropertyValue('content')
 return true
}
function ensurePickStyle(){
 if(document.querySelector('style[data-dragon="images-ui-style"]'))return
 const st=document.createElement('style')
 st.dataset.dragon='images-ui-style'
 st.textContent=`
[data-dragon="ocr-card"] button:hover{background:rgba(255,255,255,0.10)!important;color:#F2F4F8!important}
[data-dragon="ocr-card"] button:active{transform:scale(0.95)!important}
[data-dragon="ocr-card"] ::-webkit-scrollbar{width:6px}
[data-dragon="ocr-card"] ::-webkit-scrollbar-thumb{background:rgba(255,255,255,0.16);border-radius:3px}
@keyframes lp-shimmer{0%{opacity:.45}50%{opacity:.9}100%{opacity:.45}}
@media(prefers-reduced-motion:reduce){
 [data-dragon="ocr-card"],[data-dragon="ocr-card"] button,[data-dragon="ocr-hint"]{transition-duration:1ms!important;animation:none!important}
}
`
 ;(document.head||document.documentElement)?.append(st)
}
function box(titleText='灵译 · 框选译文'){
 ensurePickStyle()
 const node=document.createElement('div');node.dataset.dragon='ocr-card';node.translate=false
 node.style.cssText=[
   'all:initial',
   'display:flex!important',
   'flex-direction:column',
   'box-sizing:border-box',
   'max-width:100%',
   'margin:10px auto',
   'color:#F2F4F8',
   'background:rgba(22,25,31,0.92)',
   'backdrop-filter:blur(20px) saturate(180%)',
   '-webkit-backdrop-filter:blur(20px) saturate(180%)',
   'border:1px solid rgba(255,255,255,0.14)',
   'border-radius:12px',
   'box-shadow:inset 0 1px 0 rgba(255,255,255,0.09),0 24px 54px -14px rgba(0,0,0,0.68)',
   'font:13.5px/1.6 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif',
   '-webkit-font-smoothing:antialiased',
   'overflow:hidden'
 ].join(';')
 const head=document.createElement('div')
 head.style.cssText='display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 11px 9px 14px;border-bottom:1px solid rgba(255,255,255,0.08);flex:none'
 const titleWrap=document.createElement('div')
 titleWrap.style.cssText='display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:600;color:#D0D4DC;letter-spacing:-0.01em'
 const dot=document.createElement('span')
 dot.style.cssText='width:6px;height:6px;border-radius:50%;background:#34D399;box-shadow:0 0 6px rgba(52,211,153,0.6);flex:none'
 const title=document.createElement('span')
 title.textContent=titleText
 titleWrap.append(dot,title)
 const actions=document.createElement('div')
 actions.style.cssText='display:inline-flex;align-items:center;gap:6px;flex:none'
 const toggleBtn=document.createElement('button')
 toggleBtn.type='button';toggleBtn.dataset.part='toggle';toggleBtn.textContent='原文';toggleBtn.hidden=true
 toggleBtn.style.cssText='all:unset;cursor:pointer;display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:6px;border:1px solid rgba(255,255,255,0.10);background:rgba(255,255,255,0.06);color:#9AA2B1;font:550 11.5px/1 -apple-system,"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;transition:background-color 140ms ease,color 140ms ease,transform 120ms cubic-bezier(0.23,1,0.32,1)'
 const copyBtn=document.createElement('button')
 copyBtn.type='button';copyBtn.dataset.part='copy';copyBtn.textContent='复制'
 copyBtn.style.cssText='all:unset;cursor:pointer;display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:6px;border:1px solid rgba(255,255,255,0.10);background:rgba(255,255,255,0.06);color:#F2F4F8;font:550 11.5px/1 -apple-system,"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;transition:background-color 140ms ease,color 140ms ease,transform 120ms cubic-bezier(0.23,1,0.32,1)'
 const closeBtn=document.createElement('button')
 closeBtn.type='button';closeBtn.dataset.part='close';closeBtn.setAttribute('aria-label','关闭译文浮窗');closeBtn.title='关闭 (Esc)'
 closeBtn.style.cssText='all:unset;cursor:pointer;display:grid;place-items:center;width:24px;height:24px;border-radius:6px;color:#9AA2B1;transition:background-color 140ms ease,color 140ms ease,transform 120ms cubic-bezier(0.23,1,0.32,1)'
 const xSvg=document.createElementNS('http://www.w3.org/2000/svg','svg')
 xSvg.setAttribute('viewBox','0 0 16 16');xSvg.setAttribute('width','13');xSvg.setAttribute('height','13')
 xSvg.style.cssText='fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round'
 const xPath=document.createElementNS('http://www.w3.org/2000/svg','path')
 xPath.setAttribute('d','M4 4l8 8M12 4l-8 8');xSvg.append(xPath);closeBtn.append(xSvg)
 actions.append(toggleBtn,copyBtn,closeBtn)
 head.append(titleWrap,actions)
 const body=document.createElement('div')
 body.dataset.part='body'
 body.style.cssText='padding:12px 14px 14px;text-align:left;white-space:pre-wrap;overflow-wrap:anywhere;color:#F2F4F8;font:14px/1.68 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow:auto;max-height:52vh'
 node.append(head,body)
 node._body=body;node._copy=copyBtn;node._close=closeBtn;node._toggle=toggleBtn;node._dot=dot
 return node
}
function draw(img){
 const c=document.createElement('canvas'),ratio=Math.min(1,1024/Math.max(img.naturalWidth,img.naturalHeight))
 c.width=Math.max(1,Math.round(img.naturalWidth*ratio));c.height=Math.max(1,Math.round(img.naturalHeight*ratio))
 const ctx=c.getContext('2d');ctx.fillStyle='#ffffff';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(img,0,0,c.width,c.height)
 return c.toDataURL('image/jpeg',0.82)
}
function eligible(img){
 const r=img.getBoundingClientRect()
 if(r.width<144||r.height<58||img.naturalWidth<220||img.naturalHeight<85)return false
 return !img.closest('button,[role=button][aria-haspopup],.avatar,[class*=avatar i],[class*=emoji i],[class*=badge i],[data-testid*=avatar i],[data-dragon]')&&!/\b(avatar|badge|favicon|emoji|icon|emote)\b/i.test(img.className+' '+img.alt)
}
function pickBestSrc(img){
 if(img.srcset){
   try{
     const cands=img.srcset.split(',').map(s=>s.trim().split(/\s+/)).map(([u,d])=>{
       const val=d?.endsWith('w')?parseInt(d,10):d?.endsWith('x')?parseFloat(d)*Math.max(300,img.clientWidth||300):0
       return {u,val}
     }).filter(c=>c.u&&c.val>0).sort((a,b)=>a.val-b.val)
     const good=cands.find(c=>c.val>=Math.max(img.naturalWidth||0,img.clientWidth||0)*1.5&&c.val<=2100)||cands.filter(c=>c.val<=2100).at(-1)
     if(good?.u)return new URL(good.u,location.href).href
   }catch{}
 }
 return img.currentSrc||img.src
}
async function process(img,rev,viewportEnteredAt){
 if(!img.isConnected||rev!==revision||!options.images)return
 const key=img.currentSrc||img.src
 const bestSrc=pickBestSrc(img)
 if(tracked.get(img)?.key===key)return
 tracked.get(img)?.remove()
 tracked.delete(img)
 const rr=rejectReasonFor(img)
 const rect0=img.getBoundingClientRect()
 const vp=viewportMeta.get(img)||{}
 const tEnter=typeof viewportEnteredAt==='number'?viewportEnteredAt:(vp.enteredAt??performance.now())
 writeTelemetry(img,{
   viewportEnteredAt:Math.round(tEnter),
   resourceReadyAt:vp.readyAt!=null?Math.round(vp.readyAt):(img.complete?Math.round(performance.now()):null),
   eligible:!rr,
   rejectReason:rr,
   cssW:Math.round(rect0.width),cssH:Math.round(rect0.height),
   natW:img.naturalWidth,natH:img.naturalHeight,
   intersectRatio:vp.ratio!=null?Number(vp.ratio.toFixed(3)):null,
   sourceType:srcType(key),
 })
 if(!key||rr)return
 const prev=img.style.getPropertyValue('content'),priority=img.style.getPropertyPriority('content')
 const tStart=performance.now()
 const entry={key,rev,traceId:'img-'+Math.random().toString(36).slice(2,10),state:'loading',viewportEnteredAt:tEnter,firstPaintAt:null,finalPaintAt:null,startedAt:tStart,remove(){
   trackedByJob.delete(entry.traceId)
   if(typeof chrome!=='undefined'&&chrome.runtime?.sendMessage){
     chrome.runtime.sendMessage({op:'cancelOcr',regionKey:'img:'+entry.traceId}).catch(()=>{})
     chrome.runtime.sendMessage({op:'cancelLive',traceId:entry.traceId}).catch(()=>{})
   }
   if(entry.css&&img.style.getPropertyValue('content')===entry.css){
     if(prev)img.style.setProperty('content',prev,priority)
     else img.style.removeProperty('content')
   }
 }}
 tracked.set(img,entry)
 trackedByJob.set(entry.traceId,{img,entry,rev,key})
 writeTelemetry(img,{enqueuedAt:vp.enqueuedAt!=null?Math.round(vp.enqueuedAt):Math.round(tStart),startedAt:Math.round(tStart),queueWaitMs:Math.max(0,Math.round(tStart-(vp.enqueuedAt??tEnter)))})
 try{
   let data
   try{
     if(bestSrc&&bestSrc!==key){
       const hi=new Image();hi.crossOrigin='anonymous';hi.referrerPolicy='no-referrer';hi.src=bestSrc
       await hi.decode();data=draw(hi)
     }else data=draw(img)
   }catch{
     const copy=new Image();copy.crossOrigin='anonymous';copy.referrerPolicy='no-referrer';copy.src=key
     await copy.decode();data=draw(copy)
   }
   const isStillVisible=()=>{
     if(!img.isConnected||rev!==revision||tracked.get(img)!==entry)return false
     const vr=img.getBoundingClientRect()
     return Math.min(vr.right,innerWidth)>Math.max(vr.left,0)&&Math.min(vr.bottom,innerHeight)>Math.max(vr.top,0)
   }
   if(!isStillVisible()){entry.state='offscreen';releaseEntry(img,entry,true);return}
   const read=()=>chrome.runtime.sendMessage({op:'image',data,code:options.ocrLang,jobId:entry.traceId})
   let r=await read().catch(()=>null)
   if(!r||/receiving end|connection|port closed/i.test(r.error||'')){
     await new Promise(resolve=>setTimeout(resolve,250))
     if(!isStillVisible()){entry.state='offscreen';releaseEntry(img,entry,true);return}
     r=await read().catch(()=>null)
   }
   if(!r?.overlay){
     writeTelemetry(img,{finalDoneAt:Math.round(performance.now()),outcome:'no_overlay_empty_or_skipped',...(r?.telemetry||{})})
     if(!r||r.cancelled||r.error){entry.state=r?.cancelled?'cancelled':'failed';releaseEntry(img,entry,true)}
     else entry.state='empty'
     return
   }
   const painted=await paintOverlay(img,entry,rev,key,r.overlay)
   if(painted){
     entry.state='painted'
     entry.finalPaintAt=performance.now()
     if(entry.firstPaintAt===null)entry.firstPaintAt=entry.finalPaintAt
     const firstFromVp=Math.round(entry.firstPaintAt-entry.viewportEnteredAt)
     const finalFromVp=Math.round(entry.finalPaintAt-entry.viewportEnteredAt)
     img.dataset.dragonFirstMs=String(firstFromVp)
     img.dataset.dragonFinalMs=String(finalFromVp)
     img.dataset.dragonProgressive=r.progressivePushed?'1':'0'
     writeTelemetry(img,{
       outcome:'painted',
       firstReadableAt:Math.round(entry.firstPaintAt),
       finalDoneAt:Math.round(entry.finalPaintAt),
       firstFromViewportMs:firstFromVp,
       totalFromViewportMs:finalFromVp,
       fromProcessStartMs:Math.round(entry.finalPaintAt-entry.startedAt),
       progressivePushed:!!r.progressivePushed,
       ...(r.telemetry||{}),
     })
   }else{
     entry.state='cancelled'
     releaseEntry(img,entry,true)
   }
 }catch{releaseEntry(img,entry,false)}
}
let warmAt=0
function watch(img){
 if(Date.now()-warmAt>60000&&!document.hidden&&eligible(img)){
   const r=img.getBoundingClientRect()
   if(r.top<innerHeight+300&&r.bottom>0){
     warmAt=Date.now()
     chrome.runtime.sendMessage({op:'warmImage'}).catch(()=>{})
   }
 }
 observer.observe(img)
 resizeObs?.observe(img)
}
// Remove only stale LingoPulse/Dragon output left by an extension reload.
for(const n of document.querySelectorAll('div[data-dragon]')){
 if(n.previousElementSibling?.matches('img,a:has(img),picture')&&/^(识别失败|(?:灵译|龙译) · 正在识别图片…)$/.test(n.textContent.trim())&&n.style.whiteSpace==='pre-wrap')n.remove()
}
document.addEventListener('load',e=>{
 const img=e.target
 if(options.images&&img.nodeName==='IMG'&&tracked.get(img)?.key!==(img.currentSrc||img.src)){
   observer.unobserve(img);watch(img)
 }
},true)
function apply(cfg){
 if(options.images===cfg.images&&options.ocrLang===cfg.ocrLang)return
 options=cfg;revision++
 observer?.disconnect();resizeObs?.disconnect();changes?.disconnect()
 if(scrollSettleTimer){clearTimeout(scrollSettleTimer);scrollSettleTimer=null}
 scrollingFast=false
 for(const item of tracked.values())item.remove()
 tracked.clear();queue.clear();viewportMeta.clear()
 if(!cfg.images)return
   observer=new IntersectionObserver(entries=>{
   if(document.hidden)return
   const now=performance.now()
   for(const e of entries){
     const img=e.target
     if(e.isIntersecting){
       const prev=viewportMeta.get(img)
       const enteredAt=prev?.enteredAt??now
       const readyAt=img.complete&&img.naturalWidth?(prev?.readyAt??now):null
       viewportMeta.set(img,{enteredAt,readyAt,enqueuedAt:now,ratio:e.intersectionRatio})
       queue.set(img,{rev:revision,enteredAt,ratio:e.intersectionRatio})
     }else{
       queue.delete(img)
       const prev=viewportMeta.get(img)
       if(prev)prev.ratio=0
       // Round-11: abort unfinished Stage-2 / OCR / MT for offscreen images immediately AND release tracking so scroll-back retries!
       const activeEntry=tracked.get(img)
       if(activeEntry&&activeEntry.finalPaintAt===null&&activeEntry.state!=='empty'&&globalThis.dragonLabFlag?.('cancelOffscreen')!==false){
         activeEntry.state='cancelled'
         chrome.runtime.sendMessage({op:'cancelImageJob',jobId:activeEntry.traceId}).catch(()=>{})
         chrome.runtime.sendMessage({op:'cancelOcr',regionKey:'img:'+activeEntry.traceId}).catch(()=>{})
         chrome.runtime.sendMessage({op:'cancelLive',traceId:activeEntry.traceId}).catch(()=>{})
         releaseEntry(img,activeEntry,true)
       }
     }
   }
   pump()
 },{threshold:[0,0.25,0.6,1]})
 // Round-9 P0-C: Re-evaluate thumbnails once zoomed/resized above eligible threshold (keeps avatar/icon guards!).
 resizeObs=typeof ResizeObserver==='function'?new ResizeObserver(entries=>{
   if(!options.images)return
   const now=performance.now()
   let added=false
   for(const e of entries){
     const img=e.target
     if(!img.isConnected||tracked.get(img)?.key===(img.currentSrc||img.src))continue
     const rr=rejectReasonFor(img)
     if(rr)continue
     const r=img.getBoundingClientRect()
     const vis=(Math.min(r.right,innerWidth)>Math.max(r.left,0))&&(Math.min(r.bottom,innerHeight)>Math.max(r.top,0))
     if(!vis)continue
     const prev=viewportMeta.get(img)
     const enteredAt=prev?.enteredAt??now
     viewportMeta.set(img,{enteredAt,readyAt:now,enqueuedAt:now,ratio:Math.min(1,(Math.max(0,Math.min(r.right,innerWidth)-Math.max(r.left,0))*Math.max(0,Math.min(r.bottom,innerHeight)-Math.max(r.top,0)))/Math.max(1,r.width*r.height))})
     queue.set(img,{rev:revision,enteredAt,ratio:viewportMeta.get(img).ratio})
     added=true
   }
   if(added)pump()
 }):null
 for(const img of document.images)watch(img)
 changes=new MutationObserver(list=>{
  for(const m of list){
   for(const n of m.type==='attributes'?[m.target]:m.addedNodes){
     if(n.nodeName==='IMG'){
       const item=tracked.get(n)
       if(item&&item.key!==(n.currentSrc||n.src)){item.remove();tracked.delete(n)}
       observer.unobserve(n);watch(n)
     }
     else if(n.nodeType===1)n.querySelectorAll('img').forEach(watch)
   }
  }
  for(const [img,item] of tracked)if(!img.isConnected){observer.unobserve(img);item.remove();tracked.delete(img)}
 })
 changes.observe(document.documentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['src','srcset']})
}
function pick(code){
 ensurePickStyle()
 const shade=document.createElement('div');shade.dataset.dragon='ocr-pick-shade'
 shade.style.cssText='all:initial;position:fixed!important;inset:0;z-index:2147483647;cursor:crosshair;touch-action:none;background:rgba(11,12,14,0.34);font:13px/1 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif'
 const hint=document.createElement('div');hint.dataset.dragon='ocr-hint'
 hint.style.cssText='position:fixed;top:18px;left:50%;transform:translateX(-50%);z-index:2;display:inline-flex;align-items:center;gap:8px;padding:7px 11px 7px 13px;border-radius:8px;background:rgba(18,20,23,0.82);backdrop-filter:blur(18px) saturate(180%);-webkit-backdrop-filter:blur(18px) saturate(180%);border:1px solid rgba(255,255,255,0.10);box-shadow:inset 0 1px 0 rgba(255,255,255,0.08),0 12px 30px -10px rgba(0,0,0,0.60);color:#F4F5F7;font-size:12.5px;font-weight:500;letter-spacing:-0.01em;pointer-events:none;white-space:nowrap'
 const hintDot=document.createElement('span')
 hintDot.style.cssText='width:6px;height:6px;border-radius:50%;background:#34D399;box-shadow:0 0 6px rgba(52,211,153,0.6);flex:none'
 const hintText=document.createElement('span');hintText.textContent='拖动框选文字'
 const sep=document.createElement('span');sep.style.cssText='width:1px;height:12px;background:rgba(255,255,255,0.12)'
 const kbd=document.createElement('kbd');kbd.textContent='Esc'
 kbd.style.cssText='display:inline-flex;align-items:center;height:18px;padding:0 5px;border-radius:6px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14);box-shadow:inset 0 1px 0 rgba(255,255,255,0.08);color:#D0D4DC;font:550 10.5px/1 ui-monospace,SFMono-Regular,Consolas,monospace'
 const cancelTxt=document.createElement('span');cancelTxt.textContent='取消';cancelTxt.style.cssText='color:#8A8F98;font-size:12px'
 hint.append(hintDot,hintText,sep,kbd,cancelTxt)
 const rect=document.createElement('div')
 rect.style.cssText='position:fixed;display:none;border:1px solid rgba(52,211,153,0.92);border-radius:2px;box-shadow:0 0 0 100vmax rgba(11,12,14,0.52),inset 0 0 0 1px rgba(255,255,255,0.22);pointer-events:none'
 shade.append(rect,hint);(document.fullscreenElement||document.documentElement).append(shade)
 function clear(){shade.remove();window.removeEventListener('keydown',cancel,true)}
 function cancel(e){if(e.key==='Escape'){e.stopPropagation();clear()}}
 window.addEventListener('keydown',cancel,true)
 shade.onpointerdown=e=>{
   e.preventDefault();e.stopPropagation()
   const x=e.clientX,y=e.clientY
   shade.style.background='transparent'
   rect.style.display='block'
   Object.assign(rect.style,{left:x+'px',top:y+'px',width:'0px',height:'0px'})
   shade.setPointerCapture(e.pointerId)
   shade.onpointermove=m=>Object.assign(rect.style,{left:Math.min(x,m.clientX)+'px',top:Math.min(y,m.clientY)+'px',width:Math.abs(x-m.clientX)+'px',height:Math.abs(y-m.clientY)+'px'})
   shade.onpointerup=async m=>{
     clear()
     const r=[Math.min(x,m.clientX)/innerWidth,Math.min(y,m.clientY)/innerHeight,Math.abs(x-m.clientX)/innerWidth,Math.abs(y-m.clientY)/innerHeight]
     if(r[2]*innerWidth<10||r[3]*innerHeight<10)return
     // 立即弹出暗色毛玻璃微光加载态，识别失败给出人话提示绝不静默消失
     const node=box('灵译 · 框选译文')
     node.style.cssText+=';position:fixed!important;right:20px;bottom:20px;margin:0;width:min(440px,calc(100vw - 40px));max-height:60vh;z-index:2147483647'
     node._dot.style.background='#FBBF24'
     node._dot.style.animation='lp-shimmer 1.1s ease-in-out infinite'
     node._body.textContent='正在识别并翻译所选区域…'
     node._body.style.color='#9AA2B1'
     node._copy.hidden=true
     const dismiss=()=>{window.removeEventListener('keydown',onEsc,true);node.remove()}
     const onEsc=ev=>{if(ev.key==='Escape'){ev.stopPropagation();dismiss()}}
     node._close.onclick=dismiss
     window.addEventListener('keydown',onEsc,true)
     ;(document.fullscreenElement||document.documentElement).append(node)
     await new Promise(res=>requestAnimationFrame(()=>requestAnimationFrame(res)))
     const task=chrome.runtime.sendMessage({op:'region',crop:r,code})
     const result=await task.catch(e=>({error:e.message}))
     node._dot.style.animation='none'
     if(!result?.value){
       node._dot.style.background='#FB7185'
       node._body.style.color='#FB7185'
       node._body.textContent=result?.error||'未能从所选区域识别到清晰文字，请尽量框紧文字再试'
       return
     }
     node._dot.style.background='#34D399'
     node._body.style.color='#F2F4F8'
     node._body.textContent=result.value
     node._copy.hidden=false
     let showingRaw=false
     if(result.raw&&result.raw.trim()&&result.raw.trim()!==result.value.trim()){
       node._toggle.hidden=false
       node._toggle.onclick=()=>{
         showingRaw=!showingRaw
         node._body.textContent=showingRaw?result.raw:result.value
         node._toggle.textContent=showingRaw?'译文':'原文'
       }
     }
     let copyTimer=0
     node._copy.onclick=async()=>{
       try{
         await navigator.clipboard.writeText(showingRaw&&result.raw?result.raw:result.value)
         node._copy.textContent='已复制'
         node._copy.style.color='#34D399'
         node._copy.style.borderColor='rgba(52,211,153,0.34)'
         clearTimeout(copyTimer)
         copyTimer=setTimeout(()=>{
           node._copy.textContent='复制'
           node._copy.style.color='#F2F4F8'
           node._copy.style.borderColor='rgba(255,255,255,0.10)'
         },1400)
       }catch{}
     }
   }
 }
}
chrome.runtime.onMessage.addListener(m=>{
 if(m.op==='apply'||m.op==='images')apply(m.cfg)
 if(m.op==='pick'&&window===top)pick(m.code)
 if(m.op==='ocrProgress'&&m.jobId&&m.overlay){
   const item=trackedByJob.get(m.jobId)
   if(!item)return
   paintOverlay(item.img,item.entry,item.rev,item.key,m.overlay).then(ok=>{
     if(ok&&item.entry.firstPaintAt===null){
       item.entry.firstPaintAt=performance.now()
       const firstFromVp=Math.round(item.entry.firstPaintAt-item.entry.viewportEnteredAt)
       item.img.dataset.dragonFirstMs=String(firstFromVp)
       item.img.dataset.dragonProgressive='1'
       writeTelemetry(item.img,{firstReadableAt:Math.round(item.entry.firstPaintAt),firstFromViewportMs:firstFromVp,progressivePushed:true})
     }
   }).catch(()=>{})
 }
})
async function initImages(){
 for(const delay of [0,300,1200]){
   if(delay)await new Promise(r=>setTimeout(r,delay))
   if(revision||!chrome.runtime?.id)return
   const cfg=await chrome.runtime.sendMessage({op:'prefs'}).catch(()=>null)
   if(typeof cfg?.images==='boolean'){if(!revision)apply(cfg);return}
 }
}
document.addEventListener('visibilitychange',()=>{
 if(!document.hidden&&options.images){
   for(const img of document.images)watch(img)
   pump()
 }
})
initImages()
})()
