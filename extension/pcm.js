class PCM extends AudioWorkletProcessor{
 constructor(options){
  super()
  const streamMode=options?.processorOptions?.stream!==false
  this.streamMode=streamMode
  this.phase=0;this.sum=0;this.count=0
  // Unified continuous PCM mode: emit 1536 samples (96ms = 3x32ms Silero VAD frames) without client-side cutting!
  this.frameSize=1536
  this.streamBuf=new Int16Array(this.frameSize)
  this.buf=new Int16Array(64000)
  this.n=0;this.quiet=0;this.voice=0;this.seq=0
 }
 process(inputs){
  const input=inputs[0][0]
  if(!input)return true
  for(const x of input){
   this.sum+=x;this.count++;this.phase+=16000
   if(this.phase<sampleRate)continue
   this.phase-=sampleRate
   const v=this.sum/this.count;this.sum=this.count=0
   const s16=Math.max(-32768,Math.min(32767,v*32767))
   if(this.streamMode){
    this.streamBuf[this.n++]=s16
    if(this.n===this.frameSize){
     const b=this.streamBuf.slice(0,this.n).buffer
     this.port.postMessage({pcm:b,seq:++this.seq,stream:true},[b])
     this.n=0
    }
    continue
   }
   // Legacy fallback (only when useSileroVad=false)
   this.buf[this.n++]=s16
   if(Math.abs(v)>.013){this.quiet=0;this.voice++}else this.quiet++
   if(this.n===this.buf.length||((this.n>32000&&this.quiet>6400)||(this.n>41600&&this.quiet>2560))){
    if(this.voice>250){const b=this.buf.slice(0,this.n).buffer;this.port.postMessage({pcm:b,seq:++this.seq,stream:false},[b])}
    this.n=this.voice=this.quiet=0
   }
  }
  return true
 }
}
registerProcessor('pcm',PCM)


