#!/usr/bin/env node
/**
 * 把點收表 Excel（工作表「月」）匯入為收入，source=excel-receipts。
 * 預設 dry-run，只印各帳期 × 開票公司合計，不寫資料庫。
 *
 *   node scripts/finance-excel-receipts.mjs --file 點收表.xlsx=2026-01 [--file 另一份.xlsx=2026-02]
 *   node scripts/finance-excel-receipts.mjs --file 點收表.xlsx=2026-01 --apply
 *   node scripts/finance-excel-receipts.mjs --rollback <batchId>
 *
 * 帳期是 --file 指定的月份，不是列上的入帳日。只計有入帳金額的列。
 * 票號、銀行、分行不讀也不寫。連線用 PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD，不讀 .env。
 *
 * NAS 容器（部署這個版本之後，在 /volume1/docker/companybrain）：
 *   sudo docker compose --project-name companybrain --env-file settings.env exec -T app \
 *     node finance-excel-receipts.mjs --file "/volume1/百麒/點收表.xlsx=2026-01"
 * 檔案路徑必須是已掛進容器的 NAS_DIRECTORY_ROOT 裡的路徑（容器內與 NAS 上相同）。
 */
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const inImage = existsSync(path.join(here, 'finance-receipts.mjs'));
const backendDir = inImage ? here : path.resolve(here, '../backend');
const pg = createRequire(path.join(backendDir, 'package.json'))('pg');
const {FinanceStore} = await import(pathToFileURL(path.join(backendDir, 'finance.mjs')).href);
const {parseReceiptWorkbook, planReceipts, applyReceipts, rollbackReceipts, receiptsSummary} = await import(pathToFileURL(path.join(backendDir, 'finance-receipts.mjs')).href);

const SCRIPT = inImage ? 'node finance-excel-receipts.mjs' : 'node scripts/finance-excel-receipts.mjs';
const USAGE = `用法：${SCRIPT} --file <路徑>=<YYYY-MM> [--file ...] [--apply] [--json]
      ${SCRIPT} --rollback <批次編號>`;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}
function fileArgs() {
  const out = [];
  for (let i = 2; i < process.argv.length; i += 1) {
    if (process.argv[i] !== '--file') continue;
    const value = process.argv[i + 1] || '';
    i += 1;
    const eq = value.lastIndexOf('=');
    if (eq <= 0) throw new Error('--file 格式是 路徑=YYYY-MM');
    const file = path.resolve(value.slice(0, eq));
    const month = value.slice(eq + 1);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('帳期月份格式不正確：' + month);
    if (!existsSync(file)) throw new Error('找不到檔案：' + file);
    out.push({file, month});
  }
  return out;
}

const jsonOut = process.argv.includes('--json');
const apply = process.argv.includes('--apply');
const pool = new pg.Pool({max: 3, connectionTimeoutMillis: 10000});
try {
  const fin = new FinanceStore(pool);
  const rollback = arg('--rollback');
  const files = rollback ? [] : fileArgs();
  if (!rollback && !files.length) {
    console.error(USAGE);
    process.exit(2);
  }
  await fin.ensure();
  if (rollback) {
    const result = await rollbackReceipts(pool, rollback);
    console.log(jsonOut ? JSON.stringify(result) : `已撤回批次 ${rollback}：項目 ${result.entries}`);
    process.exit(0);
  }
  const parsed = [];
  for (const file of files) parsed.push({...file, rows: (await parseReceiptWorkbook(file.file)).rows || []});
  const orgs = (await pool.query('SELECT payload FROM cb_organizations')).rows.map((row) => typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload);
  const plan = planReceipts(parsed, {orgs});
  let result = null;
  if (apply) result = await applyReceipts(pool, plan, 'excel-receipts');
  if (jsonOut) {
    console.log(JSON.stringify({
      dryRun: !apply,
      months: plan.months,
      skipped: plan.skipped,
      duplicatePayments: plan.duplicatePayments,
      entries: plan.entries.map((entry) => ({month: entry.month, company: entry.company, counterparty: entry.counterparty, orgId: entry.orgId, total: entry.total, net: entry.net, tax: entry.tax, description: entry.description})),
      result,
    }));
  } else {
    console.log(receiptsSummary(plan));
    if (!apply) console.log('這是預覽，尚未寫入。確認後加 --apply。');
    else if (result.unchanged) console.log(`這批帳期與現有點收表收入相同，未再寫入。${result.batchId ? '批次 ' + result.batchId : ''}`);
    else console.log(`已寫入。批次 ${result.batchId}（${result.inserted} 筆${result.replaced ? `，覆寫 ${result.replaced} 筆` : ''}）。撤回：${SCRIPT} --rollback ${result.batchId}`);
  }
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
} finally {
  await pool.end();
}
