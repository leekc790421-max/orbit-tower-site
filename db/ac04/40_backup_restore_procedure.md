# ZD-QC-03 / AC-04 · 備份與恢復程序（Migration v2 執行前必讀）

依執行令第五節第 8 項交付。**本程序於正式庫執行 Migration 前必須完整完成；未完成備份＝不得執行遷移。**

## 1. 備份（執行遷移之前）

1. **Neon 主控台快照／分支**：對正式資料庫建立即時 branch（Neon copy-on-write 分支，
   秒級完成、不鎖表）。分支命名：`backup-pre-ac04-migration-v2-<UTC 時間戳>`。
   - 還原點即該分支；遷移期間任何異常可直接切換連線字串至備份分支。
2. **邏輯備份（雙保險）**：`pg_dump`（僅業主／DBA 於安全環境執行；檔案含個資，依 AC-06
   資料安全規則加密保存、不得入 Git）：
   ```bash
   pg_dump "$NEON_CONNECTION_STRING" --schema-only  -f ac04_pre_schema.sql
   pg_dump "$NEON_CONNECTION_STRING"                -f ac04_pre_full.dump -Fc
   ```
3. **備份驗證（可還原證明）**：於隔離環境以備份檔起一個臨時資料庫並執行
   `SELECT count(*) FROM leads;`，記錄列數 N；遷移後同查詢列數必須仍為 N（遷移不增刪列）。

## 2. 恢復程序（遷移失敗或套用後異常時）

| 情境 | 動作 |
| --- | --- |
| Phase 0 檢核報錯（STOP-01/02/03） | 無需恢復：唯讀檢核零變更。依 STOP 訊息呈報董事長處理後重跑。 |
| Phase 1/2（欄位／回填）報錯 | 無需恢復：各為獨立交易，失敗即回滾；重跑本檔即可（冪等）。 |
| Phase 3 STOP-04/05/06 | Phase 3（索引）整體回滾；Phase 1/2 已提交之欄位與回填值保留（對既有流程惰性、無副作用）。依 20_plan_b_dedupe.sql（需董事長授權）處理後重跑本檔。 |
| 遷移已全部套用、應用層異常 | ①程式端：`api/leads.js` 自動降級路徑仍可服務（偵測不快取、即時生效）；②資料端：執行 `90_rollback.sql`（僅 DROP 本遷移新增之索引與欄位，不改既有資料列）。 |
| 疑似資料受損（本遷移設計上不會發生：僅 ADD/CREATE/回填新欄位） | 切換 `NEON_CONNECTION_STRING` 指向備份分支 → 驗證訂單列數與 OC 抽樣 → 由 DBA 比對差異後裁決。 |

## 3. 執行順序（第五節第 6 項「Migration 執行順序」）

```
00_readonly_snapshot.sql（唯讀快照＋六項檢核，結果存檔）
  → 備份（第 1 節三步）
    → 10_migration_v2.sql（交易內；STOP-xx 任一觸發即停）
      → 30_post_apply_verify.sql（V1~V8 全數符合才算套用成功）
        → （僅當 STOP-04/05/06）20_plan_b_dedupe.sql【需董事長個別授權】→ 重跑 10 → 重跑 30
          → 程式部署（api/leads.js＋api/order.js；可先於遷移前部署——自動降級，不破壞）
```

## 4. 回滾稿（90_rollback.sql 要點，僅於必要時由 DBA 執行）

```sql
DROP INDEX  IF EXISTS idx_leads_final_order_idem;
DROP INDEX  IF EXISTS idx_leads_final_order_oc;
DROP INDEX  IF EXISTS idx_leads_final_order_orderno;
DROP INDEX  IF EXISTS idx_leads_dupguard_quoteid;
-- 欄位回滾會一併失去回填值；預設【保留欄位、僅移除約束】；若董事長要求連欄位移除：
-- ALTER TABLE leads DROP COLUMN IF EXISTS idem_key;
-- ALTER TABLE leads DROP COLUMN IF EXISTS quote_ref;
-- ALTER TABLE leads DROP COLUMN IF EXISTS order_source;
-- ALTER TABLE leads DROP COLUMN IF EXISTS dup_superseded;
```
（回滾僅移除本遷移新增物件；既有訂單資料列自始至終零改動、零刪除。）
