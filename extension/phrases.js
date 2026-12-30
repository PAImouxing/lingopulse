// Game terminology adapted from dsopas/emoji-translator, dictionaries/slang_en.json
// e73f9c26c9d2fbe2f33bf73d1d20936b660eb3c2. Chinese wording and stream rules are local.
globalThis.chatPhrase=(()=>{
 const games={
  afk:'暂时离开',smurf:'开小号炸鱼',camping:'蹲点',toxic:'嘴太毒了','bullet sponge':'血厚得像个子弹海绵',
  ganking:'抓人',poggers:'太强了！',aimbot:'自瞄挂',buff:'加强',nerf:'削弱',ragequit:'破防退游戏了',
  hud:'游戏界面', 'easter egg':'彩蛋',grinding:'刷资源',dlc:'追加内容',flaming:'开喷了'
 }
 const phrases=new Map(Object.entries({...games,
  'gn':'晚安','good night':'晚安','bye':'拜拜','pointless':'没意义','launch it':'启动吧','lmaoo':'笑死我了','lmaooo':'笑死我了','take a walk':'去走走吧',
  'lol':'哈哈哈','lmao':'笑死我了','lmfao':'笑死我了','wtf':'什么鬼？','no way':'不会吧！','no way bro':'不会吧，兄弟！',
  'ggs':'打得好！','ez':'轻轻松松','fr':'真的','bruh what':'哥们，啥情况？','fr fr':'真的，没骗你。',
  'true':'确实','facts':'说得对','sus':'有点可疑','huh':'啊？','nah':'不是吧','nahh':'不是吧',
  'omg':'天啊','yep':'对','yup':'对','same':'我也是','idk':'我不知道','ngl':'说真的',
  'nice shot':'好枪！','hesright':'他说得对','classic':'太典了','banger':'太赞了',
  'happy new year chat':'各位新年快乐！',
  'pogu live':'终于开播了！','live pogu':'终于开播了！','oooo live':'哇，开播了！',
  'gigachad dad':'老爸太帅了','cinema holy':'我去，太精彩了！','lockin':'认真点！',
  'gatekeeping':'给人设门槛','prompting':'写提示词','early stream':'今天开播真早','bad take':'什么烂观点',
  'send it':'冲！','let him cook':'让他发挥','let her cook':'让她发挥','let them cook':'让他们发挥',
  'bro is cooking':'这哥们有点东西','hes cooking':'他开始秀了','he is cooking':'他开始秀了',
  'chat is cooked':'弹幕区没救了','im cooked':'我完了','were cooked':'我们完了','hes cooked':'他完了',
  'bro is cooked':'这哥们完了','im dead':'笑死我了','im crying':'笑哭了','he fell off':'他不如以前了',
  'fell off':'不如以前了','no shot':'不可能吧！','aint no way':'不会吧！','there is no way':'不可能吧！',
  'theres no way':'不可能吧！','so bad':'太烂了','ez clap':'轻松拿下','sez u':'你还好意思说别人',
  'let em cook':'让他们发挥','lock in':'认真点','locked in':'进入状态了','we are so back':'我们又回来了',
  'its over':'完了','its so over':'彻底完了','its real':'是真的','its not':'才不是','based':'够有种',
  'on god':'我发誓','frfr':'真的真的','no cap':'真没吹','cap':'瞎扯','thats cap':'瞎扯','w take':'说得好',
  'l take':'什么烂观点','common w':'又赢了','rare w':'难得赢一次','common l':'又输了',
  'he is right':'他说得对','hes right':'他说得对','youre right':'你说得对','hes wrong':'他说错了',
  'true true':'对对对','do it':'干吧','go back':'回去','play it':'放出来','buy it':'买吧',
  'happy new year':'新年快乐','what did i miss':'我错过什么了？','what game is this':'这是什么游戏？',
  'turn it up':'声音调大点','turn it down':'声音调小点','youre muted':'你麦没开','mic muted':'麦克风静音了',
  'audio delay':'声音有延迟','good one':'好梗','lil bro':'老弟','holy':'我去','bruh':'哥们……',
  'tbh':'说实话','imo':'我觉得','imho':'我个人觉得','smh':'真无语','rn':'现在','ikr':'就是说啊',
  'lmk':'告诉我一声','mb':'我的锅','gg wp':'打得漂亮','glhf':'祝好运，玩得开心','dogshit game':'什么破游戏',
  'skill issue':'纯属技术不行','touch grass':'出去透透气吧','we take those':'这也算赢','crazy':'太离谱了'
 }))
 return raw=>{
   if(raw.length>256)return
   const k=raw.normalize('NFC').replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim().replace(/(?:\s+(?:wideOmE|NotLikeThis|BeerCat|PepeLaugh|Aware|Kappa))+$/,'').toLowerCase().replace(/[’']/g,'').replace(/[.!?！。？]+$/u,'').trim()
   if(phrases.has(k))return phrases.get(k)
   if(/^no{3,}$/.test(k))return '不——！'
   if(/^l(?:mf|m)ao{2,}$/.test(k))return '笑死我了'
   const view=k.match(/^(?:thats |that is |what )?(?:a |an )?(wild|bad|hot|terrible|great|good|crazy|non[- ]coder) take(?: (?:xqc|bro|dude))?$/)
   if(view)return ({wild:'这观点够离谱的',bad:'这观点不太行',terrible:'这观点太糟了',hot:'这观点挺有争议',great:'说得好',good:'有道理',crazy:'这观点太离谱了','non coder':'一听就是外行的看法','non-coder':'一听就是外行的看法'})[view[1]]
   const reaction=k.match(/^(?:live early|early stream|streaming early|early live) (?:no shot|no way|aint no way)$/)
   if(reaction)return '居然这么早就开播了？！'
   const take=k.match(/^(?:5head )?rare (x|xqc|[a-z0-9_]{2,20}) take$/)
   if(take)return (k.startsWith('5head ')?'高见！':'')+(take[1]==='x'?'X':take[1])+' 难得这么说'
   const timeout=raw.match(/^(\w{1,25}) has been timed out for (\d+) (second|minute|hour)s?\.?$/i)
   if(timeout)return timeout[1]+' 被禁言 '+timeout[2]+({second:' 秒',minute:' 分钟',hour:' 小时'})[timeout[3].toLowerCase()]
   const part=k.match(/^part (\d+)$/)
   if(part)return '第 '+part[1]+' 部分'
   const repeat=k.match(/^(.{2,32})(?: \1){1,10}$/)
   if(repeat&&phrases.has(repeat[1]))return phrases.get(repeat[1])+' ×'+((k.length+1)/(repeat[1].length+1))
 }
})()
