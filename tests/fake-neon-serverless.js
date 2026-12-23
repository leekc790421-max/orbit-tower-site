'use strict';
/* ZD-QC-03 測試基礎設施：fake @neondatabase/serverless。
   僅供 node --test 隔離環境使用（由 tests/zd-qc03-order.test.mjs 以 Module._load 掛鉤導入），
   不參與正式部署。支援 /api/order.js 實際使用的查詢型態；未知 SQL 一律拋錯（fail loud，
   防止測試靜默失真）。零外部網路、零正式資料。
   覆驗輪（Manus FAIL #2）新增：order-dupguard 並發認領列（INSERT…WHERE NOT EXISTS…RETURNING id／DELETE 釋放）、
   failWrite 開關（模擬認領寫入故障）、查重 SELECT 補 kind='order-sandbox' 過濾（與正式 SQL 同語意，認領列不算訂單）。 */
const state = { orders: [], ocKnown: new Set(), failSelect: false, failWrite: false, seq: 1 };
const GUARD_TTL_MS = 2 * 60 * 1000;   // 與正式 SQL interval '2 minutes' 同口徑

function fakeQuery(strings, vals) {
  const s0 = (strings && strings[0]) || '';
  const v = vals || [];
  if (s0.startsWith('INSERT INTO leads')) {   // 寫入語句先判別：並發認領列／核銷事件列
    if (state.failWrite) throw new Error('fake-db: failWrite');
    if (s0.includes("SELECT 'order-dupguard'")) {   // 原子並發認領（INSERT…WHERE NOT EXISTS…RETURNING id）
      const needle = String(v[5] || '').replace(/^%/, '').replace(/%$/, '');
      const hasOrder = state.orders.some(o => o.kind === 'order-sandbox' && (((o.transcript && o.transcript[0] && o.transcript[0].c) || '').includes(needle)));
      const hasGuard = state.orders.some(o => o.kind === 'order-dupguard' && o.quote_id === v[6] && (Date.now() - new Date(o.at).getTime()) < GUARD_TTL_MS);
      if (hasOrder || hasGuard) return [];
      const id = 'fake-row-' + state.seq++;
      state.orders.push({ id, kind: 'order-dupguard', email: '', order_status: 'dupguard', quote_id: v[0], oc: '', amount: v[1], currency: 'TWD', product: v[2], transcript: JSON.parse(v[3] || '[]'), at: v[4] });
      return [{ id }];
    }
    state.orders.push({ id: 'fake-row-' + state.seq++, email: v[0], order_status: 'reconciled', quote_id: v[1], oc: v[2], amount: v[3], currency: v[4], product: v[5], transcript: JSON.parse(v[8] || '[]'), at: v[9] });   // 核銷事件列
    return [];
  }
  if (s0.startsWith('DELETE FROM leads')) {   // 認領釋放（best-effort）
    if (state.failWrite) throw new Error('fake-db: failWrite');
    for (let i = state.orders.length - 1; i >= 0; i--) { const o = state.orders[i]; if (o.kind === 'order-dupguard' && o.quote_id === v[0]) state.orders.splice(i, 1); }
    return [];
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
