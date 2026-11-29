// 各月明細 Excel → 應付憑證（source=excel-lines）。
// 不用 excel-import，避免整月被彙總鎖住。損益仍依憑證月整張認列，分期不拆費用。
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {AppError} from './domain.mjs';
import {EXPENSE_CATEGORIES, normKey, normalizeDate, cleanInvoiceNumber} from './finance.mjs';
import {addMonths, monthEnd, parsePayCell, roundMoney} from './finance-pay.mjs';

export const LINES_SOURCE = 'excel-lines';

const HEADER_MAP = {
  '月份': 'month', '科目': 'category', '廠商': 'vendor', '期間/備註': 'period', '期間／備註': 'period',
  '金額': 'net', '稅額': 'tax', '合計': 'total', '付款月份': 'pay', '抬頭': 'company',
  '憑證日期': 'date', '發票號碼': 'invoice', '付款記錄': 'payment', '備註': 'note',
};
const DEFAULT_INDEX = {month: 0, category: 1, vendor: 2, period: 3, net: 4, tax: 5, total: 6, pay: 7, company: 8, date: 9, invoice: 10, payment: 11, note: 12};

export function parseLinesWorkbook(absPath, {timeoutMs = 60_000} = {}) {
  const script = fileURLToPath(new URL('./finance-excel/lines_import.py', import.meta.url));
  return new Promise((resolve, reject) => {
    execFile('python3', [script, absPath], {timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024}, (err, stdout, stderr) => {
      if (err) return reject(new AppError(422, '讀不到這份 Excel：' + String(stderr || err.message).split('\n').filter(Boolean).pop()?.slice(0, 160)));
      try { resolve(JSON.parse(stdout)); } catch { reject(new AppError(422, 'Excel 內容無法解析')); }
    });
  });
}

function parseAmount(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = String(v).replace(/[,，\s]/g, '');
  if (!s || s === '-' || s === '—') return null;
  const n = Number(s);
  return Number.isFinite(n) ? roundMoney(n) : null;
}

function columnIndex(headerRow) {
  const idx = {...DEFAULT_INDEX};
  const found = {};
  headerRow.forEach((cell, i) => {
    const key = HEADER_MAP[String(cell || '').replace(/\s/g, '')];
    if (key) found[key] = i;
  });
  if (found.category === undefined && found.vendor === undefined && found.total === undefined) return null;
  for (const [k, i] of Object.entries(found)) idx[k] = i;
  if (found.pay === undefined) idx.pay = found.total !== undefined ? found.total + 1 : 7;
  return idx;
}

function cell(row, idx, key) {
  return row[idx[key]] === undefined || row[idx[key]] === null ? '' : String(row[idx[key]]).trim();
}

export function sheetMonth(name) {
  const m = String(name || '').trim().match(/^(\d{1,2})月$/);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 12 ? n : null;
}

function fuzzy(a, b) {
  const ka = normKey(a), kb = normKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  return ka.length >= 2 && kb.length >= 2 && (ka.includes(kb) || kb.includes(ka));
}

function vendorNames(existing, orgs) {
  const org = orgs.find((o) => o.id === existing.orgId);
  return [existing.counterparty, org?.name, ...(org?.aliases || [])].filter(Boolean);
}

export function matchOrg(vendor, orgs) {
  const list = (orgs || []).filter((o) => o && o.kind !== '內部');
  const exact = list.filter((o) => [o.name, ...(o.aliases || [])].some((n) => normKey(n) && normKey(n) === normKey(vendor)));
  if (exact.length === 1) return exact[0];
  const hits = list.filter((o) => [o.name, ...(o.aliases || [])].some((n) => fuzzy(vendor, n)));
  return hits.length === 1 ? hits[0] : null;
}

function dueFor(docMonth, payMonth) {
  if (payMonth === docMonth) return monthEnd(payMonth);
  if (payMonth === addMonths(docMonth, 2)) return payMonth + '-02';
  return monthEnd(payMonth);
}

export function scheduleFromPayCell(row) {
  const parsed = parsePayCell(row.pay);
  if (parsed.kind === 'installment' || parsed.kind === 'unknown') {
    const payMonth = parsed.payMonth || row.month;
    return {
      installment: parsed.kind === 'installment', pending: true, count: parsed.count || null, firstMonth: payMonth, raw: parsed.raw || row.pay,
      lines: [{seq: 1, payMonth, dueDate: dueFor(row.month, payMonth), amount: row.total, terms: '分期', confirmed: false, rawLabel: parsed.raw || row.pay || null}],
    };
  }
  if (parsed.kind === 'month') {
    const terms = parsed.payMonth === row.month ? '當月' : '月結';
    return {installment: false, pending: false, count: null, firstMonth: parsed.payMonth, raw: parsed.raw, lines: [{seq: 1, payMonth: parsed.payMonth, dueDate: dueFor(row.month, parsed.payMonth), amount: row.total, terms, confirmed: true, rawLabel: null}]};
  }
  const payMonth = addMonths(row.month, 2);
  return {installment: false, pending: false, count: null, firstMonth: payMonth, raw: '', lines: [{seq: 1, payMonth, dueDate: payMonth + '-02', amount: row.total, terms: '月結', confirmed: true, rawLabel: null}]};
}

function skipReason(row) {
  const cat = String(row.category || '').trim();
  if (!cat && !row.vendor && (row.total === null || row.total === 0)) return '空白';
  if (/合計|小計|總計/.test(cat) || /合計|小計|總計/.test(row.vendor || '')) return '合計列';
  if (cat.includes('薪資')) return '薪資';
  if (cat.includes('收入')) return '收入';
  if (row.total === null || row.total === 0) return '合計為 0';
  if (!EXPENSE_CATEGORIES.includes(cat)) return '科目不在損益表';
  return null;
}

function listed(row, list) {
  if (!list?.length) return false;
  const keys = new Set([row.key, row.invoiceNumber].filter(Boolean));
  return list.some((item) => keys.has(item));
}

/** 純函式。existing：已入帳的憑證或項目（不含 excel-import 彙總）。 */
export function planExcelLines(parsed, {year, existing = [], orgs = [], skip = [], include = null, excelImportMonths = []} = {}) {
  if (!/^\d{4}$/.test(String(year || ''))) throw new AppError(400, '請指定年度（例如 2026）');
  const rows = [];
  const warnings = [];
  const locked = new Set(excelImportMonths);
  for (const sheet of parsed?.sheets || []) {
    const m = sheetMonth(sheet.name);
    if (!m) continue;
    const month = `${year}-${String(m).padStart(2, '0')}`;
    const table = sheet.rows || [];
    let headerAt = table.findIndex((r) => columnIndex(r));
    const idx = headerAt >= 0 ? columnIndex(table[headerAt]) : {...DEFAULT_INDEX};
    if (headerAt < 0) headerAt = -1;
    table.forEach((raw, i) => {
      if (i <= headerAt) return;
      if (!raw || !raw.some((c) => String(c || '').trim())) return;
      const invoiceRaw = cell(raw, idx, 'invoice');
      const row = {
        key: `${sheet.name}:${i + 1}`,
        sheet: sheet.name,
        excelRow: i + 1,
        month,
        category: cell(raw, idx, 'category'),
        vendor: cell(raw, idx, 'vendor'),
        period: cell(raw, idx, 'period'),
        net: parseAmount(cell(raw, idx, 'net')),
        tax: parseAmount(cell(raw, idx, 'tax')),
        total: parseAmount(cell(raw, idx, 'total')),
        pay: cell(raw, idx, 'pay'),
        company: cell(raw, idx, 'company'),
        date: normalizeDate(cell(raw, idx, 'date')),
        invoiceNumber: cleanInvoiceNumber(invoiceRaw),
        payment: cell(raw, idx, 'payment'),
        note: cell(raw, idx, 'note'),
      };
      if (row.total === null && row.net !== null) row.total = roundMoney(row.net + (row.tax || 0));
      const reason = skipReason(row);
      if (reason) { rows.push({...row, action: 'skip', reason}); return; }
      if (include && !listed(row, include)) { rows.push({...row, action: 'skip', reason: '不在 --include'}); return; }
      if (listed(row, skip)) { rows.push({...row, action: 'skip', reason: '--skip'}); return; }
      const sched = scheduleFromPayCell(row);
      const org = matchOrg(row.vendor, orgs);
      const base = {...row, orgId: org?.id || null, orgName: org?.name || null, installment: sched.installment, pending: sched.pending, payCount: sched.count, schedule: sched.lines, payTerms: sched.lines[0].terms};
      const hit = matchRow(base, existing, orgs);
      if (hit.action === 'schedule' && Number(hit.matchedTotal) > 0 && centsOf(hit.matchedTotal) !== centsOf(row.total)) {
        const sched = scheduleFromPayCell({...row, total: roundMoney(hit.matchedTotal)});
        base.schedule = sched.lines;
        base.totalKept = roundMoney(hit.matchedTotal);
      }
      if (hit.action === 'insert' && locked.has(month)) warnings.push(`${row.key} 的 ${month} 已有 excel-import 彙總，這筆明細寫入後損益表不會再加計，除非先撤回該月彙總`);
      rows.push({...base, ...hit});
    });
  }
  const count = (action) => rows.filter((r) => r.action === action).length;
  return {
    year: String(year), rows, warnings: [...new Set(warnings)],
    counts: {insert: count('insert'), schedule: count('schedule'), conflict: count('conflict'), skip: count('skip'), installment: rows.filter((r) => r.installment && r.action !== 'skip' && r.action !== 'conflict').length},
  };
}

const centsOf = (v) => Math.round(Number(v) * 100);

function normInv(v) {
  const s = String(v || '').replace(/[\s-]/g, '').toUpperCase();
  return s || '';
}

function matchRow(row, existing, orgs) {
  const inv = normInv(row.invoiceNumber);
  if (inv) {
    const hits = dedupe(existing.filter((e) => normInv(e.invoice) === inv));
    if (hits.length === 1) return hits[0].docId ? {action: 'schedule', via: '發票號碼', docId: hits[0].docId, scheduleCount: Number(hits[0].scheduleCount || 0), matchedTotal: Number(hits[0].total)} : {action: 'conflict', via: '發票號碼', reason: '發票號碼對到沒有憑證的項目'};
    if (hits.length > 1) return {action: 'conflict', via: '發票號碼', reason: `發票號碼對到 ${hits.length} 筆`, docIds: hits.map((h) => h.docId).filter(Boolean)};
  }
  const hits = dedupe(existing.filter((e) => e.source !== 'excel-import' && e.month === row.month && Math.abs(Number(e.total) - Number(row.total)) < 0.5 && vendorNames(e, orgs).some((n) => fuzzy(row.vendor, n))));
  if (hits.length === 1) return hits[0].docId ? {action: 'schedule', via: '同月合計與廠商', docId: hits[0].docId, scheduleCount: Number(hits[0].scheduleCount || 0), matchedTotal: Number(hits[0].total)} : {action: 'conflict', via: '同月合計與廠商', reason: '對到沒有憑證的項目，不匯入'};
  if (hits.length > 1) return {action: 'conflict', via: '同月合計與廠商', reason: `同月、合計、廠商對到 ${hits.length} 筆`, docIds: hits.map((h) => h.docId).filter(Boolean)};
  return {action: 'insert', via: null, docId: null};
}

function dedupe(list) {
  const map = new Map();
  for (const e of list) map.set(e.docId || e.entryId || JSON.stringify(e), e);
  return [...map.values()];
}

export function linesSummary(plan) {
  const conflicts = plan.rows.filter((r) => r.action === 'conflict' || r.action === 'schedule');
  const lines = [
    `${plan.year} 年明細：新增 ${plan.counts.insert}、只補排程 ${plan.counts.schedule}、衝突不匯入 ${plan.counts.conflict}、略過 ${plan.counts.skip}、分期待確認 ${plan.counts.installment}`,
    ...conflicts.map((r) => `${r.action === 'conflict' ? '衝突' : '已存在'} ${r.key} ${r.vendor} ${r.invoiceNumber || ''} 合計 ${r.total} → ${r.reason || r.via}`),
    ...(plan.warnings || []).map((w) => '注意：' + w),
  ];
  return lines.join('\n');
}

function docFields(row) {
  const line = row.schedule[0];
  return {
    docType: /^[A-Z]{2}\d{8}$/.test(row.invoiceNumber || '') ? '進項發票' : '收據',
    counterpartyName: row.vendor || null,
    orgId: row.orgId, orgName: row.orgName, orgKind: row.orgId ? 'vendors' : null,
    invoiceNumber: row.invoiceNumber, date: row.date, month: row.month,
    net: row.net, tax: row.tax, total: row.total, category: row.category,
    description: row.period || '', note: row.note || '', company: row.company || null,
    countInPnl: true, payTerms: line.terms, payInstallments: row.installment ? row.payCount : null,
    payFirstMonth: line.payMonth, payMonthRaw: row.pending ? row.schedule[0].rawLabel : null,
    payRecordText: row.payment || '', payConfirmed: !row.pending,
  };
}

export async function loadExisting(pool) {
  const entries = (await pool.query(`SELECT e.id AS entry_id, e.doc_id, e.month, e.total, e.category, e.org_id, e.counterparty, e.source,
      d.fields->>'invoiceNumber' AS invoice,
      (SELECT count(*)::int FROM fin_schedules s WHERE s.doc_id=e.doc_id) AS schedule_count
    FROM fin_entries e LEFT JOIN fin_documents d ON d.id=e.doc_id WHERE e.source <> 'excel-import'`)).rows;
  const docs = (await pool.query(`SELECT d.id AS doc_id, d.fields->>'invoiceNumber' AS invoice, d.fields->>'month' AS month, d.fields->>'total' AS total,
      d.fields->>'category' AS category, d.fields->>'orgId' AS org_id, d.fields->>'counterpartyName' AS counterparty,
      (SELECT count(*)::int FROM fin_schedules s WHERE s.doc_id=d.id) AS schedule_count
    FROM fin_documents d WHERE d.status='filed' AND (d.route IS NULL OR d.route='finance')`)).rows;
  const locked = (await pool.query("SELECT DISTINCT month FROM fin_entries WHERE source='excel-import'")).rows.map((r) => r.month);
  const existing = [
    ...entries.map((r) => ({entryId: r.entry_id, docId: r.doc_id, month: r.month, total: Number(r.total), category: r.category, orgId: r.org_id, counterparty: r.counterparty, source: r.source, invoice: r.invoice, scheduleCount: Number(r.schedule_count || 0)})),
    ...docs.map((r) => ({entryId: null, docId: r.doc_id, month: r.month, total: Number(r.total), category: r.category, orgId: r.org_id, counterparty: r.counterparty, source: 'document', invoice: r.invoice, scheduleCount: Number(r.schedule_count || 0)})),
  ];
  return {existing, excelImportMonths: locked};
}

async function insertSchedules(c, docId, lines) {
  const have = (await c.query('SELECT count(*)::int AS n FROM fin_schedules WHERE doc_id=$1', [docId])).rows[0];
  if (Number(have.n) > 0) return 0;
  for (const line of lines) {
    await c.query(`INSERT INTO fin_schedules(id,doc_id,seq,pay_month,due_date,amount,terms,confirmed,raw_label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), docId, line.seq, line.payMonth, line.dueDate, line.amount, line.terms, line.confirmed !== false, line.rawLabel]);
  }
  return lines.length;
}

/** 寫入。已對上的憑證只補排程，不改金額與科目。 */
export async function applyExcelLines(pool, plan, actor) {
  const batchId = randomUUID();
  const c = await pool.connect();
  let inserted = 0, scheduled = 0, unchanged = 0;
  try {
    await c.query('BEGIN');
    for (const row of plan.rows) {
      if (row.action === 'schedule') {
        const n = await insertSchedules(c, row.docId, row.schedule);
        if (n) scheduled += 1; else unchanged += 1;
        continue;
      }
      if (row.action !== 'insert') continue;
      const id = randomUUID();
      const sha = createHash('sha256').update(`${LINES_SOURCE}|${batchId}|${row.key}|${row.invoiceNumber || ''}|${row.total}`).digest('hex');
      const fields = docFields(row);
      await c.query(`INSERT INTO fin_documents(id,sha256,status,original_name,stored_path,mime,size,fields,created_by,batch_id,route,filed_at)
        VALUES($1,$2,'filed',$3,'','application/vnd.ms-excel',0,$4::jsonb,$5,$6,'finance',now())`,
      [id, sha, `${row.sheet}第${row.excelRow}列`, JSON.stringify(fields), actor, batchId]);
      await c.query(`INSERT INTO fin_entries(id,month,kind,category,counterparty,org_id,description,net,tax,total,doc_id,source,created_by,batch_id)
        VALUES($1,$2,'expense',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [randomUUID(), row.month, row.category, row.vendor || null, row.orgId, row.period || null, row.net, row.tax, row.total, id, LINES_SOURCE, actor, batchId]);
      await insertSchedules(c, id, row.schedule);
      inserted += 1;
    }
    await c.query(`INSERT INTO fin_settings(key,value,updated_by,updated_at) VALUES($1,$2::jsonb,$3,now())
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=now()`,
    ['excelLines:' + batchId, JSON.stringify({batchId, counts: plan.counts, year: plan.year, inserted, scheduled, at: new Date().toISOString()}), actor]);
    await c.query('COMMIT');
    return {batchId, inserted, scheduled, unchanged};
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export async function rollbackExcelLines(pool, batchId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(batchId || ''))) throw new AppError(400, '批次編號不正確');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const docs = await c.query('DELETE FROM fin_documents WHERE batch_id=$1 RETURNING id', [batchId]);
    const entries = await c.query('DELETE FROM fin_entries WHERE batch_id=$1 RETURNING id', [batchId]);
    await c.query('DELETE FROM fin_payments p WHERE NOT EXISTS (SELECT 1 FROM fin_payment_alloc a WHERE a.payment_id=p.id)');
    await c.query('DELETE FROM fin_settings WHERE key=$1', ['excelLines:' + batchId]);
    await c.query('COMMIT');
    return {documents: docs.rows?.length || 0, entries: entries.rows?.length || 0};
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

export function parseIdList(text) {
  return String(text || '').split(/[\s,，]+/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}
