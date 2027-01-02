/* SNT-R07 Tower 橋接器（§四核准之第二波整合）— 貼入 orbit-tower-site repo 之 api/order-bridge.js
 *
 * 職責：把 tower 既有報價／訂單事件轉為中央訂單生命週期操作，建立「舊訂單↔中央訂單」唯一對應。
 *
 * 冪等設計（§四：禁止重複收款／重複建立訂單／重複建立工單）：
 *   每個步驟的 transition_id = `tw-{towerRef}-{step}`——重送同一事件，中央引擎回 duplicate、零副作用。
 *   central 訂單的 meta.tower_ref 保留 tower 原始編號；QT- 報價號存 quote_no 與 meta。
 *
 * 保留義務（§四）：QT- 報價編號、原始報價資料、既有付款紀錄、Stripe/PayPal 安全設定、
 *   客戶成交條件——本橋只讀 tower 事件並「新增」中央紀錄，不修改 tower 任何既有資料。
 *
 * 權限（§十）：本橋 actor 一律 {type:'agent', id:'tower-bridge'}。
 *   PAYMENT_VERIFIED／FINAL_PAYMENT_VERIFIED／REFUNDED 屬 AUTHORIZED_HUMAN_ONLY，
 *   本橋「不提供」這些 action——核銷由最高管理者經中央 API／ops 介面執行。
 *
 * 環境變數：
 *   CENTRAL_ORDERS_URL（預設 https://snt-central-ops.xingdeng.tw/api/orders）
 *   SNT_OPS_KEY（＝central-ops 的 OPS_ADMIN_KEY 同值）
 *
 * 動作：
 *   POST { action:'sync', towerRef, quoteNo?, email?, name?, amount, currency?, productCode?,
 *          paymentMode?('prepay_deposit'|'prepay_full'|'postpaid'|'free'), note? }
 *     → 建立中央訂單並推進到 ORDER_CREATED（tower 客戶按下結帳＝報價確認）→AWAITING_PAYMENT
 *   POST { action:'payment_submitted', towerRef, proofRef, method?, submittedBy? }
 *     → AWAITING_PAYMENT → PAYMENT_SUBMITTED（僅提交證明；核銷人工）
 *   GET → 自診（不洩漏金鑰）
 */

const DEFAULT_UPSTREAM = 'https://snt-central-ops.xingdeng.tw/api/orders';
const upstream = () => process.env.CENTRAL_ORDERS_URL || DEFAULT_UPSTREAM;
const opsKey = () => process.env.SNT_OPS_KEY || '';
const ACTOR = { type: 'agent', id: 'tower-bridge' };
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length) return req.body;
  const chunks = [];
  await new Promise((r) => { req.on('data', (x) => chunks.push(x)); req.on('end', r); });
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function central(path, method, payload) {
  const r = await fetch(upstream() + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-snt-ops-key': opsKey() },
    signal: AbortSignal.timeout(9000),
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const txt = await r.text();
  let j = null;
  try { j = JSON.parse(txt); } catch { /* 非 JSON */ }
  return { status: r.status, ok: r.ok, json: j, raw: txt.slice(0, 200) };
}

/** 推進一個轉移；duplicate 視為成功（冪等）。 */
async function step(orderId, towerRef, stepName, to, evidence) {
  const res = await central(`/${orderId}/transition`, 'POST', {
    to, transition_id: `tw-${towerRef}-${stepName}`, actor: ACTOR, evidence,
  });
  if (!res.ok) {
    const code = res.json?.error?.code || res.json?.error || res.raw;
    if (code === 'ORDER_ALREADY_IN_STATE' || code === 'ORDER_NOT_FOUND') return res; // 呼叫端判斷
    throw new Error(`中央轉移失敗 ${towerRef} ${to}: ${code}`);
  }
  return res;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();

  if (req.method === 'GET') {
    return res.status(200).json({
      ok: true, endpoint: 'order-bridge', upstream: upstream(),
      ops_key_configured: Boolean(opsKey()),
      actor: ACTOR, human_only_actions: '核銷（PAYMENT_VERIFIED／FINAL_PAYMENT_VERIFIED）與退款（REFUNDED）一律由人工於中央執行',
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: '只接受 POST' });
  if (!opsKey()) return res.status(503).json({ ok: false, error: 'SNT_OPS_KEY 未設定：橋接器未接入中央。' });

  let b;
  try { b = await readBody(req); } catch { return res.status(400).json({ ok: false, error: '資料格式不對' }); }
  const towerRef = clip(b.towerRef, 40);
  if (!towerRef) return res.status(400).json({ ok: false, error: 'towerRef 必填（tower 原始訂單編號）' });

  try {
    if (b.action === 'sync') {
      const amount = Number(b.amount) || 0;
      const paymentMode = ['prepay_deposit', 'prepay_full', 'postpaid', 'free'].includes(b.paymentMode) ? b.paymentMode : 'prepay_deposit';
      // ① 建立中央訂單（冪等鍵 tw-{ref}-create）
      const create = await central('', 'POST', {
        site: 'tower', product_code: clip(b.productCode, 80) || 'TOWER-ORDER',
        payment_mode: paymentMode, amount_total: amount, currency: clip(b.currency, 8) || 'TWD',
        quote_no: clip(b.quoteNo, 40) || undefined,
        transition_id: `tw-${towerRef}-create`, actor: ACTOR,
        meta: {
          integration: 'tower-bridge', tower_ref: towerRef,
          quote_no: clip(b.quoteNo, 40) || undefined,
          customer: { email: clip(b.email, 120) || undefined, name: clip(b.name, 80) || undefined },
          original_terms: clip(b.note, 500) || undefined, /* 客戶成交條件原樣保留 */
          synced_at: new Date().toISOString(),
        },
      });
      if (!create.ok) {
        // 已存在（冪等重送）→ 取回既有訂單繼續推進
        const dup = create.json?.error?.message || '';
        if (!/transition_id|duplicate|already/i.test(String(dup)) ) {
          return res.status(502).json({ ok: false, error: '中央建立訂單失敗：' + create.raw });
        }
      }
      const order = create.json?.order;
      if (!order) return res.status(502).json({ ok: false, error: '中央未回傳訂單物件：' + create.raw });
      const oid = order.id;
      // ② 推進至 ORDER_CREATED（tower 客戶按下結帳＝確認報價）
      await step(oid, towerRef, 'req', 'REQUIREMENTS_CONFIRMED', { requirements_ref: `tower:${towerRef}` });
      await step(oid, towerRef, 'quote', 'QUOTED', { quote_no: clip(b.quoteNo, 40) || `QT-TW-${towerRef}`, amount, scope: clip(b.note, 300) || 'tower 既有報價條件' });
      await step(oid, towerRef, 'accept', 'QUOTE_ACCEPTED', { customer_confirmation: `tower checkout ${towerRef}（客戶於 tower 送出結帳＝確認報價）` });
      await step(oid, towerRef, 'order', 'ORDER_CREATED', {});
      // ③ prepay 類：進入等待收款（付款指示＝tower checkout/金流說明）
      if (paymentMode !== 'free' && paymentMode !== 'postpaid') {
        await step(oid, towerRef, 'awaitpay', 'AWAITING_PAYMENT', { payment_instructions_ref: `tower:${towerRef}:checkout` });
      }
      const cur = await central(`/${oid}`, 'GET', undefined);
      return res.status(200).json({
        ok: true, tower_ref: towerRef, central_id: oid,
        central_order_no: order.order_no, state: cur.json?.order?.state || 'ORDER_CREATED',
        note: '核銷由人工於中央執行（AUTHORIZED_HUMAN_ONLY）；本橋不代核。',
      });
    }

    if (b.action === 'payment_submitted') {
      const proofRef = clip(b.proofRef, 200);
      if (!proofRef) return res.status(400).json({ ok: false, error: 'proofRef 必填（付款證明）' });
      const lookup = await central(`?limit=100&site=tower`, 'GET', undefined);
      const found = (lookup.json?.orders || []).find((o) => o.meta && o.meta.tower_ref === towerRef);
      if (!found) return res.status(404).json({ ok: false, error: `中央找不到 tower_ref=${towerRef} 的訂單（請先 action=sync）` });
      await step(found.id, towerRef, 'proof', 'PAYMENT_SUBMITTED', {
        payment_proof_ref: proofRef, payment_method: clip(b.method, 40) || undefined,
        submitted_by: clip(b.submittedBy, 80) || `tower:${towerRef}`,
      });
      return res.status(200).json({ ok: true, tower_ref: towerRef, central_id: found.id, state: 'PAYMENT_SUBMITTED', note: '待人工核銷。' });
    }

    return res.status(400).json({ ok: false, error: "action 必須是 'sync' 或 'payment_submitted'" });
  } catch (e) {
    return res.status(502).json({ ok: false, error: '中央派工系統連線失敗：' + String(e.message || e).slice(0, 120) });
  }
};
