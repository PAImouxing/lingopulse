let translator,serial=0,running,release
const jobs=[]
function connectOffline(){
 if(!translator){
   const p=translator=chrome.runtime.connectNative('local.dragon.lab')
   p.onDisconnect.addListener(()=>{
     const error=chrome.runtime.lastError
     if(p!==translator)return
     translator=null
     for(const job of [running,...jobs])job?.resolve({error:'离线助手不可用，已保留原文'})
     clearTimeout(running?.timer);running=null;jobs.length=0
   })
   p.onMessage.addListener(r=>{
     if(p!==translator||!running||r.id!==running.msg.id)return
     clearTimeout(running.timer);running.resolve(r);running=null;dispatch()
   })
   p.postMessage({offline:'1'})
 }
}
function warmOffline(){
 // Round-11: concurrent streamTranslate replaces eager serial offline bridge pre-warming.
 // Fallback connection opens lazily only when >360-char requests explicitly hit offline().
}
function dispatch(){
 if(running)return
 clearTimeout(release)
 if(!jobs.length){
   release=setTimeout(()=>{translator?.disconnect();translator=null},120000)
   return
 }
 connectOffline()
 running=jobs.shift()
 running.timer=setTimeout(()=>{
   translator?.disconnect();translator=null
   running.resolve({error:'离线翻译超时'});running=null;dispatch()
 },25000)
 translator.postMessage(running.msg)
}
function offline({text,kind,lang,context='',domainHint=''}){
 return new Promise(resolve=>{
   if(jobs.length>=60&&kind!=='voice')return resolve({error:'翻译队列已满'})
   const normDom=typeof domainHint==='string'?domainHint.trim().toLowerCase():''
   const msg={id:++serial,text,kind,lang,...(context?{context}:{}),...(normDom?{domainHint:normDom}:{})}
   jobs.push({resolve,msg,rank:kind==='voice'?0:kind==='chat'?1:kind==='post'?2:3})
   jobs.sort((a,b)=>a.rank-b.rank);dispatch()
 })
}
