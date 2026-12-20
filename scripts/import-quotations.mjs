#!/usr/bin/env node
// Batch-import structured quotation JSON into cb_quotations.
// --dry-run: print a full diff against resolved billing prices; write nothing.
// --apply: insert quotation versions. Add --write-back to also confirm official quotes.
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendDir = existsSync(path.join(here, '../backend/store.mjs')) ? path.join(here, '../backend') : here;
const load = (name) => import(pathToFileURL(path.join(backendDir, name)).href);
const {Store} = await load('store.mjs');
const {QuotationStore, importQuotations, parseImportRecords} = await load('quotations.mjs');
const {appendPriceSheetRows, loadBillingCatalog, priceSheetId} = await load('billing-prices.mjs');

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run') || !args.includes('--apply');
const apply = args.includes('--apply');
const writeBack = args.includes('--write-back');
const file = args.find((a) => !a.startsWith('--'));

if (!file || args.includes('--help')) {
  console.log(`Usage: node scripts/import-quotations.mjs <file.json> [--dry-run|--apply] [--write-back]
  --dry-run     Compare quotation items with current billed prices; write nothing (default).
  --apply       Insert quotations into cb_quotations.
  --write-back  With --apply, also confirm official quotes after the same preview rules.`);
  process.exit(file ? 0 : 1);
}

if (apply && dryRun && args.includes('--dry-run')) {
  console.error('請只選 --dry-run 或 --apply 其中一個');
  process.exit(1);
}

const raw = JSON.parse(await readFile(file, 'utf8'));
parseImportRecords(raw);

const pool = new pg.Pool({max: 3, connectionTimeoutMillis: 10000});
const store = new Store(pool);
const quotations = new QuotationStore(pool);
await quotations.ensure();

const catalogCache = new Map();
async function catalogForOrg() {
  if (!catalogCache.has('all')) catalogCache.set('all', await loadBillingCatalog());
  return catalogCache.get('all');
}

try {
  const report = await importQuotations({
    records: raw,
    store,
    quotations,
    catalogForOrg,
    apply,
    writeBack: apply && writeBack,
    sheetWriter: (rows) => appendPriceSheetRows({spreadsheetId: priceSheetId(), rows}),
    actor: 'import-quotations',
  });
  console.log(JSON.stringify({mode: apply ? 'apply' : 'dry-run', writeBack: apply && writeBack, report}, null, 2));
} finally {
  await pool.end();
}
