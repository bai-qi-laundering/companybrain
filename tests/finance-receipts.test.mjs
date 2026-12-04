import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Store} from '../backend/store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {FinanceStore, buildPnl, pnlCsv} from '../backend/finance.mjs';
import {publicEntry} from '../backend/finance-routes.mjs';
import {planReceipts, applyReceipts, rollbackReceipts, parseReceiptWorkbook, splitMoney, splitTax, RECEIPTS_SOURCE} from '../backend/finance-receipts.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';
const openpyxl = spawnSync('python3', ['-c', 'import openpyxl'], {encoding: 'utf8'});
const HOTEL = 'aaaaaaaa-bbbb-4ccc-8ddd-0000000000aa';
const orgs = [
  {id: HOTEL, name: '漢來大飯店', kind: '飯店', aliases: ['漢來']},
  {id: 'other', name: '漢來大飯店', kind: '飯店'},
  {id: 'baiqi', name: '百麒', kind: '內部'},
];

const row = (o) => ({customer: '甲飯店', company: '百麒國際', payMethod: '匯款', gross: 1050, depositDate: '2026-02-15', received: 1050, note: '', checkNo: 'CK-SECRET', bank: '銀行秘密', branch: '分行秘密', ...o});

test('點收表：合併入帳依含稅拆開、未入帳略過、不保留票號銀行分行', () => {
  const plan = planReceipts([{
    month: '2026-01',
    file: 'jan.xlsx',
    rows: [
      row({customer: '甲飯店', company: '百麒國際', gross: 100, received: 300, depositDate: '2026/2/15', group: 'g1', note: '一起付'}),
      row({customer: '乙飯店', company: '百富', gross: 200, received: 300, depositDate: '2026-02-15', group: 'g1', payMethod: '支票'}),
      row({customer: '丙飯店', company: '日聖', gross: 50, received: null, note: '未入帳'}),
      row({customer: '合計', company: '百麒', gross: 300, received: 300}),
    ],
  }], {orgs: [{id: HOTEL, name: '甲飯店', kind: '飯店'}, {id: 'baiqi', name: '百麒', kind: '內部'}]});
  assert.equal(plan.skipped, 2);
  assert.equal(plan.entries.length, 2);
  const jia = plan.entries.find((e) => e.counterparty === '甲飯店');
  const yi = plan.entries.find((e) => e.counterparty === '乙飯店');
  assert.equal(jia.total, 100);
  assert.equal(yi.total, 200);
  assert.equal(jia.total + yi.total, 300);
  assert.equal(jia.month, '2026-01');
  assert.equal(jia.company, '百麒國際');
  assert.equal(yi.company, '百富');
  assert.equal(jia.orgId, HOTEL);
  assert.equal(yi.orgId, null);
  assert.equal(jia.net + jia.tax, jia.total);
  assert.deepEqual(splitTax(100), {net: 95.24, tax: 4.76, total: 100});
  assert.equal(jia.description, '帳期 2026-01 點收表；入帳日 2026-02-15；付款方式 匯款；備註 一起付');
  const dumped = JSON.stringify(plan);
  assert.equal(dumped.includes('CK-SECRET'), false);
  assert.equal(dumped.includes('銀行秘密'), false);
  assert.equal(dumped.includes('分行秘密'), false);
  assert.deepEqual(splitMoney(100, [1, 1, 1]), [33.34, 33.33, 33.33]);
});

test('同一筆入帳出現在兩個月的點收表只計一次，並依含稅拆到各帳期', () => {
  const plan = planReceipts([
    {month: '2026-01', file: 'a.xlsx', rows: [row({customer: '漢來大飯店', gross: 400, received: 1000, depositDate: '2026-03-01', note: '連同2月一起', company: '百麒'})]},
    {month: '2026-02', file: 'b.xlsx', rows: [row({customer: '漢來大飯店', gross: 600, received: 1000, depositDate: '115/03/01', note: '連同1月一起', company: '百麒'})]},
  ], {orgs: [{id: HOTEL, name: '漢來大飯店', kind: '飯店'}]});
  assert.equal(plan.duplicatePayments, 1);
  assert.equal(plan.entries.length, 2);
  const jan = plan.entries.find((e) => e.month === '2026-01');
  const feb = plan.entries.find((e) => e.month === '2026-02');
  assert.equal(jan.total, 400);
  assert.equal(feb.total, 600);
  assert.equal(jan.total + feb.total, 1000);
  assert.equal(jan.orgId, HOTEL);
  assert.match(jan.description, /入帳日 2026-03-01/);
  assert.match(feb.description, /帳期 2026-02 點收表/);
  assert.equal(planReceipts([{month: '2026-04', rows: [row({customer: '漢來', received: 10})]}], {orgs}).entries[0].orgId, null, '名稱必須完全相同');
  assert.equal(planReceipts([{month: '2026-04', rows: [row({customer: '漢來大飯店', received: 10})]}], {orgs}).entries[0].orgId, null, '對到兩筆時不猜');
  assert.equal(planReceipts([{month: '2026-04', rows: [row({customer: '百麒', received: 10})]}], {orgs}).entries[0].orgId, null, '內部對象不算');
});

test('損益表：點收表月份排除對帳單，並依開票公司與客戶拆開', () => {
  const revenue = {
    '2026-01': {total: 99999, net: 90000, tax: 9999, cases: [{}, {}], unsent: [], resendPending: [], fetchedAt: '2026-01-31T00:00:00Z', error: null},
    '2026-02': {total: 5000, net: 4762, tax: 238, cases: [{}], unsent: ['X'], resendPending: [], fetchedAt: null, error: null},
  };
  const entries = [
    {month: '2026-01', kind: 'income', category: '收入（點收表）', company: '百麒國際', counterparty: '甲,飯店', total: 1050, net: 1000, tax: 50, source: 'excel-receipts'},
    {month: '2026-01', kind: 'income', category: '收入（點收表）', company: '百富', counterparty: '乙飯店', total: 210, net: 200, tax: 10, source: 'excel-receipts'},
    {month: '2026-01', kind: 'income', category: '收入（點收表）', company: '日聖', counterparty: '丙飯店', total: 0, net: 0, tax: 0, source: 'excel-receipts'},
    {month: '2026-01', category: '其他收入', total: 300, source: 'manual'},
    {month: '2026-01', category: '電費', total: 100, source: 'document'},
    {month: '2026-01', kind: 'expense', category: '收入（點收表）', company: '百麒', counterparty: '不該算', total: 80, source: 'excel-receipts'},
    {month: '2026-05', kind: 'income', category: '臨時收入', total: 40, source: 'manual'},
    {month: '2026-03', category: '收入', total: 50, source: 'excel-import'},
    {month: '2026-03', kind: 'income', category: '收入（點收表）', company: '百麒', counterparty: '丁飯店', total: 999, net: 999, tax: 0, source: 'excel-receipts'},
  ];
  const p = buildPnl({year: '2026', revenue, entries});
  assert.equal(p.revenue['2026-01'], 0);
  assert.equal(p.receiptIncome['2026-01'], 1260);
  assert.equal(p.income['2026-01'], 1560);
  assert.equal(p.expenseTotal['2026-01'], 100);
  assert.equal(p.profit['2026-01'], 1460);
  assert.equal(p.revenue['2026-02'], 5000);
  assert.equal(p.income['2026-02'], 5000);
  assert.deepEqual(p.receiptMonths, ['2026-01']);
  assert.deepEqual(p.incomeByCompany.map((r) => r.company), ['百麒國際', '百富']);
  assert.equal(p.incomeByCompany.find((r) => r.company === '百麒國際').months['2026-01'], 1050);
  assert.equal(p.incomeByCompany.find((r) => r.company === '百富').total, 210);
  assert.equal(p.incomeByCustomer.find((r) => r.customer === '乙飯店').months['2026-01'], 210);
  assert.match(p.notes['收入|2026-01'], /點收表/);
  assert.match(p.notes['收入|2026-01'], /對帳單營收/);
  assert.match(p.notes['收入|2026-01'], /未採用/);
  assert.match(p.notes['點收|2026-01'], /開票公司/);
  assert.match(p.notes['收入|2026-02'], /1 家還沒寄出/);
  assert.equal(p.income['2026-05'], 0, '不在科目表、也不是點收表的收入仍略過');
  assert.equal(p.revenue['2026-03'], 50);
  assert.equal(p.receiptIncome['2026-03'], 0);
  assert.match(p.notes['收入|2026-03'], /點收表 1 筆未採用/);
  const csv = pnlCsv(p);
  assert.match(csv, /收入（對帳單）,0,5000,50,/);
  assert.match(csv, /收入（點收表）,1260,/);
  assert.match(csv, /開票公司／百麒國際,1050,/);
  assert.match(csv, /開票公司／百富,210,/);
  assert.match(csv, /客戶／乙飯店,210,/);
  assert.match(csv, /"客戶／甲,飯店",1050,/);
  const net = buildPnl({year: '2026', basis: 'net', revenue, entries});
  assert.equal(net.revenue['2026-01'], 0);
  assert.equal(net.receiptIncome['2026-01'], 1200);
  assert.equal(net.incomeByCompany.find((r) => r.company === '百麒國際').months['2026-01'], 1000);
  assert.equal(net.revenue['2026-02'], 4762);
  assert.equal(publicEntry({company: '百富', doc_fields: {company: '百麒國際'}, total: 1, net: null, tax: null}).company, '百富');
  assert.equal(publicEntry({company: null, doc_fields: {company: '百麒國際'}, total: 1, net: null, tax: null}).company, '百麒國際');
});

test('點收表寫入可重複、可撤回，公司欄位會回到明細', async () => {
  const {db, pool} = openPglite();
  try {
    const fin = new FinanceStore(pool);
    await fin.ensure();
    await fin.ensure();
    const col = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name='fin_entries' AND column_name='company'");
    assert.equal(col.rows.length, 1);
    await pool.query(`INSERT INTO fin_entries(id,month,kind,category,counterparty,total,source,created_by) VALUES('keep','2026-01','expense','電費','台電',80,'manual','t')`);
    const plan = planReceipts([{month: '2026-01', file: 'a.xlsx', rows: [row({customer: '甲飯店', company: '日聖', gross: 210, received: 210, note: '元月'})]}], {orgs: [{id: HOTEL, name: '甲飯店', kind: '飯店'}]});
    const first = await applyReceipts(pool, plan, 'tester');
    assert.equal(first.inserted, 1);
    assert.equal(first.unchanged, false);
    const again = await applyReceipts(pool, plan, 'tester');
    assert.equal(again.unchanged, true);
    assert.equal(again.batchId, first.batchId);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE source=$1", [RECEIPTS_SOURCE])).rows[0].n, 1);
    const stored = (await pool.query('SELECT company, description, org_id, net, tax, total FROM fin_entries WHERE source=$1', [RECEIPTS_SOURCE])).rows[0];
    assert.equal(stored.company, '日聖');
    assert.equal(stored.org_id, HOTEL);
    assert.equal(Number(stored.total), 210);
    assert.equal(Number(stored.net) + Number(stored.tax), 210);
    assert.match(stored.description, /^帳期 2026-01 點收表；入帳日 2026-02-15；付款方式 匯款；備註 元月$/);
    assert.equal(JSON.stringify(stored).includes('CK-SECRET'), false);
    const setting = (await pool.query('SELECT value FROM fin_settings WHERE key=$1', ['excelReceipts:' + first.batchId])).rows[0];
    assert.equal(setting.value.counts.entries, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE id='keep'")).rows[0].n, 1);
    const changed = planReceipts([{month: '2026-01', file: 'a.xlsx', rows: [row({customer: '甲飯店', company: '日聖', gross: 315, received: 315})]}], {orgs: [{id: HOTEL, name: '甲飯店', kind: '飯店'}]});
    const replaced = await applyReceipts(pool, changed, 'tester');
    assert.equal(replaced.unchanged, false);
    assert.equal(replaced.replaced, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE source=$1", [RECEIPTS_SOURCE])).rows[0].n, 1);
    assert.equal(Number((await pool.query('SELECT total FROM fin_entries WHERE source=$1', [RECEIPTS_SOURCE])).rows[0].total), 315);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM fin_settings WHERE key=$1', ['excelReceipts:' + first.batchId])).rows[0].n, 0);
    const back = await rollbackReceipts(pool, replaced.batchId);
    assert.equal(back.entries, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE source=$1", [RECEIPTS_SOURCE])).rows[0].n, 0);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM fin_entries WHERE id='keep'")).rows[0].n, 1);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM fin_settings WHERE key=$1', ['excelReceipts:' + replaced.batchId])).rows[0].n, 0);
  } finally { await db.close(); }
});

test('損益 API 與 CSV 採用點收表，明細回傳開票公司', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'finrec-'));
  process.env.NAS_DIRECTORY_ROOT = tmp;
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const server = http.createServer(createHandler({store, config: {origin, secure: false, key: '', model: 'm'}, htmlPath: path.join(root, 'index.html'), publicDir: path.join(root, 'public')}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const fin = new FinanceStore(pool);
    await fin.ensure();
    await pool.query(`INSERT INTO fin_revenue_months(month,total,net,tax,detail,reads) VALUES('2026-01',99999,90000,9999,'{"cases":[{}]}'::jsonb,1)`);
    const plan = planReceipts([{month: '2026-01', rows: [row({customer: '甲飯店', company: '百麒', gross: 1050, received: 1050})]}]);
    await applyReceipts(pool, plan, 'tester');
    const login = await fetch(url + '/api/login', {method: 'POST', headers: {Origin: origin, 'content-type': 'application/json'}, body: JSON.stringify({username: 'admin1', password: 'abcdefghijklmnop'})});
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const csrf = (await login.json()).csrf;
    const api = (p) => fetch(url + p, {headers: {Origin: origin, Cookie: cookie, 'x-csrf-token': csrf}});
    const pnl = await (await api('/api/finance/pnl?year=2026')).json();
    assert.equal(pnl.revenue['2026-01'], 0);
    assert.equal(pnl.receiptIncome['2026-01'], 1050);
    assert.equal(pnl.income['2026-01'], 1050);
    assert.equal(pnl.incomeByCompany[0].company, '百麒');
    assert.match(pnl.notes['收入|2026-01'], /點收表/);
    const csv = await (await api('/api/finance/pnl.csv?year=2026')).text();
    assert.match(csv, /收入（點收表）,1050,/);
    assert.match(csv, /開票公司／百麒,1050,/);
    assert.match(csv, /客戶／甲飯店,1050,/);
    const entries = await (await api('/api/finance/entries?month=2026-01')).json();
    assert.equal(entries.entries[0].company, '百麒');
    assert.equal(entries.entries[0].counterparty, '甲飯店');
    const ui = await readFile(new URL('../public/finance-app.js', import.meta.url), 'utf8');
    assert.match(ui, /incomeByCompany/);
    assert.match(ui, /incomeByCustomer/);
    assert.match(ui, /開票公司／'/);
  } finally {
    await new Promise((r) => server.close(r));
    await db.close();
    await rm(tmp, {recursive: true, force: true});
  }
});

test('GET /api/finance/entries?orgId 只回該對象，年月篩選仍可用', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'finorg-'));
  process.env.NAS_DIRECTORY_ROOT = tmp;
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const server = http.createServer(createHandler({store, config: {origin, secure: false, key: '', model: 'm'}, htmlPath: path.join(root, 'index.html'), publicDir: path.join(root, 'public')}));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  try {
    const fin = new FinanceStore(pool);
    await fin.ensure();
    await pool.query(`INSERT INTO fin_entries(id,month,kind,category,counterparty,org_id,company,description,net,tax,total,source,created_by) VALUES
      ('ia','2026-01','income','收入（點收表）','甲飯店','hotel-a','百麒','帳期 2026-01 點收表；入帳日 2026-02-15；付款方式 匯款；備註 元月',1000,50,1050,'excel-receipts','t'),
      ('ib','2026-03','income','收入（點收表）','甲飯店','hotel-a','日聖','帳期 2026-03 點收表；入帳日 2026-04-02；付款方式 現金；備註 尾款',200,10,210,'excel-receipts','t'),
      ('ic','2025-12','income','收入（點收表）','甲飯店','hotel-a','百富','帳期 2025-12 點收表；入帳日 2026-01-05；付款方式 支票；備註 舊帳',100,5,105,'excel-receipts','t'),
      ('ib2','2026-01','income','收入（點收表）','乙飯店','hotel-b','百麒','帳期 2026-01 點收表；入帳日 2026-02-01；付款方式 匯款；備註 乙',300,15,315,'excel-receipts','t'),
      ('iexp','2026-01','expense','電費','台電','hotel-a',NULL,'電費',80,0,80,'manual','t')`);
    assert.equal((await fetch(url + '/api/finance/entries?orgId=hotel-a')).status, 401);
    const login = await fetch(url + '/api/login', {method: 'POST', headers: {Origin: origin, 'content-type': 'application/json'}, body: JSON.stringify({username: 'admin1', password: 'abcdefghijklmnop'})});
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const csrf = (await login.json()).csrf;
    const api = (p) => fetch(url + p, {headers: {Origin: origin, Cookie: cookie, 'x-csrf-token': csrf}});
    const ids = async (p) => (await (await api(p)).json()).entries.map((e) => e.id).sort();
    assert.deepEqual(await ids('/api/finance/entries?orgId=hotel-a'), ['ia', 'ib', 'ic', 'iexp']);
    const one = (await (await api('/api/finance/entries?orgId=hotel-a&month=2026-01')).json()).entries.find((e) => e.id === 'ia');
    assert.equal(one.orgId, 'hotel-a');
    assert.equal(one.company, '百麒');
    assert.equal(one.total, 1050);
    assert.equal(one.kind, 'income');
    assert.match(one.description, /入帳日 2026-02-15；付款方式 匯款；備註 元月/);
    assert.deepEqual(await ids('/api/finance/entries?orgId=hotel-a&month=2026-01'), ['ia', 'iexp']);
    assert.deepEqual(await ids('/api/finance/entries?orgId=hotel-a&year=2026'), ['ia', 'ib', 'iexp']);
    assert.deepEqual(await ids('/api/finance/entries?orgId=hotel-a&year=2026&month=2026-03'), ['ib']);
    assert.deepEqual(await ids('/api/finance/entries?month=2026-01'), ['ia', 'ib2', 'iexp']);
    assert.deepEqual(await ids('/api/finance/entries?year=2025'), ['ic']);
    assert.deepEqual(await ids('/api/finance/entries?orgId=nobody'), []);
    assert.equal((await api('/api/finance/entries?orgId=')).status, 400);
    assert.equal((await api('/api/finance/entries?orgId=' + 'x'.repeat(101))).status, 400);
    assert.equal(JSON.stringify(await (await api('/api/finance/entries?orgId=hotel-a')).json()).includes('CK-SECRET'), false);
  } finally {
    await new Promise((r) => server.close(r));
    await db.close();
    await rm(tmp, {recursive: true, force: true});
  }
});

test('點收表 xlsx：合併儲存格拆開，票號銀行分行不會讀出來', {skip: openpyxl.status !== 0 && 'python3/openpyxl not installed'}, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xlrec-'));
  const file = path.join(dir, 'receipts.xlsx');
  const py = `
import openpyxl
wb = openpyxl.Workbook()
ws = wb.active
ws.title = '月'
ws.append(['對/結帳','客戶','抬頭/統編','發票(開票公司)','付款(匯款/支票)','未稅','稅金','含稅','入帳日','入帳金額','到期日','票號','銀行','分行','備註'])
ws.append(['對','甲飯店','抬頭甲','百麒國際','匯款',100,5,105,'2026/2/15',315,'2026/3/15','CK-SECRET','銀行秘密','分行秘密','一起付'])
ws.append(['對','乙飯店','抬頭乙','百富','支票',200,10,210,None,None,'2026/3/15','CK-SECRET','銀行秘密','分行秘密','一起付'])
ws.append(['','丙飯店','抬頭丙','日聖','匯款',50,0,50,None,None,'','CK-SECRET','銀行秘密','分行秘密','未入帳'])
ws.merge_cells(start_row=2, start_column=9, end_row=3, end_column=9)
ws.merge_cells(start_row=2, start_column=10, end_row=3, end_column=10)
other = wb.create_sheet('其他')
other.append(['CK-SECRET','銀行秘密','分行秘密'])
wb.save(${JSON.stringify(file)})
`;
  await new Promise((ok, no) => execFile('python3', ['-c', py], (e, _stdout, stderr) => e ? no(new Error(stderr || e.message)) : ok()));
  try {
    const parsed = await parseReceiptWorkbook(file);
    const dumped = JSON.stringify(parsed);
    assert.equal(dumped.includes('CK-SECRET'), false);
    assert.equal(dumped.includes('銀行秘密'), false);
    assert.equal(dumped.includes('分行秘密'), false);
    assert.equal(parsed.rows.length, 3);
    assert.equal(parsed.rows[0].group, parsed.rows[1].group);
    assert.ok(parsed.rows[0].group);
    assert.equal(parsed.rows[0].received, 315);
    assert.equal(parsed.rows[1].received, 315);
    assert.equal(parsed.rows[2].received, null);
    const plan = planReceipts([{month: '2026-08', file, rows: parsed.rows}]);
    assert.equal(plan.entries.length, 2);
    assert.equal(plan.entries.find((e) => e.counterparty === '甲飯店').total, 105);
    assert.equal(plan.entries.find((e) => e.counterparty === '乙飯店').total, 210);
    assert.equal(plan.entries[0].month, '2026-08');
    assert.equal(JSON.stringify(plan).includes('CK-SECRET'), false);
  } finally { await rm(dir, {recursive: true, force: true}); }
});
