#!/usr/bin/env node
/**
 * 匯入各月明細 Excel（工作表「1月」…「12月」）為應付憑證，source=excel-lines。
 * 預設 dry-run，不寫資料庫。衝突列不新增憑證；已對上的只補付款排程。
 *
 *   node scripts/finance-excel-lines.mjs <檔案.xlsx> [--year 2026]
 *   node scripts/finance-excel-lines.mjs <檔案.xlsx> --apply
 *   node scripts/finance-excel-lines.mjs <檔案.xlsx> --apply --skip 1月:5,AB12345678 --include 1月:8
 *   node scripts/finance-excel-lines.mjs --rollback <batchId>
 *
 * --skip / --include 可用逗號或空白分隔，也可加 --skip-file / --include-file 讀清單檔。
 * 識別是「工作表:列號」（例如 3月:12）或發票號碼。
 * 資料庫用環境變數 PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD，不讀 .env。
 */
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
const pg = createRequire(new URL('../backend/package.json', import.meta.url))('pg');
import {FinanceStore} from '../backend/finance.mjs';
import {parseLinesWorkbook, planExcelLines, applyExcelLines, rollbackExcelLines, loadExisting, linesSummary, parseIdList} from '../backend/finance-lines.mjs';

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : '';
}
function positional() {
  const skipNext = new Set(['--year', '--skip', '--include', '--skip-file', '--include-file', '--rollback']);
  const out = [];
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (skipNext.has(a)) { i += 1; continue; }
    if (a.startsWith('--')) continue;
    out.push(a);
  }
  return out;
}

const jsonOut = process.argv.includes('--json');
const apply = process.argv.includes('--apply');
const pool = new pg.Pool({max: 3, connectionTimeoutMillis: 10000});
try {
  const fin = new FinanceStore(pool);
  await fin.ensure();
  const rollback = arg('--rollback');
  if (rollback) {
    const result = await rollbackExcelLines(pool, rollback);
    console.log(jsonOut ? JSON.stringify(result) : `已撤回批次 ${rollback}：憑證 ${result.documents}、項目 ${result.entries}`);
    process.exit(0);
  }
  const pathArg = positional()[0];
  if (!pathArg) {
    console.error('用法：node scripts/finance-excel-lines.mjs <檔案.xlsx> [--year 2026] [--apply] [--skip 清單] [--include 清單] [--rollback 批次]');
    process.exit(2);
  }
  const yearFrom = (s) => { const m = String(s).match(/(\d{3})年/); return m ? String(Number(m[1]) + 1911) : ''; };
  const year = arg('--year') || yearFrom(pathArg);
  const skip = [...parseIdList(arg('--skip')), ...parseIdList(arg('--skip-file') ? await readFile(arg('--skip-file'), 'utf8') : '')];
  const includeBits = [arg('--include'), arg('--include-file') ? await readFile(arg('--include-file'), 'utf8') : ''].filter(Boolean);
  const include = includeBits.length ? parseIdList(includeBits.join(',')) : null;
  const parsed = await parseLinesWorkbook(pathArg);
  const {existing, excelImportMonths} = await loadExisting(pool);
  const orgs = (await pool.query('SELECT payload FROM cb_organizations')).rows.map((r) => r.payload);
  const plan = planExcelLines(parsed, {year, existing, orgs, skip, include, excelImportMonths});
  let result = null;
  if (apply) result = await applyExcelLines(pool, plan, 'excel-lines');
  if (jsonOut) console.log(JSON.stringify({dryRun: !apply, file: pathArg, year: plan.year, counts: plan.counts, warnings: plan.warnings, conflicts: plan.rows.filter((r) => r.action === 'conflict' || r.action === 'schedule'), result}));
  else {
    console.log(linesSummary(plan));
    console.log(apply ? `已寫入。批次 ${result.batchId}（新增 ${result.inserted}、補排程 ${result.scheduled}、已有排程未改 ${result.unchanged}）。撤回：node scripts/finance-excel-lines.mjs --rollback ${result.batchId}` : '這是預覽，尚未寫入。確認後加 --apply。');
  }
} catch (e) {
  console.error(e.message || e);
  process.exit(1);
} finally {
  await pool.end();
}
