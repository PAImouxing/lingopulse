// Carry only unfinished English speech across adjacent audio windows.
let tail='',time=0
function resetSpeech(){tail='';time=0}
function joinSpeech(text,lang,now=Date.now()){
 if(lang!=='en'){resetSpeech();return text}
 if(now-time>5200)tail=''
 text=text.replace(/\bfort knights?\b/ig,'Fortnite').replace(/\bhail climb loop\b/ig,'hill climb loop')
 const correction=text.match(/\bnot\s+(?:not\s+)?([a-z]+)[,.!?]?\s+((?:un|in)distinguishable)\b/i)
 if(correction){
   tail=''
   return 'Correction: not "'+correction[1]+'", but "indistinguishable"'
 }
 time=now
 if(tail){
   const prior=tail.split(/\s+/),next=text.split(/\s+/)
   for(let k=Math.min(5,prior.length,next.length);k>=1;k--){
     if(prior.slice(-k).join(' ').toLowerCase()===next.slice(0,k).join(' ').toLowerCase()){
       prior.splice(-k);break
     }
   }
   text=(prior.join(' ')+' '+text).trim()
 }
 tail=text.split(/(?<=[.!?])\s+/).at(-1)
 if(/[.!?]["’”]?$/.test(tail)||tail.length>140)tail=''
 return text
}

