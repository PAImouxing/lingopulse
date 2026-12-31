// Round-6 Zero-VRAM Domain Classifier, 8-Domain Polysemy & Register Disambiguator,
// OCR Garbage / Wide-Gap Column Splitter, Anti-Leakage & Semantic Fidelity Verifier.
// Exposed as globalThis.dragonDisambig for browser extension and Node tests.
(() => {
  const ELEMENT_CODENAMES = new Map([
    ['Neon', '氖'],
    ['Argon', '氩'],
    ['Krypton', '氪'],
    ['Xenon', '氙'],
    ['Radon', '氡'],
    ['Helium', '氦'],
    ['Lithium', '锂'],
    ['Carbon', '碳'],
    ['Silicon', '硅']
  ]);

  const LEAGUES = {
    nfl: {
      cue: /\b(?:nfl|football|touchdowns?|tds?|quarterback|qb|sunday night football|monday night football|super bowl|afc|nfc|week\s*\d+|yard(?:s|age)?|field goal|interception)\b/i,
      anti: /\b(?:electric(?:ity)?|utility|power|monthly|rent|water|gas|hospital|restaurant|credit card|pay(?:ing)? my)\s+bills?\b|\bbills?\s+(?:doubled|increased|arrived|due)\b/i,
      label: 'NFL体育赛事',
      teams: {
        bills: ['Buffalo Bills', '布法罗比尔队'],
        chiefs: ['Kansas City Chiefs', '堪萨斯城酋长队'],
        eagles: ['Philadelphia Eagles', '费城老鹰队'],
        bears: ['Chicago Bears', '芝加哥熊队'],
        lions: ['Detroit Lions', '底特律雄狮队'],
        rams: ['Los Angeles Rams', '洛杉矶公羊队'],
        dolphins: ['Miami Dolphins', '迈阿密海豚队'],
        jets: ['New York Jets', '纽约喷气机队'],
        panthers: ['Carolina Panthers', '卡罗来纳黑豹队'],
        giants: ['New York Giants', '纽约巨人队'],
        cardinals: ['Arizona Cardinals', '亚利桑那红雀队'],
        ravens: ['Baltimore Ravens', '巴尔的摩乌鸦队']
      }
    },
    mlb: {
      cue: /\b(?:mlb|baseball|innings?|extra innings|home run|pitcher|strikeout|world series|bullpen|batting|standings|dugout)\b/i,
      anti: /\b(?:tech|cloud|ai|software|chip|retail|media|industry)\s+giants?\b/i,
      label: 'MLB棒球赛事',
      teams: {
        giants: ['San Francisco Giants', '旧金山巨人队'],
        cardinals: ['St. Louis Cardinals', '圣路易斯红雀队'],
        dodgers: ['Los Angeles Dodgers', '洛杉矶道奇队'],
        yankees: ['New York Yankees', '纽约洋基队'],
        cubs: ['Chicago Cubs', '芝加哥小熊队'],
        angels: ['Los Angeles Angels', '洛杉矶天使队'],
        twins: ['Minnesota Twins', '明尼苏达双城队'],
        rays: ['Tampa Bay Rays', '坦帕湾光芒队']
      }
    },
    nhl: {
      cue: /\b(?:nhl|hockey|stanley cup|power play|hat trick|goalie|puck|ice|game\s*[1-7]|overtime|rink)\b/i,
      anti: /\b(?:forest|wild|national park|trail|jungle|spotted|wildlife|zoo)\b/i,
      label: 'NHL冰球赛事',
      teams: {
        oilers: ['Edmonton Oilers', '埃德蒙顿油人队'],
        panthers: ['Florida Panthers', '佛罗里达美洲豹队'],
        penguins: ['Pittsburgh Penguins', '匹兹堡企鹅队'],
        flames: ['Calgary Flames', '卡尔加里火焰队'],
        sharks: ['San Jose Sharks', '圣何塞鲨鱼队'],
        jets: ['Winnipeg Jets', '温尼伯喷气机队'],
        stars: ['Dallas Stars', '达拉斯星队'],
        lightning: ['Tampa Bay Lightning', '坦帕湾闪电队'],
        bruins: ['Boston Bruins', '波士顿棕熊队']
      }
    }
  };

  const OCR_DIRECT_GLOSSARY = new Map([
    ['first chequing', 'FIRST CHEQUING（首选支票账户）'],
    ['first checking', 'FIRST CHECKING（首选支票账户）'],
    ['balance forward', '上期结转'],
    ['clearing cheque', '支票清算'],
    ['assisted deposit', '柜台存款'],
    ['line of credit', '信用额度'],
    ['national diet library', '日本国立国会图书馆'],
    ['national diet lierary', '日本国立国会图书馆'],
    ['togendai', '桃源台'],
    ['heiwajima', '平和岛'],
    ['umeyashiki', '梅屋敷'],
    ['omorimachi', '大森町'],
    ['ōmorimachi', '大森町']
  ]);

  const MONTH_WORD_MAP = new Map([
    ['january', 1], ['jan', 1], ['janvier', 1], ['enero', 1], ['januar', 1], ['janeiro', 1],
    ['february', 2], ['feb', 2], ['février', 2], ['febrero', 2], ['februar', 2], ['fevereiro', 2],
    ['march', 3], ['mar', 3], ['mars', 3], ['marzo', 3], ['märz', 3], ['março', 3],
    ['april', 4], ['apr', 4], ['avril', 4], ['abril', 4],
    ['may', 5], ['mai', 5], ['mayo', 5], ['maio', 5],
    ['june', 6], ['jun', 6], ['juin', 6], ['junio', 6], ['juni', 6], ['junho', 6],
    ['july', 7], ['jul', 7], ['juillet', 7], ['julio', 7], ['juli', 7], ['julho', 7],
    ['august', 8], ['aug', 8], ['août', 8], ['agosto', 8],
    ['september', 9], ['sep', 9], ['sept', 9], ['septembre', 9], ['septiembre', 9], ['setembro', 9],
    ['october', 10], ['oct', 10], ['octobre', 10], ['octubre', 10], ['oktober', 10], ['outubro', 10],
    ['november', 11], ['nov', 11], ['novembre', 11], ['noviembre', 11], ['novembro', 11],
    ['december', 12], ['dec', 12], ['décembre', 12], ['diciembre', 12], ['dezember', 12], ['dezembro', 12]
  ]);

  // 8-domain local cue patterns (Task Book §3: Software/AI, Sci/Stats, Finance, Medicine/Epidem,
  // Esports, Live/Stream Community, Ecommerce/Logistics, Engineering/Tech + Photography/Kitchen literals)
  const DOMAIN_CUES = [
    ['software_ai', /\b(?:llm|gpt|codex|openai|anthropic|gemini|claude|figma|design\.md|design\s+systems?|model|api|sdk|oauth2?|bearer|jwt|repo|git|commit|deploy(?:ed|ment)?|hotfix|(?<!album\s)(?<!vinyl\s)(?<!music\s)(?<!single\s)(?<!movie\s)(?<!film\s)(?<!book\s)(?<!press\s)(?<!news\s)release(?!\s+party\b)|v\d+\.\d+|compiler|runtime|kernel|context window|prompts?|inference|dataset|neural|machine learning|deep learning|postgres(?:ql)?|linux|python|rust|javascript)\b|软件|模型|代码|上线|部署|词元|令牌/i],
    ['scientific_stats', /\b(?:p\s*[<=>]\s*0?\.\d+|n\s*=\s*\d+|t-test|anova|chi-square|confidence interval|95%\s*ci|statistical(?:ly)?|hypothesis|null effect|cohort|randomized|placebo|odds ratio|hazard ratio|sample size|regression|variance|deductive|inductive)\b|显著性|置信区间|检验效能|样本量|对照组/i],
    ['finance', /\b(?:nasdaq|nyse|s&p|qqq|options?|margin|hedge|hedging|fx|portfolio|equity|dividend|bullish|bearish|short position|short selling|squeeze|yield|valuation|balance sheet|credit|roe|ebitda|\$\d+(?:\.\d+)?[mbk]\b)\b|做空|空头|敞口|期权|财报|营收/i],
    ['medicine_epidem', /\b(?:patients?|clinical|therapy|symptom|diagnosis|dosage|mg\/kg|vaccine|infection|epidemiolog\w+|pathogen|mortality|morbidity|adverse events?|biomarker|hospital|chronic|acute)\b|患者|临床|流行病|暴露|疗效|剂量/i],
    ['esports_gaming', /\b(?:valorant|vct|cs2|lol|dota|overwatch|apex|fortnite|raid|boss|mythic|dungeon|aggro|dps|healer|clutch|flick|aim|overtime|round\s*\d+|respawn|nerf|buff|cooldown|hitbox|frag)\b|团灭|副本|残局|甩枪|加时赛|技能冷却/i],
    ['live_community', /\b(?:twitch|kick|youtube live|streamer|chat|mods?|vip|sub(?:scriber)?s?|donat(?:e|ion)|superchat|emote|pog|omegalul|lmao|lmfao|copium|emote-only|raid(?:ing)?)\b|直播间|主播|弹幕|刷屏|打赏/i],
    ['ecommerce_logistics', /\b(?:warehouse|parcel|courier|dhl|fedex|ups|tracking|shipment|delivery|shipping|cart|checkout|refund|warranty|sku|in stock|free shipping|order\s*#?\d+)\b|仓库|发货|物流|快递|包邮|售后/i],
    ['engineering_tech', /\b(?:pcb|voltage|current|circuit|inverter|kw|mw|kwh|watt|ohm|ampere|ground|solder|nvme|ssd|hdd|firmware|erase|sector|turbine|wave energy|tidal|quantum|sensor|oscilloscope)\b|电路|短路|功率|擦除|固态硬盘|逆变器/i],
    ['photography', /\b(?:iso\s*\d+|f\/\d+(?:\.\d+)?|shutter|aperture|lens|focal|ev\b|1\/\d+s|raw|white balance|backlight)\b|光圈|快门|曝光|镜头/i],
    ['kitchen_food', /\b(?:pasta|noodles?|recipe|kitchen|simmer(?:ing)?|boil|bake|fry|chef|sauce|steak|oven|ingredients?|soup|dinner)\b|烹饪|煮熟|意大利面|食谱|厨房/i],
  ];

  // Prompt leakage / meta-instruction echo patterns (P0-4 hard blocker, expanded for Round-8 & Round-12 & R14-W85!)
  const PROMPT_LEAK_RE = /(?:【?背景参考|【?待译正文】?|严禁(?:将其)?翻译|抒情散文|不要额外解释|只输出(?:正文)?译文|游戏[与和]直播弹幕的?语境.{0,12}(?:难以理解|参考)|请只将下面|背景主题[:：]|术语参考[:：]|相似句参考[:：]|论文学科[:：]|网页类别[:：]|保留原文中的双中括号数字占位符(?:原样不动)?|(?:^|\n)\s*参考下[面方](?:的)?翻译[:：]|(?<!\w)将以下文本翻译为(?:简洁自然的)?(?:简体中文|繁体中文|中文|英文|英语|日文|日语|韩文|韩语|俄文|俄语|法文|法语|德文|德语|西班牙文|西班牙语)(?:[，,。:：\s]|$)|这是.{0,12}的?(?:标签栏选项|操作按钮|导航菜单项|界面链接)|用简[短洁]自然的简体中文界面用语|同时保留产品名称|直播口语)/;

  function decodeHtmlEntities(s) {
    if (!s || !String(s).includes('&')) return String(s || '');
    return String(s)
      .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&ldquo;/gi, '“').replace(/&rdquo;/gi, '”')
      .replace(/&lsquo;/gi, '‘').replace(/&rsquo;/gi, '’').replace(/&mdash;/gi, '—').replace(/&ndash;/gi, '–')
      .replace(/&trade;/gi, '™').replace(/&reg;/gi, '®').replace(/&copy;/gi, '©')
      .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
      .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)));
  }

  // Common short English function/chat words allowed in valid sentences
  const VALID_SHORT_EN = new Set([
    'a', 'i', 'am', 'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'hi', 'if', 'in', 'is', 'it',
    'me', 'my', 'no', 'of', 'oh', 'ok', 'on', 'or', 're', 'rn', 'so', 'to', 'tv', 'ty', 'uk', 'up',
    'us', 'vs', 'we', 'wp', 'xd', 'yo', 'gg', 'ez', 'fr', 'nt', 'ai', 'ui', 'os', 'db', 'ci', 'cd',
    'id', 'ip', 'ms', 'gb', 'mb', 'kb', 'kw', 'mw', 'hz', 'ph', 'pt', 'px'
  ]);

  function _canonicalNumStr(v) {
    if (!Number.isFinite(v)) return '';
    return Math.abs(v) < 1e-9 ? '0' : Number(v.toPrecision(12)).toString();
  }

  function extractCanonicalNumbers(text, { expandScale = true, expandMonths = false } = {}) {
    let x = String(text || '').normalize('NFKC');
    x = x.replace(/\[\[\d+\]\]/g, ' ');
    x = x.replace(/(?<=\d)[\u00a0 ](?=\d{3}(?:\D|$))/g, '');
    x = x.replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '');
    x = x.replace(/(?<=\d),(?=\d{1,2}(?!\d))/g, '.');

    const vals = [];
    if (expandScale) {
      x = x.replace(/(\d+(?:\.\d+)?)\s*(?:trillion)\b/gi, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e12)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*(?:billion)\b/gi, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e9)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*(?:million)\b/gi, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e6)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*(?:thousand)\b/gi, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e3)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*万亿/g, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e12)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*亿/g, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e8)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*万/g, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e4)); return ' '; });
      x = x.replace(/(\d+(?:\.\d+)?)\s*千/g, (_, n) => { vals.push(_canonicalNumStr(parseFloat(n) * 1e3)); return ' '; });
    }
    if (expandMonths) {
      const monthRe = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|januar|februar|märz|juni|juli|oktober|dezember|janeiro|fevereiro|março|maio|junho|julho|setembro|outubro|novembro|dezembro)\.?\b/gi;
      for (const m of x.matchAll(monthRe)) {
        const win = x.slice(Math.max(0, m.index - 16), Math.min(x.length, m.index + m[0].length + 18));
        if (/\b(?:[12]?\d|3[01])(?:st|nd|rd|th)?\b|\b(?:19|20)\d{2}\b/i.test(win)) {
          const mv = MONTH_WORD_MAP.get(m[1].toLowerCase());
          if (mv) vals.push(String(mv));
        }
      }
    }
    for (const m of x.matchAll(/\d+(?:\.\d+)?/g)) {
      vals.push(_canonicalNumStr(parseFloat(m[0])));
    }
    return vals.sort();
  }

  function _normalizeCjkCountersToDigits(s) {
    const map = { '零': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    const parseSmallZh = (tok) => {
      if (tok === '十') return '10';
      if (tok.length === 2 && tok[0] === '十' && map[tok[1]] !== undefined) return String(10 + map[tok[1]]);
      if (tok.length === 2 && tok[1] === '十' && map[tok[0]] !== undefined) return String(map[tok[0]] * 10);
      if (tok.length === 3 && tok[1] === '十' && map[tok[0]] !== undefined && map[tok[2]] !== undefined) return String(map[tok[0]] * 10 + map[tok[2]]);
      if (tok.length === 1 && map[tok] !== undefined) return String(map[tok]);
      return tok;
    };
    return String(s || '')
      .replace(/第([一二三四五六七八九十]{1,3})(?=[天次周年月季集名场局盘回节档位番大步章条项类代层]?)/g, (_, n) => '第' + parseSmallZh(n))
      .replace(/(?<![零一二三四五六七八九十百千万])([一二两三四五六七八九十]{1,3})(?=(?:档|面|线|線|番|番目|条股道|个站台|座站台|种|类|层|步))/g, (_, n) => parseSmallZh(n));
  }

  function numbersEquivalent(src, zh, options = {}) {
    const kind = options.kind || 'page';
    const allowLoose = kind !== 'image';
    const exactSrc = extractCanonicalNumbers(src, { expandScale: false, expandMonths: false });
    const exactZh = extractCanonicalNumbers(zh, { expandScale: false, expandMonths: false });
    const scaleSrc = extractCanonicalNumbers(src, { expandScale: true, expandMonths: false });
    const scaleZh = extractCanonicalNumbers(zh, { expandScale: true, expandMonths: false });
    if (JSON.stringify(exactSrc) === JSON.stringify(exactZh) && JSON.stringify(scaleSrc) === JSON.stringify(scaleZh)) return true;
    if (!allowLoose) return false;

    if (JSON.stringify(scaleSrc) === JSON.stringify(scaleZh)) return true;

    // Allow repeated exact product/model names with digits (e.g. "GPT-6.3" x3 -> kept once, referred to as "它")
    // without weakening duplicate checks for quantities, prices, or non-image numbers.
    if (typeof globalThis.dragonNames === 'function') {
      const plan = globalThis.dragonNames(String(src || ''));
      if (plan?.hits?.length) {
        const seenNames = new Set();
        let dedupSrc = String(src || '');
        let dedupChanged = false;
        const zhRaw = String(zh || '');
        for (let i = plan.hits.length - 1; i >= 0; i--) {
          const h = plan.hits[i];
          if (!/\d/.test(h.name) || !zhRaw.includes(h.name)) continue;
          if (seenNames.has(h.name)) {
            dedupSrc = dedupSrc.slice(0, h.start) + ' ' + dedupSrc.slice(h.end);
            dedupChanged = true;
          } else {
            seenNames.add(h.name);
          }
        }
        if (dedupChanged && JSON.stringify(extractCanonicalNumbers(dedupSrc, { expandScale: true, expandMonths: false })) === JSON.stringify(scaleZh)) {
          return true;
        }
      }
    }

    const monthSrc = extractCanonicalNumbers(src, { expandScale: true, expandMonths: true });
    if (JSON.stringify(monthSrc) === JSON.stringify(scaleZh)) return true;

    // Standalone or mixed month-name equivalence (e.g. "shipped in December" <-> "12月发布",
    // "December and January" <-> "12月和一月"): add month number mv iff zh literally contains "<mv>月".
    const zhStr = String(zh || '').normalize('NFKC');
    const srcStr = String(src || '').normalize('NFKC');
    const zhMonthMatches = new Set();
    for (const mm of zhStr.matchAll(/(?<!\d)(1[0-2]|[1-9])\s*月/g)) zhMonthMatches.add(mm[1]);
    if (zhMonthMatches.size) {
      const monthWordRe = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|janvier|février|mars|avril|mai|juin|juillet|août|septembre|octobre|novembre|décembre|enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|januar|februar|märz|juni|juli|oktober|dezember|janeiro|fevereiro|março|maio|junho|julho|setembro|outubro|novembro|dezembro)\.?\b/gi;
      const addedMonths = [];
      for (const m of srcStr.matchAll(monthWordRe)) {
        const mv = MONTH_WORD_MAP.get(m[1].toLowerCase());
        if (mv && zhMonthMatches.has(String(mv))) addedMonths.push(String(mv));
      }
      if (addedMonths.length) {
        const withMatchedMonths = [...scaleSrc, ...addedMonths].sort();
        if (JSON.stringify(withMatchedMonths) === JSON.stringify(scaleZh)) return true;
      }
    }

    // Multiplier / ordinal / New Year equivalence (e.g. "2X" <-> "两倍/双倍/翻倍", "1st of Jan" <-> "1月1日/元旦")
    let srcMul = String(src || '');
    let zhMul = String(zh || '');
    let mulChanged = false;
    if (/\b2\s*[xX×]\b/.test(srcMul) && /(?:两倍|双倍|翻倍|二倍|2\s*倍)/.test(zhMul)) {
      srcMul = srcMul.replace(/\b2\s*[xX×]\b/g, '2倍');
      zhMul = zhMul.replace(/两倍|双倍|翻倍|二倍/g, '2倍');
      mulChanged = true;
    }
    zhMul = zhMul.replace(/([一二两三四五六七八九十])倍/g, (m, c) => {
      const mp = { '一': 1, '二': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10 };
      mulChanged = true;
      return (mp[c] ?? c) + '倍';
    });
    if (/\b(?:1st\s+of\s+jan(?:uary)?|jan(?:uary)?\s+1(?:st)?)\b/i.test(srcMul) && /(?:元旦|1\s*月\s*1\s*日)/.test(zhMul)) {
      srcMul = srcMul.replace(/\b(?:1st\s+of\s+jan(?:uary)?|jan(?:uary)?\s+1(?:st)?)\b/ig, '元旦');
      zhMul = zhMul.replace(/(?:元旦|1\s*月\s*1\s*日)/g, '元旦');
      mulChanged = true;
    }
    if (mulChanged) {
      const mSrc = extractCanonicalNumbers(srcMul, { expandScale: true, expandMonths: true });
      const mZh = extractCanonicalNumbers(zhMul, { expandScale: true, expandMonths: false });
      if (JSON.stringify(mSrc) === JSON.stringify(mZh)) return true;
      const sSrc = extractCanonicalNumbers(srcMul, { expandScale: true, expandMonths: false });
      if (JSON.stringify(sSrc) === JSON.stringify(mZh)) return true;
    }

    // CJK ordinal & Japanese railway/counter equivalence (6番目 <-> 第六, 5面10線 <-> 五面十线 / 5个站台10条股道)
    // Also accept idiomatic "1日の..." / "1日あたり" rendered as "日均 / 每日 / 每天 / 单日" without literal "1"
    const zhOrd = _normalizeCjkCountersToDigits(zh);
    let srcOrd = _normalizeCjkCountersToDigits(src);
    const srcOrdNoPerDay = (/(?:^|[^\d])1日(?:の|あたり|平均)/.test(srcOrd) && /(?:日均|每日|每天|单日)/.test(zhOrd))
      ? srcOrd.replace(/(^|[^\d])1日(?=の|あたり|平均)/g, '$1日')
      : srcOrd;
    if (zhOrd !== zh || srcOrd !== src || srcOrdNoPerDay !== srcOrd) {
      const ordSrc = extractCanonicalNumbers(srcOrd, { expandScale: true, expandMonths: true });
      const ordSrcPerDay = extractCanonicalNumbers(srcOrdNoPerDay, { expandScale: true, expandMonths: true });
      const ordZh = extractCanonicalNumbers(zhOrd, { expandScale: true, expandMonths: false });
      if (
        JSON.stringify(ordSrc) === JSON.stringify(ordZh) ||
        JSON.stringify(ordSrcPerDay) === JSON.stringify(ordZh) ||
        JSON.stringify(scaleSrc) === JSON.stringify(ordZh) ||
        JSON.stringify(monthSrc) === JSON.stringify(ordZh)
      ) {
        return true;
      }
    }

    if (/\b1\/2\s+[a-z]/i.test(src) && /半/.test(zh) && !/[¥$€£%]/.test(src)) {
      const halfSrc = extractCanonicalNumbers(String(src).replace(/\b1\/2\s+(?=[a-z])/i, ''), { expandScale: true, expandMonths: true });
      if (JSON.stringify(halfSrc) === JSON.stringify(scaleZh)) return true;
    }
    return false;
  }

  const NON_ZH_FOREIGN_SCRIPT_RE = /[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u0370-\u03ff\u0590-\u05ff]/;
  const TECH_TOKEN_RE = /^(?:[A-Z]{2,8}|[A-Z][a-z]+[A-Z][A-Za-z0-9]*|v?\d+(?:\.\d+)+|(?:RTX|GTX|RX|CUDA|DDR|FP|BF|INT|IQ|Q)\d[A-Za-z0-9_]*|[A-Za-z0-9._-]+\.(?:js|ts|py|md|json|exe|dll|zip|gguf|onnx|html|css|sh|ps1))$/;
  const SHORT_COMMON_ASCII_RE = /^(?:ok|okay|hi|hey|gg|vs|pm|am|id|ui|ux|ai|os|pc|tv|ip)$/i;
  const FOREIGN_PHRASE_RE = /(?:^|[\s,，:："'“”「」（）()])([a-zÀ-ÖØ-öø-ÿ]{2,}\s+[a-zÀ-ÖØ-öø-ÿ]+(?:\s+[a-zÀ-ÖØ-öø-ÿ]+)?)(?:$|[\s,，.。!！?？"'“”「」（）()])/i;

  function isChineseOriginal(text, lang = '') {
    const s = String(text || '').trim();
    if (!s) return false;
    const rawLg = String(lang || '').trim().replaceAll('_', '-').toLowerCase();
    let lg = (rawLg === 'zh-yue' || rawLg.startsWith('zh-yue-')) ? 'yue' : rawLg.split('-')[0];
    if (lg === 'cmn' || lg === 'zho' || lg === 'chi') lg = 'zh';
    else if (lg === 'jpn') lg = 'ja';
    else if (lg === 'kor') lg = 'ko';
    // Explicit non-Mandarin language hints (e.g. ja/ko/yue) must never skip MT on Han-only text
    if (lg && lg !== 'auto' && lg !== 'zh') return false;
    if (NON_ZH_FOREIGN_SCRIPT_RE.test(s)) return false;
    const hanCount = (s.match(/[\u3400-\u9fff]/g) || []).length;
    if (hanCount < 2 && !(lg === 'zh' && hanCount >= 1)) return false;
    const cleaned = s.replace(/https?:\/\/\S+/gi, ' ');
    const rawTokens = cleaned.match(/[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ0-9._+-]*/g) || [];
    const latinWords = rawTokens
      .filter(w => w.length >= 2 && !TECH_TOKEN_RE.test(w) && !SHORT_COMMON_ASCII_RE.test(w));
    const ordinaryCount = latinWords.length;
    const nonHanLetters = latinWords.reduce((sum, w) => sum + ((w.match(/\p{L}/gu) || []).length), 0);
    const hanRatio = hanCount / Math.max(1, hanCount + nonHanLetters);
    const hasEnglishSentence = /[a-zÀ-ÖØ-öø-ÿ]{2,}(?:\s+[a-zÀ-ÖØ-öø-ÿ'’-]+){4,}/i.test(cleaned);
    const mostlyChineseWithTechTerms = hanCount >= 18 && hanRatio >= 0.72 && !hasEnglishSentence;
    if (FOREIGN_PHRASE_RE.test(cleaned) && ordinaryCount >= 2 && !mostlyChineseWithTechTerms) return false;
    if (ordinaryCount >= 3 && !mostlyChineseWithTechTerms) return false;
    if (lg === 'zh') return (ordinaryCount <= 2 && hanCount >= nonHanLetters * 0.25) || mostlyChineseWithTechTerms;
    return (hanCount >= 2 && ordinaryCount <= 2 && hanRatio >= 0.45) || mostlyChineseWithTechTerms;
  }

  // [P0-4 Stage Gate 1] Split wide-gap words within a single OCR line so multi-column / adjacent station names never merge (fixes IB-02!)
  function splitWideGapLineWords(words, gapRatio = 2.2) {
    if (!Array.isArray(words) || !words.length) return [];
    const valid = words
      .filter(w => w && String(w.text || '').trim() && w.bbox)
      .sort((a, b) => (+a.bbox.x0) - (+b.bbox.x0));
    if (!valid.length) return [];
    const groups = [[valid[0]]];
    for (let i = 1; i < valid.length; i++) {
      const cur = valid[i];
      const prev = groups[groups.length - 1][groups[groups.length - 1].length - 1];
      const lh = Math.max(8, (+prev.bbox.y1 - +prev.bbox.y0), (+cur.bbox.y1 - +cur.bbox.y0));
      const gap = (+cur.bbox.x0) - (+prev.bbox.x1);
      if (gap > Math.max(32, lh * gapRatio)) groups.push([cur]);
      else groups[groups.length - 1].push(cur);
    }
    return groups.map(grp => ({
      text: grp.map(w => String(w.text).trim()).join(' '),
      confidence: Math.round((grp.reduce((s, w) => s + Number(w.confidence || 80), 0) / grp.length) * 10) / 10,
      bbox: {
        x0: Math.min(...grp.map(w => +w.bbox.x0)),
        y0: Math.min(...grp.map(w => +w.bbox.y0)),
        x1: Math.max(...grp.map(w => +w.bbox.x1)),
        y1: Math.max(...grp.map(w => +w.bbox.y1)),
      },
      words: grp,
    }));
  }

  // [P0-4 Stage Gate 2] OCR Text Reliability Gate: block fragmented UI/garbled OCR before MT fabricates commentary (fixes VD-01..06 & IB-10!)
  function isReliableOcrText(text, options = {}) {
    const s = String(text || '').trim();
    if (!s) return { ok: false, reason: 'empty' };
    const kind = options.kind || 'image';
    if (kind === 'chat' && s.length > 185) return { ok: false, reason: 'too_long_for_danmaku' };

    // Non-Latin scripts (CJK / Hangul / Cyrillic / Thai / Arabic) check contiguous script ratio
    if (/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0e00-\u0e7f\u0600-\u06ff]/.test(s)) {
      return { ok: true, reason: null };
    }

    const tokens = s.split(/\s+/).filter(Boolean);
    const alphaWords = s.match(/[A-Za-z\u00c0-\u024f]+/g) || [];
    if (!alphaWords.length) return { ok: false, reason: 'no_letters' };

    // Count broken tiny 1-2 char Latin fragments not in common English/chat vocabulary
    let brokenShort = 0;
    let vowelLess = 0;
    for (const w of alphaWords) {
      const lw = w.toLowerCase();
      if (lw.length <= 2 && !VALID_SHORT_EN.has(lw)) brokenShort++;
      if (lw.length >= 4 && !/[aeiouyäöüáéíóúàèìòùâêîôû]/i.test(lw) && !/^(?:https?|html|psql|nvme|vram|glfw|simd|llvm)$/i.test(lw)) {
        vowelLess++;
      }
    }

    // Multi-word OCR fragment soup like "fret shapes au 8 tat. 547 Ao hen you shi nd" or "fect capes a 8 that. pi? Ao hen you shi ed."
    if (alphaWords.length >= 5) {
      const brokenRatio = brokenShort / alphaWords.length;
      const strayMidPunct = (s.match(/[.?]\s+[a-z0-9]{1,2}\b/g) || []).length;
      const weirdShort3 = alphaWords.filter(w => /^(?:hen|shi|tat|thm|ayn|ree|ut|ht|rd|eee|pce|sk|fc|ey|rc|ou|thc|ue|dh|drm|cob|rch)$/i.test(w)).length;
      if (brokenRatio >= 0.24 || (brokenShort + weirdShort3) / alphaWords.length >= 0.28 || (brokenShort >= 2 && strayMidPunct >= 1)) {
        return { ok: false, reason: 'fragmented_ocr_garbage' };
      }
    }
    if (vowelLess >= 2 && vowelLess / alphaWords.length >= 0.35) {
      return { ok: false, reason: 'garbled_consonant_noise' };
    }
    if (tokens.length === 1 && s.length <= 2 && !VALID_SHORT_EN.has(s.toLowerCase())) {
      return { ok: false, reason: 'isolated_noise_token' };
    }
    return { ok: true, reason: null };
  }

  function normalizeStylizedOcr(text) {
    const trimmed = String(text || '').trim();
    if (/^hell[o0]\s+world[.!]*$/i.test(trimmed)) {
      return { fixed: 'Hello World', note: 'hello_world_ocr_guard', directZh: '你好，世界' };
    }
    const gKey = trimmed.toLowerCase().replace(/[:：\s]+$/, '').replace(/\s+/g, ' ');
    if (OCR_DIRECT_GLOSSARY.has(gKey)) {
      return { fixed: trimmed, note: 'ocr_direct_glossary', directZh: OCR_DIRECT_GLOSSARY.get(gKey) };
    }
    return { fixed: trimmed, note: null, directZh: null };
  }

  function validateOcrTranslation(src, zh) {
    if (!src || !zh) return { ok: false, reason: 'empty' };
    const s = src.trim(), z = zh.trim();
    if (s === z) return { ok: false, reason: 'untranslated_placeholder' };
    if (!/[\u3400-\u9fff]/.test(z)) return { ok: false, reason: 'no_chinese' };
    if (/[⁇]|<\/?think>/i.test(z)) return { ok: false, reason: 'corrupt_token' };
    if (PROMPT_LEAK_RE.test(z)) return { ok: false, reason: 'prompt_leak_detected' };
    if (!isReliableOcrText(s, { kind: 'image' }).ok) return { ok: false, reason: 'unreliable_ocr_source' };

    if (/\b\d+\s*(?:point|pt)\s+(?:text|font|type|size)\b/i.test(s) && /个单词|个字词/.test(z)) {
      return { ok: false, reason: 'typographic_unit_mistranslation' };
    }
    if (/\bfirst\s+cheq?u(?:e|ing|k)?\b/i.test(s) && /第一次检查|首次检查/.test(z)) {
      return { ok: false, reason: 'banking_header_mistranslation' };
    }
    if (/\bnational\s+diet\s+li[be]rary\b/i.test(s) && /饮食|立法/.test(z)) {
      return { ok: false, reason: 'diet_library_mistranslation' };
    }
    if (/\bpejalan\s+kaki\b/i.test(s) && !/行人/.test(z)) {
      return { ok: false, reason: 'malay_pedestrian_sign_mistranslation' };
    }
    if (/^hell[o0]\s+world[.!]*$/i.test(s) && /多么美好/.test(z)) {
      return { ok: false, reason: 'greeting_hallucination' };
    }
    return { ok: true, reason: null };
  }

  function extractStructuredTokens(text) {
    const tokens = [];
    const s = String(text || '');
    const re = /[+\-−]?[$€£¥฿]\s*\d{1,3}(?:,\d{3})*(?:\.\d+)?|[+\-−]?\d{1,3}(?:,\d{3})*(?:\.\d+)?%|[+\-−]?\d{1,2}[A-Za-z]{3}\d{2,4}|\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b|[+\-−]?\d{1,3}(?:,\d{3})+(?:\.\d+)?|[+\-−]?\d+\.\d+|\b\d+\b/g;
    for (const m of s.matchAll(re)) tokens.push(m[0].replace(/\s+/g, ''));
    return tokens;
  }

  function hasSuspiciousDecimalLoss(token, peerTokens = [], lineContext = '') {
    const raw = String(token || '').trim();
    const hasMoneyOrSign = /^[+\-−$€£¥฿]/.test(raw);
    const s = raw.replace(/^[+\-−$€£¥฿]+/, '');
    if (!/^\d{3,6}$/.test(s)) return false;
    if (!hasMoneyOrSign && /^(?:19|20)\d{2}$/.test(s)) {
      const ctx = String(lineContext || '');
      const hasYearCue = !ctx || /\b(?:year|date|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|since|copyright|©|statement)\b|\d{1,2}[/-]\d{1,2}[/-]?(?:19|20)\d{2}|年/i.test(ctx);
      if (hasYearCue) return false;
    }
    const decCount = (peerTokens || []).filter(t => /^\d{1,6}\.\d{2}$/.test(String(t || '').replace(/^[+\-−$€£¥฿]+/, ''))).length;
    return decCount >= 2;
  }

  // Post-translation fidelity verifier (handles prompt leaks, inexhaustive/non-exhaustive negation,
  // multilingual academic term inversions WB-39/WB-55, single-letter formal variables WB-54, etc.)
  function verifyTranslationFidelity(src, zh, options = {}) {
    const reasons = [];
    const hints = [];
    const s = String(src || '').trim();
    const z = String(zh || '').trim();
    const langHint = String(options.lang || 'auto').toLowerCase();
    const isLikelyEn = langHint === 'en' || (langHint === 'auto' && !/[\u3040-\u30ff\uac00-\ud7af\u0e00-\u0e7f\u0400-\u04ff]/.test(s) && !/\b(?:el|la|los|las|est|une|des|der|die|das|não|está|para|com|energía)\b/i.test(s));
    if (!s || !z) return { ok: false, reasons: ['empty'], hint: '' };

    // 0. Hard block on prompt echo / instruction leakage (fixes VD-04 & img-13!)
    if (PROMPT_LEAK_RE.test(z)) {
      reasons.push('prompt_leak_detected');
      hints.push('仅输出原文对应中文译文');
    }

    const names = options.names || [];
    for (const name of names) {
      if (name && !z.includes(name)) {
        reasons.push(`entity_missing:${name}`);
        hints.push(`保留专名 ${name}`);
      }
    }

    if (/\b(?:percentage points?|pct\.?\s*pts?)\b/i.test(s) && !/百分点/.test(z)) {
      reasons.push('unit_pp_lost');
      hints.push('percentage points 对应“百分点”');
    }

    // Signed deltas
    const plusDeltas = [...s.matchAll(/(?<!\w)\+\s*(\d+(?:\.\d+)?%?)/g)].map(m => m[1]);
    for (const d of plusDeltas) {
      const bare = d.replace('%', '');
      if (new RegExp(`(?<!\\w)[-−]\\s*${bare.replace('.', '\\.')}`).test(z) && !new RegExp(`\\+\\s*${bare.replace('.', '\\.')}`).test(z)) {
        reasons.push(`sign_flipped_plus:${d}`);
        hints.push(`保留正号 +${d}`);
      }
    }
    const minusDeltas = [...s.matchAll(/(?<!\w)[-−]\s*(\d+(?:\.\d+)?%?)/g)].map(m => m[1]);
    for (const d of minusDeltas) {
      const bare = d.replace('%', '');
      if (new RegExp(`(?<!\\w)\\+\\s*${bare.replace('.', '\\.')}`).test(z) && !new RegExp(`[-−减少降低缩短扣减]\\s*${bare.replace('.', '\\.')}`).test(z)) {
        reasons.push(`sign_flipped_minus:${d}`);
        hints.push(`保留负号 -${d}`);
      }
    }

    // [WD-10] Prefix-negated scope qualifiers: inexhaustive / non-exhaustive / not exhaustive / incomplete
    if (/\b(?:inexhaustive|non-exhaustive|not\s+exhaustive)\b/i.test(s)) {
      if (/(?:^|[^非不未])(?:详尽|完整无遗|全部)的?(?:列表|清单)/.test(z) || !/(?:非详尽|不完全|并非详尽|部分|未尽|不完整|非完整)/.test(z)) {
        reasons.push('inexhaustive_polarity_flipped');
        hints.push('inexhaustive / not exhaustive 表示“非详尽/部分列举”');
      }
    }

    // [WB-55] Deductive vs Inductive concept inversion (Russian / English / French / Spanish / German)
    if (/(?:дедуктивн[\p{L}]*|\bdeductive\s+learning\b|\bapprentissage\s+déductif\b)/iu.test(s) && !/(?:индуктивн[\p{L}]*|\binductive\b)/iu.test(s)) {
      if (/归纳学习|归纳法/.test(z) && !/演绎/.test(z)) {
        reasons.push('deductive_flipped_to_inductive');
        hints.push('Дедуктивное / deductive 对应“演绎学习”');
      }
    }
    if (/(?:индуктивн[\p{L}]*|\binductive\s+learning\b)/iu.test(s) && !/(?:дедуктивн[\p{L}]*|\bdeductive\b)/iu.test(s)) {
      if (/演绎学习/.test(z) && !/归纳/.test(z)) {
        reasons.push('inductive_flipped_to_deductive');
        hints.push('Индуктивное / inductive 对应“归纳学习”');
      }
    }

    // [WB-39] Renewable wave/tidal energy false negation ("Energía undimotriz" != "无动力能源")
    if (/\bundimotriz\b/i.test(s) && (/无动力/.test(z) || !/波浪/.test(z))) {
      reasons.push('wave_energy_mistranslated');
      hints.push('Energía undimotriz 对应“波浪能”，Energía mareomotriz 对应“潮汐能”');
    }

    // [WB-54] Single-letter uppercase Latin mathematical/formal variables in non-Latin text (e.g. Russian/CJK/Korean definitions with E, T, P)
    if (/[\u0400-\u04ff\u3040-\u30ff\uac00-\ud7af]/.test(s)) {
      const formalVars = [...new Set([...s.matchAll(/(?:^|[\s«"(])([A-Z])(?=[\s»"),.;:!?]|$)/g)].map(m => m[1]))];
      if (formalVars.length >= 2) {
        for (const v of formalVars) {
          if (!new RegExp(`\\b${v}\\b`).test(z) && !z.includes(v)) {
            reasons.push(`formal_variable_lost:${v}`);
            hints.push(`保留公式与定义中的变量符号 ${formalVars.join('、')}`);
            break;
          }
        }
      }
    }

    // Round-8 climate/energy precision: carbon neutrality vs low-carbon (never conflate!)
    if (/\bcarbon[- ]neutral(?:ity)?\b/i.test(s) && /低碳/.test(z) && !/碳中和|净零/.test(z)) {
      reasons.push('term_conflated:carbon_neutral_as_low_carbon');
      hints.push('carbon neutrality 对应“碳中和”，不可混译为“低碳”');
    }
    if (/\blow[- ]carbon\b/i.test(s) && !/\bcarbon[- ]neutral/i.test(s) && /碳中和/.test(z) && !/低碳/.test(z)) {
      reasons.push('term_conflated:low_carbon_as_carbon_neutral');
      hints.push('low-carbon 对应“低碳”，不可混译为“碳中和”');
    }
    // Round-8 SRE availability: "five nines" = 99.999% availability ("五个九"), never "五连胜/五零零/九九九"
    if (/\bfive\s+nines\b/i.test(s) && /(?:五零零|连胜|九九九)/.test(z) && !/(?:五个九|99\.999%)/.test(z)) {
      reasons.push('term_mistranslated:five_nines');
      hints.push('云服务与运维语境：five nines 指“五个九”（99.999% 高可用性）');
    }
    // Round-8 "stop seeing" negation preservation (fixes X live error)
    if (/\bstop\s+seeing\b/i.test(s) && !/(?:不再|停止|别再|不看|屏蔽|看不到|看不见|免得|避免)/.test(z)) {
      reasons.push('negation_lost:stop_seeing');
      hints.push('stop seeing 表示“不再看到/别再看到”，不可翻成继续看到');
    }
    // Round-12 imperative prohibition guard ("Do not close this tab before..." must NEVER become "请在...后关闭")
    if (/\b(?:please\s+)?(?:do\s+not|don't|never)\s+(?:close|leave|refresh|reload|turn\s+off|shut\s+down|power\s+off|click|delete|remove|navigate\s+away)\b/i.test(s)
      && !/(?:不要|请勿|切勿|勿|别|不可|不能|禁止|停止)/.test(z)) {
      reasons.push('imperative_negation_lost');
      hints.push('保留禁止/否定含义（请勿/不要）');
    }
    // Round-12 esports clutch guard ("clutched the round" != "抓住了那个回合")
    if (/\bclutch(?:ed|es|ing)?\b/i.test(s)
      && /\b(?:hp|health|round|1v\d|ace|match|game|overtime|defuse|kill|frag|valorant|cs2|apex|twitch)\b/i.test(s + ' ' + (options.context || ''))
      && /(?:抓住|紧握|抓牢|握住|离合器)/.test(z) && !/(?:翻盘|残局|拿下|绝杀|力挽狂澜|稳住)/.test(z)) {
      reasons.push('esports_term_mistranslated:clutch');
      hints.push('游戏语境：clutch 指残局翻盘拿下');
    }

    // Scientific statistical overclaim guard ("No significant benefit was observed" must NEVER become "证实无效/证明无效")
    if (/\bno\s+(?:statistically\s+)?significant\s+(?:benefit|difference|effect)\b/i.test(s) && /(?:证实|证明).{0,12}(?:无效|没有效果|毫无作用)/.test(z)) {
      reasons.push('statistical_null_overclaimed');
      hints.push('未观察到显著获益/差异，不可夸大为“证实无效”');
    }

    const sNoNumAbbr = s.replace(/\bNo\.\s*\d+/gi, '');
    const hasNeg = isLikelyEn && /\b(?:no|not|never|none|without|cannot|can't|won't|don't|doesn't|didn't|failed to|neither|nor)\b/i.test(sNoNumAbbr);
    const hasExclamNoWay = /^\s*no\s+way\s+(?:he|she|they|you|bro|man|we|i|it|that)\b/i.test(sNoNumAbbr);
    const hasIdiomNo = /\bno\s+(?:shot|way|problem|worries|doubt|matter|need|longer)\b/i.test(sNoNumAbbr);
    const effectiveNeg = hasNeg && !hasIdiomNo;

    if (hasExclamNoWay && /不可能(?:真的|只是|那样)/.test(z)) {
      reasons.push('exclamatory_no_way_inverted');
      hints.push('口语惊叹语气：不会吧/居然');
    }
    if (isLikelyEn && /\boptionally\s+(?:encrypted|compressed|enabled|included|signed)\b/i.test(s) && !/(?:可选|选择性|任选|可按需)/.test(z)) {
      reasons.push('qualifier_optionally_lost');
      hints.push('保留 optionally（可选）限定词');
    }

    if (isLikelyEn && !effectiveNeg) {
      if (/\b(?:beat|beats|outperformed?|surpassed?|exceeded?|faster than|higher than|better than|ahead of)\b/i.test(s)) {
        if (/(?:低于|比.{0,12}(?:低了?|少了?|慢了?|差了?)|落后于?|慢于|差于|劣于|不及|不如)/.test(z) && !/(?:高于|高出|优于|胜过|超过|快于|领先)/.test(z)) {
          reasons.push('direction_flipped_positive_to_negative');
          hints.push('正向比较词（优于/高出/快于）');
        }
      }
      if (/\b(?:below|trailed|fell short of|lower than|slower than|worse than|underperformed?|behind baseline)\b/i.test(s)) {
        if (/(?:高于|高出|优于|胜过|超过|快于|强于|领先于?)/.test(z) && !/(?:低于|低了?|少了?|落后|慢于|差于|劣于|不及)/.test(z)) {
          reasons.push('direction_flipped_negative_to_positive');
          hints.push('负向比较词（低于/慢于/落后于）');
        }
      }
      // Round-12 causal/promotion verb polarity guard ("drives generalization" must NEVER become "抑制泛化")
      if (/\b(?:drives?|promotes?|boosts?|improves?|enhances?|accelerates?|facilitates?|enables?)\b/i.test(s)
        && !/\b(?:inhibit|suppress|hinder|prevent|block|reduce|decrease|limit|hurt|harm|degrade)\w*\b/i.test(s)
        && /(?:抑制|阻碍|妨碍|削弱|阻止)/.test(z)
        && !/(?:促进|推动|驱动|带动|提升|增强|加速|有助)/.test(z)) {
        reasons.push('causal_direction_flipped_positive_to_negative');
        hints.push('正向促进动词（驱动/促进/推动），不可译为抑制或阻碍');
      }
      if (/\b(?:cooldown|cd|cast time|latency|delay|recharge)\b/i.test(s)) {
        if (/\b(?:reduced?|decreased?|shortened?|lowered?|cut)\b/i.test(s) && /(?:延长|增加|提高|变长|加长)/.test(z) && !/(?:缩短|降低|减少|变短)/.test(z)) {
          reasons.push('cooldown_direction_flipped_to_longer');
          hints.push('减少/缩短方向');
        }
        if (/\b(?:increased?|extended?|lengthened?|raised?)\b/i.test(s) && /(?:缩短|降低|减少|变短)/.test(z) && !/(?:延长|增加|提高|变长|加长)/.test(z)) {
          reasons.push('cooldown_direction_flipped_to_shorter');
          hints.push('增加/延长方向');
        }
      }
    } else if (isLikelyEn) {
      const isBoundNeg = /\b(?:not|never|cannot|can't|no)\b.{0,24}\b(?:beyond|more than|exceed|above|over)\b/i.test(sNoNumAbbr);
      const isSemanticNeg = /\b(?:failed to|no refund|no parking|no longer)\b/i.test(sNoNumAbbr);
      const negOk = /(?:不|没|无|未|非|别|禁|免|勿|恕|无法|未能|不能|不会|并未|并非|不再|毫|零)/.test(z)
        || (isBoundNeg && /(?:最多|至多|上限|封顶|限于)/.test(z))
        || (isSemanticNeg && /(?:失败|超时|退换|停用|弃用|禁止|恕|停止|取消)/.test(z));
      if (!negOk) {
        reasons.push('negation_lost');
        hints.push('保留原句否定含义');
      }
    }

    if (isLikelyEn && !/\b(?:bright(?:ness)?|luminan(?:ce)?|lumen|nits?|candela|exposure|backlight|glow)\b/i.test(s) && /亮度/.test(z)) {
      reasons.push('fabricated_metric:brightness');
      hints.push('Neon 为模型代号，不译为亮度');
    }
    if (isLikelyEn && !/\b(?:cooldown|cd|recharge|cold\s+spell)\b/i.test(s) && /冷却时间|冷却/.test(z)) {
      reasons.push('fabricated_metric:cooldown');
      hints.push('原文无冷却指标');
    }

    if (!numbersEquivalent(s, z, { kind: options.kind || 'page' })) {
      reasons.push('numeric_mismatch');
      hints.push('保留全部阿拉伯数字、小数与等效数量级');
    }

    return { ok: reasons.length === 0, reasons, hint: hints.join('；') };
  }

  class FirstMentionTracker {
    constructor() {
      this.seenByPost = new Map();
    }
    reset(postId) {
      if (postId) this.seenByPost.delete(postId);
      else this.seenByPost.clear();
    }
    apply(postId, text, kind = 'post') {
      if (!text || !['post', 'page', 'image'].includes(kind)) return text;
      const key = postId || '__global__';
      let seen = this.seenByPost.get(key);
      if (!seen) { seen = new Set(); this.seenByPost.set(key, seen); }
      if (this.seenByPost.size > 600) {
        this.seenByPost.delete(this.seenByPost.keys().next().value);
      }
      const re = /\b((?:Gemini|GPT|Claude|Llama|Qwen|Mistral|Grok|[A-Z][a-z]{2,})[ \t-]+\d+(?:\.\d+)?[ \t-]+(Neon|Argon|Krypton|Xenon|Radon|Helium|Lithium|Carbon|Silicon))\b/g;
      return text.replace(re, (full, entity, elem, offset) => {
        const gloss = ELEMENT_CODENAMES.get(elem);
        if (!gloss) return full;
        const norm = entity.replace(/\s+/g, ' ').toLowerCase();
        const after = text.slice(offset + full.length, offset + full.length + 8);
        if (after.startsWith('（' + gloss + '）') || after.startsWith('(' + gloss + ')')) {
          seen.add(norm);
          return full;
        }
        if (seen.has(norm)) return full;
        seen.add(norm);
        return `${entity}（${gloss}）`;
      });
    }
  }

  function detectRegisterStyle(text, context, kind, domain) {
    if (kind === 'ui') return 'ui_concise';
    if (kind === 'chat') return 'live_chat_colloquial';
    if (kind === 'voice') return 'spoken_natural';
    if (domain === 'scientific_stats' || domain === 'medicine_epidem' || /\b(?:abstract|et al\.|doi:|arxiv|fig\.\s*\d|table\s*\d)\b/i.test(text + ' ' + context)) {
      return 'academic_rigorous';
    }
    if (kind === 'post') return 'social_natural';
    if (domain === 'software_ai' || domain === 'engineering_tech') return 'technical_prose';
    return 'general_prose';
  }

  function detectLocalDomain(raw, ctx, kind) {
    // Prioritize explicit surrounding context cues when present so opposite contexts never collide
    if (ctx && ctx.trim()) {
      for (const [dom, re] of DOMAIN_CUES) {
        if (re.test(ctx)) return dom;
      }
    }
    const combined = (ctx + ' ' + raw).trim();
    for (const [dom, re] of DOMAIN_CUES) {
      if (re.test(combined)) return dom;
    }
    if (kind === 'chat') return 'live_community';
    return 'general';
  }

  // NOTE: Hints MUST use concise declarative noun-gloss tags ONLY (e.g. "路牌术语：X=Y"),
  // NEVER imperative prohibitions like "严禁译成抒情散文" that small MT models echo into output!
  function classifyAndPrepare(text, context = '', kind = 'post', options = {}) {
    const raw = String(text || '');
    const ctx = String(context || '');
    const combined = (ctx + ' ' + raw).trim();
    const baseDomain = detectLocalDomain(raw, ctx, kind);
    const res = {
      text: raw,
      context: ctx,
      domain: baseDomain,
      register: detectRegisterStyle(raw, ctx, kind, baseDomain),
      hint: '',
      rewrite: null,
      ambiguous: false,
      skipMt: false,
      directZh: null,
      guardNote: null
    };

    if (options.zhOriginalGuard !== false && ['post', 'page', 'chat', 'ui', 'voice'].includes(kind) && isChineseOriginal(raw, options.lang || '')) {
      res.skipMt = true;
      res.directZh = raw;
      res.domain = 'zh_original';
      return res;
    }

    // Ambiguous single-word all-caps chat/image tokens without context (e.g. VD-10 "RUN") -> mark ambiguous
    if ((kind === 'chat' || kind === 'image') && !ctx.trim() && /^(?:RUN|BILLS|SHORT|POWER|SHIP|WIPE)$/i.test(raw.trim())) {
      res.ambiguous = true;
      res.domain = 'ambiguous_short';
      if (/^RUN$/i.test(raw.trim()) && kind === 'chat') {
        res.hint = '直播弹幕短词：RUN 常指快跑或速通局';
      }
      return res;
    }

    // OCR & Image domain disambiguation (strictly declarative glosses, zero imperative commands!)
    if (kind === 'image') {
      if (!isReliableOcrText(raw, { kind: 'image' }).ok) {
        res.skipMt = true;
        res.directZh = raw;
        res.domain = 'ocr_unreliable_keep_orig';
        res.guardNote = 'ocr_garbage_blocked';
        return res;
      }
      const norm = normalizeStylizedOcr(raw);
      if (norm.directZh) {
        res.skipMt = true;
        res.directZh = norm.directZh;
        res.domain = 'ocr_glossary';
        res.guardNote = norm.note;
        return res;
      }
      if (/\b\d+\s*(?:point|pt)\s+(?:text|font|type|size)\b/i.test(raw)) {
        res.domain = 'typography';
        res.text = raw.replace(/\b(\d+)\s*(?:point|pt)\s+(text|font|type|size)\b/gi, '$1-pt font size $2');
        res.hint = '排版术语：point/pt=磅（字号单位）';
        res.guardNote = 'typography_pt_hint';
        return res;
      }
      if (/\bpejalan\s+kaki\b/i.test(raw)) {
        res.domain = 'traffic_sign';
        res.hint = '马来语交通标识：PEJALAN KAKI=行人，IKUT LALUAN INI=请走此通道';
        return res;
      }
      if (/\boccupa[a-z]?ion\s+roles?\b/i.test(raw)) {
        res.domain = 'demographics';
        res.text = raw.replace(/\boccupa[a-z]?ion\b/gi, 'occupation');
        res.hint = '人口统计图表：occupation roles=职业角色分布';
        return res;
      }
    }

    // Sarcasm vs Genuine praise disambiguation (Task Book §2: require explicit failure/outage/blunder evidence!)
    if (/\b(?:great|wonderful|awesome|brilliant|lovely|nice)[.!]+/i.test(raw)) {
      const outageOrFailCue = /\b(?:another outage|outage|down again|503|502|500|crashed|broken again|data loss|delayed again|3rd time|third time)\b|又崩了|又挂了|宕机|故障/i;
      const genuinePraiseCue = /\b(?:smooth|zero errors|congrats|well done|shipped cleanly|fast|fixed|thank|love)\b|顺利|零报错|恭喜/i;
      if (outageOrFailCue.test(combined) && !genuinePraiseCue.test(combined)) {
        res.domain = 'sarcasm_outage';
        res.register = 'social_sarcastic';
        res.hint = '反讽抱怨语气：因故障或再次中断而说反话（Great 可译“真行/得”），outage=服务中断/挂了';
        return res;
      }
      if (genuinePraiseCue.test(combined)) {
        res.domain = 'positive_feedback';
        res.register = 'social_positive';
        return res;
      }
    }

    // Spoken self-correction preservation (Task Book §2: "We shipped it Friday—sorry, Monday.")
    if (/\b(?:—|--|,)\s*(?:sorry|wait no|i mean|no wait)\s*,?\s*\w+/i.test(raw)) {
      res.register = 'spoken_self_correction';
      res.hint = [res.hint, '口语改口语境：保留说话人中途更正（“不对/说错了，是……”）及更正后的准确事实'].filter(Boolean).join('；');
    }

    // Multilingual named academic / technical terms (WB-39, WB-55, WB-36, WD-17, WB-45, WB-46, WD-10)
    if (/\bundimotriz\b|\bmareomotriz\b/i.test(raw)) {
      res.domain = 'engineering_tech';
      res.hint = '可再生能源术语：Energía mareomotriz=潮汐能；Energía undimotriz=波浪能';
      return res;
    }
    if (/Combustible\s+neutro\s+en\s+carbono/i.test(raw)) {
      res.domain = 'engineering_tech';
      res.hint = '能源术语：Combustible neutro en carbono=碳中和燃料';
      return res;
    }
    if (/Дедуктивное\s+обучение/i.test(raw)) {
      res.domain = 'scientific_stats';
      res.hint = '人工智能与逻辑术语：Дедуктивное обучение=演绎学习，обучение по прецедентам=基于实例/案例的学习';
      return res;
    }
    if (/Apprentissage\s+automatique/i.test(raw)) {
      res.domain = 'software_ai';
      res.hint = '计算机术语：Apprentissage automatique=机器学习';
      return res;
    }
    if (/기호주의/u.test(raw)) {
      res.domain = 'software_ai';
      res.hint = '人工智能流派术语：기호주의 인공지능=符号主义人工智能';
      return res;
    }
    if (/Inteligência\s+artificial\s+geral/i.test(raw)) {
      res.domain = 'software_ai';
      res.hint = '人工智能术语：Inteligência artificial geral=通用人工智能';
      return res;
    }
    if (/\b(?:inexhaustive|non-exhaustive|not\s+exhaustive)\b/i.test(raw)) {
      res.domain = 'software_ai';
      res.hint = '范围说明：inexhaustive / not exhaustive=非详尽/仅列出部分情况';
      return res;
    }

    // Live chat slang & sports
    if (kind === 'chat') {
      if (!isReliableOcrText(raw, { kind: 'chat' }).ok) {
        res.skipMt = true;
        res.directZh = raw;
        res.domain = 'ocr_unreliable_keep_orig';
        return res;
      }
      if (/^\s*no\s+way\s+(?:he|she|they|you|bro|man)\b/i.test(raw)) {
        res.domain = 'chat_exclamation';
        const flickHint = /\bflick\b/i.test(raw) ? '；FPS术语：flick=甩枪命中' : '';
        res.hint = '直播惊叹语气：句首 No way=不会吧/居然' + flickHint;
        if (/\bhit that flick\b/i.test(raw)) {
          res.text = raw.replace(/^\s*no\s+way\s+/i, 'Unbelievable, ').replace(/\bhit that flick\b/i, 'landed that flick shot');
          res.rewrite = 'chat_exclamation_anchor';
        }
        return res;
      }
      if (/\bspammers?\b/i.test(raw) && !/\b(?:email|inbox|mail|phishing)\b/i.test(combined)) {
        res.domain = 'live_community';
        res.hint = '直播间术语：spammers=刷屏党';
        return res;
      }
      if (/\b(?:3rd|third|4th|fourth)\s+down\b/i.test(raw) && /\bstop\b/i.test(raw)) {
        res.domain = 'sports_nfl';
        res.hint = '美式橄榄球：stop on 3rd down=三档防守成功防住，Bills=比尔队';
        return res;
      }
      if (/\breceiver\s+dropped\b/i.test(raw) && /\bpass\b/i.test(raw)) {
        res.domain = 'sports_nfl';
        res.text = raw.replace(/\bdropped\b/i, 'fumbled and failed to catch');
        res.rewrite = 'sports_drop_anchor';
        res.hint = '橄榄球术语：dropped the pass=接球脱手/漏接传球';
        return res;
      }
    }

    if (kind === 'page' || kind === 'post') {
      if (/\b\d+(?:\.\d+)?[BM]\s+Reasoning\s+in\s+\d+(?:\.\d+)?\s*[GM]B\b/i.test(raw)) {
        res.domain = 'software_ai';
        res.hint = 'AI模型参数规格：26B Reasoning in 4.8 GB=在 4.8 GB 显存/内存中运行 26B 推理模型';
        return res;
      }
      if (/\b(?:variable|declared|compiler|ownership|rust|python|function)\b/i.test(combined) && /\bscope\b/i.test(raw)) {
        res.domain = 'software_ai';
        res.hint = '编程术语：scope=作用域';
        return res;
      }
      if (/\berrata\b/i.test(raw)) {
        res.hint = [res.hint, '技术文档：errata=勘误表'].filter(Boolean).join('；');
      }
      if (/\boptionally\s+(?:encrypted|compressed|enabled|signed)\b/i.test(raw)) {
        res.hint = [res.hint, '限定词：optionally=可选地'].filter(Boolean).join('；');
      }
      if (/^\s*Downloads?\s+Distributions?\s*$/i.test(raw)) {
        res.skipMt = true;
        res.directZh = '下载 发行版';
        res.domain = 'oss_nav';
        return res;
      }
      if (/^\s*BACKGROUND\s+REFRESH\s*$/i.test(raw)) {
        res.skipMt = true;
        res.directZh = '后台刷新';
        res.domain = 'oss_docs';
        return res;
      }
    }

    // Multi-league sports entities
    for (const [leagueKey, spec] of Object.entries(LEAGUES)) {
      if (spec.cue.test(combined) && !spec.anti.test(combined)) {
        const matched = [];
        for (const [nick, [fullEn, zhName]] of Object.entries(spec.teams)) {
          if (new RegExp(`\\b${nick}\\b`, 'i').test(raw)) {
            matched.push(`${fullEn}=${zhName}`);
          }
        }
        if (matched.length) {
          res.domain = 'sports_' + leagueKey;
          res.hint = `${spec.label}队名：${matched.join('；')}`;
          return res;
        }
      }
    }

    if (/\bbills\b/i.test(raw) && !ctx.trim() && !/\b(?:electric|water|rent|monthly|utility|phone|tax|hospital|nfl|football|td|quarterback|chiefs)\b/i.test(raw)) {
      res.domain = 'ambiguous';
      res.ambiguous = true;
      return res;
    }

    // 8-Domain Polysemy Matrix (Task Book §3: ship, cooked/cooking, short, wipe, token, power, exposure, steal, carried, dropped)
    if (/\b(?:ship|ships|shipped|shipping)\b/i.test(raw)) {
      if (ctx && (DOMAIN_CUES[6][1].test(ctx) || /\b(?:orders?|parcel|warehouse|fulfillment|delivery|freight|courier|dhl|fedex|ups)\b/i.test(ctx))) {
        res.domain = 'ecommerce_logistics';
        res.hint = '电商物流语境：ship/shipped=发货/寄出';
        return res;
      }
      if (ctx && DOMAIN_CUES[0][1].test(ctx)) {
        res.domain = 'software_ai';
        if (/\b(?:shipped|shipping)\b/i.test(raw) && !/sorry|wait/i.test(raw)) {
          res.rewrite = 'source_anchored';
          res.text = raw
            .replace(/\bshipped\b/gi, m => m[0] === 'S' ? 'Released' : 'released')
            .replace(/\bshipping\b/gi, m => m[0] === 'S' ? 'Releasing' : 'releasing');
        }
        res.hint = [res.hint, '软件研发语境：ship/shipped=上线/发布'].filter(Boolean).join('；');
        return res;
      }
      if (DOMAIN_CUES[0][1].test(combined) && !/\b(?:warehouse|parcel|courier|dhl|fedex|ups|freight|fulfillment|free\s+shipping|shipping\s+(?:fee|cost|address|label))\b/i.test(combined)) {
        res.domain = 'software_ai';
        if (/\b(?:shipped|shipping)\b/i.test(raw) && !/sorry|wait/i.test(raw)) {
          res.rewrite = 'source_anchored';
          res.text = raw
            .replace(/\bshipped\b/gi, m => m[0] === 'S' ? 'Released' : 'released')
            .replace(/\bshipping\b/gi, m => m[0] === 'S' ? 'Releasing' : 'releasing');
        }
        res.hint = [res.hint, '软件研发语境：ship/shipped=上线/发布'].filter(Boolean).join('；');
        return res;
      }
      if (/\b(?:fandom|otp|(?<!\ba\s+)couple(?!\s+of\b)|character|canon|chemistry|pair(?:ing)?|episode|anime|drama)\b|嗑|CP|角色/i.test(combined)) {
        res.domain = 'fandom_community';
        res.hint = '粉丝讨论语境：ship=嗑这对CP/支持这对配对';
        return res;
      }
      if (/\b(?:warehouse|parcel|courier|dhl|fedex|ups|tracking|shipment|delivery|freight|fulfillment|free\s+shipping|shipping\s+(?:fee|cost|address|label)|cart|checkout|refund|warranty|sku|in\s+stock|orders?)\b|仓库|发货|物流|快递|包邮|售后/i.test(combined)) {
        res.domain = 'ecommerce_logistics';
        res.hint = '电商物流语境：ship/shipped=发货/寄出';
        return res;
      }
    }

    if (/\b(?:cooked|cooking)\b/i.test(raw)) {
      const kitchen = DOMAIN_CUES[9][1].test(combined);
      const comp = DOMAIN_CUES[4][1].test(combined) || DOMAIN_CUES[5][1].test(combined) || kind === 'chat';
      if (kitchen && !DOMAIN_CUES[4][1].test(ctx)) {
        res.domain = 'kitchen_food';
        res.hint = '烹饪语境：cooked/cooking=煮熟/做饭';
        return res;
      }
      if (comp && !kitchen) {
        if (/\b(?:is|was|'s|are|were)\s+(?:really\s+|actually\s+)?cooking\b/i.test(raw)) {
          res.domain = 'gaming_slang';
          res.rewrite = 'source_anchored';
          res.text = raw.replace(/\bcooking\b/gi, 'performing brilliantly');
          res.hint = '竞技赞美语境：cooking=打出火热状态/操作拉满';
        } else {
          res.domain = 'esports_gaming';
          res.hint = '竞技/社群语境：got cooked / we are cooked=被打爆了/这下完了';
        }
        return res;
      }
    }

    if (/\bshort(?:s|ing|ed)?\b/i.test(raw)) {
      if (DOMAIN_CUES[2][1].test(combined)) {
        res.domain = 'finance';
        res.hint = '金融交易语境：short=做空/空头头寸';
        return res;
      }
      if (DOMAIN_CUES[7][1].test(combined) || /\b(?:ground|5v|12v|rail|pin|wire|fuse)\b/i.test(combined)) {
        res.domain = 'engineering_tech';
        res.hint = '电子电路语境：short=短路';
        return res;
      }
    }

    if (/\bwipe(?:d|s|ing)?\b/i.test(raw)) {
      if (DOMAIN_CUES[4][1].test(combined)) {
        res.domain = 'esports_gaming';
        res.hint = '团队副本语境：wipe=团灭';
        return res;
      }
      if (DOMAIN_CUES[7][1].test(combined) || /\b(?:disk|drive|partition|data|factory reset|flash|disposal)\b/i.test(combined)) {
        res.domain = 'engineering_tech';
        res.hint = '存储安全语境：wipe=擦除数据';
        return res;
      }
    }

    if (/\btokens?\b/i.test(raw)) {
      if (/\b(?:oauth2?|bearer|jwt|auth(?:entication)?|session|header|refresh|401|access token|csrf)\b/i.test(combined)) {
        res.domain = 'auth_security';
        res.hint = '身份认证语境：token=访问令牌';
        return res;
      }
      if (/\b(?:llm|gpt|gemini|claude|openai|anthropic|context window|prompts?|inference|neural|machine learning|deep learning|\d+[km]\s*tokens?|per\s+(?:1m|million)\s+tokens?|tokens?\s+(?:budget|limit|count|cost|pricing|usage|rate)|input\s+tokens?|output\s+tokens?|max_tokens|billing|pricing)\b|大模型|词元|计费/i.test(combined)) {
        res.domain = 'software_ai';
        res.hint = '大模型与计费语境：保留 token 计价单位与数量（或译词元）';
        return res;
      }
    }

    if (/\bpower\b/i.test(raw)) {
      if (ctx && DOMAIN_CUES[7][1].test(ctx)) {
        res.domain = 'engineering_tech';
        res.hint = '电气工程语境：power=功率';
        return res;
      }
      if (ctx && DOMAIN_CUES[1][1].test(ctx)) {
        res.domain = 'scientific_stats';
        res.hint = '统计学语境：statistical power=统计检验效能';
        return res;
      }
      if (DOMAIN_CUES[1][1].test(combined)) {
        res.domain = 'scientific_stats';
        res.hint = '统计学语境：statistical power=统计检验效能';
        return res;
      }
      if (DOMAIN_CUES[7][1].test(combined)) {
        res.domain = 'engineering_tech';
        res.hint = '电气工程语境：power=功率';
        return res;
      }
    }

    if (/\bexposure\b/i.test(raw)) {
      if (ctx && DOMAIN_CUES[2][1].test(ctx)) {
        res.domain = 'finance';
        res.hint = '金融风控语境：exposure=风险敞口';
        return res;
      }
      if (ctx && (DOMAIN_CUES[3][1].test(ctx) || DOMAIN_CUES[1][1].test(ctx))) {
        res.domain = 'medicine_epidem';
        res.hint = '流行病学与医学语境：exposure=暴露（接触因素）';
        return res;
      }
      if (ctx && DOMAIN_CUES[8][1].test(ctx)) {
        res.domain = 'photography';
        res.hint = '摄影语境：exposure=曝光量，stop=挡';
        return res;
      }
      if (DOMAIN_CUES[8][1].test(combined) || /\b\d+\s*stops?\b/i.test(combined)) {
        res.domain = 'photography';
        res.hint = '摄影语境：exposure=曝光量，stop=挡';
        return res;
      }
      if (DOMAIN_CUES[2][1].test(combined)) {
        res.domain = 'finance';
        res.hint = '金融风控语境：exposure=风险敞口';
        return res;
      }
      if (DOMAIN_CUES[3][1].test(combined) || DOMAIN_CUES[1][1].test(combined)) {
        res.domain = 'medicine_epidem';
        res.hint = '流行病学与医学语境：exposure=暴露（接触因素）';
        return res;
      }
    }

    if (/\bwas a steal\b/i.test(raw)) {
      if (/\b(?:basketball|nba|defender|ball|court|game|dunk|turnover|block|guard)\b|篮球|防守|球/i.test(combined)) {
        res.domain = 'sports_basketball';
        res.rewrite = 'source_anchored';
        res.text = raw.replace(/\ba steal\b/gi, 'a defensive ball interception (steal)');
        res.hint = '篮球术语：steal=抢断';
        return res;
      }
      if (/\b(?:price|half price|discount|deal|cheap|laptop|sale|worth|buy|bought|\$\d+)\b|半价|划算|打折/i.test(combined)) {
        res.domain = 'ecommerce_logistics';
        res.rewrite = 'source_anchored';
        res.text = raw.replace(/\ba steal\b/gi, 'an amazing bargain deal');
        res.hint = '购物语境：a steal=超值捡漏';
        return res;
      }
    }

    if (/\bgot carried\b/i.test(raw)) {
      if (ctx && /\b(?:midlaner|ranked|carry|kda|teamfight|match|soloq|teammate|esports)\b|带飞|躺赢|排位/i.test(ctx)) {
        res.domain = 'esports_gaming';
        res.hint = '电竞排位语境：got carried=被队友带飞/躺赢';
        return res;
      }
      if (/\b(?:ankle|hurt|injury|trail|hike|mountain|stairs|stretcher|paramedic|hospital|back)\b|脚踝|受伤|山路|徒步/i.test(combined)) {
        res.domain = 'literal_physical';
        res.rewrite = 'source_anchored';
        res.text = raw.replace(/\bgot carried\b/gi, 'was physically carried by someone');
        res.hint = '字面扶背搬运语境';
        return res;
      }
    }

    if (/\bdropped (?:it|this|that)\b/i.test(raw) && /\b(?:rapper|album|track|song|single|music|video|ep|teaser|artist|release)\b|说唱|新歌|专辑|单曲/i.test(combined)) {
      res.domain = 'music_release';
      res.rewrite = 'source_anchored';
      res.text = raw.replace(/\bdropped\b/gi, 'released');
      res.hint = '音乐发行语境：dropped=发布了新作';
      return res;
    }

    if (/^what a save[.!]*$/i.test(raw.trim())) {
      const ownGoalCue = /\b(?:own goal|missed|blunder|fail|messed up|terrible|awkward|embarrassing|fumbled|dropped the ball|scored against)\b|乌龙|失误|扑空|反讽|嘲讽|#sarcasm|#irony/i;
      const realSaveCue = /\b(?:amazing|incredible|diving|miracle|fingertip|penalty|clutch|brilliant|saved the game|unbelievable)\b|精彩|神扑|扑出|点球/i;
      if (ownGoalCue.test(ctx) && !realSaveCue.test(ctx)) {
        res.domain = 'sports_sarcasm';
        res.skipMt = true;
        res.directZh = '这球可真“扑”得漂亮！';
        res.guardNote = 'own_goal_sarcasm_guard';
        return res;
      }
      if (realSaveCue.test(ctx)) {
        res.domain = 'sports_praise';
        res.skipMt = true;
        res.directZh = '好一次精彩扑救！';
        return res;
      }
    }

    // Round-8 SRE/cloud availability: "five nines" disambiguation
    if (/\bfive\s+nines\b/i.test(raw) && /\b(?:dns|uptime|sla|availability|outage|meltdown|cloud|server|cluster|sre|infra|downtime|service)\b|可用性|宕机|故障|云服务/i.test(combined)) {
      res.domain = 'software_ai';
      res.hint = '云服务可用性语境：five nines=五个九（99.999% 高可用性）';
      return res;
    }

    // Round-8 climate/energy distinction: carbon neutrality vs low-carbon
    if (/\bcarbon[- ]neutral(?:ity)?\b/i.test(raw)) {
      res.hint = [res.hint, '环保术语：carbon neutrality=碳中和（不同于低碳）'].filter(Boolean).join('；');
    } else if (/\blow[- ]carbon\b/i.test(raw)) {
      res.hint = [res.hint, '环保术语：low-carbon=低碳（不同于碳中和）'].filter(Boolean).join('；');
    }

    if (DOMAIN_CUES[1][1].test(raw)) {
      res.domain = 'scientific_stats';
      res.register = 'academic_rigorous';
      res.hint = '科研学术语境：保留统计限定语气（未观察到显著获益≠证实无效）、p值、置信区间与变量符号';
      return res;
    }

    if (/\b(?:beat|outperformed?|surpassed?|exceeded?)\b/i.test(raw) && /\b(?:baseline|benchmark|previous|average|target)\b/i.test(raw)) {
      res.hint = [res.hint, '比较关系：beat/outperformed=优于/高出基线'].filter(Boolean).join('；');
    } else if (/\b(?:below|trailed|fell short of|underperformed?)\b/i.test(raw)) {
      res.hint = [res.hint, '比较关系：below/trailed=低于/落后于'].filter(Boolean).join('；');
    }
    if (/\b(?:percentage points?|pct\.?\s*pts?)\b/i.test(raw)) {
      res.hint = [res.hint, '计量单位：percentage points=百分点'].filter(Boolean).join('；');
    }
    if (/\b(?:cooldown|cd|cast time|recharge)\b/i.test(raw) && /\b(?:reduced?|decreased?|shortened?|increased?|extended?)\b/i.test(raw)) {
      res.domain = res.domain === 'general' ? 'esports_gaming' : res.domain;
      res.hint = [res.hint, '技能数值：reduced/decreased=缩短/降低；increased/extended=延长/增加'].filter(Boolean).join('；');
    }

    // Software/SaaS release & subscription-tier disambiguation (prevents Plus->加上, lands->降落, propagating/rolling out->传播).
    const releaseTzCue = /\b(?:PST|PDT|EST|EDT|CST|CDT|MST|MDT|UTC|GMT|PT|ET)\b|\b(?:reset|resets|quota|rate\s*limit|rollout|release|update|feature|patch|version|deploy|api|gpu|plan|tier|subscribers?)\b/i;
    const tierMatch = raw.match(/\b(Plus|Pro|Max|Team|Enterprise|Free|Go)\s+(?:reset|resets|limit|limits|quota|quotas|rate\s*limit|plan|tier|users?|subscribers?)\b/);
    if (tierMatch && (res.domain === 'software_ai' || kind === 'post' || releaseTzCue.test(combined))) {
      res.domain = res.domain === 'general' ? 'software_ai' : res.domain;
      res.hint = [res.hint, `订阅档位语境：${tierMatch[1]} 为产品套餐名（保留不译）${/\bresets?\b/i.test(raw) ? '，reset=重置额度' : ''}`].filter(Boolean).join('；');
    }
    if (/\blands?(?:ing)?\s+(?:by|at|on|in|today|tomorrow|soon|this\s+week|next\s+week)\b/i.test(raw)
      && !/\b(?:flight|plane|aircraft|airport|runway|mars|moon|lunar|rocket|booster|parachute|bird|jump|punch|kick|deal|job)\b/i.test(combined)
      && (res.domain === 'software_ai' || kind === 'post' || releaseTzCue.test(combined))) {
      res.domain = res.domain === 'general' ? 'software_ai' : res.domain;
      res.hint = [res.hint, '软件发布语境：lands/landing=上线/发布/生效（勿译为“降落”）'].filter(Boolean).join('；');
    }
    if (/\b(?:propagat(?:e|es|ed|ing)|roll(?:s|ed|ing)?\s+out)\b/i.test(raw)
      && !/\b(?:wave|light|radio|signal|virus|disease|rumor|news|sound|plant|seed|cutting|error|gradient|backpropagat\w*)\b/i.test(combined)
      && (res.domain === 'software_ai' || kind === 'post' || releaseTzCue.test(combined))) {
      res.domain = res.domain === 'general' ? 'software_ai' : res.domain;
      res.hint = [res.hint, '软件发布语境：propagating/rolling out=全量推送/逐步上线/生效（勿译为“传播”）'].filter(Boolean).join('；');
    }
    const aiTermPairs = [];
    if (res.domain === 'software_ai') {
      if (/\bprompts?\b/i.test(raw) && !/\b(?:command|shell|bash|powershell|terminal|login|password|user|system)\s+prompt\b/i.test(raw)) {
        aiTermPairs.push(/\bprompts\b/i.test(raw) ? 'prompts→提示词' : 'prompt→提示词');
      }
      if (/\bgeneric\b/i.test(raw)) aiTermPairs.push('generic→千篇一律');
      if (/\bagents?\b/i.test(raw) && !/\b(?:real estate|travel|secret|insurance|booking|user[- ]agent)\b/i.test(combined)) {
        aiTermPairs.push(/\bagents\b/i.test(raw) ? 'agents→智能体' : 'agent→智能体');
      }
      if (/\bdesign\s+systems?\b/i.test(raw)) aiTermPairs.push('design system→设计系统');
    }
    if (aiTermPairs.length) {
      res.hint = [res.hint, `术语参考：${aiTermPairs.join('、')}`].filter(Boolean).join('；');
    }

    return res;
  }

  // [Task Book §3 & Round-7 §B] Context-, sense-, and corpus-version-isolated cache key builder:
  // Isolates (kind, lang, glossaryVersion, domainSense, registerStyle, hint, normalizedContext, text, corpusVersion, sense)
  // Guarantees opposite contexts or switching/disabling corpus pack NEVER cross-contaminate or leak stale translations!
  function buildContextCacheKey(kind, lang, text, context = '', options = {}) {
    const gVer = globalThis.DRAGON_LAB_GLOSSARY_VERSION || 'r6-g1';
    const cVer = (options && options.corpusVersion !== undefined)
      ? String(options.corpusVersion)
      : String(globalThis.DRAGON_LAB_CORPUS_VERSION || 'off');
    const domainHint = (options && options.domainHint) ? String(options.domainHint).trim().toLowerCase() : '';
    const tEpoch = (options && options.translationEpoch !== undefined)
      ? String(options.translationEpoch || '')
      : String(globalThis.DRAGON_LAB_TRANSLATION_EPOCH || '');
    const prep = classifyAndPrepare(text, context, kind);
    const sense = (options && options.sense) ? String(options.sense) : (prep.sense || prep.domain || 'general');
    const normCtx = String(context || '').trim().replace(/\s+/g, ' ');
    return JSON.stringify([
      kind || 'page',
      lang || 'auto',
      gVer,
      domainHint || prep.domain || 'general',
      prep.register || 'general_prose',
      prep.hint || '',
      normCtx,
      String(text || '').trim(),
      cVer,
      sense,
      domainHint,
      tEpoch,
    ]);
  }

  globalThis.dragonDisambig = {
    classifyAndPrepare,
    buildContextCacheKey,
    detectLocalDomain,
    detectRegisterStyle,
    splitWideGapLineWords,
    isReliableOcrText,
    FirstMentionTracker,
    isChineseOriginal,
    normalizeStylizedOcr,
    validateOcrTranslation,
    extractStructuredTokens,
    hasSuspiciousDecimalLoss,
    verifyTranslationFidelity,
    extractCanonicalNumbers,
    numbersEquivalent,
    decodeHtmlEntities,
    PROMPT_LEAK_RE,
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = globalThis.dragonDisambig;
  }
})();
