-- ================================================================================
-- ZD-QC-03 / AC-04 · 00_readonly_snapshot.sql
-- 正式資料庫「唯讀快照＋六項檢核」——僅含 SELECT／catalog 查詢，無任何寫入。
-- 執行者：具正式庫唯讀權限之 DBA／業主（Neon SQL Editor 或 psql）。
-- 目的：執行令第二節六項清單 + 第五節第 1 項「正式 Schema 唯讀快照」。
-- 注意：Z.AI 本輪未能取得正式庫連線憑證（Vercel env 解密被拒），本檔為待執行稿；
--       執行結果請原樣存檔回傳，作為 Migration v2 執行前的唯一事實依據。
-- 產出六節對應：
--   §1 訂單資料表結構  §2 現有唯一索引  §3 報價單與 OC 關聯欄位
--   §4 Idempotency Key 現況  §5 並發寫入處理現況  §6 既存重複資料風險
-- ================================================================================

\echo '=== §0 引擎版本與資料庫識別（唯讀） ==='
SELECT version() AS engine_version, current_database() AS db_name, now() AS snapshot_at;

\echo '=== §1 訂單資料表結構（leads 欄位清單） ==='
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_name = 'leads'
ORDER BY ordinal_position;

\echo '=== §2 現有唯一索引（全部） ==='
SELECT indexname, indexdef
FROM pg_indexes
WHERE tablename = 'leads'
ORDER BY indexname;

\echo '=== §2b 現有約束（主鍵／唯一） ==='
SELECT conname, contype, pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'leads'::regclass
ORDER BY conname;

\echo '=== §3 報價單與 OC 關聯欄位現況（聚合統計，無個資） ==='
-- 3.1 訂單列（kind='order-sandbox'）各識別欄位填寫率
SELECT
  count(*)                                                  AS order_rows_total,
  count(*) FILTER (WHERE quote_id  IS NOT NULL AND quote_id <> '')  AS has_quote_id_orderno,
  count(*) FILTER (WHERE oc        IS NOT NULL AND oc <> '')        AS has_oc,
  count(*) FILTER (WHERE amount    IS NOT NULL)                     AS has_amount,
  count(*) FILTER (WHERE transcript->0->>'c' LIKE '%quoteRef=%')    AS has_quoteRef_in_transcript
FROM leads WHERE kind = 'order-sandbox';

-- 3.2 認領列（kind='order-dupguard'）現況
SELECT
  count(*) AS dupguard_rows_total,
  count(*) FILTER (WHERE at > now() - interval '2 minutes') AS fresh_claims_now,
  min(at) AS oldest_claim_at, max(at) AS newest_claim_at
FROM leads WHERE kind = 'order-dupguard';

\echo '=== §4 Idempotency Key 現況 ==='
SELECT
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='leads' AND column_name='idem_key')  AS has_idem_key_column,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='leads' AND column_name='quote_ref') AS has_quote_ref_column,
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='leads' AND column_name='order_source') AS has_order_source_column,
  EXISTS (SELECT 1 FROM pg_indexes WHERE indexname='idx_leads_final_order_idem')  AS has_final_order_idem_index,
  EXISTS (SELECT 1 FROM pg_indexes WHERE indexname='idx_leads_dupguard_quoteid')  AS has_dupguard_claim_index;

\echo '=== §5 並發寫入處理現況（DB 端輔助函式／觸發器） ==='
SELECT tgname, tgtype FROM pg_trigger WHERE tgrelid='leads'::regclass AND NOT tgisinternal;
SELECT proname, pg_get_function_identity_arguments(oid) AS args
FROM pg_proc WHERE proname IN ('lead_rate_hit','trigger_notify_lead') AND pronamespace = 'public';

\echo '=== §6 既存重複資料風險偵測（唯讀；0 列＝乾淨，>0 列＝需 Plan B） ==='
-- 6.1 同報價參照多筆訂單（依 transcript 內 quoteRef 抽取）
SELECT substring(transcript->0->>'c' from 'quoteRef=([^ ]+)') AS quote_ref, count(*) AS dup_rows
FROM leads
WHERE kind='order-sandbox'
  AND transcript->0->>'c' LIKE '%quoteRef=%'
GROUP BY 1 HAVING count(*) > 1
ORDER BY dup_rows DESC LIMIT 50;

-- 6.2 同 OC 多筆訂單列（僅計 order-sandbox；核銷事件列 kind='order-reconciled' 為設計內副本，不計）
SELECT oc, count(*) AS dup_rows
FROM leads
WHERE kind='order-sandbox' AND oc IS NOT NULL AND oc <> ''
GROUP BY oc HAVING count(*) > 1
ORDER BY dup_rows DESC LIMIT 50;

-- 6.3 同訂單號多筆訂單列
SELECT quote_id, count(*) AS dup_rows
FROM leads
WHERE kind='order-sandbox' AND quote_id IS NOT NULL AND quote_id <> ''
GROUP BY quote_id HAVING count(*) > 1
ORDER BY dup_rows DESC LIMIT 50;

-- 6.4 殘留認領列（>2 分鐘未釋放，且對應報價尚無訂單）
SELECT g.quote_id AS claim_quote, g.at AS claim_at,
       EXISTS (SELECT 1 FROM leads o WHERE o.kind='order-sandbox'
                 AND o.transcript->0->>'c' LIKE '%quoteRef=' || g.quote_id || '%') AS order_exists
FROM leads g
WHERE g.kind='order-dupguard' AND g.at <= now() - interval '2 minutes'
ORDER BY g.at DESC LIMIT 50;

\echo '=== §7 at 欄位型別確認（Migration STOP-03 之預檢） ==='
SELECT data_type FROM information_schema.columns WHERE table_name='leads' AND column_name='at';
