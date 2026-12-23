/* ZD-QC-03 P0 行為級測試：訂單金額權威化。
   隔離環境：fake Neon（tests/fake-neon-serverless.js 經 Module._load 掛鉤）＋ mock fetch，
   零外部網路、零正式資料、不觸 Stripe/PayPal/LINE/Resend/Neon 真實端點。
   run: node --test tests/zd-qc03-order.test.mjs
   對應：董事長 ZD-QC-03 修復令第二節（P0 金額權威性 1-8）＋第四節（必要測試 1-9）。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import Module from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require2 = createRequire(import.meta.url);
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ── 隔離層 ①：env 鎖定（無金鑰、無 live、通知 log-only）── */
process.env.NEON_CONNECTION_STRING = 'postgres://fake/zd-qc-03';
process.env.SELF_BASE = 'http://leads-mock.local';
process.env.WEBHOOK_SECRET = 'qc03-test-secret';
for (const k of ['STRIPE_SECRET_KEY', 'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYMENT_MODE',
  'VERCEL_ENV', 'LINE_CHANNEL_TOKEN', 'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_OPS_RECIPIENTS',
  'RESEND_API_KEY', 'RESEND_FROM', 'LEAD_PUSH_URL', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_SERVICE_ROLE_KEY']) delete process.env[k];

/* ── 隔離層 ②：fake @neondatabase/serverless（Module._load 掛鉤）── */
const fake = require2('./fake-neon-serverless.js');
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === '@neondatabase/serverless') return fake;
  return origLoad.apply(this, arguments);
};

/* ── 隔離層 ③：mock fetch（leads 模擬端點；stripe 只錄影放行模擬回應；其餘 egress 一律阻斷）── */
const leadsCalls = [];   // syncLead 對 /api/leads 的 POST body（＝訂單同步入庫內容）
const stripeCalls = [];  // Stripe 沙箱 session 建立參數（驗證金額用）
let failPersist = false;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://leads-mock.local/api/leads')) {
    const body = JSON.parse(opts.body || '{}');
    leadsCalls.push(body);
    if (failPersist) return new Response(JSON.stringify({ ok: false, persisted: false, backend: 'none' }), { status: 503 });
    fake.__state.orders.push({ id: 'fake-row-' + fake.__state.seq++, quote_id: body.quote_id, oc: body.oc, email: body.email,
      amount: body.amount, currency: body.currency, product: body.product, kind: body.kind,
      order_status: body.order_status, transcript: body.transcript, at: new Date().toISOString() });
    return new Response(JSON.stringify({ ok: true, persisted: true, backend: 'neon' }), { status: 200 });
  }
  if (u.includes('api.stripe.com')) {
    stripeCalls.push(String(opts.body || ''));
    return new Response(JSON.stringify({ url: 'https://stripe.mock/pay', id: 'cs_mock_1' }), { status: 200 });
  }
  throw new Error('EGRESS_BLOCKED ' + u);   // 任何未預期外呼＝測試失敗
};

/* ── fake Vercel req/res（同 tests/48h-acceptance.test.mjs 慣例）── */
function mkReq(method, body, headers = {}, url = '/api/order') {
  return { method, headers, body, url,
    on(ev, cb) { if (ev === 'data' && body != null && typeof body === 'object' === false) cb(Buffer.from(String(body))); if (ev === 'end') setImmediate(cb); } };
}
function mkRes() {
  const r = { code: 200, head: {}, payload: null };
  r.setHeader = (k, v) => { r.head[k] = v; };
  r.status = c => { r.code = c; return r; };
  r.json = o => { r.payload = o; return r; };
  r.end = () => r;
  return r;
}
function loadOrder() {
  const p = path.join(ROOT, 'api', 'order.js');
  delete require2.cache[require2.resolve(p)];
  return require2(p);
}
function captureLogs(fn) {
  const logs = []; const orig = console.log;
  console.log = (...a) => logs.push(a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));
  return Promise.resolve().then(fn).finally(() => { console.log = orig; }).then(v => ({ logs, v }));
}
const resetDB = () => { fake.__state.orders.length = 0; fake.__state.ocKnown.clear(); leadsCalls.length = 0; stripeCalls.length = 0; failPersist = false; };
const handler = loadOrder();

/* ══ 測試 1：正確價格建單（T2 含稅 = 13,900 + round(13,900×5%) = 14,595）══ */
test('T1 正確價格建單：T2 含稅 14,595 → 200，金額/幣別/OC/通道全部後端權威', async () => {
  resetDB();
  const res = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-OK01', item: 'T2', qty: 1, amount: 14595, email: 'ok1@test.tw', company: '測試公司' }), res);
  assert.equal(res.code, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.order_status, 'payment_pending', '建單即待付款，不得標 PAID');
  assert.match(res.payload.oc, /^[A-HJ-KM-NP-Z2-9]{8}$/);
  assert.deepEqual(res.payload.payment_channels, ['lot826', 'bktw060', 'payoneer'], '僅樂天826/台銀/Payoneer');
  assert.equal(res.payload.quote_ref, 'QT-2512-OK01', '報價單號保留可追溯');
  assert.equal(leadsCalls.length, 1);
  const lead = leadsCalls[0];
  assert.equal(lead.amount, 14595); assert.equal(lead.currency, 'TWD');
  assert.equal(lead.oc, res.payload.oc); assert.equal(lead.quote_id, res.payload.order);
  assert.equal(lead.kind, 'order-sandbox');
  assert.ok(lead.transcript[0].c.includes('quoteRef=QT-2512-OK01'), 'transcript 含報價單號');
});

/* ══ 測試 2：前端篡改金額遭拒（含未稅價也拒）══ */
test('T2 竄改金額遭拒：amount=1 / amount=13,900(未稅) → 409，不建單、不入庫、不發 OC', async () => {
  resetDB();
  const r1 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-BAD01', item: 'T2', qty: 1, amount: 1, email: 'bad1@test.tw' }), r1);
  assert.equal(r1.code, 409);
  assert.ok(String(r1.payload.error).includes('amount-tampered'));
  assert.equal(r1.payload.expected_amount, 14595);
  assert.equal(r1.payload.oc, undefined, '拒單不得發 OC');
  const r2 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-BAD02', item: 'T2', qty: 1, amount: 13900, email: 'bad2@test.tw' }), r2);
  assert.equal(r2.code, 409, '未稅價 13,900 ≠ 含稅 14,595，必須拒收');
  assert.equal(r2.payload.expected_amount, 14595);
  assert.equal(leadsCalls.length, 0, '拒單不得寫入收單池');
  assert.equal(fake.__state.orders.length, 0);
});

/* ══ 測試 3：OC 正確關聯訂單（雙因子回查）══ */
test('T3 OC 關聯訂單：ref+OC 回查可得金額/狀態；paid=false；quote_id=訂單號', async () => {
  resetDB();
  const res = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-OC01', item: 'T1', qty: 1, amount: 8190, email: 'oc1@test.tw' }), res);
  assert.equal(res.code, 200);
  const probe = mkRes();
  await handler(mkReq('GET', null, {}, '/api/order?ref=' + res.payload.order + '&oc=' + res.payload.oc), probe);
  assert.equal(probe.code, 200);
  assert.equal(probe.payload.ok, true);
  assert.equal(probe.payload.paid, false, '未核銷不得顯示已付款');
  assert.equal(probe.payload.amount, 8190);
  assert.equal(probe.payload.order_status, 'payment_pending');
  const probe2 = mkRes();
  await handler(mkReq('GET', null, {}, '/api/order?ref=' + res.payload.order + '&oc=BBBBBBBB'), probe2);
  assert.equal(probe2.code, 403, 'OC 錯誤不得取得他人訂單（BBBBBBBB 校驗碼不合法）');
});

/* ══ 測試 4：訂單持久化失敗處理（不得回成功）══ */
test('T4 持久化失敗：leads 503 → 訂單 503 ok:false，不發 OC、不回付款連結', async () => {
  resetDB();
  failPersist = true;
  const res = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-PF01', item: 'T2', qty: 1, amount: 14595, email: 'pf1@test.tw' }), res);
  assert.equal(res.code, 503);
  assert.equal(res.payload.ok, false);
  assert.ok(String(res.payload.error).includes('order-not-persisted'));
  assert.equal(res.payload.oc, undefined, '失敗不得發 OC');
  assert.equal(res.payload.payUrl, undefined);
  assert.equal(fake.__state.orders.length, 0, '無任何訂單入庫');
});

/* ══ 測試 5：重複提交防護（同報價單號／同 email+金額 15 分鐘）══ */
test('T5 重複提交：同 ref → 409 回既有訂單；同 email+金額換 ref → 409；不產生第二組 OC', async () => {
  resetDB();
  const r1 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-DUP1', item: 'T2', qty: 1, amount: 14595, email: 'dup@test.tw' }), r1);
  assert.equal(r1.code, 200);
  const r2 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-DUP1', item: 'T2', qty: 1, amount: 14595, email: 'dup@test.tw' }), r2);
  assert.equal(r2.code, 409);
  assert.equal(r2.payload.error.includes('duplicate-submission'), true);
  assert.equal(r2.payload.existing_order, r1.payload.order, '回既有訂單號');
  assert.equal(r2.payload.oc, r1.payload.oc, '回既有 OC，不發新碼');
  const r3 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-DUP2', item: 'T2', qty: 1, amount: 14595, email: 'dup@test.tw' }), r3);
  assert.equal(r3.code, 409, '同 email＋同金額 15 分鐘內換報價單號仍屬重複');
  assert.equal(leadsCalls.length, 1, '僅第一筆入庫');
  const r4 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-DUP3', item: 'T2', qty: 1, amount: 14595, email: 'other@test.tw' }), r4);
  assert.equal(r4.code, 200, '不同客戶之新報價可正常建單');
});

/* ══ 測試 6：未核實入帳不得標 PAID（核銷閘門）══ */
test('T6 PAID 閘門：建單/回查皆非已付；核銷需 secret+transfer_ref；核銷後才 paid=true；重複核銷 409', async () => {
  resetDB();
  const res = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-PD01', item: 'T3', qty: 1, amount: 26040, email: 'pd1@test.tw' }), res);
  assert.equal(res.code, 200);
  assert.notEqual(res.payload.order_status, 'paid');
  const probe = mkRes();
  await handler(mkReq('GET', null, {}, '/api/order?ref=' + res.payload.order + '&oc=' + res.payload.oc + '&paid=1'), probe);
  assert.equal(probe.payload.paid, false, 'URL ?paid=1 參數不作數（唯一可信來源＝後台核銷）');
  const noSecret = mkRes();
  await handler(mkReq('POST', { action: 'reconcile', ref: res.payload.order, oc: res.payload.oc, transfer_ref: '12345' }), noSecret);
  assert.equal(noSecret.code, 401, '無 secret 不得核銷');
  const badOc = mkRes();
  await handler(mkReq('POST', { action: 'reconcile', ref: res.payload.order, oc: 'BBBBBBBB', transfer_ref: '12345' }, { 'x-webhook-secret': 'qc03-test-secret' }), badOc);
  assert.equal(badOc.code, 400, 'OC 格式不合法不得核銷');
  const ok = mkRes();
  await handler(mkReq('POST', { action: 'reconcile', ref: res.payload.order, oc: res.payload.oc, transfer_ref: '886645' }, { 'x-webhook-secret': 'qc03-test-secret' }), ok);
  assert.equal(ok.code, 200);
  assert.equal(ok.payload.order_status, 'reconciled');
  assert.equal(ok.payload.transfer_ref, '886645', '入帳證據（匯款末五碼）入鏈');
  const probe2 = mkRes();
  await handler(mkReq('GET', null, {}, '/api/order?ref=' + res.payload.order + '&oc=' + res.payload.oc), probe2);
  assert.equal(probe2.payload.paid, true, '核銷完成後才顯示已付款');
  const again = mkRes();
  await handler(mkReq('POST', { action: 'reconcile', ref: res.payload.order, oc: res.payload.oc, transfer_ref: '886645' }, { 'x-webhook-secret': 'qc03-test-secret' }), again);
  assert.equal(again.code, 409, '原子防重複核銷');
});

/* ══ 測試 7：個資不外洩（回應與 log 零 PII）══ */
test('T7 個資不外洩：回應 JSON 與 runtime log 皆不含 email/公司名', async () => {
  resetDB();
  const out = await captureLogs(() => {
    const res = mkRes();
    return handler(mkReq('POST', { ref: 'QT-2512-PII01', item: 'T1', qty: 1, amount: 8190, email: 'pii-uniq@test.tw', company: '極機密公司' }), res).then(() => res);
  });
  const resBody = JSON.stringify(out.v.payload);
  assert.ok(!resBody.includes('pii-uniq@test.tw'), '回應不含 email');
  assert.ok(!resBody.includes('極機密公司'), '回應不含公司名');
  const allLogs = out.logs.join('\n');
  assert.ok(!allLogs.includes('pii-uniq@test.tw'), 'log 不含 email');
  assert.ok(!allLogs.includes('極機密公司'), 'log 不含公司名');
  assert.ok(allLogs.includes('ORDER'), '仍保留可追蹤訂單事件 log');
});

/* ══ 測試 8：主站與 Tower 價格一致（Tower repo 內三源：quote.js／checkout／order.js）══ */
test('T8 價格一致：order.js 目錄 == quote.js CATALOG == checkout CAT（T1 7,800/T2 13,900/T3 24,800）', () => {
  const approved = { T1: 7800, T2: 13900, T3: 24800, R1: 3500, R2: 9800, R3: 300000 };
  const orderSrc = read('api/order.js');
  const quoteSrc = read('api/quote.js');
  const checkoutSrc = read('checkout/index.html');
  for (const [k, v] of Object.entries(approved)) {
    const mOrder = orderSrc.match(new RegExp(k + ':\\s*\\{\\s*price:\\s*(\\d+)'));
    const mQuote = quoteSrc.match(new RegExp(k + ':\\s*\\{[^}]*price:\\s*(\\d+)'));
    const mCheckout = checkoutSrc.match(new RegExp(k + ":\\{n:'[^']*',p:(\\d+)"));
    assert.ok(mOrder && mQuote && mCheckout, k + ' 三源皆可解析');
    assert.equal(Number(mOrder[1]), v, 'order.js ' + k + ' = ' + v + '（創辦人核定價，不得改動）');
    assert.equal(Number(mQuote[1]), v, 'quote.js ' + k + ' = ' + v);
    assert.equal(Number(mCheckout[1]), v, 'checkout ' + k + ' = ' + v);
  }
});

/* ══ 測試 9：稅額及含稅／未稅顯示一致（5% 同口徑）══ */
test('T9 稅額口徑：含稅 grand 收單、未稅拒收；checkout 顯示「營業稅 5%」；quote 公式同源', async () => {
  resetDB();
  const cases = { T1: 7800, T2: 13900, T3: 24800 };
  let i = 0;
  for (const [k, price] of Object.entries(cases)) {
    const grand = price + Math.round(price * 0.05);
    const okRes = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-TX' + i, item: k, qty: 1, amount: grand, email: 'tx' + i + '@test.tw' }), okRes);
    assert.equal(okRes.code, 200, k + ' 含稅 ' + grand + ' 應可建單');
    const badRes = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-TXN' + i, item: k, qty: 1, amount: price, email: 'txn' + i + '@test.tw' }), badRes);
    assert.equal(badRes.code, 409, k + ' 未稅 ' + price + ' 必須拒收');
    assert.equal(badRes.payload.expected_amount, grand);
    i++;
  }
  assert.ok(read('checkout/index.html').includes('營業稅 5%'), 'checkout 含稅展示');
  assert.ok(read('api/quote.js').includes('Math.round(subtotal * 0.05)'), 'quote.js 5% 公式');
});

/* ══ 加測 A：Stripe 沙箱路徑同樣吃後端重算金額（整條金額流程驗證）══ */
test('TA Stripe 路徑：session 金額=後端核定價×100；竄改金額在進 provider 前即被拒', async () => {
  resetDB();
  process.env.STRIPE_SECRET_KEY = 'sk_test_mock_only';
  try {
    const res = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-ST01', item: 'T1', qty: 1, amount: 8190, email: 'st1@test.tw' }), res);
    assert.equal(res.code, 200);
    assert.equal(res.payload.provider, 'stripe');
    assert.equal(stripeCalls.length, 1);
    assert.ok(stripeCalls[0].includes('[unit_amount]=819000'), 'session 金額必須 = 8,190×100（後端重算）');
    assert.ok(stripeCalls[0].includes('[currency]=twd'));
    assert.ok(stripeCalls[0].includes('[quantity]=1'));
    const tamper = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-ST02', item: 'T1', qty: 1, amount: 99, email: 'st2@test.tw' }), tamper);
    assert.equal(tamper.code, 409, '竄改金額不得觸達 provider');
    assert.equal(stripeCalls.length, 1, '拒單後不得新增 stripe 呼叫');
  } finally { delete process.env.STRIPE_SECRET_KEY; }
});

/* ═══════════════════════════════════════════════════════════════════════════
   ZD-QC-03 覆驗輪測試（董事長最終缺陷收斂令第五節固定測試範圍 1–8）：
   範圍1＝R1（非法數量拒絕）；範圍2＝R2（合法數量正常）；範圍3＝R3（查重失敗拒絕）；
   範圍4＝T5（正常重複提交拒絕，前輪已具）；範圍5＝R5（並行重複提交保護）；
   範圍6＝T1＋T3（OC 與訂單金額一致，前輪已具）；範圍7＝T4＋R7（持久化失敗不假成功＋認領釋放可重試）；
   範圍8＝本檔全部＋test-core／test-guard 重跑（既有功能回歸）。
   全部寫入測試限隔離環境（fake Neon＋mock fetch，零正式資料）。 ═══════════════════════ */

/* ══ R1（範圍1）：非法數量一律拒絕——0／負數／小數／非數字／空白／>9／缺漏，不得自動改成 1 ══ */
test('R1 非法數量拒絕：0、-1、1.5、"abc"、空白、10、null、缺漏 → 422 invalid-qty，不建單、不發 OC、不觸及查重', async () => {
  resetDB();
  const bads = [0, -1, 1.5, 'abc', '', '   ', 10, 0.9, -7, null, '1e99'];
  for (let i = 0; i < bads.length; i++) {
    const r = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-R1-' + i, item: 'T1', qty: bads[i], amount: 8190, email: 'r1-' + i + '@test.tw' }), r);
    assert.equal(r.code, 422, 'qty=' + JSON.stringify(bads[i]) + ' 必須 422');
    assert.ok(String(r.payload.error).includes('invalid-qty'), 'qty=' + JSON.stringify(bads[i]) + ' 錯誤碼須為 invalid-qty');
    assert.equal(r.payload.oc, undefined, '非法數量不得發 OC');
  }
  const miss = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R1-MISS', item: 'T1', amount: 8190, email: 'r1miss@test.tw' }), miss);
  assert.equal(miss.code, 422, '缺漏 qty 不得沿用舊夾制自動改成 1');
  assert.equal(leadsCalls.length, 0, '非法數量不得寫入收單池');
  assert.equal(fake.__state.orders.length, 0, '不得產生任何認領列或訂單');
});

/* ══ R2（範圍2）：合法數量 1–9 全數正常建單，金額＝後端核定價×qty＋5% 稅 ══ */
test('R2 合法數量正常：T1 qty=3 → 7,800×3+5%稅=24,570 可建單；qty=9 邊界值可建單；入庫金額=後端核定', async () => {
  resetDB();
  for (const q of [1, 3, 9]) {
    const sub = 7800 * q, grand = sub + Math.round(sub * 0.05);
    const r = mkRes();
    await handler(mkReq('POST', { ref: 'QT-2512-R2-' + q, item: 'T1', qty: q, amount: grand, email: 'r2-' + q + '@test.tw' }), r);
    assert.equal(r.code, 200, 'qty=' + q + ' 應正常建單（核准範圍 1–9）');
    assert.equal(leadsCalls[leadsCalls.length - 1].amount, grand, 'qty=' + q + ' 入庫金額必須＝後端核定含稅價 ' + grand);
    assert.match(r.payload.oc, /^[A-HJ-KM-NP-Z2-9]{8}$/, 'qty=' + q + ' 仍由後端發 OC');
    assert.equal(r.payload.order_status, 'payment_pending');
  }
});

/* ══ R3（範圍3）：查重失敗必須 Fail-Closed——查詢拋錯與認領寫入拋錯都不得建單 ══ */
test('R3 查重失敗 Fail-Closed：SELECT 拋錯 → 503 dup-check-failed；認領 INSERT 拋錯 → 503；均不建單不發 OC；復原後重試可建單', async () => {
  resetDB();
  fake.__state.failSelect = true;
  const r1 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R3-A', item: 'T2', qty: 1, amount: 14595, email: 'r3a@test.tw' }), r1);
  fake.__state.failSelect = false;
  assert.equal(r1.code, 503, '查重 SELECT 拋錯必須 503（原實作吞錯續建＝本次 FAIL #2）');
  assert.ok(String(r1.payload.error).includes('dup-check-failed'), '錯誤碼須為 dup-check-failed');
  assert.equal(r1.payload.oc, undefined, '查重失敗不得發 OC');
  fake.__state.failWrite = true;
  const r2 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R3-B', item: 'T2', qty: 1, amount: 14595, email: 'r3b@test.tw' }), r2);
  fake.__state.failWrite = false;
  assert.equal(r2.code, 503, '認領 INSERT 拋錯必須 503（不得吞錯續建）');
  assert.equal(r2.payload.oc, undefined);
  assert.equal(fake.__state.orders.length, 0, '兩種查重失敗都不得殘留任何訂單或認領列');
  assert.equal(leadsCalls.length, 0, '查重失敗不得寫入收單池');
  const r3 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R3-A', item: 'T2', qty: 1, amount: 14595, email: 'r3a@test.tw' }), r3);
  assert.equal(r3.code, 200, 'Fail-Closed 拒單未污染狀態：復原後同一報價可正常建單');
});

/* ══ R5（範圍5）：並行重複提交保護——同報價同時提交，只有一個請求能建單 ══ */
test('R5 並行防護：同報價兩請求並行 → 恰一筆 200、一筆 409；僅一筆有效訂單、一組 OC；認領列已釋放', async () => {
  resetDB();
  const body = { ref: 'QT-2512-R5-P', item: 'T2', qty: 1, amount: 14595, email: 'r5@test.tw' };
  const resA = mkRes(), resB = mkRes();
  await Promise.all([handler(mkReq('POST', { ...body }), resA), handler(mkReq('POST', { ...body }), resB)]);
  const codes = [resA.code, resB.code].sort();
  assert.deepEqual(codes, [200, 409], '並行同報價：恰一個 200 建單、一個 409 拒絕');
  const ordersInDB = fake.__state.orders.filter(o => o.kind === 'order-sandbox');
  assert.equal(ordersInDB.length, 1, '只產生一筆有效訂單（不得兩筆）');
  const winner = resA.code === 200 ? resA : resB;
  const loser = resA.code === 200 ? resB : resA;
  assert.equal(ordersInDB[0].oc, winner.payload.oc, '訂單 OC 與成功回應一致');
  assert.equal(ordersInDB[0].amount, 14595, '訂單金額＝後端核定價');
  if (loser.payload.existing_order) assert.equal(loser.payload.existing_order, winner.payload.order, '409 回成功方訂單號');
  const guards = fake.__state.orders.filter(o => o.kind === 'order-dupguard');
  assert.equal(guards.length, 0, '流程結束後認領列已釋放（finally）');
});

/* ══ R7（範圍7 補強）：認領後持久化失敗 → 503 不假成功、認領列已釋放、同一報價立即重試可建單 ══ */
test('R7 認領後持久化失敗：503 order-not-persisted、不發 OC、認領列釋放、立即重試可建單（不殘留封鎖）', async () => {
  resetDB();
  failPersist = true;
  const r1 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R7-F', item: 'T1', qty: 1, amount: 8190, email: 'r7@test.tw' }), r1);
  assert.equal(r1.code, 503);
  assert.ok(String(r1.payload.error).includes('order-not-persisted'), '持久化失敗＝誠實 503');
  assert.equal(r1.payload.oc, undefined, '持久化失敗不得發 OC');
  assert.equal(r1.payload.payUrl, undefined, '不得回付款連結');
  const guardsAfterFail = fake.__state.orders.filter(o => o.kind === 'order-dupguard');
  assert.equal(guardsAfterFail.length, 0, '失敗後認領列必須釋放（不殘留 15 分鐘／2 分鐘封鎖）');
  failPersist = false;
  const r2 = mkRes();
  await handler(mkReq('POST', { ref: 'QT-2512-R7-F', item: 'T1', qty: 1, amount: 8190, email: 'r7@test.tw' }), r2);
  assert.equal(r2.code, 200, '同一報價立即重試可正常建單');
  assert.match(r2.payload.oc, /^[A-HJ-KM-NP-Z2-9]{8}$/, '重試建單由後端重新發行 OC（前次失敗未發碼）');
});
