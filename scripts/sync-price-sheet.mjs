#!/usr/bin/env node
// Dry-run (default) or append official quotation prices to 價格總表.
// Never edits old rows. --apply writes. --json prints JSON.
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = existsSync(path.join(here, '../backend/store.mjs')) ? path.join(here, '../backend') : here;
const load = (name) => import(pathToFileURL(path.join(backendDir, name)).href);
const {Store} = await load('store.mjs');
const {QuotationStore} = await load('quotations.mjs');
const {appendPriceSheetRows, loadBillingCatalog, priceSheetId} = await load('billing-prices.mjs');
const {MappingStore} = await load('price-sheet-mapping.mjs');
const {applyBulkDiff, buildBulkDiff, formatBulkReport} = await load('price-sheet-sync.mjs');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const json = args.includes('--json');
const confirm = args.includes('--confirm') || args.includes('--apply');

if (args.includes('--help')) {
  console.log(`Usage: node sync-price-sheet.mjs [--dry-run|--apply] [--json]
  default / --dry-run   Build a readable diff for current and scheduled official quotes; write nothing.
  --apply               Append mapped rows. Requires an explicit apply flag.
  --json                Print JSON instead of the readable report.`);
  process.exit(0);
}

if (apply && args.includes('--dry-run')) {
  console.error('請只選 --dry-run 或 --apply 其中一個');
  process.exit(1);
}

const pool = new pg.Pool({max: 3, connectionTimeoutMillis: 10000});
const store = new Store(pool);
const quotations = new QuotationStore(pool);
const mappingStore = new MappingStore(pool);
await quotations.ensure();

try {
  const state = await store.read();
  const catalog = await loadBillingCatalog();
  const mapping = (await mappingStore.load()).mapping;
  catalog.mapping = mapping;
  const diff = buildBulkDiff({
    organizations: state.organizations,
    quotations: await quotations.listAll(),
    catalog,
    mapping,
  });
  if (!apply) {
    if (json) console.log(JSON.stringify({...diff, dryRun: true, report: formatBulkReport(diff)}, null, 2));
    else console.log(formatBulkReport(diff));
    process.exit(0);
  }
  if (!confirm) {
    console.error('寫入前請加上 --apply');
    process.exit(1);
  }
  const result = await applyBulkDiff({
    diff,
    quotations,
    store,
    sheetWriter: (rows) => appendPriceSheetRows({spreadsheetId: priceSheetId(), rows}),
    actor: 'sync-price-sheet',
  });
  const out = {...diff, dryRun: false, ...result, report: formatBulkReport({...diff, dryRun: false})};
  if (json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(out.report);
    console.log(result.error || result.sheet?.error ? `寫入失敗：${result.error || result.sheet.error}` : `已追加 ${result.sheet?.appended || 0} 列`);
  }
  if (result.error || result.sheet?.error) process.exitCode = 1;
} finally {
  await pool.end();
}
