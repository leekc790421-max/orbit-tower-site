/* 統一收單端點：戰略長對話＋全站表單 → 持久化。
   優先級：Neon（NEON_CONNECTION_STRING，@neondatabase/serverless 驅動）→ Supabase（舊 env 钩子）→ 降級＝函式日誌池（console）。
   ※ helpers 與 corps.js 重複系刻意：Hobby 12 函數上限，函式間不得互相 require。 */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/;
const SURL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SKEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const NURL = process.env.NEON_CONNECTION_STRING || '';

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
  const chunks = [];
  await new Promise(r => { req.on('data', x => chunks.push(x)); req.on('end', r); });
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

let _sql = null;
let _migrated = false;
function neon() {
  if (!NURL) return null;
  try { if (!_sql) _sql = require('@neondatabase/serverless').neon(NURL); return _sql; }
  catch { return null; } // 驅動未打包（舊版靜態部署）→ 降級
}

/* ZD-REV-OC 相容性遷移（指令書第五節：最小訂單欄位，先提出遷移不破壞既有資料）：
   ADD COLUMN IF NOT EXISTS 為冪等相容遷移——既有資料全部保留、未提供時為 NULL。
   oc＝訂單驗證碼（後端生成）；amount/currency/product＝訂單金額幣別產品（人工通道對帳欄位）。 */
async function ensureOrderColumns() {
  if (_migrated) return;
  try { await (neon())`ALTER TABLE leads ADD COLUMN IF NOT EXISTS oc TEXT, ADD COLUMN IF NOT EXISTS amount NUMERIC, ADD COLUMN IF NOT EXISTS currency TEXT, ADD COLUMN IF NOT EXISTS product TEXT`; _migrated = true; }
  catch (e) { console.log('LEAD_MIGRATE_FAIL ' + String(e && e.message || e).slice(0, 120)); }   // 遷移失敗不擋收單主流程，下次請求重試
}

/* ══ AC-04（ZD-QC-03）永久訂單唯一性——資料庫約束層（唯一性最終裁決者）══
   依執行令第三節 AC04-02／AC04-03：唯一約束必須直接涵蓋最終有效訂單（kind='order-sandbox'），
   由 db/ac04/10_migration_v2.sql 建立之部分唯一索引 idx_leads_final_order_idem 裁決；
   SELECT 查重／認領鎖／TTL／finally 釋放僅為應用層快速路徑，不再是唯一屏障。
   部署安全（雙向相容，任一順序皆可）：
   ①本檔不做任何 DDL——未經董事長授權不得變更正式庫 Schema；
   ②程式可先於 Migration 部署：偵測欄位／索引未就緒時自動降級舊制路徑（行為與現行完全一致，
     僅多留 AC04_INDEX_MISSING 紀錄），Migration 套用後即時自動切換全量保護（偵測不快取）；
   ③偵測查詢本身失敗＝資料庫不可用＝Fail-Closed 不持久化（不得假成功、更不得無約束建單）。
   偵測結果不跨請求快取：Migration 套用後即時生效，亦避免容器長駐導致偵測狀態過時；
   兩個 catalog 小查詢之成本相對訂單量級可忽略。 */
async function ac04Ready(sql) {
  try {
    const cols = await sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'leads' AND column_name IN ('idem_key','quote_ref','order_source')`;
    if (cols.length < 3) return { ready: false, reason: 'columns-missing' };
    const idx = await sql`SELECT 1 AS ok FROM pg_indexes WHERE indexname = 'idx_leads_final_order_idem' LIMIT 1`;
    return { ready: idx.length > 0, reason: idx.length > 0 ? 'ok' : 'index-missing' };
  } catch (e) {
    return { ready: false, reason: 'probe-failed', error: String(e && e.message || e).slice(0, 120) };   // 偵測失敗＝Fail-Closed（不入快取）
  }
}

async function toNeon(lead) {
  const sql = neon();
  if (!sql) return null;
  await ensureOrderColumns();   // 冪等相容遷移（oc/amount/currency/product），失敗不擋主流程
  const ac04 = await ac04Ready(sql);
  /* AC04：偵測查詢失敗＝資料庫不可用＝Fail-Closed 不持久化（無法確認是否已有訂單時不得建新單） */
  if (ac04.reason === 'probe-failed') return { ok: false, backend: 'neon', error: 'ac04-probe-failed: ' + ac04.error };
  if (ac04.ready) {
    /* AC04-03 原子寫入：單語句 INSERT＋部分唯一索引（idx_leads_final_order_idem）資料庫裁決。
       並發重複提交：僅一列落庫；衝突方安全讀回既有訂單（不重複建單、不重複收款、不重複發 OC）。
       極端競態（衝突但讀不回既有列）＝Fail-Closed 回失敗，不得假成功。 */
    try {
      const ins = await sql`INSERT INTO leads (kind, email, name, company, role, topic, intent, message, industry, pain, page, phone, transcript, order_status, quote_id, oc, amount, currency, product, funnel_score, funnel_tier, ip, at, site, source, tenant_key, quote_ref, idem_key, order_source)
        VALUES (${lead.kind}, ${lead.email}, ${lead.name}, ${lead.company}, ${lead.role}, ${lead.topic}, ${lead.intent}, ${lead.message}, ${lead.industry}, ${lead.pain}, ${lead.page}, ${lead.phone},
                ${JSON.stringify(lead.transcript)}::jsonb, ${lead.order_status || null}, ${lead.quote_id || null}, ${lead.oc || null}, ${lead.amount == null ? null : Number(lead.amount)}, ${lead.currency || null}, ${lead.product || null}, ${lead.funnel_score}, ${lead.funnel_tier}, ${lead.ip}, ${lead.at},
                ${lead.site}, ${lead.source}, ${lead.tenant_key}, ${lead.quote_ref || null}, ${lead.idem_key || null}, ${lead.order_source || null})
        ON CONFLICT (idem_key) WHERE kind = 'order-sandbox' AND idem_key IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) DO NOTHING
        RETURNING id, quote_id, oc, order_status`;
      if (ins.length) return { ok: true, backend: 'neon', duplicate: false, ac04: 'db-guarded', row: ins[0] };
      const ex = await sql`SELECT quote_id, oc, order_status, amount, currency, product FROM leads WHERE kind = 'order-sandbox' AND idem_key = ${lead.idem_key} AND (dup_superseded IS DISTINCT FROM true) ORDER BY at DESC LIMIT 1`;
      if (ex.length) return { ok: true, backend: 'neon', duplicate: true, ac04: 'db-guarded', existing: ex[0] };   // 安全返回既有訂單結果
      return { ok: false, backend: 'neon', error: 'ac04-conflict-without-existing-row（Fail-Closed）' };
    } catch (e) { return { ok: false, backend: 'neon', error: String(e && e.message || e).slice(0, 160) };
    }
  }
  if (ac04.reason === 'index-missing') console.log('AC04_INDEX_MISSING Migration 未套用——舊制路徑（唯一性僅由應用層認領護航，非資料庫裁決；套用 db/ac04/10_migration_v2.sql 後自動切換全量保護）');
  /* 舊制路徑（Migration 未部署時之行為，與現行正式環境完全一致；認領鎖仍由 /api/order 護航） */
  try {
    await sql`INSERT INTO leads (kind, email, name, company, role, topic, intent, message, industry, pain, page, phone, transcript, order_status, quote_id, oc, amount, currency, product, funnel_score, funnel_tier, ip, at, site, source, tenant_key)
      VALUES (${lead.kind}, ${lead.email}, ${lead.name}, ${lead.company}, ${lead.role}, ${lead.topic}, ${lead.intent}, ${lead.message}, ${lead.industry}, ${lead.pain}, ${lead.page}, ${lead.phone},
              ${JSON.stringify(lead.transcript)}::jsonb, ${lead.order_status || null}, ${lead.quote_id || null}, ${lead.oc || null}, ${lead.amount == null ? null : Number(lead.amount)}, ${lead.currency || null}, ${lead.product || null}, ${lead.funnel_score}, ${lead.funnel_tier}, ${lead.ip}, ${lead.at},
              ${lead.site}, ${lead.source}, ${lead.tenant_key})`;
    return { ok: true, backend: 'neon', duplicate: false, ac04: 'legacy' };
  } catch (e) { return { ok: false, backend: 'neon', error: String(e && e.message || e).slice(0, 160) }; }
}

async function toSupabase(lead) {
  if (!SURL || !SKEY) return null;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(SURL + '/rest/v1/leads', {
      method: 'POST', signal: ctl.signal,
      headers: { 'apikey': SKEY, 'authorization': 'Bearer ' + SKEY, 'content-type': 'application/json', 'prefer': 'return=minimal' },
      body: JSON.stringify(lead)
    });
    return { ok: r.ok, backend: 'supabase', status: r.status };
  } catch (e) {
    return { ok: false, backend: 'supabase', error: String(e && e.name || e) };
  } finally { clearTimeout(t); }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  // 名單查看端（老闆不用開 Neon 控制台）：GET /api/leads，secret 走 header（ZD-P1-02：secret 不得出現在 URL，避免被代理/日誌留存）
  // 用法：curl -H "x-webhook-secret: <WEBHOOK_SECRET>" "https://tower.xingdeng.tw/api/leads?n=25"（或 Authorization: Bearer <secret>）
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');  // ZD-P1-02：名單回應不得被任何快取保存
    const provided = String((req.headers && req.headers['x-webhook-secret']) || '').trim()
      || String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
    const secret = String(process.env.WEBHOOK_SECRET || '');
    let diff = 1;  // 預設不符；長度一致才進逐字元 timing-safe 比對
    if (secret && provided && provided.length === secret.length) { diff = 0; for (let i = 0; i < secret.length; i++) diff |= secret.charCodeAt(i) ^ provided.charCodeAt(i); }
    if (diff !== 0) return res.status(401).json({ error: 'bad or missing x-webhook-secret header（URL query 傳 secret 已停用）' });
    const n = Math.min(Number(new URL(req.url, 'http://x').searchParams.get('n') || 25), 100);
    const sql = neon(); if (!sql) return res.status(503).json({ ok: false, note: '驅動/DB 未就緒', backend: NURL ? 'no-driver' : 'no-env' });
    try {
      const rows = await sql`SELECT id, kind, email, name, company, funnel_tier, funnel_score, nurture_seq, nurture_step, order_status, amount, currency, product, at FROM leads ORDER BY at DESC LIMIT ${n}`;
      const agg = await sql`SELECT funnel_tier, count(*)::int AS n FROM leads WHERE at > now() - interval '7 days' GROUP BY funnel_tier`;
      return res.status(200).json({ ok: true, leads: rows, week_tier_counts: agg });
    } catch (e) { return res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 120) }); }
  }
  // 簡單限流（每 IP 10 分鐘 20 單，防機器人灌水名單）
  // DB 原子限流（每 IP 10 分鐘 20 單）。原本的 globalThis.__lrl 在 Serverless
  // 多實例下每個實例各自計數，等於沒有全域限流，故改為資料庫函式。
  { const ip0 = String((req.headers['x-forwarded-for'] || '')).split(',')[0].trim() || 'unknown';
    const sql0 = neon();
    if (sql0) {
      try {
        const rl = await sql0`SELECT lead_rate_hit(${ip0}, 600, 20) AS allowed`;
        if (rl[0] && rl[0].allowed === false) return res.status(429).json({ error: 'rate-limited' });
      } catch (e) { console.log('RATE_LIMIT_FAIL ' + String(e && e.message || e).slice(0, 120)); }
    } } // orbit-leads DB 原子限流
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });

  let b = {};
  try { b = await readBody(req); }
  catch { return res.status(400).json({ error: 'json required' }); }

  const f = (b.form && typeof b.form === 'object') ? b.form : {};
  const email = clip(b.email || f.email, 120);
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'valid email required' });

  const lead = {
    kind: clip(b.kind || f.kind || 'strategist-chat', 40),
    email,
    name: clip(f.name || b.name, 80),
    company: clip(f.company || b.company, 120),
    role: clip(f.role, 80),
    topic: clip(f.topic, 120),
    intent: clip(f.intent || b.intent, 160),   // ?kit= / ?plan= 意圖帶入
    message: clip(f.message, 800),
    industry: clip(b.industry || f.industry, 40),
    pain: clip(b.pain || f.pain, 300),
    page: clip(b.page || b.url, 160),
    phone: clip(f.phone || b.phone, 32),
    // 站別歸屬：上游 payload 的 site/source、x-site header、SITE_KEY 依序取值
    site: clip(b.site || b.source || (req.headers || {})['x-site'] || process.env.SITE_KEY || 'unknown', 60),
    source: clip(b.source || (req.headers || {})['x-site'] || process.env.SITE_KEY || 'unknown', 60),
    tenant_key: clip(b.tenant_key || process.env.DEFAULT_TENANT_ID || 'snt-main', 64),
    /* AC04-01 永久冪等識別：由 /api/order 帶入（穩定冪等鍵／正規化報價參照／明確訂購來源）；
       非訂單 lead 為空值 → 被唯一索引謂詞排除，不參與唯一性裁決。 */
    quote_ref: clip(b.quote_ref, 60),
    idem_key: clip(b.idem_key, 90),
    order_source: clip(b.order_source, 60),
    order_status: clip(b.order_status, 40),     // /api/order syncLead 帶入
    quote_id: clip(b.quote_id, 80),
    oc: clip(b.oc, 20).toUpperCase(),           // 訂單驗證碼（後端生成；人工通道對帳識別）
    amount: b.amount == null ? null : Number(b.amount),   // 訂單金額（人工通道入帳核對）
    currency: clip(b.currency, 8),              // 幣別（TWD／USD；嚴禁混用）
    product: clip(b.product, 200),              // 產品／服務名（人工通道履約依據）
    transcript: Array.isArray(b.transcript) ? b.transcript.slice(-8).map(m => ({
      r: String(m.r || m.role || ''), c: String(m.c || m.content || '').slice(0, 400)
    })) : [],
    at: new Date().toISOString(),
    /* 客源引流口：歸因欄位（入 console 日誌池與上游轉送；DB 欄位結構不動） */
    r: clip(b.r, 60),
    utm_source: clip(b.utm_source, 80),
    utm_medium: clip(b.utm_medium, 80),
    utm_campaign: clip(b.utm_campaign, 80),
    utm_content: clip(b.utm_content, 80),
    cta: clip(b.cta, 60),
    offer: clip(b.offer, 40),
    contact_channel: clip(b.contact_channel, 10),
    consent: b.consent === true,
    ip: (req.headers || {})['x-forwarded-for'] || ''
  };
  /* 獲客漏斗評分（與 corps funnel 同步——重複系刻意） */
  try {
    const F = [
      l => /(餐飲|餐|咖啡|食|軟體|saas|app|房|建案|製造|工廠|電商|顧問|醫療|教育|美容)/i.test(`${l.industry||''} ${l.message||''} ${l.note||''}`) ? 20 : 0,
      l => /(痛|困|流失|轉化|沒名單|沒客戶|流量|廣告|跳出|海外|夜間|多語|排名)/i.test(l.message || l.note || '') ? 15 : 0,
      l => /\$|NT\$|萬|千元|budget/i.test(`${l.budget||''} ${l.message||''} ${l.note||''}`) ? 20 : 0,
      l => /(老闆|總裁|總經理|負責人|founder|CEO|行銷經理|主管)/i.test(`${l.title||''} ${l.role||''} ${l.message||''}`) ? 15 : 0,
      l => /(急|馬上|這週|本月|deadline|asap)/i.test(`${l.timeline||''} ${l.message||''}`) ? 10 : 0,
      l => /(checkout|kit=|plan=R[123]|diagnose|offline|omo|try)/i.test(`${l.source||''} ${l.page||''}`) ? 10 : 0,
      l => (/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(l.email || '') && (l.phone || '').replace(/\D/g, '').length >= 8) ? 15 : 0,
    ];
    lead.funnel_score = F.reduce((a, fn) => a + fn(lead), 0);
    lead.funnel_tier = lead.funnel_score >= 70 ? 'hot' : lead.funnel_score >= 40 ? 'warm' : 'cold';
  } catch (e) { lead.funnel_score = null; }

  /* ZD-P0-02 修復（R2）：runtime log 僅記 allowlist——非識別性欄位＋隨機 correlation ID。
     email/姓名/電話/訊息/transcript/IP/secret/request body 及其雜湊一律不進 log（topic 亦為用戶內容，僅入 DB）。
     完整 lead 內容只走兩條受控路徑：① DB 持久化 ② 業主自有的 LEAD_PUSH_URL 推送（非 log；傳輸/保存/刪除規則由 owner 管理——見交接包 owner 行動項）。 */
  const cid = require('crypto').randomUUID();
  console.log('LEAD ' + JSON.stringify({
    cid, kind: lead.kind, site: lead.site, source: lead.source, page: lead.page, intent: lead.intent,
    order_status: lead.order_status, quote_id: lead.quote_id, r: lead.r,
    utm_source: lead.utm_source, utm_medium: lead.utm_medium, utm_campaign: lead.utm_campaign,
    utm_content: lead.utm_content, cta: lead.cta, offer: lead.offer, contact_channel: lead.contact_channel,
    consent: lead.consent,
    msg_len: String(lead.message || '').length,
    transcript_turns: Array.isArray(lead.transcript) ? lead.transcript.length : 0,
    funnel_score: lead.funnel_score, funnel_tier: lead.funnel_tier, at: lead.at
  }));
  if (process.env.LEAD_PUSH_URL) { try { await fetch(process.env.LEAD_PUSH_URL, { method: 'POST', signal: AbortSignal.timeout(3000), headers: { 'content-type': 'application/json', 'x-orbit-token': process.env.LEAD_PUSH_TOKEN || '' }, body: JSON.stringify(lead) }).then(r => { if (!r.ok) console.log('LEAD_PUSH_HTTP ' + r.status); }); } catch (e) { console.log('LEAD_PUSH_FAIL ' + String(e.message).slice(0, 60)); } }  // 業主自有推送通道：完整內容走這裡（非 log）；DB 全掛時此為唯一遞送路徑
  let r = await toNeon(lead);
  if (!r) r = await toSupabase(lead);
  const persisted = !!(r && r.ok);
  if (!persisted) console.log('LEAD_PERSIST_FAIL backend=' + String((r && r.backend) || 'none') + ' err=' + String((r && r.error) || 'all-backends-unavailable').slice(0, 120));
  if (!persisted) return res.status(503).json({ ok: false, persisted: false, backend: (r && r.backend) || 'none', error: 'persist-failed', note: '系統暫時無法寫入收單池（不是你的問題）。請稍後重試一次，或直接加 LINE 官方帳號，會有人馬上接手。' });  // ZD-P1-01：持久化失敗不得回 ok:true（log-pool 假成功已移除）
  /* ZD-REV-10（主站通知補鏈）：新詢問／訂單入庫後通知管理員（觸發人工接單訊號）。
     內容不含 email／電話／姓名等個資（僅業主可於後台名單查看完整內容——不複製不必要的個資）。
     Mock/真實分離：非 production 一律 log-only。 */
  {
    const NTF_KINDS = ['order-sandbox', 'order-reconciled', 'contact', 'strategist-chat', 'quote'];
    if (NTF_KINDS.includes(lead.kind) || lead.oc || (lead.order_status && lead.order_status !== 'sandbox_ordered')) {
      const ocTxt = lead.oc ? '\nOC 對帳碼：' + lead.oc : '';
      const amtTxt = lead.amount != null ? '\n金額：' + (lead.currency || 'TWD') + ' ' + lead.amount : '';
      const txt = '【新進收單】' + lead.kind + '｜站點 ' + lead.site + '\n狀態：' + (lead.order_status || 'received') + ocTxt + amtTxt + '\n來源頁：' + (lead.page || '—');
      if (process.env.VERCEL_ENV !== 'production') console.log('LEAD_NOTIFY_MOCK ' + lead.kind);   // 覆核 #7：未設 VERCEL_ENV 亦視為非 production
      else {
        const token = process.env.LINE_CHANNEL_TOKEN || process.env.LINE_CHANNEL_ACCESS_TOKEN || '';
        const tos = String(process.env.LINE_OPS_RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);
        if (token && tos.length) { try { for (const to of tos) await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ to, messages: [{ type: 'text', text: txt }] }) }); } catch (e) { console.log('LEAD_NOTIFY_FAIL ' + String(e.message || e).slice(0, 120)); } }
      }
    }
  }
  /* AC04-03：唯一性衝突時將既有訂單（訂單號＋OC＋狀態）回傳給 /api/order，由其 409 安全返回既有結果 */
  return res.status(200).json({ ok: true, persisted: true, backend: r.backend, duplicate: r.duplicate === true, ac04: r.ac04,
    ...(r.duplicate && r.existing ? { existing_order: r.existing.quote_id, existing_oc: r.existing.oc, existing_status: r.existing.order_status } : {}),
    note: '已收到你的需求，我們會盡快與你聯繫。' });  // 誠實文案：本端點無寄信行為，不再承諾「寄至你的信箱」
};
