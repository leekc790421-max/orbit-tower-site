/* ZD-QC-04（最終完成令六-2）：後台通行碼 hash 集中管理——採既有安全機制（env，與 WEBHOOK_SECRET 同模式）。
   ① 預設值保留既有 hash：env 未配置時行為完全不變（不得直接刪除導致功能中斷）。
   ② 輪換路徑＝業主設定 env CC_KEY_HASH＝SHA-256(新通行碼)（小寫 hex），呼叫端與程式零改碼。
   ③ 比對一律常數時間（timingSafeEqual），長度不等即拒（不洩長度差）。
   ④ hash 只存在於後端；前端／報告不得出現 hash 或通行碼明文。 */
'use strict';

const FALLBACK_HASH = 'c0430001866f79d9fcdfdbbd8b75bed967ffe86007b78603648db586cf0d4866';

function expected() {
  return String(process.env.CC_KEY_HASH || FALLBACK_HASH).trim().toLowerCase();
}

function hashEq(a, b) {
  const bs = Buffer.from(String(a || ''), 'utf8');
  const bt = Buffer.from(String(b || ''), 'utf8');
  if (!bs.length || bs.length !== bt.length) return false;
  return require('crypto').timingSafeEqual(bs, bt);
}

module.exports = {
  hash: expected,
  /* 通行驗證：given＝X-CC-Key header（SHA-256 hex，呼叫端自行小寫化） */
  ok(given) { return hashEq(String(given || '').trim().toLowerCase(), expected()); },
};
