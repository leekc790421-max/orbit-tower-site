-- ================================================================================
-- ZD-QC-03 / AC-04 · 20_plan_b_dedupe.sql
-- 既存重複訂單處理方案（Plan B）——【本檔任何執行均需董事長個別授權，本輪 BLOCKED】
--
-- 觸發條件：10_migration_v2.sql 於 STOP-04/05/06 偵得既存重複資料。
-- 處理原則（執行令第四節：不得刪除、覆蓋或破壞既有有效訂單）：
--   ① 同一報價參照多筆訂單列：保留「最早建立」者為有效訂單（保序、可追溯、符合商業事實——
--      第一筆成立時客戶即取得 OC），其餘僅標記 dup_superseded=true（不改值、不刪列、可逆）。
--   ② OC 重複／訂單號重複且跨不同報價：屬資料品質事故（非本次流程缺陷可自動判定），
--      僅輸出報告供逐組人工審查與董事長裁決，本檔不自動標記。
--   ③ 全程於交易內執行；執行前後列數不變（僅欄位標記，無任何 DELETE/UPDATE 既有欄位值）。
-- ================================================================================

\echo '=== Plan B 第 0 步：處理前快照（唯讀，留存證據） ==='
SELECT count(*) AS total_rows_before FROM leads;

\echo '=== Plan B 第 1 步：列出將被標記的列（唯讀預覽，人工核對後再執行第 2 步） ==='
SELECT id, quote_id, oc, quote_ref, idem_key, order_status, amount, at,
       row_number() OVER (PARTITION BY idem_key ORDER BY at ASC, id ASC) AS rn_keep1
FROM leads
WHERE kind='order-sandbox'
  AND idem_key IS NOT NULL
  AND (dup_superseded IS DISTINCT FROM true)
  AND idem_key IN (
    SELECT idem_key FROM leads
    WHERE kind='order-sandbox' AND idem_key IS NOT NULL AND (dup_superseded IS DISTINCT FROM true)
    GROUP BY idem_key HAVING count(*) > 1)
ORDER BY idem_key, at ASC, id ASC;

-- ════════════════════════════════════════════════════════════════════════════════
-- Plan B 第 2 步：標記重複（需董事長個別授權）——正式庫執行前請解除下方註解
-- ════════════════════════════════════════════════════════════════════════════════
-- BEGIN;
-- UPDATE leads SET dup_superseded = true WHERE kind='order-sandbox' AND idem_key IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) AND id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY idem_key ORDER BY at ASC, id ASC) AS rn FROM leads WHERE kind='order-sandbox' AND idem_key IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) AND idem_key IN (SELECT idem_key FROM leads WHERE kind='order-sandbox' AND idem_key IS NOT NULL AND (dup_superseded IS DISTINCT FROM true) GROUP BY idem_key HAVING count(*) > 1)) t WHERE rn > 1);
-- COMMIT;
-- ════════════════════════════════════════════════════════════════════════════════

\echo '=== Plan B 第 4 步：OC／訂單號跨報價重複報告（僅報告不自動處理，交董事長裁決） ==='
SELECT oc, array_agg(quote_ref ORDER BY at) AS involved_quote_refs, count(*) AS n
FROM leads
WHERE kind='order-sandbox' AND oc IS NOT NULL AND oc <> '' AND (dup_superseded IS DISTINCT FROM true)
GROUP BY oc HAVING count(*) > 1;

SELECT quote_id AS orderno, array_agg(quote_ref ORDER BY at) AS involved_quote_refs, count(*) AS n
FROM leads
WHERE kind='order-sandbox' AND quote_id IS NOT NULL AND quote_id <> ''
GROUP BY quote_id HAVING count(*) > 1;
