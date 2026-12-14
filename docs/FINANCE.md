# 財務收件匣與月損益表

只讀取、歸檔「收到」的文件，不會開立發票。所有 `/api/finance/*` 都需要登入（管理員 session + CSRF）。

## 流程
1. 前端「財務」→ 拖檔或選檔（照片、PDF、xlsx/xls、CSV，每個 20MB 內）。每個檔案一個請求，依序處理。
2. 先存進 NAS `百麒/財務收件匣/待確認/<YYYY-MM>/`，以 SHA-256 去重（同一個檔案不會再辨識、也不會再花錢）。
3. Gemini（`GEMINI_MODEL`，預設 gemini-3.1-flash-lite）辨識：文件類型、對方、統編、發票號碼、日期、入帳月份、未稅／稅額／含稅、損益科目、把握度、疑點。試算表先用 `finance-excel/sheet_text.py` 轉文字（只取每張表前 150 列）。
4. 規則檢查（`reviewFields`）：名錄比對、統編判斷進／銷項、發票號碼格式、未稅+稅額=總額、重複發票號碼、同一家同月發票與對帳單可能重複計算、學過的「廠商→科目」。
5. 把握度 ≥ `FINANCE_AUTO_CONFIDENCE`（預設 0.85）且沒有任何疑點 → 自動歸檔；否則進「待確認」，上傳完自動跳出確認視窗。
6. 歸檔位置：`廠商|客戶/<編號_名稱>/<發票收據|對帳單貨款|報價單|合約|其他文件>/<年>/<日期_類型_發票號_金額>.<ext>`；沒有對象就放 `財務收件匣/<YYYY-MM>/<類型>/`。
7. 計入損益的文件與手動項目寫入 `fin_entries`，損益表依 NAS 原本「月份_自動損益表.xlsx」的科目與順序產生，可下載 CSV。

## 收入：只看已寄出的對帳單（不重複計算）
- 收入（對帳單）＝ hotellinen_service Firestore `statement_cases` 中，每家客戶當月（依 `endDate` 月份）**最新一個已寄出版本**的 `afterRebate + tax`（含稅；未稅基準用 `afterRebate`）。規則與系統後台「應收帳款」一致：客戶鍵含「+」的合併單略過（良西+良一 除外）。
- 只讀取（runQuery），不寄送、不改對帳單、不開發票。
- 銷項發票只歸檔、不計入；手動項目只剩「其他收入」（對帳單以外，例如廢品出售），畫面上有提醒避免重複。
- 權限：沿用 `GOOGLE_SA_JSON_B64` 服務帳戶（companybrain-sheet@hotel-inventory-3a1ad），需在 Google Cloud 專案 hotel-inventory-3a1ad 給它 **Cloud Datastore 檢視者（roles/datastore.viewer）**。不用新金鑰或新環境變數。
- 讀取量：一個月份查詢 ≈ 當月對帳單數（約 55–60 次讀取）。結果存 `fin_revenue_months` 快取；每天自動更新上月＋本月一次（約 120 次／天，約 3,600 次／月，遠低於每天 5 萬次免費額度）；其餘月份只在按「更新營收」時讀（全年約 660 次）。
- 對帳單由不同集團公司開立，但損益表收入為合併數。
- 2026-01 到 2026-09 的歷史收入改由點收表匯入（見下方）。有點收表收入的月份不再加上對帳單營收，損益表另依開票公司（百麒國際、百麒、百富、日聖等）與客戶拆開；滑鼠移到 * 可看這個月用的是哪個來源。之後的月份仍用對帳單。

## 薪資
- 損益表「薪資」＝ `hr_salaries` 當月實發合計（由薪資試算表同步）＋手動調整；被辨識為薪資的文件只歸檔不計入。
- 同步每 10 分鐘讀一次「薪資計算明細」，看到的每個月份／員工都存成快照，已匯的月份不會被覆蓋。
- 限制：試算表每次「算薪水」會整頁覆寫，只保留當次篩選的人；兩次同步之間被覆寫的結果、companybrain 沒有的員工、PR #18 之前的月份都不會有資料。損益表會顯示「已入帳人數／約在職人數」提醒。過去月份可從原本的 Excel 匯入，或請 GAS 另外寫一張歷史表（需另外決定）。

## 集團公司
- 百麒國際、百富、日聖、百銘、百麒洗衣，在「財務 → 設定」維護統編與別名（存在 `fin_settings`，不用改 env）。每份文件會標示屬於哪家公司（進項看買方、銷項看賣方）；進項買方統編不是任何一家時會詢問。

## 匯入原本的損益表 Excel（歷史月份）
- 來源：NAS 上的 `百麒/115年支出明細/月份_自動損益表.xlsx`（路徑可改；只能是 NAS 根目錄內的 .xlsx）。**只讀**：openpyxl read_only＋只讀快取值，不寫入、不改原檔。
- 讀「年度損益表」工作表每月每科目的數字（含稅，就是老闆在 Excel 看到的數字），寫成 `fin_entries`（`source='excel-import'`，一個月一個科目一筆，另加一筆「收入」）。各月工作表的明細只用來交叉檢查，有差異時以彙總為準並列在預覽裡。
- 薪資：Excel 只有每月總額（沒有每人明細），所以匯入成「薪資」科目總額。每人明細仍以人資 `hr_salaries` 為準（只有系統上線後的月份）。
- 只匯入「已結帳」的過去月份：Excel 該月收入 > 0、早於本月，並可指定「最後月份」（until）。還在記帳中（收入 0）或本月／未來月份會略過。
- **優先順序（避免重複）**：有匯入的月份整個月以 Excel 為準，系統的對帳單營收、人資薪資、上傳文件、手動項目都不計入（損益表滑鼠移到收入的 * 會看到未採用的金額）。之後的月份才用系統資料。如果 Excel 的 11 月記完了也想用 Excel，重新匯入並把最後月份設成 2026-11。
- 可重複執行：重新匯入時，同一個交易裡先刪掉那些月份舊的 `excel-import` 再寫入，不會重複；每次匯入的檔案 SHA-256、月份、合計記在 `fin_settings` 的 `excelImport:<年>`。
- 未稅基準：Excel 只有含稅數字，匯入的月份在未稅模式下仍顯示含稅。
- 預覽（dry-run）：「財務 → 設定 → 匯入原本的損益表 Excel → 預覽」，或在有檔案副本的電腦上執行 `node scripts/finance-excel-preview.mjs <檔案.xlsx> [--until 2026-10]`（只讀檔案，不連資料庫）。API：`POST /api/finance/import-excel {path, until, dryRun}`，dryRun 預設為 true。

## 應付付款
損益仍依**憑證月**整張認列（權責）。分期不拆費用：整張記在憑證月，付款只記在排程上。

憑證是 `fin_documents` + `fin_entries`。另外兩張表只記付款、不回寫金額：
- `fin_schedules`：一張憑證 1～N 筆（付款月份、到期日、本期金額、期數）。狀態**不另存**，用已付金額算出：未付／部分付／已付。
- `fin_payments` + `fin_payment_alloc`：付款日、方式（匯款／現金／支票／其他）、這筆付款的備註；一筆付款可分配到多期（一次付多期），分配金額可以少於本期（部分付）。

付款條件：
- **當月**：到期日＝憑證月月底。
- **月結**：到期日＝憑證月再加兩個月的 2 號（11/13 → 次年 1 月 2 日）。假日不順延。
- **分期**：預設平均分，餘數在最後一期，加總必須等於合計。每一期的金額和付款月之後都能改。

備註只有憑證上的一欄（`fields.note`）。損益表明細和付款明細改的是同一欄。付款記錄自己的備註只描述那一筆付款。不到期提醒。

收件匣確認進項發票／收據時可填付款條件；分期要填期數、首期月份、各期金額，確認後產生排程。勾「記成這家廠商的預設」會寫進廠商主檔，也會像科目一樣記在 `fin_rules.pay_terms`。下次辨識：廠商主檔優先，其次規則，否則月結。

廠商匯款在 `fin_org_remit`（銀行、分行、戶名、預設付款條件）。帳號用跟員工存簿相同的 `HR_PII_KEY` 加密，畫面預設只顯示末四碼，登入後可顯示完整帳號。不放進 `cb_organizations` 的 payload，避免匯出資料時帶出帳號。收件匣確認廠商存摺時，會把檔案放進該廠商資料夾，並用同一套加密把辨識出的銀行、分行、帳號、戶名寫進這張表；已設定的付款條件不會被清掉。

損益表該月明細欄位對齊原本 Excel：月份、科目、廠商、期間/備註、金額、稅額、合計、付款月份、抬頭、憑證日期、發票號碼、付款記錄、備註。付款月份用民國年（115/12）；分期顯示「116/01 起分 5 期」，點了到付款明細。

「付款明細」依付款月份列出排程，只含有發票或收據的廠商款（含租車、水電、貸款），不含薪資和收入。抬頭、憑證日期、發票號碼、備註兩頁都可改。點廠商名到名錄 `#org=<id>&doc=<憑證id>`，該頁顯示匯款資料和這張原檔。

### 各月明細 Excel
跟上面「匯入原本的損益表 Excel」不同：那一個是整月彙總（`excel-import`，該月以 Excel 為準）。明細匯入是一列一張憑證，`source=excel-lines`，**不會**把整個月鎖成彙總。

```
node scripts/migrate-finance-pay.mjs
node scripts/finance-excel-lines.mjs "115年支出明細/某月明細.xlsx" --year 2026
node scripts/finance-excel-lines.mjs "115年支出明細/某月明細.xlsx" --year 2026 --apply
node scripts/finance-excel-lines.mjs 檔案.xlsx --apply --skip "1月:5,AB12345678" --include "1月:8"
node scripts/finance-excel-lines.mjs --rollback <批次uuid>
```

- 預設 dry-run。`--apply` 才寫入。`--json` 輸出 JSON。
- 讀工作表「1月」～「12月」。欄位同明細表。1–8 月 H 欄（付款月份）可以沒有表頭，仍依欄位位置讀。付款月份是民國年字串，例如 `115/12`、`116/01 起分 5 期`。
- 略過收入、薪資、合計為 0、合計／小計列。
- 衝突（不新增憑證）：發票號碼已存在；或同月 + 含稅合計 + 廠商名／別名模糊對到。對到**一筆**憑證時只補付款排程，不改金額和科目。對到多筆就整列跳過。
- `--skip` / `--include`（或 `--skip-file` / `--include-file`）用「工作表:列號」或發票號碼。有 `--include` 時只處理清單裡的列。
- 分期列標待確認，費用不拆，排程先掛一整筆，等在付款明細調整。
- 連線用 `PGHOST` `PGPORT` `PGDATABASE` `PGUSER` `PGPASSWORD`，不讀 `.env`。
- 若該月已經用舊的 `excel-import` 匯過彙總，明細仍可寫入，但損益表該月不會再加計（預覽會警告）。

### 點收表（歷史收入，2026-01～09）
跟上面兩個 Excel 不同：這是客人入帳，寫成收入 `kind=income`、`category=收入（點收表）`、`source=excel-receipts`，並在 `fin_entries.company` 記下開票公司。有這類收入的月份，損益表不再加上對帳單營收。

```
node scripts/finance-excel-receipts.mjs --file "點收表.xlsx=2026-01" --file "點收表2.xlsx=2026-02"
node scripts/finance-excel-receipts.mjs --file "點收表.xlsx=2026-01" --apply
node scripts/finance-excel-receipts.mjs --rollback <批次uuid>
```

NAS 容器（這個版本部署完成後；檔案要在已掛載的 `NAS_DIRECTORY_ROOT` 裡，容器內路徑與 NAS 相同）：

```
cd /volume1/docker/companybrain
sudo docker compose --project-name companybrain --env-file settings.env exec -T app \
  node finance-excel-receipts.mjs \
  --file "/volume1/百麒/點收表.xlsx=2026-01" \
  --file "/volume1/百麒/點收表2.xlsx=2026-02"
```

確認預覽的「帳期 × 開票公司」合計後，同一指令最後加 `--apply`。撤回把最後面的批次編號補上：`node finance-excel-receipts.mjs --rollback <批次uuid>`。

- 預設 dry-run。`--apply` 才寫入。`--json` 輸出 JSON。
- 讀工作表「月」。帳期是 `--file 路徑=YYYY-MM` 指定的月份，不是該列的入帳日。
- 只計有入帳金額的列；金額用入帳金額（已扣減項）。同一組合併的入帳日／入帳金額，依各列含稅比例拆開。
- 同一筆入帳出現在多份檔案（同客戶、同入帳日、同金額，例如備註寫連同 1 月／2 月一起）只計一次，再依含稅拆到各帳期。
- 未稅／稅額＝入帳金額 ÷ 1.05。客戶名稱與名錄完全相同才寫 `org_id`，否則空白。
- 說明格式：`帳期 YYYY-MM 點收表；入帳日 …；付款方式 …；備註 …`。票號、銀行、分行不讀、不存。
- 客人（飯店、餐廳）對象頁有「帳務」分頁，列出這家客人的收入：帳期月份、入帳日、入帳金額、開票公司、付款方式、備註，並顯示各年度合計。沒有入帳時顯示空白狀態。資料來自 `GET /api/finance/entries?orgId=<對象 id>`，可同時帶原本的 `year` 或 `month`；權限與其他財務 API 相同（要登入）。廠商頁的匯款區塊不變。
- 可重複執行：同一批帳期內容相同就不再寫入；內容有變則覆寫這些月份的 `excel-receipts`，不動其他來源。批次記在 `fin_settings` 的 `excelReceipts:<批次>`。
- 連線用 `PGHOST` `PGPORT` `PGDATABASE` `PGUSER` `PGPASSWORD`，不讀 `.env`。容器裡這些變數已經設好。

資料表遷移（可重複執行，不改既有列）會在財務功能啟動時自動跑；也可以先執行 `node scripts/migrate-finance-pay.mjs`。`fin_entries.company` 同樣會在這時候補上。

## 資料表
`fin_documents`（文件與辨識結果）、`fin_entries`（損益項目；文件產生、手動或點收表。`company` 是開票公司）、`fin_rules`（確認後學到的對象／統編／科目／付款條件）、`fin_settings`（集團公司；點收表批次在 `excelReceipts:<批次>`）、`fin_revenue_months`（對帳單營收快取）、`fin_schedules`（付款排程）、`fin_payments`／`fin_payment_alloc`（付款記錄）、`fin_org_remit`（廠商預設付款條件與匯款；帳號加密）。

## 部署注意
- NAS 自動部署器只複製 `FILES` 清單內的檔案，且不會更新自己。這個 PR 已把 finance 檔案加入清單，但 NAS 上那份 `scripts/nas-auto-deploy.py` 要手動更新一次；否則合併後自動部署會因 Dockerfile 找不到 finance 檔案而建置失敗並回滾（舊版照常運作）。
- 新檔案 `finance-revenue.mjs`、`finance-import.mjs`、`finance-pay.mjs`、`finance-lines.mjs`、`finance-receipts.mjs`、`finance-excel/pnl_import.py`、`finance-excel/lines_import.py`、`finance-excel/receipts_import.py`、修改的 `google-sa.mjs`、`hr-sheet-sync.mjs` 要手動複製一次（`hr-*` 不在自動部署清單）。明細匯入腳本 `scripts/finance-excel-lines.mjs` 在本機對資料庫執行，不進自動部署。點收表腳本會打進 app 映像（`node finance-excel-receipts.mjs`），也在自動部署清單裡。
- `HR_SHEET_SYNC_MINUTES` 預設改為 10，NAS compose.yaml 需同步。
- 新環境變數（選填）：`FINANCE_FIRESTORE_PROJECT`（預設 hotel-inventory-3a1ad）、`FINANCE_COMPANY_TAX_IDS`（逗號分隔，預設 96842769）、`FINANCE_AUTO_CONFIDENCE`。compose.yaml 已加，NAS 的 compose.yaml 需手動同步。
- 需要 `NAS_DIRECTORY_ROOT` 已掛載（compose.directory-docs.yaml）。

## 收件匣

上傳與待確認已移到左側「收件匣」（見 [INBOX.md](INBOX.md)）；舊的 `POST /api/finance/inbox` 仍可用。財務頁保留已歸檔、損益表、設定（含 Excel 匯入）。

收件匣確認發票時，科目若是「機器修繕費」或「零件、備品」，可以選這張是修哪一台（可多台），也可以對到該廠商的一筆維修紀錄。這只寫在憑證上供對帳。設備商頁面手填的維修金額不會產生損益項目；有勾計入損益時，仍只認這張發票的金額。
