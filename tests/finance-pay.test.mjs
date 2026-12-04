import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store} from '../backend/store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {FinanceStore, buildPnl, reviewFields} from '../backend/finance.mjs';
import {planSchedules, splitEven, payStatus, payLabel, rocMonth, addMonths, monthEnd, parsePayCell, suggestPayTerms} from '../backend/finance-pay.mjs';
import {planExcelLines, applyExcelLines, rollbackExcelLines, loadExisting, LINES_SOURCE} from '../backend/finance-lines.mjs';
import {encryptSecret, decryptSecret} from '../backend/hr-crypto.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';
const VENDOR = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000001';
const orgs = [{id: VENDOR, name: '永福化工', kind: '原料商', aliases: ['永福']}, {id: 'baiqi', name: '百麒', kind: '內部'}];
const invoice = (o = {}) => ({docType: '進項發票', counterpartyName: '永福化工有限公司', counterpartyTaxId: '12345678', sellerTaxId: '12345678', buyerTaxId: '96842769', orgId: VENDOR, invoiceNumber: 'AB12345678', date: '2026-11-13', month: '2026-11', net: 10000, tax: 500, total: 10500, category: '原物料', description: '原料', confidence: 0.95, uncertainties: [], ...o});

test('付款條件：當月月底、月結次次月 2 號且假日不順延、分期平均且加總等於合計', () => {
  const cur = planSchedules({docType: '進項發票', category: '原物料', terms: '當月', month: '2026-11', total: 10500});
  assert.deepEqual(cur.map((s) => [s.payMonth, s.dueDate, s.amount]), [['2026-11', '2026-11-30', 10500]]);
  assert.equal(monthEnd('2024-02'), '2024-02-29');
  const net = planSchedules({docType: '收據', category: '電費', terms: '月結', month: '2026-11', total: 10500});
  assert.equal(addMonths('2026-11', 2), '2027-01');
  assert.deepEqual([net[0].payMonth, net[0].dueDate], ['2027-01', '2027-01-02']);
  assert.equal(rocMonth('2027-01'), '116/01');
  const parts = splitEven(100, 3);
  assert.deepEqual(parts, [33.33, 33.33, 33.34]);
  assert.equal(Math.round(parts.reduce((s, n) => s + n, 0) * 100), 10000);
  const inst = planSchedules({docType: '進項發票', category: '房租', terms: '分期', month: '2026-11', total: 100, installments: 3, firstMonth: '2027-01', amounts: parts});
  assert.equal(inst.length, 3);
  assert.equal(inst[0].payMonth, '2027-01');
  assert.equal(inst[2].payMonth, '2027-03');
  assert.equal(payLabel(inst), '116/01 起分 3 期');
  assert.throws(() => planSchedules({docType: '進項發票', category: '房租', terms: '分期', month: '2026-11', total: 100, installments: 2, firstMonth: '2027-01', amounts: [40, 50]}, {strict: true}), /加總/);
  const pending = planSchedules({docType: '收據', category: '房租', terms: '分期', month: '2026-01', total: 5000, confirmed: false, firstMonth: '2027-01', rawLabel: '116/01 起分 5 期'});
  assert.equal(pending.length, 1);
  assert.equal(pending[0].amount, 5000);
  assert.equal(pending[0].confirmed, false);
  assert.equal(payLabel(pending), '116/01 起分 5 期');
  assert.equal(payStatus(100, 0), '未付');
  assert.equal(payStatus(100, 40), '部分付');
  assert.equal(payStatus(100, 100), '已付');
  assert.deepEqual(parsePayCell('115/12'), {kind: 'month', payMonth: '2026-12', raw: '115/12', confirmed: true});
  assert.equal(parsePayCell('116/01 起分 5 期').kind, 'installment');
  assert.equal(parsePayCell('116/01 起分 5 期').count, 5);
});

test('損益依憑證月整張認列；excel-lines 不會把整月鎖成彙總', () => {
  const p = buildPnl({year: '2026', entries: [
    {month: '2026-11', category: '房租', total: 5000, net: 5000, tax: 0, source: 'excel-lines'},
    {month: '2026-03', category: '電費', total: 1050, source: 'excel-lines'},
    {month: '2026-04', category: '電費', total: 999, source: 'excel-lines'},
    {month: '2026-04', category: '電費', total: 100, source: 'excel-import'},
  ]});
  assert.equal(p.expenses.find((r) => r.category === '房租').months['2026-11'], 5000);
  assert.equal(p.expenses.find((r) => r.category === '電費').months['2026-03'], 1050);
  assert.equal(p.expenses.find((r) => r.category === '電費').months['2026-04'], 100);
});

test('辨識帶出廠商預設付款條件；分期沒有期數要先問', () => {
  const org = reviewFields(invoice(), {organizations: orgs, payProfiles: {[VENDOR]: {pay_terms: '月結'}}});
  assert.equal(org.fields.payTerms, '月結');
  assert.equal(org.needsReview, false);
  const rule = reviewFields(invoice(), {organizations: orgs, rules: [{org_id: VENDOR, pay_terms: '當月', name_key: 'x'}]});
  assert.equal(rule.fields.payTerms, '當月');
  const inst = reviewFields(invoice(), {organizations: orgs, rules: [{org_id: VENDOR, pay_terms: '分期', pay_installments: 2, name_key: 'x'}]});
  assert.equal(inst.needsReview, false, inst.questions.join());
  assert.equal(inst.fields.payInstallments, 2);
  const ask = reviewFields(invoice({payTerms: '分期'}), {organizations: orgs});
  assert.ok(ask.questions.some((q) => q.includes('分期')));
  assert.equal(suggestPayTerms({fields: {docType: '報價單', category: null}}).payTerms, null);
});

const header = ['月份', '科目', '廠商', '期間/備註', '金額', '稅額', '合計', '', '抬頭', '憑證日期', '發票號碼', '付款記錄', '備註'];
const line = (cells) => cells;
function book(rows, name = '1月') { return {sheets: [{name, rows: [header, ...rows]}] }; }

test('明細匯入：略過收入薪資與 0、H 欄無表頭、衝突不新增、對上的只補排程、分期不拆', () => {
  const sheets = book([
    line(['1月', '電費', '台電', '1月電費', '1000', '50', '1050', '115/03', '百麒國際', '2026/1/15', 'AB12345678', '', '表燈']),
    line(['1月', '房租', '房東', '房租', '5000', '0', '5000', '116/01 起分 5 期', '百麒', '2026/1/1', '', '', '']),
    line(['1月', '收入', '客人', '', '', '', '9000', '115/01', '', '', '', '', '']),
    line(['1月', '薪資', '員工', '', '', '', '8000', '115/01', '', '', '', '', '']),
    line(['1月', '水費', '自來水', '', '0', '0', '0', '115/01', '', '', '', '', '']),
    line(['1月', '其他費用', '文具', '', '100', '0', '100', '115/02', '', '', 'CD11112222', '', '']),
  ]);
  const existing = [
    {docId: 'd-inv', invoice: 'AB12345678', month: '2026-01', total: 15435, orgId: 'o-power', counterparty: '台灣電力', source: 'document', scheduleCount: 0},
    {docId: 'd-a', invoice: null, month: '2026-01', total: 100, orgId: 'o-shop', counterparty: '文具行', source: 'document', scheduleCount: 0},
    {docId: 'd-b', invoice: null, month: '2026-01', total: 100, orgId: 'o-shop', counterparty: '文具行', source: 'document', scheduleCount: 0},
  ];
  const orgs = [{id: 'o-power', name: '台灣電力', aliases: ['台電'], kind: '其他'}, {id: 'o-shop', name: '文具行', aliases: [], kind: '其他'}];
  const plan = planExcelLines(sheets, {year: '2026', existing, orgs});
  const byKey = Object.fromEntries(plan.rows.map((r) => [r.key, r]));
  assert.equal(byKey['1月:2'].action, 'schedule');
  assert.equal(byKey['1月:2'].via, '發票號碼');
  assert.equal(byKey['1月:2'].schedule[0].amount, 15435, '不改既有憑證金額，排程用憑證合計');
  assert.equal(byKey['1月:2'].pay, '115/03');
  assert.equal(byKey['1月:3'].action, 'insert');
  assert.equal(byKey['1月:3'].installment, true);
  assert.equal(byKey['1月:3'].schedule.length, 1);
  assert.equal(byKey['1月:3'].schedule[0].confirmed, false);
  assert.equal(byKey['1月:3'].schedule[0].amount, 5000);
  assert.equal(byKey['1月:3'].schedule[0].payMonth, '2027-01');
  assert.deepEqual(plan.rows.filter((r) => r.action === 'skip').map((r) => r.reason).sort(), ['收入', '合計為 0', '薪資'].sort());
  assert.equal(byKey['1月:7'].action, 'conflict');
  const only = planExcelLines(sheets, {year: '2026', existing, orgs, include: ['1月:3']});
  assert.equal(only.rows.filter((r) => r.action === 'insert').length, 1);
  const skipped = planExcelLines(sheets, {year: '2026', existing, orgs, skip: ['1月:3']});
  assert.equal(skipped.rows.find((r) => r.key === '1月:3').action, 'skip');
});

test('migration 可重複、明細寫入可撤回，已存在憑證只補排程', async () => {
  const {db, pool} = openPglite();
  try {
    const fin = new FinanceStore(pool);
    await fin.ensure();
    await pool.query(`INSERT INTO fin_documents(id,sha256,status,original_name,stored_path,mime,size,fields,created_by) VALUES('doc-old','sha-old','filed','old.pdf','x','application/pdf',1,'{"invoiceNumber":"ZZ00000001","total":15435,"month":"2026-01","docType":"進項發票","category":"電費"}'::jsonb,'t')`);
    await pool.query(`INSERT INTO fin_entries(id,month,kind,category,counterparty,total,doc_id,source,created_by) VALUES('ent-old','2026-01','expense','電費','台電',15435,'doc-old','document','t')`);
    await fin.ensure();
    const tables = (await pool.query("SELECT table_name FROM information_schema.tables WHERE table_name IN ('fin_schedules','fin_payments','fin_payment_alloc','fin_org_remit')")).rows.map((r) => r.table_name);
    assert.equal(tables.length, 4);
    assert.equal(Number((await pool.query('SELECT total FROM fin_entries WHERE id=$1', ['ent-old'])).rows[0].total), 15435);
    const {existing} = await loadExisting(pool);
    const sheets = book([
      ['1月', '電費', '台電', '', '1', '0', '1', '115/03', '', '', 'ZZ00000001', '', ''],
      ['1月', '水費', '水公司', '元月', '200', '0', '200', '115/04', '百麒國際', '2026/1/8', '', '', '水費備註'],
    ]);
    const plan = planExcelLines(sheets, {year: '2026', existing, orgs: [{id: 'w', name: '水公司', aliases: [], kind: '其他'}]});
    const applied = await applyExcelLines(pool, plan, 'tester');
    assert.equal(applied.inserted, 1);
    assert.equal(applied.scheduled, 1);
    const old = (await pool.query('SELECT category, total FROM fin_entries WHERE doc_id=$1', ['doc-old'])).rows[0];
    assert.equal(Number(old.total), 15435);
    assert.equal(old.category, '電費');
    const sched = (await pool.query('SELECT amount, pay_month FROM fin_schedules WHERE doc_id=$1', ['doc-old'])).rows[0];
    assert.equal(Number(sched.amount), 15435);
    assert.equal(sched.pay_month, '2026-03');
    const fresh = (await pool.query("SELECT total, source, description FROM fin_entries WHERE source=$1", [LINES_SOURCE])).rows[0];
    assert.equal(Number(fresh.total), 200);
    assert.equal(fresh.description, '元月');
    const rent = (await pool.query("SELECT confirmed, amount FROM fin_schedules WHERE doc_id <> 'doc-old'")).rows[0];
    assert.equal(Number(rent.amount), 200);
    assert.equal(rent.confirmed, true);
    const back = await rollbackExcelLines(pool, applied.batchId);
    assert.equal(back.documents, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE source='excel-lines'")).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE id='ent-old'")).rows[0].n, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_schedules WHERE doc_id='doc-old'")).rows[0].n, 1);
  } finally { await db.close(); }
});

function multipart(name, body, boundary = '----PayBound') {
  return {boundary, body: Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(body), Buffer.from(`\r\n--${boundary}--\r\n`)])};
}

async function start(answers) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'finpay-'));
  await mkdir(path.join(tmp, '百麒', '員工'), {recursive: true});
  process.env.NAS_DIRECTORY_ROOT = path.join(tmp, '百麒');
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const server = http.createServer(createHandler({store, config: {origin, secure: false, key: '', model: 'm'}, htmlPath: path.join(root, 'index.html'), publicDir: path.join(root, 'public'), classifyFinance: async ({filename}) => answers[filename]}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  let cookie = '', csrf = '';
  const api = async (p, method = 'GET', body, raw) => {
    const headers = {Origin: origin, Cookie: cookie, 'x-csrf-token': csrf};
    if (raw) return fetch(url + p, {method, headers: {...headers, 'content-type': 'multipart/form-data; boundary=' + raw.boundary}, body: raw.body});
    if (body !== undefined) return fetch(url + p, {method, headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(body)});
    return fetch(url + p, {method, headers});
  };
  const login = await api('/api/login', 'POST', {username: 'admin1', password: 'abcdefghijklmnop'});
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;
  const state = await (await api('/api/state')).json();
  const base = {mark: 'x', en: 'X', contact: '—', role: '—', manager: '—', contract: '—', memo: '', prices: []};
  assert.equal((await api('/api/state', 'PUT', {...state, organizations: [...state.organizations, {...base, ...orgs[0]}]})).status, 200);
  return {api, pool, stop: async () => { await new Promise((r) => server.close(r)); await db.close(); await rm(tmp, {recursive: true, force: true}); }};
}

test('確認後產生排程、部分付與一次付多期、備註同一欄、匯款帳號加密遮罩', async () => {
  process.env.HR_PII_KEY = 'ab'.repeat(32);
  const ctx = await start({
    'inv.jpg': invoice(),
    'rent.jpg': invoice({invoiceNumber: 'EF12345678', category: '房租', total: 300, net: 300, tax: 0, description: '租金', confidence: 0.4, uncertainties: ['請確認是不是分期']}),
    'util.jpg': invoice({docType: '收據', invoiceNumber: null, category: '水費', total: 80, net: 80, tax: 0}),
    'pay.jpg': invoice({docType: '收據', invoiceNumber: null, category: '薪資', total: 90, net: 90, tax: 0, counterpartyName: '員工薪資', counterpartyTaxId: null, sellerTaxId: null, orgId: null}),
    'stmt.jpg': invoice({docType: '貨款明細／對帳單', invoiceNumber: null, total: 70, net: 70, tax: 0, category: '原物料'}),
  });
  try {
    const up = async (name) => (await (await ctx.api('/api/finance/inbox', 'POST', undefined, multipart(name, name + '-bytes'))).json()).documents[0];
    const inv = await up('inv.jpg');
    assert.equal(inv.status, 'filed');
    assert.equal(inv.fields.payTerms, '月結');
    const rows = (await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dueDate, '2027-01-02');
    assert.equal(rows[0].status, '未付');
    assert.equal(rows[0].amount, 10500);
    const partial = await (await ctx.api('/api/finance/payments', 'POST', {payDate: '2027-01-02', method: '匯款', note: '先付一部分', allocations: [{scheduleId: rows[0].id, amount: 5000}]})).json();
    assert.equal(partial.amount, 5000);
    const mid = (await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows[0];
    assert.equal(mid.status, '部分付');
    assert.equal(mid.remain, 5500);
    assert.equal((await ctx.api('/api/finance/payments', 'POST', {payDate: '2027-01-02', method: '匯款', allocations: [{scheduleId: rows[0].id, amount: 6000}]})).status, 400);

    const rent = await up('rent.jpg');
    assert.equal(rent.status, 'needs_review', '分期沒有期數不會自動歸檔');
    const conf = await (await ctx.api('/api/inbox/' + rent.id + '/confirm', 'POST', {docType: '進項發票', orgId: VENDOR, category: '房租', countInPnl: true, month: '2026-11', total: 300, net: 300, tax: 0, payTerms: '分期', payInstallments: 3, payFirstMonth: '2027-01', payAmounts: [100, 100, 100], savePayDefault: true, note: '租金備註'})).json();
    assert.equal(conf.document.status, 'filed');
    assert.ok((await ctx.pool.query('SELECT pay_terms FROM fin_rules')).rows.some((r) => r.pay_terms === '分期'));
    const pnl = await (await ctx.api('/api/finance/pnl?year=2026')).json();
    assert.equal(pnl.expenses.find((r) => r.category === '房租').months['2026-11'], 300);
    assert.equal(pnl.expenses.find((r) => r.category === '房租').months['2027-01'] || 0, 0);
    const detail = (await (await ctx.api('/api/finance/entries?month=2026-11')).json()).entries.find((e) => e.category === '房租');
    assert.equal(detail.payLabel, '116/01 起分 3 期');
    assert.equal(detail.note, '租金備註');
    assert.equal(detail.total, 300);
    const feb = (await (await ctx.api('/api/finance/payments?month=2027-02')).json()).rows;
    assert.equal(feb.length, 1);
    assert.equal(feb[0].note, '租金備註');
    const both = await (await ctx.api('/api/finance/payments', 'POST', {payDate: '2027-02-15', method: '現金', allocations: [{scheduleId: feb[0].id, amount: 100}, {scheduleId: (await (await ctx.api('/api/finance/payments?month=2027-03')).json()).rows[0].id, amount: 100}]})).json();
    assert.equal(both.allocations, 2);
    assert.equal((await (await ctx.api('/api/finance/payments?month=2027-02')).json()).rows[0].status, '已付');
    await ctx.api('/api/finance/documents/' + rent.id + '/voucher', 'PATCH', {note: '改備註', invoiceNumber: 'EF12345678', company: '百麒國際', date: '2026-11-13'});
    const after = (await (await ctx.api('/api/finance/entries?month=2026-11')).json()).entries.find((e) => e.docId === rent.id);
    const payAfter = (await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows.find((r) => r.docId === rent.id);
    assert.equal(after.note, '改備註');
    assert.equal(payAfter.note, '改備註');
    assert.equal(after.total, 300);

    const water = await up('util.jpg');
    if (water.status !== 'filed') await ctx.api('/api/finance/documents/' + water.id + '/confirm', 'POST', {docType: '收據', category: '水費', countInPnl: true, month: '2026-11', total: 80, net: 80, tax: 0, payTerms: '月結'});
    assert.equal((await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows.some((r) => r.category === '水費'), true);
    const salary = await up('pay.jpg');
    assert.equal(salary.fields.countInPnl, false);
    assert.equal((await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows.some((r) => r.category === '薪資'), false);
    const stmt = await up('stmt.jpg');
    if (stmt.status !== 'filed') await ctx.api('/api/finance/documents/' + stmt.id + '/confirm', 'POST', {countInPnl: false});
    assert.equal((await (await ctx.api('/api/finance/payments?month=2027-01')).json()).rows.some((r) => r.docType === '貨款明細／對帳單'), false);

    const masked = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit', 'PUT', {payTerms: '月結', bank: '合庫', branch: '市府', accountName: '永福化工', account: '12345678901234'})).json();
    assert.equal(masked.payTerms, '月結');
    assert.equal(masked.account, '');
    assert.equal(masked.accountMasked, '••••1234');
    const reopened = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit')).json();
    assert.equal(reopened.payTerms, '月結');
    assert.equal(reopened.account, '');
    assert.equal(reopened.accountMasked, '••••1234');
    assert.equal(JSON.stringify(masked).includes('12345678901234'), false);
    const revealed = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit?reveal=1')).json();
    assert.equal(revealed.account, '12345678901234');
    const stored = (await ctx.pool.query('SELECT account_enc FROM fin_org_remit WHERE org_id=$1', [VENDOR])).rows[0];
    assert.notEqual(stored.account_enc, '12345678901234');
    assert.equal(decryptSecret(stored.account_enc), '12345678901234');
    assert.equal(encryptSecret('12345678901234') === stored.account_enc, false);
    const kept = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit', 'PUT', {bank: '合庫', account: '••••1234'})).json();
    assert.equal(kept.accountLast4, '1234');
    assert.equal(kept.payTerms, '月結');
    assert.equal(decryptSecret((await ctx.pool.query('SELECT account_enc FROM fin_org_remit WHERE org_id=$1', [VENDOR])).rows[0].account_enc), '12345678901234');
    for (const term of ['當月', '分期']) {
      const saved = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit', 'PUT', {payTerms: term, payInstallments: term === '分期' ? 3 : null, bank: '合庫'})).json();
      assert.equal(saved.payTerms, term);
      assert.equal(saved.account, '');
      assert.equal(saved.accountMasked, '••••1234');
    }
    const staged = await (await ctx.api('/api/finance/orgs/' + VENDOR + '/remit')).json();
    assert.equal(staged.payTerms, '分期');
    assert.equal(staged.payInstallments, 3);
    assert.equal(decryptSecret((await ctx.pool.query('SELECT account_enc FROM fin_org_remit WHERE org_id=$1', [VENDOR])).rows[0].account_enc), '12345678901234');
    delete process.env.HR_PII_KEY;
    assert.equal((await ctx.api('/api/finance/orgs/' + VENDOR + '/remit', 'PUT', {account: '999988887777'})).status, 400);
  } finally {
    delete process.env.HR_PII_KEY;
    await ctx.stop();
  }
});

test('lines_import.py 讀得到沒有表頭的 H 欄', async () => {
  let openpyxl = true;
  try { await new Promise((ok, no) => execFile('python3', ['-c', 'import openpyxl'], (e) => e ? no(e) : ok())); }
  catch { openpyxl = false; }
  if (!openpyxl) return;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xl-'));
  const file = path.join(dir, 'm.xlsx');
  const py = `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = '3月'
ws.append(['月份','科目','廠商','期間/備註','金額','稅額','合計', None, '抬頭','憑證日期','發票號碼','付款記錄','備註'])
ws.append(['3月','電費','台電','',100,5,105,'115/05','百麒','2026/3/2','GH12345678','','備'])
wb.save(${JSON.stringify(file)})
`;
  await new Promise((ok, no) => execFile('python3', ['-c', py], (e) => e ? no(e) : ok()));
  const {parseLinesWorkbook} = await import('../backend/finance-lines.mjs');
  const parsed = await parseLinesWorkbook(file);
  const plan = planExcelLines(parsed, {year: '2026'});
  const row = plan.rows.find((r) => r.action === 'insert');
  assert.equal(row.pay, '115/05');
  assert.equal(row.schedule[0].payMonth, '2026-05');
  assert.equal(row.invoiceNumber, 'GH12345678');
  await rm(dir, {recursive: true, force: true});
});
