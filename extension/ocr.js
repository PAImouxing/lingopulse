let ocrQueue=Promise.resolve()
const SUPPORTED_OCR_CODES=['eng', 'jpn', 'kor', 'spa', 'fra', 'deu', 'rus', 'por', 'ita', 'ind', 'vie', 'tha', 'ara', 'tur', 'nld', 'pol']
const OCR_HOST_UNAVAILABLE_MSG='本地图片识别助手未响应，请稍后重试或重启扩展'
const OCR_LANG_MAP={'eng': 'en', 'jpn': 'ja', 'kor': 'ko', 'spa': 'es', 'fra': 'fr', 'deu': 'de', 'rus': 'ru', 'por': 'pt', 'ita': 'it', 'ind': 'id', 'vie': 'vi', 'tha': 'th', 'ara': 'ar', 'tur': 'tr', 'nld': 'nl', 'pol': 'pl'}
const cancelledImageJobs=new Set()
function isJobCancelled(jobId){return !!(jobId&&cancelledImageJobs.has(jobId))}
function markJobCancelled(jobId){
 if(!jobId)return
 cancelledImageJobs.add(jobId)
 if(cancelledImageJobs.size>256)cancelledImageJobs.delete(cancelledImageJobs.values().next().value)
}
async function recognize(m){
 if(isJobCancelled(m.jobId))return {raw:'',value:'',cancelled:true}
 const task=ocrQueue.then(()=>readImage(m))
 ocrQueue=task.then(()=>{},()=>{})
 const result=await task
 if(isJobCancelled(m.jobId))return {raw:'',value:'',cancelled:true}
 return renderParts(result,result.lang,{jobId:m.jobId||'',tabId:m.tabId,frameId:m.frameId||0})
}
function clearEnglish(text){
 // Require several distinct grammatical cues. A brand name alone is not a language.
 if(/[^\p{Script=Latin}\p{N}\p{P}\p{S}\s]/u.test(text))return false
 const common=text.toLowerCase().match(/\b(?:the|and|is|are|was|were|this|that|these|those|from|your|with|will|not|you|have|has|for|into|can|which|how|what|when|where|they|there|their|would|should|than|each|our|only)\b/g)||[]
 return new Set(common).size>=3
}
async function readImage({data,code='auto',crop,probe=false,jobId=''}){
 if(isJobCancelled(jobId))throw Error('cancelled')
 if(code!=='auto'&&!SUPPORTED_OCR_CODES.includes(code))throw Error('图片语言不支持')
 const img=new Image();img.src=data;await new Promise((resolve,reject)=>{img.onload=resolve;img.onerror=reject;if(img.complete&&img.naturalWidth)resolve()})
 const [x,y,w,h]=crop||[0,0,1,1]
 const edge=Math.max(w*img.width,h*img.height)
 const original=img

 // Fast native RGB pass via local PP-OCRv6 / PP-OCRv5 Korean (Tesseract WASM retired in R12-W8).
 const scale=Math.min(1,1024/Math.max(1,edge))
 const canvas=document.createElement('canvas')
 canvas.width=Math.max(1,Math.round(w*img.width*scale));canvas.height=Math.max(1,Math.round(h*img.height*scale))
 const ctx=canvas.getContext('2d',{willReadFrequently:true})
 ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height)
 ctx.drawImage(img,x*img.width,y*img.height,w*img.width,h*img.height,0,0,canvas.width,canvas.height)
 const jpg=canvas.toDataURL('image/jpeg',0.82).split(',')[1]
 const tOcrStart=performance.now()
 const budgetMs=10000
 const regionKey=jobId?('img:'+jobId):''
 const useStaged=false
 const nativeLang=code==='kor'?'ko':'auto'
 // 单次整图识别（最多 36 块），避免默认两段 det+RPC 重复往返和画面闪烁
 const stage1Tile={w:canvas.width,h:canvas.height,jpg,lang:nativeLang,detMaxEdge:640,maxBoxes:useStaged?4:36,stageOffset:0}
 const resp=await chrome.runtime.sendMessage({op:'readTiles',tiles:[stage1Tile],budgetMs,regionKey}).catch(()=>null)
 if(isJobCancelled(jobId))throw Error('cancelled')
 if(!resp||!Array.isArray(resp.results)||!resp.results[0]||resp.fallback){
   throw Error(OCR_HOST_UNAVAILABLE_MSG)
 }
 const rect={left:0,top:0,width:canvas.width,height:canvas.height}
 const toParts=d=>{
   const outParts=[]
   for(const block of d.blocks||[])for(const para of block.paragraphs){
     for(const l of para.lines){
       const text=l.text.trim().replace(/(\d)@(?=\s*[KMGT]?B\b)/gi,(_,d)=>d+'0').replace(/\b1n\b(?=\s+[A-Z])/g,'in').replace(/(^|[.?!] )\| /g,'$1I ')
       if(!text)continue
       const x0=Math.max(0,Math.floor(l.bbox.x0)),x1=Math.min(canvas.width,Math.ceil(l.bbox.x1))
       const y0=Math.max(0,Math.floor(l.bbox.y0)),y1=Math.min(canvas.height,Math.ceil(l.bbox.y1)),lh=y1-y0
       outParts.push({text,x0,y0,x1,y1,line:lh,score:l.confidence,priority:l.priority,numericUncertain:!!l.numeric_uncertain,rect})
     }
   }
   return outParts
 }
 const d0=resp.results[0]
 const rawParts=toParts(d0)
 const parts=groupAndOrderParts(rawParts,ctx)
 let fetchStage2=null
 if(useStaged&&d0.has_more_boxes){
   const stage2Det=640
   const nextOff=Number.isFinite(d0.next_stage_offset)?d0.next_stage_offset:4
   fetchStage2=async()=>{
     if(isJobCancelled(jobId))return []
     try{
       const r2=(await chrome.runtime.sendMessage({op:'readTiles',tiles:[{w:canvas.width,h:canvas.height,jpg,lang:nativeLang,detMaxEdge:stage2Det,maxBoxes:32-Math.max(0,nextOff-4),stageOffset:nextOff}],budgetMs,regionKey}))?.results
       if(!r2?.[0]||isJobCancelled(jobId))return []
       return groupAndOrderParts(toParts(r2[0]),ctx)
     }catch{return []}
   }
 }
 const ocrMs=Math.round(performance.now()-tOcrStart)
 const raw=parts.map(l=>l.text).join('\n\n')
 const score=parts.reduce((n,l)=>n+l.score*l.text.length,0)/Math.max(1,parts.reduce((n,l)=>n+l.text.length,0))
 if(!raw||score<32)throw Error('没有识别到清晰文字')
 const mappedLang=code!=='auto'?(OCR_LANG_MAP[code]||'auto'):(d0.detected_lang==='ko_ppocrv5'?'ko':'en')
 const lang=mappedLang==='en'&&!parts.some(p=>p.quick)?(clearEnglish(raw)?'en':await detect(raw)):mappedLang
 return {raw,score,lang,detectedLang:d0.detected_lang||'multi_ppocrv6',ocrMs,parts,fetchStage2,original,scale,crop,nativeResponded:true}
}
// R13/R15: Reading-order sort (y->x) + UI-control-aware geometric paragraph merging.
// Refuses to glue distinct buttons, headings, ratings, menu items, or contrasting background bands into one slab.
function isHeadlineLead(text){
 return /^(?:how|what|why|when|where|who|which)\b/i.test(String(text||'').trim())&&!/[.!?。！？]$/.test(String(text||'').trim())
}
function hasIncompleteEnd(text){
 return /\b(?:and|or|but|to|of|in|on|at|for|from|with|by|as|the|a|an|that|this|these|those|is|are|was|were|be|been|do|does|did|can|could|will|would|should|may|might|they|we|you|it|he|she|their|our|your|his|her|how|what|why|when|where|who|which)\s*$/i.test(String(text||'').trim())
}
function isLikelyHeadlineContinuation(g,p,lh,gapY){
 if(/[.!?。！？]$/.test(g.text))return false
 if(isHeadlineLead(g.text)||hasIncompleteEnd(g.text))return true
 if(/^[a-z]/.test(p.text.trim()))return true
 const isAllCaps=s=>/[A-Z]{2}/.test(s)&&!/[a-z]/.test(s)
 if(isAllCaps(g.text)&&isAllCaps(p.text)&&g.avgLine>=16&&gapY<=g.avgLine*0.65)return true
 if(g.avgLine>=20&&gapY<=g.avgLine*0.60&&Math.abs(lh-g.avgLine)<=g.avgLine*0.18&&/^(?:makes?|made|making|works?|work|builds?|built|runs?|run|grows?|grow|scales?|scale|earns?|earn|beats?|beat|costs?|cost|matters?|matter|changes?|change|wins?|win)\b/i.test(p.text.trim()))return true
 return false
}
function isStandaloneUiControl(text){
 const t=String(text||'').trim()
 if(!t)return true
 // 评分星号 / 纯符号 / 导航箭头
 if(/^[★☆*•·▸►›‹«»→←↓↑|/_-]+$/.test(t))return true
 // 独立短控件/按钮/标题（<=24 字符、无句末标点、不含明显从句连词或 5+ 词长句）
 const words=t.split(/\s+/).filter(Boolean)
 if(t.length<=24&&!/[.!?。！？,，;；]$/.test(t)&&words.length<=4){
   if(/^(?:Add to cart|Buy now|More details|Learn more|Ratings and reviews|Sign in|Sign up|Log in|Log out|Read more|View all|See more|Get started|Try now|Download|Share|Cancel|Confirm|Save|Edit|Delete|Next|Back|Submit|Apply|Close|Open|Search|Settings|Home|Menu|Overview|Details|Reviews|Comments|Reply|Follow|Like|Subscribe)$/i.test(t))return true
   if(isHeadlineLead(t)||hasIncompleteEnd(t))return false
   if(/^(?:makes?|made|making|works?|builds?|runs?|grows?|earns?|costs?|matters?|changes?)\b/i.test(t))return false
   if(/^[A-Z]/.test(t)&&words.length<=3&&!/\b(?:and|or|to|the|of|in|on|with|for|that|is|are|was|were|be)\b$/i.test(words[words.length-1]))return true
 }
 return false
}
function sampleGapHasBoundary(ctx,g,p){
 if(!ctx||typeof ctx.getImageData!=='function')return false
 try{
   const xStart=Math.max(0,Math.floor(Math.max(g.x0,p.x0)))
   const xEnd=Math.min(ctx.canvas?.width||9999,Math.ceil(Math.min(g.x1,p.x1)))
   const yTop=Math.max(0,Math.floor(g.y1+1))
   const yBot=Math.min(ctx.canvas?.height||9999,Math.ceil(p.y0-1))
   if(xEnd-xStart<8||yBot<=yTop)return false
   const sampW=Math.min(48,xEnd-xStart)
   const stepX=Math.max(1,Math.floor((xEnd-xStart)/sampW))
   const rowRgb=y=>{
     const d=ctx.getImageData(xStart,y,xEnd-xStart,1).data
     let r=0,gr=0,b=0,n=0
     for(let i=0;i<d.length;i+=stepX*4){r+=d[i];gr+=d[i+1];b+=d[i+2];n++}
     return n?[r/n,gr/n,b/n]:null
   }
   const c1=rowRgb(Math.max(0,Math.floor(g.y0-1)))||rowRgb(yTop)
   const c2=rowRgb(Math.min((ctx.canvas?.height||yBot+2)-1,Math.floor(p.y1+1)))||rowRgb(yBot)
   if(c1&&c2){
     const bgDiff=Math.abs(c1[0]-c2[0])+Math.abs(c1[1]-c2[1])+Math.abs(c1[2]-c2[2])
     if(bgDiff>42)return true
   }
   // 检查行间是否有明显水平分隔线（与首行背景明显不同的整行色带）
   const ref=c1||rowRgb(yTop)
   if(ref&&yBot-yTop>=2){
     for(let y=yTop;y<yBot;y++){
       const row=rowRgb(y)
       if(!row)continue
       const d=Math.abs(row[0]-ref[0])+Math.abs(row[1]-ref[1])+Math.abs(row[2]-ref[2])
       if(d>38)return true
     }
   }
 }catch{}
 return false
}
function groupAndOrderParts(rawList,ctx=null){
 if(!Array.isArray(rawList)||rawList.length<=1)return Array.isArray(rawList)?rawList:[]
 const sorted=[...rawList].filter(p=>p&&p.text).sort((a,b)=>{
   const band=Math.max(12,Math.round(Math.min(a.line||16,b.line||16)*0.7))
   const ay=Math.floor(a.y0/band),by=Math.floor(b.y0/band)
   return ay!==by?(ay-by):(a.x0-b.x0)
 })
 const isBareMeta=t=>/^[$€£¥₩฿]?\s*[\d.,]+(?:\s*(?:%|x|×|KB|MB|GB|TB|ms|s|K|M|B))?$/i.test(String(t||'').trim())
 const groups=[]
 for(const p of sorted){
   const lh=Math.max(8,p.line||(p.y1-p.y0)||14)
   const cx=(p.x0+p.x1)/2
   const pCtrl=isStandaloneUiControl(p.text)
   let target=null
   if(!p.numericUncertain&&!isBareMeta(p.text)&&!p.rect?.labels&&!pCtrl){
     for(let i=groups.length-1;i>=0;i--){
       const g=groups[i]
       if(g.numericUncertain||g.rect?.labels||g.mergedLines.length>=5||isStandaloneUiControl(g.text))continue
       const gapY=p.y0-g.y1
       if(gapY>g.avgLine*0.95)break
       if(gapY<-g.avgLine*0.35)continue
       if(Math.abs(lh-g.avgLine)>Math.max(5,g.avgLine*0.25))continue
       const leftAligned=Math.abs(p.x0-g.x0)<=g.avgLine*1.8
       const centerAligned=Math.abs(cx-(g.x0+g.x1)/2)<=g.avgLine*2.0
       if(!leftAligned&&!centerAligned)continue
       if(g.text.length+p.text.length>280)continue
       if(/[.!?。！？]$/.test(g.text)&&g.text.length<42)continue
       // 宽幅短标题/独立菜单项：两行均偏短且首行无连词则不焊一起（但保留跨行大标题/未完疑问句合并）
       if(g.mergedLines.length===1&&g.text.length<=28&&p.text.length<=28&&!/[,;:-]$/.test(g.text)&&!isLikelyHeadlineContinuation(g,p,lh,gapY))continue
       if(sampleGapHasBoundary(ctx,g,p))continue
       target=g;break
     }
   }
   if(target){
     const needSpace=!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]$/.test(target.text)&&!/^[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(p.text)
     target.text=(target.text+(needSpace?' ':'')+p.text).replace(/\s+/g,' ').trim()
     target.x0=Math.min(target.x0,p.x0);target.y0=Math.min(target.y0,p.y0)
     target.x1=Math.max(target.x1,p.x1);target.y1=Math.max(target.y1,p.y1)
     target.mergedLines.push(p)
     target.avgLine=Math.round(target.mergedLines.reduce((s,m)=>s+Math.max(8,m.line||(m.y1-m.y0)||14),0)/target.mergedLines.length)
     target.line=target.avgLine
     target.score=Math.min(target.score,p.score)
     target.priority=Math.max(target.priority||0,p.priority||0)
   }else{
     groups.push({...p,avgLine:lh,mergedLines:[p]})
   }
 }
 return groups.sort((a,b)=>(Math.floor(a.y0/16)-Math.floor(b.y0/16))||(a.x0-b.x0))
}
if(typeof module!=='undefined'&&module.exports)module.exports={groupAndOrderParts,isStandaloneUiControl}
globalThis.dragonOcrHelpers={groupAndOrderParts,isStandaloneUiControl}
// Keep a bounded, short-lived cache only inside the offscreen extension page.
const imageCache=new Map()
const pendingImages=new Map()
async function cachedImage(m){
 if(m.crop||m.data.length>2000000)return recognize(m)
 const gVer=globalThis.DRAGON_LAB_GLOSSARY_VERSION||'r4-g1'
 const key=(m.code||'auto')+'|'+gVer+'|'+m.data
 const entry=imageCache.get(key)
 if(entry&&entry.until>Date.now())return entry.result
 const pKey=globalThis.__lingoLocalCache?('img|'+globalThis.__lingoLocalCache.makeKey({kind:'image',lang:m.code||'auto',glossaryVer:gVer,text:m.data})):''
 if(pKey){
   const pHit=await globalThis.__lingoLocalCache.get(pKey)
   if(pHit?.overlay)return {...pHit,persistentCacheHit:true}
 }
 if(pendingImages.has(key))return pendingImages.get(key)
 const job=recognize(m)
 if(pendingImages.size<4)pendingImages.set(key,job)
 let result
 try{result=await job}finally{if(pendingImages.get(key)===job)pendingImages.delete(key)}
 if(result.overlay&&result.overlay.length<3000000){
   if(imageCache.size>=4)imageCache.delete(imageCache.keys().next().value)
   const item={result,until:Date.now()+90000}
   imageCache.set(key,item)
   if(pKey&&result.overlay.length<900000)globalThis.__lingoLocalCache.set(pKey,{overlay:result.overlay,raw:result.raw||'',value:result.value||'',count:result.count||0}).catch(()=>{})
   setTimeout(()=>{if(imageCache.get(key)===item)imageCache.delete(key)},90000)
 }
 return result
}
chrome.runtime.onMessage.addListener((m,s,reply)=>{
 if(m.dest!=='ocr')return
 if(m.op==='cancelImageJob'){markJobCancelled(m.jobId);reply({ok:true});return}
 // Serialize only recognition. Slow translation must not hold up the next image.
 cachedImage(m).then(reply,e=>reply({error:e.message}))
 return true
})
// Repeated dotted leaders separate labels from prices. Keep digits and artwork out of the label crop.
function priceLabels(parts){
 const units={hari:'天',bulan:'个月',tahun:'年',minggu:'周',days:'天',weeks:'周',months:'个月',years:'年',hours:'小时',day:'天',month:'个月',year:'年',week:'周'}
 const matches=parts.filter(p=>p.score>=73&&Object.hasOwn(units,p.text.toLowerCase()))
 if(matches.length<3||matches.length<parts.length*.55)return
 for(const p of matches)p.quick=units[p.text.toLowerCase()]
 for(let i=0;i<parts.length;i++){
   const p=parts[i],next=parts[i+1]
   if(p.score<65)continue
   const m=p.text.match(/^(\d+)\s*(hari|bulan|minggu|tahun|days?|weeks?|months?|years?)(?:\s+\(?non-)?$/i)
   if(!m)continue
   const unit=m[1]+' '+units[m[2].toLowerCase()]
   if(/non-$/i.test(p.text)){
     if(next?.score>=60&&/^garansi[),.]*$/i.test(next.text)&&next.y0-p.y1<p.line*1.5&&Math.abs(next.x0-p.x0)<p.line){
       p.quick=unit
       next.quick='无保修'
     }
   }else p.quick=unit
 }
 return matches.some(p=>/^(hari|bulan|tahun|minggu)$/i.test(p.text))?'id':'en'
}
function leaderColumn({data,width:w,height:h}){
 const rows=[]
 for(let y=1;y<h-1;y++){
   let start=-1,last=-1,count=0
   for(let x=0;x<w;x++){
     if(data[(y*w+x)*4]>236)continue
     if(x-last>9||start<0){start=x;count=0}
     last=x;count++
     if(x-start>w*.15&&count>(x-start)*.32){
       if(!rows.length||y-rows.at(-1).y>8)rows.push({y,start,end:x})
       else if(x>rows.at(-1).end)rows.at(-1).end=x
     }
   }
 }
 if(rows.length<3||rows.length>100)return
 const group=rows.map(r=>rows.filter(k=>Math.abs(k.end-r.end)<w*.025)).sort((a,b)=>b.length-a.length)[0]
 if(!group||group.length<3||group.length>30)return
 const gaps=group.slice(1).map((r,i)=>r.y-group[i].y).sort((a,b)=>a-b)
 const step=gaps[gaps.length>>1]
 if(step<24||step>h/3)return
 const right=Math.min(...group.map(k=>k.start))-3
 let left=Math.max(0,right-Math.round(step*2))
 if(right-left<40)return
 const top=Math.max(0,group[0].y-Math.round(step*.4))
 const end=Math.min(h,group.at(-1).y+Math.round(step*.43))
 // Find the whitespace after a leading quantity, never infer a blurry digit.
 const used=new Uint8Array(right)
 for(let y=top;y<end;y++)for(let x=left;x<right;x++)if(data[(y*w+x)*4]<140)used[x]=1
 let a=used.indexOf(1,left),b=used.indexOf(0,a)
 if(a<0||b<=a||b-a>step*.45||used.indexOf(1,b)-b<4)return
 left=b+2
 const regions=[{left,top,width:right-left,height:end-top,labels:true}]
 const next=Math.round(group.at(-1).y+step)
 if(a>=12&&next+step*1.1<h){
   const split=Math.round(next+step*.24)
   const extra={zoom:1.45,left:a-12,width:Math.round(Math.min(w-a,step*2.84)),labels:true}
   regions.push({...extra,top:end,height:split-end},{...extra,top:split,height:Math.round(step*.72)})
 }
 return regions
}
function panels({width:w,height:h,data:p}){
 const groups=new Map()
 for(let y=3;y<h-3;y+=3){
   const i=y*w*4,spans=[]
   let start=-1
   for(let x=1;x<w;x++){
     const a=i+x*4
     const ink=Math.abs(p[a]-p[i])>=4||Math.abs(p[a+1]-p[i+1])>=4||Math.abs(p[a+2]-p[i+2])>=4
     if(ink&&start<0)start=x
     if(!ink&&start>=0){
       if(x-start>w*.14)spans.push([start,x])
       start=-1
     }
   }
   if(spans.length<2||spans.length>5||spans.reduce((n,[a,b])=>n+b-a,0)<w*.57)continue
   const key=spans.flat().map(x=>Math.round(x/6)).join()
   const group=groups.get(key)||{spans,first:y,count:0}
   group.last=y;group.count++;groups.set(key,group)
 }
 const g=[...groups.values()].sort((a,b)=>b.count-a.count)[0]
 if(!g||g.count*3<Math.max(25,h*.08))return [{left:0,top:0,width:w,height:h}]
 const rects=g.spans.map(([a,b])=>({left:a+5,width:b-a-10,top:g.first+3,height:g.last-g.first-6,card:true}))
 if(g.first>30)rects.unshift({left:0,top:0,width:w,height:g.first-2})
 if(h-g.last>30)rects.push({left:0,top:g.last+3,width:w,height:h-g.last-3})
 return rects
}
// Only speculate on large high-contrast document-like tiles. Photos still run normal OCR.
function likelyDocument(gray){
 if(gray.length<180000)return false
 let light=0,dark=0,total=0
 for(let i=0;i<gray.length;i+=61){
   total++
   if(gray[i]>225)light++
   else if(gray[i]<105)dark++
 }
 return light>total*.58&&dark>total*.008&&dark<total*.35
}
async function encodeTile({part},block){
 const w=part.width,h=part.height
 const pixels=part.getContext('2d').getImageData(0,0,w,h).data
 const gray=new Uint8Array(w*h)
 for(let i=0;i<gray.length;i++)gray[i]=pixels[i*4]
 const compressed=new Blob([gray]).stream().pipeThrough(new CompressionStream('deflate'))
 const bytes=new Uint8Array(await new Response(compressed).arrayBuffer())
 let raw=''
 for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384))
 return {w,h,z:btoa(raw),block,documentHint:likelyDocument(gray)}
}
async function scanParts(canvas,rects,code,jobId=''){
 const parts=[],regions=rects.length>1&&!rects[0].labels?rects.flatMap(r=>bands(canvas,r)):rects
 const tiles=[]
 for(const rect of regions){
   if(rect.metric&&rect.line>rect.height*.55)continue
   const part=document.createElement('canvas')
   const zoom=rect.zoom||(rect.line&&rect.line<19?Math.min(2,25/rect.line):1)
   part.width=Math.ceil(rect.width*zoom)+20;part.height=Math.ceil(rect.height*zoom)+20
   const ctx=part.getContext('2d',{willReadFrequently:true});ctx.fillStyle='white';ctx.fillRect(0,0,part.width,part.height)
   ctx.drawImage(canvas,rect.left,rect.top,rect.width,rect.height,10,10,rect.width*zoom,rect.height*zoom)
   tiles.push({rect,part,zoom})
 }
 let results,fetchStage2=null
 const tOcrStart=performance.now()
 if(tiles.length&&tiles.length<=32){
   try{
     const resolvedTiles=await Promise.all(tiles.map(async t=>({...await encodeTile(t,rects.length>1||!!t.rect.labels),lang:code||'auto'})))
     const budgetMs=Math.min(18000,Math.max(10000,tiles.length*3000))
     const regionKey=jobId?('img:'+jobId):''
     const useStaged=tiles.length===1&&!rects[0]?.labels&&!!jobId&&globalThis.dragonLabFlag?.('streamOcr')!==false
     const reqTiles=useStaged?[{...resolvedTiles[0],maxBoxes:1,stageOffset:0}]:resolvedTiles
     results=(await chrome.runtime.sendMessage({op:'readTiles',tiles:reqTiles,budgetMs,regionKey}))?.results
     if(useStaged&&results?.[0]?.has_more_boxes){
       const tileInfo=tiles[0],baseTile=resolvedTiles[0]
       fetchStage2=async()=>{
         if(isJobCancelled(jobId))return []
         try{
           const r2=(await chrome.runtime.sendMessage({op:'readTiles',tiles:[{...baseTile,maxBoxes:35,stageOffset:1}],budgetMs,regionKey}))?.results
           if(!r2?.[0]||isJobCancelled(jobId))return []
           return extractPartsFromData(r2[0],tileInfo.rect,tileInfo.zoom)
         }catch{return []}
       }
     }
   }catch{}
 }
 function extractPartsFromData(data,rect,zoom){
   const outParts=[]
   for(const block of data.blocks||[])for(const para of block.paragraphs){
     for(const l of para.lines){
       const text=l.text.trim().replace(/(\d)@(?=\s*[KMGT]?B\b)/gi,(_,d)=>d+'0').replace(/\b1n\b(?=\s+[A-Z])/g,'in').replace(/(^|[.?!] )\| /g,'$1I ')
       if(!text)continue
       const x0=Math.floor((l.bbox.x0-10)/zoom)+rect.left,x1=Math.ceil((l.bbox.x1-10)/zoom)+rect.left
       const y0=Math.floor((l.bbox.y0-10)/zoom)+rect.top,y1=Math.ceil((l.bbox.y1-10)/zoom)+rect.top,h=y1-y0
       const prev=outParts.at(-1)
       if(!rect.labels&&prev&&(rect.card||!/[.!?。！？]$/.test(prev.text))&&(prev.para===para||rect.card&&prev.rect===rect)&&Math.abs(prev.x0-x0)<h*2&&Math.abs(prev.line-h)<h*.35&&y0-prev.y1<h*1.65&&y0>=prev.y1-2&&prev.text.length+text.length<220&&(!rect.card||rect.line||h<rect.height*.12)){
         prev.text+=' '+text;prev.y1=y1;prev.x1=Math.max(prev.x1,x1);prev.score=Math.min(prev.score,l.confidence)
         if(l.numeric_uncertain)prev.numericUncertain=true
       }else outParts.push({para,text,x0,y0,x1,y1,line:h,score:l.confidence,priority:l.priority,numericUncertain:!!l.numeric_uncertain,rect})
     }
   }
   return outParts.map(({para,...l})=>l)
 }
 if(!results){
   return {raw:'',score:0,parts:[],ocrMs:Math.round(performance.now()-tOcrStart),nativeUnavailable:true}
 }
 for(const [i,{part,rect,zoom}] of tiles.entries()){
   const data=results[i]
   if(data)parts.push(...extractPartsFromData(data,rect,zoom))
 }
 const ocrMs=Math.round(performance.now()-tOcrStart)
 const raw=parts.map(l=>l.text).join('\n\n')
 const score=parts.reduce((n,l)=>n+l.score*l.text.length,0)/Math.max(1,parts.reduce((n,l)=>n+l.text.length,0))
 const detectedLang=results?.[0]?.detected_lang||(code==='auto'?'eng':code)
 // Sort parts in top-to-bottom, left-to-right reading order for progressive rendering
 parts.sort((a,b)=>(Math.floor(a.y0/14)-Math.floor(b.y0/14))||(a.x0-b.x0))
 return {raw,score,detectedLang,ocrMs,parts,fetchStage2}
}

function bands(canvas,r){
 const {left,top,width:w,height:h}=r
 const buf=canvas.getContext('2d').getImageData(left,top,w,h).data
 let lines=[],start=-1
 for(let y=0;y<=h;y++){
   let count=0
   for(let x=5;x<w-5;x++)if(buf[(y*w+x)*4]<194)count++
   if(count>=4&&start<0)start=y
   if(count<4&&start>=0){
     if(y-start>=6)lines.push({y:start,h:y-start})
     start=-1
   }
 }
 if(!lines.length||lines.length>24||lines.some(l=>l.h>h*.6))return [r]
 const out=[]
 for(const l of lines){
   const prev=out.at(-1)
   if(prev&&Math.abs(prev.line-l.h)<l.h*.32&&l.y+top-prev.top-prev.height<l.h*1.5&&l.h<h*.15){
     prev.height=l.y+top+l.h-prev.top
   }else out.push({...r,top:top+l.y,height:l.h,line:l.h})
 }
 return out.map(a=>({...a,top:Math.max(0,a.top-6),height:a.height+12,metric:r.card&&a.line>h*.15}))
}
function colorSample(ctx,p){
 const {x0,y0,x1,y1}=p
 const data=ctx.getImageData(x0-3,y0-2,x1-x0+6,y1-y0+4).data
 const freq=new Map()
 for(let i=0;i<data.length;i+=4){
   const rgb=(data[i]<<16)|(data[i+1]<<8)|data[i+2]
   freq.set(rgb,(freq.get(rgb)||0)+1)
 }
 const bg=[...freq.keys()].reduce((a,b)=>freq.get(a)>=freq.get(b)?a:b)
 const distance=v=>Math.max(...[0,8,16].map(n=>Math.abs((bg>>n&255)-(v>>n&255))))
 let fg=bg,flat=0
 for(const [v,count] of freq){
   if(distance(v)<25)flat+=count
   if(distance(v)>distance(fg)&&count>=3)fg=v
 }
 if(distance(fg)>140&&Math.max(fg>>16,fg>>8&255,fg&255)-Math.min(fg>>16,fg>>8&255,fg&255)<55){
   const gray=Math.round(((fg>>16)+(fg>>8&255)+(fg&255))/3)
   fg=gray*65793
 }
 const hex=c=>'#'+c.toString(16).padStart(6,'0')
 return {bg:hex(bg),fg:hex(fg),safe:flat>data.length*.11&&distance(fg)>50}
}
function fit(ctx,value,w,h,line,minRatio=0.55){
 sizes:for(let size=Math.min(h,Math.round(line*1.1));size>=Math.max(8,line*minRatio);size--){
   ctx.font=(line>50?'700 ':'500 ')+size+'px "Microsoft YaHei",sans-serif'
   const lines=[]
   let current=''
   for(const token of value.match(/[a-zA-Z0-9_.%,:-]+|./gu)||[]){
     if(ctx.measureText(token).width>w)continue sizes
     if(ctx.measureText(current+token).width>w){
       let carry=''
       if(/^[，。！？、；）]/.test(token)&&current.length>1){
         carry=current.slice(-1);current=current.slice(0,-1)
       }
       lines.push(current);current=carry
     }
     current+=token
   }
   lines.push(current)
   if((lines.length*1.15-.15)*size<=h)return {size,lines}
 }
}
function techPhrase(text,tech){
 const key=text.trim().toLowerCase().replace(/[.!]+$/,'')
 const common={
  'zero telemetry':'不收集遥测数据','no telemetry':'不收集遥测数据','free and local':'免费，在本地运行',
  'runs locally':'在本地运行','free and open source':'免费开源','no tracking':'不跟踪用户行为',
  'no data collection':'不收集数据','no cloud required':'无需云服务','no account required':'无需注册账号'
 }
 if(Object.hasOwn(common,key))return common[key]
 const local=key.match(/^(?:your )?(data|files|code|logs) (?:stays? on|never leaves?) (?:your|this) (?:machine|device|computer)$/)
 if(local)return ({data:'数据',files:'文件',code:'代码',logs:'日志'})[local[1]]+'只保存在本机'
 if(!tech)return
 const subjects={'tool output':'工具输出','raw output':'原始输出','command output':'命令输出','logs':'日志','debug logs':'调试日志','search results':'搜索结果','tool results':'工具结果','the answer':'答案','the result':'结果','the summary':'摘要','the final answer':'最终答案'}
 const outside=key.match(/^(?:keep (.+)|(.+?) stays?) out of (?:the )?context(?: window)?$/)?.slice(1).find(Boolean)
 if(outside&&Object.hasOwn(subjects,outside))return subjects[outside]+'不占用上下文'
 const answer=key.match(/^only (.+?) (?:comes? back|is returned|returns?)$/)?.[1]
 if(answer&&Object.hasOwn(subjects,answer))return '只返回'+subjects[answer]
 const usage=key.match(/^token usage (?:dropped|decreased|fell) from ([\d,.]+[km]?) to ([\d,.]+[km]?)$/)
 if(usage)return 'token 用量从 '+usage[1].toUpperCase()+' 降至 '+usage[2].toUpperCase()
 const tools=text.match(/^(?:runs in|works with|supports) (.+?),? with (\d+) MCP tools\.?$/i)
 if(tools)return '支持 '+tools[1].replace(/, /g,'、').replace(/ and /,' 和 ')+'，提供 '+tools[2]+' 个 MCP 工具。'
}
function imageTerms(text,tech){
 const direct=globalThis.dragonNames?.(text)?.direct
 if(direct)return direct
 const parts=text.split(/(?<=[.!?])\s+(?=[A-Z])/)
 const translated=parts.map(t=>techPhrase(t,tech))
 if(translated.every(Boolean))return translated.join('。').replace(/([^。])$/,'$1。')
 if(tech)return technicalLabel(text)
}

function technicalLabel(text){
 const key=text.toLowerCase().replace(/[.,]+$/,'')
 const labels={
   'output bytes saved':'输出字节数节省比例',
   'full debugging session':'完整调试会话',
   'resume after compaction':'上下文压缩后恢复会话',
   'input tokens':'输入 token 数',
   'output tokens':'输出 token 数',
   'context window':'上下文窗口',
   'zero telemetry':'无遥测',
   'free and local':'免费，本地运行'
 }
 const title=key.replace(/,\s*tokens?$/,'')
 if(Object.hasOwn(labels,title))return labels[title]+(title===key?'':'的 token 数')
 const median=text.match(/^Median of ([\d,]+) rows with ([\d.,]+ [KMGT]?B) or more of raw output, ([\d,]+) runs each\. Bench ([\d-]+)\.?$/i)
 if(median)return median[1]+' 行输出均 ≥ '+median[2]+'，每行测 '+median[3]+' 次，取中位数。测试于 '+median[4]+'。'
 const row=text.match(/^Row ([\w-]+): (?:a )?([\d,]+ B) (raw|transcript) to (?:a )?([\d,]+ B) (in context|resume block)\. Tokens: an estimate at (\d+ B) per token\.?$/i)
 if(row)return row[1]+'：'+(row[3]==='raw'?'原始输出':'会话记录')+' '+row[2]+'，'+(row[5]==='in context'?'写入上下文':'恢复数据')+' '+row[4]+'。按每个 token '+row[6]+' 估算。'
}
async function renderParts({parts,original,raw,scale,crop,ocrMs=0,fetchStage2=null},lang,meta={}){
 const tRenderStart=performance.now()
 const img=original
 const canvas=document.createElement('canvas')
 const [cx,cy,cw,ch]=crop||[0,0,1,1]
 canvas.width=Math.round(cw*img.width*scale);canvas.height=Math.round(ch*img.height*scale)
 const ctx=canvas.getContext('2d',{willReadFrequently:true})
 const result=document.createElement('canvas')
 result.width=Math.round(cw*img.width);result.height=Math.round(ch*img.height)
 const target=result.getContext('2d')
 target.drawImage(img,cx*img.width,cy*img.height,cw*img.width,ch*img.height,0,0,result.width,result.height)
 ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(result,0,0,canvas.width,canvas.height)
 const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
 function add(tag,attrs,text){
   const el=document.createElementNS(svg.namespaceURI,tag)
   for(const [name,val] of Object.entries(attrs))el.setAttribute(name,String(val))
   if(text)el.textContent=text
   svg.append(el)
 }
 svg.setAttribute('width',result.width);svg.setAttribute('height',result.height)
 svg.setAttribute('viewBox',[0,0,canvas.width,canvas.height].join(' '))
 add('image',{width:canvas.width,height:canvas.height,href:result.toDataURL(),preserveAspectRatio:'none'})
 const out=[]
 const tech=/\b(?:MCP|debugging|context window|compaction|tool output|token usage|API|SDK|LLMs?|command output)\b/i.test(raw)
 let count=0
 const ledger=/\b(?:debits?|credits?)\b/i.test(raw)&&/\bbalance\b/i.test(raw)
 const peerNumTokens=ledger&&globalThis.dragonDisambig?parts.flatMap(p=>globalThis.dragonDisambig.extractStructuredTokens(p.text)):[]
 const fields={'date':'日期','description':'摘要','number':'编号','debits':'借方','credits':'贷方','balance':'余额','balance forward':'上期结转','clearing cheque':'支票清算','assisted deposit':'柜台存款','rate':'利率','line of credit':'信用额度','amount':'金额','payment':'付款','deposit':'存款'}
 const unique=new Map()
 let skippedUncertainCount=0,skippedMismatchCount=0,mtTotalMs=0
 function registerParts(list){
   for(const p of list){
     const text=p.text
     if(p.numericUncertain||/\b(?:19|20)[DOIlOSB][0-9DOIlOSB]\b|\b(?:19|20)[0-9][DOIlOSB]\b/.test(text)){skippedUncertainCount++;continue}
     if(/^\d+[A-Za-z]{3}\d+\b|^[\s\d.,%+−-]+(?:[A-Z]{1,3})?$/.test(text))continue
     if(p.score<48||!/[\p{L}]{2}/u.test(text)||/^\W*[\d.,%]+[KMB]?\b.*[>→]/i.test(text))continue
     if(globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig){
       const norm=globalThis.dragonDisambig.normalizeStylizedOcr(text)
       if(norm.directZh){unique.set(text,norm.directZh);continue}
     }
     if(ledger&&(/\d/.test(text)||!Object.hasOwn(fields,text.toLowerCase())))continue
     if(p.rect?.labels){
       if(p.quick)unique.set(text,p.quick)
       continue
     }
     const label=text.toLowerCase()
     if(!unique.has(text))unique.set(text,ledger&&Object.hasOwn(fields,label)?fields[label]:imageTerms(text,tech))
   }
 }
 registerParts(parts)
 let firstOverlay=null,progressivePushed=false,firstBlockMs=null
 const emitSvg=()=>'data:image/svg+xml;charset=utf-8,'+encodeURIComponent(new XMLSerializer().serializeToString(svg))
 const progressive=globalThis.dragonLabFlag?.('streamOcr')!==false
 // Round-9 P0-C: Verify exact numbers, decimal points, signed percentages, and currency symbols!
 // Any uncertain/mismatched numeric block stays untouched as original image text (never blank/corrupt).
 const numericSig=s=>{
   const norm=String(s||'').replace(/(?<=\d),(?=\d)/g,'').replace(/[−–]/g,'-')
   const nums=(norm.match(/\d+(?:\.\d+)?/g)||[]).sort()
   const negNums=(norm.match(/(?<!\w)-\d+(?:\.\d+)?/g)||[]).length
   const pctCount=(norm.match(/\d+(?:\.\d+)?\s*%/g)||[]).length
   const curCount=(norm.match(/[$€£¥₩]\s*\d+/g)||[]).length
   return JSON.stringify({nums,negNums,pctCount,curCount})
 }
 const drawnParts=new Set()
 const drawnRects=[]

 function drawPart(p){
   if(drawnParts.has(p))return false
   const text=p.text
   let value=unique.get(text)
   if(!value||/[⁇\uFFFD]/.test(value)||value===text||!/[\u3400-\u9fff]/.test(value))return false
   if(globalThis.dragonLabFlag?.('ocrQualityGuard')&&globalThis.dragonDisambig){
     const qc=globalThis.dragonDisambig.validateOcrTranslation(text,value)
     if(!qc.ok){skippedMismatchCount++;return false}
     if(ledger&&peerNumTokens.length){
       const toks=globalThis.dragonDisambig.extractStructuredTokens(text)
       if(toks.some(tk=>globalThis.dragonDisambig.hasSuspiciousDecimalLoss(tk,peerNumTokens))){skippedUncertainCount++;return false}
     }
   }
   if(numericSig(value)!==numericSig(text)){skippedMismatchCount++;return false}
   if(tech&&/\btokens?\b/i.test(text)){
     value=value.replace(/代币|令牌/g,' token ').trim()
   }
   if(/\d\s*B\b/.test(text)&&!/字节|\d\s*B\b/.test(value))return false
   if(tech&&/\bresume\b/i.test(text)&&/简历/.test(value))return false
   if(tech&&/\btelemetry\b/i.test(text)&&!value.includes('遥测'))return false
   const {x0,y0,x1,y1,line}=p
   const lineH=p.avgLine||line
   const {fg,bg,safe}=colorSample(ctx,p)
   if(!safe)return false
   // SVG 防重叠切字：自适应字高 padding 遮严粗体标题边缘，与已绘矩形相交则自动收紧边界框
   const padX=Math.min(10,Math.max(3,Math.round(lineH*0.14)))
   const padY=Math.min(8,Math.max(3,Math.round(lineH*0.12)))
   let rx0=Math.max(0,x0-padX),ry0=Math.max(0,y0-padY),rx1=Math.min(canvas.width,x1+padX),ry1=Math.min(canvas.height,y1+padY)
   for(const dr of drawnRects){
     const ovX=Math.min(rx1,dr.x1)-Math.max(rx0,dr.x0)
     const ovY=Math.min(ry1,dr.y1)-Math.max(ry0,dr.y0)
     if(ovX>2&&ovY>2){
       if(ry1>dr.y0&&ry0<dr.y0)ry1=Math.max(ry0+8,dr.y0-1)
       else if(ry0<dr.y1&&ry1>dr.y1)ry0=Math.min(ry1-8,dr.y1+1)
       else if(rx1>dr.x0&&rx0<dr.x0)rx1=Math.max(rx0+12,dr.x0-1)
       else if(rx0<dr.x1&&rx1>dr.x1)rx0=Math.min(rx1-12,dr.x1+1)
     }
   }
   const boxW=Math.max(12,rx1-rx0),boxH=Math.max(10,ry1-ry0)
   const tiny=lineH/scale<13&&p.rect.line
   const pad=tiny?(p.rect.card?Math.round(scale*6):Math.round(scale*2)):2
   const w=Math.min(boxW,tiny?Math.max(boxW,p.rect.left+p.rect.width-rx0-24):boxW)
   const h=boxH+pad
   const mergedMulti=(p.mergedLines?.length||0)>1
   const plan=fit(ctx,value,w,h,tiny?Math.round(scale*12):lineH,mergedMulti?0.42:0.55)
   if(!plan)return false
   const {lines,size}=plan
   const light=parseInt(bg.slice(3,5),16)>148
   const ink=tiny?(light?'#323640':'#fafbff'):fg
   add('rect',{x:rx0,y:ry0,width:boxW,height:boxH,fill:bg,rx:2})
   lines.forEach((s,i)=>add('text',{x:rx0+2,y:(ry0+ry1)/2+(i-(lines.length-1)/2)*size*1.15+size*.35,fill:ink,'font-size':size,'font-family':'Microsoft YaHei, sans-serif','font-weight':lineH>50?700:500},s))
   drawnParts.add(p)
   drawnRects.push({x0:rx0,y0:ry0,x1:rx1,y1:ry1})
   out.push(value)
   count++
   if(progressive&&(count===1||count%3===0)&&!crop){
     const snapOverlay=emitSvg()
     if(count===1){firstOverlay=snapOverlay;firstBlockMs=Math.round(performance.now()-tRenderStart)}
     if(meta.jobId&&meta.tabId!=null&&typeof chrome!=='undefined'&&chrome.runtime?.sendMessage){
       progressivePushed=true
       chrome.runtime.sendMessage({op:'ocrProgress',jobId:meta.jobId,tabId:meta.tabId,frameId:meta.frameId||0,overlay:snapOverlay,count,firstBlockMs,done:false}).catch(()=>{})
     }
   }
   return true
 }

 // Defer Stage-2 until AFTER Stage-1 first block is translated & painted (never starve visible cards!)
 // Stage 1: draw glossary/guard-matched blocks immediately (0 ms MT wait)
 for(const p of parts){
   if(isJobCancelled(meta.jobId))break
   if(unique.get(p.text))drawPart(p)
 }
 // Stage 2: translate remaining blocks prioritized by body informativeness (Round-7 P1-B)
 // Keeps informative body text ahead of corner copyrights / bare numbers / isolated words
 const partPriority=t=>{
   let best=-1e9
   for(const p of parts)if(p.text===t){
     const pr=typeof p.priority==='number'?p.priority:(p.score||50)*0.6+Math.min(25,t.length)
     if(pr>best)best=pr
   }
   return best
 }
 const waiting=[...unique.keys()].filter(k=>!unique.get(k)).sort((a,b)=>partPriority(b)-partPriority(a))
 async function run(){
   while(waiting.length&&!isJobCancelled(meta.jobId)){
     const text=waiting.shift()
     try{
       const imgTid=(meta.jobId||'img')+'-'+(waiting.length)
       const tMt0=performance.now()
       const r=await translate({text,lang,kind:'image',traceId:imgTid,source:'image_ocr'})
       mtTotalMs+=Math.round(performance.now()-tMt0)
       if(isJobCancelled(meta.jobId))break
       const val=r?.value?.trim()
       if(val){
         unique.set(text,val)
         for(const p of parts){
           if(p.text===text)drawPart(p)
         }
       }
     }catch{}
   }
 }
 await Promise.all([run(),run(),run(),run()])
 // Only trigger Stage-2 remaining boxes if image is STILL visible in viewport!
 if(typeof fetchStage2==='function'&&!crop&&!isJobCancelled(meta.jobId)){
   const moreParts=await fetchStage2().catch(()=>[])
   if(Array.isArray(moreParts)&&moreParts.length&&!isJobCancelled(meta.jobId)){
     parts.push(...moreParts)
     registerParts(moreParts)
     for(const p of moreParts){if(!isJobCancelled(meta.jobId)&&unique.get(p.text))drawPart(p)}
     const extraWaiting=[...unique.keys()].filter(k=>!unique.get(k)).sort((a,b)=>partPriority(b)-partPriority(a))
     waiting.push(...extraWaiting)
     if(waiting.length&&!isJobCancelled(meta.jobId))await Promise.all([run(),run()])
   }
 }
 const totalRenderMs=Math.round(performance.now()-tRenderStart)
 const synthMs=Math.max(0,totalRenderMs-Math.round(mtTotalMs/2))
 const telemetry={ocrMs,mtMs:mtTotalMs,synthMs,firstBlockMs,totalRenderMs,drawnCount:count,skippedUncertainCount,skippedMismatchCount,totalCandidates:unique.size}
 try{console.info('[lingopulse:ocr]',telemetry)}catch{}
 if(!count||crop)return {raw,value:out.join('\n\n'),progressivePushed:false,firstBlockMs,telemetry}
 return {raw,value:out.join('\n\n'),count,firstOverlay,overlay:emitSvg(),progressivePushed,firstBlockMs,telemetry}
}




