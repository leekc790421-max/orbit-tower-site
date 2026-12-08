/* XD Funnel v1.0 — 客源引流口共用模組（前端 only）
 * 規格來源：ZAI-客源引流口指令（2026-12-09）
 *   1. 來源碼 r：第一觸及寫 localStorage「xd_ft」（30 天）；後續點擊只追加「xd_lt」，不覆蓋第一觸及。
 *   2. 跨站連結自動帶「目前的 r」（URL > xd_ft > 站內預設）；utm 缺的補上、呼叫端既有的不洗掉。
 *   3. 名單事件固定欄位：site,path,r,utm_source,utm_medium,utm_campaign,utm_content,cta,offer,contact_channel,consent,ts
 *      無後端串接時寫 localStorage「xd_lead_last」＋console。TODO: 接入既有名單庫
 *   4. LINE：點擊前先把該站的 r 記進 xd_ft／xd_lt；按鈕旁小字「加入後請傳送：來源 <r>」。
 *   5. 不送任何網路請求、不加廣告像素（Meta／Google Ads／TikTok）、不改既有頁面邏輯；載入失敗不影響頁面。
 */
(function () {
  'use strict';
  if (window.__XD_FUNNEL__) return;
  window.__XD_FUNNEL__ = true;

  var CFG = Object.assign({ site: 'tower.xingdeng.tw', defaultR: 'tower_hero_trial', lineNoteR: 'tower_line', noteLine: true }, window.XD_FUNNEL || {});
  var SITE = CFG.site || location.hostname;
  var DEFAULT_R = CFG.defaultR || '';
  var LINE_NOTE_R = CFG.lineNoteR || '';
  var NOTE_LINE = CFG.noteLine !== false && !!LINE_NOTE_R;
  var DAY = 864e5;
  var UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'];

  function safe(fn) { try { return fn(); } catch (e) { return null; } }

  var P = { r: '', utm: {} };
  safe(function () {
    var q = new URLSearchParams(location.search);
    P.r = String(q.get('r') || '').toLowerCase().trim().slice(0, 60);
    UTM_KEYS.forEach(function (k) {
      var v = q.get(k);
      if (v) P.utm[k] = String(v).slice(0, 80);
    });
  });

  function readFT() { return safe(function () { return JSON.parse(localStorage.getItem('xd_ft') || 'null'); }) || null; }

  function remember(r, extra) {
    safe(function () {
      var now = Date.now();
      var ft = readFT();
      if (!ft || !ft.ts || now - ft.ts > 30 * DAY) {
        localStorage.setItem('xd_ft', JSON.stringify({ ts: now, r: r, utm: P.utm, path: location.pathname, site: SITE }));
      }
      var lt = safe(function () { return JSON.parse(localStorage.getItem('xd_lt') || '[]'); }) || [];
      var rec = { ts: now, r: r, utm: P.utm, path: location.pathname };
      if (extra) rec.cta = extra;
      lt.push(rec);
      if (lt.length > 50) lt = lt.slice(-50);
      localStorage.setItem('xd_lt', JSON.stringify(lt));
    });
  }

  /* 有 r 或 utm 進站：記第一觸及（不覆蓋）＋追加 xd_lt */
  if (P.r || Object.keys(P.utm).length) remember(P.r);

  function currentR() {
    if (P.r) return P.r;
    var ft = readFT();
    return (ft && ft.r) ? ft.r : '';
  }

  function withR(url, fallbackR) {
    var use = currentR() || fallbackR || '';
    if (!use) return url;
    try {
      var u = new URL(url, location.origin);
      if (u.hostname.replace(/^www\./, '') === location.hostname.replace(/^www\./, '')) return url;
      if (u.searchParams.get('r')) return u.toString();
      u.searchParams.set('r', use);
      /* utm 缺的補上；既有值一律不覆蓋 */
      if (!u.searchParams.get('utm_source')) {
        UTM_KEYS.forEach(function (k) { if (P.utm[k] && !u.searchParams.get(k)) u.searchParams.set(k, P.utm[k]); });
      }
      return u.toString();
    } catch (e) { return url; }
  }

  /* 名單事件：欄位固定 12 欄，consent 只有使用者勾選才為 true */
  function lead(ev) {
    ev = ev || {};
    var ft = readFT() || {};
    var fu = ft.utm || {};
    var evt = {
      site: ev.site || location.hostname,
      path: location.pathname,
      r: String(ev.r || currentR() || '').slice(0, 60),
      utm_source: ev.utm_source || P.utm.utm_source || fu.utm_source || '',
      utm_medium: ev.utm_medium || P.utm.utm_medium || fu.utm_medium || '',
      utm_campaign: ev.utm_campaign || P.utm.utm_campaign || fu.utm_campaign || '',
      utm_content: ev.utm_content || P.utm.utm_content || fu.utm_content || '',
      cta: String(ev.cta || '').slice(0, 60),
      offer: String(ev.offer || '').slice(0, 40),
      contact_channel: ['form', 'line', 'email'].indexOf(ev.contact_channel) > -1 ? ev.contact_channel : 'form',
      consent: ev.consent === true,
      ts: new Date().toISOString()
    };
    if (window.dataLayer && window.dataLayer.push) {
      window.dataLayer.push(Object.assign({ event: 'xd_lead' }, evt));
    } else {
      safe(function () { console.log('XD_LEAD', evt); }); /* TODO: 接入既有名單庫 */
    }
    safe(function () { localStorage.setItem('xd_lead_last', JSON.stringify(evt)); });
    return evt;
  }

  function isXingdengHost(h) { return h === 'xingdeng.tw' || /(^|\.)xingdeng\.tw$/.test(h); }

  /* 跨站連結自動帶 r（既有 r / 同站 / 非星燈網域一律不動） */
  function carry() {
    var links = document.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var href = a.getAttribute('href') || '';
      if (!href || a.hasAttribute('data-xd-no-carry')) continue;
      if (/^(mailto:|tel:|javascript:|#)/i.test(href)) continue;
      var u = safe(function () { return new URL(href, location.origin); });
      if (!u) continue;
      if (u.hostname.replace(/^www\./, '') === location.hostname.replace(/^www\./, '')) continue;
      if (!isXingdengHost(u.hostname)) continue;
      var next = withR(u.toString(), a.getAttribute('data-xd-r-fallback') || DEFAULT_R);
      if (next && next !== href) a.setAttribute('href', next);
    }
  }

  function isLine(a) { return /line\.me|lin\.ee/i.test(a.getAttribute('href') || ''); }

  /* LINE 按鈕旁小字（只處理載入時已在 DOM 的連結，不碰動態注入的 widget） */
  function lineNotes() {
    if (!NOTE_LINE) return;
    safe(function () {
      var st = document.createElement('style');
      st.textContent = '.xd-line-note{display:block;font-size:12px;opacity:.72;margin-top:4px;letter-spacing:.02em}';
      document.head.appendChild(st);
    });
    document.querySelectorAll('a[href]').forEach(function (a) {
      if (!isLine(a)) return;
      if (a.nextElementSibling && a.nextElementSibling.classList && a.nextElementSibling.classList.contains('xd-line-note')) return;
      if (a.closest('.xd-no-note')) return;
      var s = document.createElement('span');
      s.className = 'xd-line-note';
      s.textContent = '加入後請傳送：來源 ' + (currentR() || LINE_NOTE_R);
      (a.parentNode || document.body).insertBefore(s, a.nextSibling);
    });
  }

  /* 點 LINE 前先記下該站的 r（xd_ft 不覆蓋、xd_lt 追加 line_click） */
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a') : null;
    if (!a || !isLine(a)) return;
    remember(currentR() || LINE_NOTE_R, 'line_click');
  }, true);

  function boot() { carry(); lineNotes(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
  window.addEventListener('load', boot); /* 涵蓋 snt-family 等延遲注入的跨站連結（冪等） */

  window.xdFunnel = { currentR: currentR, withR: withR, lead: lead, params: P };
})();
