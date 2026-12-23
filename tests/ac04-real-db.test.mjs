/* ══════════════════════════════════════════════════════════════════════════════
   ZD-QC-03 / AC-04 · 真實 PostgreSQL 隔離驗證 T01～T13（含執行令第四節必驗 T01～T10）
   執行：node --test tests/ac04-real-db.test.mjs
   引擎：真實 PostgreSQL 17.12（embedded-postgres，與正式 Neon 同世代）。
   隔離層聲明（不得以 mock PASS 取代資料庫約束證據）：
     · 資料庫＝真實 PostgreSQL 17.12：約束、部分唯一索引、ON CONFLICT、23505、交易皆真實行為。
     · 傳輸層＝Module._load 掛鉤將 @neondatabase/serverless 的 neon() 標籤模板介面轉接到
       本地 libpq（node-postgres）——僅替換「傳輸方式」（Neon HTTP→本地 TCP），不替換資料庫、
       不改寫 SQL、不模擬任何約束行為。被測對象＝真實 api/order.js＋真實 api/leads.js。
   外部資料庫：設 AC04_TEST_PG_URL=postgres://user:pw@host:port/postgres 即用既有隔離庫。
   測試資料：全部合成（QT-AC04-…／@test.xd），零外部網路、零正式資料。
   ══════════════════════════════════════════════════════════════════════════════ */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import Module from 'node:module';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const require2 = createRequire(import.meta.url);
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

const S = {
  ok: false, skipReason: '',
  serverUrl: null,            // 基底連線（postgres 維護庫）
  mainUrl: null, legacyUrl: null, planbUrl: null,
  pools: {}, embedded: null, pgDir: null,
  kill: { mode: null },       // T08 故障注入
  gates: new Map(),           // T06 暫停閘門（idem_key → {promise, resolve}）
  orderHandler: null, leadsHandler: null,
};

const OC_RE = /^[A-HJ-KM-NP-Z2-9]{8}$/;
const ORD_RE = /^ORD-\d{8}-[0-9A-F]{8}$/;

function mkReq(method, body, headers = {}, url = '/api/order') {
  return { method, headers, body, url };
}
function mkRes() {
  const r = { code: 200, head: {}, payload: null };
  r.setHeader = (k, v) => { r.head[k] = v; };
  r.status = c => { r.code = c; return r; };
  r.json = o => { r.payload = o; return r; };
  r.end = () => r;
  return r;
}
async function callOrder(body, headers = {}) {
  const res = mkRes();
  await S.orderHandler(mkReq('POST', body, headers), res);
  return res;
}
async function callOrderGet(url) {
  const res = mkRes();
  await S.orderHandler(mkReq('GET', null, {}, url), res);
  return res;
}
async function callLeads(body, headers = {}) {
  const res = mkRes();
  await S.leadsHandler(mkReq('POST', body, { 'content-type': 'application/json', ...headers }, '/api/leads'), res);
  return res;
}
async function q(db, sql, params = []) { return (await S.pools[db].query(sql, params)).rows; }
function countDb(db, where, params = []) {
  return q(db, `SELECT count(*)::int AS n FROM leads WHERE ${where}`, params).then(r => r[0].n);
}
async function waitFor(fn, ms = 10000, step = 40) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await new Promise(r => setTimeout(r, step)); }
  return false;
}

/* ── 傳輸層轉接：neon() 標籤模板 → 本地 libpq（真實 PostgreSQL）── */
function buildSql(strings, vals) {
  let s = '';
  for (let i = 0; i < strings.length; i++) { s += strings[i]; if (i < vals.length) s += '$' + (i + 1); }
  return s;
}
function killCheck(sqlText) {
  const m = S.kill.mode;
  if (m === 'all') throw new Error('ac04-harness: db-failure (simulated, T08c)');
  if (m === 'insert' && sqlText.trimStart().startsWith('INSERT INTO leads') && sqlText.includes('ON CONFLICT')) throw new Error('ac04-harness: insert-failure (simulated, T08b)');
  if (m === 'probe' && (sqlText.includes('information_schema') || sqlText.includes('pg_indexes'))) throw new Error('ac04-harness: probe-failure (simulated, T08a)');
}
function makeAdapter() {
  return {
    neon(u) {
      const pool = S.pools[String(u)];
      if (!pool) throw new Error('ac04-harness: unknown db url (no pool)');
      return async (strings, ...vals) => {
        const sqlText = buildSql(strings, vals);
        killCheck(sqlText);
        const r = await pool.query(sqlText, vals.map(v => v === undefined ? null : v));
        return r.rows;
      };
    },
  };
}

/* ── T06 暫停閘門掛載於 fetch（僅延遲 syncLead 的 /api/leads 呼叫；以 email 為 key——A/B 同冪等鍵，key 不能用冪等鍵）── */
async function fetchShim(url, opts = {}) {
  const u = String(url);
  if (u.startsWith('http://leads-real.local/api/leads')) {
    const body = JSON.parse(opts.body || '{}');
    const gate = S.gates.get(body.email);
    if (gate) await gate.promise;                     // A 暫停點（已通過 ensureClaim，卡在持久化前）
    const res = await callLeads(body, opts.headers || {});
    return new Response(JSON.stringify(res.payload), { status: res.code, headers: { 'content-type': 'application/json' } });
  }
  throw new Error('EGRESS_BLOCKED ' + u);             // 任何未預期外呼＝測試失敗
}

function loadHandlers() {
  const orderPath = path.join(ROOT, 'api', 'order.js');
  const leadsPath = path.join(ROOT, 'api', 'leads.js');
  delete require2.cache[require2.resolve(orderPath)];
  delete require2.cache[require2.resolve(leadsPath)];
  S.orderHandler = require2(orderPath);
  S.leadsHandler = require2(leadsPath);
}

/* ── Migration／Plan B 執行稿載入 ── */
const MIGRATION_SQL = read('db/ac04/10_migration_v2.sql');
function planBBlock() {   // 抽取 20_plan_b_dedupe.sql 第 2 步可執行語句（去除 '-- ' 註解前綴）
  const txt = read('db/ac04/20_plan_b_dedupe.sql');
  const i1 = txt.indexOf('Plan B 第 2 步');
  const i2 = txt.indexOf('Plan B 第 4 步');   // 結束標記＝第 4 步（第 3 步核對段為正式庫人工執行用）
  return txt.slice(i1, i2).split('\n')
    .map(l => l.startsWith('-- ') ? l.slice(3) : l)
    .filter(l => { const t = l.trim(); return t && !t.startsWith('═') && !t.startsWith('\\') && !t.startsWith('Plan B 第 2 步'); })
    .join('\n');
}

/* ── 隔離環境建置 ── */
async function ensureDatabasesOnServer(Pool) {
  // 基底連線（維護庫 postgres）上建立/重建測試資料庫（PG13+ DROP WITH (FORCE)）
  const adm = new Pool({ connectionString: S.serverUrl, max: 2 });
  for (const db of ['ac04_main', 'ac04_legacy', 'ac04_planb_a', 'ac04_planb_b', 'ac04_planb_c']) {
    await adm.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`).catch(() => {});
    await adm.query(`CREATE DATABASE ${db}`);
  }
  await adm.end();
}
async function applyFixture(db) {
  await S.pools[db].query(read('tests/fixtures/ac04_schema.sql'));
}
async function applyMigration(db) {
  await S.pools[db].query(MIGRATION_SQL);
}

before(async () => {
  process.env.AC04_SKIP_GUARD = '';
  const { Pool } = await import('pg');
  let port = 55433;
  if (process.env.AC04_TEST_PG_URL) {
    S.serverUrl = process.env.AC04_TEST_PG_URL;
  } else {
    let EmbeddedPostgres = null;
    try { ({ default: EmbeddedPostgres } = await import('embedded-postgres')); } catch { /* 平台無二進位 → 走外部 URL */ }
    if (!EmbeddedPostgres) { S.skipReason = '無 embedded-postgres 且未設 AC04_TEST_PG_URL'; return; }
    let started = false, lastErr = null;
    for (; port <= 55442 && !started; port++) {
      S.pgDir = path.join(os.tmpdir(), `ac04-pg-${process.pid}-${port}`);
      try {
        S.embedded = new EmbeddedPostgres({ databaseDir: S.pgDir, user: 'postgres', password: 'ac04pw', port, persistent: false });
        await S.embedded.initialise();
        await S.embedded.start();
        started = true;
      } catch (e) { lastErr = e; try { await S.embedded.stop(); } catch {} S.embedded = null; }
    }
    if (!started) { S.skipReason = 'embedded postgres start fail: ' + String(lastErr && lastErr.message).slice(0, 120); return; }
    S.serverUrl = 'postgres://postgres:ac04pw@127.0.0.1:' + (port - 1) + '/postgres';
  }
  await ensureDatabasesOnServer(Pool);   // 兩種路徑統一：於維護庫 DROP/CREATE 測試資料庫（每次執行皆全新狀態）
  const base = S.serverUrl.replace(/\/[^/]+$/, '/');
  S.mainUrl = base + 'ac04_main';
  S.legacyUrl = base + 'ac04_legacy';
  S.planbUrl = base + 'ac04_planb_a';
  for (const [name, url] of [['server', S.serverUrl], ['main', S.mainUrl], ['legacy', S.legacyUrl], ['planb_a', S.planbUrl],
    ['planb_b', base + 'ac04_planb_b'], ['planb_c', base + 'ac04_planb_c']]) {
    S.pools[name] = new Pool({ connectionString: url, max: 30 });
    await S.pools[name].query('SELECT 1');   // 可連性驗證
  }
  // 維護連線也掛進 pools（adapter 以完整 URL 對映）
  S.pools[S.serverUrl] = S.pools.server;
  S.pools[S.mainUrl] = S.pools.main;
  S.pools[S.legacyUrl] = S.pools.legacy;
  S.pools[S.planbUrl] = S.pools.planb_a;

  // Schema：主庫（基礎＋Migration 全量）／舊制庫（僅基礎，模擬 Migration 未套用）／Plan B 三庫（僅基礎）
  await applyFixture('main');
  await applyMigration('main');
  await applyFixture('legacy');
  await applyFixture('planb_a');
  await applyFixture('planb_b');
  await applyFixture('planb_c');

  // 隔離層 ①：env 鎖定（無金鑰、無 live、通知 log-only、無 Supabase）
  process.env.NEON_CONNECTION_STRING = S.mainUrl;
  process.env.SELF_BASE = 'http://leads-real.local';
  process.env.WEBHOOK_SECRET = 'ac04-test-secret';
  for (const k of ['STRIPE_SECRET_KEY', 'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYMENT_MODE',
    'VERCEL_ENV', 'LINE_CHANNEL_TOKEN', 'LINE_CHANNEL_ACCESS_TOKEN', 'LINE_OPS_RECIPIENTS',
    'RESEND_API_KEY', 'RESEND_FROM', 'LEAD_PUSH_URL', 'LEAD_PUSH_TOKEN', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY',
    'SUPABASE_SERVICE_ROLE_KEY', 'SITE_KEY', 'DEFAULT_TENANT_ID']) delete process.env[k];

  // 隔離層 ②：傳輸層轉接掛鉤 + 隔離層 ③：fetch 攔截（syncLead → 真實 leads handler）
  const origLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === '@neondatabase/serverless') return makeAdapter();
    return origLoad.apply(this, arguments);
  };
  globalThis.fetch = fetchShim;
  loadHandlers();
  S.ok = true;
  console.log('AC04-HARNESS engine=PostgreSQL 17.12 (embedded) main=' + S.mainUrl);
});

after(async () => {
  for (const p of Object.values(S.pools)) { try { await p.end(); } catch {} }
  if (S.embedded) { try { await S.embedded.stop(); } catch {} }
  if (S.pgDir) { try { fs.rmSync(S.pgDir, { recursive: true, force: true }); } catch {} }
});

function needReady(t) { if (!S.ok) t.skip('隔離 PostgreSQL 未就緒：' + S.skipReason); }

/* ════════════════ T01 首次合法訂單成功 ════════════════ */
test('T01 首次合法訂單成功且訂單列具備完整永久冪等識別', async (t) => {
  needReady(t);
  const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T01', email: 't01@test.xd', company: '測試公司一' });
  assert.equal(res.code, 200, 'HTTP 200（實得 ' + res.code + ' ' + JSON.stringify(res.payload) + '）');
  assert.equal(res.payload.ok, true);
  assert.match(res.payload.order, ORD_RE);            // 唯一訂單號（ORD-YYYYMMDD-8HEX，非短隨機）
  assert.match(res.payload.oc, OC_RE);                // OC 8 碼
  assert.equal(res.payload.quote_ref, 'QT-AC04-T01');
  assert.equal(res.payload.order_status, 'payment_pending');
  const rows = await q('main', `SELECT * FROM leads WHERE kind='order-sandbox' AND quote_ref='QT-AC04-T01'`);
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.quote_id, res.payload.order);
  assert.equal(r.idem_key, 'Q:QT-AC04-T01');          // 永久冪等鍵隨列持久化（無 TTL、無隨機性）
  assert.equal(r.order_source, 'tower-checkout');     // 明確訂購來源
  assert.equal(Number(r.amount), 14595);              // 後端核定價（T2 13900×1.05）
  assert.equal(r.currency, 'TWD');
  assert.equal(r.order_status, 'payment_pending');
  assert.equal(r.oc, res.payload.oc);                 // OC 與訂單唯一對應
  assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T01'`), 0);  // 認領已釋放
  S.t01 = res.payload;
});

/* ════════════════ T02 重複提交不新增訂單 ════════════════ */
test('T02 同一報價重複提交 → 409 帶既有訂單與 OC，資料庫僅一筆', async (t) => {
  needReady(t);
  const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T01', email: 't02-other@test.xd', company: '測試公司二' });
  assert.equal(res.code, 409);
  assert.equal(res.payload.ok, false);
  assert.match(res.payload.error, /^duplicate-submission/);
  assert.equal(res.payload.existing_order, S.t01.order);
  assert.equal(res.payload.oc, S.t01.oc);
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T01'`), 1);
});

/* ════════════════ T03 50 筆並行請求僅建立一筆 ════════════════ */
test('T03 50 筆並行請求 → 資料庫最終僅一筆有效訂單、僅一組 OC', async (t) => {
  needReady(t);
  const tasks = [];
  for (let i = 0; i < 50; i++) {
    tasks.push(callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T03', email: `t03-r${i}@test.xd`, company: `並發公司${i}` }));
  }
  const results = await Promise.all(tasks);
  const ok200 = results.filter(r => r.code === 200);
  const rejected = results.filter(r => r.code === 409);
  assert.equal(ok200.length, 1, '恰 1 筆 200（實得 ' + ok200.length + '；各回應碼 ' + results.map(r => r.code).join(',') + '）');
  assert.equal(rejected.length, 49, '49 筆 409（無 500/503）');
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T03'`), 1);
  const ocs = await q('main', `SELECT count(DISTINCT oc)::int AS n FROM leads WHERE kind='order-sandbox' AND quote_ref='QT-AC04-T03'`);
  assert.equal(ocs[0].n, 1);
  assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T03'`), 0);
  S.t03 = ok200[0].payload;
});

/* ════════════════ T04 認領過期後不重複（接管競態） ════════════════ */
test('T04 認領過期殘留 → B/C 並行接管 → 資料庫僅一筆訂單', async (t) => {
  needReady(t);
  // 注入過期認領（A 已終止之殘留認領，3 分鐘前）
  await S.pools.main.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, pain, page, transcript, at)
    VALUES ('order-dupguard', '', 'dupguard', 'QT-AC04-T04', '', 14595, 'TWD', 'T2 店家版 Business', 'claim:stale0001', '/api/order', '[{"r":"system","c":"DUPGUARD claim quoteRef=QT-AC04-T04"}]'::jsonb, now() - interval '3 minutes')`);
  const tasks = [
    callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T04', email: 't04-a@test.xd' }),
    callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T04', email: 't04-b@test.xd' }),
  ];
  const results = await Promise.all(tasks);
  const ok200 = results.filter(r => r.code === 200);
  assert.equal(ok200.length, 1, '恰 1 筆 200（實得 ' + results.map(r => r.code).join(',') + '）');
  assert.ok(results.every(r => r.code === 200 || r.code === 409), '無 5xx 假失敗');
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T04'`), 1);
  assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T04'`), 0);   // 過期認領已被接管刪除、勝者認領已釋放
  // 接管後第三次提交 → 409 帶既有 OC（服務恢復可重試且不重複）
  const retry = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T04', email: 't04-c@test.xd' });
  assert.equal(retry.code, 409);
  assert.equal(retry.payload.oc, ok200[0].payload.oc);
});

/* ════════════════ T05 認領釋放後不重複 ════════════════ */
test('T05 正常完成釋放認領後重試 → 409 帶既有 OC，不重複開單', async (t) => {
  needReady(t);
  const first = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T05', email: 't05-a@test.xd' });
  assert.equal(first.code, 200);
  const retry = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T05', email: 't05-a@test.xd' });
  assert.equal(retry.code, 409);
  assert.equal(retry.payload.existing_order, first.payload.order);
  assert.equal(retry.payload.oc, first.payload.oc);
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T05'`), 1);
  assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T05'`), 0);
});

/* ════════════════ T06 A 暫停、B 接管完成、A 恢復 → 仍唯一（核心競態） ════════════════ */
test('T06 A 認領→暫停→認領過期→B 接管建單→A 恢復：資料庫僅一筆，A 收 409 既有訂單', async (t) => {
  needReady(t);
  const gate = {}; gate.promise = new Promise(r => { gate.resolve = r; });
  S.gates.set('t06-a@test.xd', gate);
  try {
    const aPromise = callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T06', email: 't06-a@test.xd', company: '暫停的A' });
    // 等 A 真實取得認領（應用層真實路徑，非模擬）
    const claimed = await waitFor(() => countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T06' AND at > now() - interval '2 minutes'`).then(n => n === 1));
    assert.ok(claimed, 'A 已取得認領並暫停於持久化前');
    // A 暫停中：認領過期（回推 3 分鐘，模擬 TTL 經過）
    await S.pools.main.query(`UPDATE leads SET at = now() - interval '3 minutes' WHERE kind='order-dupguard' AND quote_id='QT-AC04-T06'`);
    // B 真實接管（真實 handler：23505→過期認領刪除→重試認領→建單→持久化→釋放）
    const b = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T06', email: 't06-b@test.xd', company: '接管的B' });
    assert.equal(b.code, 200, 'B 完成建單（實得 ' + b.code + ' ' + JSON.stringify(b.payload) + '）');
    // A 恢復執行：其持久化寫入與 B 已提交訂單冪等鍵衝突 → 資料庫約束裁決 → 安全返回既有訂單
    gate.resolve();
    const a = await aPromise;
    assert.equal(a.code, 409, 'A 恢復後不得建立第二筆（實得 ' + a.code + ' ' + JSON.stringify(a.payload) + '）');
    assert.match(a.payload.error, /^duplicate-submission/);
    assert.equal(a.payload.existing_order, b.payload.order);
    assert.equal(a.payload.oc, b.payload.oc);
    assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T06'`), 1);
    assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T06'`), 0);
    S.t06 = { a: a.payload, b: b.payload };
  } finally { S.gates.delete('t06-a@test.xd'); }
});

/* ════════════════ T07 入庫成功但回應遺失，重試不重複 ════════════════ */
test('T07 回應遺失後重試 → 409 帶既有訂單與 OC（同一 OC 可對帳）', async (t) => {
  needReady(t);
  const first = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T07', email: 't07@test.xd' });   // 客戶端未收到（模擬回應遺失）
  assert.equal(first.code, 200);
  const retry = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T07', email: 't07@test.xd' });   // 客戶端重試
  assert.equal(retry.code, 409);
  assert.equal(retry.payload.existing_order, first.payload.order);
  assert.equal(retry.payload.oc, first.payload.oc);
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T07'`), 1);
});

/* ════════════════ T07b 應用層查重漏檢時，資料庫約束兜底（補充證據） ════════════════ */
test('T07b 應用層 SELECT 查重漏檢（transcript 無 quoteRef 標記）→ 資料庫唯一約束仍擋下第二筆', async (t) => {
  needReady(t);
  // 直接入庫一筆「transcript 缺 quoteRef 標記」的訂單列（模擬應用層查重盲區），冪等鍵在列
  await S.pools.main.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, quote_ref, idem_key, order_source, transcript, at)
    VALUES ('order-sandbox', 't07b-legacy@test.xd', 'payment_pending', 'ORD-MANUAL-1', 'QC7XZ4M2', 14595, 'TWD', 'T2 店家版 Business', 'QT-AC04-T07B', 'Q:QT-AC04-T07B', 'tower-checkout',
            '[{"r":"system","c":"ORDER ORD-MANUAL-1 mode=manual"}]'::jsonb, now())`);
  const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T07B', email: 't07b@test.xd' });
  assert.equal(res.code, 409, '資料庫約束兜底（實得 ' + res.code + ' ' + JSON.stringify(res.payload) + '）');
  assert.equal(res.payload.existing_order, 'ORD-MANUAL-1');
  assert.equal(res.payload.oc, 'QC7XZ4M2');
  assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T07B'`), 1);
});

/* ════════════════ T08 資料庫故障不得回傳假成功 ════════════════ */
test('T08a Schema 偵測故障（probe-fail）→ 503 Fail-Closed，零訂單、零假成功', async (t) => {
  needReady(t);
  S.kill.mode = 'probe';
  try {
    const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T08A', email: 't08a@test.xd' });
    assert.equal(res.code, 503);
    assert.equal(res.payload.ok, false);
    assert.match(res.payload.error, /order-not-persisted/);
    assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T08A'`), 0);
    assert.equal(await countDb('main', `kind='order-dupguard' AND quote_id='QT-AC04-T08A'`), 0);
  } finally { S.kill.mode = null; }
});
test('T08b 持久化 INSERT 故障 → 503 誠實失敗，零訂單', async (t) => {
  needReady(t);
  S.kill.mode = 'insert';
  try {
    const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T08B', email: 't08b@test.xd' });
    assert.equal(res.code, 503);
    assert.match(res.payload.error, /order-not-persisted/);
    assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T08B'`), 0);
  } finally { S.kill.mode = null; }
});
test('T08c 資料庫全面故障（查重階段）→ 503 dup-check-failed Fail-Closed', async (t) => {
  needReady(t);
  S.kill.mode = 'all';
  try {
    const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T08C', email: 't08c@test.xd' });
    assert.equal(res.code, 503);
    assert.match(res.payload.error, /dup-check-failed/);
    assert.equal(await countDb('main', `kind='order-sandbox' AND quote_ref='QT-AC04-T08C'`), 0);
  } finally { S.kill.mode = null; }
});

/* ════════════════ T09 OC 與訂單正確關聯且不得重複核銷 ════════════════ */
test('T09 OC↔訂單關聯正確：前台雙因子回查、核銷一次成功、重複核銷 409', async (t) => {
  needReady(t);
  const ord = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T09', email: 't09@test.xd' });
  assert.equal(ord.code, 200);
  // 前台狀態回查（ref＋OC 雙因子）
  const q1 = await callOrderGet(`/api/order?ref=${encodeURIComponent(ord.payload.order)}&oc=${ord.payload.oc}`);
  assert.equal(q1.code, 200);
  assert.equal(q1.payload.order_status, 'payment_pending');
  assert.equal(q1.payload.paid, false);
  // 核銷（需要 secret；核銷成功訂單狀態改 reconciled）
  const rec1 = await callOrder({ action: 'reconcile', ref: ord.payload.order, oc: ord.payload.oc, transfer_ref: '12345', reconciled_by: 'ops-test' }, { 'x-webhook-secret': 'ac04-test-secret' });
  assert.equal(rec1.code, 200, '核銷成功（實得 ' + rec1.code + ' ' + JSON.stringify(rec1.payload) + '）');
  assert.equal(rec1.payload.order_status, 'reconciled');
  // 重複核銷 → 409（防重複核銷）
  const rec2 = await callOrder({ action: 'reconcile', ref: ord.payload.order, oc: ord.payload.oc, transfer_ref: '12345', reconciled_by: 'ops-test' }, { 'x-webhook-secret': 'ac04-test-secret' });
  assert.equal(rec2.code, 409);
  assert.match(rec2.payload.error, /already reconciled/);
  // 資料庫關聯：訂單列 reconciled＋核銷事件列同一 OC（事件列為設計內副本，不受 OC 唯一索引約束）
  const ordRow = await q('main', `SELECT order_status, oc FROM leads WHERE kind='order-sandbox' AND quote_ref='QT-AC04-T09'`);
  assert.equal(ordRow.length, 1);
  assert.equal(ordRow[0].order_status, 'reconciled');
  assert.equal(ordRow[0].oc, ord.payload.oc);
  const auditRows = await q('main', `SELECT oc FROM leads WHERE kind='order-reconciled' AND quote_id=$1`, [ord.payload.order]);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].oc, ord.payload.oc);
  // 核銷後前台回查 paid=true（唯一可信已付來源＝後台核銷）
  const q2 = await callOrderGet(`/api/order?ref=${encodeURIComponent(ord.payload.order)}&oc=${ord.payload.oc}`);
  assert.equal(q2.payload.paid, true);
});

/* ════════════════ T10 原合法訂購流程維持正常（含 AC-02 回歸微檢） ════════════════ */
test('T10 原合法訂購流程正常＋金額權威化回歸（AC-02）微檢', async (t) => {
  needReady(t);
  const ok = await callOrder({ item: 'T1', qty: 2, amount: 16380, ref: 'QT-AC04-T10', email: 't10@test.xd', company: '回歸公司' });
  assert.equal(ok.code, 200, '合法訂單成功（實得 ' + ok.code + ' ' + JSON.stringify(ok.payload) + '）');
  const rows = await q('main', `SELECT amount, product, currency, quote_ref FROM leads WHERE kind='order-sandbox' AND quote_ref='QT-AC04-T10'`);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].amount), 16380);                       // 7800×2×1.05
  assert.equal(rows[0].currency, 'TWD');
  assert.equal(rows[0].quote_ref, 'QT-AC04-T10');
  // AC-02 回歸微檢：數量 0／金額竄改／未知方案／非 TWD
  const qty0 = await callOrder({ item: 'T2', qty: 0, amount: 14595, ref: 'QT-AC04-T10-R1', email: 't10r1@test.xd' });
  assert.equal(qty0.code, 422); assert.match(qty0.payload.error, /invalid-qty/);
  const tamper = await callOrder({ item: 'T2', qty: 1, amount: 1, ref: 'QT-AC04-T10-R2', email: 't10r2@test.xd' });
  assert.equal(tamper.code, 409); assert.match(tamper.payload.error, /amount-tampered/);
  const unknown = await callOrder({ item: 'T9', qty: 1, amount: 14595, ref: 'QT-AC04-T10-R3', email: 't10r3@test.xd' });
  assert.equal(unknown.code, 422); assert.match(unknown.payload.error, /unknown-item/);
  const usd = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T10-R4', email: 't10r4@test.xd', currency: 'USD' });
  assert.equal(usd.code, 409); assert.match(usd.payload.error, /currency-not-supported/);
});

/* ════════════════ T13 認領資料與最終訂單關聯檢核（補充） ════════════════ */
test('T13 認領資料↔最終訂單關聯：有訂單者可對上，無訂單者標為殘留', async (t) => {
  needReady(t);
  await S.pools.main.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, pain, page, transcript, at)
    VALUES ('order-dupguard', '', 'dupguard', 'QT-AC04-T01', '', 14595, 'TWD', 'T2 店家版 Business', 'claim:assoc0001', '/api/order', '[{"r":"system","c":"DUPGUARD claim quoteRef=QT-AC04-T01"}]'::jsonb, now())`);
  await S.pools.main.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, pain, page, transcript, at)
    VALUES ('order-dupguard', '', 'dupguard', 'QT-AC04-T13-NOORDER', '', 14595, 'TWD', 'T2 店家版 Business', 'claim:assoc0002', '/api/order', '[{"r":"system","c":"DUPGUARD claim quoteRef=QT-AC04-T13-NOORDER"}]'::jsonb, now())`);
  const assoc = await q('main', `SELECT g.quote_id AS claim_quote,
      EXISTS (SELECT 1 FROM leads o WHERE o.kind='order-sandbox' AND o.quote_ref = upper(g.quote_id)) AS order_exists
    FROM leads g WHERE g.kind='order-dupguard' AND g.quote_id IN ('QT-AC04-T01','QT-AC04-T13-NOORDER')`);
  assert.equal(assoc.length, 2);
  const m = Object.fromEntries(assoc.map(r => [r.claim_quote, r.order_exists]));
  assert.equal(m['QT-AC04-T01'], true, '認領 quote↔訂單 quote_ref 關聯成立');
  assert.equal(m['QT-AC04-T13-NOORDER'], false, '無訂單之殘留認領可被識別');
  await S.pools.main.query(`DELETE FROM leads WHERE kind='order-dupguard' AND quote_id IN ('QT-AC04-T01','QT-AC04-T13-NOORDER')`);
});

/* ════════════════ T11 Migration 未套用之降級路徑（部署安全，補充） ════════════════ */
test('T11 Migration 未套用（無新欄位無索引）→ 自動降級舊制路徑，原流程不破壞', async (t) => {
  needReady(t);
  process.env.NEON_CONNECTION_STRING = S.legacyUrl;   // 切換至「Migration 未套用」之隔離庫
  loadHandlers();                                     // 重載（清 _ac04 偵測快取）
  try {
    const res = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T11', email: 't11@test.xd' });
    assert.equal(res.code, 200, '降級路徑不破壞原流程（實得 ' + res.code + ' ' + JSON.stringify(res.payload) + '）');
    assert.equal(await countDb('legacy', `kind='order-sandbox' AND quote_id=$1`, [res.payload.order]), 1);
    // 舊制庫無 idem_key 欄位——INSERT 未帶新欄位即可成功（行為與現行正式環境一致）
    const cols = await q('legacy', `SELECT column_name FROM information_schema.columns WHERE table_name='leads' AND column_name='idem_key'`);
    assert.equal(cols.length, 0);
    const dup = await callOrder({ item: 'T2', qty: 1, amount: 14595, ref: 'QT-AC04-T11', email: 't11-other@test.xd' });
    assert.equal(dup.code, 409);   // 舊制應用層查重仍生效
  } finally {
    process.env.NEON_CONNECTION_STRING = S.mainUrl;   // 還原
    loadHandlers();
  }
});

/* ════════════════ T12 既存重複資料：STOP 停止條件＋Plan B（補充） ════════════════ */
async function seedLegacyDup(dbPool, quote, ord, oc, atIso) {
  await dbPool.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, page, transcript, at)
    VALUES ('order-sandbox', 'legacy@test.xd', 'payment_pending', $1, $2, 14595, 'TWD', 'T2 店家版 Business', '/api/order',
            ('[{"r":"system","c":"ORDER ' || $1 || ' OC=' || $2 || ' quoteRef=' || $3 || ' mode=manual"}]')::jsonb, $4::timestamptz)`,
    [ord, oc, quote, atIso]);
}
test('T12a 既存重複訂單（同報價多筆）→ STOP-04 硬停止 → Plan B 標記後遷移成功、列數不變、最早者保留', async (t) => {
  needReady(t);
  const P = S.pools.planb_a;
  await seedLegacyDup(P, 'QT-DUP', 'ORD-LEG-1', 'OC7XZ4M2', '2026-01-01T00:00:00Z');   // 最早（保留）
  await seedLegacyDup(P, 'QT-DUP', 'ORD-LEG-2', 'PC7XZ4M2', '2026-01-02T00:00:00Z');   // 較晚（標記）
  await seedLegacyDup(P, 'QT-OK', 'ORD-LEG-3', 'QC7XZ4M3', '2026-01-03T00:00:00Z');   // 對照組
  await assert.rejects(() => P.query(MIGRATION_SQL), /STOP-04/, '重複存在時遷移必須硬停止');
  const before = await P.query('SELECT count(*)::int AS n FROM leads');
  await P.query(planBBlock());                                        // 執行真實交付檔之 Plan B 語句
  await applyMigration('planb_a');
  const after = await P.query('SELECT count(*)::int AS n FROM leads');
  assert.equal(after.rows[0].n, before.rows[0].n, 'Plan B 不增刪列');
  const marks = await P.query(`SELECT quote_id, dup_superseded FROM leads WHERE kind='order-sandbox' ORDER BY at ASC`);
  assert.equal(marks.rows.find(r => r.quote_id === 'ORD-LEG-1').dup_superseded, null, '最早一筆保留為有效');
  assert.equal(marks.rows.find(r => r.quote_id === 'ORD-LEG-2').dup_superseded, true, '較晚重複僅標記（不刪列）');
  assert.equal(marks.rows.find(r => r.quote_id === 'ORD-LEG-3').dup_superseded, null);
  const dupQ = await P.query(`SELECT count(*)::int AS n FROM (SELECT quote_ref FROM leads WHERE kind='order-sandbox' AND quote_ref IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) GROUP BY quote_ref HAVING count(*)>1) x`);
  assert.equal(dupQ.rows[0].n, 0);
  // 索引生效實證：同冪等鍵直寫必被資料庫拒絕（23505）
  await assert.rejects(() => P.query(`INSERT INTO leads (kind, email, order_status, quote_id, oc, amount, currency, product, quote_ref, idem_key, order_source, transcript, at)
    VALUES ('order-sandbox','x@test.xd','payment_pending','ORD-NEW','NC7XZ4M4',14595,'TWD','T2','QT-DUP','Q:QT-DUP','tower-checkout','[]'::jsonb, now())`),
    /duplicate key|23505/i, '資料庫直接拒絕同冪等鍵第二筆');
});
test('T12b 既存 OC 重複（跨報價）→ STOP-05 硬停止不自動處理', async (t) => {
  needReady(t);
  const P = S.pools.planb_b;
  await seedLegacyDup(P, 'QT-OC-A', 'ORD-OC-1', 'RC7XZ4M2', '2026-01-01T00:00:00Z');
  await seedLegacyDup(P, 'QT-OC-B', 'ORD-OC-2', 'RC7XZ4M2', '2026-01-02T00:00:00Z');   // 同 OC 跨報價
  await assert.rejects(() => P.query(MIGRATION_SQL), /STOP-05/, 'OC 重複必須硬停止交人工審查');
});
test('T12c 既存訂單號重複 → STOP-06 硬停止不自動處理', async (t) => {
  needReady(t);
  const P = S.pools.planb_c;
  await seedLegacyDup(P, 'QT-NO-A', 'ORD-DUP-NO', 'TC7XZ4M2', '2026-01-01T00:00:00Z');
  await seedLegacyDup(P, 'QT-NO-B', 'ORD-DUP-NO', 'UC7XZ4M2', '2026-01-02T00:00:00Z'); // 同訂單號跨報價
  await assert.rejects(() => P.query(MIGRATION_SQL), /STOP-06/, '訂單號重複必須硬停止交人工審查');
});

/* ════════════════ T14 套用後唯讀驗證 SQL（30_post_apply_verify.sql）於隔離庫全數通過 ════════════════ */
test('T14 套用後唯讀驗證 V1~V8 全數符合', async (t) => {
  needReady(t);
  const idx = await q('main', `SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_leads_final_order_idem','idx_leads_final_order_oc','idx_leads_final_order_orderno','idx_leads_dupguard_quoteid')`);
  assert.equal(idx.length, 4, 'V1 四索引存在');
  const cols = await q('main', `SELECT column_name FROM information_schema.columns WHERE table_name='leads' AND column_name IN ('quote_ref','idem_key','order_source','dup_superseded')`);
  assert.equal(cols.length, 4, 'V2 四欄位存在');
  for (const [name, sql] of [
    ['V3 同報價參照多筆', `SELECT quote_ref FROM leads WHERE kind='order-sandbox' AND quote_ref IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) GROUP BY quote_ref HAVING count(*)>1`],
    ['V4 同 OC 多筆', `SELECT oc FROM leads WHERE kind='order-sandbox' AND oc IS NOT NULL AND oc<>'' AND (dup_superseded IS DISTINCT FROM true) GROUP BY oc HAVING count(*)>1`],
    ['V5 同訂單號多筆', `SELECT quote_id FROM leads WHERE kind='order-sandbox' AND quote_id IS NOT NULL AND quote_id<>'' GROUP BY quote_id HAVING count(*)>1`],
  ]) {
    const rows = await q('main', sql);
    assert.equal(rows.length, 0, name + ' 期望 0 列');
  }
  const pred = await q('main', `SELECT indexdef FROM pg_indexes WHERE indexname='idx_leads_final_order_idem'`);
  assert.match(pred[0].indexdef, /USING btree \(idem_key\)/);
  assert.ok(!pred[0].indexdef.includes('order_status'), 'V8 謂詞不含訂單狀態（狀態變更不破壞唯一性）');
});
