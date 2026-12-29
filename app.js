// ============================================================
// 番剧录 —— 应用逻辑
// 两种运行模式：
//  1) 云端模式：firebase-config.js 已填入真实配置 → Google 登录 + Firestore 同步
//  2) 本地预览模式：配置仍是 TODO 占位 → 只读展示内置 364 条种子数据
// ============================================================
(function () {
  'use strict';

  // ---------- 时期（动态年份，不再停在 2026） ----------
  const BASE_PERIOD = '2019~2023';
  function sortPeriods(list) {
    return list.slice().sort((a, b) => {
      if (a === BASE_PERIOD) return -1;
      if (b === BASE_PERIOD) return 1;
      return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0);
    });
  }
  // 可选时期 = 2019~2023 + 2024..今年+2 + 数据里实际出现的任何时期
  function knownPeriods() {
    const set = new Set([BASE_PERIOD]);
    const now = new Date().getFullYear();
    for (let y = 2024; y <= now + 2; y++) set.add(String(y));
    records.forEach((r) => { if (r.status) set.add(r.status); });
    return sortPeriods([...set]);
  }

  const cfg = window.FIREBASE_CONFIG || {};
  const isPlaceholder = !cfg.apiKey || String(cfg.apiKey).indexOf('TODO') === 0;

  // 应用主人（firebase-config.js 里配置的 OWNER_UID）：只有这个账号能增删改。
  // 其他人即使登录了自己的 Google 账号，也只享有和访客一样的只读体验。
  const OWNER_UID = window.OWNER_UID || '';
  function isOwner() {
    return !!currentUser && !!OWNER_UID && currentUser.uid === OWNER_UID;
  }

  // ---------- 日期与时期 ----------
  // 今天的本地日期（YYYY-MM-DD）：一键导入（续集 / 新番导视）的看完日期用它。
  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  // 由看完日期推时期：2023 年及以前归入基础时期，其余就是年份本身。
  // 导入按「导入当天」算时期：一部 2026 年首播的番在 2027 年导入，就进 2027。
  function periodFromDate(dateStr) {
    const y = parseInt(String(dateStr || '').slice(0, 4), 10);
    if (isNaN(y)) return String(new Date().getFullYear());
    return y <= 2023 ? BASE_PERIOD : String(y);
  }

  // ---------- 系列：基底标题与自动归组 ----------
  // 把片名剥掉季度 / 部分 / 剧场版等后缀，得到「基底标题」（展示用，保留原名其余部分）。
  // 例：「关于我转生变成史莱姆这档事 第四季」→「关于我转生变成史莱姆这档事」；
  //     「鬼灭之刃 剧场版 无限列车篇」→「鬼灭之刃」；「XXX part2」→「XXX」。
  function baseTitleOf(name) {
    let s = String(name || '').trim();
    if (!s) return '';
    const cut = s.search(/剧场版|劇場版|总集篇|總集篇/);
    if (cut > 0) s = s.slice(0, cut);
    let prev;
    do {
      prev = s;
      s = s.replace(/[\s　]+$/, '');
      s = s.replace(/第[0-9０-９]+[季期幕]$/, '');
      s = s.replace(/第[一二三四五六七八九十]+[季期幕]$/, '');
      s = s.replace(/第[0-9０-９一二三四五六七八九十]+部分$/, '');
      s = s.replace(/(前半|后半|前篇|后篇|前編|後編)$/, '');
      s = s.replace(/[Pp][Aa][Rr][Tt][\s.]*[0-9０-９]+$/, '');
      s = s.replace(/第[0-9０-９]+クール$/, '');
      s = s.replace(/(最终季|最終季|完结季|完結季|完结篇|完結篇|最终章|最終章)$/, '');
      s = s.replace(/[Ss]eason[\s.]*[0-9]+$/, '');
      s = s.replace(/[0-9]+(st|nd|rd|th)[\s.]*[Ss]eason$/, '');
      s = s.replace(/[\s　]+(II|III|IV|V|VI|Ⅱ|Ⅲ|Ⅳ)$/, '');
    } while (s !== prev && s);
    return s.trim();
  }
  // 比较用键：基底标题去掉全部空白、全角数字转半角、英文转小写
  function baseKeyOf(name) {
    return baseTitleOf(name)
      .replace(/\s+/g, '')
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .toLowerCase();
  }
  // 完整标题比较键：不剥季度后缀（新一季是新作品，不是重看），
  // 只做空白 / 标点剥离、全角数字转半角、英文转小写——用来判断「同一部又看了一遍」。
  function fullKeyOf(name) {
    return String(name || '')
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      .replace(/[\s　·・…—–―‐-‒~〜～「」『』【】（）()〔〕［］\[\]｛｝{}《》〈〉＜＞<>:：;；,，、。.!！?？'"'""''/／\\＼|｜_＿+＋*＊&＆#＃@＠%％^＾=＝\-－]/g, '')
      .toLowerCase();
  }
  // 基底宽松键：先剥季度等后缀得到基底标题，再按完整标题键归一（连标点也剥掉）。
  function baseLooseKeyOf(name) {
    return fullKeyOf(baseTitleOf(name));
  }
  // 中文 / 全角数字转整数（一、二…十、十一、3、３）；解析不了返回 NaN
  function cnNum(t) {
    const s = String(t || '').replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const D = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (s === '十') return 10;
    if (s.length === 2 && s[0] === '十' && D[s[1]] != null) return 10 + D[s[1]];
    if (s.length === 2 && s[1] === '十' && D[s[0]] != null) return D[s[0]] * 10;
    if (s.length === 1 && D[s] != null) return D[s];
    return NaN;
  }
  // 季度签名：这部是系列里的哪一作——第几季 + 第几部分 / 前后篇 / 第几酷。
  // 剧场版 / 总集篇单独一类；最终季 / 完结篇记 'sF'；没有任何标记 = 第一季 's1'。
  // 导视判「已看过」时基底相同还不够，签名也必须相同，否则同系列没看过的新季
  // （甚至还没开播的）会被误判成已看过。
  function seasonSigOf(name) {
    const s = String(name || '');
    if (/剧场版|劇場版|总集篇|總集篇/.test(s)) return 'movie';
    let season = null;
    let m = s.match(/第([0-9０-９]+|[一二三四五六七八九十]+)[季期幕]/);
    if (m && !isNaN(cnNum(m[1]))) season = cnNum(m[1]);
    if (season == null) {
      m = s.match(/[Ss]eason[\s.]*([0-9]+)/) || s.match(/([0-9]+)(?:st|nd|rd|th)[\s.]*[Ss]eason/);
      if (m) season = parseInt(m[1], 10);
    }
    if (season == null) {
      m = s.match(/[\s　](II|III|IV|V|VI|Ⅱ|Ⅲ|Ⅳ|Ⅴ|Ⅵ)\s*$/);
      if (m) season = { II: 2, III: 3, IV: 4, V: 5, VI: 6, 'Ⅱ': 2, 'Ⅲ': 3, 'Ⅳ': 4, 'Ⅴ': 5, 'Ⅵ': 6 }[m[1]];
    }
    if (season == null) {
      if (/最终季|最終季|完结季|完結季|完结篇|完結篇|最终章|最終章/.test(s)) return 'sF';
      season = 1;
    }
    let part = '';
    const pm = s.match(/第([0-9０-９]+|[一二三四五六七八九十]+)部分/);
    if (pm && !isNaN(cnNum(pm[1]))) part = 'P' + cnNum(pm[1]);
    else {
      const pp = s.match(/[Pp][Aa][Rr][Tt][\s.]*([0-9]+)/);
      if (pp) part = 'P' + parseInt(pp[1], 10);
      else if (/后篇|後編|后半/.test(s)) part = 'B';
      else if (/前篇|前編|前半/.test(s)) part = 'A';
    }
    const cm = s.match(/第([0-9０-９]+)クール/);
    if (cm && !isNaN(cnNum(cm[1]))) part += 'C' + cnNum(cm[1]);
    return 's' + season + part;
  }
  // ---------- 观看次数（watchNo） ----------
  // 一条记录是第几遍看：watchNo 缺失时由 rewatch 推导（二刷过 = 2，没刷过 = 1）。
  function watchNoOf(r) {
    const n = r ? Number(r.watchNo) : NaN;
    if (!isNaN(n) && n >= 1) return Math.floor(n);
    return r && r.rewatch ? 2 : 1;
  }
  // 徽标文案：2→二刷、3→三刷、…、9→九刷、10 起用数字（如 12刷）
  const CN_WATCH = ['', '', '二', '三', '四', '五', '六', '七', '八', '九'];
  function watchBadgeText(n) {
    return n >= 10 ? n + '刷' : (CN_WATCH[n] || n) + '刷';
  }
  // 同名（完整标题键相同）记录已有的最大观看次数 +1；没有同名记录返回 1。
  // 一键导入与手动新增共用：又看了一遍同一部就自动递增。
  function nextWatchNoFor(name) {
    const key = fullKeyOf(name);
    if (!key) return 1;
    let max = 0;
    records.forEach((r) => {
      if (fullKeyOf(r.name) === key) max = Math.max(max, watchNoOf(r));
    });
    return max ? max + 1 : 1;
  }
  // 自动归组：新标题的基底若与某条已有记录的基底相同、或正好等于某个已有系列名，
  // 就返回那个系列名；找不到返回 null。pool 是候选记录数组（番剧传 records，
  // 媒体传同 kind 的条目，系列不跨类型混）。excludeId 排除正在编辑的那条自己。
  function suggestSeriesFor(name, pool, excludeId) {
    const key = baseKeyOf(name);
    if (!key) return null;
    let baseMatch = null;
    for (let i = 0; i < pool.length; i++) {
      const item = pool[i];
      if (!item || item.id === excludeId) continue;
      const s = String(item.series || '').trim();
      if (!s) continue;
      if (baseKeyOf(s) === key) return s;
      if (!baseMatch && baseKeyOf(item.name) === key) baseMatch = s;
    }
    return baseMatch;
  }
  // 一条记录所属系列的键：有系列名用系列名；还没归组（系列为空）时用它自己的标题，
  // 这样系列视图里每条记录都有归属——单作就是以自己为名的单成员系列。
  function seriesKeyOf(item) {
    return String(item.series || '').trim() || String(item.name || '').trim();
  }
  // 系列视图用：把列表里的每条记录都归入它所属的系列（按首次出现的位置排组），
  // 返回 [{name, members}]——单作也是一个只有 1 名成员的系列。
  function groupAllBySeries(items) {
    const byKey = {};
    const order = [];
    items.forEach((it) => {
      const k = seriesKeyOf(it);
      if (!byKey[k]) { byKey[k] = []; order.push(k); }
      byKey[k].push(it);
    });
    return order.map((k) => ({ name: k, members: byKey[k] }));
  }
  // 媒体各类型内用：同系列且成员 ≥2 的合成一个组（按首次出现的位置排），
  // 其余（无系列或系列只有自己一条）保持单条。返回 [{type:'series',name,members}|{type:'single',item}]。
  function groupBySeries(items) {
    const bySeries = {};
    items.forEach((it) => {
      const s = String(it.series || '').trim();
      if (s) (bySeries[s] = bySeries[s] || []).push(it);
    });
    const emitted = new Set();
    const out = [];
    items.forEach((it) => {
      const s = String(it.series || '').trim();
      if (s && bySeries[s].length >= 2) {
        if (!emitted.has(s)) {
          emitted.add(s);
          out.push({ type: 'series', name: s, members: bySeries[s] });
        }
      } else {
        out.push({ type: 'single', item: it });
      }
    });
    return out;
  }
  // 系列封面取哪条：首播最早的一条（无首播日期的排最后），再比看完 / 读完日期
  function seriesCoverMember(members, dateField) {
    return members.slice().sort((a, b) => {
      const ra = a.releaseDate || '9999', rb = b.releaseDate || '9999';
      if (ra !== rb) return ra < rb ? -1 : 1;
      const da = a[dateField] || '9999', db = b[dateField] || '9999';
      return da < db ? -1 : da > db ? 1 : 0;
    })[0];
  }
  // 系列折叠砖（全部目录系列视图与媒体各类型内共用）：封面 + 「全 X 部」徽标 + 系列名。
  // dataAttr 是点击时读的属性名，调用方按它绑定打开详情的回调。
  function seriesTileHTML(name, members, dateField, dataAttr) {
    const cover = seriesCoverMember(members, dateField);
    const body = '<div class="tile-placeholder">' + esc(name) + '</div>' +
      (cover.coverUrl ?
        '<img class="cover-fade" src="' + esc(coverSrc(cover.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
        'onerror="this.style.display=\'none\'">' : '');
    return '<div class="tile series-tile" ' + dataAttr + '="' + esc(name) + '">' + body +
      (members.length >= 2 ? '<span class="tile-badge">全 ' + members.length + ' 部</span>' : '') +
      '<div class="tile-overlay"><div class="tile-title">' + esc(name) + '</div></div></div>';
  }
  // 首播日期升序（无日期最后）、同日期按名称排——续集分组内与导视卡片共用
  function byReleaseThenName(getName) {
    return (a, b) => {
      const ra = a.releaseDate || '9999', rb = b.releaseDate || '9999';
      if (ra !== rb) return ra < rb ? -1 : 1;
      return String(getName(a)).localeCompare(String(getName(b)), 'zh');
    };
  }

  // ---------- 状态 ----------
  let records = [];           // [{id, name, episodes, date, status, rewatch, favorite, note, coverUrl, releaseDate, rating, tags}]
  let currentUser = null;
  let db = null;
  let auth = null;               // 云端模式下在启动段赋值
  let unsubscribe = null;        // 登录用户的监听
  let guestUnsubscribe = null;   // 访客只读监听
  let editingId = null;
  // 访问模式：preview=本地预览 / pending=云端模式等待判定 / owner=主人本人登录（可读写）
  //          member=登录了其他账号（只读，与访客一致）/ guest=未登录只读浏览
  //          login=访客读取不可用，回退到登录提示
  let accessMode = isPlaceholder ? 'preview' : 'guest';   // phase 45：云端模式起步就是游客可浏览，登录态随后由 auth 回调升级

  const state = {
    view: 'home',
    query: '',
    period: 'all',            // all | 某个时期（如 2019~2023 / 2027） | rewatch
    sort: 'date-asc',         // 默认：看完时间从旧到新
    tag: null,                // 当前按标签筛选（null = 不按标签筛）
    catalogueView: 'series',  // 全部目录展示方式：默认系列（v48）| list 列表 | wall 海报墙 | series 系列
    mediaKind: 'game',        // 媒体视图当前类型：game | novel | manga
    mediaQuery: '',           // 媒体视图的搜索词
    mediaSeriesName: null,    // 媒体视图里打开的系列名（null = 看全部）
    seasonId: null,           // 新番导视当前选中的季度 id（phase 43：默认当前季度）
    seasonUserPicked: false,  // 手动点过季度后为 true，自动定位让位
    guideTag: null,           // 新番导视当前按标签筛选（null = 不按标签筛）
    seriesName: null          // 系列详情视图当前打开的系列名
  };
  // v48：每次打开默认系列视图（不再读上次的选择）；会话内切换照常，
  // 从底部导航「片库」进来时也回到系列视图。
  const CATALOGUE_VIEW_KEY = 'fanju-catalogue-view';

  // ---------- 深色模式 ----------
  // 主题存在 localStorage('fanju-theme')；index.html 里有段内联脚本在样式加载前
  // 就按「记下的选择 → 系统 prefers-color-scheme」定好了 data-theme，这里负责切换与同步按钮。
  const THEME_KEY = 'fanju-theme';
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  }
  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    try { if (window.localStorage) window.localStorage.setItem(THEME_KEY, theme); } catch (e) { /* 忽略 */ }
    const btn = document.getElementById('btn-theme');
    if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
  }

  // ---------- 下雪特效（phase 27，设置里可开关） ----------
  const SNOW_KEY = 'fanju-snow';
  let snowOn = false;
  try {
    if (window.localStorage && window.localStorage.getItem(SNOW_KEY) === '1') snowOn = true;
  } catch (e) { /* localStorage 不可用时默认关 */ }
  let snowCtx = null;
  let snowFlakes = [];
  let snowRaf = 0;
  let snowRunning = false;
  function snowResize() {
    if (!els.snowCanvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    els.snowCanvas.width = Math.floor(window.innerWidth * dpr);
    els.snowCanvas.height = Math.floor(window.innerHeight * dpr);
    if (snowCtx) snowCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function snowInitFlakes() {
    snowFlakes = [];
    const n = Math.max(40, Math.min(110, Math.floor(window.innerWidth / 14)));
    for (let i = 0; i < n; i++) {
      snowFlakes.push({
        x: Math.random() * window.innerWidth,
        y: Math.random() * window.innerHeight,
        r: 1 + Math.random() * 2.2,
        s: 0.5 + Math.random() * 1.1,
        ph: Math.random() * Math.PI * 2,
        sw: 0.3 + Math.random() * 0.7
      });
    }
  }
  function snowTick(t) {
    if (!snowRunning || !snowCtx) return;
    const W = window.innerWidth, H = window.innerHeight;
    snowCtx.clearRect(0, 0, W, H);
    snowCtx.fillStyle = 'rgba(255,255,255,0.92)';
    snowCtx.shadowColor = 'rgba(110,130,180,0.45)';
    snowCtx.shadowBlur = 3;
    snowCtx.beginPath();
    for (const f of snowFlakes) {
      f.y += f.s;
      f.x += Math.sin(t / 1600 + f.ph) * f.sw * 0.4;
      if (f.y > H + 4) { f.y = -4; f.x = Math.random() * W; }
      if (f.x > W + 4) f.x = -4;
      if (f.x < -4) f.x = W + 4;
      snowCtx.moveTo(f.x + f.r, f.y);
      snowCtx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
    }
    snowCtx.fill();
    snowRaf = window.requestAnimationFrame(snowTick);
  }
  function startSnow() {
    if (!snowOn || snowRunning || !els.snowCanvas) return;
    if (!els.snowCanvas.getContext) return;
    snowCtx = els.snowCanvas.getContext('2d');
    if (!snowCtx) return;   // 不支持 canvas 的环境直接跳过，不报错
    els.snowCanvas.classList.remove('hidden');
    snowResize();
    if (!snowFlakes.length) snowInitFlakes();
    snowRunning = true;
    snowRaf = window.requestAnimationFrame(snowTick);
  }
  function stopSnow() {
    snowRunning = false;
    if (snowRaf) window.cancelAnimationFrame(snowRaf);
    if (els.snowCanvas) els.snowCanvas.classList.add('hidden');
    if (snowCtx && els.snowCanvas) snowCtx.clearRect(0, 0, els.snowCanvas.width, els.snowCanvas.height);
  }
  function applySnow() { if (snowOn) startSnow(); else stopSnow(); }

  // ---------- 魔法特效（phase 44；v47 改默认开）：星尘微光，尊重减少动态 ----------
  let magicOn = true;
  try { magicOn = window.localStorage.getItem('fanju-magic') !== '0'; } catch (e) { magicOn = true; }
  let magicRunning = false, magicRaf = 0, magicCtx = null, magicDots = [];
  function reducedMotion() {
    try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
    catch (e) { return false; }
  }
  function magicInitDots() {
    magicDots = [];
    const n = Math.max(14, Math.min(30, Math.floor(window.innerWidth / 48)));
    for (let i = 0; i < n; i++) {
      magicDots.push({
        x: Math.random() * window.innerWidth,
        y: Math.random() * window.innerHeight,
        r: 0.8 + Math.random() * 1.6,
        s: 0.08 + Math.random() * 0.22,
        ph: Math.random() * Math.PI * 2
      });
    }
  }
  function magicTick(t) {
    if (!magicRunning || !magicCtx) return;
    const W = window.innerWidth, H = window.innerHeight;
    magicCtx.clearRect(0, 0, W, H);
    for (const d of magicDots) {
      d.y -= d.s;
      d.x += Math.sin(t / 2400 + d.ph) * 0.12;
      if (d.y < -4) { d.y = H + 4; d.x = Math.random() * W; }
      const a = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t / 900 + d.ph));
      magicCtx.fillStyle = 'rgba(232, 160, 60, ' + a.toFixed(3) + ')';
      magicCtx.shadowColor = 'rgba(232, 160, 60, 0.8)';
      magicCtx.shadowBlur = 6;
      magicCtx.beginPath();
      magicCtx.arc(d.x, d.y, d.r, 0, Math.PI * 2);
      magicCtx.fill();
    }
    magicRaf = window.requestAnimationFrame(magicTick);
  }
  function startMagic() {
    if (!magicOn || reducedMotion() || magicRunning || !els.magicCanvas) return;
    if (!els.magicCanvas.getContext) return;
    magicCtx = els.magicCanvas.getContext('2d');
    if (!magicCtx) return;
    els.magicCanvas.width = window.innerWidth;
    els.magicCanvas.height = window.innerHeight;
    els.magicCanvas.classList.remove('hidden');
    if (!magicDots.length) magicInitDots();
    magicRunning = true;
    magicRaf = window.requestAnimationFrame(magicTick);
  }
  function stopMagic() {
    magicRunning = false;
    if (magicRaf) window.cancelAnimationFrame(magicRaf);
    if (els.magicCanvas) els.magicCanvas.classList.add('hidden');
  }
  function applyMagic() {
    document.body.classList.toggle('magic-on', magicOn && !reducedMotion());
    if (magicOn) startMagic(); else stopMagic();
  }
  window.addEventListener('resize', () => { if (snowRunning) snowResize(); });

  // ---------- 设置面板（phase 27） ----------
  // phase 59：冷启动固定回主页，「打开时默认进入」设置已删除（旧 fanju-start-view 键不再读）
  function setSwitchBtn(btn, on) {
    if (!btn) return;
    btn.textContent = on ? '开' : '关';
    btn.classList.toggle('btn-primary', on);
    btn.classList.toggle('btn-ghost', !on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  function refreshSettingsUI() {
    // 账号行：登录状态 + 登录/退出入口（和外边顶栏、主页的按钮同一套动作）
    if (els.setAccountInfo) {
      if (isPlaceholder) {
        els.setAccountInfo.textContent = '本地预览模式，无需登录';
      } else if (currentUser) {
        const who = currentUser.displayName || currentUser.email || '已登录账号';
        els.setAccountInfo.textContent = '已登录：' + who + (isOwner() ? '（本人账号）' : '（普通账号）');
      } else {
        els.setAccountInfo.textContent = inShell()
          ? '未登录：现在是本地模式，可以浏览、记番（都存本机）'
          : '未登录：游客只能浏览，登录本人账号后可记番、改记录';
      }
    }
    if (els.setLogin) els.setLogin.classList.toggle('hidden', !!currentUser || isPlaceholder);
    if (els.setLogout) els.setLogout.classList.toggle('hidden', !currentUser || isPlaceholder);
    setSwitchBtn(els.setSnow, snowOn);
    setSwitchBtn(els.setMagic, magicOn);
    setSwitchBtn(els.setTheme, currentTheme() === 'dark');
    if (els.setLocalInfo) {
      const n = loadPendingOps().length;
      let snapText = '暂无本地快照';
      try {
        const raw = window.localStorage && window.localStorage.getItem(RECORDS_SNAPSHOT_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.ts) snapText = '本地快照 ' + new Date(parsed.ts).toLocaleString('zh-CN', { hour12: false });
        }
      } catch (e) { /* 读不到就显示默认文案 */ }
      let syncText = '';
      if (inShell()) {
        syncText = syncedToday() ? ' · 今日已同步（每日第一次打开时同步）' : ' · 今日还没同步';
      }
      els.setLocalInfo.textContent = '待传修改 ' + n + ' 处 · ' + snapText + syncText +
        (n > 0 && !canEdit() ? '（登录本人账号后可上传）' : '');
    }
    if (els.setUploadNow) {
      els.setUploadNow.classList.toggle('hidden', !(canEdit() && loadPendingOps().length > 0));
    }
    if (els.setRowVisits) {
      els.setRowVisits.classList.toggle('hidden', !isOwner());
    }
    if (els.setRowDedupe) els.setRowDedupe.classList.toggle('hidden', !canEditLocal());
  }
  function openSettings() {
    if (detailCtx) hideDetail();   // v54：详情开着时点底部「设置」，先关详情再开设置
    refreshSettingsUI();
    if (els.settingsOverlay) els.settingsOverlay.classList.remove('hidden');
  }
  function closeSettings() {
    if (els.settingsOverlay) els.settingsOverlay.classList.add('hidden');
  }

  // ---------- 想看清单 ----------
  let watchlist = [];            // [{id, name, note, coverUrl, releaseDate, summary, createdAt}]
  let wlUnsubscribe = null;      // 登录用户侧的想看清单监听
  let wlGuestUnsubscribe = null; // 访客侧的想看清单监听
  let wlAvailable = true;        // 集合/规则还没上线时置 false，界面优雅降级为空清单
  let pendingWatchlistId = null; // 点了「看完了」的条目 id：新记录保存成功后自动把它从想看清单移除

  // ---------- 续集待看（sequels.json + sequel_marks 集合） ----------
  let sequelsData = [];          // sequels.json 的条目 [{watchedName, sequelName, releaseDate, episodes, coverUrl, status}]
  let sequelMarks = {};          // markId -> {action: 'watched'|'dismissed', ts}，有标记的续集对所有人隐藏
  let seqEntryByMark = {};       // 每次渲染时重建：markId -> 续集条目（按钮回调按它查）
  let seqUnsubscribe = null;
  let gmUnsubscribe = null;
  let gmGuestUnsubscribe = null;
  let seqGuestUnsubscribe = null;

  // ---------- 新番导视（seasons.json） ----------
  let seasonsData = [];          // [{id, label, items: [{name, releaseDate, coverUrl, episodes}]}]

  // ---------- 媒体（media_items 集合：GalGame / 小说 / 漫画） ----------
  const MEDIA_KINDS = {
    game:  { label: 'GalGame', releaseLabel: '发售日期', finishedLabel: '通关日期', countLabel: null, countUnit: '' },
    novel: { label: '小说', releaseLabel: '出版日期', finishedLabel: '读完日期', countLabel: '卷数', countUnit: '卷' },
    manga: { label: '漫画', releaseLabel: '出版日期', finishedLabel: '读完日期', countLabel: '话数', countUnit: '话' }
  };
  let formVerdict = '';   // 记番表单里的赞/踩选择（phase 41）：'' | 'like' | 'dislike'
  function setFormVerdict(v) {
    formVerdict = (v === 'like' || v === 'dislike') ? v : '';
    if (els.fLike) { els.fLike.classList.toggle('btn-primary', formVerdict === 'like'); els.fLike.classList.toggle('selected', formVerdict === 'like'); }
    if (els.fDislike) { els.fDislike.classList.toggle('btn-primary', formVerdict === 'dislike'); els.fDislike.classList.toggle('selected', formVerdict === 'dislike'); }
  }
  let mediaItems = [];           // [{id, kind, name, coverUrl, releaseDate, finishedDate, count, rating, note, favorite, series, createdAt}]
  let mediaAvailable = true;     // 集合/规则还没上线时置 false，界面优雅降级
  let mediaUnsubscribe = null;
  let mediaGuestUnsubscribe = null;
  let editingMediaId = null;
  let mediaEnrichData = null;    // media-enrich.json 的条目 [{kind, name, coverUrl, releaseDate, count}]
  let mediaEnrichAutoDone = false;
  let mediaImportsData = null;   // media-imports.json 的条目 [{kind, name, coverUrl, releaseDate, note, series}]
  let mediaImportsAutoDone = false;
  let mediaLoaded = false;       // media_items 快照是否已到过（空集合也算到）
  // 访客是否在主页点过「游客登录」（明确以游客身份只读浏览 → 显示只读标记）
  let guestChosen = false;

  // ---------- 登录方式门禁 ----------
  // 云端模式下，进全部目录/统计前必须先在主页选定登录方式：
  //   undecided = 还没选（全部目录/统计锁定）/ guest = 选了游客登录 / signed-in = 已 Google 登录
  // 游客选择记在 localStorage 里，同一设备下次打开不用重选；退出登录或点「重新选择登录方式」回到 undecided。
  // 本地预览模式没有登录概念，门禁恒开。
  const ACCESS_CHOICE_KEY = 'fanju-access-choice';
  let accessChoice = 'undecided';
  try {
    const savedChoice = window.localStorage && window.localStorage.getItem(ACCESS_CHOICE_KEY);
    if (savedChoice === 'guest') {
      accessChoice = 'guest';
      guestChosen = true;
    } else if (savedChoice === 'signed-in') {
      // 登录选择也记住（主人要求：登录后保持登录、离线也能进软件浏览）。
      // 这里记住的只是「进门方式」，能不能改数据仍由真实登录态决定。
      accessChoice = 'signed-in';
    }
  } catch (e) { /* localStorage 不可用时按未选择处理 */ }
  function persistAccessChoice() {
    try {
      if (!window.localStorage) return;
      if (accessChoice === 'guest' || accessChoice === 'signed-in') {
        window.localStorage.setItem(ACCESS_CHOICE_KEY, accessChoice);
      } else {
        window.localStorage.removeItem(ACCESS_CHOICE_KEY);
      }
    } catch (e) { /* 忽略存储失败 */ }
  }
  function gateOpen() {
    // phase 45：登录门禁页已删除（用户觉得进站先撞一堵登录墙没用）——
    // 任何平台打开都直接进内容，未登录 = 游客只读（网页）/ 本地模式（软件），
    // 登录入口只留在主页面板、顶栏与设置里，不再拦路。
    return true;
  }

  // ---------- 本地数据快照与离线待传队列 ----------
  // records 快照：每次云端数据到达就把全量记录存进 localStorage；下次打开
  // 先用快照把界面撑起来，不等登录恢复、不等云端——离线也能直接进软件看。
  // 待传队列：离线时新增的记录先存这里并在界面上显示，联网且本人登录后
  // 自动逐条传上云端（同名已存在则跳过，避免慢网络下重复建档）。
  const RECORDS_SNAPSHOT_KEY = 'fanju-records-snapshot-v1';
  const OUTBOX_KEY = 'fanju-outbox-v1';
  function saveRecordsSnapshot() {
    markSyncedToday();   // 云端记录到达 = 今天已同步（phase 46）
    try {
      if (!window.localStorage) return;
      window.localStorage.setItem(RECORDS_SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), records }));
    } catch (e) { /* 存不下就跳过，不影响正常使用 */ }
  }
  function loadRecordsSnapshot() {
    try {
      if (!window.localStorage) return null;
      const raw = window.localStorage.getItem(RECORDS_SNAPSHOT_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.records) || !parsed.records.length) return null;
      // 快照也按 id 去重：旧版本存下的重复快照读出来时先洗一遍
      const seen = new Set();
      return parsed.records.filter((r) => {
        if (!r || !r.id) return true;
        if (seen.has(r.id)) return false;
        seen.add(r.id);
        return true;
      });
    } catch (e) { return null; }
  }
  // 待传操作队列（phase 24 本地优先）：所有人都能改本地数据（新增/编辑/
  // 删除/收藏先落本地、立刻生效），只有本人能把这些修改上传云端。
  // 队列里是按顺序排好的操作：create（带 tempId）/ update / delete。
  const OPS_KEY = 'fanju-pending-ops-v1';
  function loadPendingOps() {
    try {
      if (!window.localStorage) return [];
      const parsed = JSON.parse(window.localStorage.getItem(OPS_KEY) || 'null');
      if (Array.isArray(parsed)) return parsed;
      // 从 phase 23 的待传队列（只有新增）迁移过来
      const old = JSON.parse(window.localStorage.getItem(OUTBOX_KEY) || '[]');
      if (Array.isArray(old) && old.length) {
        const migrated = old.map((data, i) => ({ op: 'create', tempId: 'local-m' + i, data }));
        savePendingOps(migrated);
        try { window.localStorage.removeItem(OUTBOX_KEY); } catch (e) { /* 忽略 */ }
        return migrated;
      }
      return [];
    } catch (e) { return []; }
  }
  function savePendingOps(ops) {
    try {
      if (window.localStorage) window.localStorage.setItem(OPS_KEY, JSON.stringify(ops));
    } catch (e) { /* 忽略存储失败 */ }
  }
  function queueOp(op) {
    const ops = loadPendingOps();
    // v61：同一部番的 create 只排一条——连点「看过了」/重复触发不许在队列里
    // 堆出多条同名新建（上传时就会建出多条重复记录，2026-12-17 事故）。
    if (op.op === 'create' && op.data && ops.some((o) => o.op === 'create' && o.data &&
        o.data.name === op.data.name &&
        Number(o.data.watchNo || 1) === Number(op.data.watchNo || 1))) return;
    ops.push(op);
    savePendingOps(ops);
    uploadPromptDismissed = false;   // 有新修改攒下时，重新向主人征求上传同意
  }
  // 上传同意（phase 25）：本地修改攒够后不自动上传——主人在线时亮出横幅，
  // 点「上传到云端」才传；点「先不」本次会话不再打扰，下次打开还会再问。
  let uploadPromptDismissed = false;
  function refreshUploadBanner() {
    if (!els.uploadBanner) return;
    const n = loadPendingOps().length;
    const show = !!db && canEdit() && n > 0 && !uploadPromptDismissed;
    els.uploadBanner.classList.toggle('hidden', !show);
    if (show) {
      els.uploadBannerText.textContent = '本机有 ' + n + ' 处修改还没上传到云端（只存在这台设备上）。';
    }
  }
  // 把一次字段修改折进待传队列：目标是本地新建的记录就并进它的 create，
  // 是云端记录就并进已有的 update（没有就新排一条），避免队列里堆重复操作。
  function queueUpdate(id, data) {
    const ops = loadPendingOps();
    const createOp = ops.find((o) => o.op === 'create' && o.tempId === id);
    if (createOp) {
      createOp.data = Object.assign({}, createOp.data, data);
      savePendingOps(ops);
      return;
    }
    const upd = ops.find((o) => o.op === 'update' && o.id === id);
    if (upd) {
      upd.data = Object.assign({}, upd.data, data);
      savePendingOps(ops);
      return;
    }
    queueOp({ op: 'update', id, data });
  }
  // 删一条记录：本地新建的直接撤掉它的 create；云端记录在主人直写场合
  // 直删，其余排一条 delete 等主人上传。删完本地立刻生效。
  async function deleteRecordSmart(id) {
    if (String(id).indexOf('local-') === 0) {
      savePendingOps(loadPendingOps().filter((o) => o.tempId !== id && o.id !== id));
      applyLocalChange();
      return;
    }
    if (ownerDirect()) {
      await db.collection('records').doc(id).delete();
      return;
    }
    savePendingOps(loadPendingOps().filter((o) => !(o.op === 'update' && o.id === id)));
    queueOp({ op: 'delete', id });
    applyLocalChange();
  }
  // 最近一次云端快照（未叠加本地修改）；null = 还没从云端拿到过。
  let cloudRecords = null;
  // 界面用的 records = 云端数据 + 按顺序叠加本地待传操作。
  function mergedRecords() {
    // 云端底稿先按 id 去重（保险：任何来源都不许同一条记录出现两遍）
    const seenIds = new Set();
    const base = [];
    for (const r of (cloudRecords || [])) {
      if (r && r.id) {
        if (seenIds.has(r.id)) continue;
        seenIds.add(r.id);
      }
      base.push(Object.assign({}, r));
    }
    const byId = new Map(base.map((r) => [r.id, r]));
    for (const op of loadPendingOps()) {
      if (op.op === 'create') {
        if (!byId.has(op.tempId)) {
          const rec = normalizeRecord(Object.assign({ id: op.tempId }, op.data));
          base.push(rec);
          byId.set(op.tempId, rec);
        }
      } else if (op.op === 'update') {
        const target = byId.get(op.id);
        if (target) Object.assign(target, op.data);
      } else if (op.op === 'delete') {
        const i = base.findIndex((r) => r.id === op.id);
        if (i !== -1) { byId.delete(op.id); base.splice(i, 1); }
      }
    }
    return base;
  }
  function applyLocalChange() {
    records = mergedRecords();
    saveRecordsSnapshot();
    renderAll();
    refreshUploadBanner();
  }
  // 想看清单的本地层（phase 26）：和记录同一套待传队列（wl-add / wl-del
  // 操作），云端快照打底、本地操作叠加；快照存 localStorage，离线打开时
  // 导视卡上的想看状态也完整。上传仍走主人同意的 flushPendingOps。
  let cloudWatchlist = null;
  const WATCHLIST_SNAPSHOT_KEY = 'fanju-watchlist-snapshot-v1';
  function saveWatchlistSnapshot() {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(WATCHLIST_SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), items: watchlist }));
      }
    } catch (e) { /* 存不下就跳过 */ }
  }
  function loadWatchlistSnapshot() {
    try {
      if (!window.localStorage) return null;
      const parsed = JSON.parse(window.localStorage.getItem(WATCHLIST_SNAPSHOT_KEY) || 'null');
      return parsed && Array.isArray(parsed.items) && parsed.items.length ? parsed.items : null;
    } catch (e) { return null; }
  }
  const MEDIA_SNAPSHOT_KEY = 'fanju-media-snapshot-v1';
  function saveMediaSnapshot() {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(MEDIA_SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), items: mediaItems }));
      }
    } catch (e) { /* 存不下就跳过 */ }
  }
  function loadMediaSnapshot() {
    try {
      if (!window.localStorage) return null;
      const parsed = JSON.parse(window.localStorage.getItem(MEDIA_SNAPSHOT_KEY) || 'null');
      return parsed && Array.isArray(parsed.items) && parsed.items.length ? parsed.items : null;
    } catch (e) { return null; }
  }
  const SEQMARKS_SNAPSHOT_KEY = 'fanju-seqmarks-snapshot-v1';
  function saveSeqMarksSnapshot() {
    try {
      if (window.localStorage) {
        window.localStorage.setItem(SEQMARKS_SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), marks: sequelMarks }));
      }
    } catch (e) { /* 存不下就跳过 */ }
  }
  function loadSeqMarksSnapshot() {
    try {
      if (!window.localStorage) return null;
      const parsed = JSON.parse(window.localStorage.getItem(SEQMARKS_SNAPSHOT_KEY) || 'null');
      return parsed && parsed.marks && typeof parsed.marks === 'object' ? parsed.marks : null;
    } catch (e) { return null; }
  }
  // ---------- 每日只同步一次（phase 46，用户定）：软件版每天第一次打开才连云端 ----------
  const SYNC_DAY_KEY = 'fanju-last-sync-day';
  let cloudSkipped = false;   // 今天已同步过且身在软件版时为 true：本日后续打开纯本地
  function markSyncedToday() {
    try { window.localStorage.setItem(SYNC_DAY_KEY, todayStr()); } catch (e) { /* 忽略 */ }
  }
  function syncedToday() {
    try { return window.localStorage.getItem(SYNC_DAY_KEY) === todayStr(); } catch (e) { return false; }
  }
  function mergedWatchlist() {
    const base = (cloudWatchlist || []).map((w) => Object.assign({}, w));
    for (const op of loadPendingOps()) {
      if (op.op === 'wl-add') {
        if (!base.some((w) => w.id === op.tempId)) base.push(Object.assign({ id: op.tempId }, op.data));
      } else if (op.op === 'wl-del') {
        const i = base.findIndex((w) => w.id === op.id);
        if (i !== -1) base.splice(i, 1);
      } else if (op.op === 'wl-update') {
        const hit = base.find((w) => w.id === op.id);
        if (hit) Object.assign(hit, op.data);
      }
    }
    return base;
  }
  function applyLocalWatchlistChange() {
    watchlist = mergedWatchlist();
    sortWatchlist();
    saveWatchlistSnapshot();
    renderWatchlist();
    renderSequels();
    renderSeasons();
    refreshUploadBanner();
  }
  // 删一条想看：本地加的撤掉它的 wl-add；云端条目在主人直写场合直删，
  // 其余排一条 wl-del 等主人同意上传。
  async function deleteWatchlistSmart(id) {
    if (String(id).indexOf('local-') === 0) {
      savePendingOps(loadPendingOps().filter((o) => o.tempId !== id));
      applyLocalWatchlistChange();
      return;
    }
    if (ownerDirect()) {
      await db.collection('watchlist').doc(id).delete();
      return;
    }
    queueOp({ op: 'wl-del', id });
    applyLocalWatchlistChange();
  }
  // 改一条想看的字段（赞/踩/收藏，v48）：本地条目折进它的 wl-add 操作；
  // 主人直写场合直接更新云端；其余排一条 wl-update，等主人同意上传时执行。
  async function updateWatchlistSmart(id, data) {
    if (!canEditLocal() || !db) return;
    if (String(id).indexOf('local-') === 0) {
      const ops = loadPendingOps();
      const add = ops.find((o) => o.op === 'wl-add' && o.tempId === id);
      if (add) { Object.assign(add.data, data); savePendingOps(ops); }
      applyLocalWatchlistChange();
      return;
    }
    if (ownerDirect()) {
      try { await db.collection('watchlist').doc(id).update(data); } catch (e) { /* 云端快照会纠正显示 */ }
      return;
    }
    const ops = loadPendingOps();
    const ex = ops.find((o) => o.op === 'wl-update' && o.id === id);
    if (ex) Object.assign(ex.data, data);
    else ops.push({ op: 'wl-update', id, data });
    savePendingOps(ops);
    uploadPromptDismissed = false;
    applyLocalWatchlistChange();
  }
  function setWatchlistVerdict(id, v) {
    const w = watchlist.find((x) => x.id === id);
    if (w) updateWatchlistSmart(id, { verdict: w.verdict === v ? '' : v });
  }
  function toggleWatchlistFavorite(id) {
    const w = watchlist.find((x) => x.id === id);
    if (w) updateWatchlistSmart(id, { favorite: !w.favorite });
  }

  // 能直写云端的场合：主人本人 + 联网 + 队列里没有攒着的修改（保顺序）。
  function ownerDirect() {
    return canEdit() && !cloudSkipped && loadPendingOps().length === 0 &&
      !(typeof navigator !== 'undefined' && navigator.onLine === false);
  }

  // ---------- 幂等建记录（v61） ----------
  // 2026-12-17 事故：续集「看过了」连点/多端并发时，每次点击都查本地 records
  // 快照（云端新记录还没经 onSnapshot 回来），于是同一部番被 add() 多次，
  // 云端出现 8 条同名。修法三层：①确定性文档 id（同名+watchNo 永远落同一
  // 文档，并发 set 也只剩一条）；②建之前向云端现查同名（不信本地快照）；
  // ③调用方加 in-flight 防连点。返回 true=本次新建，false=已存在跳过。
  function recordDocId(prefix, name, watchNo) {
    const str = String(name) + '|' + Number(watchNo || 1);
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return prefix + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }
  async function cloudHasRecord(name, watchNo) {
    try {
      const snap = await db.collection('records').where('name', '==', name).get();
      const docs = (snap && snap.docs) || [];
      return docs.some((d) => {
        const data = typeof d.data === 'function' ? d.data() : d.data;
        return Number((data && data.watchNo) || 1) === Number(watchNo || 1);
      });
    } catch (e) { return false; }   // 查不到就靠确定性 id 兜底
  }
  async function createRecordIdempotent(data, prefix) {
    if (records.some((r) => r.name === data.name &&
        Number(r.watchNo || 1) === Number(data.watchNo || 1))) return false;
    if (await cloudHasRecord(data.name, data.watchNo)) return false;
    const ref = db.collection('records').doc(recordDocId(prefix, data.name, data.watchNo));
    const existing = await ref.get();
    if (existing && existing.exists) return false;
    await ref.set(data);
    return true;
  }
  const watchedInFlight = new Set();   // 「看过了」防连点：同名处理中直接忽略
  let opsFlushing = false;
  async function flushPendingOps() {
    if (opsFlushing || !db || !canEdit()) return;
    if (!loadPendingOps().length) return;
    opsFlushing = true;
    let sent = 0;
    try {
      let ops = loadPendingOps();
      const flushedCreateKeys = new Set();   // v61：本次上传已建的同名记录不许再建
      for (const op of ops.slice()) {
        try {
          if (op.op === 'create') {
            const key = op.data.name + '|' + Number(op.data.watchNo || 1);
            const already = flushedCreateKeys.has(key) ||
              (cloudRecords || []).some((r) => r.name === op.data.name &&
                Number(r.watchNo || 1) === Number(op.data.watchNo || 1)) ||
              await cloudHasRecord(op.data.name, op.data.watchNo);
            if (!already) {
              await db.collection('records').doc(recordDocId('loc-', op.data.name, op.data.watchNo)).set(op.data);
              flushedCreateKeys.add(key);
              await syncWatchlistOnRecordCreate(op.data.name, null);
            }
          } else if (op.op === 'update') {
            await db.collection('records').doc(op.id).update(op.data);
          } else if (op.op === 'delete') {
            await db.collection('records').doc(op.id).delete();
          } else if (op.op === 'wl-add') {
            if (!(cloudWatchlist || []).some((w) => w.name === op.data.name)) {
              await db.collection('watchlist').add(op.data);
            }
          } else if (op.op === 'wl-del') {
            await db.collection('watchlist').doc(op.id).delete();
          } else if (op.op === 'wl-update') {
            await db.collection('watchlist').doc(op.id).update(op.data);
          }
        } catch (e) {
          if (e && e.code === 'not-found') {
            // 云端那条已经没了（在别处删了）：本地修改作废，跳过继续传后面的
          } else {
            throw e;
          }
        }
        ops = ops.filter((x) => x !== op);
        savePendingOps(ops);
        sent++;
      }
      if (sent) showNotice('☁️ 已把本机的 ' + sent + ' 处修改传上云端。');
    } catch (e) { /* 还是没网：剩下的留着下次再传 */ }
    opsFlushing = false;
    refreshUploadBanner();
  }

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const els = {
    notice: $('notice-bar'), userInfo: $('user-info'), readonlyBadge: $('readonly-badge'),
    uploadBanner: $('upload-banner'), uploadBannerText: $('upload-banner-text'),
    btnUploadNow: $('btn-upload-now'), btnUploadLater: $('btn-upload-later'),
    homeGuestSub: $('home-guest-sub'),
    btnLogin: $('btn-login'), btnLogout: $('btn-logout'),
    viewHome: $('view-home'),
    viewCatalogue: $('view-catalogue'), viewStats: $('view-stats'),
    viewFavorites: $('view-favorites'), viewVisits: $('view-visits'),
    viewWatchlist: $('view-watchlist'),
    viewUnfinished: $('view-unfinished'), viewSequels: $('view-sequels'),
    viewSeasons: $('view-seasons'), viewSeries: $('view-series'), viewMedia: $('view-media'),
    tabVisits: $('tab-visits'), favTabCount: $('fav-tab-count'),
    bottomNav: $('bottom-nav'), bnLib: $('bn-lib'),
    bnGuide: $('bn-guide'), bnStats: $('bn-stats'), bnMenu: $('bn-menu'),
    viewMenu: $('view-menu'), menuQuickref: $('menu-quickref'),
    menuDays: $('menu-days'), menuEmpty: $('menu-empty'),
    weightValue: $('weight-value'), weightSlider: $('weight-slider'),
    weightDate: $('weight-date'), weightSave: $('weight-save'),
    weightSavedTip: $('weight-saved-tip'), weightSummary: $('weight-summary'),
    weightAverages: $('weight-averages'),
    weightChart: $('weight-chart'), weightList: $('weight-list'),
    libSubbar: $('lib-subbar'), disSubbar: $('dis-subbar'),
    libChipCatalogue: $('lib-chip-catalogue'), libChipUnfinished: $('lib-chip-unfinished'),
    libChipSeries: $('lib-chip-series'), disChipAnniv: $('dis-chip-anniv'),
    disChipOnThisDay: $('dis-chip-onthisday'), viewOnThisDay: $('view-onthisday'),
    otdSub: $('otd-sub'), otdList: $('otd-list'), otdEmpty: $('otd-empty'),
    viewAnniv: $('view-anniv'), annivPage: $('anniv-page'),
    libChipFavorites: $('lib-chip-favorites'), libChipWatchlist: $('lib-chip-watchlist'),
    libChipMedia: $('lib-chip-media'),
    disChipSeasons: $('dis-chip-seasons'), disChipSequels: $('dis-chip-sequels'),
    mediaKindGame: $('media-kind-game'), mediaKindNovel: $('media-kind-novel'),
    mediaKindManga: $('media-kind-manga'),
    btnTheme: $('btn-theme'),
    btnSettings: $('btn-settings'), settingsOverlay: $('settings-overlay'),
    settingsBackdrop: $('settings-backdrop'), settingsClose: $('settings-close'),
    settingsClose2: $('settings-close-2'),
    setSnow: $('set-snow'), setTheme: $('set-theme'),
    setMagic: $('set-magic'), magicCanvas: $('magic-canvas'),
    setSyncNow: $('set-sync-now'),
    setAccountInfo: $('set-account-info'), setLogin: $('set-login'), setLogout: $('set-logout'),
    setResetLocal: $('set-reset-local'), btnTop: $('btn-top'),
    btnSeasonToolsToggle: $('btn-season-tools-toggle'), seasonToolsBody: $('season-tools-body'),
    setVisits: $('set-visits'), setRowVisits: $('set-row-visits'),
    setDedupe: $('set-dedupe'), setRowDedupe: $('set-row-dedupe'),
    dedupeDialog: $('dedupe-dialog'), dedupeBody: $('dedupe-body'), dedupeClose: $('dedupe-close'),

    setLocalInfo: $('set-local-info'), setUploadNow: $('set-upload-now'),
    snowCanvas: $('snow-canvas'), btnGuideTagsToggle: $('btn-guide-tags-toggle'),
    unfTabCount: $('unf-tab-count'), seqTabCount: $('seq-tab-count'),
    unfCountText: $('unf-count-text'), unfCards: $('unf-cards'), unfEmpty: $('unf-empty'),
    seqCountText: $('seq-count-text'), seqGroups: $('seq-groups'), seqEmpty: $('seq-empty'),
    seasonPills: $('season-pills'), seasonCountText: $('season-count-text'),
    seasonTagFilters: $('season-tag-filters'),
    seasonCards: $('season-cards'), seasonEmpty: $('season-empty'),
    btnSeriesBack: $('btn-series-back'), seriesTitle: $('series-title'),
    seriesCountText: $('series-count-text'), seriesCards: $('series-cards'),
    mediaSearch: $('media-search'), btnMediaAdd: $('btn-media-add'),
    mediaSeriesHead: $('media-series-head'), btnMediaSeriesBack: $('btn-media-series-back'),
    mediaSeriesTitle: $('media-series-title'),
    mediaCountText: $('media-count-text'), mediaCards: $('media-cards'), mediaEmpty: $('media-empty'),
    mediaDialog: $('media-dialog'), mediaForm: $('media-form'),
    mediaDialogTitle: $('media-dialog-title'),
    mName: $('m-name'), mRelease: $('m-release'), mFinished: $('m-finished'),
    mCountRow: $('m-count-row'), mCount: $('m-count'), mCountLabel: $('m-count-label'),
    mReleaseLabel: $('m-release-label'), mFinishedLabel: $('m-finished-label'),
    mFavorite: $('m-favorite'), mRating: $('m-rating'), mSeries: $('m-series'),
    mediaSeriesSuggestions: $('media-series-suggestions'),
    mNote: $('m-note'), mSummary: $('m-summary'), mCover: $('m-cover'),
    detailOverlay: $('detail-overlay'), detailBackdrop: $('detail-backdrop'),
    detailClose: $('detail-close'), detailBody: $('detail-body'),
    btnMediaDelete: $('btn-media-delete'), btnMediaCancel: $('btn-media-cancel'),
    btnViewList: $('btn-view-list'), btnViewWall: $('btn-view-wall'), btnViewSeries: $('btn-view-series'),
    tagFilters: $('tag-filters'), wall: $('wall'),
    homeAnniversaries: $('home-anniversaries'),
    homeOnThisDay: $('home-onthisday'),
    randomHint: $('random-hint'),
    btnRandom: $('btn-random'),
    randomOverlay: $('random-overlay'), randomModalBody: $('random-modal-body'),
    btnRandomClose: $('btn-random-close'), btnRandomAgain2: $('btn-random-again2'),
    btnFiltersToggle: $('btn-filters-toggle'), filtersBody: $('filters-body'),
    wlAddBox: $('wl-add-box'), wlName: $('wl-name'), wlNote: $('wl-note'), wlCover: $('wl-cover'),
    wlTabCount: $('wl-tab-count'), btnToolsToggle: $('btn-tools-toggle'), toolsFold: $('tools-fold'),
    seasonTagFold: $('season-tag-fold'),
    btnWlAdd: $('btn-wl-add'), wlList: $('wl-list'), wlEmpty: $('wl-empty'),
    wlCountText: $('wl-count-text'),
    posterControls: $('poster-controls'), posterPeriod: $('poster-period'),
    btnPoster: $('btn-poster'), btnPosterDownload: $('btn-poster-download'),
    posterCanvas: $('poster-canvas'),
    favCards: $('fav-cards'), favEmpty: $('fav-empty'), favCountText: $('fav-count-text'),
    visitsList: $('visits-list'), visitsEmpty: $('visits-empty'), btnClearVisits: $('btn-clear-visits'),
    brand: $('brand-home'),
    btnGoCatalogue: $('btn-go-catalogue'), btnGoStats: $('btn-go-stats'),
    btnAddHome: $('btn-add-home'), btnExportHome: $('btn-export-home'),
    homeAuthPanel: $('home-auth-panel'), homeAuthSignedout: $('home-auth-signedout'),
    homeAuthGuest: $('home-auth-guest'), homeAuthSignedin: $('home-auth-signedin'),
    homeUserInfo: $('home-user-info'), homeMemberBadge: $('home-member-badge'),
    homeAuthSub: $('home-auth-sub'),
    btnLoginHome: $('btn-login-home'), btnLoginHome2: $('btn-login-home-2'),
    btnGuestHome: $('btn-guest-home'),
    btnRechooseGuest: $('btn-rechoose-guest'), btnRechooseUser: $('btn-rechoose-user'),
    search: $('search'), sort: $('sort'), btnAdd: $('btn-add'), btnEnrich: $('btn-enrich'),
    btnExport: $('btn-export'),
    periodFilters: $('period-filters'), resultCount: $('result-count'),
    seedBox: $('seed-box'), btnSeed: $('btn-seed'),
    cards: $('cards'), emptyTip: $('empty-tip'),
    dialog: $('record-dialog'), form: $('record-form'), dialogTitle: $('dialog-title'),
    fName: $('f-name'), fEpisodes: $('f-episodes'), fDate: $('f-date'),
    fStatus: $('f-status'), fRewatch: $('f-rewatch'), fWatchNo: $('f-watchno'), fFavorite: $('f-favorite'),
    fUnfinished: $('f-unfinished'), fSeries: $('f-series'), seriesSuggestions: $('series-suggestions'),
    fLike: $('f-like'), fDislike: $('f-dislike'), fTags: $('f-tags'), tagPresets: $('tag-presets'),
    fNote: $('f-note'), fSummary: $('f-summary'), fCover: $('f-cover'), fRelease: $('f-release'),
    btnDelete: $('btn-delete'), btnCancel: $('btn-cancel')
  };

  function showNotice(html) {
    els.notice.innerHTML = html;
    els.notice.classList.remove('hidden');
  }
  function hideNotice() { els.notice.classList.add('hidden'); }

  // ---------- 权限与视图切换 ----------
  // 可浏览：本地预览 / 主人 / 登录了其他账号（member，只读）/ 访客只读（公开读取成功）
  function canBrowse() {
    return isPlaceholder || accessMode === 'owner' || accessMode === 'member' || accessMode === 'guest';
  }
  // 可增删改：只有本人本人（登录账号的 uid === OWNER_UID）；
  // 登录了其他账号的人与访客一样只读，不提供任何修改入口。
  function canEdit() {
    return !isPlaceholder && accessMode === 'owner' && isOwner();
  }
  // 在安卓软件壳里运行（壳的 UA 带 FanjuApp/）。软件版与网页版的门槛不同：
  // 软件版先进内容、不登录也能改本地；网页版游客只读。
  function inShell() {
    return typeof navigator !== 'undefined' && /FanjuApp\//.test(navigator.userAgent || '');
  }
  // 本地可改（phase 25）：软件版不登录就能改本地数据；网页版只有本人能改
  // （游客/普通账号只读）。上传云端始终只有本人、且要经你点同意。
  function canEditLocal() {
    if (isPlaceholder) return false;
    if (inShell()) return true;
    return canEdit();
  }
  // 是否以 Google 账号登录（主人与登录了其他账号的人都算；
  // 游客模式与还没选登录方式时不算）。主页的随机重温与顶部统计行按它显隐。
  function isSignedIn() {
    return !!currentUser;
  }
  // 按当前权限显隐一切「修改类」控件：记一部、种子导入、应用补全数据（卡片编辑按钮在渲染时判断）
  function applyAccessUI() {
    const edit = canEdit();
    const localEdit = canEditLocal();
    els.btnAdd.classList.toggle('hidden', !localEdit);
    els.btnAddHome.classList.toggle('hidden', !localEdit);
    // 导出 Excel 只对主人开放：访客与登录了其他账号的人都看不到按钮（函数本身也会拦截）
    const exportOk = isPlaceholder || isOwner();
    els.btnExport.classList.toggle('hidden', !exportOk);
    if (els.btnExportHome) els.btnExportHome.classList.toggle('hidden', !exportOk);
    // 门禁未开时，全部目录/统计/收藏/想看等标签呈锁定样式（点击会回到主页并提示先选登录方式）
    const locked = !gateOpen();
    els.bnLib.classList.toggle('locked', locked);
    els.bnGuide.classList.toggle('locked', locked);
    els.bnStats.classList.toggle('locked', locked);
    if (els.bnMenu) els.bnMenu.classList.toggle('locked', locked);
    els.btnGoCatalogue.classList.toggle('locked', locked);
    els.btnGoStats.classList.toggle('locked', locked);
    // 媒体新增按钮只有本人能用
    els.btnMediaAdd.classList.toggle('hidden', !edit);
    // 年度报告海报只有本人能生成；想看清单的新增框也只有本人能用
    els.posterControls.classList.toggle('hidden', !(isPlaceholder || isOwner()));
    els.wlAddBox.classList.toggle('hidden', !localEdit);
    // 访客记录标签只有本人能看到（访客、登录了其他账号的人、未选登录方式时一律隐藏）
    if (els.tabVisits) els.tabVisits.classList.toggle('hidden', !(accessMode === 'owner' && isOwner()));
    // 身份标记：不是主人时显示。软件版是「本地模式」（能改、只存本机）；
    // 网页版非主人是真正的只读浏览。
    const showReadonly = !isPlaceholder && !isOwner() && gateOpen();
    els.readonlyBadge.classList.toggle('hidden', !showReadonly);
    if (showReadonly) {
      els.readonlyBadge.textContent = inShell() ? '本地模式：修改只存本机' : '只读浏览';
    }
    if (!edit) {
      els.seedBox.classList.add('hidden');
      els.btnEnrich.classList.add('hidden');
    }
    renderHomeAuth();
  }

  // 主页登录面板（仅云端模式）：未登录时给出「用 Google 登录 / 游客登录」两种方式；
  // 点了游客登录后显示游客身份状态；已登录时显示当前账号状态。
  function renderHomeAuth() {
    if (!els.homeAuthPanel) return;
    if (isPlaceholder) { els.homeAuthPanel.classList.add('hidden'); return; }
    els.homeAuthPanel.classList.remove('hidden');
    if (currentUser) {
      els.homeAuthSignedout.classList.add('hidden');
      els.homeAuthGuest.classList.add('hidden');
      els.homeAuthSignedin.classList.remove('hidden');
      els.homeUserInfo.textContent = currentUser.displayName || currentUser.email || '';
      const member = accessMode === 'member';
      els.homeMemberBadge.classList.toggle('hidden', !member);
      els.homeAuthSub.textContent = member
        ? '这个账号可以在本机新增、修改（只存本地），上传云端需本人账号。'
        : '你是本人账号，可以记新番、修改和删除记录。';
    } else if (accessMode === 'guest' && (guestChosen || inShell())) {
      els.homeAuthSignedout.classList.add('hidden');
      els.homeAuthSignedin.classList.add('hidden');
      els.homeAuthGuest.classList.remove('hidden');
      if (els.homeGuestSub) {
        els.homeGuestSub.textContent = inShell()
          ? '软件版可以不登录：直接浏览、记番、改记录，都存在本机；登录本人账号并经你同意后才会上传云端。'
          : '你正在以游客身份浏览，只能看全部目录和统计，不能新增或修改记录。';
      }
    } else {
      els.homeAuthGuest.classList.add('hidden');
      els.homeAuthSignedin.classList.add('hidden');
      els.homeAuthSignedout.classList.remove('hidden');
    }
  }

  function applyView() {
    const view = state.view;
    // phase 31：底部主导航高亮按大区算；二级标签条只在所属大区显示
    const LIB_VIEWS = ['catalogue', 'unfinished', 'favorites', 'watchlist', 'media', 'series'];
    const DIS_VIEWS = ['seasons', 'sequels', 'anniv', 'onthisday'];
    els.bnLib.classList.toggle('active', LIB_VIEWS.indexOf(view) !== -1);
    els.bnGuide.classList.toggle('active', DIS_VIEWS.indexOf(view) !== -1);
    els.bnStats.classList.toggle('active', view === 'stats');
    if (els.bnMenu) els.bnMenu.classList.toggle('active', view === 'menu');
    els.libSubbar.classList.toggle('hidden', !(canBrowse() && LIB_VIEWS.indexOf(view) !== -1));
    els.disSubbar.classList.toggle('hidden', !(canBrowse() && DIS_VIEWS.indexOf(view) !== -1));
    els.libChipUnfinished.classList.toggle('active', view === 'unfinished');
    els.libChipFavorites.classList.toggle('active', view === 'favorites');
    els.libChipWatchlist.classList.toggle('active', view === 'watchlist');
    els.libChipMedia.classList.toggle('active', view === 'media');
    els.disChipSeasons.classList.toggle('active', view === 'seasons');
    els.disChipSequels.classList.toggle('active', view === 'sequels');
    els.disChipAnniv.classList.toggle('active', view === 'anniv');
    els.disChipOnThisDay.classList.toggle('active', view === 'onthisday');
    els.libChipSeries.classList.toggle('active', view === 'catalogue' && state.catalogueView === 'series');
    els.libChipCatalogue.classList.toggle('active', view === 'catalogue' && state.catalogueView !== 'series');
    els.mediaKindGame.classList.toggle('active', state.mediaKind === 'game');
    els.mediaKindNovel.classList.toggle('active', state.mediaKind === 'novel');
    els.mediaKindManga.classList.toggle('active', state.mediaKind === 'manga');
    const browse = canBrowse();
    els.viewHome.classList.toggle('hidden', !browse || view !== 'home');
    els.viewCatalogue.classList.toggle('hidden', !browse || view !== 'catalogue');
    els.viewStats.classList.toggle('hidden', !browse || view !== 'stats');
    els.viewFavorites.classList.toggle('hidden', !browse || view !== 'favorites');
    els.viewWatchlist.classList.toggle('hidden', !browse || view !== 'watchlist');
    els.viewUnfinished.classList.toggle('hidden', !browse || view !== 'unfinished');
    els.viewSequels.classList.toggle('hidden', !browse || view !== 'sequels');
    els.viewSeasons.classList.toggle('hidden', !browse || view !== 'seasons');
    els.viewAnniv.classList.toggle('hidden', !browse || view !== 'anniv');
    els.viewOnThisDay.classList.toggle('hidden', !browse || view !== 'onthisday');
    els.viewSeries.classList.toggle('hidden', !browse || view !== 'series');
    els.viewMedia.classList.toggle('hidden', !browse || view !== 'media');
    if (els.viewMenu) els.viewMenu.classList.toggle('hidden', !browse || view !== 'menu');
    // 访客记录视图双保险：不是主人本人就绝不显示（标签隐藏之外，视图本身再验一次）
    els.viewVisits.classList.toggle('hidden', !(browse && view === 'visits' && isOwner()));
    applyNavVisibility();
    if (browse && view === 'home') renderHome();
    if (browse && view === 'stats') renderStats();
    if (browse && view === 'favorites') renderFavorites();
    if (browse && view === 'watchlist') renderWatchlist();
    if (browse && view === 'unfinished') renderUnfinished();
    if (browse && view === 'sequels') renderSequels();
    if (browse && view === 'seasons') { refreshAutoSeason(); renderSeasons(); }
    if (browse && view === 'onthisday') renderOnThisDay();
    if (browse && view === 'anniv') renderAnnivPage();
    if (browse && view === 'series') renderSeriesDetail();
    if (browse && view === 'media') renderMedia();
    if (browse && view === 'visits' && isOwner()) loadVisits();
    if (browse && view === 'menu') renderMenu();
  }
  // ---------- 菜单（v66）：做法速查 + 每日菜单，数据在 menu-data.json ----------
  // 更新菜单：往 menu-data.json 的 days 里加新的一天（或改 quickref），
  // 重新部署该文件即可；页面按日期倒序展示，今天/明天自动置顶。
  // 纯展示，不读写任何云端/本地记录数据。
  let menuData = null;
  let menuLoading = false;
  function menuDateStr(offset) {
    const d = new Date(); d.setDate(d.getDate() + (offset || 0));
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  // ---------- 记晨重（v67）：菜单页顶部，数据只存本地 localStorage ----------
  // key fanju-weight-log：[{date:'YYYY-MM-DD', jin:160.6}]，同日覆盖。
  // 不碰 Firestore/权限/同步；软件版离线可用。目标 150 斤。
  const WEIGHT_KEY = 'fanju-weight-log';
  const WEIGHT_GOAL = 150;
  const WEIGHT_SEED = [
    { date: '2026-12-14', jin: 163 }, { date: '2026-12-15', jin: 161.3 },
    { date: '2026-12-16', jin: 160 }, { date: '2026-12-17', jin: 159.6 },
    { date: '2026-12-18', jin: 160.3 }, { date: '2026-12-21', jin: 159.3 },
    { date: '2026-12-22', jin: 158 }, { date: '2026-12-25', jin: 160.7 },
    { date: '2026-12-29', jin: 160.6 },
  ];
  // +1e-6 抵消浮点误差：160.65 应四舍五入为 160.7，不是 160.6
  function weightRound1(n) { return Math.round(n * 10 + 1e-6) / 10; }
  function loadWeightLog() {
    let log = null;
    try {
      const raw = window.localStorage && window.localStorage.getItem(WEIGHT_KEY);
      if (raw) log = JSON.parse(raw);
    } catch (e) { log = null; }
    if (!Array.isArray(log) || !log.length) {
      log = WEIGHT_SEED.slice();
      saveWeightLog(log);
    }
    return log
      .filter((r) => r && /^\d{4}-\d{2}-\d{2}$/.test(r.date) && isFinite(Number(r.jin)))
      .map((r) => ({ date: r.date, jin: weightRound1(Number(r.jin)) }))
      .sort((a, b) => a.date.localeCompare(b.date));
  }
  function saveWeightLog(log) {
    try {
      if (window.localStorage) window.localStorage.setItem(WEIGHT_KEY, JSON.stringify(log));
    } catch (e) { /* 本地存储不可用时静默 */ }
  }
  function setWeightPicker(jin) {
    if (!els.weightSlider) return;
    const v = weightRound1(Math.min(Number(els.weightSlider.max), Math.max(Number(els.weightSlider.min), jin)));
    els.weightSlider.value = String(v);
    if (els.weightValue) els.weightValue.textContent = v.toFixed(1);
  }
  let weightWired = false;
  function renderWeight() {
    if (!els.weightSlider || !els.weightSummary) return;
    const log = loadWeightLog();
    const latest = log.length ? log[log.length - 1] : { date: menuDateStr(0), jin: 160.6 };
    // 滑动范围 = 上次记录 ±5 斤，减重后自动跟着平移，不写死
    els.weightSlider.min = String(weightRound1(latest.jin - 5));
    els.weightSlider.max = String(weightRound1(latest.jin + 5));
    els.weightSlider.step = '0.1';
    setWeightPicker(latest.jin);
    if (els.weightDate && !els.weightDate.value) els.weightDate.value = menuDateStr(0);
    const diff = weightRound1(latest.jin - WEIGHT_GOAL);
    els.weightSummary.textContent = '最新晨重 ' + latest.jin.toFixed(1) + ' 斤（' + latest.date + '），' +
      (diff > 0 ? '距目标150斤还差 ' + diff.toFixed(1) + ' 斤。' : '已达到目标150斤，稳住！');
    // 平均体重（v68，纯本地计算）：近7天 = 最新记录日往前共7个自然日，
    // 只平均有记录的日子并标注天数；全部平均 = 所有记录平均。单日波动大，看平均更准。
    if (els.weightAverages) {
      const avg = (rows) => rows.length
        ? weightRound1(rows.reduce((s, r) => s + r.jin, 0) / rows.length) : null;
      const end = new Date(latest.date + 'T00:00:00');
      const start = new Date(end); start.setDate(start.getDate() - 6);
      const p2 = (n) => String(n).padStart(2, '0');
      const startStr = start.getFullYear() + '-' + p2(start.getMonth() + 1) + '-' + p2(start.getDate());
      const last7 = log.filter((r) => r.date >= startStr && r.date <= latest.date);
      const avg7 = avg(last7), avgAll = avg(log);
      els.weightAverages.innerHTML =
        '<div class="weight-avg"><span>近7天平均</span><b>' +
        (avg7 === null ? '—' : avg7.toFixed(1) + ' 斤') + '</b>' +
        '<small>' + esc(startStr.slice(5)) + '~' + esc(latest.date.slice(5)) +
        '，' + last7.length + '天有记录</small></div>' +
        '<div class="weight-avg"><span>全部平均</span><b>' +
        (avgAll === null ? '—' : avgAll.toFixed(1) + ' 斤') + '</b>' +
        '<small>共' + log.length + '条记录</small></div>';
    }
    // 简单折线图（纯 SVG，无外部库）：全部记录 + 150 斤目标虚线
    if (els.weightChart) {
      const W = 640, H = 180, padL = 44, padR = 14, padT = 14, padB = 26;
      const vals = log.map((r) => r.jin).concat([WEIGHT_GOAL]);
      let lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
      if (hi - lo < 4) { hi += 2; lo -= 2; }
      const x = (i) => padL + (log.length <= 1 ? (W - padL - padR) / 2 : i * (W - padL - padR) / (log.length - 1));
      const y = (v) => padT + (hi - v) * (H - padT - padB) / (hi - lo);
      const pts = log.map((r, i) => x(i).toFixed(1) + ',' + y(r.jin).toFixed(1)).join(' ');
      const dots = log.map((r, i) =>
        '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(r.jin).toFixed(1) + '" r="3.5" class="weight-dot"><title>' +
        esc(r.date) + ' ' + r.jin.toFixed(1) + '斤</title></circle>').join('');
      els.weightChart.innerHTML =
        '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="晨重趋势图">' +
        '<line x1="' + padL + '" y1="' + y(WEIGHT_GOAL).toFixed(1) + '" x2="' + (W - padR) +
        '" y2="' + y(WEIGHT_GOAL).toFixed(1) + '" class="weight-goal-line"/>' +
        '<text x="' + (W - padR) + '" y="' + (y(WEIGHT_GOAL) - 5).toFixed(1) +
        '" text-anchor="end" class="weight-chart-text">目标150斤</text>' +
        '<text x="' + (padL - 6) + '" y="' + (y(hi) + 4).toFixed(1) +
        '" text-anchor="end" class="weight-chart-text">' + hi.toFixed(1) + '</text>' +
        '<text x="' + (padL - 6) + '" y="' + (y(lo) + 4).toFixed(1) +
        '" text-anchor="end" class="weight-chart-text">' + lo.toFixed(1) + '</text>' +
        (log.length ? '<text x="' + padL + '" y="' + (H - 6) + '" class="weight-chart-text">' + esc(log[0].date.slice(5)) + '</text>' +
          '<text x="' + (W - padR) + '" y="' + (H - 6) + '" text-anchor="end" class="weight-chart-text">' +
          esc(latest.date.slice(5)) + '</text>' : '') +
        '<polyline points="' + pts + '" class="weight-line"/>' + dots + '</svg>';
    }
    if (els.weightList) {
      els.weightList.innerHTML = log.slice().reverse().slice(0, 14).map((r) =>
        '<div class="weight-row"><span>' + esc(r.date) + '</span><b>' + r.jin.toFixed(1) + ' 斤</b></div>').join('');
    }
    if (!weightWired) {
      weightWired = true;
      els.weightSlider.addEventListener('input', () => setWeightPicker(Number(els.weightSlider.value)));
      document.querySelectorAll('.weight-step').forEach((btn) => {
        btn.addEventListener('click', () => setWeightPicker(Number(els.weightSlider.value) + Number(btn.dataset.delta)));
      });
      if (els.weightSave) els.weightSave.addEventListener('click', () => {
        const date = (els.weightDate && els.weightDate.value) || menuDateStr(0);
        const jin = weightRound1(Number(els.weightSlider.value));
        const cur = loadWeightLog().filter((r) => r.date !== date);
        cur.push({ date, jin });
        cur.sort((a, b) => a.date.localeCompare(b.date));
        saveWeightLog(cur);
        if (els.weightSavedTip) els.weightSavedTip.textContent = '已保存 ' + date + ' ' + jin.toFixed(1) + ' 斤';
        renderWeight();
        setWeightPicker(jin);
      });
    }
  }
  function renderMenu() {
    renderWeight();
    if (!els.menuQuickref || !els.menuDays) return;
    if (!menuData) {
      if (!menuLoading) {
        menuLoading = true;
        fetch('./menu-data.json', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : Promise.reject(new Error('menu-data ' + r.status))))
          .then((data) => { menuData = data; menuLoading = false; renderMenu(); })
          .catch(() => { menuLoading = false; if (els.menuEmpty) els.menuEmpty.classList.remove('hidden'); });
      }
      return;
    }
    if (els.menuEmpty) els.menuEmpty.classList.add('hidden');
    const quick = Array.isArray(menuData.quickref) ? menuData.quickref : [];
    els.menuQuickref.innerHTML = quick.map((q) =>
      '<div class="menu-qr-card"><div class="menu-qr-head"><b>' + esc(q.name) + '</b>' +
      '<span class="menu-qr-time">' + esc(q.time) + '</span></div>' +
      '<div class="menu-qr-power">电磁炉 ' + esc(q.power) + '</div>' +
      '<p class="menu-qr-how">' + esc(q.how) + '</p></div>').join('');
    const today = menuDateStr(0), tomorrow = menuDateStr(1);
    const days = (Array.isArray(menuData.days) ? menuData.days.slice() : [])
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));
    // 今天/明天置顶（明天在最前，其次今天），其余按日期倒序
    const rank = (d) => (d.date === tomorrow ? 0 : d.date === today ? 1 : 2);
    days.sort((a, b) => rank(a) - rank(b) || String(b.date).localeCompare(String(a.date)));
    els.menuDays.innerHTML = days.map((d) => {
      const tag = d.date === today ? ' · 今天' : d.date === tomorrow ? ' · 明天' : '';
      const meals = (d.meals || []).map((m) =>
        '<p class="menu-meal">' + esc(m.text).replace(/\n/g, '<br>') + '</p>').join('');
      const prep = d.prep ? '<p class="menu-meal menu-prep">' + esc(d.prep).replace(/\n/g, '<br>') + '</p>' : '';
      const ex = d.exercise ? '<p class="menu-meal menu-exercise">' + esc(d.exercise).replace(/\n/g, '<br>') + '</p>' : '';
      return '<div class="menu-day' + (tag ? ' menu-day-top' : '') + '">' +
        '<h4 class="menu-day-title">' + esc(d.date) + ' ' + esc(d.weekday || '') + tag + '</h4>' +
        meals + prep + ex + '</div>';
    }).join('');
  }
  // 媒体页签：三个页签共用一个视图，点哪个就切到哪个 kind（并退出系列详情）
  function setMediaKind(kind) {
    state.mediaKind = kind;
    state.mediaSeriesName = null;
    setView('media');
  }
  // ---------- 历史导航（浏览器前进 / 后退，含鼠标侧键） ----------
  // 每次视图切换都把一份「视图快照」推进浏览器历史：{view, mediaKind, mediaSeriesName, seriesName}。
  // 按后退 / 前进（浏览器按钮、鼠标侧键、手势都走同一条路）时 popstate 把快照还原成
  // 对应视图，还原过程不再推新条目。首次导航用 replaceState 占位；重复选中当前视图
  // （快照与上一条相同）不重复推。弹窗开着时按后退：先关弹窗并把当前视图重新推一条，
  // 这一次后退只消费在关弹窗上，不离开当前视图（也不进深链接，URL 始终不变）。
  // v62：统一滚动恢复。安卓 WebView/浏览器在 history.back() 后会异步把滚动
  // 拉回历史条目保存的位置（系列详情条目是在顶部创建的），单次 rAF/0ms 恢复
  // 会被它覆盖、表现为返回跳顶部；所以恢复要跨帧重试到 450ms，用户一动手
  // 滚动（触摸/滚轮）就取消，避免跟用户抢。
  let scrollRestoreToken = 0;
  function restoreScrollY(y) {
    if (y == null) return;
    const token = ++scrollRestoreToken;
    const doScroll = () => {
      if (token !== scrollRestoreToken) return;
      try { window.scrollTo(0, y); } catch (e) { /* jsdom 等环境忽略 */ }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(doScroll);
    [0, 60, 200, 450].forEach((ms) => setTimeout(doScroll, ms));
  }
  ['touchstart', 'wheel'].forEach((ev) => {
    window.addEventListener(ev, () => { scrollRestoreToken++; }, { passive: true });
  });
  // v62：系列嵌套返回的快照——进系列详情前片库的样子（滚动+筛选），
  // 以及离开系列详情时它自己的滚动（前进再回来时恢复）。
  let detailReturnY = null;   // v62：详情关闭后待 popstate 再恢复的滚动位置
  let catalogueReturnSnap = null;
  let seriesDetailScrollY = null;
  function applyCatalogueReturnSnap() {
    const snap = catalogueReturnSnap;
    if (!snap) return false;
    state.catalogueView = snap.catalogueView;
    state.query = snap.query; state.period = snap.period;
    state.sort = snap.sort; state.tag = snap.tag;
    if (els.search) els.search.value = snap.query || '';
    if (els.sort) els.sort.value = snap.sort;
    buildPeriodUI();
    renderCatalogue();
    restoreScrollY(snap.scrollY);
    return true;
  }
  let navRestoring = false;   // popstate 还原中：setView 不要推条目
  let navStarted = false;     // 是否已用 replaceState 占过位
  let lastNavJSON = '';       // 上一条历史条目的快照（去重用）
  function navSnapshot() {
    return {
      view: state.view,
      mediaKind: state.mediaKind,
      mediaSeriesName: state.mediaSeriesName || null,
      seriesName: state.seriesName || null
    };
  }
  function pushNav() {
    if (navRestoring) return;
    if (typeof history === 'undefined' || !history.pushState) return;
    const snap = navSnapshot();
    const json = JSON.stringify(snap);
    if (json === lastNavJSON) return;
    lastNavJSON = json;
    try {
      if (!navStarted) { history.replaceState(snap, ''); navStarted = true; }
      else history.pushState(snap, '');
    } catch (e) { /* 历史 API 不可用就退化成无历史的视图切换 */ }
  }
  // 不去重地推一条当前快照（关弹窗消费后退时用：指针已退回，必须真推才能留在原地）
  function forcePushNav() {
    if (typeof history === 'undefined' || !history.pushState) return;
    const snap = navSnapshot();
    lastNavJSON = JSON.stringify(snap);
    navStarted = true;
    try { history.pushState(snap, ''); } catch (e) { /* 同上 */ }
  }
  function restoreNav(snap) {
    if (!snap || typeof snap.view !== 'string') return;
    const prevView = state.view;
    if (prevView === 'series' && snap.view !== 'series') {
      seriesDetailScrollY = window.scrollY || 0;   // 记住系列详情滚到哪，前进回来恢复
    }
    navRestoring = true;
    try {
      if (snap.mediaKind && MEDIA_KINDS[snap.mediaKind]) state.mediaKind = snap.mediaKind;
      state.mediaSeriesName = snap.mediaSeriesName || null;
      state.seriesName = snap.seriesName || null;
      setView(snap.view);
    } finally {
      navRestoring = false;
    }
    // v62：系统返回键从系列详情回片库（popstate 路径）也要恢复进系列前的
    // 滚动与筛选——以前只有页面上的「← 返回」按钮恢复，系统返回直接跳顶部。
    if (prevView === 'series' && snap.view === 'catalogue') applyCatalogueReturnSnap();
    else if (snap.view === 'series' && seriesDetailScrollY != null) restoreScrollY(seriesDetailScrollY);
    // setView 可能因门禁 / 权限把视图改道（如回主页）：以改道后的实际快照为准记账
    lastNavJSON = JSON.stringify(navSnapshot());
  }
  window.addEventListener('popstate', (ev) => {
    // 详情面板用 ✕ / 背景关闭时自己调了 history.back() 消费它打开时推的条目：
    // 这次 popstate 只把记账对齐到当前视图，不做任何还原。
    if (detailPopSuppressed) {
      detailPopSuppressed = false;
      lastNavJSON = JSON.stringify(navSnapshot());
      // v62：✕ 关闭详情时 history.back() 的异步滚动恢复发生在这次 popstate
      // 前后，必须在这里再恢复一次打开详情前的位置，否则会被拉回顶部。
      if (detailReturnY != null) { restoreScrollY(detailReturnY); detailReturnY = null; }
      return;
    }
    const dlgOpen = (els.dialog && els.dialog.open) || (els.mediaDialog && els.mediaDialog.open) || (els.dedupeDialog && els.dedupeDialog.open);
    if (dlgOpen) {
      // 后退先关弹窗：关掉后把当前视图再推一条，这次后退就只用来关弹窗
      if (els.dialog && els.dialog.open) els.dialog.close();
      if (els.mediaDialog && els.mediaDialog.open) els.mediaDialog.close();
      if (els.dedupeDialog && els.dedupeDialog.open) els.dedupeDialog.close();
      forcePushNav();
      return;
    }
    // 详情面板开着时，后退只关面板：视图不变，人还留在当前视图。
    if (detailCtx) { closeDetailFromHistory(); return; }
    restoreNav(ev.state);
  });

  function setView(view) {
    // phase 31 补：设置面板开着时点底部导航/二级条切换栏目，设置自动关掉，
    // 不用先手动关设置再切换（用户在镜像站试用时提出）。
    closeSettings();
    // v54：详情面板开着时点底部导航/二级条（导航在面板之上、点得到），先关详情再跳转，
    // 不再切了栏目还被详情盖住。所有栏目入口都走 setView，一处生效。
    if (detailCtx) hideDetail();
    closeRandomModal();   // phase 59：随机弹窗开着时切栏目，一并关掉
    // 门禁：还没选登录方式时，全部目录/统计/收藏/想看等进不去——留在主页并提示先选
    if ((view === 'catalogue' || view === 'stats' || view === 'favorites' || view === 'watchlist' ||
         view === 'unfinished' || view === 'sequels' || view === 'seasons' || view === 'series' || view === 'onthisday' ||
         view === 'media' || view === 'visits' || view === 'anniv' || view === 'menu') && !gateOpen()) {
      state.view = 'home';
      applyView();
      applyAccessUI();
      pushNav();
      showNotice('👆 先选择登录方式：你点「用 Google 登录」，只看不动可以点「游客登录」，然后就能进全部目录和统计了。');
      return;
    }
    // 访客记录只有本人能进（其他人标签根本看不到，这里再拦一道）
    if (view === 'visits' && !isOwner()) {
      state.view = 'home';
      applyView();
      applyAccessUI();
      pushNav();
      showNotice('🕵 访客记录只有本人能看。');
      return;
    }
    state.view = view;
    applyView();
    pushNav();
    syncToolsTop();
  }
  // 点页眉的品牌名（番剧录）从任何视图回到主页
  els.brand.addEventListener('click', () => setView('home'));
  els.bnLib.addEventListener('click', () => {
    setView('catalogue');
    if (state.catalogueView !== 'series') els.btnViewSeries.click();   // v48：进片库默认系列视图
  });
  els.bnGuide.addEventListener('click', () => setView('seasons'));
  els.bnStats.addEventListener('click', () => setView('stats'));
  if (els.bnMenu) els.bnMenu.addEventListener('click', () => setView('menu'));
  els.libChipCatalogue.addEventListener('click', () => setView('catalogue'));
  els.libChipUnfinished.addEventListener('click', () => setView('unfinished'));
  els.libChipFavorites.addEventListener('click', () => setView('favorites'));
  els.libChipWatchlist.addEventListener('click', () => setView('watchlist'));
  els.libChipMedia.addEventListener('click', () => setMediaKind(state.mediaKind || 'game'));
  els.disChipSeasons.addEventListener('click', () => setView('seasons'));
  els.disChipOnThisDay.addEventListener('click', () => setView('onthisday'));
  els.disChipAnniv.addEventListener('click', () => setView('anniv'));
  els.libChipSeries.addEventListener('click', () => {
    setView('catalogue');
    if (state.catalogueView !== 'series') els.btnViewSeries.click();
  });
  els.disChipSequels.addEventListener('click', () => setView('sequels'));
  els.mediaKindGame.addEventListener('click', () => setMediaKind('game'));
  els.mediaKindNovel.addEventListener('click', () => setMediaKind('novel'));
  els.mediaKindManga.addEventListener('click', () => setMediaKind('manga'));
  if (els.tabVisits) els.tabVisits.addEventListener('click', () => setView('visits'));
  // 深色模式切换（选择会记到 localStorage，下次打开保持）
  els.btnTheme.addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
  });
  // 同步一次主题按钮图标（内联脚本可能已经定好了深色）
  applyTheme(currentTheme());
  // 设置面板接线（phase 27）
  if (els.btnSettings) els.btnSettings.addEventListener('click', openSettings);
  if (els.settingsClose) els.settingsClose.addEventListener('click', closeSettings);
  if (els.settingsClose2) els.settingsClose2.addEventListener('click', closeSettings);
  if (els.settingsBackdrop) els.settingsBackdrop.addEventListener('click', closeSettings);
  if (els.setSnow) els.setSnow.addEventListener('click', () => {
    snowOn = !snowOn;
    try { if (window.localStorage) window.localStorage.setItem(SNOW_KEY, snowOn ? '1' : '0'); } catch (e) { /* 忽略 */ }
    applySnow();
    refreshSettingsUI();
  });
  if (els.setMagic) els.setMagic.addEventListener('click', () => {
    magicOn = !magicOn;
    try { window.localStorage.setItem('fanju-magic', magicOn ? '1' : '0'); } catch (e) { /* 忽略 */ }
    applyMagic();
    refreshSettingsUI();
  });
    // 统计页收敛（phase 39）：次要分区默认收进「更多统计」
  (function setupStatsMore() {
    const statsView = $('view-stats');
    if (!statsView) return;
    const EXTRA = ['首播最早', '首播最新', '集数区间', '各时期平均集数',
      '标签排行', '最长情系列', '系列总集数'];
    let firstExtra = null;
    statsView.querySelectorAll('.stat-section').forEach((sec) => {
      const title = sec.querySelector('.section-title');
      if (!title) return;
      if (EXTRA.some((t) => title.textContent.indexOf(t) !== -1)) {
        sec.classList.add('stats-extra');
        if (!firstExtra) firstExtra = sec;
      }
    });
    if (firstExtra) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-ghost stats-more-toggle';
      btn.id = 'btn-stats-more';
      btn.textContent = '更多统计 ▾';
      firstExtra.parentNode.insertBefore(btn, firstExtra);
      // v48：把折叠区块整体搬进一个 fold 容器，展开/收起走 grid 行高动画
      const fold = document.createElement('div');
      fold.className = 'fold fold-closed';
      fold.id = 'stats-more-fold';
      const foldInner = document.createElement('div');
      foldInner.className = 'fold-inner';
      fold.appendChild(foldInner);
      firstExtra.parentNode.insertBefore(fold, firstExtra);
      statsView.querySelectorAll('.stat-section.stats-extra').forEach((sec) => foldInner.appendChild(sec));
      btn.addEventListener('click', () => {
        const open = statsView.classList.toggle('more-open');
        fold.classList.toggle('fold-closed', !open);
        btn.textContent = open ? '收起更多统计 ▴' : '更多统计 ▾';
      });
    }
  })();
  // 热力图年份切换 + 点格看当天集数（phase 57）
  (function setupHeatmap() {
    const sel = $('heatmap-year');
    if (sel) sel.addEventListener('change', () => { heatmapYear = Number(sel.value); renderStats(); });
    const wrap = $('heatmap');
    if (wrap) wrap.addEventListener('click', (ev) => {
      const cell = ev.target && ev.target.closest ? ev.target.closest('.hm-cell[data-date]') : null;
      const tip = $('heatmap-tip');
      if (cell && tip) tip.textContent = cell.getAttribute('data-date') + ' · ' + cell.getAttribute('data-eps') + ' 集';
    });
  })();
  applySnow();
  applyMagic();
  if (els.setTheme) els.setTheme.addEventListener('click', () => {
    applyTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    refreshSettingsUI();
  });
  if (els.setUploadNow) els.setUploadNow.addEventListener('click', async () => {
    await flushPendingOps();
    refreshSettingsUI();
  });
  if (els.setLogin) els.setLogin.addEventListener('click', () => {
    closeSettings();
    if (auth) doLogin();
  });
  if (els.setLogout) els.setLogout.addEventListener('click', () => {
    closeSettings();
    if (els.btnLogout) els.btnLogout.click();   // 复用顶栏退出按钮的同一套处理
  });
  if (els.setResetLocal) els.setResetLocal.addEventListener('click', () => {
    const n = loadPendingOps().length;
    const msg = n > 0
      ? '本地还有 ' + n + ' 处没上传的修改，重置会连它们一起清掉（云端数据不受影响）。确定重置？'
      : '清掉本机存的快照、重新从云端拉一份吗？（云端数据不受影响）';
    if (!confirm(msg)) return;
    try {
      window.localStorage.removeItem(RECORDS_SNAPSHOT_KEY);
      window.localStorage.removeItem(WATCHLIST_SNAPSHOT_KEY);
      window.localStorage.removeItem(MEDIA_SNAPSHOT_KEY);
      window.localStorage.removeItem(SEQMARKS_SNAPSHOT_KEY);
      window.localStorage.removeItem(SYNC_DAY_KEY);
      window.localStorage.removeItem(OPS_KEY);
    } catch (e) { /* 忽略 */ }
    window.location.reload();
  });
  if (els.setSyncNow) els.setSyncNow.addEventListener('click', () => {
    try { window.localStorage.removeItem(SYNC_DAY_KEY); } catch (e) { /* 忽略 */ }
    window.location.reload();   // 清掉今日已同步标记后重载 = 强制同步一次
  });
  // 吸顶工具栏的偏移 = 顶栏实际高度（导航展开/收起时跟着变）
  function syncToolsTop() {
    const h = document.querySelector('.app-header');
    if (h) document.documentElement.style.setProperty('--tools-top', h.offsetHeight + 'px');
  }
  window.addEventListener('resize', syncToolsTop);
  syncToolsTop();
  // ---------- 工具栏展开/收起（phase 30） ----------
  let seasonToolsCollapsed = false;
  function applyToolsCollapsed() {
    if (els.seasonToolsBody) els.seasonToolsBody.classList.toggle('fold-closed', seasonToolsCollapsed);
    if (els.btnSeasonToolsToggle) {
      els.btnSeasonToolsToggle.textContent = seasonToolsCollapsed ? '展开 ▾' : '收起 ▴';
      els.btnSeasonToolsToggle.setAttribute('aria-expanded', seasonToolsCollapsed ? 'false' : 'true');
    }
    syncToolsTop();
  }
  // 手动展开工具栏后，浏览器会因内容变高自动上调 scrollY（滚动锚定），
  // 若立刻被滚动监听当成「下滑」就会刚展开又收起——展开后 800ms 内不自动收起。
  let foldGuardUntil = 0;
  if (els.btnSeasonToolsToggle) els.btnSeasonToolsToggle.addEventListener('click', () => {
    seasonToolsCollapsed = !seasonToolsCollapsed;
    if (!seasonToolsCollapsed) foldGuardUntil = performance.now() + 800;
    applyToolsCollapsed();
  });
  // 片库工具栏收起/展开（v50）：下滑自动收起（单向），展开只能手动点按钮
  let catFolded = false;
  function applyCatFold() {
    if (els.toolsFold) els.toolsFold.classList.toggle('fold-closed', catFolded);
    if (els.btnToolsToggle) {
      els.btnToolsToggle.textContent = catFolded ? '展开 ▾' : '收起 ▴';
      els.btnToolsToggle.setAttribute('aria-expanded', catFolded ? 'false' : 'true');
    }
  }
  if (els.btnToolsToggle) els.btnToolsToggle.addEventListener('click', () => {
    catFolded = !catFolded;
    if (!catFolded) foldGuardUntil = performance.now() + 800;
    applyCatFold();
  });
  if (els.setVisits) els.setVisits.addEventListener('click', () => {
    closeSettings();
    setView('visits');
  });

  // ---------- 数据去重（设置内工具，v55）：同名+同系列分组列出，人工选保留哪条，
  // 合并 = 把其他条的空缺字段补进保留条，再删掉其他条。绝不自动执行；
  // 集数/日期不同的多半是不同季，界面里写明提醒，最终由人决定。 ----------
  function isRewatchRecord(r) {
    return !!(r && (r.rewatch || watchNoOf(r) >= 2));
  }
  function dedupeAllGroups() {
    const map = new Map();
    records.forEach((r) => {
      const k = normTitleKey(r.name, r.series);
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r);
    });
    return [...map.values()].filter((g) => g.length >= 2);
  }
  // v61：同名组里只要有一条是二刷（rewatch 标记或 watchNo>=2），整组都是
  // 「二刷保留」——不是重复，绝不列入可合并名单（用户 2026-12-17 指出）。
  // v62：标点差异会被规范化键抹掉（俺妹！/俺妹。、伪恋/伪恋:、路人/路人♭），
  // 但首播日期和集数都不同的是不同季，不是重复——归「疑似不同季，保留」，
  // 不给合并按钮（用户 2026-12-17 截图的 4 组里 3 组是这种情况）。
  function isDifferentSeasonGroup(g) {
    const releases = new Set(g.map((r) => r.releaseDate || '').filter(Boolean));
    const eps = new Set(g.map((r) => r.episodes).filter((e) => e != null));
    return releases.size >= 2 && eps.size >= 2;
  }
  function dedupeGroups() {
    return dedupeAllGroups().filter((g) => !g.some(isRewatchRecord) && !isDifferentSeasonGroup(g));
  }
  function rewatchGroups() {
    return dedupeAllGroups().filter((g) => g.some(isRewatchRecord));
  }
  function differentSeasonGroups() {
    return dedupeAllGroups().filter((g) => !g.some(isRewatchRecord) && isDifferentSeasonGroup(g));
  }
  function recordCompleteness(r) {
    let n = 0;
    if (r.episodes != null) n++;
    if (r.date) n++;
    if (r.releaseDate) n++;
    if (r.coverUrl) n++;
    if (r.summary && String(r.summary).trim()) n++;
    if (r.note && String(r.note).trim()) n++;
    if (r.series && String(r.series).trim()) n++;
    if (Array.isArray(r.tags) && r.tags.length) n++;
    if (r.verdict) n++;
    if (r.favorite) n++;
    return n;
  }
  function renderDedupe() {
    if (!els.dedupeBody) return;
    const groups = dedupeGroups();
    const rewatches = rewatchGroups();
    const diffSeasons = differentSeasonGroups();
    if (!groups.length && !rewatches.length && !diffSeasons.length) {
      els.dedupeBody.innerHTML = '<p class="dedupe-tip">没有发现同名同系列的重复记录，数据很干净。</p>';
      return;
    }
    let html = groups.length
      ? '<p class="dedupe-tip">共 ' + groups.length + ' 组疑似重复。合并 = 保留选中的一条，把其他条里它缺的字段补过来，再删掉其他条。<br>注意：集数、看完日期不同的，通常是不同季，不要合并。</p>'
      : '<p class="dedupe-tip">没有真重复，数据很干净。</p>';
    groups.forEach((g, gi) => {
      const sorted = g.slice().sort((a, b) => recordCompleteness(b) - recordCompleteness(a));
      const keeperId = sorted[0].id;
      html += '<div class="dedupe-group"><div class="dedupe-group-title">' + esc(g[0].name) + '（' + g.length + ' 条）</div>';
      g.forEach((r) => {
        const meta = [];
        meta.push(r.episodes != null ? r.episodes + ' 集' : '集数未填');
        meta.push(r.date ? '看完 ' + r.date : '无看完日期');
        if (r.releaseDate) meta.push('首播 ' + r.releaseDate);
        meta.push('时期 ' + (r.status || '—'));
        meta.push('完整度 ' + recordCompleteness(r));
        html += '<label class="dedupe-rec"><input type="radio" name="dedupe-' + gi + '" value="' + esc(r.id) + '"' + (r.id === keeperId ? ' checked' : '') + '><span>' + esc(r.name) + '<span class="dedupe-meta">' + esc(meta.join(' · ')) + '</span></span>' + (r.id === keeperId ? '<span class="dedupe-rec-tag">推荐保留</span>' : '') + '</label>';
      });
      html += '<button type="button" class="btn btn-primary" data-merge-group="' + gi + '">合并到所选</button></div>';
    });
    // 二刷组只展示、不给合并按钮，明确标注保留
    rewatches.forEach((g) => {
      html += '<div class="dedupe-group dedupe-rewatch"><div class="dedupe-group-title">' +
        esc(g[0].name) + '（' + g.length + ' 条）<span class="dedupe-rec-tag">二刷，保留</span></div>';
      g.forEach((r) => {
        const meta = [];
        meta.push(r.episodes != null ? r.episodes + ' 集' : '集数未填');
        meta.push(r.date ? '看完 ' + r.date : '无看完日期');
        meta.push('时期 ' + (r.status || '—'));
        if (isRewatchRecord(r)) meta.push(watchBadgeText(watchNoOf(r)));
        html += '<div class="dedupe-rec"><span>' + esc(r.name) +
          '<span class="dedupe-meta">' + esc(meta.join(' · ')) + '</span></span></div>';
      });
      html += '</div>';
    });
    // 疑似不同季组只展示、不给合并按钮
    diffSeasons.forEach((g) => {
      html += '<div class="dedupe-group dedupe-rewatch"><div class="dedupe-group-title">' +
        esc(g[0].name) + '（' + g.length + ' 条）<span class="dedupe-rec-tag">疑似不同季，保留</span></div>';
      g.forEach((r) => {
        const meta = [];
        meta.push(r.episodes != null ? r.episodes + ' 集' : '集数未填');
        if (r.releaseDate) meta.push('首播 ' + r.releaseDate);
        meta.push(r.date ? '看完 ' + r.date : '无看完日期');
        html += '<div class="dedupe-rec"><span>' + esc(r.name) +
          '<span class="dedupe-meta">' + esc(meta.join(' · ')) + '</span></span></div>';
      });
      html += '</div>';
    });
    els.dedupeBody.innerHTML = html;
    els.dedupeBody.querySelectorAll('[data-merge-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const gi = Number(btn.getAttribute('data-merge-group'));
        const sel = els.dedupeBody.querySelector('input[name="dedupe-' + gi + '"]:checked');
        if (sel) mergeDedupeGroup(dedupeGroups()[gi], sel.value);
      });
    });
  }
  const DEDUPE_FILL_FIELDS = ['episodes', 'date', 'releaseDate', 'coverUrl', 'summary', 'note', 'series', 'status', 'tags', 'verdict', 'favorite', 'unfinished'];
  function dedupeFieldEmpty(v) { return v == null || v === '' || (Array.isArray(v) && !v.length) || v === false; }
  async function mergeDedupeGroup(group, keeperId) {
    if (!group) return;
    if (group.some(isRewatchRecord)) {   // v61：二刷绝不合并删除
      showNotice('《' + esc(group[0].name) + '》含二刷记录，不是重复，已保留。');
      return;
    }
    if (isDifferentSeasonGroup(group)) {   // v62：不同季绝不合并删除
      showNotice('《' + esc(group[0].name) + '》首播和集数都不同，是不同季，已保留。');
      return;
    }
    const keeper = group.find((r) => r.id === keeperId);
    if (!keeper) return;
    const others = group.filter((r) => r.id !== keeperId);
    if (!others.length) return;
    if (!window.confirm('把 ' + others.length + ' 条合并进《' + keeper.name + '》并删除它们吗？删除后无法恢复。')) return;
    const merged = {};
    DEDUPE_FILL_FIELDS.forEach((f) => {
      if (dedupeFieldEmpty(keeper[f])) {
        const donor = others.find((o) => !dedupeFieldEmpty(o[f]));
        if (donor) merged[f] = Array.isArray(donor[f]) ? donor[f].slice() : donor[f];
      }
    });
    const maxWatch = Math.max.apply(null, group.map((r) => watchNoOf(r)));
    if (maxWatch > watchNoOf(keeper)) merged.watchNo = maxWatch;
    if (Object.keys(merged).length) {
      if (ownerDirect()) {
        try { await db.collection('records').doc(keeper.id).update(merged); }
        catch (e) { showNotice('合并写入失败：' + e.message); return; }
      } else {
        queueUpdate(keeper.id, merged);
        applyLocalChange();
      }
    }
    for (const o of others) { await deleteRecordSmart(o.id); }
    renderAll();
    renderDedupe();
    showNotice('已合并《' + keeper.name + '》：保留 1 条，删除 ' + others.length + ' 条。');
  }
  if (els.setDedupe) els.setDedupe.addEventListener('click', () => {
    if (!canEditLocal()) { showNotice('🔒 当前模式不能改记录，去重工具用不了。'); return; }
    closeSettings();
    renderDedupe();
    if (els.dedupeDialog && !els.dedupeDialog.open) els.dedupeDialog.showModal();
  });
  if (els.dedupeClose) els.dedupeClose.addEventListener('click', () => { if (els.dedupeDialog) els.dedupeDialog.close(); });
  // 回到顶部 + 工具栏单向自动收起（v50）：下滑超过阈值就收起当前页的工具栏，
  // 回滚不自动展开（展开只能点各自的展开按钮）——单向切换不会来回振荡；
  // 且折叠的是普通文档流里的部分，吸顶行本身高度不变，不会抽搐。
  let lastScrollY = window.scrollY || 0;
  window.addEventListener('scroll', () => {
    const y = window.scrollY || 0;
    const dy = y - lastScrollY;
    lastScrollY = y;
    if (els.btnTop) els.btnTop.classList.toggle('hidden', y < 600);
    if (dy > 4 && y > 60 && performance.now() > foldGuardUntil) {
      if (!els.viewCatalogue.classList.contains('hidden') && !catFolded) { catFolded = true; applyCatFold(); }
      if (!els.viewSeasons.classList.contains('hidden') && !seasonToolsCollapsed) { seasonToolsCollapsed = true; applyToolsCollapsed(); }
    }
  }, { passive: true });
  if (els.btnTop) {
    els.btnTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
  }
  applySnow();
  els.btnGoCatalogue.addEventListener('click', () => setView('catalogue'));
  els.btnGoStats.addEventListener('click', () => setView('stats'));
  els.btnAddHome.addEventListener('click', () => openDialog(null));
  // 主页「游客登录」：明确以游客身份只读浏览——留在主页，亮出只读标记，
  // 全部目录/统计解锁（数据由访客公开读取提供）。不触发任何登录流程。
  // 选择会记到 localStorage，同一设备下次打开直接就是游客模式。
  els.btnGuestHome.addEventListener('click', () => {
    guestChosen = true;
    accessChoice = 'guest';
    persistAccessChoice();
    hideNotice();
    applyAccessUI();
    setView('home');
  });
  // 「重新选择登录方式」：清掉当前选择回到未选状态（全部目录/统计重新锁定）。
  // 已登录时顺带退出登录；游客时只清本地选择。
  function rechooseAccess() {
    accessChoice = 'guest';
    guestChosen = false;
    persistAccessChoice();
    if (currentUser && auth) auth.signOut();
    state.view = 'home';
    applyAccessUI();
    applyView();
    showNotice(inShell()
      ? '已退出登录，现在是本地访客模式：可以继续浏览和记番（存本机）。'
      : '已退出登录，现在是游客模式：可以继续浏览；想记番、改记录时再用 Google 登录。');
  }
  els.btnRechooseGuest.addEventListener('click', rechooseAccess);
  els.btnRechooseUser.addEventListener('click', rechooseAccess);

  // ---------- 时期 UI（筛选 chips + 表单下拉，按当前年份和数据动态生成） ----------
  function buildPeriodUI() {
    const periods = knownPeriods();
    const active = state.period;
    els.periodFilters.innerHTML =
      '<button class="chip' + (active === 'all' ? ' active' : '') + '" data-period="all">全部</button>' +
      periods.map((p) =>
        '<button class="chip' + (active === p ? ' active' : '') + '" data-period="' + esc(p) + '">' + esc(p) + '</button>'
      ).join('') +
      '<button class="chip' + (active === 'rewatch' ? ' active' : '') + '" data-period="rewatch">二刷</button>';
    // 弹窗打开时不重建下拉，避免打断正在编辑的选择
    if (!els.dialog.open) {
      const cur = els.fStatus.value;
      els.fStatus.innerHTML = periods.map((p) =>
        '<option value="' + esc(p) + '">' + esc(p) + '</option>'
      ).join('');
      if (cur && periods.indexOf(cur) !== -1) els.fStatus.value = cur;
    }
  }

  // ---------- 全部目录 ----------
  // ---------- 片库搜索：拼音首字母 + 一字容错（phase 57） ----------
  // PINYIN_INITIALS 只收录片库片名 / 系列里出现过的汉字，值是可能的声母
  // （多音字多个），匹配时取第一个（常用读音）。不引任何拼音大库。
  const PINYIN_INITIALS = {"一":"y","七":"q","万":"wm","三":"s","上":"s","下":"x","不":"bf","与":"y","且":"qjc","世":"s","业":"y","东":"d","丝":"s","丧":"s","个":"g","中":"z","临":"l","为":"w","主":"z","丽":"l","乃":"na","么":"my","义":"y","之":"z","乌":"w","乐":"ly","乔":"q","乙":"yj","也":"y","习":"x","书":"s","乱":"l","了":"l","事":"sz","二":"e","于":"ywx","五":"w","亚":"y","亡":"w","京":"j","人":"r","什":"s","仇":"cqj","仍":"r","从":"cz","他":"t","令":"l","以":"ys","们":"m","件":"jm","任":"rl","企":"q","伍":"w","伐":"f","伙":"h","会":"hk","传":"cz","伤":"s","伦":"l","伪":"w","伴":"bp","伽":"gjq","但":"dty","低":"d","体":"tbc","作":"z","你":"n","使":"s","依":"y","侦":"z","侵":"q","信":"xs","修":"x","候":"h","借":"j","值":"z","倾":"q","做":"z","偶":"o","像":"x","儿":"er","元":"y","先":"x","光":"g","兔":"tc","党":"d","入":"r","全":"q","公":"g","兰":"l","关":"g","其":"qj","典":"dt","养":"y","兽":"s","内":"nr","再":"z","冒":"m","冠":"g","冰":"bn","决":"j","准":"z","凉":"l","凭":"p","出":"c","击":"j","刀":"d","刃":"r","分":"f","切":"q","刑":"x","列":"l","则":"z","初":"c","别":"b","到":"d","刻":"k","剃":"t","前":"qj","剑":"j","剧":"j","力":"l","劣":"l","动":"d","助":"zc","勇":"y","包":"bpf","北":"b","十":"s","千":"q","升":"s","午":"w","半":"bp","华":"h","卒":"zc","南":"n","却":"q","厅":"t","厌":"y","厘":"lc","原":"y","又":"y","友":"y","双":"s","反":"f","叔":"s","受":"sd","变":"b","叛":"p","口":"k","古":"gk","只":"z","召":"zs","可":"kg","史":"s","号":"hx","叹":"ty","吃":"cq","各":"g","同":"t","名":"m","后":"h","向":"x","吗":"m","君":"j","否":"fp","吧":"bp","启":"q","吸":"x","吹":"c","吻":"w","告":"gj","呐":"n","员":"y","味":"wm","呼":"hx","命":"m","和":"h","咏":"y","咒":"z","咖":"kgj","响":"x","哥":"g","哪":"n","唤":"h","唱":"c","啡":"fpb","喊":"hkj","喜":"xc","喰":"csq","噬":"s","囚":"q","四":"s","回":"h","因":"y","园":"yw","国":"g","圆":"y","圣":"sk","在":"z","地":"d","场":"c","均":"jy","埃":"az","城":"c","域":"y","堀":"k","堕":"dh","塑":"s","境":"j","士":"s","声":"sq","处":"c","复":"f","夏":"xj","夕":"xy","外":"w","夜":"y","大":"dt","天":"t","太":"t","失":"sy","头":"t","夺":"d","奇":"qjay","奈":"n","奏":"zc","契":"qxj","女":"nr","奴":"n","好":"h","如":"r","妈":"m","妖":"yj","妨":"f","妹":"m","姆":"m","始":"s","姐":"jxz","姬":"jy","娇":"j","娘":"n","娜":"n","婆":"p","婚":"h","嫌":"x","子":"z","字":"z","存":"c","孙":"s","季":"j","孤":"g","学":"x","孩":"h","宇":"y","宗":"z","定":"d","实":"s","宠":"c","室":"s","宫":"g","宵":"x","家":"jg","寄":"j","密":"m","寒":"h","对":"d","寻":"x","射":"sy","将":"jq","小":"x","少":"s","尔":"e","尖":"j","就":"j","尸":"s","尼":"n","尽":"j","尾":"wy","局":"j","屋":"w","展":"z","岛":"d","岩":"y","崎":"qy","工":"g","巧":"q","巨":"jq","差":"cj","己":"jq","巴":"b","市":"sf","布":"b","师":"s","希":"x","带":"d","常":"c","幕":"m","平":"pb","年":"n","幻":"h","幼":"y","庄":"zp","序":"x","废":"f","座":"z","开":"k","异":"y","弃":"q","弑":"s","弒":"s","弥":"m","弱":"r","弹":"dt","强":"qj","当":"d","录":"l","形":"x","影":"y","彼":"b","往":"w","很":"h","律":"l","徒":"t","得":"d","御":"y","德":"d","心":"x","忆":"y","忌":"j","忧":"y","快":"k","怀":"hf","态":"t","怎":"z","怕":"pb","怜":"l","性":"x","怪":"g","总":"z","恋":"l","恒":"h","恶":"ew","悠":"y","悲":"b","情":"q","惊":"jl","惑":"h","惨":"c","惯":"g","想":"x","意":"y","感":"gh","愿":"y","慎":"sz","戏":"xh","成":"c","我":"w","战":"z","戮":"l","所":"s","手":"s","才":"cz","打":"d","扭":"ncz","找":"zh","承":"cz","技":"jq","把":"bp","折":"zst","拉":"l","拔":"bf","拖":"tc","拯":"z","拿":"n","挂":"g","指":"z","捡":"j","掉":"dn","探":"tx","接":"jxsc","推":"t","提":"tdcs","搞":"gqk","摇":"y","支":"zq","改":"g","攻":"g","政":"z","故":"g","敌":"dh","救":"j","教":"j","散":"s","数":"s","文":"w","斑":"b","斗":"dz","斩":"z","断":"d","斯":"s","新":"x","方":"fpw","旅":"l","旋":"x","族":"zsc","无":"wm","既":"jx","日":"r","时":"s","明":"m","星":"x","春":"c","是":"st","普":"p","智":"z","暗":"a","曲":"q","最":"zc","月":"yr","有":"yw","朋":"p","服":"fb","朝":"cz","未":"w","末":"m","本":"b","术":"sz","机":"jw","杀":"s","村":"c","杖":"z","束":"s","来":"l","板":"b","极":"j","林":"l","果":"gl","架":"j","柑":"gq","柯":"k","柱":"z","树":"s","校":"xjq","样":"y","格":"glh","档":"d","梅":"m","梦":"m","棱":"lc","樱":"y","橘":"j","次":"cz","欢":"h","欧":"o","欺":"q","止":"z","正":"z","步":"b","武":"w","死":"s","母":"mw","比":"bp","氏":"szj","民":"m","气":"q","水":"s","永":"y","求":"q","池":"ct","沌":"dztc","没":"m","油":"y","治":"zc","法":"f","波":"b","泣":"qls","洛":"l","活":"hg","派":"pmb","流":"l","测":"c","海":"h","消":"x","涩":"s","深":"s","混":"hgk","渊":"y","渣":"z","游":"yl","滚":"g","满":"m","漆":"q","灭":"m","灰":"h","灵":"l","灼":"z","点":"d","炼":"l","炽":"c","烈":"l","然":"r","煌":"h","照":"z","爆":"b","爱":"a","版":"b","牙":"y","物":"w","特":"t","犬":"q","犯":"f","状":"z","狂":"kj","狗":"g","狩":"s","独":"d","狱":"y","猗":"yjew","猪":"z","献":"x","玉":"y","王":"wy","玛":"m","玩":"w","现":"x","玲":"l","珈":"j","班":"b","理":"l","琪":"q","璃":"l","瓶":"p","甘":"gh","生":"s","田":"t","电":"d","男":"n","界":"j","畜":"cx","病":"b","痕":"hg","痛":"t","白":"b","百":"bm","的":"d","监":"j","目":"m","直":"z","相":"x","盾":"dsy","眈":"dc","看":"k","真":"z","眼":"yw","着":"z","瞳":"t","知":"z","石":"sd","破":"p","碍":"a","碧":"b","碰":"p","示":"sqz","礼":"l","社":"s","祖":"zj","祝":"zc","神":"s","禁":"j","福":"f","离":"lc","种":"zc","科":"k","秒":"m","秘":"mb","租":"zj","秩":"z","程":"c","穷":"q","空":"k","穿":"cy","窝":"w","立":"lw","站":"z","章":"z","童":"tz","竹":"z","笔":"b","第":"d","笼":"l","等":"d","篇":"p","簿":"b","米":"m","精":"jq","系":"xj","紫":"z","红":"hg","约":"y","级":"j","纪":"j","纳":"n","纹":"w","线":"x","练":"l","终":"z","经":"j","结":"j","给":"gj","绝":"j","统":"t","继":"j","续":"x","绯":"f","缘":"y","网":"w","罗":"l","罪":"z","美":"m","老":"l","者":"z","而":"en","职":"z","肝":"g","胆":"dt","胰":"y","能":"ntx","脏":"z","脑":"n","自":"z","至":"zd","舞":"w","航":"h","良":"l","色":"s","芒":"mhw","芙":"f","花":"h","芽":"y","英":"y","荡":"d","荷":"h","莉":"lc","莱":"l","莲":"l","获":"h","菓":"g","落":"l","葬":"z","蓝":"l","蔷":"q","薇":"w","藏":"cz","虎":"h","虫":"ch","蛋":"d","蛛":"z","蜘":"z","蝉":"c","血":"x","行":"xh","补":"b","被":"bp","袭":"x","装":"z","西":"x","要":"y","见":"jx","视":"s","觉":"j","角":"jlg","解":"jx","触":"c","言":"y","誓":"s","计":"j","认":"r","讨":"t","让":"r","训":"x","记":"j","讲":"j","诈":"z","试":"s","话":"h","诞":"d","语":"y","诱":"y","说":"sy","诸":"z","读":"d","调":"dt","谈":"t","谍":"d","谎":"h","谭":"t","谷":"gly","豪":"h","负":"f","贤":"x","贵":"g","赌":"d","赐":"c","赖":"l","赤":"c","走":"z","起":"q","超":"ct","越":"yh","路":"l","跳":"td","蹂":"r","躏":"l","身":"sj","转":"z","轮":"l","轻":"q","辅":"f","辉":"h","边":"b","达":"dt","过":"g","迎":"y","运":"y","还":"hf","这":"z","进":"j","远":"y","违":"w","连":"l","迷":"m","退":"t","送":"s","适":"sk","逅":"h","逆":"n","选":"x","逐":"zdt","通":"t","逝":"s","速":"s","道":"d","遣":"q","邂":"x","那":"n","邪":"xys","邻":"l","郁":"y","郎":"l","部":"bp","都":"d","酱":"j","里":"l","重":"zct","野":"ys","量":"l","金":"j","铃":"l","链":"l","错":"c","锯":"j","镜":"j","长":"zc","门":"m","问":"w","闯":"c","闲":"x","间":"j","闻":"w","队":"d","防":"f","阳":"y","阴":"y","阿":"ae","降":"jx","限":"xw","院":"y","险":"x","随":"s","隐":"y","隧":"sz","隶":"ldy","雀":"q","雄":"x","集":"j","零":"l","霸":"bp","青":"qj","非":"f","靠":"k","面":"m","革":"gj","音":"y","顶":"d","项":"x","顺":"s","须":"x","领":"l","题":"t","风":"f","香":"x","马":"m","验":"y","骑":"q","骨":"g","骸":"hg","高":"g","鬼":"g","魔":"m","鱼":"y","鸟":"nd","鸣":"m","鸦":"y","鹿":"l","黑":"h","默":"m","鼎":"dz","龙":"l"};
  function initialsOf(str) {
    let out = '';
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      const ini = PINYIN_INITIALS[s[i]];
      if (ini) out += ini[0];
      else if (/[a-z0-9]/i.test(s[i])) out += s[i].toLowerCase();
    }
    return out;
  }
  // 编辑距离是否 ≤1（替换 / 插入 / 删除各算一步）
  function editDistLe1(a, b) {
    if (a === b) return true;
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    let i = 0, j = 0, edits = 0;
    while (i < la && j < lb) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++edits > 1) return false;
      if (la === lb) { i++; j++; } else if (la > lb) i++; else j++;
    }
    if (i < la || j < lb) edits++;
    return edits <= 1;
  }
  // q 能否在 text 里找到一段「差不超过一个字」的子串
  function fuzzyIncludes(text, q) {
    if (!q) return false;
    if (text.indexOf(q) !== -1) return true;
    if (q.length < 2) return false;
    for (let len = Math.max(1, q.length - 1); len <= q.length + 1; len++) {
      for (let i = 0; i + len <= text.length; i++) {
        if (editDistLe1(text.slice(i, i + len), q)) return true;
      }
    }
    return false;
  }
  function recordMatchesQuery(r, q) {
    const name = (r.name || '').toLowerCase();
    const series = (r.series || '').toLowerCase();
    if (name.indexOf(q) !== -1 || series.indexOf(q) !== -1) return true;
    if (/^[a-z]+$/.test(q)) {
      const ini = initialsOf(r.name);
      const iniS = initialsOf(r.series);
      if (ini.indexOf(q) !== -1 || iniS.indexOf(q) !== -1) return true;
      return q.length >= 3 && (fuzzyIncludes(ini, q) || fuzzyIncludes(iniS, q));
    }
    return q.length >= 3 && fuzzyIncludes(name, q);
  }

  function filteredRecords() {
    let list = records.slice();
    if (state.period === 'rewatch') list = list.filter((r) => watchNoOf(r) >= 2 || r.rewatch);
    else if (state.period !== 'all') list = list.filter((r) => r.status === state.period);
    if (state.tag) list = list.filter((r) => (r.tags || []).indexOf(state.tag) !== -1);
    if (state.query) {
      const q = state.query.trim().toLowerCase();
      list = list.filter((r) => recordMatchesQuery(r, q));
    }
    return applySort(list);
  }

  // 数据里出现过的全部标签及计数（按数量降序、同数按名称排序），全部目录筛选行与统计排行共用
  function allTagCounts() {
    const counts = {};
    records.forEach((r) => (r.tags || []).forEach((t) => { counts[t] = (counts[t] || 0) + 1; }));
    return Object.keys(counts)
      .map((t) => ({ tag: t, count: counts[t] }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'));
  }

  // 按当前排序设置对列表排序（全部目录与收藏页共用）
  function applySort(list) {
    const byDate = (a, b) => {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;   // 无日期排最后
      if (!b.date) return -1;
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    };
    // 时期先后（2019~2023 最早，其余按年份），用于无日期记录之间的排序
    const periodRank = (r) => (r.status === BASE_PERIOD ? 0 : (parseInt(r.status, 10) || 9999));
    // 新 → 旧（phase 30 修正）：有日期的按日期倒序排在最前，没日期的排最后
    // （没日期的之间按时期倒序）。旧写法是把旧→新整体反转，没日期的也顶到
    // 最前，两个方向开头看起来一模一样，被用户报「两个排行没变化」。
    const byDateDesc = (a, b) => {
      if (!a.date && !b.date) return periodRank(b) - periodRank(a);
      if (!a.date) return 1;
      if (!b.date) return -1;
      return a.date > b.date ? -1 : a.date < b.date ? 1 : 0;
    };
    // 默认排序（旧 → 新）：没有看完日期的记录视为最早；
    // 两条都无日期时先按时期先后、再保持原有顺序（Array.sort 稳定）
    const byDateAsc = (a, b) => {
      if (!a.date && !b.date) return periodRank(a) - periodRank(b);
      if (!a.date) return -1;
      if (!b.date) return 1;
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    };
    // 首播（发布时间）排序：没有 releaseDate 的记录两个方向都排最后
    const byReleaseAsc = (a, b) => {
      if (!a.releaseDate && !b.releaseDate) return 0;
      if (!a.releaseDate) return 1;
      if (!b.releaseDate) return -1;
      return a.releaseDate < b.releaseDate ? -1 : a.releaseDate > b.releaseDate ? 1 : 0;
    };
    const byReleaseDesc = (a, b) => {
      if (!a.releaseDate && !b.releaseDate) return 0;
      if (!a.releaseDate) return 1;
      if (!b.releaseDate) return -1;
      return a.releaseDate > b.releaseDate ? -1 : a.releaseDate < b.releaseDate ? 1 : 0;
    };
    switch (state.sort) {
      case 'date-desc': list.sort(byDateDesc); break;
      case 'date-asc': list.sort(byDateAsc); break;
      case 'release-asc': list.sort(byReleaseAsc); break;
      case 'release-desc': list.sort(byReleaseDesc); break;
      case 'eps-desc': list.sort((a, b) => (b.episodes || 0) - (a.episodes || 0)); break;
      case 'eps-asc': list.sort((a, b) => (a.episodes || 0) - (b.episodes || 0)); break;
      case 'name': list.sort((a, b) => a.name.localeCompare(b.name, 'zh')); break;
    }
    return list;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  // 简介折叠块（记录卡片与导视卡片共用）：默认只露两行，点「简介 ▾」在卡片内展开全文，
  // 不弹窗。简介为空就不渲染任何东西。
  // 统一线性图标（phase 42）：收藏星（实心版，与导航同一套 SVG 语言）
  const SVG_HEART = '<svg class="v-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path class="hp" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.29 1.51 4.04 3 5.5l7 7Z"/></svg>';
  const SVG_HEART_CRACK = '<svg class="v-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path class="hp" d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.29 1.51 4.04 3 5.5l7 7Z"/><path class="cp" d="M12 4.5 10.6 8l2.3 3-1.7 3.5"/></svg>';
  const SVG_STAR = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" ' +
    'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" style="width:14px;height:14px">' +
    '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
  function summaryHTML(summary) {
    const text = String(summary || '').trim();
    if (!text) return '';
    return '<div class="card-summary"><button type="button" class="summary-toggle" ' +
      'data-summary-toggle>简介 ▾</button>' +
      '<p class="summary-text">' + esc(text) + '</p></div>';
  }
  // 给容器内的简介开关绑展开 / 收起（各渲染函数在生成卡片后调用）
  function bindSummaryToggles(container) {
    if (!container) return;
    container.querySelectorAll('[data-summary-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const wrap = btn.closest('.card-summary');
        if (!wrap) return;
        const open = wrap.classList.toggle('open');
        btn.textContent = open ? '简介 ▴' : '简介 ▾';
      });
    });
  }

  // 点卡片打开详情面板（详情实现在下面「详情面板」一节）：点到卡片里的按钮 /
  // 链接 / 输入控件时不触发——那些控件各有各的行为（编辑、收藏、标签筛选、简介开关等）。
  function bindCardDetailClicks(container, attr, opener) {
    if (!container) return;
    container.querySelectorAll('[' + attr + ']').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button, a, input, select, textarea, label')) return;
        opener(el.getAttribute(attr));
      });
    });
  }

  // 单张卡片（全部目录与收藏页共用）。收藏星标：主人看到可点的 ☆/★ 开关；
  // 非主人不能切换，只在已收藏的卡片上看到一个静态 ★ 指示。
  function cardHTML(r) {
    const meta = [];
    meta.push('<span class="tag">' + esc(r.status) + '</span>');
    if (r.episodes != null) meta.push('<span class="tag">' + r.episodes + ' 集</span>');
    if (r.date) meta.push('<span class="tag date">' + esc(r.date) + '</span>');
    if (watchNoOf(r) >= 2) meta.push('<span class="tag rewatch">' + watchBadgeText(watchNoOf(r)) + '</span>');
    if (r.unfinished) meta.push('<span class="tag unfinished">没看完</span>');
    // phase 42：卡片不再放操作按钮（收藏/编辑/删除全进详情页操作栏），
    // 收藏过的只留一颗静态星标作识别。
    const actions = r.favorite ?
      '<div class="card-actions"><span class="fav-static" title="已收藏">' + SVG_STAR + '</span></div>' : '';
    const cover = r.coverUrl ?
      '<div class="card-cover"><img class="cover-fade" src="' + esc(coverSrc(r.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
      'onerror="this.parentNode.style.display=\'none\'"></div>' : '';
    const note = (r.note && String(r.note).trim()) ?
      '<div class="card-note">' + esc(r.note) + '</div>' : '';
    const release = r.releaseDate ?
      '<div class="card-release">首播 ' + esc(r.releaseDate) + '</div>' : '';
    const series = (r.series && String(r.series).trim()) ?
      '<div class="card-release">🗂 系列：' + esc(r.series) + '</div>' : '';
    const rating = r.verdict === 'like' ? '<div class="card-rating verdict-like">' + SVG_HEART + ' 赞</div>' :
      (r.verdict === 'dislike' ? '<div class="card-rating verdict-dislike">' + SVG_HEART_CRACK + ' 踩</div>' : '');
    const tags = (r.tags && r.tags.length) ?
      '<div class="card-tags">' + r.tags.map((t) =>
        '<button class="tag-chip" data-tag="' + esc(t) + '">' + esc(t) + '</button>').join('') + '</div>' : '';
    return '<article class="card" data-detail-record="' + esc(r.id) + '">' + cover +
      '<div class="card-title">' + esc(r.name) + '</div>' +
      '<div class="card-meta">' + meta.join('') + '</div>' + rating + tags + note + release + series +
      summaryHTML(r.summary) + actions + '</article>';
  }

  function bindCards(container) {
    bindSummaryToggles(container);
    bindCardDetailClicks(container, 'data-detail-record', openRecordDetail);
    // 点卡片上的标签 → 回到全部目录并按这个标签筛选
    container.querySelectorAll('[data-tag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        state.tag = chip.getAttribute('data-tag');
        setView('catalogue');
        renderCatalogue();
      });
    });
  }

  // 海报墙的一块砖：有封面显示封面图，没有就用带片名的占位砖；
  // 底部渐变罩上叠片名与年份（优先首播年份，否则用时期）。
  function tileHTML(r) {
    const year = r.releaseDate ? r.releaseDate.slice(0, 4) : (r.status || '');
    const overlay = '<div class="tile-overlay"><div class="tile-title">' + esc(r.name) + '</div>' +
      (year ? '<div class="tile-year">' + esc(year) + '</div>' : '') + '</div>';
    // 占位砖垫在图片下面：图片加载失败时自己隐藏，露出的就是占位砖
    const body = '<div class="tile-placeholder">' + esc(r.name) + '</div>' +
      (r.coverUrl ?
        '<img class="cover-fade" src="' + esc(coverSrc(r.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
        'onerror="this.style.display=\'none\'">' : '');
    return '<div class="tile clickable" data-tile="' + esc(r.id) + '">' +
      body + overlay + '</div>';
  }

  // 标签筛选行：数据里出现过的标签（带计数），点一下按它筛选、再点一下取消。
  function renderTagFilters() {
    const tags = allTagCounts();
    els.tagFilters.classList.toggle('hidden', !tags.length);
    els.tagFilters.innerHTML = tags.map((t) =>
      '<button class="chip' + (state.tag === t.tag ? ' active' : '') + '" data-ftag="' + esc(t.tag) + '">' +
      esc(t.tag) + '<span class="cnt">' + t.count + '</span></button>'
    ).join('');
  }

  // 海报墙卡片逐张弹入（v48）：进入视口时依次浮现；环境不支持就直接显示。
  function staggerIn(container) {
    if (!container || typeof IntersectionObserver !== 'function') return;
    const items = container.querySelectorAll('.tile');
    if (!items.length) return;
    items.forEach((el, i) => {
      el.classList.add('pre-in');
      el.style.transitionDelay = Math.min(i, 12) * 15 + 'ms';
    });
    const io = new IntersectionObserver((entries) => {
      entries.forEach((en) => {
        if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); }
      });
    }, { threshold: 0.05 });
    items.forEach((el) => io.observe(el));
  }

  function renderCatalogue() {
    const list = filteredRecords();
    const wallMode = state.catalogueView === 'wall';
    const seriesMode = state.catalogueView === 'series';
    // 系列视图按「作品（系列）」计数：一个系列算一部作品，条数另计；
    // 列表 / 海报墙维持原来的按条计数，不受影响。
    const seriesEntries = seriesMode ? groupAllBySeries(list) : null;
    els.resultCount.textContent = seriesMode
      ? '共 ' + seriesEntries.length + ' 部作品 · ' + list.length + ' 条记录'
      : '共 ' + list.length + ' 部';
    els.emptyTip.classList.toggle('hidden', list.length > 0);
    renderTagFilters();
    els.btnViewList.classList.toggle('active', !wallMode && !seriesMode);
    els.btnViewWall.classList.toggle('active', wallMode);
    els.btnViewSeries.classList.toggle('active', seriesMode);
    els.cards.classList.toggle('hidden', wallMode);
    els.wall.classList.toggle('hidden', !wallMode);
    if (seriesMode) {
      // 系列视图：每条记录都归入所属系列——多部折叠成一张系列砖，
      // 单作就是以自己为名的单成员系列砖；点砖进系列详情看成员卡。
      els.wall.innerHTML = '';
      els.cards.innerHTML = seriesEntries.map((e) =>
        seriesTileHTML(e.name, e.members, 'date', 'data-series-open')
      ).join('');
      els.cards.querySelectorAll('[data-series-open]').forEach((tile) => {
        tile.addEventListener('click', () => openSeries(tile.getAttribute('data-series-open')));
      });
    } else if (wallMode) {
      els.cards.innerHTML = '';
      els.wall.innerHTML = list.map(tileHTML).join('');
      staggerIn(els.wall);
      // 点砖打开详情面板（所有人可看；主人可在详情里继续编辑 / 收藏 / 删除）
      els.wall.querySelectorAll('[data-tile]').forEach((tile) => {
        tile.addEventListener('click', () => openRecordDetail(tile.getAttribute('data-tile')));
      });
    } else {
      els.wall.innerHTML = '';
      els.cards.innerHTML = list.map(cardHTML).join('');
      bindCards(els.cards);
    }
  }

  // 列表 / 海报墙切换（选择记到 localStorage）
  function setCatalogueView(v) {
    state.catalogueView = v;
    try { if (window.localStorage) window.localStorage.setItem(CATALOGUE_VIEW_KEY, v); } catch (e) { /* 忽略 */ }
    renderCatalogue();
  }
  els.btnViewList.addEventListener('click', () => setCatalogueView('list'));
  els.btnViewWall.addEventListener('click', () => setCatalogueView('wall'));
  els.btnViewSeries.addEventListener('click', () => setCatalogueView('series'));

  // ---------- 系列详情 ----------
  // 系列成员排序：首播升序（无首播最后），再按看完日期升序（无日期最后）。
  // 归属按 seriesKeyOf 算：系列为空的单作以自己的标题为系列名。
  function sortedSeriesMembers(name) {
    return records.filter((r) => seriesKeyOf(r) === name).slice().sort((a, b) => {
      const ra = a.releaseDate || '9999', rb = b.releaseDate || '9999';
      if (ra !== rb) return ra < rb ? -1 : 1;
      const da = a.date || '9999', db = b.date || '9999';
      return da < db ? -1 : da > db ? 1 : 0;
    });
  }
  let seriesReturnScrollY = null;   // v60：从系列列表进系列详情前的滚动位置
  function openSeries(name) {
    seriesReturnScrollY = window.scrollY || 0;
    catalogueReturnSnap = {
      scrollY: seriesReturnScrollY, catalogueView: state.catalogueView,
      query: state.query, period: state.period, sort: state.sort, tag: state.tag
    };
    seriesDetailScrollY = null;
    state.seriesName = name;
    setView('series');
    try { window.scrollTo(0, 0); } catch (e) { /* 忽略 */ }
  }
  function renderSeriesDetail() {
    const name = state.seriesName || '';
    const members = name ? sortedSeriesMembers(name) : [];
    els.seriesTitle.textContent = name ? '🗂 ' + name : '';
    els.seriesCountText.textContent = members.length ? '全 ' + members.length + ' 部' : '这个系列已经没有成员了';
    els.seriesCards.innerHTML = members.map(cardHTML).join('');
    bindCards(els.seriesCards);
  }
  els.btnSeriesBack.addEventListener('click', () => {
    seriesDetailScrollY = window.scrollY || 0;
    setView('catalogue');
    if (!applyCatalogueReturnSnap() && seriesReturnScrollY != null) restoreScrollY(seriesReturnScrollY);
  });
  els.tagFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ftag]');
    if (!btn) return;
    const t = btn.getAttribute('data-ftag');
    state.tag = state.tag === t ? null : t;   // 再点一次同一个标签 = 取消筛选
    renderCatalogue();
  });

  // ---------- 详情面板 ----------
  // 点任意一张卡片（全部目录 / 系列详情 / 收藏 / 没看完 / 想看清单 / 续集待看 /
  // 新番导视 / 媒体）打开一个全屏 sheet（不是新页面）：大封面、片名、系列、
  // 集数 / 首播日期 / 看完时间（具体日期 + 「约 X 年 X 个月前」的相对说法）/ 时期 /
  // 我的评分 / 观看次数 / 收藏状态、标签、完整简介（不截断）、备注，外加该上下文
  // 原有的操作：记录是编辑 / 收藏 / 删除，想看是看完了 / 删除，续集与导视是
  // ✓看过了导入 / 想看开关，媒体是编辑 / 收藏。导视里已看过的条目，详情直接
  // 展示匹配到的那条记录的数据（含它的看完时间），而不是导视条目自己的裸数据。
  // 历史集成（与弹窗的后退行为同一套路）：打开时推一条带 detail 标记的历史条目，
  // 按后退（浏览器按钮 / 鼠标侧键）只关面板不离页；点 ✕ 或背景关闭时用
  // history.back() 把这条条目消费掉，触发的 popstate 只做记账（见 popstate 处理）。
  // 访客与非主人看到的是只读详情：没有任何修改按钮，与卡片上的权限一致。
  let detailCtx = null;            // {type:'record'|'watchlist'|'sequel'|'season'|'media', ...}
  let detailPushed = false;        // 本次打开是否推了历史条目
  let detailPopSuppressed = false; // ✕ 关闭触发的那次 popstate 只做记账，不还原视图
  let detailReturn = null;         // v60：打开详情前的视图快照（滚动位置+筛选/分组状态），关闭时原样恢复
  if (typeof history !== 'undefined' && 'scrollRestoration' in history) {
    try { history.scrollRestoration = 'manual'; } catch (e) { /* 不支持就靠手动恢复 */ }
  }
  function captureDetailReturn() {
    return {
      scrollY: window.scrollY || 0,
      view: state.view, catalogueView: state.catalogueView, seriesName: state.seriesName,
      mediaKind: state.mediaKind, mediaSeriesName: state.mediaSeriesName,
      query: state.query, period: state.period, sort: state.sort, tag: state.tag
    };
  }
  function restoreDetailReturn() {
    const snap = detailReturn;
    detailReturn = null;
    if (!snap) return;
    // 视图/筛选状态若被详情期间的重渲染改动，恢复到打开前；滚动位置最后恢复，
    // 等一帧让列表高度稳定（封面加载/重渲染）后再定位，避免回顶部。
    state.catalogueView = snap.catalogueView;
    state.seriesName = snap.seriesName;
    state.mediaKind = snap.mediaKind;
    state.mediaSeriesName = snap.mediaSeriesName;
    state.query = snap.query; state.period = snap.period;
    state.sort = snap.sort; state.tag = snap.tag;
    detailReturnY = snap.scrollY;
    restoreScrollY(snap.scrollY);
  }

  function detailRow(label, value) {
    if (value == null || String(value) === '') return '';
    return '<div class="detail-row"><span class="detail-label">' + esc(label) +
      '</span><span class="detail-value">' + esc(value) + '</span></div>';
  }
  function detailCoverHTML(url, name) {
    return '<div class="detail-cover"><div class="tile-placeholder">' + esc(name) + '</div>' +
      (url ? '<img src="' + esc(coverSrc(url)) + '" alt="" ' +
        'onerror="this.style.display=\'none\'">' : '') + '</div>';
  }
  function detailTagsBlock(tags) {
    if (!tags || !tags.length) return '';
    return '<div class="card-tags detail-tags">' + tags.map((t) =>
      '<span class="tag-chip static">' + esc(t) + '</span>').join('') + '</div>';
  }
  function detailTextBlock(title, text) {
    const t = String(text || '').trim();
    if (!t) return '';
    return '<div class="detail-block"><h4>' + esc(title) + '</h4>' +
      '<p class="detail-text">' + esc(t) + '</p></div>';
  }
  function detailShell(o) {
    return detailCoverHTML(o.coverUrl, o.name) +
      '<h3 class="detail-title">' + esc(o.name) + '</h3>' +
      (o.badges ? '<div class="detail-badges">' + o.badges + '</div>' : '') +
      '<div class="detail-rows">' + o.rows + '</div>' +
      detailTagsBlock(o.tags) +
      detailTextBlock('简介', o.summary) +
      detailTextBlock('备注', o.note) +
      (o.actions ? '<div class="detail-actions">' + o.actions + '</div>' : '');
  }

  function recordDetailHTML(r) {
    const wn = watchNoOf(r);
    let badges = '';
    if (wn >= 2) badges += '<span class="tag rewatch">' + watchBadgeText(wn) + '</span>';
    if (r.unfinished) badges += '<span class="tag unfinished">没看完</span>';
    if (r.favorite) badges += '<span class="tag fav-badge">' + SVG_STAR + ' 已收藏</span>';
    let rows = '';
    rows += detailRow('系列', (r.series && String(r.series).trim()) ? r.series : '');
    rows += detailRow('集数', r.episodes != null ? r.episodes + ' 集' : '');
    rows += detailRow('首播日期', r.releaseDate || '');
    // 看完时间：有具体日期就给日期 + 相对说法；没记日期时这一行说明未记，
    // 具体归属看紧跟其后的「时期」行。
    rows += detailRow('看完时间', r.date ? r.date + '（' + relWatched(r.date) + '）' : '未记日期');
    rows += detailRow('时期', r.status || '');
    rows += detailRow('我的评价', r.verdict === 'like' ? '赞' : (r.verdict === 'dislike' ? '踩' : ''));
    rows += detailRow('观看次数', wn >= 2 ? '第 ' + wn + ' 遍（' + watchBadgeText(wn) + '）' : '第 1 遍');
    rows += detailRow('收藏', r.favorite ? '已收藏' : '未收藏');
    const inWl = !!findWatchlistMatch(r.name);
    const actions = canEditLocal() ?
      '<button class="btn btn-ghost" data-detail-act="fav">' + (r.favorite ? '取消收藏' : '收藏') + '</button>' +
      '<button class="btn btn-ghost" data-detail-act="wl">' + (inWl ? '✓ 已在想看' : '＋ 想看') + '</button>' +
      '<button class="btn btn-ghost verdict-btn' + (r.verdict === 'like' ? ' selected' : '') + '" data-v="like" data-detail-act="like">' + SVG_HEART + ' 赞</button>' +
      '<button class="btn btn-ghost verdict-btn' + (r.verdict === 'dislike' ? ' selected' : '') + '" data-v="dislike" data-detail-act="dislike">' + SVG_HEART_CRACK + ' 踩</button>' +
      '<button class="btn btn-primary" data-detail-act="edit">编辑</button>' +
      '<button class="btn btn-danger" data-detail-act="del">删除</button>' : '';
    return detailShell({
      coverUrl: r.coverUrl, name: r.name, badges: badges, rows: rows,
      tags: r.tags, summary: r.summary, note: r.note, actions: actions
    });
  }

  function watchlistDetailHTML(w) {
    let rows = '';
    rows += detailRow('首播日期', w.releaseDate || '');
    rows += detailRow('加入时间', w.createdAt ? fmtVisitTime(w.createdAt) : '');
    const actions = canEditLocal() ?
      '<button class="btn btn-primary" data-detail-act="done">看完了</button>' +
      '<button class="btn btn-danger" data-detail-act="del">删除</button>' : '';
    return detailShell({
      coverUrl: w.coverUrl, name: w.name, badges: '', rows: rows,
      tags: null, summary: w.summary, note: w.note, actions: actions
    });
  }

  function sequelDetailHTML(e) {
    const badges = e.status === 'scheduled'
      ? '<span class="tag scheduled">待播</span>' : '<span class="tag aired">已播出</span>';
    let rows = '';
    rows += detailRow('原作（已看）', e.watchedName || '');
    rows += detailRow('集数', e.episodes != null ? e.episodes + ' 集' : '');
    rows += detailRow('首播日期', e.releaseDate || '');
    const inWl = !!findWatchlistMatch(e.sequelName);
    const actions = canEdit() ?
      '<button class="btn btn-ghost" data-detail-act="wl">' + (inWl ? '✓ 已在想看' : '＋ 想看') + '</button>' +
      '<button class="btn btn-primary" data-detail-act="done">✓ 看过了</button>' : '';
    return detailShell({
      coverUrl: e.coverUrl, name: e.sequelName, badges: badges, rows: rows,
      tags: null, summary: e.summary, note: '', actions: actions
    });
  }

  function seasonDetailHTML(it) {
    let rows = '';
    rows += detailRow('集数', it.episodes != null ? it.episodes + ' 集' : '');
    rows += detailRow('首播日期', it.releaseDate || '');
    const inWl = !!findWatchlistMatch(it.name);
    const actions = canEditLocal() ?
      '<button class="btn btn-ghost" data-detail-act="wl">' + (inWl ? '✓ 已在想看' : '＋ 想看') + '</button>' +
      '<button class="btn btn-primary" data-detail-act="done">✓ 看过了</button>' : '';
    return detailShell({
      coverUrl: it.coverUrl, name: it.name, badges: '', rows: rows,
      tags: it.tags, summary: it.summary, note: '', actions: actions
    });
  }

  function mediaDetailHTML(m) {
    const kind = MEDIA_KINDS[m.kind] || MEDIA_KINDS.game;
    const badges = m.favorite ? '<span class="tag fav-badge">★ 已收藏</span>' : '';
    let rows = '';
    rows += detailRow('类型', kind.label);
    rows += detailRow('系列', (m.series && String(m.series).trim()) ? m.series : '');
    rows += detailRow(kind.releaseLabel, m.releaseDate || '');
    rows += detailRow(kind.finishedLabel, m.finishedDate || '');
    if (kind.countLabel) {
      rows += detailRow(kind.countLabel, m.count != null ? m.count + ' ' + kind.countUnit : '');
    }
    rows += detailRow('我的评分', m.rating != null ? '★ ' + Number(m.rating).toFixed(1) : '');
    rows += detailRow('收藏', m.favorite ? '已收藏' : '未收藏');
    const actions = canEdit() ?
      '<button class="btn btn-primary" data-detail-act="edit">编辑</button>' +
      '<button class="btn btn-ghost" data-detail-act="fav">' + (m.favorite ? '取消收藏' : '收藏') + '</button>' : '';
    return detailShell({
      coverUrl: m.coverUrl, name: m.name, badges: badges, rows: rows,
      tags: null, summary: m.summary, note: m.note, actions: actions
    });
  }

  function renderDetail() {
    if (!detailCtx) return;
    let html = null;
    if (detailCtx.type === 'record') {
      const r = records.find((x) => x.id === detailCtx.id);
      if (!r) { closeDetail(); return; }   // 记录已被删掉：详情跟着关
      html = recordDetailHTML(r);
    } else if (detailCtx.type === 'watchlist') {
      const w = watchlist.find((x) => x.id === detailCtx.id);
      if (!w) { closeDetail(); return; }
      html = watchlistDetailHTML(w);
    } else if (detailCtx.type === 'sequel') {
      html = sequelDetailHTML(detailCtx.entry);
    } else if (detailCtx.type === 'season') {
      html = seasonDetailHTML(detailCtx.item);
    } else if (detailCtx.type === 'media') {
      const m = mediaItems.find((x) => x.id === detailCtx.id);
      if (!m) { closeDetail(); return; }
      html = mediaDetailHTML(m);
    }
    if (html == null) return;
    els.detailBody.innerHTML = html;
    els.detailBody.querySelectorAll('[data-detail-act]').forEach((btn) => {
      btn.addEventListener('click', () => detailAction(btn.getAttribute('data-detail-act')));
    });
  }

  async function detailAction(act) {
    if (!detailCtx) return;
    const ctx = detailCtx;
    if (ctx.type === 'record') {
      const r = records.find((x) => x.id === ctx.id);
      if (!r) { closeDetail(); return; }
      if (act === 'edit') { openDialog(r.id); return; }
      if (act === 'fav') { await toggleFavorite(r.id); renderDetail(); return; }
      if (act === 'wl') { await toggleWatchlistByName(r.name, r); renderDetail(); return; }
      if (act === 'like') { await setVerdict(r.id, r.verdict === 'like' ? '' : 'like'); renderDetail(); return; }
      if (act === 'dislike') { await setVerdict(r.id, r.verdict === 'dislike' ? '' : 'dislike'); renderDetail(); return; }
      if (act === 'del') {
        if (!canEditLocal()) { showNotice('🔒 先选一种登录方式（Google 登录或游客登录）才能删除记录。'); return; }
        if (!db) return;
        if (!confirm('删除《' + r.name + '》这条记录？')) return;
        try {
          await deleteRecordSmart(r.id);
          closeDetail();
        } catch (err) { alert('删除失败：' + err.message); }
        return;
      }
    }
    if (ctx.type === 'watchlist') {
      const w = watchlist.find((x) => x.id === ctx.id);
      if (!w) { closeDetail(); return; }
      if (act === 'done') { closeDetail(); watchlistDone(w.id); return; }
      if (act === 'del') {
        if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能删除想看条目（只有本人账号可以编辑）。'); return; }
        if (!db) return;
        if (!confirm('把《' + w.name + '》从想看清单删除？')) return;
        try {
          await deleteWatchlistSmart(w.id);
          closeDetail();
        } catch (err) { alert('删除失败：' + err.message); }
        return;
      }
    }
    if (ctx.type === 'sequel') {
      if (act === 'wl') { await toggleWatchlistByName(ctx.entry.sequelName, ctx.entry); renderDetail(); return; }
      if (act === 'done') { await sequelWatched(ctx.mid); closeDetail(); return; }
    }
    if (ctx.type === 'season') {
      if (act === 'wl') { await toggleWatchlistByName(ctx.item.name, ctx.item); renderDetail(); return; }
      if (act === 'done') { await seasonWatched(ctx.item.name); closeDetail(); return; }
    }
    if (ctx.type === 'media') {
      const m = mediaItems.find((x) => x.id === ctx.id);
      if (!m) { closeDetail(); return; }
      if (act === 'edit') { openMediaDialog(m.id); return; }
      if (act === 'fav') { await toggleMediaFavorite(m.id); renderDetail(); return; }
    }
  }

  function openDetail(ctx) {
    if (!detailCtx) detailReturn = captureDetailReturn();
    detailCtx = ctx;
    renderDetail();
    if (!detailCtx) return;   // 渲染时发现对象已不存在，renderDetail 已自行关闭
    els.detailOverlay.classList.remove('hidden');
    if (typeof history !== 'undefined' && history.pushState) {
      try {
        history.pushState(Object.assign(navSnapshot(), { detail: 1 }), '');
        detailPushed = true;
      } catch (e) { detailPushed = false; }
    }
  }
  function openRecordDetail(id) {
    if (records.some((r) => r.id === id)) openDetail({ type: 'record', id: id });
  }
  function openWatchlistDetail(id) {
    if (watchlist.some((w) => w.id === id)) openDetail({ type: 'watchlist', id: id });
  }
  function openMediaDetail(id) {
    if (mediaItems.some((m) => m.id === id)) openDetail({ type: 'media', id: id });
  }
  function openSequelDetail(mid) {
    const e = seqEntryByMark[mid];
    if (e) openDetail({ type: 'sequel', mid: mid, entry: e });
  }
  function openSeasonDetail(name) {
    const s = currentSeason();
    const it = s ? s.items.find((x) => x.name === name) : null;
    if (!it) return;
    // 已看过的条目：详情展示匹配到的那条记录（含它的看完时间），不是导视的裸数据
    const matched = findSeasonMatchRecord(it);
    if (matched) { openDetail({ type: 'record', id: matched.id }); return; }
    openDetail({ type: 'season', item: it });
  }
  function closeDetail() {
    if (!detailCtx) { els.detailOverlay.classList.add('hidden'); return; }
    detailCtx = null;
    els.detailOverlay.classList.add('hidden');
    restoreDetailReturn();
    if (detailPushed) {
      detailPushed = false;
      detailPopSuppressed = true;
      try { history.back(); } catch (e) { detailPopSuppressed = false; }
    }
  }
  // 只隐藏面板、不动历史指针：导航切栏目时用。详情那条历史条目留在栈里，
  // 之后后退/前进落到它上面时 restoreNav 只还原条目里的视图，不会重开面板。
  function hideDetail() {
    detailCtx = null;
    detailPushed = false;
    detailReturn = null;   // 切栏目离开：不恢复旧滚动位置
    els.detailOverlay.classList.add('hidden');
  }
  // 后退关面板（popstate 里调用）：历史指针已经退回，只需隐藏面板并把记账对齐当前视图
  function closeDetailFromHistory() {
    const snap = detailReturn;
    hideDetail();
    detailReturn = snap;
    restoreDetailReturn();
    lastNavJSON = JSON.stringify(navSnapshot());
  }
  els.detailClose.addEventListener('click', closeDetail);
  els.detailBackdrop.addEventListener('click', closeDetail);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && detailCtx && !els.dialog.open && !els.mediaDialog.open) closeDetail();
  });

  // ---------- 收藏 ----------
  function updateFavTab() {
    const n = records.filter((r) => r.favorite).length;
    els.favTabCount.textContent = n > 0 ? '（' + n + '）' : '';
  }

  function renderFavorites() {
    const list = applySort(records.filter((r) => r.favorite));
    els.favCountText.textContent = '共 ' + list.length + ' 部收藏';
    els.favEmpty.classList.toggle('hidden', list.length > 0);
    if (!list.length) {
      els.favEmpty.textContent = canEditLocal()
        ? '还没有收藏。点开任意一部番，在详情里点「收藏」就能收进来。'
        : '暂无收藏。';
    }
    els.favCards.innerHTML = list.map(cardHTML).join('');
    bindCards(els.favCards);
    updateFavTab();
  }

  // 赞/踩（phase 41/42）：写法与 toggleFavorite 一致——主人直写云端，
  // 其余场合进待传队列本地先行。
  async function setVerdict(id, v) {
    if (!canEditLocal()) { showNotice('🔒 只读模式下不能评价。'); return; }
    if (!db) return;
    const r = records.find((x) => x.id === id);
    if (!r) return;
    if (ownerDirect()) {
      try {
        await db.collection('records').doc(id).update({ verdict: v });
      } catch (err) {
        alert('评价失败：' + err.message);
      }
      return;
    }
    queueUpdate(id, { verdict: v });
    applyLocalChange();
  }

  // 切换收藏（仅主人）：直接更新 Firestore 的 favorite 字段，界面等 onSnapshot 回刷。
  async function toggleFavorite(id) {
    if (!canEditLocal()) { showNotice('🔒 先选一种登录方式（Google 登录或游客登录）才能收藏。'); return; }
    if (!db) return;
    const r = records.find((x) => x.id === id);
    if (!r) return;
    const next = !r.favorite;
    if (ownerDirect()) {
      try {
        await db.collection('records').doc(id).update({ favorite: next });
      } catch (err) {
        alert('收藏失败：' + err.message);
      }
      return;
    }
    queueUpdate(id, { favorite: next });
    applyLocalChange();
  }

  // ---------- 没看完 ----------
  function updateUnfTab() {
    const n = records.filter((r) => r.unfinished).length;
    els.unfTabCount.textContent = n > 0 ? '（' + n + '）' : '';
  }

  function renderUnfinished() {
    const list = applySort(records.filter((r) => r.unfinished));
    els.unfCountText.textContent = '共 ' + list.length + ' 部没看完';
    els.unfEmpty.classList.toggle('hidden', list.length > 0);
    if (!list.length) {
      els.unfEmpty.textContent = canEditLocal()
        ? '没有没看完的番。在编辑弹窗里勾上「没看完」，只看了一部分的番就会出现在这里。'
        : '没有没看完的番。';
    }
    els.unfCards.innerHTML = list.map(cardHTML).join('');
    bindCards(els.unfCards);
    updateUnfTab();
  }

  // 搜索输入防抖：停敲约 150ms 后才重绘列表，长列表打字不卡
  let searchTimer = null;
  els.search.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.query = els.search.value; renderCatalogue(); }, 150);
  });
  els.sort.addEventListener('change', () => { state.sort = els.sort.value; renderCatalogue(); });
  els.periodFilters.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-period]');
    if (!btn) return;
    state.period = btn.getAttribute('data-period');
    els.periodFilters.querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === btn));
    renderCatalogue();
  });

  // ---------- 顶部导航：主页不显示，进了分区才出现；可随时收起 / 展开 ----------
  // 用户定的规矩：登录后先落在主页，主页只有正中的跳转按钮，没有顶部导航；
  // 点跳转进了任何分区，顶部导航才出现。导航出现后，页眉的「☰」开关可以
  // 随时把它收起 / 展开，选择记在 localStorage 里。主页（及未选登录方式的
  // 登录卡）上开关本身也不显示。
  // phase 31：主导航改为底部常驻栏——选定登录方式（或软件版本地模式）
  // 之后一直显示，不再随主页/滚动收起。
  function applyNavVisibility() {
    if (!els.bottomNav) return;
    els.bottomNav.classList.toggle('hidden', !canBrowse());
    syncToolsTop();
  }

  // ---------- 全部目录筛选折叠 ----------
  // 时期 chips + 标签筛选行可以整段折叠 / 展开（小屏上少占地方）。状态记在
  // localStorage 里：有记下的选择就用它；第一次打开时宽屏默认展开、
  // 小屏（≤640px）默认折叠。折叠只动显隐，不碰 state 里的筛选条件本身。
  const FILTERS_COLLAPSED_KEY = 'fanju-filters-collapsed';
  let filtersCollapsed = null;
  try {
    const saved = window.localStorage && window.localStorage.getItem(FILTERS_COLLAPSED_KEY);
    if (saved === '1') filtersCollapsed = true;
    else if (saved === '0') filtersCollapsed = false;
  } catch (e) { /* localStorage 不可用时按第一次打开处理 */ }
  if (filtersCollapsed === null) filtersCollapsed = true; // v47：标签筛选默认收起，点「筛选」才展开
  function applyFiltersCollapsed() {
    if (!els.filtersBody || !els.btnFiltersToggle) return;
    els.filtersBody.classList.toggle('fold-closed', filtersCollapsed);
    els.btnFiltersToggle.textContent = filtersCollapsed ? '筛选 ▾' : '筛选 ▴';
    els.btnFiltersToggle.setAttribute('aria-expanded', filtersCollapsed ? 'false' : 'true');
  }
  els.btnFiltersToggle.addEventListener('click', () => {
    filtersCollapsed = !filtersCollapsed;
    try {
      if (window.localStorage) {
        window.localStorage.setItem(FILTERS_COLLAPSED_KEY, filtersCollapsed ? '1' : '0');
      }
    } catch (e) { /* 存不下就只在本次会话内生效 */ }
    applyFiltersCollapsed();
  });
  applyFiltersCollapsed();

  // ---------- 导视标签行折叠（phase 27，与目录筛选同一套交互） ----------
  const GUIDE_TAGS_COLLAPSED_KEY = 'fanju-guide-tags-collapsed';
  let guideTagsCollapsed = false;
  try {
    guideTagsCollapsed = !!(window.localStorage &&
      window.localStorage.getItem(GUIDE_TAGS_COLLAPSED_KEY) === '1');
  } catch (e) { /* localStorage 不可用时默认展开 */ }
  function applyGuideTagsCollapsed(hasTags) {
    if (!els.btnGuideTagsToggle || !els.seasonTagFold) return;
    els.btnGuideTagsToggle.classList.toggle('hidden', !hasTags);
    els.seasonTagFold.classList.toggle('hidden', !hasTags);
    els.seasonTagFold.classList.toggle('fold-closed', !hasTags || guideTagsCollapsed);
    els.btnGuideTagsToggle.textContent = guideTagsCollapsed ? '标签 ▴' : '标签 ▾';
    els.btnGuideTagsToggle.setAttribute('aria-expanded', guideTagsCollapsed ? 'false' : 'true');
  }
  if (els.btnGuideTagsToggle) {
    els.btnGuideTagsToggle.addEventListener('click', () => {
      guideTagsCollapsed = !guideTagsCollapsed;
      try {
        if (window.localStorage) {
          window.localStorage.setItem(GUIDE_TAGS_COLLAPSED_KEY, guideTagsCollapsed ? '1' : '0');
        }
      } catch (e) { /* 存不下就只在本次会话内生效 */ }
      renderSeasons();
    });
  }

  // ---------- 主页 ----------
  // 主页统计 chips 与统计页同源（computeStats）；记录还没加载时显示 0，不报错。
  function renderHome() {
    // 主页不放统计数字（用户要求，主页只留正中的跳转与随机重温）。
    // 未以 Google 账号登录时（游客模式 / 还没选登录方式）：随机重温不可用
    // （按钮禁用 + 提示，顺带清掉可能残留的抽选结果）。
    // 登录了任何 Google 账号（主人或普通账号）都不受此限制。
    const signed = isSignedIn();
    els.btnRandom.disabled = !signed;
    if (els.randomHint) els.randomHint.classList.toggle('hidden', signed);
    if (!signed) closeRandomModal();
    renderAnniversaries();
    renderHomeOnThisDay();
  }

  // ---------- 开播纪念日 ----------
  // 按 releaseDate 的月-日算：今天正好是某部首播的月日 → 「首播 N 周年」高亮卡；
  // 今天没有时，列出未来 7 天内将到的（最多 3 个）。都没有就不显示任何东西。
  function anniversaryInfo(now) {
    const todayMD = (now.getMonth() + 1) * 100 + now.getDate();
    const todayList = [];
    const upcoming = [];
    records.forEach((r) => {
      if (!r.releaseDate) return;
      const parts = r.releaseDate.split('-');
      if (parts.length !== 3) return;
      const y = parseInt(parts[0], 10), m = parseInt(parts[1], 10), d = parseInt(parts[2], 10);
      if (isNaN(y) || isNaN(m) || isNaN(d)) return;
      const years = now.getFullYear() - y;
      if (m * 100 + d === todayMD) {
        if (years >= 1) todayList.push({ record: r, years });
        return;
      }
      // 下一次纪念日还有几天（今年的还没过就用今年的，过了就用明年的）
      let next = new Date(now.getFullYear(), m - 1, d);
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (next < startOfToday) next = new Date(now.getFullYear() + 1, m - 1, d);
      const days = Math.round((next - startOfToday) / 86400000);
      if (days >= 1 && days <= 7) {
        upcoming.push({ record: r, years: next.getFullYear() - y, days, date: next });
      }
    });
    upcoming.sort((a, b) => a.days - b.days);
    return { todayList, upcoming: upcoming.slice(0, 3) };
  }

  function renderAnniversaries() {
    if (!els.homeAnniversaries) return;
    const info = anniversaryInfo(new Date());
    if (!info.todayList.length && !info.upcoming.length) {
      els.homeAnniversaries.innerHTML = '';
      return;
    }
    let html = '<div class="anniv-wrap">';
    info.todayList.forEach((a) => {
      const r = a.record;
      html += '<div class="anniv-card">' +
        (r.coverUrl ? '<img class="anniv-cover cover-fade" src="' + esc(coverSrc(r.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
          'onerror="this.style.display=\'none\'">' : '') +
        '<div class="anniv-text">🎂 今天是《<span class="anniv-title">' + esc(r.name) +
        '</span>》首播 ' + a.years + ' 周年<span class="when">（' + esc(r.releaseDate) + ' 首播）</span></div></div>';
    });
    if (!info.todayList.length && info.upcoming.length) {
      html += '<div class="anniv-list"><h4>📅 即将到来的开播纪念日</h4><ul>' +
        info.upcoming.map((a) => {
          const r = a.record;
          const p = (n) => String(n).padStart(2, '0');
          const when = (a.date.getMonth() + 1) + '月' + a.date.getDate() + '日';
          return '<li>《' + esc(r.name) + '》首播 ' + a.years + ' 周年 · ' + when +
            '（还有 ' + a.days + ' 天）</li>';
        }).join('') + '</ul></div>';
    }
    html += '</div>';
    els.homeAnniversaries.innerHTML = html;
  }

  // 开播纪念日专页（phase 39 从主页移入导视）：今天 + 未来 30 天内将到的
  // ---------- 那年今天（phase 43）：往年同一天看完的番，按年份倒序分组 ----------
  function renderOnThisDay() {
    const md = todayStr().slice(5);   // 'MM-DD'
    const hits = records.filter((r) => r.date && r.date.slice(5) === md);
    const monthDay = todayStr().slice(5).replace('-', '月') + '日';
    els.otdSub.textContent = hits.length
      ? monthDay + '，你在往年这一天看完了这些番：'
      : monthDay + '，往年的这一天你没有看完的番记录。';
    els.otdEmpty.classList.toggle('hidden', hits.length > 0);
    const years = [...new Set(hits.map((r) => r.date.slice(0, 4)))].sort().reverse();
    els.otdList.innerHTML = years.map((y) =>
      '<h3 class="otd-year">' + esc(y) + ' 年</h3><div class="cards">' +
      hits.filter((r) => r.date.slice(0, 4) === y).map((r) => {
        const q = quoteFor(r);
        return '<div class="otd-item">' + cardHTML(r) +
          (q ? '<p class="otd-quote-line">' + esc(q) + '</p>' : '') + '</div>';
      }).join('') + '</div>'
    ).join('');
    bindCards(els.otdList);
  }

  // ---------- 主页「那年今日」彩蛋卡（phase 57） ----------
  // 今天在往年有看完的番才显示；同一天多部取最早看完的一部。
  function renderHomeOnThisDay() {
    const box = els.homeOnThisDay;
    if (!box) return;
    const md = todayStr().slice(5);
    const thisYear = todayStr().slice(0, 4);
    const hits = records.filter((r) => r.date && r.date.slice(5) === md && r.date.slice(0, 4) < thisYear)
      .slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    if (!hits.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const r = hits[0];
    const y = r.date.slice(0, 4);
    const q = quoteFor(r);
    box.innerHTML =
      '<div class="otd-eyebrow">' + esc(y) + ' 年的今天 · ' + (Number(thisYear) - Number(y)) + ' 年前</div>' +
      '<div class="otd-name">' + esc(r.name) + '</div>' +
      (q ? '<blockquote class="otd-quote">' + esc(q) + '</blockquote>' : '');
    box.classList.remove('hidden');
  }

  function renderAnnivPage() {
    if (!els.annivPage) return;
    const now = new Date();
    const info = anniversaryInfo(now);
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const upcoming = [];
    records.forEach((r) => {
      if (!r.releaseDate) return;
      const parts = r.releaseDate.split('-');
      if (parts.length !== 3) return;
      const y = parseInt(parts[0], 10), m = parseInt(parts[1], 10), d = parseInt(parts[2], 10);
      if (isNaN(y) || isNaN(m) || isNaN(d)) return;
      let next = new Date(now.getFullYear(), m - 1, d);
      if (next < startOfToday) next = new Date(now.getFullYear() + 1, m - 1, d);
      const days = Math.round((next - startOfToday) / 86400000);
      if (days >= 1 && days <= 30) upcoming.push({ record: r, years: next.getFullYear() - y, days, date: next });
    });
    upcoming.sort((a, b) => a.days - b.days);
    let html = '';
    if (info.todayList.length) {
      html += '<div class="anniv-wrap">';
      info.todayList.forEach((a) => {
        const r = a.record;
        html += '<div class="anniv-card">' +
          (r.coverUrl ? '<img class="anniv-cover cover-fade" src="' + esc(coverSrc(r.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
            'onerror="this.style.display=\'none\'">' : '') +
          '<div class="anniv-text">今天是《<span class="anniv-title">' + esc(r.name) +
          '</span>》首播 ' + a.years + ' 周年<span class="when">（' + esc(r.releaseDate) + ' 首播）</span></div></div>';
      });
      html += '</div>';
    }
    if (upcoming.length) {
      html += '<div class="anniv-list"><h4>未来 30 天</h4><ul>' + upcoming.map((a) => {
        const r = a.record;
        const when = (a.date.getMonth() + 1) + '月' + a.date.getDate() + '日';
        return '<li>《' + esc(r.name) + '》首播 ' + a.years + ' 周年 · ' + when + '（还有 ' + a.days + ' 天）</li>';
      }).join('') + '</ul></div>';
    }
    els.annivPage.innerHTML = html ||
      '<p class="empty-tip">今天和未来 30 天内都没有开播纪念日。</p>';
  }

  // ---------- 随机重温 ----------
  // 从已加载记录里随机抽一部，展示成高亮卡；纯客户端，不写任何数据。
  // 把看完日期说成人话：2025-03-01 → 「约 9 个月前」。
  function relWatched(dateStr) {
    const then = new Date(dateStr + 'T00:00:00');
    if (isNaN(then)) return '';
    const now = new Date();
    const days = Math.floor((now - then) / 86400000);
    if (days <= 0) return '就是今天';
    if (days === 1) return '昨天';
    if (days < 30) return days + ' 天前';
    const months = Math.floor(days / 30);
    if (months < 12) return '约 ' + months + ' 个月前';
    const years = Math.floor(months / 12);
    const rest = months % 12;
    return '约 ' + years + ' 年' + (rest ? ' ' + rest + ' 个月' : '') + '前';
  }
  // ---------- 随机重温（phase 59：改居中弹窗 + 魔法阵动画） ----------
  let randomTimer = null;
  function closeRandomModal() {
    if (randomTimer) { clearTimeout(randomTimer); randomTimer = null; }
    if (!els.randomOverlay) return;
    els.randomOverlay.classList.add('hidden');
    els.randomOverlay.classList.remove('played', 'revealed', 'instant');
  }
  function renderRandomPick() {
    const r = records[Math.floor(Math.random() * records.length)];
    const meta = [];
    if (r.episodes != null) meta.push(r.episodes + ' 集');
    if (r.releaseDate) meta.push('首播 ' + esc(r.releaseDate));
    if (r.date) meta.push('上次看完 ' + esc(r.date) + '（' + relWatched(r.date) + '）');
    if (r.verdict === 'like') meta.push('赞'); else if (r.verdict === 'dislike') meta.push('踩');
    if (watchNoOf(r) >= 2) meta.push(watchBadgeText(watchNoOf(r)) + '过');
    const tagsHtml = (r.tags && r.tags.length) ?
      '<div class="card-tags random-tags">' + r.tags.map((t) =>
        '<span class="tag-chip">' + esc(t) + '</span>').join('') + '</div>' : '';
    const cover = r.coverUrl ?
      '<div class="random-cover"><img class="cover-fade" src="' + esc(coverSrc(r.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
      'onerror="this.parentNode.style.display=\'none\'"></div>' :
      '<div class="random-cover"><div class="random-cover-empty">' + esc(r.name) + '</div></div>';
    els.randomModalBody.innerHTML =
      '<div class="random-modal-card">' + cover +
      '<h3 class="random-name">' + esc(r.name) + '</h3>' +
      '<div class="random-meta">' + meta.join('<br>') + '</div>' + tagsHtml + '</div>';
  }
  function openRandom() {
    if (!isSignedIn()) return;   // 未登录不可用（按钮已禁用，这里再兜底拦一次）
    const ov = els.randomOverlay;
    if (!ov) return;
    if (!records.length) {
      els.randomModalBody.innerHTML = '<p class="stats-note">还没有记录可以抽，先记几部再来。</p>';
      if (els.btnRandomAgain2) els.btnRandomAgain2.classList.add('hidden');
      ov.classList.remove('hidden');
      ov.classList.add('instant');
      return;
    }
    if (els.btnRandomAgain2) els.btnRandomAgain2.classList.remove('hidden');
    renderRandomPick();
    ov.classList.remove('hidden', 'instant', 'played', 'revealed');
    if (reducedMotion()) { ov.classList.add('instant'); return; }   // 系统减少动态效果：跳过魔法阵，直接出卡
    void ov.offsetWidth;   // 强制重排，保证动画从头播
    ov.classList.add('played');
    if (randomTimer) clearTimeout(randomTimer);
    randomTimer = setTimeout(() => { ov.classList.add('revealed'); }, 880);
  }
  els.btnRandom.addEventListener('click', openRandom);
  if (els.btnRandomAgain2) els.btnRandomAgain2.addEventListener('click', openRandom);
  if (els.btnRandomClose) els.btnRandomClose.addEventListener('click', closeRandomModal);
  if (els.randomOverlay) els.randomOverlay.addEventListener('click', (e) => {
    if (e.target === els.randomOverlay) closeRandomModal();
  });

  // ---------- 统计 ----------
  function computeStats(list) {
    const titles = new Set(list.map((r) => r.name));
    const totalEpisodes = list.reduce((s, r) => s + (r.episodes || 0), 0);
    const perPeriod = {};   // 数据里出现的每个时期都统计
    list.forEach((r) => { perPeriod[r.status] = (perPeriod[r.status] || 0) + 1; });
    // 月度计数：只认完整日期（YYYY-MM-DD）的记录；年份区间按数据动态算——
    // 从有日期记录的最小年份（没有就用今年）到当前年份，
    // 免得跨年后新看的番在月度图上「失明」（原先写死 2024-2026）。
    const monthly = {};   // 'YYYY-MM' -> count
    const nowYear = new Date().getFullYear();
    let monthlyFrom = nowYear;
    list.forEach((r) => {
      if (r.date && /^\d{4}-\d{2}-\d{2}/.test(r.date)) {
        monthly[r.date.slice(0, 7)] = (monthly[r.date.slice(0, 7)] || 0) + 1;
        const y = parseInt(r.date.slice(0, 4), 10);
        if (y < monthlyFrom) monthlyFrom = y;
      }
    });
    const monthlyTo = nowYear;
    const longest = list.filter((r) => r.episodes != null)
      .slice().sort((a, b) => b.episodes - a.episodes).slice(0, 10);
    // ---- 首播（releaseDate）相关统计 ----
    const withRelease = list.filter((r) => r.releaseDate);
    const byRelease = withRelease.slice().sort((a, b) =>
      a.releaseDate < b.releaseDate ? -1 : a.releaseDate > b.releaseDate ? 1 : 0);
    const decades = {};   // '1990s' -> count
    const yearCounts = {};   // '1998' -> count
    withRelease.forEach((r) => {
      const y = parseInt(r.releaseDate.slice(0, 4), 10);
      if (isNaN(y)) return;
      const dKey = Math.floor(y / 10) * 10 + 's';
      decades[dKey] = (decades[dKey] || 0) + 1;
      yearCounts[y] = (yearCounts[y] || 0) + 1;
    });
    const topYears = Object.keys(yearCounts)
      .map((y) => ({ year: y, count: yearCounts[y] }))
      .sort((a, b) => b.count - a.count || (a.year < b.year ? -1 : 1))
      .slice(0, 5);
    // ---- 集数区间分布 ----
    const epsBuckets = { '1–6': 0, '7–13': 0, '14–26': 0, '27+': 0 };
    let epsKnown = 0;
    list.forEach((r) => {
      if (r.episodes == null) return;
      epsKnown++;
      if (r.episodes <= 6) epsBuckets['1–6']++;
      else if (r.episodes <= 13) epsBuckets['7–13']++;
      else if (r.episodes <= 26) epsBuckets['14–26']++;
      else epsBuckets['27+']++;
    });
    // ---- 各时期平均集数（仅统计有集数数据的记录） ----
    const perPeriodAvg = {};
    Object.keys(perPeriod).forEach((p) => {
      const eps = list.filter((r) => r.status === p && r.episodes != null).map((r) => r.episodes);
      if (eps.length) {
        perPeriodAvg[p] = {
          avg: Math.round(eps.reduce((s, e) => s + e, 0) / eps.length * 10) / 10,
          count: eps.length
        };
      }
    });
    // ---- 赞 / 踩（phase 41 取代个人评分） ----
    const likedList = list.filter((r) => r.verdict === 'like')
      .slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const likes = likedList.length;
    const dislikes = list.filter((r) => r.verdict === 'dislike').length;
    // ---- 标签排行（Top 15） ----
    const tagCountMap = {};
    list.forEach((r) => (r.tags || []).forEach((t) => { tagCountMap[t] = (tagCountMap[t] || 0) + 1; }));
    const tagCounts = Object.keys(tagCountMap)
      .map((t) => ({ tag: t, count: tagCountMap[t] }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'))
      .slice(0, 15);
    // ---- 最长情系列（Top 10）：按系列计数——一个系列整体算「一部作品」，
    // 只列成员 ≥2 的真系列，按成员数降序、同数按总集数降序 ----
    const seriesMap = {};
    list.forEach((r) => {
      const k = seriesKeyOf(r);
      if (!seriesMap[k]) seriesMap[k] = { name: k, count: 0, episodes: 0 };
      seriesMap[k].count++;
      seriesMap[k].episodes += r.episodes || 0;
    });
    const seriesTop = Object.keys(seriesMap).map((k) => seriesMap[k])
      .filter((s) => s.count >= 2)
      .sort((a, b) => b.count - a.count || b.episodes - a.episodes)
      .slice(0, 10);
    // 系列总集数排行：所有系列都参与（含只有一部的），按整个系列的集数合计排
    const seriesEpsTop = Object.keys(seriesMap).map((k) => seriesMap[k])
      .filter((s) => s.episodes > 0)
      .sort((a, b) => b.episodes - a.episodes || b.count - a.count)
      .slice(0, 10);
    // 总时长（phase 57）：Σ 集数 × 单集时长；有真实时长（补全数据的 Bangumi
    // 片长折算）用真实的，没有按 24 分钟。
    const totalMinutes = list.reduce((sum, r) => sum + (r.episodes || 0) * (r.duration ? r.duration : 24), 0);
    // 热力图逐日集数 + 有日期的年份 + 最早年份（时间跨度）
    const perDay = {};
    const yearSet = new Set();
    let earliestYear = null;
    list.forEach((r) => {
      if (r.date && /^\d{4}-\d{2}-\d{2}/.test(r.date)) {
        const dk = r.date.slice(0, 10);
        perDay[dk] = (perDay[dk] || 0) + (r.episodes || 0);
        const yy = parseInt(dk.slice(0, 4), 10);
        yearSet.add(yy);
        if (earliestYear === null || yy < earliestYear) earliestYear = yy;
      }
    });
    const dateYears = [...yearSet].sort((a, b) => a - b);
    return {
      records: list.length,
      titles: titles.size,
      episodes: totalEpisodes,
      rewatches: list.filter((r) => watchNoOf(r) >= 2 || r.rewatch).length,
      favorites: list.filter((r) => r.favorite).length,
      perPeriod, monthly, monthlyFrom, monthlyTo, longest,
      decades, topYears, epsBuckets, epsKnown, perPeriodAvg,
      earliest: byRelease.slice(0, 10),
      latest: byRelease.slice().reverse().slice(0, 10),
      releaseMissing: list.length - withRelease.length,
      likedList, likes, dislikes,
      tagCounts, seriesTop, seriesEpsTop,
      totalMinutes, perDay, dateYears, earliestYear
    };
  }

  // ---------- 统计页动画 ----------
  function reducedMotion() {
    try {
      return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    } catch (e) { return false; }
  }

  // 数字滚动：从 0 数到目标值（约 0.65 秒，缓出）；减少动态偏好或环境不支持时直接落值。
  function countUp(el, target, decimals) {
    if (!el) return;
    const fmt = (v) => decimals ? v.toFixed(decimals) : String(Math.round(v));
    if (target == null || isNaN(target) || reducedMotion() ||
        typeof requestAnimationFrame !== 'function' || typeof performance === 'undefined') {
      el.textContent = (target == null || isNaN(target)) ? '–' : fmt(target);
      return;
    }
    const dur = 1000;
    const t0 = performance.now();
    const step = (t) => {
      const p = Math.min(1, (t - t0) / dur);
      const e = 1 - Math.pow(1 - p, 3);
      el.textContent = fmt(target * e);
      if (p < 1) requestAnimationFrame(step);
      else el.textContent = fmt(target);
    };
    requestAnimationFrame(step);
  }

  // 进场动画：条形 / 月柱 / 圆环段先归零，下一帧再落到目标值（CSS transition 负责滑动）。
  // 双 rAF 之外再挂一个定时兜底，保证任何环境下最终数值都正确。
  function animateStatsIn() {
    const view = els.viewStats;
    if (!view) return;
    const bars = view.querySelectorAll('.period-bar[data-w]');
    const cols = view.querySelectorAll('.month-bar[data-h]');
    const segs = view.querySelectorAll('.donut-seg[data-dash]');
    const finals = () => {
      bars.forEach((b) => { b.style.width = b.getAttribute('data-w') + '%'; });
      cols.forEach((b) => { b.style.height = b.getAttribute('data-h') + 'px'; });
      segs.forEach((sg) => { sg.style.strokeDasharray = sg.getAttribute('data-dash'); });
    };
    if (reducedMotion()) { finals(); return; }
    bars.forEach((b) => { b.style.width = '0%'; });
    cols.forEach((b) => { b.style.height = '0px'; });
    segs.forEach((sg) => { sg.style.strokeDasharray = '0 ' + sg.getAttribute('data-circ'); });
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(finals));
    }
    setTimeout(finals, 420);
  }

  // ---------- 追番日历热力图（phase 57） ----------
  // GitHub 贡献图式：一年按周排成 52/53 列 × 7 行（第一行是周日），每格一天，
  // 颜色深浅 = 那天看完的集数（按记录的看完日期汇总）。年份只列有记录的年份。
  let heatmapYear = null;   // null = 最近一年
  function renderHeatmap(s) {
    const wrap = $('heatmap');
    if (!wrap) return;
    const years = s.dateYears || [];
    const sel = $('heatmap-year');
    if (!years.length) {
      wrap.innerHTML = '<p class="stats-note">还没有带日期的记录</p>';
      if (sel) sel.innerHTML = '';
      return;
    }
    const target = (heatmapYear && years.indexOf(heatmapYear) !== -1) ? heatmapYear : years[years.length - 1];
    if (sel) {
      const opts = years.map((y) => '<option value="' + y + '"' + (y === target ? ' selected' : '') + '>' + y + ' 年</option>').join('');
      if (sel.innerHTML !== opts) sel.innerHTML = opts;
    }
    const jan1 = new Date(target, 0, 1);
    const startOffset = jan1.getDay();
    const daysInYear = Math.round((new Date(target + 1, 0, 1) - jan1) / 86400000);
    const weeks = Math.ceil((startOffset + daysInYear) / 7);
    let html = '';
    for (let i = 0; i < weeks * 7; i++) {
      const d = new Date(target, 0, 1 - startOffset + i);
      if (d.getFullYear() !== target) { html += '<span class="hm-cell hm-out"></span>'; continue; }
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const eps = (s.perDay && s.perDay[key]) || 0;
      const lv = eps === 0 ? 0 : eps <= 2 ? 1 : eps <= 5 ? 2 : 3;
      html += '<span class="hm-cell lv' + lv + '" data-date="' + key + '" data-eps="' + eps + '" title="' + key + ' · ' + eps + ' 集"></span>';
    }
    wrap.innerHTML = html;
  }

  function renderStats() {
    const s = computeStats(records);
    countUp($('stat-records'), s.records, 0);
    countUp($('stat-episodes'), s.episodes, 0);
    countUp($('stat-rewatch'), s.rewatches, 0);
    countUp($('stat-fav-count'), s.favorites, 0);
    countUp($('stat-likes'), s.likes, 0);
    countUp($('stat-dislikes'), s.dislikes, 0);
    const statMediaEl = $('stat-media');
    if (statMediaEl) statMediaEl.textContent = String(mediaItems.length);
    // 想看只报数量：清单条目不进任何集数/作品统计（v56，用户要求数据不重复统计）
    const statWlEl = $('stat-watchlist');
    if (statWlEl) statWlEl.textContent = String(watchlist.length);
    // 总时长 + 时间跨度（phase 57）
    const durEl = $('stat-duration');
    if (durEl) {
      const hrs = Math.round(s.totalMinutes / 60);
      durEl.textContent = '总时长 ≈ ' + hrs + ' 小时 · ' + Math.round(hrs / 24) + ' 天 · ' + Math.round(hrs / 24 / 30) + ' 个月';
    }
    const spanEl = $('stat-span');
    if (spanEl) {
      spanEl.textContent = s.earliestYear
        ? '从 ' + s.earliestYear + ' 年看到现在，共 ' + (new Date().getFullYear() - s.earliestYear + 1) + ' 年'
        : '';
    }
    renderHeatmap(s);

    const periodKeys = sortPeriods(Object.keys(s.perPeriod));
    const maxP = Math.max(1, ...periodKeys.map((p) => s.perPeriod[p]));
    $('period-stats').innerHTML = periodKeys.map((p) =>
      '<div class="period-row"><span class="period-name">' + esc(p) + '</span>' +
      '<div class="period-bar-wrap"><div class="period-bar" data-w="' + (s.perPeriod[p] / maxP * 100) +
      '" style="width:' + (s.perPeriod[p] / maxP * 100) + '%"></div></div>' +
      '<span class="period-num">' + s.perPeriod[p] + ' 部</span></div>'
    ).join('');

    // 各时期圆环图（与条形同一份数据）：每段一个时期，中心是总记录数，旁边是图例
    const donutEl = $('period-donut');
    const totalP = periodKeys.reduce((sum, p) => sum + s.perPeriod[p], 0);
    if (donutEl) {
      if (!totalP) {
        donutEl.innerHTML = '<p class="stats-note">暂无数据</p>';
      } else {
        const C = 2 * Math.PI * 54;
        const colors = ['#f0762a', '#e8452c', '#f5a623', '#7ec8e3', '#b39ddb', '#81c784', '#f48fb1', '#90a4ae'];
        let acc = 0;
        const segsSvg = periodKeys.map((p, i) => {
          const frac = s.perPeriod[p] / totalP;
          const start = acc;
          acc += frac;
          const dash = (frac * C).toFixed(1) + ' ' + C.toFixed(1);
          return '<circle class="donut-seg" cx="70" cy="70" r="54" fill="none" stroke="' +
            colors[i % colors.length] + '" stroke-width="17" stroke-dasharray="' + dash + '" ' +
            'data-dash="' + dash + '" data-circ="' + C.toFixed(1) + '" ' +
            'stroke-dashoffset="' + (-start * C).toFixed(1) + '" transform="rotate(-90 70 70)"></circle>';
        }).join('');
        const legend = periodKeys.map((p, i) =>
          '<div class="donut-legend-row"><span class="donut-dot" style="background:' +
          colors[i % colors.length] + '"></span><span class="donut-legend-name">' + esc(p) +
          '</span><span class="donut-legend-num">' + s.perPeriod[p] + ' 部</span></div>'
        ).join('');
        donutEl.innerHTML =
          '<svg class="donut-svg" viewBox="0 0 140 140" role="img" aria-label="各时期数量圆环图">' +
          '<circle cx="70" cy="70" r="54" fill="none" stroke="var(--track)" stroke-width="17"></circle>' +
          segsSvg +
          '<text class="donut-center-num" x="70" y="74" text-anchor="middle">' + totalP + '</text>' +
          '<text class="donut-center-label" x="70" y="95" text-anchor="middle">条记录</text></svg>' +
          '<div class="donut-legend">' + legend + '</div>';
      }
    }

    // 月度区间内的全部月份（含 0 的月份），区间由 computeStats 按数据动态算
    const months = [];
    for (let y = s.monthlyFrom; y <= s.monthlyTo; y++) {
      for (let m = 1; m <= 12; m++) months.push(y + '-' + String(m).padStart(2, '0'));
    }
    const maxM = Math.max(1, ...months.map((m) => s.monthly[m] || 0));
    // 日期标签横排显示，且只标每第 6 个月（36 个月全标会挤成一团）；柱子一根不少，悬停有完整月份。
    $('monthly-chart').innerHTML = months.map((m, i) => {
      const c = s.monthly[m] || 0;
      const label = i % 6 === 0 ? m.slice(2) : '';
      const h = Math.max(4, c / maxM * 78);
      return '<div class="month-col" title="' + m + '：' + c + ' 部">' +
        (c ? '<span class="month-count">' + c + '</span>' : '') +
        '<div class="month-bar" data-h="' + h + '" style="height:' + h + 'px"></div>' +
        '<span class="month-label">' + label + '</span></div>';
    }).join('');

    // Top 10 列表行：名次徽章（前三名奖牌色）+ 内容
    const rankLi = (inner, i) =>
      '<li><span class="rank-chip' + (i < 3 ? ' top' + (i + 1) : '') + '">' + (i + 1) + '</span>' +
      '<span class="rank-main">' + inner + '</span></li>';

    $('longest-list').innerHTML = s.longest.map((r, i) => rankLi(
      esc(r.name) + '<span class="eps">' + r.episodes + ' 集</span>' +
      (r.date ? '<span class="when">' + esc(r.date) + ' 看完</span>' : ''), i)
    ).join('');

    // ---- 新增统计区 ----
    const barRows = (rows, max) => rows.map((row) =>
      '<div class="period-row"><span class="period-name">' + esc(row.name) + '</span>' +
      '<div class="period-bar-wrap"><div class="period-bar" data-w="' + (row.value / max * 100) +
      '" style="width:' + (row.value / max * 100) + '%"></div></div>' +
      '<span class="period-num">' + esc(row.num) + '</span></div>'
    ).join('');

    // 首播年代分布（按年代升序）
    const decadeKeys = Object.keys(s.decades).sort();
    const maxD = Math.max(1, ...decadeKeys.map((k) => s.decades[k]));
    $('decade-stats').innerHTML = barRows(
      decadeKeys.map((k) => ({ name: k, value: s.decades[k], num: s.decades[k] + ' 部' })), maxD);
    const decadeNote = $('decade-note');
    if (s.releaseMissing > 0) {
      decadeNote.textContent = '另有 ' + s.releaseMissing + ' 部暂无首播日期，未计入年代分布。';
      decadeNote.classList.remove('hidden');
    } else {
      decadeNote.classList.add('hidden');
    }

    // 首播最早 / 最新 Top 10
    const releaseItem = (r) =>
      esc(r.name) + '<span class="when">首播 ' + esc(r.releaseDate) + '</span>';
    $('earliest-list').innerHTML = s.earliest.map((r, i) => rankLi(releaseItem(r), i)).join('');
    $('latest-list').innerHTML = s.latest.map((r, i) => rankLi(releaseItem(r), i)).join('');

    // 集数区间分布
    const bucketKeys = ['1–6', '7–13', '14–26', '27+'];
    const maxB = Math.max(1, ...bucketKeys.map((k) => s.epsBuckets[k]));
    $('eps-bucket-stats').innerHTML = barRows(
      bucketKeys.map((k) => ({ name: k + ' 集', value: s.epsBuckets[k], num: s.epsBuckets[k] + ' 部' })), maxB);

    // 各时期平均集数
    const avgKeys = sortPeriods(Object.keys(s.perPeriodAvg));
    const maxA = Math.max(1, ...avgKeys.map((k) => s.perPeriodAvg[k].avg));
    $('period-avg-stats').innerHTML = barRows(
      avgKeys.map((k) => ({
        name: k, value: s.perPeriodAvg[k].avg,
        num: s.perPeriodAvg[k].avg + ' 集'
      })), maxA);

    // 最爱首播年份 Top 5
    const maxY = Math.max(1, ...s.topYears.map((t) => t.count));
    $('top-years-stats').innerHTML = barRows(
      s.topYears.map((t) => ({ name: t.year + ' 年', value: t.count, num: t.count + ' 部' })), maxY);

    // 我赞过的番
    $('rating-list').innerHTML = s.likedList.map((r, i) => rankLi(
      esc(r.name) + (r.date ? '<span class="when">' + esc(r.date) + ' 看完</span>' : ''), i)
    ).join('');
    $('rating-empty').classList.toggle('hidden', s.likes > 0);

    // 标签排行 Top 15
    const maxT = Math.max(1, ...s.tagCounts.map((t) => t.count));
    $('tag-stats').innerHTML = barRows(
      s.tagCounts.map((t) => ({ name: t.tag, value: t.count, num: t.count + ' 部' })), maxT);
    $('tag-stats-empty').classList.toggle('hidden', s.tagCounts.length > 0);

    // 最长情系列 Top 10（一个系列算一部作品，按系列里的条数排）
    $('series-top-list').innerHTML = s.seriesTop.map((x, i) => rankLi(
      esc(x.name) + '<span class="eps">' + x.count + ' 部</span>' +
      '<span class="when">共 ' + x.episodes + ' 集</span>', i)
    ).join('');
    $('series-top-empty').classList.toggle('hidden', s.seriesTop.length > 0);

    // 系列总集数 Top 10（所有系列参与，按整个系列集数合计排）
    $('series-eps-list').innerHTML = s.seriesEpsTop.map((x, i) => rankLi(
      esc(x.name) + '<span class="eps">' + x.episodes + ' 集</span>' +
      '<span class="when">' + x.count + ' 部</span>', i)
    ).join('');
    $('series-eps-empty').classList.toggle('hidden', s.seriesEpsTop.length > 0);

    // 年度报告的时期下拉：全部 + 数据里出现过的时期（保持已选中的值）
    const curPoster = els.posterPeriod.value;
    const posterPeriods = sortPeriods([...new Set(records.map((r) => r.status).filter(Boolean))]);
    els.posterPeriod.innerHTML = '<option value="all">全部</option>' + posterPeriods.map((p) =>
      '<option value="' + esc(p) + '">' + esc(p) + '</option>').join('');
    if (curPoster && (curPoster === 'all' || posterPeriods.indexOf(curPoster) !== -1)) {
      els.posterPeriod.value = curPoster;
    }

    // 全部内容就位后播一次进场动画（条形 / 月柱 / 圆环滑动到位）
    animateStatsIn();
  }

  // ---------- 新增 / 编辑 / 删除 ----------
  // 预设标签（弹窗里点选，也可以在输入框里自由填写）
  const PRESET_TAGS = ['异世界', '转生', '治愈', '致郁', '悬疑', '推理', '热血', '战斗',
    '恋爱', '日常', '搞笑', '科幻', '机甲', '魔法', '校园', '青春', '音乐', '游戏',
    '冒险', '奇幻', '恐怖', '美食', '运动', '历史'];

  // 标签输入框的解析：逗号 / 顿号 / 空格分隔，去空、去重
  function parseTags(text) {
    const seen = new Set();
    String(text || '').split(/[,，、\s]+/).forEach((t) => {
      const tag = t.trim();
      if (tag) seen.add(tag);
    });
    return [...seen];
  }

  // 预设标签 chips：按输入框里已有的标签点亮；点一下切换加/删，并同步回输入框
  function renderTagPresets() {
    const current = parseTags(els.fTags.value);
    els.tagPresets.innerHTML = PRESET_TAGS.map((t) =>
      '<button type="button" class="preset-chip' + (current.indexOf(t) !== -1 ? ' active' : '') +
      '" data-preset="' + esc(t) + '">' + esc(t) + '</button>'
    ).join('');
    els.tagPresets.querySelectorAll('[data-preset]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const t = chip.getAttribute('data-preset');
        const list = parseTags(els.fTags.value);
        const i = list.indexOf(t);
        if (i === -1) list.push(t); else list.splice(i, 1);
        els.fTags.value = list.join('，');
        renderTagPresets();
      });
    });
  }
  els.fTags.addEventListener('input', renderTagPresets);

  // 系列输入框的候选：已有记录里出现过的全部系列名（去重、排序）
  function refreshSeriesSuggestions() {
    const names = [...new Set(records.map((r) => String(r.series || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh'));
    els.seriesSuggestions.innerHTML = names.map((n) => '<option value="' + esc(n) + '"></option>').join('');
  }
  // 片名定下来后，若系列还空着就按基底自动匹配一个（匹配规则见 suggestSeriesFor）；
  // 只是预填，用户随时可以改掉或清空。
  function autoFillSeriesField() {
    if (els.fSeries.value.trim()) return;
    const s = suggestSeriesFor(els.fName.value, records, editingId);
    if (s) els.fSeries.value = s;
  }
  els.fName.addEventListener('change', autoFillSeriesField);

  // 观看次数自动预填（仅新增时）：片名的完整标题键与已有记录相同（同一部又看了一遍）
  // 就预填「已有最大次数 +1」；新季度标题不同，不算重看，仍是 1。
  // 用户手动改过这个框之后就不再覆盖（记下自动填过的值，框里还是它才继续自动填）。
  let watchNoAutoValue = null;
  function autoFillWatchNoField() {
    if (editingId) return;
    const cur = els.fWatchNo.value.trim();
    if (cur !== '' && String(watchNoAutoValue) !== cur) return;
    const next = nextWatchNoFor(els.fName.value);
    watchNoAutoValue = next;
    els.fWatchNo.value = next;
    els.fRewatch.checked = next >= 2;
  }
  els.fName.addEventListener('change', autoFillWatchNoField);
  // 「这是二刷」勾选框与观看次数互相联动：保存时以观看次数为准（rewatch = watchNo ≥ 2）
  els.fRewatch.addEventListener('change', () => {
    const v = parseInt(els.fWatchNo.value, 10);
    if (els.fRewatch.checked) {
      if (isNaN(v) || v < 2) els.fWatchNo.value = 2;
    } else if (!isNaN(v) && v >= 2) {
      els.fWatchNo.value = 1;
    }
    watchNoAutoValue = null;   // 手动联动过就不再自动覆盖
  });
  els.fWatchNo.addEventListener('input', () => {
    const v = parseInt(els.fWatchNo.value, 10);
    if (!isNaN(v)) els.fRewatch.checked = v >= 2;
  });

  // 第二个参数 prefillName：从想看清单点「看完了」进来时预填片名
  function openDialog(id, prefillName) {
    if (!canEditLocal()) { showNotice('🔒 先选一种登录方式（Google 登录或游客登录）才能新增或修改记录。'); return; }
    editingId = id || null;
    const r = id ? records.find((x) => x.id === id) : null;
    els.dialogTitle.textContent = r ? '编辑记录' : '记一部';
    els.fName.value = r ? r.name : (prefillName || '');
    els.fEpisodes.value = r && r.episodes != null ? r.episodes : '';
    els.fDate.value = r && r.date ? r.date : '';
    const wantStatus = r ? r.status : String(new Date().getFullYear());
    if (![...els.fStatus.options].some((o) => o.value === wantStatus)) {
      els.fStatus.add(new Option(wantStatus, wantStatus));
    }
    els.fStatus.value = wantStatus;
    els.fRewatch.checked = r ? !!r.rewatch : false;
    els.fWatchNo.value = r ? watchNoOf(r) : 1;
    watchNoAutoValue = r ? null : 1;
    els.fFavorite.checked = r ? !!r.favorite : false;
    els.fUnfinished.checked = r ? !!r.unfinished : false;
    els.fSeries.value = r ? (r.series || '') : '';
    refreshSeriesSuggestions();
    if (!r && prefillName) { autoFillSeriesField(); autoFillWatchNoField(); }
    setFormVerdict(r && r.verdict ? r.verdict : '');
    els.fTags.value = r && r.tags ? r.tags.join('，') : '';
    renderTagPresets();
    els.fNote.value = r ? (r.note || '') : '';
    els.fSummary.value = r ? (r.summary || '') : '';
    els.fCover.value = r ? (r.coverUrl || '') : '';
    els.fRelease.value = r && r.releaseDate ? r.releaseDate : '';
    els.btnDelete.classList.toggle('hidden', !r);
    els.dialog.showModal();
  }
  els.btnAdd.addEventListener('click', () => openDialog(null));
  els.btnCancel.addEventListener('click', () => { pendingWatchlistId = null; els.dialog.close(); });
  // 弹窗以任何方式关掉（Esc 等）而没保存成功时，清掉「看完了」待移除标记，
  // 避免下一次无关的新增把想看条目误删（保存成功路径里会先一步把标记消费掉）。
  els.dialog.addEventListener('close', () => { pendingWatchlistId = null; });
  // 从详情里点「编辑」打开的弹窗关掉后，把详情内容刷新成最新数据（删掉则自动关）
  els.dialog.addEventListener('close', () => {
    if (detailCtx && detailCtx.type === 'record') renderDetail();
  });

  function formData() {
    const eps = els.fEpisodes.value === '' ? null : parseInt(els.fEpisodes.value, 10);
    const verdict = formVerdict;
    // 观看次数：框里无效时按二刷勾选兜底；rewatch 始终与 watchNo ≥ 2 同步保存
    let watchNo = parseInt(els.fWatchNo.value, 10);
    if (isNaN(watchNo) || watchNo < 1) watchNo = els.fRewatch.checked ? 2 : 1;
    if (watchNo > 99) watchNo = 99;
    return {
      name: els.fName.value.trim(),
      episodes: isNaN(eps) ? null : eps,
      date: els.fDate.value || null,
      status: els.fStatus.value,
      rewatch: watchNo >= 2,
      watchNo: watchNo,
      favorite: els.fFavorite.checked,
      unfinished: els.fUnfinished.checked,
      series: els.fSeries.value.trim(),
      verdict: verdict,
      tags: parseTags(els.fTags.value),
      note: els.fNote.value.trim(),
      summary: els.fSummary.value.trim(),
      coverUrl: els.fCover.value.trim() || null,
      releaseDate: els.fRelease.value || null
    };
  }

  // 规范化标题键（phase 41 防重复）：NFKC 统一全半角、转小写、去空格与标点
  function normTitleKey(name, series) {
    const norm = (s) => String(s || '').normalize('NFKC').toLowerCase()
      .replace(/[\s\p{P}\p{S}]+/gu, '');
    return norm(name) + '|' + norm(series);
  }
  els.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEditLocal()) {
      showNotice('🔒 先选一种登录方式（Google 登录或游客登录）才能保存修改。');
      if (els.dialog.open) els.dialog.close();
      return;
    }
    const data = formData();
    if (!data.name) return;
    if (!editingId) {
      // 防重复（phase 41）：规范化标题+系列已存在时先确认，避免同名两条越攒越多
      const key = normTitleKey(data.name, data.series);
      const dup = records.find((r) => normTitleKey(r.name, r.series) === key);
      if (dup && !confirm('《' + dup.name + '》已经记过了。再记一条会变成两条，确定要保留两条吗？')) return;
    }
    try {
      if (editingId) {
        if (ownerDirect()) {
          await db.collection('records').doc(editingId).set(data);
        } else {
          // 本地先行：修改折进待传队列，界面立刻生效，等主人上传
          queueUpdate(editingId, data);
          applyLocalChange();
          showNotice('💾 已存到本机；上传云端需本人登录并点同意。');
        }
      } else {
        // 新增：主人直写场合先试直接存云端，8 秒没存上（网络太差）就转本地；
        // 其余场合（游客/普通账号/离线/队列里有攒着的修改）直接存本地排队。
        let saved = false;
        if (ownerDirect()) {
          try {
            await Promise.race([
              db.collection('records').add(data),
              new Promise((_, reject) => setTimeout(() => reject(new Error('fanju-offline')), 8000))
            ]);
            saved = true;
          } catch (err) {
            if (!err || err.message !== 'fanju-offline') throw err;
          }
        }
        if (!saved) {
          queueOp({ op: 'create', tempId: 'local-' + Date.now(), data });
          pendingWatchlistId = null;   // 想看条目等上传成功时由 flushPendingOps 按名同步移除
          await syncWatchlistOnRecordCreate(data.name, null);   // 本地也立刻把匹配的想看条目移出
          applyLocalChange();
          showNotice('💾 已存到本机；本人登录后经你同意才会上传云端。');
        } else {
          // 从想看清单「看完了」进来的：新记录保存成功后，把那条想看条目自动移除
          let fromWlId = null;
          if (pendingWatchlistId) {
            fromWlId = pendingWatchlistId;
            pendingWatchlistId = null;
            try { await db.collection('watchlist').doc(fromWlId).delete(); } catch (e) { /* 移除失败不影响保存结果 */ }
          }
          // 全局同步：手动新增的番若在想看清单里有匹配条目，一并移除（那条已在上面处理则跳过）
          await syncWatchlistOnRecordCreate(data.name, fromWlId);
        }
      }
      els.dialog.close();
    } catch (err) {
      alert('保存失败：' + err.message);
    }
  });

  if (els.fLike) els.fLike.addEventListener('click', () =>
    setFormVerdict(formVerdict === 'like' ? '' : 'like'));
  if (els.fDislike) els.fDislike.addEventListener('click', () =>
    setFormVerdict(formVerdict === 'dislike' ? '' : 'dislike'));
  els.btnDelete.addEventListener('click', async () => {
    if (!canEditLocal()) { showNotice('🔒 先选一种登录方式（Google 登录或游客登录）才能删除记录。'); return; }
    if (!editingId) return;
    const r = records.find((x) => x.id === editingId);
    if (!confirm('删除《' + (r ? r.name : '') + '》这条记录？')) return;
    try {
      await deleteRecordSmart(editingId);
      els.dialog.close();
    } catch (err) {
      alert('删除失败：' + err.message);
    }
  });

  // ---------- 导入种子数据 ----------
  els.btnSeed.addEventListener('click', async () => {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能导入数据（只有本人账号可以编辑）。'); return; }
    if (!db) return;
    els.btnSeed.disabled = true;
    els.btnSeed.textContent = '导入中…';
    try {
      const batch = db.batch();
      SEED_RECORDS.forEach((r) => {
        batch.set(db.collection('records').doc(), {
          name: r.name, episodes: r.episodes, date: r.date, status: r.status, rewatch: r.rewatch,
          watchNo: r.watchNo != null ? r.watchNo : (r.rewatch ? 2 : 1),
          favorite: !!r.favorite, unfinished: !!r.unfinished, series: r.series || '',
          verdict: r.verdict === 'like' || r.verdict === 'dislike' ? r.verdict : '',
          tags: Array.isArray(r.tags) ? r.tags : [],
          note: r.note || '', summary: r.summary || '',
          coverUrl: r.coverUrl || null, releaseDate: r.releaseDate || null
        });
      });
      await batch.commit();
      // onSnapshot 会自动刷新界面
    } catch (err) {
      alert('导入失败：' + err.message);
      els.btnSeed.disabled = false;
      els.btnSeed.textContent = '导入初始数据（364 条）';
    }
  });

  // ---------- 应用补全数据（enrich.json） ----------
  // ---------- 自托管封面（covers.json） ----------
  // 部署时若同目录存在 covers.json（{base, ids}：base 是自托管封面站的根地址，
  // ids 是已下载到那边的 Bangumi 条目 id 列表），渲染封面时把 lain.bgm.tv 的
  // 原始地址换成自托管地址（base + 条目 id + '.jpg'）——Bangumi 图床哪天没了，
  // 清单里的封面照样显示。这是纯渲染期解析：数据文件与云端记录里的 coverUrl
  // 永远保持 Bangumi 原始地址，不做任何数据迁移。清单还没加载到、条目不在
  // 清单里、或地址不是 Bangumi 封面时，一律用原地址，不会出现坏图状态。
  let coversManifest = null;   // {base: string, ids: Set<string>}
  // 从 Bangumi 封面 URL 里取条目 id：文件名形如「220445_js4r6.jpg」，
  // 下划线前的数字段就是条目 id。非 Bangumi 地址返回 null。
  function bgmSubjectId(url) {
    const s = String(url || '');
    if (s.indexOf('lain.bgm.tv') === -1) return null;
    const m = s.match(/\/(\d+)_[^\/]+\.[a-zA-Z0-9]+(?:[?#].*)?$/);
    return m ? m[1] : null;
  }
  function coverSrc(url) {
    if (!url || !coversManifest) return url;
    const id = bgmSubjectId(url);
    if (id && coversManifest.ids.has(id)) return coversManifest.base + id + '.jpg';
    return url;
  }
  async function probeCovers() {
    try {
      const resp = await fetch('./covers.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || !data.base || !Array.isArray(data.ids)) return;
      coversManifest = {
        base: String(data.base),
        ids: new Set(data.ids.map((x) => String(x)))
      };
      renderAll();   // 清单到位后重渲染一次，封面切到自托管地址
    } catch (e) { /* 没有清单就继续用 Bangumi 原地址 */ }
  }

  // ---------- 代表台词（quotes.json，phase 57） ----------
  // 同目录 quotes.json：{ 片名或系列名: "一句经典台词" }。只收录确定无误的
  // 短句，查不到就留空——主页彩蛋卡与那年今天列表没台词时只显示番名。
  let quotesData = {};
  function quoteFor(r) {
    if (!r) return '';
    return quotesData[r.name] || quotesData[r.series] || '';
  }
  async function probeQuotes() {
    try {
      const resp = await fetch('./quotes.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) return;
      quotesData = data;
      renderHomeOnThisDay();
      if (state.view === 'onthisday') renderOnThisDay();
    } catch (e) { /* 没有台词文件就静默 */ }
  }

  // 部署时若同目录存在 enrich.json（条目 {name, status, episodes, coverUrl, note?}），
  // 本人登录后显示「应用补全数据」按钮：按 片名+时期 匹配记录，只填补当前为空的字段。
  // 文件不存在（404）时按钮保持隐藏，不打扰用户。
  let enrichData = null;
  let enrichAutoDone = false;   // 本次登录是否已自动补全过（每次重新登录重置）

  async function probeEnrich() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./enrich.json', { cache: 'no-store' });
      if (!resp.ok) { els.btnEnrich.classList.add('hidden'); return; }
      const data = await resp.json();
      enrichData = Array.isArray(data) ? data : (data && data.records) || [];
      // 只有本人本人能看到并使用这个按钮；其他登录用户与访客保持隐藏
      if (canEdit()) els.btnEnrich.classList.remove('hidden');
      maybeAutoEnrich();
    } catch (e) {
      els.btnEnrich.classList.add('hidden');
    }
  }

  // 是否含日文假名（平假名 / 片假名）——用来识别日文文本
  function hasKana(s) {
    return /[぀-ヿ]/.test(String(s || ''));
  }

  // 把 enrichData 里有、而记录里还空着的字段填上；返回实际更新的记录数。
  async function applyEnrichData() {
    const batch = db.batch();
    let updated = 0;
    enrichData.forEach((e) => {
      if (!e || !e.name) return;
      const r = records.find((x) => x.name === e.name && x.status === e.status);
      if (!r || !r.id) return;
      const updates = {};
      if (e.episodes != null && r.episodes == null) updates.episodes = e.episodes;
      if (e.duration != null && r.duration == null) updates.duration = e.duration;
      if (e.coverUrl && !r.coverUrl) updates.coverUrl = e.coverUrl;
      if (e.note && !(r.note && String(r.note).trim())) updates.note = e.note;
      if (e.releaseDate && !r.releaseDate) updates.releaseDate = e.releaseDate;
      // 没看完标记只在记录里还没有这个字段（undefined）时才填——
      // 主人之后手动改过（哪怕是改回 false）就不再覆盖。目前只有出包王女条目带这个标记。
      if (e.unfinished === true && r.unfinished === undefined) updates.unfinished = true;
      // 系列同样只填空：记录系列为空、补全条目带了系列名时才填
      if (e.series && !(r.series && String(r.series).trim())) updates.series = e.series;
      // 标签同样只填空：记录还没有任何标签、而补全条目带了标签数组时才填
      if (Array.isArray(e.tags) && e.tags.length && !(Array.isArray(r.tags) && r.tags.length)) {
        updates.tags = e.tags.slice();
      }
      // 简介：一般只填空；但记录里存的是日文简介（含假名）、而补全条目给的
      // 是中文简介（不含假名）时破例覆盖——补全数据中文化后，把早先按原文
      // 填进去的日文简介换成中文。换完的简介不再含假名，天然幂等。
      if (e.summary) {
        const curSummary = r.summary && String(r.summary).trim();
        if (!curSummary) updates.summary = e.summary;
        else if (hasKana(curSummary) && !hasKana(e.summary)) updates.summary = e.summary;
      }
      if (Object.keys(updates).length) {
        batch.update(db.collection('records').doc(r.id), updates);
        updated++;
      }
    });
    if (updated > 0) await batch.commit();
    return updated;
  }

  // 本人登录后自动补全一次：enrich.json 已取到、记录已加载、且本次登录还没跑过时触发。
  // 静默执行；真有更新才在提示条里说一声。非主人永远不会走到这里（canEdit 为假）。
  function maybeAutoEnrich() {
    if (enrichAutoDone || !canEdit() || !db || !enrichData || !records.length) return;
    enrichAutoDone = true;
    applyEnrichData().then((updated) => {
      if (updated > 0) {
        showNotice('✅ 已自动补全 ' + updated + ' 条记录（只填补了原本为空的集数 / 封面 / 备注 / 发布时间 / 系列等字段）。');
      }
    }).catch(() => { /* 自动补全失败就静默，手动按钮还在 */ });
  }

  els.btnEnrich.addEventListener('click', async () => {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能应用补全数据（只有本人账号可以编辑）。'); return; }
    if (!db || !enrichData) return;
    els.btnEnrich.disabled = true;
    els.btnEnrich.textContent = '补全中…';
    try {
      const updated = await applyEnrichData();
      showNotice('✅ 补全完成：共更新 ' + updated + ' 条记录（只填补了原本为空的集数 / 封面 / 备注 / 发布时间 / 系列等字段）。');
    } catch (err) {
      alert('应用补全数据失败：' + err.message);
    } finally {
      els.btnEnrich.disabled = false;
      els.btnEnrich.textContent = '应用补全数据';
    }
  });

  // ---------- 按 Bangumi 官方名改名（renames.json） ----------
  // 部署时若同目录存在 renames.json（条目 {oldName, newName, oldSeries, newSeries}），
  // 本人登录后自动跑一次：片名与 oldName 完全一致的记录，片名改成 newName、系列改成
  // newSeries。查找表在跑之前按「原始片名」一次性建好，单趟扫完已加载记录，
  // 所以改名不会链式传递（新名恰好是另一条 oldName 时也不会被二次改名）。
  // 改完再登录时已无记录能对上 oldName，天然幂等（第二次跑更新 0 条）。
  // 文件不存在 / 为空就静默跳过；非主人（canEdit 为假）永远不会走到写入。
  let renamesData = null;
  let renamesAutoDone = false;   // 本次登录是否已自动改名过（每次重新登录重置）

  async function probeRenames() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./renames.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      renamesData = Array.isArray(data) ? data : [];
      maybeAutoRenames();
    } catch (e) { /* 没有改名文件就跳过 */ }
  }

  // 把 renamesData 应用到已加载记录上；返回实际改名的记录数。
  async function applyRenamesData() {
    // 先按原始片名建好查找表，再单趟扫描——扫描中途不回头，杜绝链式改名。
    const byOldName = new Map();
    renamesData.forEach((e) => {
      if (e && e.oldName && e.newName && !byOldName.has(e.oldName)) byOldName.set(e.oldName, e);
    });
    if (!byOldName.size) return 0;
    const batch = db.batch();
    let updated = 0;
    records.forEach((r) => {
      if (!r || !r.id) return;
      const e = byOldName.get(r.name);
      if (!e) return;
      // 只写真正会变的内容：映射里有「新名与旧名相同、只改系列」的条目，
      // 记录已处于目标状态时再写一次就不是改名、还会每次登录都弹提示。
      // 跳过无变化的记录，第二次登录起自然写 0 条（幂等）。
      const updates = {};
      if (e.newName !== r.name) updates.name = e.newName;
      if (e.newSeries && e.newSeries !== r.series) updates.series = e.newSeries;
      if (!Object.keys(updates).length) return;
      batch.update(db.collection('records').doc(r.id), updates);
      updated++;
    });
    if (updated > 0) await batch.commit();
    return updated;
  }

  // 本人登录后自动改名一次：renames.json 已取到、记录已加载、且本次登录还没跑过时触发。
  function maybeAutoRenames() {
    if (renamesAutoDone || !canEdit() || !db || !renamesData || !records.length) return;
    renamesAutoDone = true;
    applyRenamesData().then((updated) => {
      if (updated > 0) {
        showNotice('✅ 已按 Bangumi 官方名更新 ' + updated + ' 条记录。');
      }
    }).catch(() => { /* 自动改名失败就静默 */ });
  }

  // ---------- 一次性数据清理（cleanup.json，phase 41） ----------
  // 按用户提供的原始表格核对出的清理包：deleteIds 删除真重复记录（同名同集数、
  // 信息更全的一条已保留），updates 给二刷记录补 watchNo。仅本人登录后自动
  // 跑一次；删的 id 不在了、watchNo 已有值就跳过，天然幂等。
  let cleanupData = null;
  let cleanupAutoDone = false;
  async function probeCleanup() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./cleanup.json', { cache: 'no-store' });
      if (!resp.ok) return;
      cleanupData = await resp.json();
      maybeAutoCleanup();
    } catch (e) { /* 没有清理包就跳过 */ }
  }
  async function applyCleanupData() {
    const batch = db.batch();
    let changed = 0;
    const del = new Set((cleanupData && cleanupData.deleteIds) || []);
    records.forEach((r) => {
      if (r && r.id && del.has(r.id)) {
        batch.delete(db.collection('records').doc(r.id));
        changed++;
      }
    });
    ((cleanupData && cleanupData.updates) || []).forEach((u) => {
      if (!u || !u.id) return;
      const r = records.find((x) => x.id === u.id);
      if (!r) return;
      const upd = {};
      if (u.watchNo != null && Number(r.watchNo) !== Number(u.watchNo)) upd.watchNo = u.watchNo;
      // 看完日期修正（phase 57：《伪恋》按用户确认改为 2018 年）
      if (u.date && (r.date || '') !== u.date) upd.date = u.date;
      // v60：按 id 修正片名/首播（如 13 集的《【我推的孩子】》实为第二季）
      if (u.name && r.name !== u.name) upd.name = u.name;
      if (u.releaseDate && (r.releaseDate || '') !== u.releaseDate) upd.releaseDate = u.releaseDate;
      // v61：时期修正（如重复清理后保留的那条要回到补录应有的时期/无日期）
      if (u.status && r.status !== u.status) upd.status = u.status;
      if (Array.isArray(u.tags) && JSON.stringify(r.tags || []) !== JSON.stringify(u.tags)) upd.tags = u.tags;
      if (Object.keys(upd).length) {
        batch.update(db.collection('records').doc(u.id), upd);
        changed++;
      }
    });
    if (changed > 0) await batch.commit();
    return changed;
  }
  function maybeAutoCleanup() {
    if (cleanupAutoDone || !canEdit() || !db || !cleanupData || !records.length) return;
    cleanupAutoDone = true;
    applyCleanupData().then((changed) => {
      if (changed > 0) showNotice('✅ 已按原始表格清理 ' + changed + ' 处重复/标记。');
    }).catch(() => { /* 自动清理失败就静默 */ });
  }

  // ---------- 批量补录（imports.json） ----------
  // 部署时若同目录存在 imports.json（条目 {name, watchedName, episodes, releaseDate,
  // coverUrl, summary, series, tags, status, date}），本人登录后自动跑一次：
  // 清单里还没有同名记录的条目，逐条建为正式记录（时期 / 看完日期按条目自带
  // 值——本批是「2019~2023 + 不填日期」的早期续作补录），并给对应的续集条目
  // 写 watched 标记，让它们从「续集待看」里消失；顺带走一遍想看同步。
  // 已有同名记录就跳过，天然幂等；非主人永远不会走到写入。
  let importsData = null;
  let importsAutoDone = false;   // 本次登录是否已自动补录过（每次重新登录重置）

  async function probeImports() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./imports.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      importsData = Array.isArray(data) ? data : [];
      maybeAutoImports();
    } catch (e) { /* 没有补录文件就跳过 */ }
  }

  // 把 importsData 应用到云端；返回实际新建的记录数。
  async function applyImportsData() {
    // v61：清单内先按名去重；每条走幂等建记录（云端现查 + 确定性 id），
    // 中途关软件/刷新后下次登录续跑，已建的不重建、没建的接着建。
    const seenNames = new Set();
    const todo = (importsData || []).filter((e) => {
      if (!e || !e.name || seenNames.has(e.name)) return false;
      seenNames.add(e.name);
      return true;
    });
    let added = 0;
    for (const e of todo) {
      const created = await createRecordIdempotent({
        name: e.name,
        episodes: e.episodes != null ? e.episodes : null,
        date: e.date || '',
        status: e.status || '2019~2023',
        rewatch: false,
        watchNo: 1,
        favorite: false,
        unfinished: false,
        series: e.series || '',
        verdict: '',
        tags: Array.isArray(e.tags) ? e.tags : [],
        note: '',
        summary: e.summary || '',
        coverUrl: e.coverUrl || null,
        releaseDate: e.releaseDate || null
      }, 'imp-');
      if (created) added++;
      if (e.watchedName) {
        await db.collection('sequel_marks').doc(sequelMarkId(e.watchedName, e.name))
          .set({ action: 'watched', ts: visitTimestamp() });
      }
      await syncWatchlistOnRecordCreate(e.name);
    }
    return added;
  }

  // 本人登录后自动补录一次：imports.json 已取到、记录已加载、且本次登录还没跑过时触发。
  function maybeAutoImports() {
    if (importsAutoDone || !canEdit() || !db || !importsData || !records.length) return;
    importsAutoDone = true;
    applyImportsData().then((added) => {
      if (added > 0) {
        showNotice('✅ 已补录 ' + added + ' 部缺失的中间季，归入各自系列（未填看完日期）。');
      }
    }).catch(() => { /* 自动补录失败就静默，下次登录再试 */ });
  }

  // ---------- 导出 Excel ----------
  // 按用户原始表格的格式导出当前 records：第一张「综合」放全部记录，
  // 其余每个时期一张工作表（按时期先后排序）。列为 名称 | 集数 | 看完时间 | 备注 | 评分 | 标签。
  // 导出只对主人开放。用本地 vendored 的 SheetJS 生成真正的 .xlsx。
  function exportRows(list) {
    const sorted = list.slice().sort((a, b) => {
      if (!a.date && !b.date) return 0;      // 都无日期：保持原有顺序（稳定排序）
      if (!a.date) return 1;                 // 无日期排在有日期之后
      if (!b.date) return -1;
      return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
    });
    const rows = [['名称', '集数', '看完时间', '备注', '赞/踩', '标签']];
    sorted.forEach((r) => {
      // 与用户原始表格的约定一致：重看的记录在名称格里、片名下面单独一行写「二刷 / 三刷…」
      const wn = watchNoOf(r);
      rows.push([
        wn >= 2 ? r.name + '\n' + watchBadgeText(wn) : r.name,
        r.episodes != null ? r.episodes : '',
        r.date || '',
        r.note || '',
        r.verdict === 'like' ? '赞' : (r.verdict === 'dislike' ? '踩' : ''),
        (r.tags || []).join('、')
      ]);
    });
    return rows;
  }

  function buildExportWorkbook() {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(exportRows(records)), '综合');
    const periods = sortPeriods([...new Set(records.map((r) => r.status).filter(Boolean))]);
    periods.forEach((p) => {
      const ws = XLSX.utils.aoa_to_sheet(exportRows(records.filter((r) => r.status === p)));
      XLSX.utils.book_append_sheet(wb, ws, p);
    });
    return wb;
  }

  // 导出只对主人开放（按钮对其他人隐藏，这里再拦一道）；工具栏与主页按钮共用同一逻辑。
  // 本地预览模式没有账号概念，按主人处理，方便离线自查。
  // SheetJS（xlsx，约 951KB）不进首屏：第一次点导出时才动态加载，加载过就不再重复加载。
  let xlsxLoading = null;
  function loadXLSX() {
    if (typeof XLSX !== 'undefined') return Promise.resolve();
    if (xlsxLoading) return xlsxLoading;
    xlsxLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'xlsx.full.min.js';
      s.onload = () => resolve();
      s.onerror = () => { xlsxLoading = null; reject(new Error('导出组件加载失败')); };
      document.head.appendChild(s);
    });
    return xlsxLoading;
  }
  async function doExport() {
    if (!isPlaceholder && !isOwner()) {
      showNotice('🔒 导出 Excel 只有本人账号可以使用（只读浏览不可导出）。');
      return;
    }
    if (!records.length) { alert('现在还没有可导出的记录。'); return; }
    try {
      await loadXLSX();
    } catch (e) {
      alert('导出组件加载失败，请检查网络后重试。');
      return;
    }
    XLSX.writeFile(buildExportWorkbook(), '番剧录-导出.xlsx');
  }
  els.btnExport.addEventListener('click', doExport);
  if (els.btnExportHome) els.btnExportHome.addEventListener('click', doExport);

  // ---------- 想看清单（watchlist 集合） ----------
  // 结构：{name, note, coverUrl, releaseDate, summary, createdAt}——封面 / 首播 /
  // 简介只在从导视或续集条目加入时带上，手动输入的条目没有。所有人可读（规则 allow read），
  // 只有本人能新增 / 删除 / 点「看完了」。集合或规则还没上线时，
  // 监听会报错 → 标记不可用并显示空清单，绝不弄坏其他功能。
  function sortWatchlist() {
    const tsVal = (w) => {
      const t = w.createdAt;
      if (!t) return 0;
      if (typeof t === 'string') return Date.parse(t) || 0;
      if (typeof t.seconds === 'number') return t.seconds * 1000;
      if (typeof t.toDate === 'function') { try { return t.toDate().getTime(); } catch (e) { return 0; } }
      return 0;
    };
    watchlist.sort((a, b) => tsVal(b) - tsVal(a));   // 新加的在前
  }

  // 想看匹配（导视 / 续集的「想看」开关状态、以及记录新增后的自动同步共用一套规则）：
  // 完整标题归一后相同 → 命中；或者想看条目的标题本身是「裸标题」（没有季度 / 部分后缀，
  // 归一基底与归一全名相同）且它的基底与目标标题的基底相同 → 也算命中
  // （想看里记了总称《某番》，后来把《某番 第二季》记成看过，就算这份想看达成了）。
  // 完整命中优先于基底命中；excludeId 跳过指定条目（「看完了」流程自己处理的那条）。
  function findWatchlistMatch(name, excludeId) {
    const full = fullKeyOf(name);
    if (!full) return null;
    const base = baseLooseKeyOf(name);
    let baseHit = null;
    for (let i = 0; i < watchlist.length; i++) {
      const w = watchlist[i];
      if (!w || w.id === excludeId) continue;
      if (fullKeyOf(w.name) === full) return w;
      if (!baseHit && baseLooseKeyOf(w.name) === fullKeyOf(w.name) &&
          baseLooseKeyOf(w.name) === base) {
        baseHit = w;
      }
    }
    return baseHit;
  }

  // 想看开关（导视与续集待看共用）：不在清单里 → 加入（带上封面 / 首播日期）；
  // 已在清单里 → 点一下移出。仅主人可用；写完顺手刷新导视与续集两页的开关状态。
  async function toggleWatchlistByName(name, extra) {
    if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能修改想看清单（只有本人账号可以编辑）。'); return; }
    if (!db || !name) return;
    const hit = findWatchlistMatch(name);
    if (!ownerDirect()) {
      // 本地先行（软件版离线/未登录、或队列里有攒着的修改）：先落本地排队
      if (hit) {
        await deleteWatchlistSmart(hit.id);
        showNotice('已把《' + name + '》移出想看清单（本机）。');
      } else {
        queueOp({ op: 'wl-add', tempId: 'local-wl-' + Date.now(), data: {
          name: name,
          note: '',
          coverUrl: (extra && extra.coverUrl) || null,
          releaseDate: (extra && extra.releaseDate) || null,
          summary: (extra && extra.summary) || '',
          createdAt: visitTimestamp()
        } });
        applyLocalWatchlistChange();
        showNotice('✅ 已把《' + esc(name) + '》加入想看清单（本机）。');
      }
      renderSequels();
      renderSeasons();
      return;
    }
    try {
      if (hit) {
        await db.collection('watchlist').doc(hit.id).delete();
        showNotice('已把《' + name + '》移出想看清单。');
      } else {
        await db.collection('watchlist').add({
          name: name,
          note: '',
          coverUrl: (extra && extra.coverUrl) || null,
          releaseDate: (extra && extra.releaseDate) || null,
          summary: (extra && extra.summary) || '',
          createdAt: visitTimestamp()
        });
        showNotice('✅ 已把《' + esc(name) + '》加入想看清单。');
      }
    } catch (err) {
      alert('操作想看清单失败：' + err.message);
    }
    renderSequels();
    renderSeasons();
  }

  // 记录新增后的想看同步：无论从哪个入口记了一部（手动新增 / 续集导入 / 导视导入 /
  // 想看页「看完了」），想看清单里有匹配条目就静默移除——看完的番不该还躺在想看里。
  // 仅主人会走到写入；同步失败不影响记录本身的保存结果。
  async function syncWatchlistOnRecordCreate(name, excludeId) {
    if (!db) return;
    const hit = findWatchlistMatch(name, excludeId);
    if (!hit) return;
    if (String(hit.id).indexOf('local-') === 0) {
      // 匹配到的是本地还没上传的想看条目：直接撤掉它的 wl-add 操作
      savePendingOps(loadPendingOps().filter((o) => o.tempId !== hit.id));
      applyLocalWatchlistChange();
      return;
    }
    if (canEdit()) {
      try { await db.collection('watchlist').doc(hit.id).delete(); } catch (e) { /* 同步失败就留着那条想看 */ }
      return;
    }
    // 非主人/离线：排一条 wl-del，主人同意上传时一并处理
    queueOp({ op: 'wl-del', id: hit.id });
    applyLocalWatchlistChange();
  }

  // 加入时间显示：如「12月6日加入」（createdAt 兼容字符串/时间戳/Firestore 时间）
  function fmtAdded(ts) {
    const s = fmtVisitTime(ts);
    const m = s.match(/^\d{4}-(\d{2})-(\d{2})/);
    return m ? parseInt(m[1], 10) + '月' + parseInt(m[2], 10) + '日加入' : '';
  }

  function renderWatchlist() {
    const edit = canEditLocal();
    els.wlCountText.textContent = '共 ' + watchlist.length + ' 部想看';
    if (els.wlTabCount) els.wlTabCount.textContent = watchlist.length > 0 ? '（' + watchlist.length + '）' : '';
    els.wlEmpty.classList.toggle('hidden', watchlist.length > 0);
    if (!watchlist.length) {
      els.wlEmpty.textContent = !wlAvailable
        ? '想看清单暂时不可用（云端集合还没就绪）。'
        : edit ? '想看清单是空的。在上方输入番名就能加进来。' : '想看清单是空的。';
    }
    els.wlList.innerHTML = watchlist.map((w) => {
      const added = fmtAdded(w.createdAt);
      const cover = '<div class="wl-cover"><span class="wl-cover-ph">' + esc(w.name) + '</span>' +
        (w.coverUrl ? '<img class="cover-fade" src="' + esc(coverSrc(w.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
          'onerror="this.style.display=\'none\'">' : '') + '</div>';
      const quick = edit ? '<div class="wl-quick">' +
        '<button class="mini-btn verdict-btn' + (w.verdict === 'like' ? ' selected' : '') + '" data-v="like" data-wl-like="' + esc(w.id) + '" title="赞">' + SVG_HEART + '</button>' +
        '<button class="mini-btn verdict-btn' + (w.verdict === 'dislike' ? ' selected' : '') + '" data-v="dislike" data-wl-dislike="' + esc(w.id) + '" title="踩">' + SVG_HEART_CRACK + '</button>' +
        '<button class="mini-btn fav-btn' + (w.favorite ? ' selected' : '') + '" data-wl-fav="' + esc(w.id) + '" title="收藏">' + SVG_STAR + '</button></div>' : '';
      const actions = edit ? '<div class="wl-actions">' +
        '<button class="btn btn-primary" data-wl-done="' + esc(w.id) + '">看完了</button>' +
        '<button class="btn btn-danger" data-wl-del="' + esc(w.id) + '">删除</button></div>' : '';
      return '<article class="wl-card" data-wl-open="' + esc(w.id) + '">' + cover +
        '<div class="wl-name">' + esc(w.name) + '</div>' +
        (added ? '<div class="wl-added">' + esc(added) + '</div>' : '') +
        (w.note ? '<div class="wl-note">' + esc(w.note) + '</div>' : '') +
        summaryHTML(w.summary) + quick + actions + '</article>';
    }).join('');
    els.wlList.querySelectorAll('[data-wl-del]').forEach((btn) => {
      btn.addEventListener('click', () => deleteWatchlistItem(btn.getAttribute('data-wl-del')));
    });
    els.wlList.querySelectorAll('[data-wl-done]').forEach((btn) => {
      btn.addEventListener('click', () => watchlistDone(btn.getAttribute('data-wl-done')));
    });
    els.wlList.querySelectorAll('[data-wl-like]').forEach((btn) => {
      btn.addEventListener('click', () => setWatchlistVerdict(btn.getAttribute('data-wl-like'), 'like'));
    });
    els.wlList.querySelectorAll('[data-wl-dislike]').forEach((btn) => {
      btn.addEventListener('click', () => setWatchlistVerdict(btn.getAttribute('data-wl-dislike'), 'dislike'));
    });
    els.wlList.querySelectorAll('[data-wl-fav]').forEach((btn) => {
      btn.addEventListener('click', () => toggleWatchlistFavorite(btn.getAttribute('data-wl-fav')));
    });
    bindSummaryToggles(els.wlList);
    bindCardDetailClicks(els.wlList, 'data-wl-open', openWatchlistDetail);
  }

  async function addWatchlistItem() {
    if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能修改想看清单（只有本人账号可以编辑）。'); return; }
    if (!db) return;
    const name = els.wlName.value.trim();
    if (!name) { els.wlName.focus(); return; }
    const note = els.wlNote.value.trim();
    const coverVal = els.wlCover ? els.wlCover.value.trim() : '';
    if (!ownerDirect()) {
      queueOp({ op: 'wl-add', tempId: 'local-wl-' + Date.now(), data: {
        name: name, note: note, coverUrl: coverVal || null, releaseDate: null, summary: '', createdAt: visitTimestamp()
      } });
      els.wlName.value = '';
      els.wlNote.value = '';
      if (els.wlCover) els.wlCover.value = '';
      applyLocalWatchlistChange();
      return;
    }
    try {
      await db.collection('watchlist').add({
        name: name,
        note: note,
        coverUrl: coverVal || null,
        createdAt: visitTimestamp()
      });
      els.wlName.value = '';
      els.wlNote.value = '';
      if (els.wlCover) els.wlCover.value = '';
    } catch (err) {
      alert('加入想看失败：' + err.message);
    }
  }
  els.btnWlAdd.addEventListener('click', addWatchlistItem);
  els.wlName.addEventListener('keydown', (e) => { if (e.key === 'Enter') addWatchlistItem(); });
  els.wlNote.addEventListener('keydown', (e) => { if (e.key === 'Enter') addWatchlistItem(); });

  async function deleteWatchlistItem(id) {
    if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能删除想看条目（只有本人账号可以编辑）。'); return; }
    if (!db || !id) return;
    const w = watchlist.find((x) => x.id === id);
    if (!confirm('把《' + (w ? w.name : '') + '》从想看清单删除？')) return;
    try {
      await deleteWatchlistSmart(id);
    } catch (err) {
      alert('删除失败：' + err.message);
    }
  }

  // 「看完了」：打开新增记录弹窗并预填片名；保存成功后那条想看条目会被自动移除
  // （见表单提交处理里的 pendingWatchlistId）。取消弹窗则什么都不动。
  function watchlistDone(id) {
    if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能操作想看清单（只有本人账号可以编辑）。'); return; }
    const w = watchlist.find((x) => x.id === id);
    if (!w) return;
    pendingWatchlistId = id;
    openDialog(null, w.name);
    if (!els.dialog.open) pendingWatchlistId = null;   // 弹窗没打开（如权限变化）就别留标记
  }

  // 订阅想看清单（登录侧与访客侧各一份监听，与 records 的模式一致）。
  // 返回取消订阅函数；集合不可用时通过 onError 优雅降级。
  function subscribeWatchlist() {
    if (!db) return null;
    try {
      return db.collection('watchlist').onSnapshot((snap) => {
        wlAvailable = true;
        cloudWatchlist = snap.docs.map((d) => Object.assign({ id: d.id }, d.data()));
        watchlist = mergedWatchlist();
        sortWatchlist();
        saveWatchlistSnapshot();
        renderWatchlist();
        renderSequels();   // 续集卡上的「想看」开关状态跟着清单走
        renderSeasons();   // 导视卡同理
        if (detailCtx) renderDetail();   // 详情开着时跟着刷新（条目被删则自动关）
      }, () => {
        wlAvailable = false;
        watchlist = mergedWatchlist();   // 云端读不到时保留本地清单（离线可用）
        renderWatchlist();
      });
    } catch (e) {
      wlAvailable = false;
      watchlist = mergedWatchlist();
      renderWatchlist();
      return null;
    }
  }

  // ---------- 续集待看（sequels.json + sequel_marks 集合） ----------
  // sequels.json 是随部署打包的静态清单（200 条）；处理状态（看过 / 删除）写进
  // sequel_marks 集合：文档 id 是「已看名|续集名」的稳定哈希。有标记的条目对所有人隐藏，
  // 只有本人能点「✓ 看过了」（= 导入全部目录 + 写 watched 标记）与「删除」（= 只写 dismissed 标记）。
  function sequelMarkId(watchedName, sequelName) {
    const s = String(watchedName) + '|' + String(sequelName);
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return 'sq' + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }

  async function probeSequels() {
    try {
      const resp = await fetch('./sequels.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      sequelsData = Array.isArray(data) ? data : [];
      renderSequels();
    } catch (e) { /* 没有清单文件时这一页就是空的 */ }
  }

  function visibleSequels() {
    // v60：续集名已在片库里（手动添加/补录/点过看过了）就不再显示——
    // 如手动上传的《杖与剑的魔剑谭 第二季》不会在续集待看里重复出现。
    const inLibrary = new Set(records.map((r) => r.name));
    return sequelsData.filter((e) => e && e.watchedName && e.sequelName &&
      !inLibrary.has(e.sequelName) &&
      !sequelMarks[sequelMarkId(e.watchedName, e.sequelName)]);
  }

  function seqCardHTML(e) {
    const mid = sequelMarkId(e.watchedName, e.sequelName);
    const meta = [];
    meta.push(e.status === 'scheduled'
      ? '<span class="tag scheduled">待播</span>'
      : '<span class="tag aired">已播出</span>');
    if (e.episodes != null) meta.push('<span class="tag">' + e.episodes + ' 集</span>');
    if (e.releaseDate) meta.push('<span class="tag date">首播 ' + esc(e.releaseDate) + '</span>');
    const cover = e.coverUrl ?
      '<div class="card-cover"><img class="cover-fade" src="' + esc(coverSrc(e.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
      'onerror="this.parentNode.style.display=\'none\'"></div>' : '';
    const actions = canEdit() ?
      '<div class="seq-actions">' +
      '<button class="btn btn-ghost" data-seq-wl="' + mid + '">' +
      (findWatchlistMatch(e.sequelName) ? '✓ 已在想看' : '＋ 想看') + '</button>' +
      '<button class="btn btn-primary" data-seq-done="' + mid + '">✓ 看过了</button>' +
      '<button class="btn btn-danger" data-seq-dismiss="' + mid + '">删除</button></div>' : '';
    return '<article class="card" data-seq-open="' + mid + '">' + cover +
      '<div class="card-title">' + esc(e.sequelName) + '</div>' +
      '<div class="card-meta">' + meta.join('') + '</div>' + summaryHTML(e.summary) + actions + '</article>';
  }

  function renderSequels() {
    if (!els.seqGroups) return;
    const list = visibleSequels();
    seqEntryByMark = {};
    list.forEach((e) => { seqEntryByMark[sequelMarkId(e.watchedName, e.sequelName)] = e; });
    els.seqTabCount.textContent = list.length ? '（' + list.length + '）' : '';
    els.seqCountText.textContent = '共 ' + list.length + ' 部续集待看';
    els.seqEmpty.classList.toggle('hidden', list.length > 0);
    if (!list.length) {
      els.seqEmpty.textContent = sequelsData.length
        ? '续集都处理完了，没有待看的了。'
        : '续集清单还没加载（部署包里没有 sequels.json 时这里是空的）。';
    }
    // 按已看作品分组，组与组内都保持清单原有顺序的大致面貌：组内按首播升序
    const groups = [];
    const seen = {};
    list.forEach((e) => {
      if (!seen[e.watchedName]) {
        seen[e.watchedName] = { name: e.watchedName, items: [] };
        groups.push(seen[e.watchedName]);
      }
      seen[e.watchedName].items.push(e);
    });
    groups.forEach((g) => g.items.sort(byReleaseThenName((x) => x.sequelName)));
    els.seqGroups.innerHTML = groups.map((g) =>
      '<div class="seq-group"><h3 class="seq-group-title"><span class="from">已看</span>《' +
      esc(g.name) + '》</h3><div class="cards">' + g.items.map(seqCardHTML).join('') + '</div></div>'
    ).join('');
    els.seqGroups.querySelectorAll('[data-seq-done]').forEach((btn) => {
      btn.addEventListener('click', () => sequelWatched(btn.getAttribute('data-seq-done')));
    });
    els.seqGroups.querySelectorAll('[data-seq-wl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const entry = seqEntryByMark[btn.getAttribute('data-seq-wl')];
        if (entry) toggleWatchlistByName(entry.sequelName, entry);
      });
    });
    els.seqGroups.querySelectorAll('[data-seq-dismiss]').forEach((btn) => {
      btn.addEventListener('click', () => sequelDismiss(btn.getAttribute('data-seq-dismiss')));
    });
    bindSummaryToggles(els.seqGroups);
    bindCardDetailClicks(els.seqGroups, 'data-seq-open', openSequelDetail);
  }

  // 「✓ 看过了」：按今天导入全部目录（看完日期 = 今天，时期由今天推导——
  // 2027 年导入的 2026 年番也进 2027 时期），再写 watched 标记把条目藏起来。
  // 系列：优先用已看那条记录的系列；它没填系列时用它的基底标题当系列名。
  async function sequelWatched(mid) {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能导入记录（只有本人账号可以编辑）。'); return; }
    if (!db) return;
    const e = seqEntryByMark[mid];
    if (!e || watchedInFlight.has(e.sequelName)) return;   // v61 防连点
    watchedInFlight.add(e.sequelName);
    const today = todayStr();
    const watched = records.find((r) => r.name === e.watchedName);
    let series = '';
    if (watched && String(watched.series || '').trim()) series = String(watched.series).trim();
    else series = baseTitleOf(e.watchedName);
    // 观看次数：续集名一般与已有记录都不同名 → 1；万一同名已存在（重复导入）就递增
    const seqWatchNo = nextWatchNoFor(e.sequelName);
    try {
      if (records.some((r) => r.name === e.sequelName) || await cloudHasRecord(e.sequelName, 1)) {
        await db.collection('sequel_marks').doc(mid).set({ action: 'watched', ts: visitTimestamp() });
        showNotice('✅ 《' + esc(e.sequelName) + '》已在片库里，已从续集待看移除。');
        return;
      }
      await createRecordIdempotent({
        name: e.sequelName,
        episodes: e.episodes != null ? e.episodes : null,
        date: today,
        status: periodFromDate(today),
        rewatch: seqWatchNo >= 2,
        watchNo: seqWatchNo,
        favorite: false,
        unfinished: false,
        series: series,
        verdict: '',
        tags: [],
        note: '',
        summary: e.summary || '',
        coverUrl: e.coverUrl || null,
        releaseDate: e.releaseDate || null
      }, 'watched-');
      await db.collection('sequel_marks').doc(mid).set({ action: 'watched', ts: visitTimestamp() });
      // 想看同步：这部续集若在想看清单里，记成看过后自动移除
      await syncWatchlistOnRecordCreate(e.sequelName);
      showNotice('✅ 已把《' + esc(e.sequelName) + '》记入全部目录（看完日期 ' + today + '）。');
    } catch (err) {
      alert('导入失败：' + err.message);
    } finally {
      watchedInFlight.delete(e.sequelName);
    }
  }

  // 「删除」：只写 dismissed 标记把条目藏起来，不动全部目录。
  async function sequelDismiss(mid) {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能删除条目（只有本人账号可以编辑）。'); return; }
    if (!db || !seqEntryByMark[mid]) return;
    try {
      await db.collection('sequel_marks').doc(mid).set({ action: 'dismissed', ts: visitTimestamp() });
    } catch (err) {
      alert('删除失败：' + err.message);
    }
  }

  // 订阅续集标记（登录侧与访客侧各一份，与 watchlist 同模式）；读不到时按无标记处理。
  function subscribeSequelMarks() {
    if (!db) return null;
    try {
      return db.collection('sequel_marks').onSnapshot((snap) => {
        sequelMarks = {};
        snap.docs.forEach((d) => { sequelMarks[d.id] = d.data(); });
        saveSeqMarksSnapshot();
        renderSequels();
      }, () => {
        sequelMarks = {};
        renderSequels();
      });
    } catch (e) {
      sequelMarks = {};
      renderSequels();
      return null;
    }
  }

  // ---------- 新番导视（seasons.json） ----------
  async function probeSeasons() {
    try {
      const resp = await fetch('./seasons.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      seasonsData = (data && Array.isArray(data.seasons)) ? data.seasons : [];
      if (!state.seasonId && seasonsData.length) {
        state.seasonId = autoSeasonId();   // phase 43：默认当前季度
      }
      renderSeasons();
    } catch (e) { /* 没有导视文件时这一页就是空的 */ }
  }

  // phase 43：按本地时间算「当前季度」——月份落到 [1,4,7,10] 里不大于它的
  // 最大值就是当季起始月；数据里没有这一季时退到不晚于它的最近一季。
  const SEASON_KEYS = ['winter', 'spring', 'summer', 'fall'];
  function seasonOrd(id) {
    const m = /^(\d{4})-(winter|spring|summer|fall)$/.exec(id || '');
    return m ? Number(m[1]) * 10 + SEASON_KEYS.indexOf(m[2]) : -1;
  }
  function autoSeasonId() {
    if (!seasonsData.length) return null;
    const now = new Date();
    const month = now.getMonth() + 1;
    const start = [1, 4, 7, 10].filter((x) => x <= month).pop() || 1;
    const target = now.getFullYear() + '-' + SEASON_KEYS[(start - 1) / 3];
    if (seasonsData.some((s) => s.id === target)) return target;
    const tOrd = seasonOrd(target);
    let best = null;
    seasonsData.forEach((s) => {
      const o = seasonOrd(s.id);
      if (o >= 0 && o <= tOrd && (!best || o > seasonOrd(best))) best = s.id;
    });
    return best || seasonsData[seasonsData.length - 1].id;
  }
  // 进导视时（未手动切过季）按当前时间重新定位
  function refreshAutoSeason() {
    if (state.seasonUserPicked || !seasonsData.length) return;
    const id = autoSeasonId();
    if (id && id !== state.seasonId) { state.seasonId = id; renderSeasons(); }
  }

  function currentSeason() {
    return seasonsData.find((s) => s.id === state.seasonId) ||
      seasonsData[seasonsData.length - 1] || null;
  }

  // 导视条目匹配到的记录：精确同名、完整标题键相同优先；再退到「基底相同 +
  // 季度签名相同」——导视名（Bangumi）与日志名常只差标点 / 空格，只对精确名会
  // 漏判；但只比基底会把同系列没看过的新季（甚至还没开播的未来季）误判成
  // 已看过，所以季度 / 部分 / 前后篇必须也对得上。系列名基底相同也可匹配，
  // 同样要求季度签名一致。「已看过」徽标与详情面板共用这一个匹配函数。
  function findSeasonMatchRecord(it) {
    const exact = records.find((r) => r.name === it.name);
    if (exact) return exact;
    const fkey = fullKeyOf(it.name);
    const byFull = records.find((r) => fullKeyOf(r.name) === fkey);
    if (byFull) return byFull;
    const key = baseLooseKeyOf(it.name);
    if (!key) return null;
    const sig = seasonSigOf(it.name);
    return records.find((r) => seasonSigOf(r.name) === sig &&
      (baseLooseKeyOf(r.name) === key ||
       (!!r.series && baseLooseKeyOf(r.series) === key))) || null;
  }
  function seasonItemWatched(it) {
    return !!findSeasonMatchRecord(it);
  }

  // ---------- 导视新番的赞/踩/收藏：本机保存（fanju-guide-marks-v1）+ 云端同步（guide_marks 集合，v55） ----------
  // 本机那份永远是兜底：离线、未登录、云端还没放行时都靠它；云端快照按 updatedAt 取新合并，
  // 本人登录时把本机标记顺带推上云，换设备/重装也能找回。云端读写失败一律静默，不打扰浏览。
  // 与想看清单是两个动作，互不影响。
  const GUIDE_MARKS_KEY = 'fanju-guide-marks-v1';
  let guideMarks = {};
  try { guideMarks = JSON.parse(window.localStorage.getItem(GUIDE_MARKS_KEY) || '{}') || {}; } catch (e) { guideMarks = {}; }
  let cloudGuideMarks = {};   // 最近一次云端快照（片名 -> {verdict, favorite, updatedAt}）
  function saveGuideMarks() {
    try { window.localStorage.setItem(GUIDE_MARKS_KEY, JSON.stringify(guideMarks)); } catch (e) { /* 忽略 */ }
  }
  function guideMarkId(name) {
    const s = 'guide|' + String(name);
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return 'gm' + (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }
  function guideMarkOf(name) { return guideMarks[name] || { verdict: '', favorite: false }; }
  function pushGuideMark(name) {
    if (!db || !canEdit()) return;
    const m = guideMarkOf(name);
    if (!m.updatedAt) { m.updatedAt = Date.now(); guideMarks[name] = m; saveGuideMarks(); }
    try {
      db.collection('guide_marks').doc(guideMarkId(name)).set({
        name: name, verdict: m.verdict || '', favorite: !!m.favorite, updatedAt: m.updatedAt
      }).catch(() => { /* 云端还没放行/离线：本机已存，下次登录再同步 */ });
    } catch (e) { /* 同上 */ }
  }
  function setGuideVerdict(name, v) {
    const m = guideMarkOf(name);
    m.verdict = m.verdict === v ? '' : v;
    m.updatedAt = Date.now();
    guideMarks[name] = m;
    saveGuideMarks();
    pushGuideMark(name);
    renderSeasons();
  }
  function toggleGuideFavorite(name) {
    const m = guideMarkOf(name);
    m.favorite = !m.favorite;
    m.updatedAt = Date.now();
    guideMarks[name] = m;
    saveGuideMarks();
    pushGuideMark(name);
    renderSeasons();
  }
  // 云端快照到达：逐条按 updatedAt 取新合并进本机；本人登录时再把本机更新的推上云。
  function mergeCloudGuideMarks() {
    let changed = false;
    Object.keys(cloudGuideMarks).forEach((name) => {
      const c = cloudGuideMarks[name];
      const l = guideMarks[name];
      if (!l || (c.updatedAt || 0) > (l.updatedAt || 0)) {
        guideMarks[name] = { verdict: c.verdict || '', favorite: !!c.favorite, updatedAt: c.updatedAt || 0 };
        changed = true;
      }
    });
    if (changed) { saveGuideMarks(); renderSeasons(); }
    if (canEdit()) {
      Object.keys(guideMarks).forEach((name) => {
        const l = guideMarks[name], c = cloudGuideMarks[name];
        if (!c || (l.updatedAt || 0) > (c.updatedAt || 0)) pushGuideMark(name);
      });
    }
  }
  function subscribeGuideMarks() {
    if (!db) return null;
    try {
      return db.collection('guide_marks').onSnapshot((snap) => {
        cloudGuideMarks = {};
        snap.docs.forEach((d) => { const data = d.data(); if (data && data.name) cloudGuideMarks[data.name] = data; });
        mergeCloudGuideMarks();
      }, () => { /* 读不到云端标记（规则未放行等）：只用本机那份，不报错 */ });
    } catch (e) { return null; }
  }

  function seasonCardHTML(it, watched) {
    const meta = [];
    if (it.episodes != null) meta.push('<span class="tag">' + it.episodes + ' 集</span>');
    if (it.releaseDate) meta.push('<span class="tag date">首播 ' + esc(it.releaseDate) + '</span>');
    const cover = it.coverUrl ?
      '<div class="card-cover"><img class="cover-fade" src="' + esc(coverSrc(it.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
      'onerror="this.parentNode.style.display=\'none\'"></div>' : '';
    // 导视标签：与记录卡同一套 .tag-chip 样式，纯展示（点了不筛选，用 span 不用 button）
    const tags = (it.tags && it.tags.length) ?
      '<div class="card-tags">' + it.tags.map((t) =>
        '<span class="tag-chip static">' + esc(t) + '</span>').join('') + '</div>' : '';
    let foot = '';
    if (watched) {
      foot = '<div class="seq-actions"><span class="tag watched-badge">✓ 已看过</span></div>';
    } else if (canEditLocal()) {
      // 未看过才给动作：✓ 看过了导入；＋ 想看是开关——已在想看清单里时显示
      // 「✓ 已在想看」，再点一下移出清单。已看过的条目不给想看开关（看过了就不用想看）。
      const inWl = !!findWatchlistMatch(it.name);
      foot = '<div class="seq-actions">' +
        '<button class="btn btn-ghost" data-season-wl="' + esc(it.name) + '">' +
        (inWl ? '✓ 已在想看' : '＋ 想看') + '</button>' +
        '<button class="btn btn-primary" data-season-done="' + esc(it.name) + '">✓ 看过了</button></div>';
    }
    let quick = '';
    if (!watched && canEditLocal()) {
      const gm = guideMarkOf(it.name);
      quick = '<div class="card-quick">' +
        '<button class="mini-btn verdict-btn' + (gm.verdict === 'like' ? ' selected' : '') + '" data-v="like" data-season-like="' + esc(it.name) + '" title="赞">' + SVG_HEART + '</button>' +
        '<button class="mini-btn verdict-btn' + (gm.verdict === 'dislike' ? ' selected' : '') + '" data-v="dislike" data-season-dislike="' + esc(it.name) + '" title="踩">' + SVG_HEART_CRACK + '</button>' +
        '<button class="mini-btn fav-btn' + (gm.favorite ? ' selected' : '') + '" data-season-fav="' + esc(it.name) + '" title="收藏">' + SVG_STAR + '</button></div>';
    }
    return '<article class="card" data-season-open="' + esc(it.name) + '">' + cover +
      '<div class="card-title">' + esc(it.name) + '</div>' +
      '<div class="card-meta">' + meta.join('') + '</div>' + tags + summaryHTML(it.summary) + quick + foot + '</article>';
  }

  // 导视标签筛选行：当前季条目里出现过的标签（带计数），点一下按它筛选、
  // 再点一下取消，与全部目录的标签筛选同一套交互。选中的标签在这一季
  // 不存在时自动取消，免得筛出一个空列表还找不着原因。
  function renderSeasonTagFilters(items) {
    if (!els.seasonTagFilters) return;
    const counts = {};
    (items || []).forEach((it) => (it.tags || []).forEach((t) => {
      counts[t] = (counts[t] || 0) + 1;
    }));
    if (state.guideTag && !counts[state.guideTag]) state.guideTag = null;
    const tags = Object.keys(counts)
      .map((t) => ({ tag: t, count: counts[t] }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh'));
    els.seasonTagFilters.innerHTML = tags.map((t) =>
      '<button class="chip' + (state.guideTag === t.tag ? ' active' : '') + '" data-gtag="' + esc(t.tag) + '">' +
      esc(t.tag) + '<span class="cnt">' + t.count + '</span></button>'
    ).join('');
    applyGuideTagsCollapsed(tags.length > 0);
  }

  function renderSeasons() {
    if (!els.seasonPills) return;
    els.seasonPills.innerHTML = seasonsData.map((s) =>
      '<button class="chip' + (currentSeason() && s.id === currentSeason().id ? ' active' : '') +
      '" data-season="' + esc(s.id) + '">' + esc(s.label) + '</button>'
    ).join('');
    const season = currentSeason();
    const allItems = season ? season.items.slice().sort(byReleaseThenName((x) => x.name)) : [];
    renderSeasonTagFilters(allItems);
    const items = state.guideTag
      ? allItems.filter((it) => (it.tags || []).indexOf(state.guideTag) !== -1)
      : allItems;
    els.seasonCountText.textContent = season
      ? season.label + ' · 共 ' + items.length + ' 部' +
        (state.guideTag ? '（标签：' + state.guideTag + '）' : '')
      : '';
    els.seasonEmpty.textContent = state.guideTag
      ? '这一季没有带「' + state.guideTag + '」标签的番。'
      : '这一季还没有数据。';
    els.seasonEmpty.classList.toggle('hidden', items.length > 0);
    els.seasonCards.innerHTML = items.map((it) => seasonCardHTML(it, seasonItemWatched(it))).join('');
    els.seasonCards.querySelectorAll('[data-season-done]').forEach((btn) => {
      btn.addEventListener('click', () => seasonWatched(btn.getAttribute('data-season-done')));
    });
    els.seasonCards.querySelectorAll('[data-season-like]').forEach((btn) => {
      btn.addEventListener('click', () => setGuideVerdict(btn.getAttribute('data-season-like'), 'like'));
    });
    els.seasonCards.querySelectorAll('[data-season-dislike]').forEach((btn) => {
      btn.addEventListener('click', () => setGuideVerdict(btn.getAttribute('data-season-dislike'), 'dislike'));
    });
    els.seasonCards.querySelectorAll('[data-season-fav]').forEach((btn) => {
      btn.addEventListener('click', () => toggleGuideFavorite(btn.getAttribute('data-season-fav')));
    });
    els.seasonCards.querySelectorAll('[data-season-wl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const s = currentSeason();
        const item = s ? s.items.find((x) => x.name === btn.getAttribute('data-season-wl')) : null;
        if (item) toggleWatchlistByName(item.name, item);
      });
    });
    bindSummaryToggles(els.seasonCards);
    bindCardDetailClicks(els.seasonCards, 'data-season-open', openSeasonDetail);
  }
  els.seasonPills.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-season]');
    if (!btn) return;
    state.seasonId = btn.getAttribute('data-season');
    state.seasonUserPicked = true;   // 手动切过季后不再自动定位
    state.guideTag = null;   // 换一季时标签筛选不跟着带过去
    renderSeasons();
  });
  if (els.seasonTagFilters) {
    els.seasonTagFilters.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-gtag]');
      if (!btn) return;
      const t = btn.getAttribute('data-gtag');
      state.guideTag = state.guideTag === t ? null : t;   // 再点一次同一个标签 = 取消筛选
      renderSeasons();
    });
  }

  // 导视里的「✓ 看过了」：与续集导入同一套规则——看完日期 = 今天，
  // 时期由今天推导（跨年导入不进旧年份）；系列按基底自动匹配（见 suggestSeriesFor）。
  async function seasonWatched(name) {
    if (!canEditLocal()) { showNotice('🔒 只读浏览模式下不能导入记录（只有本人账号可以编辑）。'); return; }
    if (!db) return;
    const season = currentSeason();
    const it = season ? season.items.find((x) => x.name === name) : null;
    if (!it || watchedInFlight.has(it.name)) return;   // v61 防连点
    watchedInFlight.add(it.name);
    const today = todayStr();
    // 观看次数：与已有记录同名（完整标题相同）才递增，否则 1
    const seasonWatchNo = nextWatchNoFor(it.name);
    const data = {
      name: it.name,
      episodes: it.episodes != null ? it.episodes : null,
      date: today,
      status: periodFromDate(today),
      rewatch: seasonWatchNo >= 2,
      watchNo: seasonWatchNo,
      favorite: false,
      unfinished: false,
      series: suggestSeriesFor(it.name, records, null) || '',
      verdict: '',
      tags: [],
      note: '',
      summary: it.summary || '',
      coverUrl: it.coverUrl || null,
      releaseDate: it.releaseDate || null
    };
    if (!ownerDirect()) {
      // 本地先行（软件版离线/未登录）：记成本地记录排队，导视卡立刻变已看过；
      // 在想看清单里的话本地同步移除。上传等主人同意。
      queueOp({ op: 'create', tempId: 'local-' + Date.now(), data });
      await syncWatchlistOnRecordCreate(it.name);
      applyLocalChange();
      watchedInFlight.delete(it.name);
      showNotice('💾 已在本机把《' + esc(it.name) + '》记为看过；本人登录并点同意后上传云端。');
      return;
    }
    try {
      await createRecordIdempotent(data, 'watched-');
      // 想看同步：从导视记成看过的番，若在想看清单里就自动移除
      await syncWatchlistOnRecordCreate(it.name);
      showNotice('✅ 已把《' + esc(it.name) + '》记入全部目录（看完日期 ' + today + '）。');
    } catch (err) {
      alert('导入失败：' + err.message);
    } finally {
      watchedInFlight.delete(it.name);
    }
  }

  // ---------- 媒体（media_items 集合：GalGame / 小说 / 漫画） ----------
  // 三个类型共用一个集合与一个视图：kind 区分类型，各类型内独立搜索、独立系列分组。
  // 日期与计数的叫法随类型变（见 MEDIA_KINDS）：游戏是发售/通关且没有计数，
  // 小说是出版/读完 + 卷数，漫画是出版/读完 + 话数。
  function normalizeMediaItem(m) {
    if (m.rating == null || isNaN(Number(m.rating))) m.rating = null;
    else m.rating = Number(m.rating);
    m.favorite = !!m.favorite;
    if (typeof m.series !== 'string') m.series = '';
    if (typeof m.summary !== 'string') m.summary = '';
    if (m.count != null) {
      m.count = Number(m.count);
      if (isNaN(m.count)) m.count = null;
    }
    return m;
  }

  function mediaKindItems() {
    return mediaItems.filter((m) => m.kind === state.mediaKind);
  }
  // 媒体列表排序：读完 / 通关日期升序（无日期最后），再按名称
  function sortMediaItems(list) {
    return list.slice().sort((a, b) => {
      const da = a.finishedDate || '9999', db = b.finishedDate || '9999';
      if (da !== db) return da < db ? -1 : 1;
      return String(a.name).localeCompare(String(b.name), 'zh');
    });
  }

  function mediaCardHTML(m) {
    const kind = MEDIA_KINDS[m.kind] || MEDIA_KINDS.game;
    const meta = [];
    if (kind.countLabel && m.count != null) {
      meta.push('<span class="tag">' + m.count + ' ' + kind.countUnit + '</span>');
    }
    if (m.finishedDate) {
      meta.push('<span class="tag date">' + kind.finishedLabel + ' ' + esc(m.finishedDate) + '</span>');
    }
    const actions = m.favorite ?
      '<div class="card-actions"><span class="fav-static" title="已收藏">' + SVG_STAR + '</span></div>' : '';
    const cover = m.coverUrl ?
      '<div class="card-cover"><img class="cover-fade" src="' + esc(coverSrc(m.coverUrl)) + '" alt="" loading="lazy" decoding="async" ' +
      'onerror="this.parentNode.style.display=\'none\'"></div>' : '';
    const note = (m.note && String(m.note).trim()) ?
      '<div class="card-note">' + esc(m.note) + '</div>' : '';
    const release = m.releaseDate ?
      '<div class="card-release">' + kind.releaseLabel + ' ' + esc(m.releaseDate) + '</div>' : '';
    const rating = m.rating != null ?
      '<div class="card-rating">★ ' + Number(m.rating).toFixed(1) + '</div>' : '';
    const series = (m.series && String(m.series).trim()) ?
      '<div class="card-release">🗂 系列：' + esc(m.series) + '</div>' : '';
    return '<article class="card" data-media-open="' + esc(m.id) + '">' + cover +
      '<div class="card-title">' + esc(m.name) + '</div>' +
      '<div class="card-meta">' + meta.join('') + '</div>' + rating + note + release + series +
      summaryHTML(m.summary) + actions + '</article>';
  }

  function bindMediaCards(container) {
    bindSummaryToggles(container);
    bindCardDetailClicks(container, 'data-media-open', openMediaDetail);
    container.querySelectorAll('[data-medit]').forEach((btn) => {
      btn.addEventListener('click', () => openMediaDialog(btn.getAttribute('data-medit')));
    });
    container.querySelectorAll('[data-mfav]').forEach((btn) => {
      btn.addEventListener('click', () => toggleMediaFavorite(btn.getAttribute('data-mfav')));
    });
    container.querySelectorAll('[data-media-series-open]').forEach((tile) => {
      tile.addEventListener('click', () => {
        state.mediaSeriesName = tile.getAttribute('data-media-series-open');
        renderMedia();
        pushNav();   // 媒体系列详情也算一次导航，后退能回到列表
      });
    });
  }

  function renderMedia() {
    if (!els.mediaCards) return;
    const kind = MEDIA_KINDS[state.mediaKind];
    let items = sortMediaItems(mediaKindItems());
    if (state.mediaQuery) {
      const q = state.mediaQuery.trim().toLowerCase();
      items = items.filter((m) => m.name.toLowerCase().indexOf(q) !== -1);
    }
    const inSeries = !!state.mediaSeriesName;
    els.mediaSeriesHead.classList.toggle('hidden', !inSeries);
    if (inSeries) {
      // 类型内的系列详情：只列这个系列的成员（系列不跨类型混）
      const members = items.filter((m) => seriesKeyOf(m) === state.mediaSeriesName);
      els.mediaSeriesTitle.textContent = '🗂 ' + state.mediaSeriesName;
      els.mediaCountText.textContent = '共 ' + members.length + ' 条';
      els.mediaEmpty.classList.toggle('hidden', members.length > 0);
      els.mediaEmpty.textContent = '这个系列已经没有成员了。';
      els.mediaCards.innerHTML = members.map(mediaCardHTML).join('');
    } else {
      // 计数按系列算：本类型里有多少个系列（含单作的自名系列）、共多少条
      const distinct = groupAllBySeries(items).length;
      els.mediaCountText.textContent = '共 ' + distinct + ' 个系列 · ' + items.length + ' 条' +
        (mediaAvailable ? '' : '（云端集合还没就绪）');
      els.mediaEmpty.classList.toggle('hidden', items.length > 0);
      if (!items.length) {
        els.mediaEmpty.textContent = !mediaAvailable
          ? kind.label + '清单暂时不可用（云端集合还没就绪）。'
          : canEdit() ? '这里还空着。点上方「＋ 记一条」把玩过 / 读过的' + kind.label + '加进来。' : '这里还空着。';
      }
      // 三个类型统一以系列为显示方式：单作也是一个系列砖，点进去再看具体条目
      const entries = groupAllBySeries(items);
      els.mediaCards.innerHTML = entries.map((e) =>
        seriesTileHTML(e.name, e.members, 'finishedDate', 'data-media-series-open')
      ).join('');
    }
    bindMediaCards(els.mediaCards);
  }
  els.mediaSearch.addEventListener('input', () => { state.mediaQuery = els.mediaSearch.value; renderMedia(); });
  els.btnMediaAdd.addEventListener('click', () => openMediaDialog(null));
  els.btnMediaSeriesBack.addEventListener('click', () => { state.mediaSeriesName = null; renderMedia(); pushNav(); });

  async function toggleMediaFavorite(id) {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能收藏（只有本人账号可以编辑）。'); return; }
    if (!db) return;
    const m = mediaItems.find((x) => x.id === id);
    if (!m) return;
    try {
      await db.collection('media_items').doc(id).update({ favorite: !m.favorite });
    } catch (err) {
      alert('收藏失败：' + err.message);
    }
  }

  // ---------- 媒体新增 / 编辑 / 删除 ----------
  // 系列候选只来自同一 kind（系列不跨类型混）
  function refreshMediaSeriesSuggestions(kind) {
    const names = [...new Set(mediaItems.filter((m) => m.kind === kind)
      .map((m) => String(m.series || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh'));
    els.mediaSeriesSuggestions.innerHTML = names.map((n) => '<option value="' + esc(n) + '"></option>').join('');
  }
  function autoFillMediaSeriesField() {
    if (els.mSeries.value.trim()) return;
    const kind = editingMediaId
      ? (mediaItems.find((x) => x.id === editingMediaId) || {}).kind || state.mediaKind
      : state.mediaKind;
    const s = suggestSeriesFor(els.mName.value,
      mediaItems.filter((m) => m.kind === kind), editingMediaId);
    if (s) els.mSeries.value = s;
  }
  els.mName.addEventListener('change', autoFillMediaSeriesField);

  function openMediaDialog(id) {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能新增或修改（只有本人账号可以编辑）。'); return; }
    editingMediaId = id || null;
    const m = id ? mediaItems.find((x) => x.id === id) : null;
    const kindKey = m ? m.kind : state.mediaKind;
    const kind = MEDIA_KINDS[kindKey] || MEDIA_KINDS.game;
    els.mediaDialogTitle.textContent = (m ? '编辑' : '记一条') + ' · ' + kind.label;
    els.mReleaseLabel.textContent = kind.releaseLabel;
    els.mFinishedLabel.textContent = kind.finishedLabel;
    els.mCountRow.classList.toggle('hidden', !kind.countLabel);
    if (kind.countLabel) els.mCountLabel.textContent = kind.countLabel;
    els.mName.value = m ? m.name : '';
    els.mRelease.value = m && m.releaseDate ? m.releaseDate : '';
    els.mFinished.value = m && m.finishedDate ? m.finishedDate : '';
    els.mCount.value = m && m.count != null ? m.count : '';
    els.mFavorite.checked = m ? !!m.favorite : false;
    els.mRating.value = m && m.rating != null ? m.rating : '';
    els.mSeries.value = m ? (m.series || '') : '';
    refreshMediaSeriesSuggestions(kindKey);
    els.mNote.value = m ? (m.note || '') : '';
    els.mSummary.value = m ? (m.summary || '') : '';
    els.mCover.value = m ? (m.coverUrl || '') : '';
    els.btnMediaDelete.classList.toggle('hidden', !m);
    els.mediaDialog.showModal();
  }
  els.btnMediaCancel.addEventListener('click', () => els.mediaDialog.close());
  // 从媒体详情里点「编辑」打开的弹窗关掉后，刷新详情内容（删掉则自动关）
  els.mediaDialog.addEventListener('close', () => {
    if (detailCtx && detailCtx.type === 'media') renderDetail();
  });

  function mediaFormData() {
    const existing = editingMediaId ? mediaItems.find((x) => x.id === editingMediaId) : null;
    const kindKey = existing ? existing.kind : state.mediaKind;
    const kind = MEDIA_KINDS[kindKey] || MEDIA_KINDS.game;
    let rating = els.mRating.value === '' ? null : parseFloat(els.mRating.value);
    if (rating != null && (isNaN(rating) || rating < 1 || rating > 10)) rating = null;
    if (rating != null) rating = Math.round(rating * 10) / 10;
    let count = null;
    if (kind.countLabel && els.mCount.value !== '') {
      count = parseInt(els.mCount.value, 10);
      if (isNaN(count)) count = null;
    }
    return {
      kind: kindKey,
      name: els.mName.value.trim(),
      coverUrl: els.mCover.value.trim() || null,
      releaseDate: els.mRelease.value || null,
      finishedDate: els.mFinished.value || null,
      count: count,
      rating: rating,
      note: els.mNote.value.trim(),
      summary: els.mSummary.value.trim(),
      favorite: els.mFavorite.checked,
      series: els.mSeries.value.trim()
    };
  }

  els.mediaForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!canEdit()) {
      showNotice('🔒 只读浏览模式下不能保存修改（只有本人账号可以编辑）。');
      if (els.mediaDialog.open) els.mediaDialog.close();
      return;
    }
    const data = mediaFormData();
    if (!data.name) return;
    try {
      if (editingMediaId) {
        await db.collection('media_items').doc(editingMediaId).set(data);
      } else {
        data.createdAt = visitTimestamp();
        await db.collection('media_items').add(data);
      }
      els.mediaDialog.close();
    } catch (err) {
      alert('保存失败：' + err.message);
    }
  });

  els.btnMediaDelete.addEventListener('click', async () => {
    if (!canEdit()) { showNotice('🔒 只读浏览模式下不能删除（只有本人账号可以编辑）。'); return; }
    if (!editingMediaId) return;
    const m = mediaItems.find((x) => x.id === editingMediaId);
    if (!confirm('删除《' + (m ? m.name : '') + '》这条记录？')) return;
    try {
      await db.collection('media_items').doc(editingMediaId).delete();
      els.mediaDialog.close();
    } catch (err) {
      alert('删除失败：' + err.message);
    }
  });

  // 订阅媒体条目（登录侧与访客侧各一份，与 watchlist 同模式）；读不到时优雅降级为空。
  function subscribeMediaItems() {
    if (!db) return null;
    try {
      return db.collection('media_items').onSnapshot((snap) => {
        mediaAvailable = true;
        mediaLoaded = true;
        mediaItems = snap.docs.map((d) => normalizeMediaItem(Object.assign({ id: d.id }, d.data())));
        saveMediaSnapshot();
        renderMedia();
        if (detailCtx) renderDetail();   // 详情开着时跟着刷新（条目被删则自动关）
        maybeAutoMediaEnrich();   // 条目到位后，若媒体补全数据已取到则自动补全一次（仅主人）
        maybeAutoMediaImports();  // 媒体补录同理（空集合也要跑，所以看 mediaLoaded）
      }, () => {
        mediaAvailable = false;
        mediaItems = [];
        renderMedia();
      });
    } catch (e) {
      mediaAvailable = false;
      mediaItems = [];
      renderMedia();
      return null;
    }
  }

  // ---------- 媒体补全数据（media-enrich.json） ----------
  // 与番剧 enrich 同一套语义：按 (kind, name) 匹配，只填条目里还空着的
  // 封面 / 发布日期 / 计数 / 简介。本人登录后自动跑一次；文件不存在就什么都不做。
  async function probeMediaEnrich() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./media-enrich.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      mediaEnrichData = Array.isArray(data) ? data : [];
      maybeAutoMediaEnrich();
    } catch (e) { /* 没有补全文件就跳过 */ }
  }

  async function applyMediaEnrichData() {
    const batch = db.batch();
    let updated = 0;
    mediaEnrichData.forEach((e) => {
      if (!e || !e.name || !e.kind) return;
      const m = mediaItems.find((x) => x.kind === e.kind && x.name === e.name);
      if (!m || !m.id) return;
      const updates = {};
      if (e.coverUrl && !m.coverUrl) updates.coverUrl = e.coverUrl;
      if (e.releaseDate && !m.releaseDate) updates.releaseDate = e.releaseDate;
      if (e.count != null && m.count == null) updates.count = e.count;
      // 简介同样只填空：条目简介为空、补全条目带了简介时才填
      if (e.summary && !(m.summary && String(m.summary).trim())) updates.summary = e.summary;
      if (Object.keys(updates).length) {
        batch.update(db.collection('media_items').doc(m.id), updates);
        updated++;
      }
    });
    if (updated > 0) await batch.commit();
    return updated;
  }

  function maybeAutoMediaEnrich() {
    if (mediaEnrichAutoDone || !canEdit() || !db || !mediaEnrichData || !mediaItems.length) return;
    mediaEnrichAutoDone = true;
    applyMediaEnrichData().then((updated) => {
      if (updated > 0) {
        showNotice('✅ 已自动补全 ' + updated + ' 条媒体条目（只填补了原本为空的封面 / 日期 / 卷数·话数 / 简介）。');
      }
    }).catch(() => { /* 自动补全失败就静默 */ });
  }

  // ---------- 媒体补录（media-imports.json） ----------
  // 与番剧 imports 同一套语义：清单条目 {kind, name, coverUrl, releaseDate,
  // finishedDate, note, series, summary}，本人登录后自动跑一次；同 kind 同名
  // 已存在就跳过，确定性文档 id 兜底并发/重跑，天然幂等。2026-12-27 首批：
  // Steam GALGAME 分类里全成就的 8 部，游玩时间写在 note。
  async function probeMediaImports() {
    if (isPlaceholder) return;
    try {
      const resp = await fetch('./media-imports.json', { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      mediaImportsData = Array.isArray(data) ? data : [];
      maybeAutoMediaImports();
    } catch (e) { /* 没有补录文件就跳过 */ }
  }

  async function applyMediaImportsData() {
    const seen = new Set();
    const todo = (mediaImportsData || []).filter((e) => {
      if (!e || !e.name || !e.kind) return false;
      const key = e.kind + '|' + e.name;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    let added = 0;
    for (const e of todo) {
      // 云端现查同名（不信本地快照），与番剧补录同款防重复
      let exists = false;
      try {
        const snap = await db.collection('media_items').where('name', '==', e.name).get();
        exists = ((snap && snap.docs) || []).some((d) => {
          const data = typeof d.data === 'function' ? d.data() : d.data;
          return data && data.kind === e.kind;
        });
      } catch (err) { /* 查不到就靠确定性 id 兜底 */ }
      if (exists) {
        // 已存在的条目只填空字段（玩完时间/备注/封面/发售日），不覆盖已有值
        const m = mediaItems.find((x) => x.kind === e.kind && x.name === e.name);
        if (m && m.id) {
          const updates = {};
          if (e.finishedDate && !m.finishedDate) updates.finishedDate = e.finishedDate;
          if (e.note && !(m.note && String(m.note).trim())) updates.note = e.note;
          if (e.coverUrl && !m.coverUrl) updates.coverUrl = e.coverUrl;
          if (e.releaseDate && !m.releaseDate) updates.releaseDate = e.releaseDate;
          if (e.series && !(m.series && String(m.series).trim())) updates.series = e.series;
          if (Object.keys(updates).length) { await db.collection('media_items').doc(m.id).update(updates); added++; }
        }
        continue;
      }
      const ref = db.collection('media_items').doc(recordDocId('mimp-', e.kind + '|' + e.name, 1));
      const existing = await ref.get();
      if (existing && existing.exists) continue;
      await ref.set({
        kind: e.kind,
        name: e.name,
        coverUrl: e.coverUrl || null,
        releaseDate: e.releaseDate || null,
        finishedDate: e.finishedDate || '',
        count: e.count != null ? e.count : null,
        rating: null,
        note: e.note || '',
        favorite: false,
        series: e.series || '',
        summary: e.summary || ''
      });
      added++;
    }
    return added;
  }

  function maybeAutoMediaImports() {
    if (mediaImportsAutoDone || !canEdit() || !db || !mediaImportsData || !mediaLoaded) return;
    mediaImportsAutoDone = true;
    applyMediaImportsData().then((added) => {
      if (added > 0) {
        showNotice('✅ 已补录 ' + added + ' 条 GalGame / 小说 / 漫画条目。');
      }
    }).catch(() => { mediaImportsAutoDone = false; /* 失败下次快照/登录再试 */ });
  }

  // ---------- 访客记录（visits 集合，仅主人可见） ----------
  // 每次浏览器会话开始时记一条「打开」记录；若访客随后在本会话内登录，
  // 再补一条「登录」记录。注意：未登录访客的真实身份无从得知——他们一律
  // 只记为「游客」，能留下的只有设备、大致位置和时间。
  // 写入全部是旁路动作（fire-and-forget）：失败一律吞掉，绝不阻塞或弄坏应用。
  const VISIT_OPEN_KEY = 'fanju-visit-open-logged';
  let openVisitLogged = false;
  let signinVisitLogged = false;
  try {
    openVisitLogged = !!window.sessionStorage && window.sessionStorage.getItem(VISIT_OPEN_KEY) === '1';
  } catch (e) { /* sessionStorage 不可用时按未记处理 */ }

  function parseDevice(ua) {
    ua = String(ua || '');
    let os = '未知系统';
    if (/Android/i.test(ua)) os = 'Android';
    else if (/iPad/i.test(ua)) os = 'iPad';
    else if (/iPhone/i.test(ua)) os = 'iPhone';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Macintosh|Mac OS/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
    let br = '未知浏览器';
    if (/Edg\//i.test(ua)) br = 'Edge';
    else if (/OPR\/|Opera/i.test(ua)) br = 'Opera';
    else if (/Firefox\//i.test(ua)) br = 'Firefox';
    else if (/Chrome\//i.test(ua)) br = 'Chrome';
    else if (/Safari\//i.test(ua)) br = 'Safari';
    return os + ' · ' + br;
  }

  // 大致位置：查一次 IP 归属地（短超时，失败就留空），只存「地区 城市」这种粒度。
  function fetchApproxLocation() {
    const req = (async () => {
      try {
        const resp = await fetch('https://ipapi.co/json/');
        if (!resp || !resp.ok) return '';
        const j = await resp.json();
        if (!j) return '';
        const parts = [j.region, j.city].filter(Boolean);
        if (parts.length) return parts.join(' ');
        return j.country_name || j.country || '';
      } catch (e) { return ''; }
    })();
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(''), 2500); });
    return Promise.race([req, timeout]).then((v) => {
      if (timer) clearTimeout(timer);
      return v || '';
    }).catch(() => '');
  }

  function visitModeLabel() {
    if (accessMode === 'owner') return 'owner';
    if (accessMode === 'member') return 'member';
    if (accessMode === 'guest') return 'guest';
    return 'undecided';
  }

  function visitTimestamp() {
    try {
      if (typeof firebase !== 'undefined' && firebase.firestore &&
          firebase.firestore.FieldValue && firebase.firestore.FieldValue.serverTimestamp) {
        return firebase.firestore.FieldValue.serverTimestamp();
      }
    } catch (e) { /* 落到客户端时间 */ }
    return new Date().toISOString();
  }

  async function writeVisit(eventType) {
    try {
      if (!db) return;
      const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      const location = await fetchApproxLocation();
      await db.collection('visits').add({
        ts: visitTimestamp(),
        event: eventType,
        mode: visitModeLabel(),
        name: currentUser ? (currentUser.displayName || currentUser.email || '') : '',
        userAgent: ua,
        device: parseDevice(ua),
        screen: (typeof window !== 'undefined' && window.screen && window.screen.width)
          ? window.screen.width + '×' + window.screen.height : '',
        location: location,
        view: 'home'
      });
    } catch (e) { /* 记录失败绝不影响应用 */ }
  }

  // 会话开始只记一次：等访问模式落定（owner/member/guest，或公开读失败的 login）才写。
  function maybeLogOpenVisit() {
    if (openVisitLogged || !db) return;
    if (['owner', 'member', 'guest', 'login'].indexOf(accessMode) === -1) return;
    openVisitLogged = true;
    try { window.sessionStorage.setItem(VISIT_OPEN_KEY, '1'); } catch (e) { /* 忽略 */ }
    writeVisit('open');
  }

  function fmtVisitTime(ts) {
    let d = null;
    try {
      if (!ts) return '—';
      if (typeof ts === 'string' || typeof ts === 'number') d = new Date(ts);
      else if (typeof ts.toDate === 'function') d = ts.toDate();
      else if (typeof ts.seconds === 'number') d = new Date(ts.seconds * 1000);
      else if (ts instanceof Date) d = ts;
    } catch (e) { d = null; }
    if (!d || isNaN(d.getTime())) return '—';
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function renderVisits(list) {
    els.visitsEmpty.classList.toggle('hidden', list.length > 0);
    if (!list.length) els.visitsEmpty.textContent = '暂无访客记录。';
    els.visitsList.innerHTML = list.map((v) => {
      const who = v.mode === 'owner' ? ('👑 ' + (v.name || '主人'))
        : v.mode === 'member' ? ('👤 ' + (v.name || '登录用户'))
        : v.mode === 'guest' ? '👤 游客'
        : '👤 游客（未选择）';
      const evt = v.event === 'signin' ? '登录' : '打开应用';
      return '<div class="visit-row">' +
        '<span class="visit-time">' + esc(fmtVisitTime(v.ts)) + '</span>' +
        '<span class="visit-who">' + esc(who) + '</span>' +
        '<span class="visit-meta">' + esc(v.device || '') +
        (v.screen ? ' · ' + esc(v.screen) : '') + '</span>' +
        '<span class="visit-meta">' + esc(v.location || '未知位置') + '</span>' +
        '<span class="visit-event">' + evt + '</span></div>';
    }).join('');
  }

  async function loadVisits() {
    if (!isOwner() || !db) return;   // 双保险：不是主人连查都不查
    els.visitsList.innerHTML = '<p class="stats-note">加载中…</p>';
    try {
      const snap = await db.collection('visits').orderBy('ts', 'desc').limit(200).get();
      renderVisits(snap.docs.map((d) => Object.assign({ id: d.id }, d.data())));
    } catch (e) {
      // 规则还没发布等情况下优雅降级：只提示，不报错弄坏页面
      els.visitsList.innerHTML = '';
      els.visitsEmpty.textContent = '访客记录读取失败（可能规则还没更新，稍后再试）。';
      els.visitsEmpty.classList.remove('hidden');
    }
  }

  els.btnClearVisits.addEventListener('click', async () => {
    if (!isOwner() || !db) { showNotice('🔒 访客记录只有本人能清空。'); return; }
    if (!confirm('清空全部访客记录？此操作不可恢复。')) return;
    try {
      // 分批删：每轮最多取 500 条批删，直到删完（上限 5 轮防死循环）
      for (let round = 0; round < 5; round++) {
        const snap = await db.collection('visits').limit(500).get();
        if (!snap.docs.length) break;
        const batch = db.batch();
        snap.docs.forEach((d) => batch.delete(db.collection('visits').doc(d.id)));
        await batch.commit();
        if (snap.docs.length < 500) break;
      }
      renderVisits([]);
      showNotice('✅ 访客记录已清空。');
    } catch (err) {
      alert('清空失败：' + err.message);
    }
  });

  // ---------- 年度报告海报 ----------
  // 把某个时期（或全部）的观影数据汇成一张海报的数据包；生成与下载分开，
  // 方便校验。period = 'all' 表示全部记录。
  function posterData(period) {
    const list = period === 'all' ? records.slice() : records.filter((r) => r.status === period);
    const s = computeStats(list);
    const longestOne = s.longest.length ? s.longest[0] : null;
    let favDecade = '—';
    const dKeys = Object.keys(s.decades).sort((a, b) => s.decades[b] - s.decades[a]);
    if (dKeys.length) favDecade = dKeys[0].replace('s', '年代');
    return {
      period: period,
      label: period === 'all' ? '全部' : period,
      title: period === 'all' ? '番剧录 · 观影报告' : '番剧录 · 年度报告',
      records: s.records,
      episodes: s.episodes,
      rewatches: s.rewatches,
      favorites: s.favorites,
      longest: longestOne ? { name: longestOne.name, episodes: longestOne.episodes } : null,
      favDecade: favDecade,
      likes: s.likes,
      dislikes: s.dislikes,
      top3: s.longest.slice(0, 3).map((r) => ({ name: r.name, episodes: r.episodes })),
      filename: '番剧录-年度报告-' + (period === 'all' ? '全部' : period) + '.png'
    };
  }

  let posterGenerated = null;   // 最近一次生成的数据包（下载时用它的文件名）

  function generatePoster() {
    if (!isPlaceholder && !isOwner()) {
      showNotice('🔒 年度报告只有本人账号可以生成。');
      return;
    }
    const period = els.posterPeriod.value || 'all';
    const d = posterData(period);
    posterGenerated = d;
    const canvas = els.posterCanvas;
    canvas.classList.remove('hidden');
    canvas.setAttribute('data-generated', '1');
    canvas.setAttribute('data-filename', d.filename);
    els.btnPosterDownload.classList.remove('hidden');
    let ctx = null;
    try { ctx = canvas.getContext('2d'); } catch (e) { ctx = null; }
    if (!ctx) return;   // 环境不支持 canvas 时只保留数据与下载入口，不报错
    const W = canvas.width, H = canvas.height;
    const draw = (bgImg) => {
      // 底：背景图铺满 + 暖白罩层（与全站视觉一致）
      ctx.fillStyle = '#fdf3e3';
      ctx.fillRect(0, 0, W, H);
      if (bgImg) {
        const scale = Math.max(W / bgImg.width, H / bgImg.height);
        const w = bgImg.width * scale, h = bgImg.height * scale;
        ctx.drawImage(bgImg, (W - w) / 2, (H - h) / 2, w, h);
      }
      ctx.fillStyle = 'rgba(253, 243, 227, 0.86)';
      ctx.fillRect(0, 0, W, H);
      // 顶部色带
      const grad = ctx.createLinearGradient(0, 0, W, 0);
      grad.addColorStop(0, '#e8452c');
      grad.addColorStop(1, '#f0762a');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, 190);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = '700 64px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(d.title, W / 2, 92);
      ctx.font = '400 38px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(d.label, W / 2, 152);
      // 数据区
      ctx.fillStyle = '#33302c';
      let y = 330;
      const line = (label, value, big) => {
        ctx.font = '400 34px "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = '#8a8178';
        ctx.fillText(label, W / 2, y);
        y += big ? 84 : 66;
        ctx.font = '800 ' + (big ? 76 : 56) + 'px "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.fillStyle = '#d63a2a';
        ctx.fillText(value, W / 2, y);
        y += 96;
      };
      line('看过的番', d.records + ' 部', true);
      line('总集数', d.episodes + ' 集', false);
      const misc = [];
      misc.push('二刷 ' + d.rewatches + ' 部');
      misc.push('收藏 ' + d.favorites + ' 部');
      if (d.likes > 0 || d.dislikes > 0) misc.push('赞 ' + d.likes + ' · 踩 ' + d.dislikes);
      ctx.font = '400 36px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#33302c';
      ctx.fillText(misc.join('  ·  '), W / 2, y);
      y += 110;
      if (d.longest) line('最长的一部', d.longest.name + '（' + d.longest.episodes + ' 集）', false);
      line('最爱首播年代', d.favDecade, false);
      // 最长篇 Top 3
      ctx.font = '700 40px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#33302c';
      ctx.fillText('最长篇 Top 3', W / 2, y);
      y += 62;
      ctx.font = '400 36px "PingFang SC", "Microsoft YaHei", sans-serif';
      d.top3.forEach((t, i) => {
        ctx.fillText((i + 1) + '. ' + t.name + ' · ' + t.episodes + ' 集', W / 2, y);
        y += 54;
      });
      // 底部
      ctx.font = '400 28px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillStyle = '#8a8178';
      ctx.fillText('番剧录 · 看完的每一部，都记在这里了', W / 2, H - 56);
    };
    let drawn = false;
    const drawOnce = (img) => { if (!drawn) { drawn = true; draw(img); } };
    try {
      const img = new Image();
      img.onload = () => drawOnce(img);
      img.onerror = () => drawOnce(null);
      img.src = 'bg.jpg';
      // 背景图迟迟没响应时也别让海报白等：1.5 秒后无图绘制
      setTimeout(() => drawOnce(null), 1500);
    } catch (e) {
      drawOnce(null);
    }
  }
  els.btnPoster.addEventListener('click', generatePoster);
  els.btnPosterDownload.addEventListener('click', () => {
    if (!posterGenerated) return;
    try {
      if (typeof els.posterCanvas.toBlob === 'function') {
        els.posterCanvas.toBlob((blob) => {
          if (!blob) return;
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = posterGenerated.filename;
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        }, 'image/png');
      }
    } catch (e) { /* canvas 不可用时静默 */ }
  });

  // ---------- 启动 ----------
  // 老数据兜底：云端早期记录可能没有 rating / tags / series 字段，进内存时补上默认值。
  // 注意 unfinished 不在这里兜底：补全逻辑要靠它「字段不存在（undefined）」来判断从未填过。
  function normalizeRecord(r) {
    // 赞/踩（phase 41）：只认 like / dislike，其余一律视为未评
    r.verdict = (r.verdict === 'like' || r.verdict === 'dislike') ? r.verdict : '';
    if (!Array.isArray(r.tags)) r.tags = [];
    if (typeof r.series !== 'string') r.series = '';
    if (typeof r.summary !== 'string') r.summary = '';
    // 观看次数：老记录没有 watchNo 时由 rewatch 推导；有值时反过来同步 rewatch，
    // 保证筛选 / 统计 / 徽标三处看到的口径一致。
    if (r.watchNo == null || isNaN(Number(r.watchNo))) {
      r.watchNo = r.rewatch ? 2 : 1;
    } else {
      r.watchNo = Math.max(1, Math.floor(Number(r.watchNo)));
    }
    r.rewatch = r.watchNo >= 2;
    // 单集时长（分钟，phase 57）：只有补全数据带了真实值（Bangumi 片长折算）
    // 时才有，其余一律 null——统计总时长时按 24 分钟兜底。
    if (r.duration != null) {
      const durN = Number(r.duration);
      r.duration = (isFinite(durN) && durN > 0) ? Math.round(durN) : null;
    } else r.duration = null;
    return r;
  }

  function renderAll() {
    buildPeriodUI();
    applyAccessUI();
    renderHome();
    renderCatalogue();
    renderFavorites();
    renderWatchlist();
    renderUnfinished();
    renderSequels();
    renderSeasons();
    renderMedia();
    updateFavTab();
    updateUnfTab();
    if (state.view === 'stats') renderStats();
    if (state.view === 'series') renderSeriesDetail();
    if (detailCtx) renderDetail();   // 记录快照刷新时，打开着的详情跟着更新
  }

  // 静态数据（续集清单 / 新番导视）与登录状态无关，两种模式都取一次
  probeSequels();
  probeSeasons();
  probeCovers();
  probeQuotes();
  // 封面淡入（phase 57）：load / error 事件捕获 + MutationObserver 兜底
  // （图片在插入 DOM 前已进缓存时 load 可能先于监听发生，用 complete 检查补上）。
  document.addEventListener('load', (ev) => {
    if (ev.target && ev.target.tagName === 'IMG' && ev.target.classList.contains('cover-fade')) ev.target.classList.add('ld');
  }, true);
  document.addEventListener('error', (ev) => {
    if (ev.target && ev.target.tagName === 'IMG' && ev.target.classList.contains('cover-fade')) ev.target.classList.add('ld');
  }, true);
  if (typeof MutationObserver !== 'undefined' && document.body) {
    new MutationObserver((muts) => {
      muts.forEach((m) => m.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;
        const imgs = node.tagName === 'IMG' ? [node] : (node.querySelectorAll ? node.querySelectorAll('img.cover-fade') : []);
        imgs.forEach((img) => { if (img.complete && img.naturalWidth > 0) img.classList.add('ld'); });
      }));
    }).observe(document.body, { childList: true, subtree: true });
  }


  if (isPlaceholder) {
    // 本地预览模式：只读种子数据
    records = SEED_RECORDS.map((r, i) => normalizeRecord(Object.assign({ id: 'local-' + i }, r)));
    els.btnAdd.classList.add('hidden');
    showNotice('⚠️ <strong>本地预览模式</strong>：firebase-config.js 还没有填入真实配置，所以现在只读展示内置的 364 条数据，不能登录和编辑。' +
      '按 README 的步骤建好 Firebase 项目、把配置粘贴进来后，就会切换为可登录、可同步的云端模式。');
    setView('home');
    renderAll();
    return;
  }

  // 云端模式
  // 离线快进：不等登录恢复、不等云端，先用本机快照把界面撑起来（有快照时），
  // 门禁也按记住的登录方式先放行浏览；云端数据到了会自动替换成最新。
  const bootSnapshot = loadRecordsSnapshot();
  if (bootSnapshot) {
    cloudRecords = bootSnapshot.map((r) => normalizeRecord(r));
    records = mergedRecords();
  }
  const bootWl = loadWatchlistSnapshot();
  if (bootWl) {
    cloudWatchlist = bootWl;
    watchlist = mergedWatchlist();
  }
  const bootMedia = loadMediaSnapshot();
  if (bootMedia) mediaItems = bootMedia;
  const bootMarks = loadSeqMarksSnapshot();
  if (bootMarks) sequelMarks = bootMarks;
  // 软件版每日只同步一次：今天已经同步过，本次打开就不再连云端拉数据，
  // 全部用本地快照；显式登录或点「立即同步」会解除并强制同步一次。
  cloudSkipped = inShell() && syncedToday();
  firebase.initializeApp(cfg);
  auth = firebase.auth();
  db = firebase.firestore();
  if (bootSnapshot) {
    renderAll();
    applyAccessUI();
  }
  window.addEventListener('online', () => { refreshUploadBanner(); });
  els.btnUploadNow.addEventListener('click', async () => { await flushPendingOps(); });
  els.btnUploadLater.addEventListener('click', () => {
    uploadPromptDismissed = true;
    refreshUploadBanner();
  });
  if (inShell() && accessMode === 'pending') {
    // 软件版先进内容：不等登录状态回来，先以本地访客身份打开（数据用本地
    // 快照顶着），登录是之后可选的事。
    accessMode = 'guest';
  }
  // 离线持久化：断网也能看上次同步到本机的数据，离线新增先排队、联网自动上传。
  // 先试多标签同步版；某些 WebView（安卓应用壳）缺 Web Locks 等能力会失败，
  // 失败就退回单标签版——壳里本来也只有一个标签，别让离线能力整个丢掉。
  try {
    const firstTry = db.enablePersistence && db.enablePersistence({ synchronizeTabs: true });
    if (firstTry && firstTry.catch) {
      firstTry.catch(() => {
        try {
          const secondTry = db.enablePersistence && db.enablePersistence();
          if (secondTry && secondTry.catch) secondTry.catch(() => { /* 忽略 */ });
        } catch (e) { /* 不支持持久化的环境忽略 */ }
      });
    }
  } catch (e) { /* 不支持持久化的环境忽略 */ }

  let explicitLogin = false;   // phase 46：显式点登录才置位，用于解除每日同步跳过
  function doLogin() {
    explicitLogin = true;
    try { window.localStorage.removeItem(SYNC_DAY_KEY); } catch (e) { /* 跳转登录回来后也要能同步 */ }
    const provider = new firebase.auth.GoogleAuthProvider();
    // iOS 把网站加到主屏幕后，独立模式会拦截登录弹窗 → 改走整页跳转登录；
    // 安卓应用壳（FanjuApp UA）里弹窗同样不可靠，一并走跳转。
    // 跳转回来后 onAuthStateChanged 会自动接住登录结果，无需额外处理。
    // 例外：Windows 版外壳（FanjuWin UA）的跳转登录回来会丢登录结果（实测白屏一圈回到未登录），
    // 它能把弹窗接成应用内窗口，所以单独走弹窗登录。
    const standalone = window.matchMedia('(display-mode: standalone)').matches
      || (typeof navigator !== 'undefined' && navigator.standalone === true);
    const preferPopup = /FanjuWin\//.test(navigator.userAgent || '');
    const p = (!preferPopup && (standalone || inShell())) ? auth.signInWithRedirect(provider) : auth.signInWithPopup(provider);
    p.catch((err) => alert('登录失败：' + err.message));
  }
  els.btnLogin.addEventListener('click', doLogin);
  els.btnLoginHome.addEventListener('click', doLogin);
  els.btnLoginHome2.addEventListener('click', doLogin);
  els.btnLogout.addEventListener('click', () => {
    // 退出登录 = 回到「未选登录方式」：清掉游客选择，全部目录/统计重新锁定
    // （软件版例外：退回本地访客模式，内容照常进）
    accessChoice = 'guest';
    guestChosen = false;
    persistAccessChoice();
    auth.signOut();
  });

  auth.onAuthStateChanged((user) => {
    currentUser = user;
    if (user && cloudSkipped && explicitLogin) { cloudSkipped = false; explicitLogin = false; }   // 只有显式登录才解除每日跳过；自动恢复的登录态不算
    if (user) {
      guestChosen = false;          // 登录后清掉游客选择
      accessChoice = 'signed-in';   // 登录本身即满足门禁
      enrichAutoDone = false;       // 每次登录都允许自动补全跑一次
      mediaEnrichAutoDone = false;  // 媒体补全同理
      mediaImportsAutoDone = false; // 媒体补录同理
      renamesAutoDone = false;      // 自动改名同理
      importsAutoDone = false;      // 自动补录同理
    }
    // 注意：登录态一时恢复不出来（离线 / 壳里慢）时不要把记住的登录方式清掉——
    // 浏览门禁靠它先放行，编辑权限仍由 canEdit() 的真实登录态把关；退出登录
    // 的按钮处理里会明确清回 undecided。
    persistAccessChoice();
    els.btnLogin.classList.toggle('hidden', !!user);
    els.btnLogout.classList.toggle('hidden', !user);
    els.userInfo.classList.toggle('hidden', !user);
    els.userInfo.textContent = user ? (user.displayName || user.email || '') : '';
    if (unsubscribe) { unsubscribe(); unsubscribe = null; }
    if (guestUnsubscribe) { guestUnsubscribe(); guestUnsubscribe = null; }
    if (wlUnsubscribe) { wlUnsubscribe(); wlUnsubscribe = null; }
    if (wlGuestUnsubscribe) { wlGuestUnsubscribe(); wlGuestUnsubscribe = null; }
    if (seqUnsubscribe) { seqUnsubscribe(); seqUnsubscribe = null; }
    if (seqGuestUnsubscribe) { seqGuestUnsubscribe(); seqGuestUnsubscribe = null; }
    if (gmUnsubscribe) { gmUnsubscribe(); gmUnsubscribe = null; }
    if (gmGuestUnsubscribe) { gmGuestUnsubscribe(); gmGuestUnsubscribe = null; }
    if (mediaUnsubscribe) { mediaUnsubscribe(); mediaUnsubscribe = null; }
    if (mediaGuestUnsubscribe) { mediaGuestUnsubscribe(); mediaGuestUnsubscribe = null; }
    if (user) {
      // 只有本人本人（uid === OWNER_UID）进入可写模式；
      // 登录了其他账号的人是 member：能浏览、能导出，但没有任何修改入口。
      accessMode = isOwner() ? 'owner' : 'member';
      hideNotice();
      if (!cloudSkipped) {
      probeEnrich();
      probeMediaEnrich();
      probeMediaImports();
      probeRenames();
      probeCleanup();
      probeImports();
      // 访客记录：若本次会话开始时还没登录、现在才登录，补一条「登录」记录；
      // 若打开应用时就已是登录状态，下面这条只会记「打开」。
      if (openVisitLogged && !signinVisitLogged) {
        signinVisitLogged = true;
        writeVisit('signin');
      }
      maybeLogOpenVisit();
      unsubscribe = db.collection('records').onSnapshot((snap) => {
        cloudRecords = snap.docs.map((d) => normalizeRecord(Object.assign({ id: d.id }, d.data())));
        records = mergedRecords();
        saveRecordsSnapshot();
        els.seedBox.classList.toggle('hidden', !(canEdit() && records.length === 0));
        renderAll();
        refreshUploadBanner();   // 有本地修改攒着时，向主人征求上传同意（不自动传）
        maybeAutoEnrich();   // 记录到位后，若 enrich 已取到则自动补全一次（仅主人）
        maybeAutoRenames();  // 改名同理：renames 已取到则按 Bangumi 官方名改名一次（仅主人）
        maybeAutoCleanup();  // 清理包同理：cleanup 已取到则按原始表格清理一次（仅本人）
        maybeAutoImports();  // 补录同理：imports 已取到则把清单里缺的记录建好（仅主人）
      }, (err) => showNotice('读取云端数据失败：' + esc(err.message)));
      wlUnsubscribe = subscribeWatchlist();
      seqUnsubscribe = subscribeSequelMarks();
      gmUnsubscribe = subscribeGuideMarks();
      mediaUnsubscribe = subscribeMediaItems();
      } else {
        renderAll();
      }
    } else {
      // 访客模式：未登录时也尝试公开读取 records 浏览全部目录与统计。
      // 若规则尚未放开公开读，监听会报错 → 回退到原来的登录提示页，不让页面崩。
      // 软件版例外：先进内容——身份直接算本地访客、数据先用本地快照顶着，
      // 公开读失败也不许把人赶回登录页。
      accessMode = 'guest';
      renderAll();
      if (!cloudSkipped) {
      wlGuestUnsubscribe = subscribeWatchlist();
      seqGuestUnsubscribe = subscribeSequelMarks();
      gmGuestUnsubscribe = subscribeGuideMarks();
      mediaGuestUnsubscribe = subscribeMediaItems();
      guestUnsubscribe = db.collection('records').onSnapshot((snap) => {
        accessMode = 'guest';
        cloudRecords = snap.docs.map((d) => normalizeRecord(Object.assign({ id: d.id }, d.data())));
        records = mergedRecords();
        saveRecordsSnapshot();
        hideNotice();
        renderAll();
        setView(state.view);
        maybeLogOpenVisit();   // 访客会话开始：记一条「打开」
      }, () => {
        accessMode = 'guest';   // 公开读失败也不回登录墙：保留已有数据/快照继续浏览
        renderAll();
        setView(state.view);
        maybeLogOpenVisit();   // 公开读失败也算一次打开（身份记为未选择）
      });
      } else {
        renderAll();
      }
    }
    applyAccessUI();
    setView(state.view);
  });

  setView('home');   // phase 59：冷启动永远回主页，不恢复上次标签页
})();
