'use strict';
/* ZD-QC-03 測試基礎設施：fake @neondatabase/serverless。
   僅供 node --test 隔離環境使用（由 tests/zd-qc03-order.test.mjs 以 Module._load 掛鉤導入），
   不參與正式部署。支援 /api/order.js 實際使用的查詢型態；未知 SQL 一律拋錯（fail loud，
   防止測試靜默失真）。零外部網路、零正式資料。
   覆驗輪（Manus FAIL #2）新增：order-dupguard 並發認領列（INSERT…WHERE NOT EXISTS…RETURNING id／DELETE 釋放）、
   AC-04 收斂輪更新：認領權杖（pain 欄）持久化、過期認領拋 23505（對齊真實唯一索引）、接管式 DELETE（stale 限定）、ensureClaim 原子續約驗權，
   failWrite 開關（模擬認領寫入故障）、查重 SELECT 補 kind='order-sandbox' 過濾（與正式 SQL 同語意，認領列不算訂單）。 */
const state = { orders: [], ocKnown: new Set(), failSelect: false, failWrite: false, seq: 1 };
const GUARD_TTL_MS = 2 * 60 * 1000;   // 與正式 SQL interval '2 minutes' 同口徑

function fakeQuery(strings, vals) {
  const s0 = (strings && strings[0]) || '';
  const v = vals || [];
  if (s0.startsWith('INSERT INTO leads')) {   // 寫入語句先判別：並發認領列／核銷事件列
    if (state.failWrite) throw new Error('fake-db: failWrite');
    if (s0.includes("SELECT 'order-dupguard'")) {   // 原子並發認領（INSERT…WHERE NOT EXISTS…RETURNING id）
      /* AC-04 收斂後參數布局：v0=quoteRef v1=amount v2=product v3=pain權杖 v4=transcript v5=at v6=needle v7=quoteRef。
         語意對齊真實唯一索引 idx_leads_dupguard_quoteid：既有訂單或「新鮮認領」→ 0 列（NOT EXISTS 擋下）；
         「過期認領」仍占位 → 拋 23505（真實 DB 由唯一索引拋出）。 */
      const needle = String(v[6] || '').replace(/^%/, '').replace(/%$/, '');
      const hasOrder = state.orders.some(o => o.kind === 'order-sandbox' && (((o.transcript && o.transcript[0] && o.transcript[0].c) || '').includes(needle)));
      const guards = state.orders.filter(o => o.kind === 'order-dupguard' && o.quote_id === v[7]);
      const freshGuard = guards.some(o => (Date.now() - new Date(o.at).getTime()) < GUARD_TTL_MS);
      if (hasOrder || freshGuard) return [];
      if (guards.length) { const e = new Error('duplicate key value violates unique constraint "idx_leads_dupguard_quoteid"'); e.code = '23505'; throw e; }
      const id = 'fake-row-' + state.seq++;
      state.orders.push({ id, kind: 'order-dupguard', email: '', order_status: 'dupguard', quote_id: v[0], oc: '', amount: v[1], currency: 'TWD', product: v[2], pain: v[3], transcript: JSON.parse(v[4] || '[]'), at: v[5] });
      return [{ id }];
    }
    state.orders.push({ id: 'fake-row-' + state.seq++, email: v[0], order_status: 'reconciled', quote_id: v[1], oc: v[2], amount: v[3], currency: v[4], product: v[5], transcript: JSON.parse(v[8] || '[]'), at: v[9] });   // 核銷事件列
    return [];
  }
  if (s0.startsWith('DELETE FROM leads')) {   // 認領刪除：釋放（pain 權杖限定）／過期接管（stale 限定、RETURNING id）
    if (state.failWrite) throw new Error('fake-db: failWrite');
    const removed = [];
    for (let i = state.orders.length - 1; i >= 0; i--) {
      const o = state.orders[i];
      if (o.kind !== 'order-dupguard' || o.quote_id !== v[0]) continue;
      if (s0.includes('pain =') && o.pain !== v[1]) continue;                       // 釋放：僅刪自身權杖列
      if (s0.includes("at <=") && (Date.now() - new Date(o.at).getTime()) < GUARD_TTL_MS) continue;   // 接管：僅刪過期認領
      removed.push({ id: o.id });
      state.orders.splice(i, 1);
    }
    return s0.includes('RETURNING') ? removed : [];
  }
  if (s0.startsWith('UPDATE leads SET at')) {   // ensureClaim：原子續約＋驗所有權（pain 權杖＋未過期）
    const o = state.orders.find(x => x.kind === 'order-dupguard' && x.quote_id === v[1] && x.pain === v[2] && (Date.now() - new Date(x.at).getTime()) < GUARD_TTL_MS);
    if (!o) return [];
    o.at = v[0];
    return [{ id: o.id }];
  }
  if (s0.startsWith('SELECT id, at FROM leads WHERE kind = ')) {   // 23505 分流：認領列新鮮度查詢
    const g = state.orders.filter(o => o.kind === 'order-dupguard' && o.quote_id === v[0])
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 1)
      .map(o => ({ id: o.id, at: o.at }));
    return g;
  }
  if (state.failSelect) throw new Error('fake-db: failSelect');
  if (s0.includes('SELECT 1 FROM leads WHERE oc')) return state.ocKnown.has(v[0]) ? [1] : [];   // ocDedupe
  if (s0.includes("kind = 'order-sandbox'")) {                                                   // 重複提交查重（僅 order-sandbox 列；認領列不算訂單）
    if (s0.includes('transcript')) {
      const needle = String(v[0] || '').replace(/^%/, '').replace(/%$/, '');
      return state.orders.filter(o => o.kind === 'order-sandbox' && (((o.transcript && o.transcript[0] && o.transcript[0].c) || '').includes(needle))).slice(0, 1).map(o => ({ quote_id: o.quote_id, oc: o.oc }));
    }
    return state.orders.filter(o => o.kind === 'order-sandbox' && o.email === v[0] && Number(o.amount) === Number(v[1])).slice(0, 1).map(o => ({ quote_id: o.quote_id, oc: o.oc }));
  }
  if (s0.startsWith('SELECT id, email')) {   // 核銷前查單（ORDER BY at DESC 取最新）
    return state.orders.filter(o => o.quote_id === v[0] && o.oc === v[1])
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 1)
      .map(o => ({ id: o.id, email: o.email, amount: o.amount, currency: o.currency, product: o.product, order_status: o.order_status, oc: o.oc }));
  }
  if (s0.startsWith('SELECT order_status')) {   // 前台狀態回查（ref＋OC 雙因子）
    return state.orders.filter(o => o.quote_id === v[0] && o.oc === v[1])
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 1)
      .map(o => ({ order_status: o.order_status, oc: o.oc, amount: o.amount, currency: o.currency, product: o.product, at: o.at }));
  }
  if (s0.startsWith("UPDATE leads SET order_status = 'reconciled'")) {   // 原子防重複核銷
    const o = state.orders.find(x => x.id === v[0] && x.order_status !== 'reconciled');
    if (!o) return [];
    o.order_status = 'reconciled';
    return [{ id: o.id }];
  }
  throw new Error('fake-db: unsupported SQL: ' + s0.slice(0, 90));
}

module.exports = {
  __state: state,
  neon() { return (strings, ...vals) => fakeQuery(strings, vals); },
};
