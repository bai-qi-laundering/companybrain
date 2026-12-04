// 點收表 Excel → 收入（source=excel-receipts）。
// 只認有入帳金額的列。合併的入帳金額依含稅比例拆給同組每一列。
// 同一筆入帳（同客戶、同入帳日、同金額）出現在多份點收表時只計一次，再依含稅拆到各帳期。
// 帳期用檔案對應的月份，不用入帳日。未稅／稅額用入帳金額 ÷ 1.05。票號、銀行、分行不讀、不存。
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {AppError} from './domain.mjs';
import {RECEIPT_INCOME_CATEGORY, RECEIPT_COMPANY_ORDER, normalizeDate as toIsoDate} from './finance.mjs';

export const RECEIPTS_SOURCE = 'excel-receipts';
export const RECEIPTS_CATEGORY = RECEIPT_INCOME_CATEGORY;
const SETTINGS_PREFIX = 'excelReceipts:';

export function parseReceiptWorkbook(absPath, {timeoutMs = 60_000} = {}) {
  const script = fileURLToPath(new URL('./finance-excel/receipts_import.py', import.meta.url));
  return new Promise((resolve, reject) => {
    execFile('python3', [script, absPath], {timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024}, (err, stdout, stderr) => {
      if (err) return reject(new AppError(422, '讀不到這份點收表：' + String(stderr || err.message).split('\n').filter(Boolean).pop()?.slice(0, 180)));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new AppError(422, '點收表內容無法解析')); }
    });
  });
}

export function exactOrgName(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

/** 客戶名稱與 org.name 正規化後完全相同才對上。對到零筆或多筆都回 null。內部對象不算。 */
export function matchReceiptOrg(name, orgs) {
  const key = exactOrgName(name);
  if (!key) return null;
  const hits = (orgs || []).filter((o) => o && o.kind !== '內部' && exactOrgName(o.name) === key);
  return hits.length === 1 ? hits[0] : null;
}

export function amountOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).replace(/[,，\s]/g, '');
  if (!s || s === '-' || s === '—' || s === '–') return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

/** 未稅 = round(含稅 / 1.05)，稅額 = 含稅 − 未稅，兩者加總等於入帳金額。 */
export function splitTax(total) {
  const cents = Math.round(Number(total) * 100);
  const net = Math.round(cents / 1.05);
  return {net: net / 100, tax: (cents - net) / 100, total: cents / 100};
}

/** 依權重把金額拆成以分為單位、加總等於原金額的幾份。權重都沒有時平均分。 */
export function splitMoney(total, weights) {
  const totalCents = BigInt(Math.round(Number(total) * 100));
  const sign = totalCents < 0n ? -1n : 1n;
  const abs = totalCents < 0n ? -totalCents : totalCents;
  let units = (weights || []).map((value) => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0n;
    return BigInt(Math.round(n * 100));
  });
  if (!units.length) return [];
  if (units.every((n) => n === 0n)) units = units.map(() => 1n);
  const denom = units.reduce((sum, n) => sum + n, 0n);
  const base = units.map((n) => (abs * n) / denom);
  let remainder = abs - base.reduce((sum, n) => sum + n, 0n);
  const rank = units.map((n, i) => ({i, frac: (abs * n) % denom})).sort((a, b) => (a.frac === b.frac ? a.i - b.i : a.frac > b.frac ? -1 : 1));
  for (let i = 0; remainder > 0n; i += 1) {
    base[rank[i % rank.length].i] += 1n;
    remainder -= 1n;
  }
  return base.map((n) => Number(sign * n) / 100);
}

function normalizeDate(value) {
  return toIsoDate(value) || String(value || '').trim().slice(0, 40);
}

function describeEntry(month, deposit, payMethod, note) {
  const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
  return [
    `帳期 ${month} 點收表`,
    `入帳日 ${clean(deposit) || '—'}`,
    `付款方式 ${clean(payMethod) || '—'}`,
    `備註 ${clean(note) || '—'}`,
  ].join('；').slice(0, 500);
}

function grossOf(raw) {
  const gross = amountOf(raw.gross);
  if (gross !== null) return gross;
  const net = amountOf(raw.sheetNet);
  const tax = amountOf(raw.sheetTax);
  if (net === null && tax === null) return 0;
  return Math.round(((net || 0) + (tax || 0)) * 100) / 100;
}

function companyRank(name) {
  const i = RECEIPT_COMPANY_ORDER.indexOf(name);
  return i === -1 ? RECEIPT_COMPANY_ORDER.length : i;
}

/**
 * files: [{month:'YYYY-MM', file, rows:[{customer, company, payMethod, gross, depositDate, received, note, group}]}]
 * 合併儲存格的每一列都要帶同一個 group，以及該組的入帳金額（不是先拆過的份額）。
 */
export function planReceipts(files, {orgs = []} = {}) {
  if (!Array.isArray(files) || !files.length) throw new AppError(400, '請指定至少一份點收表');
  const months = [];
  let skipped = 0;
  const pending = [];
  const direct = [];
  files.forEach((file, fileIndex) => {
    const month = String(file?.month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new AppError(400, '帳期月份格式不正確（YYYY-MM）');
    if (!months.includes(month)) months.push(month);
    const groups = new Map();
    (file.rows || []).forEach((raw, index) => {
      const customer = String(raw?.customer || '').trim();
      if (/合計|小計|總計/.test(customer)) { skipped += 1; return; }
      const received = amountOf(raw?.received);
      if (received === null || received === 0) { skipped += 1; return; }
      const row = {
        fileIndex,
        month,
        excelRow: Number(raw.excelRow) || index + 1,
        customer: customer.slice(0, 120),
        company: String(raw.company || '').trim().slice(0, 80),
        payMethod: String(raw.payMethod || '').trim().slice(0, 40),
        gross: grossOf(raw),
        depositDate: normalizeDate(raw.depositDate),
        received,
        note: String(raw.note || '').trim().slice(0, 300),
      };
      const gid = raw.group ? `${fileIndex}:${raw.group}` : `solo:${fileIndex}:${index}`;
      if (!groups.has(gid)) groups.set(gid, []);
      groups.get(gid).push(row);
    });
    for (const members of groups.values()) {
      const original = members[0].received;
      const customers = new Set(members.map((row) => exactOrgName(row.customer)));
      if (customers.size <= 1) {
        for (const row of members) pending.push({...row, original});
      } else {
        const parts = splitMoney(original, members.map((row) => row.gross));
        members.forEach((row, i) => direct.push({...row, total: parts[i]}));
      }
    }
  });
  const clusters = new Map();
  for (const row of pending) {
    const key = `${exactOrgName(row.customer)}|${row.depositDate}|${Math.round(row.original * 100)}`;
    if (!clusters.has(key)) clusters.set(key, []);
    clusters.get(key).push(row);
  }
  let duplicatePayments = 0;
  const allocated = [...direct];
  for (const members of clusters.values()) {
    members.sort((a, b) => a.month.localeCompare(b.month) || a.fileIndex - b.fileIndex || a.excelRow - b.excelRow);
    if (new Set(members.map((row) => row.fileIndex)).size > 1) duplicatePayments += 1;
    const parts = splitMoney(members[0].original, members.map((row) => row.gross));
    members.forEach((row, i) => allocated.push({...row, total: parts[i]}));
  }
  const entries = [];
  for (const row of allocated) {
    if (Math.round(row.total * 100) === 0) continue;
    const tax = splitTax(row.total);
    const org = matchReceiptOrg(row.customer, orgs);
    entries.push({
      month: row.month,
      kind: 'income',
      category: RECEIPTS_CATEGORY,
      counterparty: row.customer || null,
      orgId: org?.id || null,
      company: row.company || null,
      description: describeEntry(row.month, row.depositDate, row.payMethod, row.note),
      net: tax.net,
      tax: tax.tax,
      total: tax.total,
      source: RECEIPTS_SOURCE,
    });
  }
  entries.sort((a, b) => a.month.localeCompare(b.month) || companyRank(a.company || '') - companyRank(b.company || '') || String(a.counterparty || '').localeCompare(String(b.counterparty || ''), 'zh-Hant'));
  return {
    months: months.sort(),
    files: files.map((file) => ({file: String(file.file || ''), month: file.month})),
    entries,
    skipped,
    duplicatePayments,
  };
}

function money(value) {
  const rounded = Math.round(Number(value) * 100) / 100;
  const [whole, frac] = rounded.toFixed(2).split('.');
  const withComma = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac === '00' ? withComma : `${withComma}.${frac}`;
}

export function receiptsSummary(plan) {
  const totals = new Map();
  for (const entry of plan.entries) {
    const company = entry.company || '（未填開票公司）';
    const key = `${entry.month}\t${company}`;
    totals.set(key, (totals.get(key) || 0) + Number(entry.total));
  }
  const lines = [...totals.keys()].sort((a, b) => {
    const [am, ac] = a.split('\t');
    const [bm, bc] = b.split('\t');
    return am.localeCompare(bm) || companyRank(ac) - companyRank(bc) || ac.localeCompare(bc, 'zh-Hant');
  }).map((key) => {
    const [month, company] = key.split('\t');
    return `${month}  ${company}  ${money(totals.get(key))}`;
  });
  const total = plan.entries.reduce((sum, entry) => sum + Number(entry.total), 0);
  lines.push(`合計 ${money(total)}（${plan.entries.length} 筆，略過未入帳 ${plan.skipped} 列）`);
  if (plan.duplicatePayments) lines.push(`跨檔相同入帳 ${plan.duplicatePayments} 筆已只計一次，並依含稅拆到各帳期`);
  return lines.join('\n');
}

function signature(entry) {
  const cents = (value) => String(Math.round(Number(value) * 100));
  return [entry.month, entry.counterparty || '', entry.orgId || entry.org_id || '', entry.company || '', entry.description || '', cents(entry.net), cents(entry.tax), cents(entry.total)].join('\u001f');
}

function placeholders(count, offset) {
  return Array.from({length: count}, (_, i) => `$${i + offset}`).join(',');
}

/** 這些帳期若已有相同的點收表收入，不再寫入。否則整個月覆寫 source=excel-receipts，其他來源不動。 */
export async function applyReceipts(pool, plan, actor = RECEIPTS_SOURCE) {
  const months = [...new Set(plan.months || [])].filter((month) => /^\d{4}-(0[1-9]|1[0-2])$/.test(month)).sort();
  if (!months.length) throw new AppError(400, '沒有要寫入的帳期');
  const ph = placeholders(months.length, 2);
  const existing = (await pool.query(`SELECT id, month, counterparty, org_id, company, description, net, tax, total, batch_id FROM fin_entries WHERE source=$1 AND month IN (${ph})`, [RECEIPTS_SOURCE, ...months])).rows;
  const wanted = [...plan.entries].map(signature).sort();
  const have = existing.map((row) => signature(row)).sort();
  if (wanted.length === have.length && wanted.every((value, i) => value === have[i])) {
    const batches = [...new Set(existing.map((row) => row.batch_id).filter(Boolean))];
    return {batchId: batches.length === 1 ? batches[0] : (batches[0] || null), inserted: 0, replaced: 0, unchanged: true};
  }
  const batchId = randomUUID();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const removed = await c.query(`DELETE FROM fin_entries WHERE source=$1 AND month IN (${ph}) RETURNING id`, [RECEIPTS_SOURCE, ...months]);
    for (const entry of plan.entries) {
      if (!months.includes(entry.month)) continue;
      await c.query(`INSERT INTO fin_entries(id,month,kind,category,counterparty,org_id,description,net,tax,total,source,created_by,batch_id,company)
        VALUES($1,$2,'income',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [randomUUID(), entry.month, RECEIPTS_CATEGORY, entry.counterparty, entry.orgId, entry.description, entry.net, entry.tax, entry.total, RECEIPTS_SOURCE, actor, batchId, entry.company]);
    }
    await c.query(`INSERT INTO fin_settings(key,value,updated_by,updated_at) VALUES($1,$2::jsonb,$3,now())
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=now()`,
    [SETTINGS_PREFIX + batchId, JSON.stringify({batchId, months, files: plan.files || [], counts: {entries: plan.entries.length, skipped: plan.skipped, duplicatePayments: plan.duplicatePayments}, at: new Date().toISOString()}), actor]);
    await c.query(`DELETE FROM fin_settings WHERE key LIKE $1 AND NOT EXISTS (
      SELECT 1 FROM fin_entries e WHERE e.source=$2 AND e.batch_id = substr(fin_settings.key, char_length($3) + 1)
    )`, [SETTINGS_PREFIX + '%', RECEIPTS_SOURCE, SETTINGS_PREFIX]);
    await c.query('COMMIT');
    return {batchId, inserted: plan.entries.length, replaced: removed.rows?.length || 0, unchanged: false};
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export async function rollbackReceipts(pool, batchId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(batchId || ''))) throw new AppError(400, '批次編號不正確');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const entries = await c.query('DELETE FROM fin_entries WHERE batch_id=$1 AND source=$2 RETURNING id', [batchId, RECEIPTS_SOURCE]);
    await c.query('DELETE FROM fin_settings WHERE key=$1', [SETTINGS_PREFIX + batchId]);
    await c.query('COMMIT');
    return {entries: entries.rows?.length || 0};
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}
