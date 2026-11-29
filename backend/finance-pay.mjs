// 應付付款：付款條件、付款排程、付款記錄。
// 憑證金額在 fin_documents / fin_entries（損益依憑證月一次認列）。
// 排程是預計付款，付款記錄是實際付款；狀態由已付金額算出，兩邊不互相回寫。
import {randomUUID} from 'node:crypto';
import {AppError} from './domain.mjs';
import {encryptSecret, decryptSecret, hasPiiKey, last4} from './hr-crypto.mjs';

export const PAY_TERMS = ['當月', '月結', '分期'];
export const PAY_METHODS = ['匯款', '現金', '支票', '其他'];
export const PAYABLE_DOC_TYPES = ['進項發票', '收據'];
export const PAY_SCHEMA_SQL = `
ALTER TABLE fin_rules ADD COLUMN IF NOT EXISTS pay_terms text;
ALTER TABLE fin_rules ADD COLUMN IF NOT EXISTS pay_installments integer;
ALTER TABLE fin_documents ADD COLUMN IF NOT EXISTS batch_id text;
ALTER TABLE fin_entries ADD COLUMN IF NOT EXISTS batch_id text;
CREATE INDEX IF NOT EXISTS fin_documents_batch ON fin_documents(batch_id);
CREATE INDEX IF NOT EXISTS fin_entries_batch ON fin_entries(batch_id);
CREATE TABLE IF NOT EXISTS fin_schedules (
  id text PRIMARY KEY,
  doc_id text NOT NULL REFERENCES fin_documents(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  pay_month text NOT NULL,
  due_date text NOT NULL,
  amount numeric NOT NULL,
  terms text NOT NULL,
  confirmed boolean NOT NULL DEFAULT true,
  raw_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (doc_id, seq)
);
CREATE INDEX IF NOT EXISTS fin_schedules_month ON fin_schedules(pay_month);
CREATE INDEX IF NOT EXISTS fin_schedules_doc ON fin_schedules(doc_id);
CREATE TABLE IF NOT EXISTS fin_payments (
  id text PRIMARY KEY,
  pay_date text NOT NULL,
  method text NOT NULL,
  note text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS fin_payment_alloc (
  id text PRIMARY KEY,
  payment_id text NOT NULL REFERENCES fin_payments(id) ON DELETE CASCADE,
  schedule_id text NOT NULL REFERENCES fin_schedules(id) ON DELETE CASCADE,
  amount numeric NOT NULL,
  UNIQUE (payment_id, schedule_id)
);
CREATE INDEX IF NOT EXISTS fin_payment_alloc_sched ON fin_payment_alloc(schedule_id);
CREATE TABLE IF NOT EXISTS fin_org_remit (
  org_id text PRIMARY KEY,
  pay_terms text,
  pay_installments integer,
  bank text NOT NULL DEFAULT '',
  branch text NOT NULL DEFAULT '',
  account_name text NOT NULL DEFAULT '',
  account_last4 text NOT NULL DEFAULT '',
  account_enc text,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);`;

export const roundMoney = (v) => Math.round(Number(v) * 100) / 100;
export const cents = (v) => Math.round(Number(v) * 100);

export function monthEnd(ym) {
  const [y, m] = String(ym || '').split('-').map(Number);
  if (!y || !m) return null;
  const d = new Date(Date.UTC(y, m, 0));
  return d.toISOString().slice(0, 10);
}
export function addMonths(ym, n) {
  const [y, m] = String(ym || '').split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 民國年月，例如 2026-12 → 115/12。 */
export function rocMonth(ym) {
  if (!/^\d{4}-\d{2}$/.test(String(ym || ''))) return '';
  const [y, m] = ym.split('-').map(Number);
  return `${y - 1911}/${String(m).padStart(2, '0')}`;
}

export function parseRocMonth(text) {
  const m = String(text || '').trim().match(/(\d{2,4})\s*[/.／年]\s*(\d{1,2})/);
  if (!m) return null;
  let y = Number(m[1]);
  if (y < 1911) y += 1911;
  const mm = Number(m[2]);
  if (mm < 1 || mm > 12 || y < 2000 || y > 2100) return null;
  return `${y}-${String(mm).padStart(2, '0')}`;
}

/** Excel 付款月份：115/12，或「116/01 起分 5 期」。假日不順延，這裡只辨識字串。 */
export function parsePayCell(text) {
  const raw = String(text || '').trim();
  if (!raw) return {kind: 'empty'};
  const count = raw.match(/起分\s*(\d+)\s*期/) || raw.match(/分\s*(\d+)\s*期/);
  const payMonth = parseRocMonth(raw);
  if (count) return {kind: 'installment', payMonth, count: Number(count[1]), raw, confirmed: false};
  if (payMonth) return {kind: 'month', payMonth, raw, confirmed: true};
  return {kind: 'unknown', raw, confirmed: false};
}

export function dueDateFor(terms, payMonth) {
  if (terms === '月結') return `${payMonth}-02`;
  return monthEnd(payMonth);
}

/** 平均分，餘數放在最後一期，加總等於合計（以分計算）。 */
export function splitEven(total, n) {
  const all = cents(total);
  const count = Number(n);
  if (!Number.isInteger(count) || count < 1) return [];
  const base = Math.floor(all / count);
  const rem = all - base * count;
  return Array.from({length: count}, (_, i) => (base + (i === count - 1 ? rem : 0)) / 100);
}

export function isPayableFields(fields) {
  if (!fields) return false;
  if (!PAYABLE_DOC_TYPES.includes(fields.docType)) return false;
  if (fields.category === '薪資') return false;
  if (fields.category === '其他收入' || fields.category === '收入') return false;
  return true;
}

/**
 * 由付款條件產生排程。
 * 當月 = 憑證月月底；月結 = 憑證月 +2 個月的 2 號（不因假日順延）；
 * 分期預設平均，加總必須等於合計。
 * confirmed=false 時不拆開（Excel 分期列待確認），整筆掛在首期月份。
 */
export function planSchedules(input, {strict = false} = {}) {
  const terms = PAY_TERMS.includes(input?.terms) ? input.terms : (strict ? null : '月結');
  const month = input?.month;
  const total = input?.total === null || input?.total === undefined || input?.total === '' ? null : roundMoney(input.total);
  if (!isPayableFields(input) || !month || total === null || !(total > 0)) return [];
  if (!terms) throw new AppError(400, '付款條件請選當月、月結或分期');
  if (input.confirmed === false) {
    const payMonth = input.firstMonth || month;
    return [{seq: 1, payMonth, dueDate: dueDateFor('分期', payMonth), amount: total, terms: '分期', confirmed: false, rawLabel: input.rawLabel || null}];
  }
  if (terms === '當月') {
    return [{seq: 1, payMonth: month, dueDate: dueDateFor('當月', month), amount: total, terms, confirmed: true, rawLabel: null}];
  }
  if (terms === '月結') {
    const payMonth = addMonths(month, 2);
    return [{seq: 1, payMonth, dueDate: dueDateFor('月結', payMonth), amount: total, terms, confirmed: true, rawLabel: null}];
  }
  const n = Number(input.installments);
  if (!Number.isInteger(n) || n < 2 || n > 36) throw new AppError(400, '分期期數請填 2～36');
  const start = input.firstMonth || (strict ? null : month);
  if (!/^\d{4}-\d{2}$/.test(String(start || ''))) throw new AppError(400, '請填首期月份');
  let parts;
  if (Array.isArray(input.amounts) && input.amounts.length) {
    if (input.amounts.length !== n) throw new AppError(400, '各期金額的筆數要和期數相同');
    parts = input.amounts.map((a) => roundMoney(a));
    if (parts.some((a) => !Number.isFinite(a) || a < 0)) throw new AppError(400, '各期金額不正確');
    const sum = roundMoney(parts.reduce((s, a) => s + a, 0));
    if (cents(sum) !== cents(total)) throw new AppError(400, `各期金額加總 ${sum} 要等於合計 ${total}`);
  } else parts = splitEven(total, n);
  return parts.map((amount, i) => {
    const payMonth = addMonths(start, i);
    return {seq: i + 1, payMonth, dueDate: dueDateFor('分期', payMonth), amount, terms: '分期', confirmed: true, rawLabel: null};
  });
}

export function payStatus(amount, paid) {
  const a = cents(amount);
  const p = cents(paid || 0);
  if (p <= 0) return '未付';
  if (p < a) return '部分付';
  return '已付';
}

export function payLabel(schedules) {
  if (!schedules?.length) return '';
  const list = [...schedules].sort((a, b) => Number(a.seq) - Number(b.seq));
  const raw = list.map((s) => s.rawLabel || s.raw_label).find(Boolean);
  const confirmed = (s) => s.confirmed !== false && s.confirmed !== 'f';
  if (raw && list.length === 1 && !confirmed(list[0])) return raw;
  const month = list[0].payMonth || list[0].pay_month;
  if (list.length > 1 || list[0].terms === '分期') return `${rocMonth(month)} 起分 ${list.length} 期`;
  return rocMonth(month);
}

/** 建議付款條件：廠商主檔優先，其次學過的 fin_rules，否則月結。 */
export function suggestPayTerms({fields, rules = [], profile} = {}) {
  if (!isPayableFields(fields)) return {payTerms: null, payInstallments: null};
  const fromList = (terms, n) => (PAY_TERMS.includes(terms) ? {payTerms: terms, payInstallments: terms === '分期' && Number(n) >= 2 ? Number(n) : null} : null);
  return fromList(profile?.pay_terms, profile?.pay_installments)
    || fromList(rules.find((r) => fields.orgId && r.org_id === fields.orgId && r.pay_terms)?.pay_terms, rules.find((r) => fields.orgId && r.org_id === fields.orgId)?.pay_installments)
    || fromList(rules.find((r) => r.pay_terms && r.name_key && r.name_key === fields.nameKey)?.pay_terms, rules.find((r) => r.name_key && r.name_key === fields.nameKey)?.pay_installments)
    || {payTerms: '月結', payInstallments: null};
}

function inList(ids) {
  const params = [...ids];
  return {sql: params.map((_, i) => '$' + (i + 1)).join(','), params};
}

function mapSchedule(row, paid = 0) {
  const amount = roundMoney(row.amount);
  const paidN = roundMoney(paid || 0);
  return {
    id: row.id, docId: row.doc_id, seq: Number(row.seq), payMonth: row.pay_month, dueDate: row.due_date,
    amount, paid: paidN, remain: roundMoney(Math.max(0, amount - paidN)), status: payStatus(amount, paidN),
    terms: row.terms, confirmed: row.confirmed !== false && row.confirmed !== 'f', rawLabel: row.raw_label || null,
  };
}

async function paidMap(pool, scheduleIds) {
  if (!scheduleIds.length) return new Map();
  const list = inList(scheduleIds);
  const rows = (await pool.query(`SELECT schedule_id, COALESCE(SUM(amount),0) AS paid FROM fin_payment_alloc WHERE schedule_id IN (${list.sql}) GROUP BY schedule_id`, list.params)).rows;
  return new Map(rows.map((r) => [r.schedule_id, Number(r.paid)]));
}

export async function schedulesForDocs(pool, docIds) {
  if (!docIds.length) return new Map();
  const docs = inList(docIds);
  const rows = (await pool.query(`SELECT * FROM fin_schedules WHERE doc_id IN (${docs.sql}) ORDER BY seq`, docs.params)).rows;
  const paid = await paidMap(pool, rows.map((r) => r.id));
  const payRows = rows.length
    ? (await pool.query(`SELECT p.id, p.pay_date, p.method, p.note, a.schedule_id, a.amount FROM fin_payment_alloc a JOIN fin_payments p ON p.id=a.payment_id WHERE a.schedule_id IN (${inList(rows.map((r) => r.id)).sql}) ORDER BY p.pay_date`, rows.map((r) => r.id))).rows
    : [];
  const bySched = new Map();
  for (const p of payRows) {
    const list = bySched.get(p.schedule_id) || [];
    list.push({id: p.id, payDate: p.pay_date, method: p.method, note: p.note || '', amount: roundMoney(p.amount)});
    bySched.set(p.schedule_id, list);
  }
  const out = new Map();
  for (const row of rows) {
    const list = out.get(row.doc_id) || [];
    list.push({...mapSchedule(row, paid.get(row.id) || 0), payments: bySched.get(row.id) || []});
    out.set(row.doc_id, list);
  }
  return out;
}

export async function paidTotalForDoc(pool, docId) {
  const row = (await pool.query(`SELECT COALESCE(SUM(a.amount),0) AS paid FROM fin_payment_alloc a JOIN fin_schedules s ON s.id=a.schedule_id WHERE s.doc_id=$1`, [docId])).rows[0];
  return Number(row?.paid || 0);
}

/** 沒有付款記錄時，用憑證上的付款條件整批重排。已有付款則保留排程。 */
export async function syncSchedules(pool, docId, fields) {
  const paid = await paidTotalForDoc(pool, docId);
  const lines = planSchedules({
    ...fields,
    terms: fields.payTerms || '月結',
    month: fields.month,
    total: fields.total,
    installments: fields.payInstallments,
    firstMonth: fields.payFirstMonth || fields.month,
    amounts: fields.payAmounts,
    confirmed: fields.payConfirmed === false ? false : true,
    rawLabel: fields.payMonthRaw || null,
  }, {strict: true});
  if (paid > 0) return {kept: true, reason: '已有付款記錄，排程不自動重排'};
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM fin_schedules WHERE doc_id=$1', [docId]);
    for (const line of lines) {
      await c.query(`INSERT INTO fin_schedules(id,doc_id,seq,pay_month,due_date,amount,terms,confirmed,raw_label) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [randomUUID(), docId, line.seq, line.payMonth, line.dueDate, line.amount, line.terms, line.confirmed, line.rawLabel]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  return {kept: false, count: lines.length};
}

export async function replaceSchedules(pool, docId, fields, lines) {
  const total = roundMoney(fields.total);
  if (!isPayableFields(fields)) throw new AppError(400, '這張憑證不是要排付款的廠商發票或收據');
  if (!(total > 0)) throw new AppError(400, '合計要大於 0 才能排付款');
  if (!Array.isArray(lines) || !lines.length || lines.length > 36) throw new AppError(400, '請提供 1～36 期');
  const planned = lines.map((line, i) => {
    const payMonth = line.payMonth;
    if (!/^\d{4}-\d{2}$/.test(String(payMonth || ''))) throw new AppError(400, '付款月份格式不正確');
    const amount = roundMoney(line.amount);
    if (!Number.isFinite(amount) || amount < 0) throw new AppError(400, '本期金額不正確');
    const terms = lines.length > 1 ? '分期' : (PAY_TERMS.includes(fields.payTerms) ? fields.payTerms : '當月');
    return {seq: i + 1, payMonth, dueDate: dueDateFor(terms, payMonth), amount, terms, confirmed: true, rawLabel: null};
  });
  if (cents(planned.reduce((s, l) => s + l.amount, 0)) !== cents(total)) throw new AppError(400, `各期金額加總要等於合計 ${total}`);
  const existing = (await pool.query('SELECT id, seq, amount FROM fin_schedules WHERE doc_id=$1 ORDER BY seq', [docId])).rows;
  const paid = await paidMap(pool, existing.map((r) => r.id));
  for (const row of existing) {
    const p = Number(paid.get(row.id) || 0);
    const next = planned[Number(row.seq) - 1];
    if (p > 0 && (!next || cents(next.amount) < cents(p))) throw new AppError(400, `第 ${row.seq} 期已付 ${roundMoney(p)}，本期金額不能少於已付`);
  }
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if ([...paid.values()].some((p) => Number(p) > 0)) {
      if (existing.length !== planned.length) throw new AppError(400, '已有付款時不能增減期數，請先刪除付款記錄');
      for (let i = 0; i < existing.length; i++) {
        const line = planned[i];
        await c.query('UPDATE fin_schedules SET pay_month=$2, due_date=$3, amount=$4, terms=$5, confirmed=true, raw_label=NULL WHERE id=$1',
          [existing[i].id, line.payMonth, line.dueDate, line.amount, line.terms]);
      }
    } else {
      await c.query('DELETE FROM fin_schedules WHERE doc_id=$1', [docId]);
      for (const line of planned) {
        await c.query(`INSERT INTO fin_schedules(id,doc_id,seq,pay_month,due_date,amount,terms,confirmed,raw_label) VALUES($1,$2,$3,$4,$5,$6,$7,true,NULL)`,
          [randomUUID(), docId, line.seq, line.payMonth, line.dueDate, line.amount, line.terms]);
      }
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  return (await schedulesForDocs(pool, [docId])).get(docId) || [];
}

export async function addPayment(pool, body, actor) {
  const payDate = String(body?.payDate || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(payDate)) throw new AppError(400, '付款日格式不正確');
  if (!PAY_METHODS.includes(body?.method)) throw new AppError(400, '付款方式請選匯款、現金、支票或其他');
  const allocs = Array.isArray(body?.allocations) ? body.allocations : [];
  if (!allocs.length) throw new AppError(400, '請選擇要付的期數');
  const note = body?.note ? String(body.note).slice(0, 300) : null;
  const ids = allocs.map((a) => a.scheduleId);
  if (new Set(ids).size !== ids.length) throw new AppError(400, '同一期不能在這筆付款裡重複');
  const idList = inList(ids);
  const rows = (await pool.query(`SELECT * FROM fin_schedules WHERE id IN (${idList.sql})`, idList.params)).rows;
  if (rows.length !== ids.length) throw new AppError(404, '找不到付款排程');
  const paid = await paidMap(pool, ids);
  const clean = allocs.map((a) => {
    const row = rows.find((r) => r.id === a.scheduleId);
    const amount = roundMoney(a.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new AppError(400, '付款金額要大於 0');
    const remain = roundMoney(Number(row.amount) - Number(paid.get(row.id) || 0));
    if (cents(amount) > cents(remain)) throw new AppError(400, `第 ${row.seq} 期剩下 ${remain}，不能付 ${amount}`);
    return {scheduleId: row.id, amount};
  });
  const paymentId = randomUUID();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('INSERT INTO fin_payments(id,pay_date,method,note,created_by) VALUES($1,$2,$3,$4,$5)', [paymentId, payDate, body.method, note, actor]);
    for (const a of clean) {
      await c.query('INSERT INTO fin_payment_alloc(id,payment_id,schedule_id,amount) VALUES($1,$2,$3,$4)', [randomUUID(), paymentId, a.scheduleId, a.amount]);
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
  return {id: paymentId, amount: roundMoney(clean.reduce((s, a) => s + a.amount, 0)), allocations: clean.length};
}

export async function deletePayment(pool, id) {
  const r = await pool.query('DELETE FROM fin_payments WHERE id=$1', [id]);
  if (!r.rowCount) throw new AppError(404, '找不到這筆付款記錄');
}

export async function paymentRows(pool, month) {
  const rows = (await pool.query(`SELECT s.*, d.fields AS fields, d.original_name, d.stored_path, e.category AS entry_category, e.description AS entry_desc, e.net, e.tax, e.total AS entry_total, e.org_id AS entry_org, e.counterparty, e.kind
    FROM fin_schedules s
    JOIN fin_documents d ON d.id=s.doc_id
    LEFT JOIN fin_entries e ON e.doc_id=d.id
    WHERE s.pay_month=$1 AND d.status='filed'
    ORDER BY s.due_date, s.seq, d.created_at`, [month])).rows;
  const payable = rows.filter((r) => {
    const f = r.fields || {};
    const category = f.category || r.entry_category;
    return isPayableFields({...f, category});
  });
  const paid = await paidMap(pool, payable.map((r) => r.id));
  const payRows = payable.length
    ? (await pool.query(`SELECT p.id, p.pay_date, p.method, p.note, a.schedule_id, a.amount
        FROM fin_payment_alloc a JOIN fin_payments p ON p.id=a.payment_id
        WHERE a.schedule_id IN (${inList(payable.map((r) => r.id)).sql}) ORDER BY p.pay_date, p.created_at`, payable.map((r) => r.id))).rows
    : [];
  const bySched = new Map();
  for (const p of payRows) {
    const list = bySched.get(p.schedule_id) || [];
    list.push({id: p.id, payDate: p.pay_date, method: p.method, note: p.note || '', amount: roundMoney(p.amount)});
    bySched.set(p.schedule_id, list);
  }
  return payable.map((r) => {
    const f = r.fields || {};
    const sched = mapSchedule(r, paid.get(r.id) || 0);
    const payments = bySched.get(r.id) || [];
    return {
      ...sched,
      vendor: f.orgName || r.counterparty || f.counterpartyName || '',
      orgId: f.orgId || r.entry_org || null,
      category: f.category || r.entry_category || '',
      period: f.description || r.entry_desc || '',
      net: r.net === null || r.net === undefined ? (f.net ?? null) : Number(r.net),
      tax: r.tax === null || r.tax === undefined ? (f.tax ?? null) : Number(r.tax),
      total: r.entry_total === null || r.entry_total === undefined ? (f.total ?? null) : Number(r.entry_total),
      company: f.company || '',
      date: f.date || '',
      invoiceNumber: f.invoiceNumber || '',
      note: f.note || '',
      docType: f.docType || '',
      month: f.month || '',
      payRecordText: payments.length ? payments.map((p) => `${p.payDate} ${p.method} ${p.amount}`).join('、') : (f.payRecordText || ''),
      payments,
      hasFile: Boolean(r.stored_path),
    };
  });
}

export function paymentRecordText(payments, fallback = '') {
  if (payments?.length) return payments.map((p) => `${p.payDate} ${p.method} ${p.amount}`).join('、');
  return fallback || '';
}

function looksMasked(value, last4digits) {
  const s = String(value || '').replace(/\s/g, '');
  if (!s) return true;
  const digits = s.replace(/\D/g, '');
  if (last4digits && digits === String(last4digits) && s.length <= 8) return true;
  if (/^[•*xX·]+/.test(s)) return true;
  return false;
}

export function publicRemit(row, {reveal = false} = {}) {
  if (!row) return {payTerms: null, payInstallments: null, bank: '', branch: '', accountName: '', accountLast4: '', accountMasked: '', account: ''};
  let account = '';
  if (reveal && row.account_enc && hasPiiKey()) {
    try { account = decryptSecret(row.account_enc); } catch { account = ''; }
  }
  const tail = row.account_last4 || (account ? last4(account) : '');
  return {
    payTerms: row.pay_terms || null,
    payInstallments: row.pay_installments ? Number(row.pay_installments) : null,
    bank: row.bank || '',
    branch: row.branch || '',
    accountName: row.account_name || '',
    accountLast4: tail,
    accountMasked: tail ? '••••' + tail : '',
    account,
  };
}

export async function orgPayMap(pool) {
  try {
    const rows = (await pool.query('SELECT org_id, pay_terms, pay_installments FROM fin_org_remit')).rows;
    return Object.fromEntries(rows.map((r) => [r.org_id, r]));
  } catch { return {}; }
}

export async function getRemit(pool, orgId) {
  return (await pool.query('SELECT * FROM fin_org_remit WHERE org_id=$1', [orgId])).rows[0] || null;
}

export async function saveRemit(pool, orgId, body, actor) {
  const current = await getRemit(pool, orgId);
  const payTerms = body.payTerms === undefined ? (current?.pay_terms || null) : (body.payTerms || null);
  if (payTerms && !PAY_TERMS.includes(payTerms)) throw new AppError(400, '付款條件請選當月、月結或分期');
  let installments = body.payInstallments === undefined ? (current?.pay_installments || null) : (body.payInstallments || null);
  if (payTerms === '分期') {
    installments = Number(installments);
    if (!Number.isInteger(installments) || installments < 2 || installments > 36) throw new AppError(400, '預設分期期數請填 2～36');
  } else installments = null;
  const text = (v, max, prev) => (v === undefined ? (prev || '') : String(v || '').trim().slice(0, max));
  const bank = text(body.bank, 40, current?.bank);
  const branch = text(body.branch, 80, current?.branch);
  const accountName = text(body.accountName, 80, current?.account_name);
  let accountEnc = current?.account_enc || null;
  let accountLast4 = current?.account_last4 || '';
  if (body.account !== undefined) {
    const packed = packRemitAccount(body.account, {previousLast4: accountLast4});
    if (packed) { accountEnc = packed.account_enc; accountLast4 = packed.account_last4; }
  }
  await pool.query(`INSERT INTO fin_org_remit(org_id,pay_terms,pay_installments,bank,branch,account_name,account_last4,account_enc,updated_by,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,now())
    ON CONFLICT(org_id) DO UPDATE SET pay_terms=excluded.pay_terms, pay_installments=excluded.pay_installments, bank=excluded.bank, branch=excluded.branch, account_name=excluded.account_name, account_last4=excluded.account_last4, account_enc=excluded.account_enc, updated_by=excluded.updated_by, updated_at=now()`,
  [orgId, payTerms, installments, bank, branch, accountName, accountLast4, accountEnc, actor]);
  return getRemit(pool, orgId);
}

export async function savePayTermsOnly(pool, orgId, payTerms, payInstallments, actor) {
  if (!PAY_TERMS.includes(payTerms)) return;
  const n = payTerms === '分期' && Number(payInstallments) >= 2 ? Number(payInstallments) : null;
  await pool.query(`INSERT INTO fin_org_remit(org_id,pay_terms,pay_installments,updated_by,updated_at) VALUES($1,$2,$3,$4,now())
    ON CONFLICT(org_id) DO UPDATE SET pay_terms=excluded.pay_terms, pay_installments=excluded.pay_installments, updated_by=excluded.updated_by, updated_at=now()`,
  [orgId, payTerms, n, actor]);
}

export function packRemitAccount(account, {previousLast4} = {}) {
  if (account === undefined) return undefined;
  const raw = String(account ?? '');
  if (looksMasked(raw, previousLast4)) return undefined;
  const cleaned = raw.replace(/[^\d-]/g, '');
  if (!cleaned) return {account_enc: null, account_last4: ''};
  if (!hasPiiKey()) throw new AppError(400, '尚未設定 HR_PII_KEY，無法保存完整銀行帳號。');
  return {account_enc: encryptSecret(cleaned), account_last4: last4(cleaned)};
}
