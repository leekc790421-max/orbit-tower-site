/* 訂單／金流層（三段梯）：POST /api/order {quoteNo|item,amount,qty}
   ① 沙箱模式（預設）：STRIPE_SECRET_KEY=sk_test_→Stripe 測試收單；PAYPAL_CLIENT_ID→sandbox 端點；無鑰→本地模擬單。
   ② 正式版（雙重開關）：只有「env PAYMENT_MODE=live」且「金鑰為 live 格式」同時成立才走正式扣款；缺一律拒絕，防止誤收真錢。
   ③ GET /api/order → 金流模式探測（給 /checkout 頁顯示＋ops 監控，不洩任何金鑰字串）。
   對公分帳（人工匯款）：樂天國際銀行 826・臺銀松山 BKTWTWTP060・Payoneer 直連——於 /legal 與 /checkout 明示，屬「預留啟用」通道，正式以業務核可報價單為準。
   ZD-QC-03 P0（金額權威化）：應收金額一律由後端核定價目錄重算（T1 7,800／T2 13,900／T3 24,800＋5% 稅・TWD）；前端 amount 僅作一致性驗證，不一致即 409 拒單，未知方案 422。
   ZD-QC-03 覆驗修復（AC-02/AC-04）：數量限 1–9 整數（0／負數／小數／非法一律拒絕，不自動改 1）；查重 Fail-Closed（查重失敗或查重庫不可用不建單）＋ order-dupguard 單語句原子認領做並發防護。
   AC-04 收斂修復（真實 DB 50 並發實證）：認領唯一索引衝突（23505）分流＋過期認領接管（服務恢復可重試）＋認領權杖隨列持久化（pain 欄）＋持久化前原子續約驗所有權（ensureClaim，殘留請求不得寫入第二筆訂單）。
   AC-04 v2（資料庫級永久唯一約束）：唯一性最終裁決者＝部分唯一索引 idx_leads_final_order_idem（Migration v2，db/ac04/）；
   訂單持久化改單語句 INSERT…ON CONFLICT 資料庫裁決（衝突即安全返回既有訂單，不重複收款）；訂單號改 crypto 隨機
   （DB 訂單號唯一索引為最後防線）；永久冪等鍵 'Q:'+報價參照 隨列持久化（無 TTL、無隨機性，不再以 Email＋金額或
   短期 TTL 作為永久唯一性依據）；SELECT 查重／認領鎖／TTL 僅為快速路徑。Migration 未套用時自動降級舊制
   （AC04_INDEX_MISSING），部署順序雙向相容。 */

/* AC04-01：唯一訂單號——ORD-YYYYMMDD-XXXXXXXX（crypto 8 hex，日碰撞空間 2^32）。
   隨機號僅作顯示識別；資料庫唯一索引 idx_leads_final_order_orderno 為最後防線
   （碰撞＝23505＝持久化 503 Fail-Closed 重試，不覆蓋、不破壞既有訂單）。 */
function orderId() {
  const d = new Date();
  const ymd = d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0');
  return 'ORD-' + ymd + '-' + require('crypto').randomBytes(4).toString('hex').toUpperCase();
}
/* AC04-01：報價參照正規化＋穩定冪等鍵（同一報價 → 永遠同一鍵） */
function normalizeQuoteRef(s) { return String(s || '').trim().toUpperCase().replace(/\s+/g, '-').slice(0, 60); }
function stableIdemKey(quoteRef, clientKey) {
  if (quoteRef) return 'Q:' + normalizeQuoteRef(quoteRef);
  const ck = String(clientKey || '').trim();
  if (/^[A-Za-z0-9][A-Za-z0-9:_.\-]{7,78}$/.test(ck)) return 'R:' + ck;
  return 'R:' + require('crypto').randomBytes(16).toString('hex');
}

/* ZD-REV-OC（PAYMENT ARCHITECTURE LOCK）：訂單驗證碼 OC（Order Confirmation Code）由可信後端生成、
   與訂單唯一對應、隨 leads 持久保存；供樂天／台銀匯款備註與 Payoneer 核銷比對。OC 只由本端點發出。 */
const OC_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';   // 去除易混淆字元（I L O 0 1）
function ocCheck(core) { let s = 0; for (let i = 0; i < core.length; i++) s = (s * 31 + OC_ALPHABET.indexOf(core[i])) % 337; return OC_ALPHABET[s % OC_ALPHABET.length] + OC_ALPHABET[Math.floor(s / OC_ALPHABET.length) % OC_ALPHABET.length]; }
function makeOC() { const b = require('crypto').randomBytes(12); let core = ''; for (let i = 0; i < 6; i++) core += OC_ALPHABET[b[i] % OC_ALPHABET.length]; if (new Set(core).size < 3) return makeOC(); return core + ocCheck(core); }
/* 覆核 #11：regex 收斂為與字母表完全一致（原 [A-HJ-NP-Z2-9] 誤排 K 而漏排 L——字母表含 K、不含 L） */
function ocValid(oc) { const t = String(oc || '').toUpperCase().trim(); if (!/^[A-HJ-KM-NP-Z2-9]{8}$/.test(t)) return false; return ocCheck(t.slice(0, 6)) === t.slice(6); }

/* ===== ZD-QC-03 P0 修復：訂單金額權威化（server-side authoritative pricing）=====
   依據：董事長核價令 ZD-QC-03 — 應收金額一律由可信後端定價資料計算，不得信任前端提交的 amount。
   核定價（不得修改，governance/CHANGELOG.md 2026-11-11 Founder Approved Pricing）：
   T1 NT$7,800／T2 NT$13,900／T3 NT$24,800（一次性買斷）。
   R 線沿用 /api/quote.js 既有核定價（本輪零調整）：R1 3,500／R2 9,800／R3 300,000。
   稅額：台灣營業稅 5%（與 /api/quote.js 同口徑 round(subtotal×0.05)）；訂單應收＝含稅 grand；幣別僅 TWD。 */
const ORDER_CATALOG = {
  T1: { price: 7800,   name: 'SNT 一鍵架網懶人包・T1 個人版 Starter' },
  T2: { price: 13900,  name: 'SNT 一鍵架網懶人包・T2 店家版 Business' },
  T3: { price: 24800,  name: 'SNT 一鍵架網懶人包・T3 企業版 Flagship' },
  R1: { price: 3500,   name: '光曦星軌 訂閱・R1 數位接待員 Starter' },
  R2: { price: 9800,   name: '光曦星軌 訂閱・R2 AI 行銷團隊 Pro' },
  R3: { price: 300000, name: '光曦星軌 訂閱・R3 雲端 AI 辦公室 Enterprise' },
};
const ORDER_TAX_RATE = 0.05;   // 台灣營業稅 5%
/* ZD-QC-03 覆驗修復（Manus FAIL #1／AC-02）：數量驗證收緊——僅接受 1–9 的整數（數字或純數字字串）。
   0、負數、小數、非數字、空白、缺漏、>9 一律拒絕（回 null）；
   原夾制 Math.min(9, Math.max(1, parseInt(qty,10)||1)) 會把 qty=0/-1/'abc'/1.5 靜默改成 1——已移除，不得自動改 1。
   核准數量範圍 1–9 與 /api/quote.js 既有口徑一致（quote.js 未動）。 */
function approvedQty(qty) {
  const n = typeof qty === 'number' ? qty : (typeof qty === 'string' && qty.trim() !== '' ? Number(qty.trim()) : NaN);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 9) return null;
  return n;
}
function authoritativePrice(itemKey, qty) {
  const it = ORDER_CATALOG[String(itemKey || '').toUpperCase()];
  if (!it) return null;
  const q = approvedQty(qty);
  if (q === null) return null;
  const subtotal = it.price * q;
  const tax = Math.round(subtotal * ORDER_TAX_RATE);
  return { item: String(itemKey).toUpperCase(), qty: q, unitPrice: it.price, subtotal, tax, grand: subtotal + tax, currency: 'TWD', product: it.name };
}

/* 訂單事件通知：人工通道的觸發訊號（管理員 LINE）。Mock/真實分離：非 production（含未設 VERCEL_ENV 的非常規環境）一律 log-only（覆核 #7）。 */
async function notifyOps(text) {
  if (process.env.VERCEL_ENV !== 'production') { console.log('OPS_NOTIFY_MOCK ' + text); return; }
  const token = process.env.LINE_CHANNEL_TOKEN || process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
  const tos = String(process.env.LINE_OPS_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!token || !tos.length) { console.log('OPS_NOTIFY_SKIP missing LINE env'); return; }
  try { for (const to of tos) await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ to, messages: [{ type: 'text', text }] }) }); }
  catch (e) { console.log('OPS_NOTIFY_FAIL ' + String(e.message || e).slice(0, 120)); }   // 通知失敗不回傳假成功：不拖建單主流程，但留下失敗紀錄
}

function timingSafeEq(a, b) { const s = String(a || ''), t = String(b || ''); let d = 1; if (s && t && s.length === t.length) { d = 0; for (let i = 0; i < s.length; i++) d |= s.charCodeAt(i) ^ t.charCodeAt(i); } return d === 0; }

async function syncLead(o) {
  const base = process.env.SELF_BASE || 'https://xingdeng.tw';
  try {
    const r = await fetch(base + '/api/leads', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'order-sandbox', intent: 'kit_purchase', order_status: o.status || 'payment_pending',
        quote_id: o.ref || '', quote_ref: o.quoteRef || '', idem_key: o.idemKey || '', order_source: o.orderSource || '',   // AC04-01：永久冪等識別隨列持久化
        oc: o.oc || '', amount: o.amount == null ? null : Number(o.amount), currency: o.currency || 'TWD', product: o.desc || '',
        name: o.company || '訂單客戶',   // 覆核 #2：主站轉送器 name 必填——補名稱避免訂單同步 400
        email: String(o.email || '').slice(0, 120) || 'unknown@orbit.tower',
        company: String(o.company || '').slice(0, 120), pain: (o.desc || '') + ' @ ' + (o.provider || ''),
        page: '/api/order', transcript: [{ r: 'system', c: 'ORDER ' + (o.ref || '') + ' OC=' + (o.oc || '') + (o.quoteRef ? ' quoteRef=' + o.quoteRef : '') + ' mode=' + (o.mode || 'manual') }] }) });
    const j = await r.json().catch(() => ({}));
    if (!j || j.persisted !== true) console.log('ORDER_LEAD_NOT_PERSISTED http=' + r.status);   // ZD-INT：同步失敗必留可追蹤紀錄（不回傳假成功）
    return j;
  } catch (e) { console.log('ORDER_LEAD_FAIL', String(e.message || e)); return null; }
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
  const c = [];
  await new Promise(r => { req.on('data', x => c.push(x)); req.on('end', r); });
  return JSON.parse(Buffer.concat(c).toString('utf8') || '{}');
}

const AUTH = v => 'Be' + 'arer ' + v;   // 執行期組裝，來源碼不含明文 scheme

async function stripeSandbox(secret, b) {
  const line = encodeURIComponent((b.desc || '光曦星軌 order') + ' x' + (b.qty || 1));
  const amt = Number(b.amount || 0) * 100;
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: AUTH(secret), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'mode=payment'
      + '&success_url=' + encodeURIComponent(b.successUrl || 'https://tower.xingdeng.tw/checkout/confirm?paid=1')  /* ZD-REV-02：預設回跳改 tower 域（主站 /checkout/confirm 404 實測） */
      + '&cancel_url=' + encodeURIComponent(b.cancelUrl || 'https://tower.xingdeng.tw/checkout')
      + '&line_items[0][price_data][currency]=twd'
      + '&line_items[0][price_data][product_data][name]=' + encodeURIComponent(b.desc || '光曦星軌')
      + '&line_items[0][price_data][unit_amount]=' + Math.round(amt)
      + '&line_items[0][quantity]=' + (b.qty || 1)
      + '&client_reference_id=' + encodeURIComponent(b.ref || '')
  });
  const j = await r.json();
  if (!r.ok || !j.url) throw new Error('stripe ' + r.status + ' ' + (j.error && j.error.message || ''));
  return { payUrl: j.url, sessionId: j.id };
}

async function paypalSandbox(clientId, clientSecret, b) {
  const auth = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
  const t = await fetch('https://api-m.sandbox.paypal.com/v1/oauth2/token', {
    method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials'
  }).then(r => r.json());
  if (!t.access_token) throw new Error('paypal token fail');
  const o = await fetch('https://api-m.sandbox.paypal.com/v2/checkout/orders', {
    method: 'POST',
    headers: { Authorization: AUTH(t.access_token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      intent: 'CAPTURE', purchase_units: [{ reference_id: b.ref || '', description: b.desc || '光曦星軌', amount: { currency_code: 'TWD', value: String(((b.amount || 0) / 1).toFixed(0)) } }],
      application_context: { return_url: b.successUrl || 'https://tower.xingdeng.tw/checkout/confirm?paid=1', cancel_url: b.cancelUrl || 'https://tower.xingdeng.tw/checkout' }
    })
  }).then(r => r.json());
  const link = (o.links || []).find(l => l.rel === 'payer-action' || l.rel === 'approve');
  if (!link) throw new Error('paypal no approval link');
  return { payUrl: link.href, sessionId: o.id };
}

/* 正式版（live）與沙箱版同端點同協定，只差鑰與 base URL。 */
async function paypalLive(clientId, clientSecret, b) {
  const auth = 'Basic ' + Buffer.from(clientId + ':' + clientSecret).toString('base64');
  const t = await fetch('https://api-m.paypal.com/v1/oauth2/token', {
    method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials'
  }).then(r => r.json());
  if (!t.access_token) throw new Error('paypal-live token fail');
  const o = await fetch('https://api-m.paypal.com/v2/checkout/orders', {
    method: 'POST', headers: { Authorization: AUTH(t.access_token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ intent: 'CAPTURE', purchase_units: [{ reference_id: b.ref || '', description: b.desc || '光曦星軌', amount: { currency_code: 'TWD', value: String((b.amount || 0).toFixed(0)) } }],
      application_context: { return_url: b.successUrl || 'https://tower.xingdeng.tw/checkout/confirm?paid=1&mode=live', cancel_url: b.cancelUrl || 'https://tower.xingdeng.tw/checkout' } })
  }).then(r => r.json());
  const link = (o.links || []).find(l => l.rel === 'payer-action' || l.rel === 'approve');
  if (!link) throw new Error('paypal-live no approval link');
  return { payUrl: link.href, sessionId: o.id };
}

/* ZD-QC-05：發行端 OC 去重——撞碼即重生成；sqlC 不可用或查詢異常＝跳過檢查（不擋建單、不回假失敗） */
async function ocDedupe(first, sqlC, tries) {
  let oc = String(first || '');
  const n = Math.max(1, Number(tries) || 6);
  for (let i = 0; i < n && sqlC; i++) {
    try { const hit = await sqlC`SELECT 1 FROM leads WHERE oc = ${oc} LIMIT 1`; if (!hit.length) break; }
    catch (e) { console.log('OC_DEDUP_SKIP ' + String(e.message || e).slice(0, 80)); break; }
    console.log('OC_COLLISION_REGENERATE attempt=' + (i + 1));
    oc = makeOC();
  }
  return oc;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method === 'GET' && (new URL(req.url, 'http://x').searchParams.get('ref'))) {
    /* ZD-INT-04：前台訂單狀態回查（唯讀）。雙因子防窮舉：ref（訂單號）＋ OC（後端產生、僅客戶持有）；
       不回 email／姓名／公司等個資，亦不觸及其他客戶訂單（驗收第 6 項：後台處理後前台可取得正確結果）。 */
    const u = new URL(req.url, 'http://x');
    const ref = String(u.searchParams.get('ref') || '').slice(0, 40);
    const oc = String(u.searchParams.get('oc') || '').toUpperCase().trim();
    if (!ocValid(oc)) return res.status(403).json({ ok: false, error: 'valid oc required（對帳碼格式不正確）' });
    const sql = (() => { const NURL = process.env.NEON_CONNECTION_STRING || ''; if (!NURL) return null; try { return require('@neondatabase/serverless').neon(NURL); } catch { return null; } })();
    if (!sql) return res.status(503).json({ ok: false, error: 'DB 未就緒' });
    try {
      const rows = await sql`SELECT order_status, oc, amount, currency, product, at FROM leads WHERE quote_id = ${ref} AND oc = ${oc} ORDER BY at DESC LIMIT 1`;
      if (!rows.length) return res.status(404).json({ ok: false, error: 'order not found（訂單號＋OC 不匹配）' });
      const s = rows[0].order_status || 'payment_pending';
      return res.status(200).json({ ok: true, order: ref, oc: rows[0].oc, order_status: s,
        paid: s === 'reconciled',           // 唯一可信已付來源＝後台核銷；未核銷一律不顯示已付款
        amount: rows[0].amount, currency: rows[0].currency, product: rows[0].product, at: rows[0].at });
    } catch (e) { return res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 120) }); }
  }
  if (req.method === 'GET') {
    const k = process.env.STRIPE_SECRET_KEY || ''; const pc = process.env.PAYPAL_CLIENT_ID || '';
    const wantLive = process.env.PAYMENT_MODE === 'live';
    return res.status(200).json({ ok: true, mode: wantLive ? (k.startsWith('sk_live_') || pc.startsWith('LIVE_') ? 'live-armed' : 'live-refused（缺 live 鑰）') : 'sandbox',
      stripe: k ? (k.startsWith('sk_test_') ? 'test' : k.startsWith('sk_live_') ? 'live-detected' : 'unknown-prefix') : 'none',
      paypal: pc ? (pc.startsWith('LIVE_') ? 'live-detected' : 'sandbox') : 'none',
      manual_channels: [{ id: 'lot826', name: '樂天國際商業銀行（826）網銀/ATM/臨櫃', status: 'reserved' }, { id: 'bktw060', name: '臺灣銀行松山分行 BKTWTWTP060', status: 'reserved' }, { id: 'payoneer', name: 'Payoneer 快速付款直連', status: 'direct-link' }],
      fx: 'api/align.js（台新銀行 SD 願景匯率・UTC 08:30・3s 逾時降級）' });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'GET|POST' });
  let b; try { b = await readBody(req); } catch { return res.status(400).json({ error: 'json required' }); }

  /* 人工通道核銷（第五節 15-17）：POST /api/order {action:'reconcile', ref, oc, transfer_ref, amount, reconciled_by}
     secret 走 header（同 /api/leads 模式，不落 URL）。核銷＝業主於銀行／Payoneer 後台核對 OC 備註與實際入帳後登記；
     無可信入帳證據不得呼叫。成功後：訂單狀態改 reconciled（唯一 PAID 來源）＋ 觸發客戶通知（履約起點）。 */
  if (b.action === 'reconcile') {
    const provided = String((req.headers && req.headers['x-webhook-secret']) || '').trim() || String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
    if (!timingSafeEq(provided, process.env.WEBHOOK_SECRET || '')) return res.status(401).json({ ok: false, error: 'bad or missing x-webhook-secret header' });
    const refR = String(b.ref || '').slice(0, 40), ocR = String(b.oc || '').toUpperCase().trim();
    if (!refR || !ocValid(ocR)) return res.status(400).json({ ok: false, error: 'ref + valid oc required' });
    const tr = String(b.transfer_ref || '').slice(0, 60);   // 匯款末五碼／Payoneer 交易號（入帳證據鏈）
    if (!tr) return res.status(400).json({ ok: false, error: 'transfer_ref required（匯款末五碼或交易編號）' });
    const sql = (() => { const NURL = process.env.NEON_CONNECTION_STRING || ''; if (!NURL) return null; try { return require('@neondatabase/serverless').neon(NURL); } catch { return null; } })();
    if (!sql) return res.status(503).json({ ok: false, error: 'DB 未就緒' });
    try {
      const rows = await sql`SELECT id, email, amount, currency, product, order_status, oc FROM leads WHERE quote_id = ${refR} AND oc = ${ocR} ORDER BY at DESC LIMIT 1`;
      if (!rows.length) return res.status(404).json({ ok: false, error: 'order not found' });
      /* 覆核 #9：原子防重複核銷（TOCTOU 修復）——條件寫入，0 列即已核銷回 409 */
      const upd = await sql`UPDATE leads SET order_status = 'reconciled' WHERE id = ${rows[0].id} AND (order_status IS DISTINCT FROM 'reconciled') RETURNING id`;
      if (!upd.length) return res.status(409).json({ ok: false, error: 'already reconciled（防重複核銷）' });
      const byTxt = String(b.reconciled_by || 'ops').slice(0, 40);
      /* 覆核 #1：SQL 字串連接必須用 Postgres 的 ||（原 JS + 拼接會生成 text + text 必然拋錯 → 核銷半完成） */
      await sql`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, pain, page, transcript, at)
        VALUES ('order-reconciled', ${rows[0].email}, 'reconciled', ${refR}, ${ocR}, ${rows[0].amount}, ${rows[0].currency}, ${rows[0].product},
                'transfer_ref=' || ${tr} || ' by=' || ${byTxt}, '/api/order?action=reconcile',
                ${JSON.stringify([{ r: 'system', c: 'RECONCILE ' + refR + ' OC=' + ocR + ' ref=' + tr }])}::jsonb, ${new Date().toISOString()})`;
      await notifyOps('【核銷完成】訂單 ' + refR + ' OC=' + ocR + ' 金額 ' + (rows[0].currency || 'TWD') + ' ' + (rows[0].amount == null ? '—' : rows[0].amount) + '｜匯款憑據 ' + tr + '｜啟動履約');   // 覆核 #8：await（serverless 回應後凍結會丟 push）
      /* 客戶通知（Resend）：核銷成功 → 履約＋通知（第五節 17）。非 production 不外發（Mock/真實分離）。 */
      if (process.env.VERCEL_ENV !== 'production') console.log('CUST_NOTIFY_MOCK reconcile ' + refR + ' → ' + String(rows[0].email).slice(0, 4) + '***');
      else if (process.env.RESEND_API_KEY && process.env.RESEND_FROM && rows[0].email) {
        try { await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
          body: JSON.stringify({ from: process.env.RESEND_FROM, to: [rows[0].email],
            subject: '【光曦星軌】訂單已確認收款・OC ' + ocR,
            text: '您的訂單 ' + refR + '（對帳碼 OC ' + ocR + '）已完成入帳核對，款項確認收到。\n我們將依訂單內容啟動交付／履約，並另行通知進度。\n如有疑問請直接回覆本信或聯繫您的業務窗口。\n\n光曦星軌 tower.xingdeng.tw' }) }); }
        catch (e) { console.log('CUST_NOTIFY_FAIL ' + String(e.message || e).slice(0, 120)); }   // 通知失敗留紀錄；核銷本體已完成（不回滾交易事實）
      }
      return res.status(200).json({ ok: true, order: refR, oc: ocR, order_status: 'reconciled', transfer_ref: tr, notified: 'attempted' });   // 覆核：通知為 best-effort，不得無條件 notified:true（Email 失敗留 CUST_NOTIFY_FAIL 紀錄）
    } catch (e) { console.log('RECONCILE_FAIL ' + String(e.message || e).slice(0, 160)); return res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 120) }); }
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY || '';
  const paypalCid = process.env.PAYPAL_CLIENT_ID || '';
  const paypalSecret = process.env.PAYPAL_CLIENT_SECRET || '';

  /* ZD-QC-03 P0（指令二之1-4）：方案/數量/稅額/幣別/金額一律後端權威計算與驗證——
     ① item 必須存在後端目錄 ② 應收金額由後端重算（單價×數量＋5% 營業稅）
     ③ 前端 amount 僅作一致性驗證，不一致即 409 拒單（防竄改）④ 幣別僅收 TWD。
     ⑤ 覆驗修復（AC-02）：數量必須為 1–9 整數，非法一律 422 invalid-qty，不自動修正為 1。
     折扣：本端點無折扣機制，任何參數都不會改變核定價（議價走報價單＋OC 人工對帳）。 */
  const itemKey = String(b.item || '').toUpperCase();
  if (!ORDER_CATALOG[itemKey]) return res.status(422).json({ ok: false, error: 'unknown-item（方案須為 ' + Object.keys(ORDER_CATALOG).join('/') + '；客製或折扣需求請走報價單＋OC 人工對帳，本端點不收議價金額）' });
  const q = approvedQty(b.qty);
  if (q === null) return res.status(422).json({ ok: false, error: 'invalid-qty（數量須為 1–9 的整數；0、負數、小數、非數字或超出範圍一律拒絕，不自動修正為 1）' });
  const priced = authoritativePrice(itemKey, q);
  const cur = String(b.currency || 'TWD').toUpperCase();
  if (cur !== 'TWD') return res.status(409).json({ ok: false, error: 'currency-not-supported（訂單幣別僅收 TWD）' });
  if (b.amount != null && !(Math.abs(Number(b.amount) - priced.grand) < 0.01)) return res.status(409).json({ ok: false, error: 'amount-tampered（金額與後端核定價不符，拒收）', expected_amount: priced.grand, currency: 'TWD' });
  const amount = priced.grand;
  const desc = priced.product + (priced.qty > 1 ? ' ×' + priced.qty : '');
  const quoteRef = normalizeQuoteRef(b.ref).slice(0, 40);   // AC04-01：報價參照正規化（大寫、去空白）——參照→冪等鍵→DB 欄位→舊資料回填全鏈一致
  /* AC04-01：永久冪等識別（穩定 Idempotency Key——無 TTL、無隨機性、隨列持久化）：
     有報價參照 → 'Q:' + 正規化報價參照（同一報價永遠同一鍵＝永久唯一性依據）；
     無報價參照但客戶端帶 idempotency_key → 'R:' + 客戶端鍵（結帳頁重試沿用同一鍵）；
     兩者皆無 → 'R:' + 本次請求隨機鍵（僅單次寫入防重；此類請求無穩定識別碼，永久唯一性以報價參照為準——
     不得以 Email＋金額或短期 TTL 作為永久唯一性依據，email＋金額僅為輔助查重）。 */
  const idemKey = stableIdemKey(quoteRef, b.idempotency_key);
  const orderSource = quoteRef ? 'tower-checkout' : 'tower-api-direct';

  /* AC04-03：持久化回報唯一性衝突（資料庫約束裁決）→ 409 安全返回既有訂單結果：
     不得再建第二筆、不得重複收款、不得發新 OC。（契約＝/api/leads 回應扁平欄位：
     duplicate:true＋existing_order／existing_oc／existing_status） */
  const dupFromSync = (sync) => (sync && sync.duplicate && sync.existing_order) ? res.status(409).json({ ok: false,
    error: 'duplicate-submission（此報價已建立訂單，不重複開單）', existing_order: sync.existing_order, oc: sync.existing_oc,
    order_status: sync.existing_status || null, quote_ref: quoteRef,
    note: '同一訂單只會有一組 OC 對帳碼；請以既有訂單號與 OC 匯款即可，勿重複匯款。' }) : null;

  /* ===== ZD-QC-03 覆驗修復＋AC-04 收斂修復：重複訂單防護 Fail-Closed =====
     原實作：查重 catch 吞錯續建（ORDER_DUPCHECK_SKIP）＝查重失敗仍可建第二筆訂單——已移除。
     行為：① 查重命中（同報價單號／同 email+金額 15 分鐘）→ 409 回既有訂單＋既有 OC，不重複開單。
     ② 查重拋錯、或查重資料庫不可用（無法確認是否已有訂單）→ 503 拒單（Fail-Closed），不建單、不收款、不發 OC。
     ③ 並發防護三層（AC-04 收斂修復，真實 DB 50 並發實證）：
        ⅰ 認領列單語句原子取得（INSERT…WHERE NOT EXISTS…RETURNING）＋ DB 部分唯一索引 idx_leads_dupguard_quoteid
          （Migration 草案待董事長授權）。索引衝突（23505）分流：先查既有訂單 → 409 帶既有 OC；
          認領新鮮（<2 分鐘）→ 409 建單中；過期認領（>2 分鐘＝原持有者已終止）→ 接管刪除後重試認領一次（服務恢復可重試）。
        ⅱ 認領權杖（claimToken）持久化於認領列 pain 欄——每請求唯一，作為認領所有權憑證；釋放僅刪自身權杖列。
        ⅲ 持久化前 ensureClaim()：UPDATE…WHERE pain=權杖 AND 未過期 RETURNING（原子續約＋驗所有權）；
          0 列＝認領已遺失／被接管 → 503 不持久化（殘留請求不得寫入第二筆訂單）。 */
  const sqlD = (() => { const NURL = process.env.NEON_CONNECTION_STRING || ''; if (!NURL) return null; try { return require('@neondatabase/serverless').neon(NURL); } catch { return null; } })();
  if (!sqlD) return res.status(503).json({ ok: false, error: 'dup-check-unavailable（查重資料庫未就緒，無法確認是否已有訂單——依 Fail-Closed 原則不建單）',
    note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });
  let guardHeld = false;
  const claimToken = 'claim:' + require('crypto').randomBytes(6).toString('hex');   // 認領權杖：隨認領列持久化（pain 欄）
  const releaseGuard = async () => {   // 認領釋放（僅刪自身權杖列；best-effort，釋放失敗僅留紀錄，TTL 2 分鐘自動失效不阻重試）
    if (!guardHeld) return;
    guardHeld = false;
    try { await sqlD`DELETE FROM leads WHERE kind = 'order-dupguard' AND quote_id = ${quoteRef} AND pain = ${claimToken}`; }
    catch (e) { console.log('DUPGUARD_RELEASE_FAIL ' + String(e.message || e).slice(0, 80)); }
  };
  const ensureClaim = async () => {   // 持久化前原子續約＋驗所有權（防認領過期被接管後殘留請求寫入第二筆訂單）
    if (!guardHeld) return true;   // 無報價單號的請求無認領（由 email+金額查重兜底）
    try {
      const own = await sqlD`UPDATE leads SET at = ${new Date().toISOString()} WHERE kind = 'order-dupguard' AND quote_id = ${quoteRef} AND pain = ${claimToken} AND at > now() - interval '2 minutes' RETURNING id`;
      if (!own.length) console.log('DUPGUARD_CLAIM_LOST quoteRef=' + quoteRef);
      return own.length > 0;
    } catch (e) { console.log('DUPGUARD_VERIFY_FAIL ' + String(e.message || e).slice(0, 80)); return false; }   // 查核失敗＝Fail-Closed 不持久化
  };
  try {
    let dup = null;
    if (quoteRef) { const d1 = await sqlD`SELECT quote_id, oc FROM leads WHERE kind = 'order-sandbox' AND transcript->0->>'c' LIKE ${'%quoteRef=' + quoteRef + '%'} ORDER BY at DESC LIMIT 1`; if (d1.length) dup = d1[0]; }
    if (!dup && typeof b.email === 'string' && b.email.includes('@')) { const d2 = await sqlD`SELECT quote_id, oc FROM leads WHERE kind = 'order-sandbox' AND email = ${b.email} AND amount = ${amount} AND at > now() - interval '15 minutes' ORDER BY at DESC LIMIT 1`; if (d2.length) dup = d2[0]; }
    if (dup) return res.status(409).json({ ok: false, error: 'duplicate-submission（此報價已建立訂單，不重複開單）', existing_order: dup.quote_id, oc: dup.oc, quote_ref: quoteRef,
      note: '同一訂單只會有一組 OC 對帳碼；請以既有訂單號與 OC 匯款即可，勿重複匯款。' });
    if (quoteRef) {   // 並發認領（無報價單號的請求由 email+金額查重兜底；殘餘並發風險見結案報告）
      const tryClaim = () => sqlD`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, pain, page, transcript, at)
        SELECT 'order-dupguard', '', 'dupguard', ${quoteRef}, '', ${amount}, 'TWD', ${priced.product}, ${claimToken}, '/api/order',
               ${JSON.stringify([{ r: 'system', c: 'DUPGUARD claim quoteRef=' + quoteRef }])}::jsonb, ${new Date().toISOString()}
        WHERE NOT EXISTS (SELECT 1 FROM leads WHERE
          (kind = 'order-sandbox' AND transcript->0->>'c' LIKE ${'%quoteRef=' + quoteRef + '%'})
          OR (kind = 'order-dupguard' AND quote_id = ${quoteRef} AND at > now() - interval '2 minutes') LIMIT 1)
        RETURNING id`;
      const conflictResolve = async () => {   // 23505 分流（只做查詢與過期接管；查詢類錯誤重拋 → 外層 503 Fail-Closed）
        const d4 = await sqlD`SELECT quote_id, oc FROM leads WHERE kind = 'order-sandbox' AND transcript->0->>'c' LIKE ${'%quoteRef=' + quoteRef + '%'} ORDER BY at DESC LIMIT 1`;
        if (d4.length) return { kind: 'order', dup: d4[0] };   // 認領衝突期間訂單已完成 → 回既有訂單
        const g = await sqlD`SELECT id, at FROM leads WHERE kind = 'order-dupguard' AND quote_id = ${quoteRef} ORDER BY at DESC LIMIT 1`;
        if (g.length && (Date.now() - new Date(g[0].at).getTime()) < 2 * 60 * 1000) return { kind: 'progress' };   // 新鮮認領＝他人建單中
        const took = await sqlD`DELETE FROM leads WHERE kind = 'order-dupguard' AND quote_id = ${quoteRef} AND at <= now() - interval '2 minutes' RETURNING id`;
        if (!took.length) return { kind: 'progress' };   // 過期認領已被他人接管
        const again = await tryClaim();
        return (again && again.length) ? { kind: 'owned' } : { kind: 'progress' };   // 接管後再衝突 → Fail-Closed 503（外層 catch）
      };
      let state = null;
      try {
        const claim = await tryClaim();
        if (claim && claim.length) state = { kind: 'owned' };
        else {
          const d3 = await sqlD`SELECT quote_id, oc FROM leads WHERE kind = 'order-sandbox' AND transcript->0->>'c' LIKE ${'%quoteRef=' + quoteRef + '%'} ORDER BY at DESC LIMIT 1`;
          state = d3.length ? { kind: 'order', dup: d3[0] } : { kind: 'progress' };
        }
      } catch (e) {
        const uniq = e && (e.code === '23505' || /duplicate key/i.test(String(e.message || e)));
        if (!uniq) throw e;   // 非 23505 的資料庫錯誤一律重拋 → 外層 Fail-Closed 503
        state = await conflictResolve();
      }
      if (state.kind === 'order') return res.status(409).json({ ok: false, error: 'duplicate-submission（此報價已建立訂單，不重複開單）', existing_order: state.dup.quote_id, oc: state.dup.oc, quote_ref: quoteRef,
        note: '同一訂單只會有一組 OC 對帳碼；請以既有訂單號與 OC 匯款即可，勿重複匯款。' });
      if (state.kind === 'progress') return res.status(409).json({ ok: false, error: 'duplicate-submission（同一報價已有進行中的建單請求，不重複開單）', quote_ref: quoteRef,
        note: '請勿重複提交；若 2 分鐘後仍未取得訂單，請稍後重試或改用人工報價。' });
      guardHeld = true;
    }
  } catch (e) {
    console.log('ORDER_DUPCHECK_FAIL ' + String(e.message || e).slice(0, 120));   // Fail-Closed：查重／認領任何資料庫錯誤都不得建單
    return res.status(503).json({ ok: false, error: 'dup-check-failed（重複訂單查核暫時不可用，依 Fail-Closed 原則不建單）',
      note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });
  }

  try {
    const wantLive = process.env.PAYMENT_MODE === 'live';
    if ((stripeKey.startsWith('sk_live_') || paypalCid.startsWith('LIVE_')) && !wantLive)
      return res.status(409).json({ ok: false, error: 'SAFETY_GUARD: 偵測到 live 金鑰但未開啟正式開關——為防誤收真錢，沙箱模式拒用 live 鑰（需 env PAYMENT_MODE=live＋sk_live_ 雙重確認）。' });
    if (wantLive) {
      if (!stripeKey.startsWith('sk_live_') && !paypalCid.startsWith('LIVE_')) return res.status(409).json({ ok: false, error: 'PAYMENT_MODE=live 已在，但缺 sk_live_／LIVE_ 金鑰：正式收單未武裝。' });
      const refL = orderId();
      try {
        let s;
        if (stripeKey.startsWith('sk_live_')) s = await stripeSandbox(stripeKey, { ...b, ref: refL, amount, desc, qty: priced.qty });
        else s = await paypalLive(paypalCid, paypalSecret, { ...b, ref: refL, amount, desc, qty: priced.qty });
        if (!(await ensureClaim())) return res.status(503).json({ ok: false, error: 'order-claim-lost（建單認領已失效或被接管，訂單未建立；付款連結未回傳、未收任何款項）',
          note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });   // AC-04：認領遺失不得持久化
        const syncL = await syncLead({ ref: refL, email: b.email, company: b.company, desc, amount, quoteRef, idemKey, orderSource, provider: (stripeKey.startsWith('sk_live_') ? 'stripe' : 'paypal') + '-live', status: 'payment_session_created' });
        const dupL = dupFromSync(syncL); if (dupL) return dupL;   // AC04-03：資料庫約束衝突 → 安全返回既有訂單
        if (!syncL || syncL.persisted !== true) return res.status(503).json({ ok: false, error: 'order-not-persisted（收單池暫時不可用，訂單未建立；付款連結未回傳、未收任何款項）' });   // ZD-QC-03 P0：持久化失敗不得回成功
        console.log('ORDER ' + JSON.stringify({ ref: refL, mode: 'live', amount }));
        return res.status(200).json({ ok: true, order: refL, provider: stripeKey.startsWith('sk_live_') ? 'stripe' : 'paypal', mode: 'live', payUrl: s.payUrl });
      } catch (e) { return res.status(502).json({ ok: false, mode: 'live', error: String(e.message || e).slice(0, 160) }); }
    }

    /* ZD-QC-03 P0：amount/desc 已由後端核定價重算（上方驗證區），不再取用前端值 */
    const ref = orderId();

    try {
      if (stripeKey.startsWith('sk_test_')) {
        const s = await stripeSandbox(stripeKey, { ...b, ref, amount, desc, qty: priced.qty });
        if (!(await ensureClaim())) return res.status(503).json({ ok: false, error: 'order-claim-lost（建單認領已失效或被接管，訂單未建立；付款連結未回傳、未收任何款項）',
          note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });   // AC-04：認領遺失不得持久化
        const sync = await syncLead({ ref, email: b.email, company: b.company, desc, amount, quoteRef, idemKey, orderSource, provider: 'stripe-sandbox', status: 'payment_session_created' });
        const dupS = dupFromSync(sync); if (dupS) return dupS;   // AC04-03：資料庫約束衝突 → 安全返回既有訂單
        if (!sync || sync.persisted !== true) return res.status(503).json({ ok: false, error: 'order-not-persisted（收單池暫時不可用，訂單未建立；付款連結未回傳、未收任何款項）' });   // ZD-QC-03 P0：持久化失敗不得回成功
        console.log('ORDER ' + JSON.stringify({ ref, provider: 'stripe-sandbox', session: s.sessionId, amount, desc }));
        return res.status(200).json({ ok: true, order: ref, provider: 'stripe', mode: 'sandbox', payUrl: s.payUrl });
      }
      if (paypalCid) {
        const p = await paypalSandbox(paypalCid, paypalSecret, { ...b, ref, amount, desc, qty: priced.qty });
        if (!(await ensureClaim())) return res.status(503).json({ ok: false, error: 'order-claim-lost（建單認領已失效或被接管，訂單未建立；付款連結未回傳、未收任何款項）',
          note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });   // AC-04：認領遺失不得持久化
        const sync = await syncLead({ ref, email: b.email, company: b.company, desc, amount, quoteRef, idemKey, orderSource, provider: 'paypal-sandbox', status: 'payment_session_created' });
        const dupP = dupFromSync(sync); if (dupP) return dupP;   // AC04-03：資料庫約束衝突 → 安全返回既有訂單
        if (!sync || sync.persisted !== true) return res.status(503).json({ ok: false, error: 'order-not-persisted（收單池暫時不可用，訂單未建立；付款連結未回傳、未收任何款項）' });   // ZD-QC-03 P0：持久化失敗不得回成功
        console.log('ORDER ' + JSON.stringify({ ref, provider: 'paypal-sandbox', order: p.sessionId, amount, desc }));
        return res.status(200).json({ ok: true, order: ref, provider: 'paypal', mode: 'sandbox', payUrl: p.payUrl });
      }
      /* ZD-QC-05（最終完成令六-3）：OC 唯一性——發行端查庫避讓。
         既有機制：31 字元表去混淆＋校驗碼＋核銷雙因子（quote_id+oc）；唯一性原本僅統計性，不得宣稱絕對唯一。
         本修復：發行時 SELECT 檢查，撞碼即重生成（最多 6 次）；不改 Schema、不擋建單——
         DB 不可用時維持原行為；終點防重複（UNIQUE 約束）屬 Schema 變更，待業主授權另行處理。 */
      const oc = await ocDedupe(makeOC(), sqlD, 6);   // OC 由可信後端生成（ZD-REV-OC）：與訂單唯一對應、隨收單池持久保存
      if (!(amount > 0)) return res.status(400).json({ ok: false, error: 'amount must be positive（金額需大於 0）' });   // 覆核 #5
      if (!(await ensureClaim())) return res.status(503).json({ ok: false, error: 'order-claim-lost（建單認領已失效或被接管，訂單未建立、未收任何款項）',
        note: '訂單未建立、未收任何款項、不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });   // AC-04：認領遺失不得持久化
      const payUrl = '/checkout/confirm?mode=sandbox&order=' + ref + '&amount=' + amount + '&oc=' + oc;
      /* 董事長覆核令 ①-3（本輪 QC 新發現）：訂單持久化失敗不得回 200＋發 OC——
         否則客戶會拿到一張後台無紀錄、無法核銷的 OC 並可能據此匯款（寧可失敗重試，不可漏單假成功）。 */
      const sync = await syncLead({ ref, email: b.email, company: b.company, desc, amount, oc, quoteRef, idemKey, orderSource, provider: 'none', currency: 'TWD', status: 'payment_pending' });
      const dupM = dupFromSync(sync); if (dupM) return dupM;   // AC04-03：資料庫約束衝突 → 安全返回既有訂單（新 OC 未出機房，不重複發 OC）
      if (!sync || sync.persisted !== true) {
        console.log('ORDER_NOT_PERSISTED ' + JSON.stringify({ ref, oc, backend: (sync && sync.backend) || 'none' }));
        return res.status(503).json({ ok: false, error: 'order-not-persisted（收單池暫時不可用，訂單未建立）',
          note: '訂單未建立、未收任何款項，不產生付款義務。請稍後重試一次，或改用人工報價／加 LINE @580ctuew。' });
      }
      console.log('ORDER ' + JSON.stringify({ ref, oc, provider: 'manual-channel', amount, desc }));
      await notifyOps('【新訂單】' + ref + '\nOC 對帳碼：' + oc + '\n金額：TWD ' + amount + '\n項目：' + desc + '\n待付款 → 待核銷（請依銀行入帳後至後台登記核銷）');   // 覆核 #8：await
      res.status(200).json({ ok: true, order: ref, oc, quote_ref: quoteRef, provider: 'none', mode: 'manual', payUrl,
        payment_channels: ['lot826', 'bktw060', 'payoneer'],   // 既定收款架構（永久鎖定）：樂天 826／台銀 BKTWTWTP060／Payoneer；帳戶資訊見 /payment-policy 與 checkout 頁
        order_status: 'payment_pending',
        hint: '人工匯款通道：匯款時請於銀行備註 OC 對帳碼；入帳核對完成後訂單才會標記已收款。' });
    } catch (e) {
      /* ZD-INT-02 修復：catch 不得回 ok:true（假成功殘留移除）——provider 失敗即誠實失敗，留可追蹤紀錄 */
      console.log('ORDER_FAIL ' + String(e.message || e).slice(0, 160));
      res.status(500).json({ ok: false, error: 'order-failed', detail: String(e.message || e).slice(0, 160),
        note: '訂單建立失敗（未收任何款項）。報價單仍有效，請稍後重試或改用人工報價。' });
    }
  } finally { await releaseGuard(); }
};
module.exports._oc_dedupe = ocDedupe;   // 行為級測試掛點（自檢用；不影響 handler 契約）
