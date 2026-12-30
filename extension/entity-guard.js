(()=>{
// Cross-site generic structured-identifier & non-translatable entity guard.
// Zero single-site domain hardcoding: uses semantic containers, DOM roles,
// link route shapes, icon semantics, monospace cues, and identifier morphology.
const CODE_TAGS='code,pre,kbd,samp,var'
const EDITOR_OR_CODE_VIEW='[role="textbox"],[role="combobox"],[role="searchbox"],[contenteditable]:not([contenteditable=false]),.cm-editor,.monaco-editor,.CodeMirror,.ace_editor,.blob-code,.blob-code-inner,.blob-wrapper,.react-code-lines,.react-code-line-contents,.highlight pre,.js-file-line-container'
const MATH_FORMULA_CONTAINER='math,.katex,mjx-container,.MathJax'
const HARD_SKIP_CONTAINER=CODE_TAGS+','+EDITOR_OR_CODE_VIEW+','+MATH_FORMULA_CONTAINER
const FILE_TREE_CONTAINER='[role="tree"],[role="treeitem"],[data-testid*="file-tree" i],[data-testid*="directory-tree" i],[data-testid*="file-browser" i],[aria-label*="file tree" i],[aria-label*="repository files" i],[aria-label*="breadcrumb" i],[data-testid*="breadcrumb" i],nav.breadcrumb,ol.breadcrumb,.breadcrumb,.react-directory-row-name-cell-large-screen,.react-directory-row-name-cell-small-screen,.react-directory-filename-column,.tree-item-file-name'
const PROFILE_NAME_CONTAINER='[data-a-target="side-nav-title"],[data-a-target="side-nav-card-title"],[data-a-target="user-display-name"],[itemprop="author"],[rel="author"],[class*="channel-name" i],[class*="ChannelName"],[class*="author-name" i],[class*="AuthorName"],.hnuser,a[href^="user?id="]'
const ACCOUNT_SWITCHER_CONTAINER='[data-testid="SideNav_AccountSwitcher_Button"],[data-testid*="account-switcher" i],[data-testid="User-Name"],[data-testid="UserName"],[data-testid="UserAvatar-Container"]'
const PROFILE_CARD_CONTAINER='[data-testid="UserCell"],[data-a-target="side-nav-card"]'
const COMMON_ORDINARY_WORDS=new Set([
  'apple','fire','king','queen','prince','princess','star','moon','sun','rose','lily','iris','daisy',
  'mark','will','may','june','april','march','august','grace','hope','faith','joy','love','peace',
  'stone','rock','gold','silver','iron','steel','ruby','jade','pearl','diamond','crystal','amber',
  'red','blue','green','black','white','pink','gray','grey','brown','purple','orange','yellow',
  'wolf','bear','lion','tiger','hawk','eagle','crow','raven','fox','cat','dog','duck','deer','fish','bird',
  'rain','snow','wind','cloud','storm','frost','ice','flame','spark','flash','light','dark','shadow','shade',
  'sky','sea','ocean','river','lake','hill','peak','wood','leaf','tree','flower','seed','grass','sage',
  'bread','milk','rice','cake','meat','salt','sugar','tea','coffee','beer','wine','water','honey','berry',
  'home','house','room','door','gate','wall','road','path','bridge','tower','castle','city','town','land','park',
  'book','page','note','line','word','name','sign','map','flag','card','coin','gift','ring','crown','bell','key',
  'lock','box','cup','hat','bag','pen','cap','hat','top','bot','mod','dev','pro','plus','max','min','ace',
  'time','day','night','life','world','earth','space','dream','sleep','mind','soul','heart','hand','head','eye','face',
  'voice','song','wave','sand','dust','ash','smoke','glass','paper','data','code','link','node','core','loop','edge',
  'flow','pulse','echo','drift','shift','drop','rise','fall','jump','dash','rush','burn','glow','fade','hide',
  'best','fast','cool','nice','good','real','true','free','open','safe','pure','wild','rich','poor','deep','high',
  'low','long','short','old','new','big','small','sweet','happy','lucky','calm','bold','smart','sharp','fresh',
  'clean','clear','bright','kind','fair','warm','cold','hot','soft','hard','loud','slow','late','early',
  'zero','one','two','three','four','five','six','seven','eight','nine','ten','first','last','next','back','left','right',
  'east','west','north','south','spring','summer','autumn','fall','winter',
  'angel','ghost','hero','boss','chief','chef','doc','sir','miss','bro','man','dude','mate','bud','pal','guy',
  'chat','team','crew','guys','folks','friend','family','people','everyone','someone','anyone','nobody',
  'help','save','play','stop','start','work','make','give','take','keep','hold','show','tell','find','read',
  'write','talk','call','look','feel','hear','know','need','want','wait','stay','move','walk','run','fly',
  'win','lose','miss','beat','lead','pass','push','pull','turn','done','dead','alive','magic','power','force',
  'welcome','thanks','thank','sorry','please','hello','congrats','cheers','goodbye','bye','alright',
  'speed','honor','glory','pride','trust','truth','fear','pain','rage','fury','hope','wish','care','luck',
  'alpha','beta','gamma','delta','omega','prime','ultra','super','mega','mini','micro','nano','hyper','nova'
])
const TREND_CONTAINER='[data-testid="trend"],[data-testid="trending-item"]'
const TREND_META_RE=/^(?:\d+(?:[.,]\d+)?[KMB]?\s*(?:posts?|tweets?|reposts?|views?)|trending(?:\s+in\b.*)?|promoted(?:\s+by\b.*)?|only\s+on\s+x|.+?\s*[·•]\s*trending|\d+\s*(?:h|m|d|s)\s+ago)$/i
const NAV_CHROME='nav,header,[role="tablist"],[role="menubar"],[role="menu"]'
const MONO_FONT_RE=/\b(?:ui-monospace|monospace|consolas|monaco|menlo|sfmono-regular|sf mono|fira code|jetbrains mono|cascadia|source code pro|dejavu sans mono|liberation mono|roboto mono|courier new|courier)\b/i
const FILE_LINK_HREF_RE=/\/(?:-\/)?(?:tree|blob|raw|resolve|files|browse|src)\/[^?#]+/i
const COMMIT_OR_PROSE_HREF_RE=/\/(?:commit|commits|pull|pulls|merge_requests|issues|discussions|releases|tags|compare|wiki|actions|projects|settings|security|insights|sponsors|packages|graphs|network)\b/i
const FILE_ICON_HINT_RE=/\b(?:directory|folder|file-directory|file-code|file-binary|file-symlink|file-text|file-zip|file-media|file-pdf|file-submodule|octicon-file|icon-folder|dir-icon|codicon-folder|codicon-file|tree-item-icon|entry-icon)\b/i
const UI_NAV_EXEMPT_RE=/^(?:settings|issues|pull requests|merge requests|releases|downloads|subscribe|unsubscribe|sign in|sign out|sign up|log in|log out|watch|watching|unwatch|star|starred|unstar|fork|forked|code|actions|projects|wiki|security|insights|packages|discussions|sponsors|home|explore|search|notifications|profile|menu|help|about|docs|documentation|pricing|overview|repositories|stars|followers|following|activity|models|datasets|spaces|community|branches|tags|commits|contributors|license|changelog|readme|history|blame|edit|raw|copy|download|upload|create|new|delete|remove|open|close|closed|merged|draft|save|cancel|apply|submit|back|next|previous|more|share|report|follow|unfollow|bookmark|bookmarks|library|drafts|inbox|messages|chat|calls|media|likes|replies|posts|lists|trending|analytics|billing|account|privacy|preferences|support|feedback|status|blog|contact|terms|cookies|dashboard|notifications|extensions|marketplace|sponsors|jobs|press|careers|api|cli|sdk)$/i
const NATURAL_SLASH_PAIRS=new Set([
  'and/or','yes/no','on/off','read/write','input/output','true/false','day/night','pass/fail',
  'men/women','he/she','she/he','his/her','her/his','him/her','win/loss','start/stop','up/down',
  'left/right','before/after','buy/sell','dark/light','light/dark','in/out','max/min','min/max',
  'old/new','new/old','hot/cold','high/low','low/high','fast/slow','big/small','good/bad',
  'open/close','push/pull','get/set','client/server','front/back','cpu/gpu','gpu/cpu','ram/rom',
  'encode/decode','import/export','upload/download','save/load','play/pause','enable/disable',
  'allow/deny','accept/reject','show/hide','add/remove','create/delete','lock/unlock','login/logout',
  'pros/cons','price/value','cost/benefit','speed/quality','name/value','date/time','audio/video',
  'text/image','title/body','email/phone','user/pass','w/o','n/a','a/b','i/o','r/w','q/a','b/w','c/o','s/n'
])
const COMMON_HYPHEN_WORDS=new Set([
  'real-time','full-screen','up-to-date','built-in','read-only','write-only','sign-in','sign-up',
  'log-in','log-out','follow-up','check-in','check-out','drop-down','pop-up','add-on','auto-save',
  'co-op','e-mail','re-run','non-stop','well-known','high-level','low-level','open-source',
  'cross-platform','end-to-end','step-by-step','one-to-one','two-factor','multi-line','single-line',
  'pre-trained','fine-tuned','dark-mode','light-mode','self-hosted','zero-cost','low-latency',
  'high-speed','long-running','short-term','long-term','side-by-side','all-in-one','out-of-the-box',
  'state-of-the-art','best-in-class','third-party','first-party','back-end','front-end','full-stack',
  'no-op','in-place','on-demand','auto-generated','user-friendly','high-quality','low-cost',
  'multi-modal','multi-lingual','cross-site','case-sensitive','non-empty','non-blocking','drag-and-drop',
  'copy-paste','pull-request','merge-request','command-line','right-click','left-click','double-click'
])
const TECH_KEBAB_SUFFIX_RE=/-(?:mcp|cli|sdk|api|ui|ux|db|rs|py|js|ts|mjs|cjs|jsx|tsx|go|ctl|svc|srv|bot|dev|ops|lab|ext|app|core|llm|ocr|asr|vad|tts|stt|gguf|onnx|int4|int8|fp16|bf16|fp32|cuda|wasm|rpc|grpc|http|tls|ssl|dns|cdn|ci|cd|k8s|tf|pt|hf|ms|v\d+)$/i
const KNOWN_FILE_EXT_RE=/\.(?:js|mjs|cjs|ts|mts|cts|tsx|jsx|py|pyi|pyx|rs|go|java|kt|kts|scala|c|h|cc|cpp|cxx|hpp|hh|cs|fs|vb|rb|php|pl|lua|r|swift|m|mm|dart|zig|nim|ex|exs|erl|hrl|clj|cljs|hs|ml|mli|sql|sh|bash|zsh|fish|ps1|psm1|bat|cmd|json|jsonc|json5|jsonl|ndjson|yaml|yml|toml|ini|cfg|conf|env|properties|xml|svg|html|htm|xhtml|css|scss|sass|less|styl|md|mdx|rst|adoc|txt|csv|tsv|parquet|arrow|sqlite|sqlite3|db|duckdb|lock|sum|mod|gradle|cmake|mak|mk|dockerfile|proto|graphql|gql|tf|tfvars|hcl|nix|vue|svelte|astro|wasm|wat|bin|pt|pth|ckpt|safetensors|gguf|onnx|trt|engine|pkl|npy|npz|h5|hdf5|tar|gz|tgz|bz2|xz|zip|7z|rar|whl|deb|rpm|dmg|exe|dll|so|dylib|a|lib|o|obj|pdf|png|jpg|jpeg|webp|gif|bmp|ico|avif|mp3|wav|flac|ogg|opus|m4a|mp4|webm|mov|mkv|avi|woff|woff2|ttf|otf|eot|map|log|patch|diff|pem|crt|key|pub|asc|gpg|sig|ipynb|rmd|tex|bib)$/i
const EXACT_UPPER_REPO_FILES=new Set([
  'DOCKERFILE','CONTAINERFILE','MAKEFILE','RAKEFILE','GEMFILE','PODFILE','PROCFILE',
  'VAGRANTFILE','JUSTFILE','TASKFILE','BREWFILE','JENKINSFILE','WORKSPACE','BUILD',
  'LICENSE','LICENCE','NOTICE','CHANGELOG','CODEOWNERS','AUTHORS','MAINTAINERS',
  'CONTRIBUTORS','SECURITY','PATENTS','COPYING','GOVERNANCE','SUPPORT','README','TODO'
])
const EXACT_MIXED_REPO_FILES=new Set([
  'Dockerfile','Containerfile','Makefile','Rakefile','Gemfile','Podfile','Procfile',
  'Vagrantfile','Justfile','Taskfile','Brewfile','Jenkinsfile','CMakeLists.txt',
  'BUILD.bazel','MODULE.bazel','CODEOWNERS','tsconfig.json','package.json','Cargo.toml',
  'pyproject.toml','go.mod','go.sum','pom.xml','build.gradle','docker-compose.yml'
])
const COMMON_DIR_NAMES=new Set([
  'src','lib','bin','pkg','cmd','internal','app','apps','api','apis','cli','sdk','core','common',
  'utils','util','helpers','hooks','types','interfaces','models','schemas','routes','router',
  'controllers','services','service','handlers','middleware','middlewares','components','pages',
  'views','layouts','templates','assets','public','static','media','images','icons','fonts','styles',
  'css','js','ts','scripts','script','tools','tool','tasks','build','dist','out','output','target',
  'vendor','node_modules','third_party','external','deps','packages','modules','plugins','extensions',
  'extension','host','core-rs','tests','test','spec','specs','__tests__','e2e','fixtures','mocks',
  'docs','doc','documentation','guides','examples','example','samples','sample','demos','demo',
  'recipes','recipe','benchmarks','bench','eval','evals','results','reports','logs','log','tmp',
  'temp','cache','data','datasets','dataset','corpus','weights','checkpoints','configs','config',
  'conf','etc','deploy','deployment','infra','terraform','k8s','helm','docker','containers',
  'ci','cd','workflows','actions','migrations','seeds','db','sql','proto','graphql','engine',
  'frontend','backend','web','mobile','desktop','server','client','worker','workers','jobs',
  'compute','runtime','kernel','kernels','include','headers','source','sources','notebooks','notebook',
  'cloud-kit','trial-package','baseline','snapshots','snapshot','patches','vendor','bin','sbin'
])
const HOTKEY_NAME='(?:Ctrl|Control|Alt|Option|Shift|Meta|Cmd|Command|Super|Win|⌘|⌥|⇧|⌃)'
const HOTKEY_KEY='(?:[A-Za-z0-9]|F(?:[1-9]|1[0-2])|Esc|Escape|Enter|Return|Tab|Space|Backspace|Delete|Del|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|Up|Down|Left|Right|[/.,;\'\\[\\]\\\\`=-])'
const HOTKEY_COMBO_RE=new RegExp(`^${HOTKEY_NAME}(?:\\s*\\+\\s*${HOTKEY_NAME})*\\s*\\+\\s*${HOTKEY_KEY}$`,'i')
const MAC_SYMBOL_HOTKEY_RE=/^[⌘⌥⇧⌃]+[A-Za-z0-9]$/
const ROW_META_RE=/\b(?:\d+\s*(?:bytes?|kb|mb|gb|tb|kib|mib|gib)|ago|yesterday|today|last\s+(?:week|month|year|day|hour)|commit|\d{4}-\d{2}-\d{2}|\d+\s*(?:s|m|h|d|w|mo|yr)s?\s+ago)\b/i
const DOTFILE_RE=/^\.[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const HANDLE_RE=/^@[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38})$/
const CLI_FLAG_RE=/^--?[A-Za-z][A-Za-z0-9_-]*(?:=[^\s]+)?$/
const API_ROUTE_RE=/^\/(?:api|v\d+|graphql|ws|wss|rest|rpc|oauth|auth|webhook|metrics|healthz?|readyz?)(?:\/[\w.:{}-]+)*\/?$/i
const REL_OR_ABS_PATH_RE=/^(?:\.{1,2}[\\/]|~[\\/]|[A-Za-z]:\\|\/[\w.@+-]+[\\/][\w.@+-]+|[\w.@+-]+(?:[\\/][\w.@+-]+)+\/?)$/
const OWNER_REPO_RE=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/
const VERSION_RE=/^v?\d+\.\d+(?:\.\d+)*(?:[-+][A-Za-z0-9.-]+)?$/i
const HEX_SHA_RE=/^[0-9a-f]{7,40}$/i
const SNAKE_CASE_RE=/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+$/
const SCREAMING_SNAKE_RE=/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const CAMEL_CASE_RE=/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+[A-Z0-9]*$/
const PASCAL_TECH_RE=/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/
const KEBAB_TOKEN_RE=/^[A-Za-z0-9][A-Za-z0-9._]*(?:-[A-Za-z0-9._]+)+$/
const SINGLE_TECH_TOKEN_RE=/^[A-Za-z0-9._/@:+-]{1,80}$/
const ABBREV_RE=/^(?:e\.g\.|i\.e\.|vs\.|etc\.|mr\.|mrs\.|ms\.|dr\.|prof\.|inc\.|ltd\.|co\.|jr\.|sr\.|st\.|no\.|fig\.|vol\.|pp\.)$/i

function clean(s){
  return String(s||'').replace(/\p{Cf}/gu,'').replace(/\s+/g,' ').trim()
}
function safeDecodePath(p){
  try{return decodeURIComponent(p)}catch{return p}
}
function isNaturalSlashPair(t){
  return NATURAL_SLASH_PAIRS.has(t.toLowerCase().replace(/^\/+|\/+$/g,''))
}
function isFileNameOrPath(t){
  if(!t||t.length>140||/\s/.test(t)||ABBREV_RE.test(t))return false
  if(EXACT_UPPER_REPO_FILES.has(t)||EXACT_MIXED_REPO_FILES.has(t))return true
  if(DOTFILE_RE.test(t))return true
  if(/^\.\.?$/.test(t))return true
  if(API_ROUTE_RE.test(t))return true
  if(/^\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._:{}-]+)+\/?$/.test(t))return true
  if(REL_OR_ABS_PATH_RE.test(t)&&!isNaturalSlashPair(t)){
// Avoid matching ordinary two-word English slash choices like "foo/bar" unless path-shaped
    const parts=t.replace(/[\\/]+$/,'').split(/[\\/]/)
    if(parts.length>=3||t.startsWith('.')||t.startsWith('/')||t.startsWith('~')||/^[A-Za-z]:\\/.test(t))return true
    if(parts.some(p=>p.startsWith('.')||/\d/.test(p)||p.includes('_')||p.includes('-')||KNOWN_FILE_EXT_RE.test(p)||COMMON_DIR_NAMES.has(p.toLowerCase())))return true
  }
  if(KNOWN_FILE_EXT_RE.test(t)&&!/^https?:\/\//i.test(t)){
    const base=t.split(/[\\/]/).pop()||t
    if(base.length>=3&&/^[A-Za-z0-9._-]+$/.test(base))return true
  }
  return false
}
function isCodeOrTechToken(t){
  if(!t||t.length>120||/\s/.test(t))return false
  if(CLI_FLAG_RE.test(t))return true
  if(SCREAMING_SNAKE_RE.test(t))return true
  if(SNAKE_CASE_RE.test(t))return true
  if(CAMEL_CASE_RE.test(t))return true
  if(PASCAL_TECH_RE.test(t)&&!UI_NAV_EXEMPT_RE.test(t))return true
  if(KEBAB_TOKEN_RE.test(t)){
    const low=t.toLowerCase()
    if(COMMON_HYPHEN_WORDS.has(low))return false
    if(TECH_KEBAB_SUFFIX_RE.test(low)||/\d/.test(t)||t.includes('.')||t.includes('_'))return true
    if((t.match(/-/g)||[]).length>=2&&!/^(?:[a-z]{2,8}-){2}[a-z]{2,8}$/.test(low))return true
  }
  return false
}
function isIdentityOrVersion(t,opts){
  if(!t||t.length>100||/\s/.test(t))return false
  if(HANDLE_RE.test(t))return true
  if(VERSION_RE.test(t))return true
  if(HEX_SHA_RE.test(t)&&(/\d/.test(t)||t.length>=12))return true
  if(OWNER_REPO_RE.test(t)&&!isNaturalSlashPair(t)){
    const parts=t.split('/')
    const hasTechShape=t.startsWith('@')||parts.some(p=>/[-_.\d]/.test(p)||/[a-z][A-Z]/.test(p)||COMMON_DIR_NAMES.has(p.toLowerCase()))
    if(hasTechShape)return true
    if(opts?.isExactHrefSlug)return true
  }
  return false
}
function isHotkey(t){
  if(!t||t.length>40)return false
  return HOTKEY_COMBO_RE.test(t)||MAC_SYMBOL_HOTKEY_RE.test(t)
}
function isProtectedText(raw,opts){
  const t=clean(raw)
  if(!t||t.length>140)return false
  if(isHotkey(t))return true
  if(opts?.inNav&&UI_NAV_EXEMPT_RE.test(t)&&!/[\\/_.]/.test(t))return false
// Allow title-case "Security"/"License" in general prose/UI; protect ALL-CAPS repo files outside nav/button chrome
  if(EXACT_UPPER_REPO_FILES.has(t)&&(opts?.inNav||opts?.inButton))return false
  if(isFileNameOrPath(t))return true
  if(isIdentityOrVersion(t,opts))return true
  if(isCodeOrTechToken(t))return true
  return false
}
function hasFileOrFolderIcon(el){
  if(!el||!el.querySelectorAll)return false
  const svgs=el.querySelectorAll('svg, [class*="icon" i], [data-icon]')
  for(const icon of svgs){
    const hint=[
      icon.getAttribute?.('aria-label')||'',
      icon.getAttribute?.('class')||'',
      icon.getAttribute?.('data-icon')||'',
      icon.getAttribute?.('data-testid')||'',
      icon.querySelector?.('title')?.textContent||''
    ].join(' ')
    if(FILE_ICON_HINT_RE.test(hint))return true
  }
  return false
}
function isAdjacentToFileIcon(el){
// Climb at most 2 wrappers inside the same cell/item so we never inspect the whole row or page.
  let cur=el
  for(let depth=0;depth<3&&cur;depth++){
    if(cur.matches?.('tr,[role="row"],table,tbody,thead,main,section,article,body,nav,header'))break
    if(hasFileOrFolderIcon(cur))return true
    const prev=cur.previousElementSibling
    if(prev&&(prev.tagName==='SVG'||hasFileOrFolderIcon(prev)))return true
    cur=cur.parentElement
  }
  return false
}
function isFileLinkAnchor(a,text){
  if(!a||a.tagName!=='A')return false
  const href=a.getAttribute?.('href')||''
  if(!href||COMMIT_OR_PROSE_HREF_RE.test(href))return false
  const aria=(a.getAttribute?.('aria-label')||'').toLowerCase()
  if(/\((?:directory|folder|file|symlink|submodule)\)/.test(aria)&&SINGLE_TECH_TOKEN_RE.test(text))return true
  if(!FILE_LINK_HREF_RE.test(href))return false
  if(isNaturalSlashPair(text)&&!aria.includes('directory')&&!aria.includes('file'))return false
  const pathPart=safeDecodePath(href.split(/[?#]/)[0]).replace(/\/+$/,'')
  const anchorText=clean(a.textContent).replace(/\/+$/,'')
  const nodeText=clean(text).replace(/\/+$/,'')
  if(!nodeText||nodeText.length>100)return false
// Natural language prose link (e.g. "Read the setup guide") must NOT be skipped!
  if(/\s/.test(anchorText)&&anchorText.split(' ').length>=3&&!isFileNameOrPath(anchorText))return false
  const segs=pathPart.split('/').filter(Boolean)
  const tail1=(segs.at(-1)||'').toLowerCase()
  const tail2=segs.length>=2?segs.slice(-2).join('/').toLowerCase():''
  const tail3=segs.length>=3?segs.slice(-3).join('/').toLowerCase():''
  const aLow=anchorText.toLowerCase(),nLow=nodeText.toLowerCase()
  if(aLow&&(aLow===tail1||aLow===tail2||aLow===tail3))return true
  if(nLow&&(nLow===tail1||nLow===tail2||nLow===tail3||segs.some(s=>s.toLowerCase()===nLow)))return true
  if(SINGLE_TECH_TOKEN_RE.test(anchorText)&&!UI_NAV_EXEMPT_RE.test(anchorText))return true
  return false
}
function isFirstCellOfFileRow(el,text){
  const cell=el.closest?.('td,[role="gridcell"]')
  if(!cell)return false
  const row=cell.closest?.('tr,[role="row"]')
  if(!row)return false
  const cells=[...row.querySelectorAll?.(':scope > td, :scope > [role="gridcell"]')||[]]
  if(!cells.length||cells[0]!==cell)return false
// Ensure this row looks like a file/directory listing (has icon in cell AND metadata in sibling cells)
  if(!cell.querySelector?.('svg')&&!hasFileOrFolderIcon(cell))return false
  if(!SINGLE_TECH_TOKEN_RE.test(text)||UI_NAV_EXEMPT_RE.test(text))return false
  const siblingText=cells.slice(1).map(c=>c.textContent||'').join(' ')
  if(ROW_META_RE.test(siblingText))return true
  if(hasFileOrFolderIcon(cell)&&(/^[a-z0-9._-]+$/.test(text)||COMMON_DIR_NAMES.has(text.toLowerCase())))return true
  return false
}
function isMonospaceIdentifier(el,text){
  if(!el||!text||text.length>120)return false
// Long natural-language prose in monospace blogs should still translate!
  const words=text.split(/\s+/).filter(Boolean)
  if(words.length>=5&&/[.!?]$/.test(text))return false
  if(words.length>=6)return false
  const inlineFont=el.getAttribute?.('style')||''
  let font=inlineFont
  if(!MONO_FONT_RE.test(font)&&typeof getComputedStyle==='function'){
    try{font=getComputedStyle(el).fontFamily||''}catch{}
  }
  if(!MONO_FONT_RE.test(font))return false
  if(UI_NAV_EXEMPT_RE.test(text)&&words.length===1)return false
  return SINGLE_TECH_TOKEN_RE.test(text)||isHotkey(text)||words.length<=3&&/^[A-Za-z0-9._:/\\=@$+-]+(?:\s+[A-Za-z0-9._:/\\=@$+-]+){0,2}$/.test(text)
}
function isExactOwnerRepoHref(a,text){
  if(!a||a.tagName!=='A'||!OWNER_REPO_RE.test(text)||isNaturalSlashPair(text))return false
  const href=a.getAttribute?.('href')||''
  if(!href)return false
  const p=safeDecodePath(href.replace(/^https?:\/\/[^/]+/i,'').split(/[?#]/)[0]).replace(/^\/+|\/+$/g,'')
  return !!p&&p.toLowerCase()===text.replace(/^\/+|\/+$/g,'').toLowerCase()
}
function isProfileOrChannelName(el,text){
  if(!el||!text||text.length>48)return false
// Account switcher / User-Name / avatar chips are structured identity even when rendered inside <button>
  if(el.closest?.(ACCOUNT_SWITCHER_CONTAINER)&&!UI_NAV_EXEMPT_RE.test(text))return true
  if(el.closest?.('button,[role="button"],[role="tab"],[role="menuitem"]'))return false
  if(el.closest?.(PROFILE_NAME_CONTAINER))return true
  if(UI_NAV_EXEMPT_RE.test(text))return false
  const card=el.closest?.(PROFILE_CARD_CONTAINER)
  if(card){
// Inside user recommendation / sidebar channel cards, protect display name links (e.g. a[href="/handle"])
// while keeping Follow buttons and bio sentences translatable.
    const a=el.closest?.('a[href]')
    if(a){
      const href=(a.getAttribute?.('href')||'').replace(/^https?:\/\/[^/]+/i,'').split(/[?#]/)[0]
      if(/^\/[A-Za-z0-9._-]{2,40}\/?$/.test(href)&&text.split(/\s+/).length<=4)return true
    }
  }
  const trend=el.closest?.(TREND_CONTAINER)
  if(trend&&!TREND_META_RE.test(text)&&!text.includes('·')&&!/[.!?]$/.test(text)){
    const words=text.split(/\s+/).filter(Boolean)
// Protect short proper-noun/brand trend headings (e.g. "Tibo", "README", "OpenAI", "Claude Code")
// while keeping metadata lines ("Technology · Trending", "12.4K posts") translatable.
    if(words.length<=3&&words.every(w=>/^[A-Z0-9#][A-Za-z0-9._+-]*$/.test(w))&&!/^(?:Technology|Sports|Entertainment|Business|News|Politics|Gaming|Music|Fashion|Trending|Videos?|Photos?)$/i.test(text)){
      return true
    }
  }
  return false
}
const COMPACT_REL_TIME_RE=/^\d{1,3}\s*(?:s|m|h|d|w|mo|y|yr|min|hr)$/i
const TIME_ELEMENT_SELECTOR='time,relative-time,local-time'
const TIME_IGNORED_DESC_SELECTOR='[data-dragon],script,style,noscript,template,button,svg,[hidden]'
const SOCIAL_TIME_META_CONTAINER='[data-testid="User-Name"],[data-testid="UserName"],[slot="credit-bar"],[data-testid="tweet"] header,shreddit-post header,[data-testid="tweet"] [data-testid="post-meta"],shreddit-post [data-testid="post-meta"]'
const STRICT_SOCIAL_STATUS_PATH_RE=/^\/(?:[A-Za-z0-9._-]{1,64}\/status(?:es)?\/\d+|r\/[A-Za-z0-9_]+\/comments\/[A-Za-z0-9]+|profile\/[^/]+\/post\/[A-Za-z0-9]+|@[A-Za-z0-9._-]+\/(?:posts?|statuses?)\/[A-Za-z0-9_-]+)(?:\/|$)/i
const GENERIC_SOCIAL_TIME_PATH_RE=/^\/(?:posts?|comments?|notes?|p)\/[A-Za-z0-9_-]+(?:\/|$)/i
const SOCIAL_TIME_LABEL_RE=/(?:\b\d{1,3}\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago\b|\bjust\s+now\b|\bposted\s+(?:today|yesterday|just\s+now)\b|\bposted\s+\d{1,3}\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?|mo|months?|y|yr|yrs|years?)\s+ago\b|\bposted\s+(?:at|on|about)\s+(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM))?\b|\d{4}-\d{2}-\d{2}\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}\b|\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\b|\d{1,3}\s*(?:s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|weeks?|mo|months?|y|yr|yrs|years?)\s+ago\b)|\bposted\s+(?:\d{4}-\d{2}-\d{2}\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2}\b)|\bpost\s+time\b|^\d{4}-\d{2}-\d{2}[T\s]\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:AM|PM|UTC|GMT|Z|[+-]\d{2}:?\d{2}))?$|^\d{1,2}:\d{2}(?:\s*(?:AM|PM))?\s*[·•,]\s*(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}$|(?:小时|分钟|秒|天|周|月|年)前|发布(?:时间|于))/i
function isHiddenTimeDescendant(node){
  if(!node||node.nodeType!==1)return false
  if(node.matches?.(TIME_IGNORED_DESC_SELECTOR))return true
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
function visibleElText(node,isRoot=true){
  if(!node)return ''
  if(node.nodeType===3)return node.data||''
  if(node.nodeType===1){
    if(!isRoot&&isHiddenTimeDescendant(node))return ''
    if(node.childNodes){
      let out=''
      for(const ch of node.childNodes)out+=visibleElText(ch,false)
      return out
    }
    return node.textContent||''
  }
  return ''
}
function extractHrefPathname(href){
  const raw=String(href||'').trim()
  if(!raw)return ''
  try{
    return new URL(raw,'https://x.invalid').pathname||''
  }catch{
    const noHost=raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i,'')
    const p=noHost.split(/[?#]/)[0]
    return p.startsWith('/')?p:'/'+p
  }
}
function isSocialTimeLink(el,anchor,rawT,scopeEl){
  const t=clean(rawT)
  if(!t||!COMPACT_REL_TIME_RE.test(t))return false
  if(el?.closest?.(TIME_ELEMENT_SELECTOR))return true
  if(anchor){
    if(el===anchor&&typeof anchor.querySelectorAll==='function'){
      const timeEls=[...anchor.querySelectorAll(TIME_ELEMENT_SELECTOR)].filter(node=>!isHiddenTimeDescendant(node))
      if(timeEls.length){
        const timeText=clean(timeEls.map(node=>visibleElText(node)).join(' '))
        if(timeText&&timeText===t)return true
      }
    }
    const pathname=extractHrefPathname(anchor.getAttribute?.('href')||'')
    if(STRICT_SOCIAL_STATUS_PATH_RE.test(pathname))return true
    if(GENERIC_SOCIAL_TIME_PATH_RE.test(pathname)){
      const ariaLabel=clean(anchor.getAttribute?.('aria-label')||'')
      const titleLabel=clean(anchor.getAttribute?.('title')||'')
      const hasSocialMeta=!!(
        anchor.closest?.(SOCIAL_TIME_META_CONTAINER)||
        scopeEl?.closest?.(SOCIAL_TIME_META_CONTAINER)||
        (ariaLabel&&SOCIAL_TIME_LABEL_RE.test(ariaLabel))||
        (titleLabel&&SOCIAL_TIME_LABEL_RE.test(titleLabel))
      )
      if(hasSocialMeta)return true
    }
  }
  return false
}
function shouldSkipText(el,raw){
  if(!el)return false
  const t=clean(raw)
  if(!t)return false
  if(el.isContentEditable||el.closest?.(HARD_SKIP_CONTAINER))return true
  if(isProfileOrChannelName(el,t))return true
  const inNav=!!el.closest?.(NAV_CHROME)
  const inButton=!!el.closest?.('button,[role="button"],[role="tab"],[role="menuitem"]')
  const anchor=el.closest?.('a[href]')
  if(isSocialTimeLink(el,anchor,t))return true
  const isExactHrefSlug=isExactOwnerRepoHref(anchor,t)
  if(isProtectedText(t,{inNav,inButton,isExactHrefSlug}))return true
// File/directory links across GitHub / GitLab / Gitee / Bitbucket / HuggingFace / ModelScope / self-hosted git
  if(anchor&&isFileLinkAnchor(anchor,t))return true
// Treeitem / breadcrumb containers (guard against long natural-language labels)
  if(el.closest?.(FILE_TREE_CONTAINER)){
    const words=t.split(/\s+/).filter(Boolean)
    if(words.length<=3&&t.length<=80&&!UI_NAV_EXEMPT_RE.test(t))return true
    if(isFileNameOrPath(t)||SINGLE_TECH_TOKEN_RE.test(t))return true
  }
// File/folder SVG icon next to short tech/lowercase name (outside nav chrome & exempt UI labels)
  if(!inNav&&SINGLE_TECH_TOKEN_RE.test(t)&&!UI_NAV_EXEMPT_RE.test(t)){
    if(isAdjacentToFileIcon(el))return true
    if(isFirstCellOfFileRow(el,t))return true
  }
// Monospace containers holding short technical identifiers / commands
  if(isMonospaceIdentifier(el,t))return true
  return false
}
function shouldSkipBlock(blk){
  if(!blk)return false
  if(blk.isContentEditable||blk.closest?.(HARD_SKIP_CONTAINER))return true
  const t=clean(blk.textContent)
  if(!t)return false
  const inNav=!!blk.closest?.(NAV_CHROME)
  const inButton=!!blk.closest?.('button,[role="button"],[role="tab"],[role="menuitem"]')
  if(isProtectedText(t,{inNav,inButton}))return true
  const words=t.split(/\s+/).filter(Boolean)
// File tree / breadcrumb block with short identifier text
  if(blk.closest?.(FILE_TREE_CONTAINER)&&words.length<=3&&t.length<=80&&!UI_NAV_EXEMPT_RE.test(t))return true
// Cell/list item whose whole content is a single file/directory link (e.g. .github/workflows split into spans)
  const anchors=blk.querySelectorAll?.('a[href]')||[]
  if(anchors.length===1){
    const a=anchors[0]
    const aText=clean(a.textContent)
    if(aText&&aText===t&&isFileLinkAnchor(a,aText))return true
  }
  if(!inNav&&words.length===1&&SINGLE_TECH_TOKEN_RE.test(t)&&!UI_NAV_EXEMPT_RE.test(t)){
    if(isAdjacentToFileIcon(blk)||isFirstCellOfFileRow(blk,t))return true
  }
  if(isMonospaceIdentifier(blk,t))return true
  return false
}
// Unified lossless sentence/clause chunker shared across content.js paths (prevents 600->360 silent truncation).
// Never splits inside [[n]] placeholder tokens.
function splitTranslationChunks(text,maxChars=320){
  const raw=String(text||'')
  if(!raw)return []
  if(raw.length<=maxChars)return [raw]
  const limit=Math.max(80,Number(maxChars)||320)
  const out=[]
  const sentences=raw.split(/(?<=[.!?。！？；;])\s+|\r?\n+/)
  let cur=''
  const pushHard=piece=>{
    let s=piece.trim()
    while(s.length>limit){
      let cut=s.lastIndexOf(' ',limit)
      if(cut<limit*0.45)cut=Math.max(s.lastIndexOf('，',limit),s.lastIndexOf(',',limit),s.lastIndexOf('、',limit),s.lastIndexOf('；',limit),s.lastIndexOf(';',limit))
      if(cut<limit*0.35)cut=limit
// Avoid cutting inside [[n]] placeholder markers (handles both '['|'[0]]' and '[[0]'|']' boundaries!)
      const openIdx=s.lastIndexOf('[[',cut)
      if(openIdx>=0){
        const closeIdx=s.indexOf(']]',openIdx)
        if(closeIdx>=0&&closeIdx+2>cut&&openIdx>0)cut=openIdx
      }
// Avoid splitting UTF-16 surrogate pairs (e.g. Emoji) across chunks.
      if(cut>0&&cut<s.length){
        const prevCh=s.charCodeAt(cut-1),nextCh=s.charCodeAt(cut)
        if(prevCh>=0xD800&&prevCh<=0xDBFF&&nextCh>=0xDC00&&nextCh<=0xDFFF)cut--
      }
      if(cut<=0)cut=Math.min(s.length,2)
      out.push(s.slice(0,cut).trim())
      s=s.slice(cut).trim()
    }
    if(s)out.push(s)
  }
  for(const unit of sentences){
    const u=unit.trim()
    if(!u)continue
    if(!cur){
      if(u.length<=limit)cur=u
      else pushHard(u)
    }else if(cur.length+1+u.length<=limit){
      cur+=' '+u
    }else{
      out.push(cur)
      if(u.length<=limit)cur=u
      else{cur='';pushHard(u)}
    }
  }
  if(cur)out.push(cur)
  return out
}

// L2 direct-reply target extraction (scoped strictly to the enclosing post/comment thread context, never whole page).
function getDirectReplyTargets(el){
  const targets=new Set()
  if(!el?.closest)return targets
  const addCandidate=name=>{
    const s=clean(name).replace(/^@/,'')
    if(!s||s.length<3||s.length>28)return
// Accept lowercase @handles too (e.g. @chubby); leadRe/trailRe still require capitalized vocative word in prose.
    if(!/^[A-Za-z][A-Za-z0-9_'-]{2,27}$/.test(s))return
    if(COMMON_ORDINARY_WORDS.has(s.toLowerCase()))return
    if(UI_NAV_EXEMPT_RE.test(s))return
    targets.add(s)
  }
  const container=el.closest('article,shreddit-comment,.comment,.reply,[data-testid="tweet"],[role="article"]')
  if(container){
// Direct "Replying to @handle" header inside the same article/comment
    const txt=(container.querySelector?.('[data-testid="socialContext"],.replying-to')?.textContent||'')
    for(const m of txt.matchAll(/@([A-Za-z0-9_]{3,28})/g))addCandidate(m[1])
// Paired display name of the immediate parent comment/article (e.g. previous sibling author in thread)
    const parentComment=container.parentElement?.closest?.('shreddit-comment,.comment,[data-testid="tweet"],article')
    if(parentComment&&parentComment!==container){
      const pAuth=parentComment.querySelector?.('[rel="author"],[itemprop="author"],[data-testid="User-Name"] a span,[data-testid="UserName"] span')
      if(pAuth?.textContent)addCandidate(pAuth.textContent.split(/\s+/)[0])
    }
// Same-container explicit parent-author chip or data attribute (when test/host attaches direct reply target)
    const explicit=container.getAttribute?.('data-reply-to-name')||el.getAttribute?.('data-reply-to-name')
    if(explicit)addCandidate(explicit)
// Reply-to link inside same article where header matches "Replying to"
    for(const a of container.querySelectorAll?.('a[href]')||[]){
      const parentTxt=clean(a.parentElement?.textContent||'')
      if(/^replying to\b/i.test(parentTxt)){
        const href=(a.getAttribute('href')||'').replace(/^\/+|\/+$/g,'')
        if(href&&!href.includes('/'))addCandidate(href)
      }
    }
  }
  return targets
}

// L2 vocative guard: lock ONLY direct-reply target names in standalone vocative position when NOT a common word.
// Returns { text, phMap } leaving ambiguous prose (e.g. "chubby cat", "Apple, nice update") untouched (L3 give-up).
function protectDirectVocatives(text,el,extraTargets){
  const src=String(text||'')
  const phMap=[]
  if(!src||src.length<3)return {text:src,phMap}
  const targets=getDirectReplyTargets(el)
  if(extraTargets){
    for(const cand of extraTargets){
      const s=clean(cand).replace(/^@/,'')
      if(s&&s.length>=3&&s.length<=28&&/^[A-Z][A-Za-z0-9_'-]{2,27}$/.test(s)&&!COMMON_ORDINARY_WORDS.has(s.toLowerCase())&&!UI_NAV_EXEMPT_RE.test(s)){
        targets.add(s)
      }
    }
  }
  if(!targets.size)return {text:src,phMap}
  const esc=s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  let out=src
  let nextPhIdx=0
  const allocPh=()=>{
    while(src.includes(`[[${nextPhIdx}]]`)||out.includes(`[[${nextPhIdx}]]`))nextPhIdx++
    return `[[${nextPhIdx++}]]`
  }
  for(const name of targets){
    const n=esc(name)
// Leading standalone vocative: "Chubby, you..." / "Hey Chubby!" / "Chubby?" / trailing "...thanks, Chubby!"
    const leadRe=new RegExp(`^((?:(?:hey|hi|hello|yo|ok|okay|well|oh|thanks|thank\\s+you|sorry|please|welcome|congrats|gg|rip)[,!\\s]+)?)\\b(${n})\\b(?=\\s*(?:[,:!?;\uff0c\uff1a\uff01\uff1f\uff1b]|$))`,'i')
    const trailRe=new RegExp('(,\\s*)\\b('+n+')\\b([!?.\\uff01\uff1f\u3002]*)$','i')
    let matched=false
    out=out.replace(leadRe,(full,prefix,tok)=>{
// Require capitalized name (avoid masking lowercase ordinary adjectives like "chubby, ..."!)
      if(!/^[A-Z]/.test(tok))return full
      if(matched)return full
      matched=true
      const ph=allocPh()
      phMap.push({ph,tok})
      return prefix+ph
    })
    if(!matched){
      out=out.replace(trailRe,(full,prefix,tok,suffix)=>{
        if(!/^[A-Z]/.test(tok))return full
        matched=true
        const ph=allocPh()
        phMap.push({ph,tok})
        return prefix+ph+suffix
      })
    }
  }
  return {text:out,phMap}
}

// Site-wide L0 domainHint enum inference using structural evidence ONLY (never pollutes semantic context).
// Emits only verified domain keys present in phrases.sqlite.
function inferDomainHint(el,kind='page',isChat=false,doc){
  if(isChat||kind==='chat')return 'live_community'
  if(kind==='ui')return 'ui'
  const d=doc||(typeof document!=='undefined'?document:null)
  if(!d)return 'general'
  try{
    if(d.querySelector?.('meta[name="citation_title"],[itemtype*="ScholarlyArticle" i],.katex,mjx-container,math'))return 'science'
    if(d.querySelector?.('.blob-code,.react-code-lines,[role="tree"],[data-testid="file-tree"],pre code')&&d.querySelector?.('a[href*="/issues"],a[href*="/commits"],a[href*="/pulls"],a[href*="/branches"]'))return 'software_ai'
    if(d.querySelector?.('[itemtype*="Product" i],form[action*="cart" i],[data-testid*="add-to-cart" i],[id*="add-to-cart" i]'))return 'ecommerce_logistics'
    if(d.querySelector?.('a[href*="/billing"],a[href*="/transactions"]')&&d.querySelector?.('a[href*="/balance"],a[href*="/payments"],[data-testid*="portfolio" i]'))return 'finance'
  }catch{}
  return 'general'
}

// Per-post high-precision soft domain routing (Route B minimal).
// Runs ONLY when kind==='post' and page-level inferDomainHint() returned 'general'.
// Requires >=2 independent unambiguous domain features; NEVER triggers on single polysemous everyday words.
const POST_SCIENCE_FEATURES=[
  /\bpost[- ]training quantization\b/i,
  /\bspeculative decoding\b/i,
  /\bkv[- ]cache\b/i,
  /\blocal\s+llms?\b|\b\d+k\s+context\b|\blarge language models?\b/i,
  /\bdropout regularization\b/i,
  /\bweight decay\b/i,
  /\b(?:over|under)fitting\b/i,
  /\b(?:batch|layer) normalization\b/i,
  /\b(?:validation set|training curve|held[- ]out prompts?)\b/i,
  /\bepoch\s+\d+\b/i,
  /\bmixture of experts\b/i,
  /\b(?:reward model|rlhf|direct preference optimization)\b/i,
  /\bretrieval[- ]augmented generation\b/i,
  /\bperplexity\b/i,
  /\b(?:zero|few)[- ]shot\b/i,
  /\b(?:kl divergence|cosine similarity|cross[- ]entropy loss)\b/i,
  /\bgradient clipping\b/i,
  /\binstruction following\b/i,
  /\b(?:ablation study|supervised fine[- ]tuning|hyperparameters?)\b/i,
  /\b(?:residual connection|multi[- ]head attention|positional encoding|contrastive learning)\b/i,
  /\b(?:causal mask|cross[- ]attention|flash[- _]attn\w*|flash attention|torch\.bfloat16)\b/i
]
const POST_SOFTWARE_AI_FEATURES=[
  /\b(?:daemonset|statefulset|kubernetes|k8s)\b/i,
  /\bcanary release\b/i,
  /\bblue[- ]green deployment\b/i,
  /\bzero[- ]downtime\b/i,
  /\breplication lag\b/i,
  /\bdatabase lock\b/i,
  /\bcontainer (?:image|runtime)\b/i,
  /\bdockerfile\b/i,
  /\bgit\s+(?:worktree|rebase|cherry-pick|bisect|stash|submodule)\b/i,
  /\bdetached\s+head\b|\breflog\b/i,
  /\bmerge conflict\b/i,
  /\bpull request\b/i,
  /\bidempotency key\b/i,
  /\bcircuit breaker\b/i,
  /\bfsync\b|\bwrite[- ]ahead log\b/i,
  /\brace condition\b/i,
  /\bthread pool\b/i,
  /\bdeadlock\b(?=.{0,80}\b(?:mutex|lock|thread|sql|db|database|txn|transaction|goroutine|process|async|worker|pool|race condition)\b)|\b(?:mutex|lock|thread|sql|db|database|txn|transaction|goroutine|process|async|worker|pool|race condition)\b.{0,80}\bdeadlock\b/i,
  /\bmemory leak\b/i,
  /\bfile descriptor\b/i,
  /\bgarbage collection\b(?=.{0,80}\b(?:jvm|gc|heap|allocator|runtime|pause|memory|python|java|go|rust|v8|node\.?js|object|pointer|thread|file descriptor|container)\b)|\b(?:jvm|gc|heap|allocator|runtime|pause|memory|python|java|go|rust|v8|node\.?js|object|pointer|thread|file descriptor|container)\b.{0,80}\bgarbage collection\b/i,
  /\bservice mesh\b/i,
  /\bmutual tls\b/i,
  /\bsidecar proxy\b/i,
  /\breverse proxy\b/i,
  /\brate limiting\b/i,
  /\bhealth checks?\b/i,
  /\bstructured logging\b|\bsigsegv\b|--no-cache\b/i,
  /\brollback\b(?=.{0,60}\b(?:cluster|prod|deploy|rollout|release|canary)\b)|\b(?:cluster|prod|deploy|rollout|release|canary)\b.{0,60}\brollback\b/i
]
function inferPostDomainHint(text,pageDomainHint='general'){
  const base=typeof pageDomainHint==='string'&&pageDomainHint.trim()?pageDomainHint.trim():'general'
  if(base!=='general')return base
  if(typeof text!=='string'||text.length<12)return 'general'
  const cleaned=text
    .replace(/```[\s\S]*?```/g,' ')
    .replace(/`[^`\n]+`/g,' ')
    .replace(/(?:https?:\/\/|www\.)\S+/gi,' ')
    .replace(/(^|[\s([{"'“‘])[@#][A-Za-z0-9_.-]+/g,'$1 ')
  let sciHits=0
  for(const re of POST_SCIENCE_FEATURES)if(re.test(cleaned))sciHits++
  let swHits=0
  for(const re of POST_SOFTWARE_AI_FEATURES)if(re.test(cleaned))swHits++
  if(swHits<2&&sciHits<2)return 'general'
  return sciHits>swHits?'science':'software_ai'
}

globalThis.dragonEntityGuard={
  CODE_TAGS,
  EDITOR_OR_CODE_VIEW,
  FILE_TREE_CONTAINER,
  ACCOUNT_SWITCHER_CONTAINER,
  MATH_FORMULA_CONTAINER,
  COMMON_ORDINARY_WORDS,
  isFileNameOrPath,
  isCodeOrTechToken,
  isIdentityOrVersion,
  isHotkey,
  isSocialTimeLink,
  isProtectedText,
  shouldSkipText,
  shouldSkipBlock,
  splitTranslationChunks,
  getDirectReplyTargets,
  protectDirectVocatives,
  inferDomainHint,
  inferPostDomainHint
}
})()
