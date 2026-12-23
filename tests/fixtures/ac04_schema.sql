-- ================================================================================
-- ZD-QC-03 / AC-04 · tests/fixtures/ac04_schema.sql
-- 隔離測試環境基礎 Schema——「程式碼反推的正式庫形狀重建」。
-- 【誠實聲明】本檔非正式庫快照：正式庫連線憑證解密被 Vercel API 拒絕（BLOCKED），
--   本 Schema 依 api/leads.js・api/order.js 全部 INSERT/SELECT 欄位使用反推重建，
--   覆蓋程式碼實際觸及之每一欄位；正式庫差異由 db/ac04/10_migration_v2.sql 的
--   STOP-01/02/03 前置檢核在真實執行時捕捉（缺欄位／型別不符即停止，不猜測）。
-- ================================================================================

CREATE TABLE IF NOT EXISTS leads (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT,
  email         TEXT,
  name          TEXT,
  company       TEXT,
  role          TEXT,
  topic         TEXT,
  intent        TEXT,
  message       TEXT,
  industry      TEXT,
  pain          TEXT,
  page          TEXT,
  phone         TEXT,
  transcript    JSONB,
  order_status  TEXT,
  quote_id      TEXT,
  oc            TEXT,
  amount        NUMERIC,
  currency      TEXT,
  product       TEXT,
  funnel_score  INTEGER,
  funnel_tier   TEXT,
  nurture_seq   INTEGER,
  nurture_step  INTEGER,
  ip            TEXT,
  at            TIMESTAMPTZ,
  site          TEXT,
  source        TEXT,
  tenant_key    TEXT
);

-- 程式碼反推之限流函式（api/leads.js 呼叫 lead_rate_hit(ip, 600, 20)；正式庫函式體非本倉庫內容，
-- 此為語意等價重建：每 IP 滑動窗計數，達上限回 false）——僅供隔離測試，正式庫函式不受影響。
CREATE OR REPLACE FUNCTION lead_rate_hit(p_ip text, p_window int, p_max int) RETURNS boolean AS $$
DECLARE
  v_count int;
BEGIN
  CREATE TABLE IF NOT EXISTS lead_rate_log (ip text, at timestamptz DEFAULT now());
  DELETE FROM lead_rate_log WHERE at < now() - make_interval(secs => p_window);
  SELECT count(*) INTO v_count FROM lead_rate_log
  WHERE ip = p_ip AND at > now() - make_interval(secs => p_window);
  IF v_count >= p_max THEN RETURN false; END IF;
  INSERT INTO lead_rate_log (ip) VALUES (p_ip);
  RETURN true;
END $$ LANGUAGE plpgsql;
