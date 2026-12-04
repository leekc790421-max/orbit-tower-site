/* 光曦星閣 PWA bootstrap — 註冊 SW + head 補齊 + 安裝提示（比照 cosmosphere-vip） */
(function () {
  if (window.__SNT_PWA__) return; window.__SNT_PWA__ = 1;
  var CFG = { short: "光曦星閣", theme: "#2563EB" };
  var doc = document, head = doc.head;
  function add(tag, attrs) { var el = doc.createElement(tag); for (var k in attrs) el.setAttribute(k, attrs[k]); head.appendChild(el); return el; }

  // 1) head 補齊（頁面未靜態寫入時動態補）
  if (!doc.querySelector('link[rel="manifest"]')) add('link', { rel: 'manifest', href: '/manifest.webmanifest' });
  if (!doc.querySelector('meta[name="theme-color"]')) add('meta', { name: 'theme-color', content: CFG.theme });
  if (!doc.querySelector('link[rel="apple-touch-icon"]')) add('link', { rel: 'apple-touch-icon', href: '/icons/icon-180.png' });
  if (!doc.querySelector('meta[name="apple-mobile-web-app-capable"]')) {
    add('meta', { name: 'apple-mobile-web-app-capable', content: 'yes' });
    add('meta', { name: 'apple-mobile-web-app-status-bar-style', content: 'black-translucent' });
    add('meta', { name: 'apple-mobile-web-app-title', content: CFG.short });
  }

  // 2) Service Worker
  if ('serviceWorker' in navigator) {
    var reg = function () { navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {}); };
    if (doc.readyState === 'complete') reg(); else window.addEventListener('load', reg);
  }

  // 3) 安裝提示：Android 攔 beforeinstallprompt；iOS 顯示「分享→加入主畫面」教學
  try {
    if (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone) return;
    if (location.pathname.indexOf('/admin') === 0) return;
    var KEY = 'pwa_banner_dismissed_at';
    if (Date.now() - Number(localStorage.getItem(KEY) || 0) < 7 * 24 * 3600 * 1000) return;
    var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
    var deferred = null, shown = false;
    var css = doc.createElement('style');
    css.textContent = '.snt-pwa-banner{position:fixed;left:10px;bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:9999;max-width:min(340px,calc(100vw - 24px));display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.97);border:1px solid #3B82F655;border-radius:16px;box-shadow:0 14px 44px rgba(15,23,42,.22);padding:10px 12px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}@media(min-width:768px){.snt-pwa-banner{display:none}}.snt-pwa-banner img{border-radius:10px;flex-shrink:0}.snt-pwa-txt{display:flex;flex-direction:column;gap:1px;min-width:0}.snt-pwa-txt b{font-size:13px;color:#0F172A}.snt-pwa-txt span{font-size:11.5px;color:#64748B}.snt-pwa-go{background:linear-gradient(135deg,#3B82F6,#1D4ED8);color:#fff;border:0;border-radius:10px;padding:9px 14px;font-weight:800;font-size:13px;cursor:pointer;min-height:40px;flex-shrink:0}.snt-pwa-x{background:none;border:0;color:#94A3B8;font-size:18px;line-height:1;cursor:pointer;padding:4px 6px;flex-shrink:0}';
    doc.head.appendChild(css);
    function show(withBtn) {
      if (shown) return; shown = true;
      var b = doc.createElement('div'); b.className = 'snt-pwa-banner';
      b.setAttribute('role', 'dialog'); b.setAttribute('aria-label', '安裝 ' + CFG.short);
      b.innerHTML = '<img src="/icons/icon-192.png" alt="" width="40" height="40">' +
        '<div class="snt-pwa-txt"><b>安裝「' + CFG.short + '」到主畫面</b><span>' +
        (withBtn ? '像 App 一樣全螢幕使用，離線也能開' : '點下方 分享（⬆︎）→ 選「加入主畫面」') +
        '</span></div>' + (withBtn ? '<button class="snt-pwa-go">安裝</button>' : '') +
        '<button class="snt-pwa-x" aria-label="關閉">×</button>';
      b.querySelector('.snt-pwa-x').onclick = function () { localStorage.setItem(KEY, String(Date.now())); b.remove(); };
      var go = b.querySelector('.snt-pwa-go');
      if (go) go.onclick = function () {
        if (!deferred) return;
        deferred.prompt();
        deferred.userChoice.then(function () { localStorage.setItem(KEY, String(Date.now())); });
        deferred = null; b.remove();
      };
      doc.body.appendChild(b);
    }
    if (isIOS) setTimeout(function () { show(false); }, 8000);
    else window.addEventListener('beforeinstallprompt', function (e) {
      e.preventDefault(); deferred = e; setTimeout(function () { show(true); }, 6000);
    });
  } catch (err) {}
})();
