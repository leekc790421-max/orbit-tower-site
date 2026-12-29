/* snt-i18n.js — SNT 全站多語引擎 v1（繁中基底 → 简体 / EN / 日本語）
   原則：
   ・繁→簡：全文 OpenCC（tw→cn）字層轉換，涵蓋所有頁面與動態內容，不需字典。
   ・EN／JA：以 snt-i18n-dict.js 字典（繁中原文 → en/ja）逐字節點替換；字典查不到的原文保留繁中。
   ・語言判定優先序：?hl= 參數 > Cookie（跨子網域共用）> localStorage > 瀏覽器語言。
   ・雙軌計價（憲法「肆」）：國內繁／簡中顯示 NT$；國外語系（EN/JA）以美元錨報價，並附台幣參考。
   ・不載入任何第三方資源，符合各站 CSP 'self' 白名單。 */
(function () {
  'use strict';
  if (window.__sntI18n) return; window.__sntI18n = true;
  var CFG = window.SNT_I18N_CONFIG || {};
  var DICT = window.SNT_I18N_DICT || {};
  var LANGS = ['zh-Hant', 'zh-Hans', 'en', 'ja'];
  var DEFAULT = 'zh-Hant';
  var COOKIE = 'snt.lang', STORE = 'snt.lang';
  var USD_TWD = Number(CFG.usdTwd) > 0 ? Number(CFG.usdTwd) : 32; // 錨定匯率：US$1 = NT$32
  var PARAM = 'hl';
  var PARENT_DOMAIN = /\.xingdeng\.tw$/i;

  /* ---------- 語言判定 ---------- */
  function norm(v) {
    if (!v) return null;
    v = String(v).toLowerCase();
    if (v === 'zh-hans' || v === 'zh-cn' || v === 'cn' || v === 'hans') return 'zh-Hans';
    if (v === 'zh-hant' || v === 'zh-tw' || v === 'zh' || v === 'hant' || v === 'tw') return 'zh-Hant';
    if (v === 'en') return 'en';
    if (v === 'ja') return 'ja';
    return null;
  }
  function fromBrowser() {
    var list = (navigator.languages && navigator.languages.length) ? navigator.languages : [navigator.language || ''];
    for (var i = 0; i < list.length; i++) {
      var b = String(list[i]).toLowerCase();
      if (b.indexOf('zh') === 0) {
        if (/-(cn|hans|sg|my)/.test(b)) return 'zh-Hans';
        return null; // 繁中系瀏覽器 → 預設繁中，不覆寫
      }
      if (b.indexOf('en') === 0) return 'en';
      if (b.indexOf('ja') === 0) return 'ja';
    }
    return null;
  }
  function readCookie() {
    try { var m = document.cookie.match(/(?:^|;\s*)snt\.lang=([^;]+)/); return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null; }
  }
  function writeCookie(v) {
    if (!PARENT_DOMAIN.test(location.hostname)) return;
    var d = location.hostname.replace(/^[^.]+\./, '');
    document.cookie = COOKIE + '=' + v + '; domain=.' + d + '; path=/; max-age=31536000; SameSite=Lax';
  }
  function resolve() {
    var q = null;
    try { q = new URLSearchParams(location.search).get(PARAM); } catch (e) {}
    var fromParam = q === null ? null : (norm(q) || DEFAULT);
    if (fromParam) return fromParam;
    var c = norm(readCookie()); if (c) return c;
    try { c = norm(localStorage.getItem(STORE)); } catch (e) {}
    if (c) return c;
    return fromBrowser() || DEFAULT;
  }
  var L = resolve();
  var DBG = { applies: 0 };
  function save(lang) {
    try { localStorage.setItem(STORE, lang); } catch (e) {}
    writeCookie(lang);
  }
  save(L);
  var CONV = null; // OpenCC tw→cn
  if (L === 'zh-Hans' && window.OpenCC && window.OpenCC.Converter) {
    try { CONV = window.OpenCC.Converter({ from: 'tw', to: 'cn' }); } catch (e) { CONV = null; }
  }

  /* ---------- 翻譯查表 ---------- */
  var PREFIX = /^[^\p{L}\p{N}]+/u;
  function strip(t) { return t.trim().replace(PREFIX, '').replace(/\s+$/, '').replace(/^[•·・｜|：:]+\s*/, ''); }
  function hasCJK(t) { return /[\u3400-\u9fff]/.test(t); }
  function lookup(txt) {
    if (L !== 'en' && L !== 'ja') return null;
    var k = txt.trim();
    var e = DICT[k] || DICT[strip(k)];
    if (e && typeof e === 'object' && typeof e[L] === 'string' && e[L].trim()) return e[L].trim();
    return null;
  }

  /* ---------- 雙軌計價 ---------- */
  function fmtUSD(n) {
    var r = n / USD_TWD;
    var s = r >= 100 ? Math.round(r).toString() : (Math.round(r * 10) / 10).toString();
    return 'US$' + s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  function fmtNT(n) { return 'NT$' + n.toLocaleString('en-US'); }
  function num(s) { return parseFloat(String(s).replace(/,/g, '')); }
  function toUSD(text) {
    // NT$1,980 / NT$ 1,980
    text = text.replace(/NT\$\s?([\d,]+(?:\.\d+)?)/g, function (m, d) {
      var n = num(d); return isNaN(n) ? m : fmtUSD(n) + '（≈' + fmtNT(n) + '）';
    });
    // 1,980 元 / 980元 / 1.5 萬 / 38 萬 / 38 萬元 / 12,000 元
    text = text.replace(/(^|[^\dA-Za-z$])([\d,]+(?:\.\d+)?)\s?(萬元|萬|元)/g, function (m, pre, d, unit) {
      var n = num(d); if (isNaN(n)) return m;
      if (unit.indexOf('萬') === 0) n *= 10000;
      return pre + fmtUSD(n) + '（≈' + fmtNT(n) + '）';
    });
    return text;
  }
  function convertCurrency(t) {
    if (L === 'en' || L === 'ja') return toUSD(t);
    return t;
  }

  /* ---------- DOM 套用 ---------- */
  var SKIP_TAGS = /^(SCRIPT|STYLE|NOSCRIPT|CODE|KBD|SAMP|TEXTAREA)$/;
  var SKIP_SEL = '.snt-lang-switch,[translate="no"],.notranslate';
  function skipNode(n) {
    var p = n.parentNode; if (!p) return true;
    if (SKIP_TAGS.test(p.nodeName)) return true;
    if (p.closest && p.closest(SKIP_SEL)) return true;
    return false;
  }
  function convert(t) {
    var out = t;
    if (L === 'zh-Hans') out = CONV ? CONV(out) : out;
    else { var tr = lookup(out); if (tr !== null) out = tr; }
    return convertCurrency(out);
  }
  var ATTRS = ['placeholder', 'alt', 'title', 'aria-label'];
  function process(root) {
    if (!root) return;
    var nodes = [], w, n;
    if (root.nodeType === 3) { nodes.push(root); }
    else {
      w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      while ((n = w.nextNode())) nodes.push(n);
    }
    for (var i = 0; i < nodes.length; i++) {
      n = nodes[i];
      var t = n.nodeValue;
      if (!t || !t.trim() || !hasCJK(t)) continue;
      if (n.__sntSrc === undefined) n.__sntSrc = t;
      if (skipNode(n)) continue;
      var out = convert(n.__sntSrc);
      if (out !== t) n.nodeValue = out;
    }
    var els = root.nodeType === 1 ? [root] : [];
    if (root.nodeType === 1 || root.nodeType === 9 || root.nodeType === 11) {
      if (root.querySelectorAll) els = root.querySelectorAll('[placeholder],[alt],[title],[aria-label]');
    }
    for (var j = 0; j < els.length; j++) {
      var el = els[j];
      if (el.closest && el.closest(SKIP_SEL)) continue;
      for (var a = 0; a < ATTRS.length; a++) {
        var v = el.getAttribute(ATTRS[a]);
        if (!v || !hasCJK(v)) continue;
        var key = '__sntAttr_' + ATTRS[a];
        if (el[key] === undefined) el[key] = v;
        var o = convert(el[key]);
        if (o !== v) el.setAttribute(ATTRS[a], o);
      }
    }
  }
  function processMeta() {
    var t = document.querySelector('title');
    if (t && t.textContent && hasCJK(t.textContent)) {
      if (t.__sntSrc === undefined) t.__sntSrc = t.textContent;
      var to = convert(t.__sntSrc); if (to !== t.textContent) t.textContent = to;
    }
    var m = document.querySelector('meta[name="description"]');
    if (m) {
      var v = m.getAttribute('content');
      if (v && hasCJK(v)) {
        if (m.__sntSrc === undefined) m.__sntSrc = v;
        var o = convert(m.__sntSrc); if (o !== v) m.setAttribute('content', o);
      }
    }
  }
  function langTag() { return L === 'zh-Hant' ? 'zh-Hant' : L === 'zh-Hans' ? 'zh-Hans' : L; }

  /* 同站連結帶上 ?hl=（可分享的語言網址）；預設語系則移除 */
  function linkLang() {
    if (L === DEFAULT) return;
    var as = document.querySelectorAll('a[href]');
    for (var i = 0; i < as.length; i++) {
      var a = as[i], h = a.getAttribute('href');
      if (!h || h.charAt(0) === '#' || /^(mailto:|tel:|javascript:|line:)/i.test(h)) continue;
      var u;
      try { u = new URL(h, location.href); } catch (e) { continue; }
      if (u.origin !== location.origin) continue;
      if (u.searchParams.get(PARAM) !== null) continue;
      if (/\.(pdf|zip|jpg|jpeg|png|webp|svg|gif|json|xml|txt|csv|xlsx?|docx?)(\?|$)/i.test(u.pathname)) continue;
      u.searchParams.set(PARAM, L);
      a.setAttribute('href', u.pathname + u.search + u.hash);
    }
  }

  /* ---------- 切換器 ---------- */
  var LABELS = [['zh-Hant', '繁體'], ['zh-Hans', '简体'], ['en', 'EN'], ['ja', '日本語']];
  function navTo(lang) {
    save(lang);
    var u = new URL(location.href);
    if (lang === DEFAULT) u.searchParams.delete(PARAM); else u.searchParams.set(PARAM, lang);
    location.replace(u.toString());
  }
  function ensureStyle() {
    if (document.getElementById('snt-lang-style')) return;
    var st = document.createElement('style'); st.id = 'snt-lang-style';
    st.textContent = '.snt-lang-switch{display:inline-flex;gap:2px;padding:3px;border-radius:99px;background:#0b1220;border:1px solid rgba(212,175,55,.45);font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans TC","Noto Sans JP",sans-serif;vertical-align:middle;white-space:nowrap;flex:0 0 auto}' +
      '.snt-lang-switch button{border:0;border-radius:99px;padding:6px 10px;margin:0;font:inherit;line-height:1;cursor:pointer;background:transparent;color:#c8cdd8;transition:background .15s,color .15s}' +
      '.snt-lang-switch button:hover{color:#fff;background:rgba(255,255,255,.08)}' +
      '.snt-lang-switch button[aria-pressed="true"]{background:#d4af37;color:#0b1220}' +
      '.snt-lang-switch:focus-within{box-shadow:0 0 0 3px rgba(212,175,55,.35)}' +
      '.snt-lang-switch--float{position:fixed;right:16px;bottom:16px;z-index:2147483000;box-shadow:0 8px 24px rgba(0,0,0,.35)}' +
      '.snt-lang-note{position:fixed;right:16px;bottom:52px;z-index:2147482999;max-width:260px;padding:6px 10px;border-radius:8px;background:rgba(11,18,32,.92);color:#e2e8f0;font:12px/1.5 -apple-system,"Noto Sans TC",sans-serif}' +
      '@media (max-width:640px){.snt-lang-switch--float{right:10px;bottom:10px}.snt-lang-switch button{padding:6px 8px;font-size:11px}.snt-lang-note{right:10px;bottom:46px;max-width:220px}}' +
      '.snt-lang-switch--left{right:auto;left:16px}.snt-lang-switch--top{bottom:auto;top:64px}' +
'.snt-lang-switch--left~.snt-lang-note{right:auto;left:16px}' +
'@media (max-width:640px){.snt-lang-switch--left{left:10px}.snt-lang-switch--left~.snt-lang-note{left:10px}}';
    document.head.appendChild(st);
  }
  function buildGroup(float) {
    var g = document.createElement('div');
    g.className = 'snt-lang-switch lang-switch' + (float ? ' snt-lang-switch--float lang-switch--float' : '');
    g.setAttribute('role', 'group'); g.setAttribute('aria-label', 'Language');
    LABELS.forEach(function (o) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = o[1]; b.setAttribute('data-lang', o[0]); b.lang = o[0];
      b.setAttribute('aria-pressed', L === o[0] ? 'true' : 'false');
      b.addEventListener('click', function () { navTo(o[0]); });
      g.appendChild(b);
    });
    return g;
  }
  function mount() {
    if (document.querySelector('.snt-lang-switch')) return;
    var slots = CFG.slot ? [CFG.slot] : [];
    if (CFG.slot === '__none__') slots = ['[data-snt-lang]']; else slots = slots.concat(['[data-snt-lang]', 'nav .nav__links', 'nav .nav__in', 'header nav .nav-links', 'nav.nav-links', 'nav.nav__links', 'nav.topnav', 'header > nav', 'nav[aria-label] ul:last-child', 'footer .foot > div:last-child']);
    for (var i = 0; i < slots.length; i++) {
      var h = document.querySelector(slots[i]);
      if (h && h.offsetWidth > 0) {
        ensureStyle(); var g = buildGroup(false); h.appendChild(g);
        var r = g.getBoundingClientRect();
        if (r.right <= (window.innerWidth || 9999) + 1 && r.width > 0) return;
        h.removeChild(g); // 版位爆版（超出視窗）→ 改浮動
      }
    }
    ensureStyle();
    var fl = buildGroup(true);
    if (CFG.floatPos === 'left') fl.classList.add('snt-lang-switch--left');
    if (CFG.floatPos === 'top') fl.classList.add('snt-lang-switch--top');
    if (Number(CFG.floatBottom) > 0) fl.style.bottom = Number(CFG.floatBottom) + 'px';
    document.body.appendChild(fl);
    if ((L === 'en' || L === 'ja') && !document.querySelector('.snt-lang-note')) {
      var note = document.createElement('div'); note.className = 'snt-lang-note';
      if (Number(CFG.floatBottom) > 0) note.style.bottom = (Number(CFG.floatBottom) + 40) + 'px';
      note.textContent = L === 'ja' ? '表示価格は米ドル建て（錨定レート US$1＝NT$' + USD_TWD + '）。参考として台湾ドル表示を併記。' : 'Prices shown in USD at the anchored rate US$1 = NT$' + USD_TWD + ', with TWD reference in parentheses.';
      document.body.appendChild(note);
    }
  }

  /* ---------- 套用流程 ---------- */

  var scheduled = 0;
  function processMany(list) { for (var i = 0; i < list.length; i++) process(list[i]); }
  function apply(root) {
    DBG.applies++;
    document.documentElement.setAttribute('lang', langTag());
    if (Object.prototype.toString.call(root) === '[object Array]') processMany(root); else process(root || document.body);
    if (!root) { processMeta(); linkLang(); }
  }
  var queue = [], scheduled = 0;
  function flush() {
    scheduled = 0;
    var list = queue; queue = [];
    if (list.length) apply(list);
  }
  function schedule(nodes) {
    queue = queue.concat(nodes);
    if (!scheduled) scheduled = setTimeout(flush, 60);
  }
  function observe() {
    if (!window.MutationObserver) return;
    var mo = new MutationObserver(function (ms) {
      var pending = [];
      for (var i = 0; i < ms.length; i++) {
        var m = ms[i];
        if (m.type === 'childList') for (var k = 0; k < m.addedNodes.length; k++) if (m.addedNodes[k].nodeType === 1 || m.addedNodes[k].nodeType === 3) pending.push(m.addedNodes[k]);
        if (m.type === 'characterData') pending.push(m.target);
      }
      if (pending.length) schedule(pending);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }
  function hreflang() {
    var head = document.head; if (!head) return;
    var canonical = document.querySelector('link[rel="canonical"]');
    var base = canonical ? canonical.getAttribute('href') : location.origin + location.pathname;
    if (head.querySelector('link[rel="alternate"][hreflang]')) return;
    [['zh-Hant', ''], ['zh-Hans', '?hl=zh-Hans'], ['en', '?hl=en'], ['ja', '?hl=ja'], ['x-default', '']].forEach(function (o) {
      var l = document.createElement('link'); l.setAttribute('rel', 'alternate'); l.setAttribute('hreflang', o[0]);
      l.setAttribute('href', base + o[1]); head.appendChild(l);
    });
  }

  var booted = false;
  function boot() {
    if (booted) return; booted = true;
    hreflang();
    mount();
    if (L !== DEFAULT) { apply(); if (CFG.observe !== false) observe(); }
    else document.documentElement.setAttribute('lang', 'zh-Hant');
  }
  window.SNT_i18n = {
    get lang() { return L; }, get conv() { return !!CONV; }, dbg: DBG, set: navTo, apply: apply, t: function (s) { var r = lookup(s); return r === null ? s : r; }, usdTwd: USD_TWD,
    coverage: function () {
      var hit = 0, miss = 0, w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT), n;
      while ((n = w.nextNode())) {
        if (!n.nodeValue || skipNode(n)) continue;
        if (n.__sntSrc !== undefined || hasCJK(n.nodeValue)) { if (lookup(n.__sntSrc || n.nodeValue) !== null) hit++; else miss++; }
      }
      return { lang: L, hit: hit, miss: miss };
    }
  };
  /* 舊版 tower Sntl10n 相容殼 */
  window.Sntl10n = { apply: function () { apply(); }, mount: mount, dict: DICT, nav: navTo, get lang() { return L === 'zh-Hant' ? 'zh' : L; } };
  function when() { if (CFG.defer) { if (document.readyState === 'complete') setTimeout(boot, 150); else window.addEventListener('load', function () { setTimeout(boot, 150); }); } else boot(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', when); else when();
})();
