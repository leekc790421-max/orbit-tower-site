-- ================================================================================
-- ZD-QC-03 / AC-04 · 30_post_apply_verify.sql
-- 套用後唯讀驗證——於 10_migration_v2.sql 成功後執行；全部為唯讀查詢。
-- 判讀：每節標注「期望結果」；任一不符＝驗證失敗，不得宣告套用完成。
-- ================================================================================

\echo '=== V1 四個唯一索引均已存在（期望 4 列，且 indexdef 與 Migration 定義一致） ==='
SELECT indexname, indexdef FROM pg_indexes
WHERE indexname IN ('idx_leads_final_order_idem','idx_leads_final_order_oc','idx_leads_final_order_orderno','idx_leads_dupguard_quoteid')
ORDER BY indexname;

\echo '=== V2 四個新增欄位均已存在（期望 4 列） ==='
SELECT column_name, data_type FROM information_schema.columns
WHERE table_name='leads' AND column_name IN ('quote_ref','idem_key','order_source','dup_superseded')
ORDER BY column_name;

\echo '=== V3 最終訂單唯一性實證（期望 0 列＝無任何報價參照擁有多筆有效訂單） ==='
SELECT quote_ref, count(*) FROM leads
WHERE kind='order-sandbox' AND quote_ref IS NOT NULL AND (dup_superseded IS DISTINCT FROM true)
GROUP BY quote_ref HAVING count(*) > 1;

\echo '=== V4 OC 唯一性實證（期望 0 列） ==='
SELECT oc, count(*) FROM leads
WHERE kind='order-sandbox' AND oc IS NOT NULL AND oc <> '' AND (dup_superseded IS DISTINCT FROM true)
GROUP BY oc HAVING count(*) > 1;

\echo '=== V5 訂單號唯一性實證（期望 0 列） ==='
SELECT quote_id, count(*) FROM leads
WHERE kind='order-sandbox' AND quote_id IS NOT NULL AND quote_id <> ''
GROUP BY quote_id HAVING count(*) > 1;

\echo '=== V6 認領資料與最終訂單關聯檢核（殘留認領：>2 分鐘且無對應訂單者，期望 0 列；'
     '有對應訂單之殘留認領＝可清理的孤兒列，列入 ops 待辦，不影響唯一性） ==='
SELECT g.quote_id AS claim_quote, g.at AS claim_at,
       EXISTS (SELECT 1 FROM leads o
               WHERE o.kind='order-sandbox' AND o.quote_ref = upper(g.quote_id)) AS order_exists
FROM leads g
WHERE g.kind='order-dupguard' AND g.at <= now() - interval '2 minutes'
ORDER BY g.at DESC LIMIT 50;

\echo '=== V7 冪等鍵覆蓋率（可識別訂單中 idem_key 應 100% 填寫；僅供參考統計） ==='
SELECT count(*) AS identifiable_orders,
       count(*) FILTER (WHERE idem_key IS NOT NULL) AS with_idem_key,
       count(*) FILTER (WHERE idem_key IS NULL)     AS without_idem_key_backfill_gap
FROM leads
WHERE kind='order-sandbox' AND quote_ref IS NOT NULL;

\echo '=== V8 狀態變更不破壞唯一性之結構驗證：idx 謂詞不含 order_status（期望 indexdef 不含 order_status 字樣） ==='
SELECT indexname, (indexdef LIKE '%order_status%') AS predicate_touches_status
FROM pg_indexes WHERE indexname = 'idx_leads_final_order_idem';
