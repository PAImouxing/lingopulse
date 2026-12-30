let viewEpoch=0,deskWindow=null
const viewInstanceId=(typeof crypto!=='undefined'&&crypto?.randomUUID)?crypto.randomUUID():`${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
async function foreground(id,epoch){
 try{
   const t=await chrome.tabs.get(id)
   if(!t.active)return false
   const w=await chrome.windows.get(t.windowId)
   return w.focused&&w.state!=='minimized'&&viewEpoch===epoch
 }catch{return false}
}
let desk, owner, siteKey, idle
let cueSeq=0, activeCueId=0, deskAckTimeoutMs=800
const pendingCues=new Map(), handledCues=new Set()
function setDesktopAckTimeoutMs(ms){
 deskAckTimeoutMs=Math.max(20,Number(ms)||800)
}
function rememberHandled(cueId){
 handledCues.add(cueId)
 if(handledCues.size>256){
   const first=handledCues.values().next().value
   handledCues.delete(first)
 }
}
function clearPendingCue(entry){
 if(!entry)return
 if(entry.timer){clearTimeout(entry.timer);entry.timer=null}
 pendingCues.delete(entry.cueId)
}
function clearAllPendingCues(){
 for(const entry of pendingCues.values()){
   if(entry.timer){clearTimeout(entry.timer);entry.timer=null}
   entry.resolved=true
   rememberHandled(entry.cueId)
 }
 pendingCues.clear()
 activeCueId=0
}
function buildSubtitlePayload(text,original,preview,meta){
 const extra=(meta&&typeof meta==='object')?{
   isPreview:!!meta.isPreview,
   utteranceKey:meta.utteranceKey||undefined,
   holdMs:Number.isFinite(meta.holdMs)?meta.holdMs:undefined,
   voiceSessionId:typeof meta.voiceSessionId==='string'&&meta.voiceSessionId?meta.voiceSessionId:undefined,
   mediaSessionId:meta.mediaSessionId||undefined,
   sourceFrameId:Number.isFinite(meta.sourceFrameId)?meta.sourceFrameId:undefined,
   sourceDocId:meta.documentId||undefined,
   arbToken:Number.isFinite(meta.arbToken)?meta.arbToken:undefined,
   arbInstanceId:typeof meta.arbInstanceId==='string'&&meta.arbInstanceId?meta.arbInstanceId:undefined,
   viewEpoch:(typeof meta.viewEpoch==='number'&&Number.isSafeInteger(meta.viewEpoch)&&meta.viewEpoch>=0)?meta.viewEpoch:undefined
 }:{}
 const vInst=(typeof viewInstanceId==='string'&&viewInstanceId)?viewInstanceId:undefined
 return {op:'subtitle',text,original,notice:!!preview,...extra,...(vInst?{viewInstanceId:vInst}:{})}
}
function fallbackCue(entry,reason='rejected'){
 if(!entry||entry.resolved||handledCues.has(entry.cueId))return false
 entry.resolved=true
 rememberHandled(entry.cueId)
 clearPendingCue(entry)
 // Only display fallback if still on the exact same page epoch, owner tab, latest cue, and valid media winner.
 if(viewEpoch!==entry.epoch||owner!==entry.tabId||entry.cueId!==activeCueId)return false
 if(typeof entry.isStillValid==='function'&&!entry.isStillValid())return false
 chrome.tabs.sendMessage(entry.tabId,entry.fallbackMsg,{frameId:0}).catch(()=>{})
 if(reason==='disconnect')last='桌面歌词不可用，已回退到网页字幕'
 else if(reason==='timeout')last='桌面歌词响应超时，已回退到网页字幕'
 else if(reason==='rejected')last='桌面歌词未渲染，已回退到网页字幕'
 return true
}
function dismissView(){
 const oldEpoch=viewEpoch
 viewEpoch++;clearCues();resetSpeech()
 const oldOwner=owner
 clearAllPendingCues()
 if(oldOwner!=null){
   const dismissMsg={op:'subtitle',text:'',viewDismiss:true,viewEpoch:oldEpoch}
   if(typeof viewInstanceId==='string'&&viewInstanceId)dismissMsg.viewInstanceId=viewInstanceId
   chrome.tabs.sendMessage(oldOwner,dismissMsg,{frameId:0}).catch(()=>{})
 }
 endDesk()
}
chrome.windows.onFocusChanged.addListener(win=>{
 if(deskWindow!==null&&win===deskWindow)return
 dismissView()
})
function endDesk(){
 clearTimeout(idle);idle=null;deskWindow=null
 clearAllPendingCues()
 const p=desk;desk=null;owner=null;p?.disconnect()
}
function styleOf(c){
 return {locked:c.locked?'1':'0',dual:c.bilingual===false?'0':'1',size:String(c.size||32)}
}
async function lyrics(id,text,original,preview=false,track=false,meta=null){
 const hasExplicitEpoch=!!(meta&&typeof meta.viewEpoch==='number'&&Number.isSafeInteger(meta.viewEpoch)&&meta.viewEpoch>=0)
 const epoch=hasExplicitEpoch?meta.viewEpoch:viewEpoch
 if(viewEpoch!==epoch)return {delivered:false,reason:'stale_epoch'}
 if(typeof meta?.isStillValid==='function'&&!meta.isStillValid())return {delivered:false,reason:'stale_winner'}
 const t=await chrome.tabs.get(id)
 const site=new URL(t.url).hostname
 const cfg=(await chrome.storage.local.get(site))[site]||{}
 if(!await foreground(id,epoch))return {delivered:false,reason:'not_foreground'}
 if(!preview&&(track?(!!tab&&!(meta?.allowSupersedeAuto&&typeof autoId!=='undefined'&&autoId)):tab!==id))return {delivered:false,reason:'tab_conflict'}
 if(typeof meta?.isStillValid==='function'&&!meta.isStillValid())return {delivered:false,reason:'stale_winner'}
 if(owner!==id)endDesk()
 owner=id;deskWindow=t.windowId;siteKey=site
 const cueId=++cueSeq
 activeCueId=cueId
 // Any earlier pending cue is superseded once a newer cue is issued on the same page.
 for(const prev of [...pendingCues.values()]){
   prev.resolved=true
   rememberHandled(prev.cueId)
   clearPendingCue(prev)
 }
 // Standalone desktop client has been retired: emit in-page bilingual subtitles immediately (0 ms handshake wait),
 // while preserving viewEpoch, foreground guard, tab/focus dismissView clearing, and fallback protocol when disabled.
 if(globalThis.dragonLabFlag?.('preferBrowserInPageLyrics')!==false){
   if(viewEpoch===epoch&&owner===id&&cueId===activeCueId){
     if(typeof meta?.isStillValid==='function'&&!meta.isStillValid())return {delivered:false,reason:'stale_winner'}
     const payload=buildSubtitlePayload(text,original,preview,{...(meta||{}),viewEpoch:epoch})
     let ack=null
     try{
       ack=await chrome.tabs.sendMessage(id,payload,{frameId:0})
     }catch{
       return {delivered:false,reason:'send_failed'}
     }
     clearTimeout(idle);idle=setTimeout(endDesk,20000)
     if(viewEpoch!==epoch||(typeof meta?.isStillValid==='function'&&!meta.isStillValid())){
       return {delivered:false,reason:'stale_winner'}
     }
     if(ack?.displayed===true&&!!text)return {delivered:true,reason:'displayed'}
     return {delivered:false,reason:ack?.reason||'unconfirmed'}
   }
   clearTimeout(idle);idle=setTimeout(endDesk,20000)
   return {delivered:false,reason:'superseded'}
 }
 const entry={cueId,epoch,tabId:id,fallbackMsg:buildSubtitlePayload(text,original,preview,{...(meta||{}),viewEpoch:epoch}),isStillValid:typeof meta?.isStillValid==='function'?meta.isStillValid:null,resolved:false,timer:null}
 pendingCues.set(cueId,entry)
 entry.timer=setTimeout(()=>fallbackCue(entry,'timeout'),deskAckTimeoutMs)
 if(!desk){
   const p=desk=chrome.runtime.connectNative('local.dragon.lab')
   p.onMessage.addListener(async r=>{
     if(desk!==p||!r)return
     // Drop receipts from an earlier view epoch immediately.
     if(r.epoch!==undefined&&Number(r.epoch)!==viewEpoch)return
     const rid=r.cueId!==undefined?Number(r.cueId):(pendingCues.size===1?[...pendingCues.keys()][0]:activeCueId)
     const cur=pendingCues.get(rid)
     if(cur&&!cur.resolved&&!handledCues.has(rid)){
       if(r.displayed===true){
         cur.resolved=true
         rememberHandled(rid)
         clearPendingCue(cur)
       }else if(r.displayed===false||r.fallback===true){
         fallbackCue(cur,r.reason||'rejected')
       }
     }
     if(r.size===undefined&&r.locked===undefined)return
     const key=siteKey
     if(!key)return
     const c=(await chrome.storage.local.get(key))[key]||{}
     await chrome.storage.local.set({[key]:{...c,...(r.size!==undefined?{size:r.size}:{}),...(r.locked!==undefined?{locked:r.locked}:{})}})
   })
   p.onDisconnect.addListener(()=>{
     const err=chrome.runtime.lastError
     if(desk!==p)return
     desk=null
     const pending=[...pendingCues.values()]
     for(const item of pending)fallbackCue(item,'disconnect')
     if(err)last='桌面歌词不可用，已回退到网页字幕'
   })
 }
 try{
   desk.postMessage({lyrics:'1',cueId,epoch,text,original:original||'',...styleOf(cfg),...(preview?{preview:'1'}:{})})
   clearTimeout(idle);idle=setTimeout(endDesk,20000)
   return {delivered:false,reason:'desktop_pending'}
 }catch{
   fallbackCue(entry,'disconnect')
   clearTimeout(idle);idle=setTimeout(endDesk,20000)
   return {delivered:false,reason:'disconnect'}
 }
}
chrome.storage.onChanged.addListener((changes,area)=>{
 if(area==='local'&&desk&&changes[siteKey])desk.postMessage({lyrics:'1',...styleOf(changes[siteKey].newValue||{})})
})
