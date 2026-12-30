(()=>{
// Match whole controls only. Prose, embedded links, usernames and chat keep their own translation path.
const navigation='nav,[role=navigation],[role=menu],[role=menubar],[role=tablist],menu'
const control='a[href],button,[role=link],[role=button],[role=menuitem],[role=tab],[role=switch],summary'
const common=new Map(Object.entries({
 follow:'关注',home:'首页',explore:'探索',search:'搜索',notifications:'通知',messages:'消息',chat:'聊天',chats:'聊天',calls:'通话',
 following:'正在关注',followers:'关注者',bookmarks:'书签',history:'历史记录',profile:'个人资料',settings:'设置',
 more:'更多',help:'帮助',account:'账号',privacy:'隐私',security:'安全',preferences:'偏好设置',activity:'动态',
 'for you':'为你推荐',communities:'社区',subscriptions:'订阅',trending:'热门',posts:'帖子',replies:'回复',likes:'喜欢',
 posted:'有新帖','new posts':'有新帖','show new posts':'显示新帖','show posts':'显示新帖','see new posts':'查看新帖',
 "what's happening":'有什么新鲜事','who to follow':'推荐关注','live on x':'正在直播',
 media:'媒体',inbox:'收件箱',drafts:'草稿',saved:'已保存',library:'资料库',downloads:'下载',money:'资金',
 wallet:'钱包',payments:'支付',earnings:'收益',lists:'列表', 'sign in':'登录','log in':'登录','sign out':'退出登录',
 'log out':'退出登录','sign up':'注册','show more':'显示更多','show less':'收起','edit profile':'编辑个人资料',
 ram:'内存',memory:'内存',disk:'磁盘',storage:'存储',region:'区域',resources:'资源',available:'可用',included:'已包含',
 'outbound network':'出站网络','create machine':'创建云主机','upgrade to pro':'升级专业版'
}))
const actions=new Map(Object.entries({
 post:'发布',reply:'回复',send:'发送',repost:'转发',share:'分享',follow:'关注',unfollow:'取消关注',like:'点赞',
 save:'保存',cancel:'取消',close:'关闭',back:'返回',next:'下一步',submit:'提交',apply:'应用',open:'打开',
 edit:'编辑',delete:'删除',remove:'移除',copy:'复制',mute:'静音',unmute:'取消静音'
}))
const specialized={
 player:{'go live':'回到直播',live:'直播',play:'播放',pause:'暂停',previous:'上一个',next:'下一个',speed:'播放速度',quality:'画质',captions:'字幕',subtitles:'字幕',advanced:'高级',auto:'自动',source:'原画','closed captions':'隐藏式字幕','popout player':'弹出播放器','view keyboard shortcuts':'查看快捷键','report playback issue':'报告播放问题','always show events':'始终显示事件'},
 creator:{'go live':'开始直播',live:'直播',stream:'推流',studio:'创作中心',publish:'发布',schedule:'定时发布'},
 finance:{money:'资金',balance:'余额',transfer:'转账',deposit:'存款',withdraw:'提现',account:'账户',statement:'对账单',history:'交易记录'},
 development:{branch:'分支',commit:'提交',issues:'议题',release:'发布版本',fork:'派生',history:'提交历史',profile:'性能分析',build:'构建',image:'镜像',review:'核对',ram:'内存',disk:'磁盘',region:'区域'},
 cloud:{image:'系统镜像',review:'配置核对',ram:'内存',vcpu:'vCPU',disk:'磁盘',storage:'存储',region:'区域',machine:'云主机',network:'网络',resources:'资源',small:'小型',medium:'中型',large:'大型'},
 social:{block:'屏蔽',report:'举报',mute:'屏蔽动态',unmute:'取消屏蔽动态',post:'帖子',profile:'个人主页',following:'关注动态',money:'资金'}
}
const domains={player:'播放器',creator:'创作者后台',finance:'账户资金',development:'代码开发',cloud:'云主机配置',social:'社交平台'}
function domain(item,nav){
 const area=item.closest('[role=toolbar],[role=group],[role=dialog],figure,form')||nav
 const hint=[item.getAttribute('aria-label'),area?.getAttribute('aria-label'),area?.getAttribute('title')].join(' ')
 if(area?.querySelector('video,audio')||item.closest('video,audio,[aria-label*="player" i],[data-a-target*="player" i],[class*="player-settings" i]')||/player|playback/i.test(hint))return 'player'
 if(/creator|broadcast|stream manager/i.test(hint))return 'creator'
 if(/banking|payments|billing|wallet/i.test(hint))return 'finance'
 if(/developer tools|repository|source control/i.test(hint))return 'development'
 if(/\b(?:vcpu|gib|mib|linux|docker|kubernetes|instance|machine|vm|cloud|gpu)\b/i.test(hint+' '+(document?.title||'')))return 'cloud'
 if(!area)return ''
 // Use structural evidence only. Do not copy surrounding user text into model prompts.
 const has=s=>area.querySelector(s)
 if(has('[aria-label*="playback" i],[aria-label*="volume" i]')&&has('[aria-label*="seek" i],[aria-label*="pause" i]'))return 'player'
 if(has('a[href*="/broadcast"],a[href*="/studio/stream"]'))return 'creator'
 if(has('a[href*="/transactions"],a[href*="/billing/"]')&&has('a[href*="/balance"],a[href*="/payments"]'))return 'finance'
 if(has('a[href*="/commits"],a[href*="/branches"]')&&has('a[href*="/pulls"],a[href*="/issues"]'))return 'development'
 if(has('a[href*="/notifications"]')&&has('a[href*="/messages"],a[href*="/chat"],a[href*="/compose/"]'))return 'social'
 return ''
}
const products=new Set([
 'Grok','ChatGPT','Claude','Gemini','Copilot','GitHub','YouTube','Reddit','Twitch','Discord','TikTok','PayPal','WhatsApp','Instagram',
 'Linux','macOS','MacOS','Ubuntu','Debian','Alpine','Docker','Kubernetes','GPU','CPU','vCPU','VCPU','TPU','NPU','VRAM',
 'GiB','MiB','KiB','TiB','GB','MB','KB','TB','SSD','NVMe','HDD','SSH','API','SDK','URL','HTTP','HTTPS','TCP','UDP','DNS','IP','JSON','SQL','HTML','CSS'
])
function isWindowsOsContext(text,scopeText=''){
 const all=String(text||'')+' '+String(scopeText||'')
 return /\bWindows\s+(?:1[01]|[78]|XP|Vista|NT|Server|Phone|CE|Home|Pro|Enterprise|Subsystem|Terminal|Defender|Update|Store|Hello)\b/i.test(all)
   ||/\bMicrosoft\s+Windows\b/i.test(all)
   ||/\b(?:on|for|under|using|install(?:ed)?\s+on|runs?\s+on|built\s+for)\s+Windows\b/i.test(all)
   ||/\b(?:macOS|Linux|Ubuntu|Debian|iOS|Android|WSL)\b/i.test(all)
}
const techUnitRe=/^\d+(?:\.\d+)?\s*(?:v?CPUs?|GiB|MiB|KiB|TiB|GB|MB|KB|TB|GHz|MHz|ms|fps|Mbps|Gbps)$/i
globalThis.dragonLabel=(el,text)=>{
 if(!el||text.length>48||!/[a-z]/i.test(text))return
 const item=el.closest(control)
 if(!item||item.closest('p,blockquote,figcaption,[contenteditable=true],[itemprop=author],[rel=author]'))return
 const nav=item.closest(navigation)
 const action=item.matches('button,[role=button],[role=switch],[role=menuitem],summary')
 const tab=item.matches('[role=tab]')
 const route=item.getAttribute('href')||''
 const compose=/\/(?:compose|create|submit)(?:\/|$|\?)/i.test(route)
 if(!nav&&!action&&!tab&&!compose&&!item.closest('header,aside,[role=toolbar],[role=dialog]'))return
 const norm=s=>s.replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
 const label=norm(text),key=label.toLowerCase()
 if(products.has(label)||techUnitRe.test(label))return {keep:true}
 if(label==='Windows'&&isWindowsOsContext(label,(item.closest?.('section,nav,aside,form,dialog,[role=tabpanel]')?.textContent||'').slice(0,240)))return {keep:true}
 let whole=norm(item.textContent)
 if(whole!==label&&item.querySelector('svg,[aria-hidden=true]')){
   const copy=item.cloneNode(true)
   for(const icon of copy.querySelectorAll('svg,[aria-hidden=true]'))icon.remove()
   whole=norm(copy.textContent)
 }
 if(whole!==label&&whole.replace(/^\d+\s*|\s*\d+$/g,'')!==label)return
 const lang=item.closest('[lang]')?.getAttribute('lang')||''
 if(lang&&!/^(en|zh|und)(-|$)/i.test(lang))return
 if(products.has(label)||/^[A-Z][a-z]+[A-Z]\w+$/.test(label))return {keep:true}
 const role=tab?'标签栏选项':compose||action?'操作按钮':nav?'导航菜单项':'界面链接'
 const scope=domain(item,nav)
 const account=/\/(?:users?|account|profile|settings)(?:\/|$)/i.test(route)
 let value
 if(tab&&key==='top')value='热门'
 else if(tab&&key==='latest')value='最新'
 else if(tab&&key==='people')value='用户'
 else if(key==='post'&&tab)value='帖子'
 else if(key==='post'&&(compose||action))value='发布'
 else if(key==='posted')value='有新帖'
 else if(key==='following'&&action)value='已关注'
 else if(scope&&Object.hasOwn(specialized[scope],key))value=specialized[scope][key]
 else if(key==='profile'&&(account||nav))value='个人主页'
 else if(key==='following'&&nav&&!action)value='关注动态'
 else if(key==='go live'&&!scope)return {keep:true}
 else if(action||compose)value=actions.get(key)
 value??=common.get(key)
 if(!scope||scope==='social'||scope==='creator')value??=globalThis.dragonSocialLabels?.get(key)
 if(value)return {value}
 if(!/^[a-z][a-z '’-]*$/i.test(label)||label.length<3||!lang&&!label.includes(' '))return
 // Round-12: NEVER pass verbose instructional sentences (which caused "这是 Linux 的标签栏选项..." prompt leakage!);
 // use compact 4-6 char domain/role cue only! P0-5/P0-6: emit domainHint separately so L0 routes to ui/domain cleanly.
 return {context:(domains[scope]||(account?'账号管理':'网站界面'))+'·'+role,domainHint:'ui'}
}

// Round-13 V3 Stage A3: deterministic 0ms front-end template translation (0 GPU / 0 IPC).
// Exact digit & @handle fidelity; handles high-frequency social timestamps, counts, and action lines.
const _unitZh={
 s:'秒',sec:'秒',secs:'秒',second:'秒',seconds:'秒',
 m:'分钟',min:'分钟',mins:'分钟',minute:'分钟',minutes:'分钟',
 h:'小时',hr:'小时',hrs:'小时',hour:'小时',hours:'小时',
 d:'天',day:'天',days:'天',
 w:'周',wk:'周',wks:'周',week:'周',weeks:'周',
 mo:'个月',mon:'个月',mos:'个月',month:'个月',months:'个月',
 y:'年',yr:'年',yrs:'年',year:'年',years:'年'
}
const _metricZh={
 view:'次观看',views:'次观看',
 like:'赞',likes:'赞',
 reply:'条回复',replies:'条回复',
 comment:'条评论',comments:'条评论',
 repost:'次转发',reposts:'次转发',
 retweet:'次转推',retweets:'次转推',
 share:'次分享',shares:'次分享',
 bookmark:'次收藏',bookmarks:'次收藏',
 follower:'位关注者',followers:'位关注者',
 following:'正在关注',
 subscriber:'位订阅者',subscribers:'位订阅者',
 member:'位成员',members:'位成员',
 vote:'票',votes:'票',
 upvote:'赞同',upvotes:'赞同',
 watching:'人正在观看','watching now':'人正在观看',
 viewer:'位观众',viewers:'位观众',
 online:'人在线',
 commit:'次提交',commits:'次提交',
 star:'星标',stars:'星标',
 fork:'派生',forks:'派生',
 contributor:'位贡献者',contributors:'位贡献者',
 issue:'个议题',issues:'个议题',
 result:'条结果',results:'条结果',
 item:'项',items:'项',
 post:'篇帖子',posts:'篇帖子',
 quote:'次引用',quotes:'次引用',
 impression:'次展示',impressions:'次展示'
}
const _agoRe=/^(?:(updated|edited|posted|created|last updated|published)\s+)?(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|wks?|months?|mos?|years?|yrs?|s|m|h|d|w|y)\s+ago$/i
const _metricRe=/^([\d,]+(?:\.\d+)?\s*[KMBkmb]?)\s+(watching now|views?|likes?|repl(?:y|ies)|comments?|reposts?|retweets?|shares?|bookmarks?|followers?|following|subscribers?|members?|votes?|upvotes?|watching|viewers?|online|commits?|stars?|forks?|contributors?|issues?|results?|items?|posts?|quotes?|impressions?)$/i
const _replyToRe=/^replying to\s+(@[A-Za-z0-9_]{1,32}(?:(?:\s*,\s*|\s+and\s+)@[A-Za-z0-9_]{1,32})*)$/i
const _repostedByRe=/^(reposted|retweeted|pinned)\s+by\s+(.{1,48})$/i
const _showMoreRe=/^(show|view|see)\s+(\d[\d,]*)\s+(more\s+)?(repl(?:y|ies)|comments?|posts?|tweets?|results?|items?)$/i
globalThis.dragonTemplateTranslate=text=>{
 if(typeof text!=='string')return null
 const t=text.replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
 if(!t||t.length>72)return null
 const low=t.toLowerCase()
 if(low==='just now')return '刚刚'
 if(low==='yesterday')return '昨天'
 if(low==='today')return '今天'
 if(low==='pinned')return '置顶'
 if(low==='pinned post'||low==='pinned tweet')return '置顶帖子'
 if(low==='edited')return '已编辑'
 if(low==='sponsored'||low==='promoted')return '推广'
 let m=_agoRe.exec(t)
 if(m){
   const verbMap={updated:'更新于',edited:'编辑于',posted:'发布于',created:'创建于','last updated':'最后更新于',published:'发表于'}
   const u=_unitZh[m[3].toLowerCase()]
   if(u)return (m[1]?verbMap[m[1].toLowerCase()]+' ':'')+m[2]+' '+u+'前'
 }
 m=_metricRe.exec(t)
 if(m){
   const num=m[1].replace(/\s+/g,'')
   const lbl=_metricZh[m[2].toLowerCase()]
   if(lbl)return num+' '+lbl
 }
 m=_replyToRe.exec(t)
 if(m)return '回复 '+m[1].replace(/\s+and\s+/i,' 和 ')
 m=_repostedByRe.exec(t)
 if(m){
   const v=m[1].toLowerCase()
   return '由 '+m[2].trim()+(v==='pinned'?' 置顶':v==='retweeted'?' 转推':' 转发')
 }
 m=_showMoreRe.exec(t)
 if(m){
   const act={show:'显示',view:'查看',see:'查看'}[m[1].toLowerCase()]
   const more=m[3]?'更多 ':''
   const noun=m[4].toLowerCase().startsWith('repl')?'条回复':m[4].toLowerCase().startsWith('comment')?'条评论':m[4].toLowerCase().startsWith('post')||m[4].toLowerCase().startsWith('tweet')?'篇帖子':m[4].toLowerCase().startsWith('result')?'条结果':'项'
   return act+(more?'另外 ':' ')+m[2]+' '+noun
 }
 return null
}
})()
