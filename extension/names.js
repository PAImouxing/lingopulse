(()=>{
// Keep version, tier, and known element/codename suffixes attached to an identified product.
// Never reserve standalone common words like "plus" or "neon" on their own.
const ELEM_CODENAMES='(?:Neon|Argon|Krypton|Xenon|Radon|Helium|Lithium|Carbon|Silicon)'
const names=[
 /Chat[ \t]?GPT(?:[ \t]+(?:Plus|Pro|Go|Business|Team|Enterprise|Edu|Free|Health))?/i,
 new RegExp(`(?:OpenAI[ \\t]+)?(?:GPT(?:[- ]?\\d+(?:\\.\\d+)*[a-z]?|-[A-Z][A-Za-z0-9]*(?:-\\d+(?:\\.\\d+)*)*)|o[134](?=-mini|[ \\t]+(?:mini|pro)))(?:[- ](?:mini|nano|turbo|pro|codex|high|thinking|instant|${ELEM_CODENAMES})){0,4}`,'i'),
 new RegExp(`Claude(?:[ \\t-]+(?:Code|Pro|Max|Team|Enterprise|Opus|Haiku|Sonnet|\\d+(?:\\.\\d+)?[x]?|${ELEM_CODENAMES})){0,4}`),
 new RegExp(`(?:Google[ \\t]+)?Gemini(?:[ \\t-]+(?:Advanced|Flash|Lite|Pro|Ultra|Nano|Live|Thinking|Preview|\\d+(?:\\.\\d+)?|${ELEM_CODENAMES})){0,4}`),
 /Google AI (?:Plus|Pro|Ultra)|GitHub (?:Copilot(?: Pro\+?| Business| Enterprise)?|Actions)|Microsoft 365(?: Copilot)?|Visual Studio Code|YouTube Premium|Adobe Creative Cloud|Unreal Engine(?: \d+(?:\.\d+)?)?/,
 new RegExp(`(?:DeepSeek|Qwen|Llama|Grok|Mistral)(?:[ -]?(?:V?\\d+(?:\\.\\d+)*[Bb]?|R\\d+|Coder|Plus|Max|Chat|Pro|Instruct|Turbo|${ELEM_CODENAMES})){0,4}`),
 // Unknown model codenames paired with an element suffix (e.g. "Helios 7 Krypton") or dash-version ID (e.g. "Zeta-99X", "Vektor-12Z", "Neutrino-2", "HY-MT1.5-1.8B").
 new RegExp(`[A-Z][a-z]{2,}[ \\t-]+\\d+(?:\\.\\d+)?[ \\t-]+${ELEM_CODENAMES}`),
 /\bHY-MT\d+(?:\.\d+)*(?:-\d+(?:\.\d+)?[BMK])?\b/,
 /\b(?!Listing|Step|Part|Chapter|Section|Table|Figure|Week|Day|Phase|Round|Tier|Level|Grade|Item|Rule|Page|Line|Row|Col|Year|Month|Model|Version|Type|Class|Stage|Group|Case|Test|Task|Track|Block|Unit|Note|Figure)[A-Z][a-z]{2,}-\d+(?:\.\d+)*(?:[A-Za-z0-9.-]*[A-Za-z0-9])?\b/,
 /OpenAI(?: Developers)?|Codex|Anthropic|Perplexity(?: Pro)?|Midjourney|Hugging Face|GitHub|GitLab|Blender|Photoshop|Twitch|Discord|Spotify|Netflix|Canva|CapCut|Disney\+|Microsoft|Android|macOS|iOS|Windows 1[01]|NVIDIA|GeForce RTX \d{4}(?: Ti)?|Tesseract\.js|Abstract Wikipedia/,
 /[A-Z][a-z]+(?:[A-Z][a-z]+){2,}/
]
const patterns=names.map(re=>new RegExp('(?<![a-zA-Z0-9_@#])(?:'+re.source+')(?![a-zA-Z0-9_])',re.flags+'g'))
function find(text){
 const ranges=[]
 for(const re of patterns)for(const m of text.matchAll(re)){
   const start=m.index,end=start+m[0].length
   if(ranges.some(r=>start<r.end&&end>r.start))continue
   ranges.push({start,end,name:m[0].replace(/^chat ?gpt/i,'ChatGPT')})
   if(ranges.length>=20)return ranges.sort((a,b)=>a.start-b.start)
 }
 return ranges.sort((a,b)=>a.start-b.start)
}
function prepare(text){
 if(!/[a-z]{2}/i.test(text)||/\bZXQ[A-Z]QXZ\b/i.test(text))return
 const hits=find(text)
 if(!hits.length)return
 let masked='',offset=0
 for(const [i,h] of hits.entries()){
   h.key='ZXQ'+String.fromCharCode(65+i)+'QXZ'
   masked+=text.slice(offset,h.start)+h.key
   offset=h.end
 }
 masked+=text.slice(offset)
 const restore=value=>{
   for(const h of hits){
     const re=new RegExp(h.key,'ig')
     if(value.match(re)?.length!==1)return
     value=value.replace(re,()=>h.name)
   }
   if(!/ZXQ[A-Z]QXZ/i.test(value))return value
 }
 const rest=masked.replace(/ZXQ[A-Z]QXZ/g,'')
 const standalone=!/\p{L}/u.test(rest)
 const labels={'pricing':'价格','plans':'订阅方案','plan':'套餐','subscription':'订阅','monthly':'月付','annual':'年付','yearly':'年付','upgrade to':'升级到','subscribe to':'订阅','free trial':'免费试用','per month':'每月','per year':'每年'}
 let direct=standalone?restore(masked):undefined
 if(!direct&&hits.length===1){
   const h=hits[0],before=text.slice(0,h.start).trim().toLowerCase(),after=text.slice(h.end).trim().toLowerCase()
   if(!before&&Object.hasOwn(labels,after))direct=h.name+' '+labels[after]
   if(!after&&Object.hasOwn(labels,before))direct=labels[before]+' '+h.name
 }
 return {hits,masked,restore,direct}
}
globalThis.dragonNames=prepare
})()
