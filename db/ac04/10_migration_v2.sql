-- ================================================================================
-- ZD-QC-03 / AC-04 · 10_migration_v2.sql
-- 最終有效訂單「資料庫級永久唯一約束」Migration（修訂版 v2，四階段結構）
-- 狀態：草案。依執行令，本輪【不授權】於正式庫執行；本檔已於隔離 PostgreSQL 17.12
--       真實環境完成 T01～T14 全量驗證（證據見測試報告）。
-- 核心目標：同一有效報價參照（訂購參照），不論重複提交、並行競爭、認領過期、
--           服務中斷、交易恢復或回應遺失，最終有效訂單在資料庫中永遠只能有一筆。
-- 設計原則：
--   1) 唯一約束直接涵蓋「最終有效訂單列」（kind='order-sandbox'），不再僅約束認領列。
--   2) 不刪除、不覆蓋、不破壞任何既有資料列；只新增欄位與索引，全部語句冪等可重入。
--   3) NULL／空字串／舊制資料一律排除於索引謂詞之外，不參與唯一性裁決。
--   4) 四階段結構（解決「STOP 後 Plan B 無欄位可用」的流程斷點）：
--        Phase 0 前置檢核（唯讀；STOP-01/02/03 即停，零變更）
--        Phase 1 新增欄位（獨立交易提交；冪等；後續任何 STOP 皆不回滾本階段）
--        Phase 2 回填（獨立交易提交；冪等；僅填新增欄位之 NULL 值）
--        Phase 3 既存重複偵測＋唯一索引（單一交易；STOP-04/05/06 或 SQL 錯誤＝本階段整體回滾，
--                Phase 1/2 已提交之欄位與回填值保留——對既有流程完全惰性、無副作用，
--                Plan B（20）需依賴 dup_superseded 欄位，故必須先於本階段提交）
--   5) 既有重複訂單存在時必須先經 20_plan_b_dedupe.sql（需董事長個別授權）處理。
-- 與應用層的關係：程式（api/leads.js）以 ON CONFLICT 對準 idx_leads_final_order_idem
--   衝突即安全讀回既有訂單；SELECT 查重／認領鎖／TTL 僅為快速路徑，非唯一屏障。
-- 執行序：00 快照 →（備份，見 40）→ 本檔 → 30 套用後驗證。
-- 可重入：全檔可重複執行；Phase 0/1/2/3 皆冪等。
-- ================================================================================

-- ════════════════════════════════════════════════════════════════════════════
-- Phase 0 前置檢核（唯讀；任一 STOP 即停止，不做任何變更，不得猜測或帶病執行）
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_missing   TEXT;
  v_at_type   TEXT;
BEGIN
  -- STOP-01：leads 表必須存在
  IF NOT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'leads') THEN
    RAISE EXCEPTION 'STOP-01: leads 表不存在——正式 Schema 與程式碼反推不一致，停止遷移並呈報董事長';
  END IF;

  -- STOP-02：既有必要欄位必須齊備（程式碼實際寫入之欄位）
  SELECT string_agg(t.c, ', ') INTO v_missing FROM (
    SELECT unnest(ARRAY['kind','quote_id','transcript','oc','amount','currency','product','order_status','at']) AS c
  ) t
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns ic
    WHERE ic.table_name = 'leads' AND ic.column_name = t.c
  );
  IF v_missing IS NOT NULL THEN
    RAISE EXCEPTION 'STOP-02: leads 缺少既有必要欄位 (%)——停止遷移並呈報董事長', v_missing;
  END IF;

  -- STOP-03：at 必須為時間型別（認領 TTL「at > now()-interval」與 15 分鐘查重窗之語意前提；
  --          若為 TEXT 表示正式庫與程式假設不符，必須另行決策，不得帶病建立索引）
  SELECT data_type INTO v_at_type FROM information_schema.columns
  WHERE table_name = 'leads' AND column_name = 'at';
  IF v_at_type IS DISTINCT FROM 'timestamp with time zone'
     AND v_at_type IS DISTINCT FROM 'timestamp without time zone' THEN
    RAISE EXCEPTION 'STOP-03: at 型別為 %（非時間型）——認領 TTL／查重時間窗語意不成立，停止並呈報董事長', v_at_type;
  END IF;
END $$;

-- ════════════════════════════════════════════════════════════════════════════
-- Phase 1 新增欄位（獨立交易提交；ADD COLUMN IF NOT EXISTS 冪等可重入；
--          既有資料不受影響、新欄位對舊列為 NULL；後續 STOP 不回滾本階段）
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS quote_ref      TEXT;    -- AC04-01 報價參照（結構化，取代 transcript 文字埋藏）
ALTER TABLE leads ADD COLUMN IF NOT EXISTS idem_key       TEXT;    -- AC04-01 永久冪等鍵（'Q:'+報價參照／'R:'+穩定替代識別碼）
ALTER TABLE leads ADD COLUMN IF NOT EXISTS order_source   TEXT;    -- AC04-01 明確訂購來源
ALTER TABLE leads ADD COLUMN IF NOT EXISTS dup_superseded BOOLEAN; -- AC04-02 既存重複標記（僅 Plan B 使用；不刪列、可逆）
COMMIT;

-- ════════════════════════════════════════════════════════════════════════════
-- Phase 2 回填（獨立交易提交；僅填「新增欄位」之 NULL 值；不改任何既有欄位值；可重入）
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
-- 2.1 從 transcript 首則文字抽取報價參照（長度 3~40 合理窗；抽不出者保持 NULL，不猜測）
UPDATE leads
SET quote_ref = upper(substring(transcript->0->>'c' from 'quoteRef=([^ ]+)'))
WHERE kind = 'order-sandbox'
  AND quote_ref IS NULL
  AND transcript->0->>'c' LIKE '%quoteRef=%'
  AND length(substring(transcript->0->>'c' from 'quoteRef=([^ ]+)')) BETWEEN 3 AND 40;

-- 2.2 為可識別訂單列建立永久冪等鍵（同一報價 → 永遠同一鍵；無 TTL、無隨機性）
UPDATE leads
SET idem_key = 'Q:' || quote_ref
WHERE kind = 'order-sandbox'
  AND idem_key IS NULL
  AND quote_ref IS NOT NULL
  AND (dup_superseded IS DISTINCT FROM true);
COMMIT;

-- ════════════════════════════════════════════════════════════════════════════
-- Phase 3 既存重複偵測＋唯一約束（單一交易；STOP 即整體回滾本階段；
--          Phase 1/2 已提交之物保留——惰性無副作用，Plan B 依賴之欄位已在）
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

-- 3.1 既存重複偵測（建立唯一索引前的硬停止條件；>0 組即 STOP，交 Plan B／董事長決策）
DO $$
DECLARE
  v_dup_ref  BIGINT;
  v_dup_oc   BIGINT;
  v_dup_ord  BIGINT;
BEGIN
  SELECT count(*) INTO v_dup_ref FROM (
    SELECT quote_ref FROM leads
    WHERE kind='order-sandbox' AND quote_ref IS NOT NULL AND (dup_superseded IS DISTINCT FROM true)
    GROUP BY quote_ref HAVING count(*) > 1) x;
  IF v_dup_ref > 0 THEN
    RAISE EXCEPTION 'STOP-04: 既存重複訂單 % 組（同一報價參照多筆訂單列）——請依 20_plan_b_dedupe.sql 方案並取得董事長授權後處理，再重跑本遷移（Phase 3）', v_dup_ref;
  END IF;

  SELECT count(*) INTO v_dup_oc FROM (
    SELECT oc FROM leads
    WHERE kind='order-sandbox' AND oc IS NOT NULL AND oc <> '' AND (dup_superseded IS DISTINCT FROM true)
    GROUP BY oc HAVING count(*) > 1) x;
  IF v_dup_oc > 0 THEN
    RAISE EXCEPTION 'STOP-05: 既存重複 OC % 組——逐組人工審查後由董事長決策（20_plan_b_dedupe.sql 報告段），再重跑本遷移（Phase 3）', v_dup_oc;
  END IF;

  SELECT count(*) INTO v_dup_ord FROM (
    SELECT quote_id FROM leads
    WHERE kind='order-sandbox' AND quote_id IS NOT NULL AND quote_id <> ''
    GROUP BY quote_id HAVING count(*) > 1) x;
  IF v_dup_ord > 0 THEN
    RAISE EXCEPTION 'STOP-06: 既存重複訂單號 % 組——逐組人工審查後由董事長決策，再重跑本遷移（Phase 3）', v_dup_ord;
  END IF;
END $$;

-- 3.2 【最關鍵】最終訂單冪等鍵唯一——同一有效訂購參照全表僅允許一筆有效訂單列。
--     謂詞排除：認領列／核銷事件列（kind 不同）、NULL/空鍵（舊制無鍵列）、Plan B 已標記列。
--     訂單狀態變更（UPDATE order_status）不觸碰 idem_key → 唯一性對狀態流轉完全不敏感。
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_final_order_idem
  ON leads (idem_key)
  WHERE kind = 'order-sandbox'
    AND idem_key IS NOT NULL
    AND (dup_superseded IS DISTINCT FROM true);

-- 3.3 OC 唯一（僅約束訂單列；核銷事件列 kind='order-reconciled' 為設計內副本，不納入；
--     NULL／空字串（認領列舊值、ZD-REV-OC 之前的舊列）不納入）
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_final_order_oc
  ON leads (oc)
  WHERE kind = 'order-sandbox'
    AND oc IS NOT NULL AND oc <> ''
    AND (dup_superseded IS DISTINCT FROM true);

-- 3.4 訂單號唯一（kind='order-sandbox' 之 quote_id＝ORD-… 訂單號；認領列之 quote_id＝報價參照，
--     兩者 kind 不同互不干擾；隨機碰撞由本索引作最後防線，碰撞請求 503 Fail-Closed 重試）
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_final_order_orderno
  ON leads (quote_id)
  WHERE kind = 'order-sandbox'
    AND quote_id IS NOT NULL AND quote_id <> '';

-- 3.5 認領列唯一（保留上一輪草案之快速路徑索引；明確定位：僅為「建單中」快速 409 之優化，
--     不再作為唯一性屏障——唯一性屏障是 3.2）
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_dupguard_quoteid
  ON leads (quote_id)
  WHERE kind = 'order-dupguard'
    AND quote_id IS NOT NULL AND quote_id <> '';

COMMIT;

-- ────────────────────────────────────────────────────────────────────────────────
-- 執行後必跑：30_post_apply_verify.sql（套用後唯讀驗證）
-- 失敗停止條件總表：
--   STOP-01 leads 表不存在            → 呈報董事長，不得猜測（零變更）
--   STOP-02 既有必要欄位缺漏          → 呈報董事長，先補齊事實再議（零變更）
--   STOP-03 at 非時間型別             → 呈報董事長（型別遷移另行決策）（零變更）
--   STOP-04/05/06 既存重複資料        → Phase 3 回滾（Phase 1/2 欄位與回填保留，惰性無副作用）
--                                       → 20_plan_b_dedupe.sql（需個別授權）→ 重跑本檔
--   任一語句錯誤                      → 各階段交易包裹整體回滾，無半套索引狀態
-- 備份要求：執行前完成 40_backup_restore_procedure.md 之備份與可還原驗證。
-- ================================================================================
