import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm, mkdir, readdir, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../backend/store.mjs';
import {HrStore} from '../backend/hr-store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {InboxStore, routeOf, suggestEmployee, suggestPassbookParty, passbookPreview, mergeContact, cleanContact, cleanCardKeywords, mergeCardKeywords, guessCardKind, cardFields, detectSalary, encryptBlob, decryptBlob, INBOX_TYPES} from '../backend/inbox.mjs';
import {searchOrganizations} from '../backend/search.mjs';
import {resolveOrganization} from '../backend/organizations.mjs';
import {retrieve} from '../backend/assistant.mjs';
import {decryptSecret} from '../backend/hr-crypto.mjs';
import {createResignationSheet, locateDeparture} from '../backend/inbox-resign.mjs';
import {orgDirectoryKind, CLIENT_KINDS} from '../backend/directory-docs.mjs';
import {syncLinkedFolderKinds, applyOrgKindFixes, ORG_KIND_FIXES} from '../backend/directory-migrate.mjs';

// 測試絕不碰正式試算表：清掉服務帳戶、關閉寫入；離職單測試只用注入的假試算表。
delete process.env.GOOGLE_SA_JSON; delete process.env.GOOGLE_SA_JSON_B64; delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.HR_SHEET_WRITE = 'off';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';
const VENDOR = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000011';
const REST = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000012';
const KEY = 'ab'.repeat(32);
const SECRET = 'SECRET-ID-BYTES-A123456789';

const blank = {docType: '其他', counterpartyName: null, counterpartyTaxId: null, sellerTaxId: null, buyerTaxId: null, sellerName: null, buyerName: null, orgId: null, invoiceNumber: null, date: null, month: null, net: null, tax: null, total: null, category: null, description: '', confidence: 0.95, uncertainties: [], personName: null, employeeNo: null, contactName: null, contactTitle: null, contactPhones: [], contactEmail: null, contactAddress: null, cardKeywords: [], departureDate: null};

function multipart(files, boundary = '----InboxBound') {
  const chunks = [];
  for (const [name, body] of files) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(body), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {boundary, body: Buffer.concat(chunks)};
}

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, {withFileTypes: true}).catch(() => [])) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p)); else out.push(p);
  }
  return out;
}

async function start({answers = {}, sheet = null, piiKey = KEY, extract = null} = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'inbox-'));
  const share = path.join(tmp, '百麒');
  const env = {
    NAS_DIRECTORY_ROOT: share,
    NAS_IDENTITY_PATH: path.join(share, '員工', '員工身分證(在職)'),
    NAS_IDENTITY_LEFT_PATH: path.join(share, '員工', '員工身分證(離職)'),
    NAS_BANK_PATH: path.join(share, '員工', '存簿匯款資料'),
    NAS_LICENSE_PATH: path.join(share, '員工', '員工駕照'),
    NAS_RESUME_PATH: path.join(share, '員工', '履歷表'),
  };
  const prev = {};
  for (const [k, v] of Object.entries({...env, HR_PII_KEY: piiKey})) { prev[k] = process.env[k]; if (v == null) delete process.env[k]; else process.env[k] = v; }
  await mkdir(path.join(share, '員工'), {recursive: true});
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const hr = new HrStore(pool);
  await hr.ensure();
  const calls = [];
  const classify = async ({filename}) => {
    calls.push(filename);
    const a = answers[filename];
    if (a instanceof Error) throw a;
    if (!a) throw new Error('unexpected classify ' + filename);
    return {...blank, ...a};
  };
  const extractImpl = extract || (async ({category}) => category === 'bank' ? {bankCode: '004', branch: '台銀', account: '12345678901234', accountName: '陳志明', warnings: []} : {nationalId: null, name: '陳志明', birthDate: null, warnings: []});
  const server = http.createServer(createHandler({store, hr, config: {origin, secure: false, key: '', model: 'm'}, htmlPath: path.join(root, 'index.html'), publicDir: path.join(root, 'public'), classifyFinance: classify, extract: extractImpl, inboxSheet: sheet ? sheet(hr) : null}));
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
  assert.equal((await api('/api/state', 'PUT', {...state, organizations: [...state.organizations, {...base, id: VENDOR, name: '永福化工', kind: '原料商'}, {...base, id: REST, name: '鼎王', kind: '餐廳'}]})).status, 200);
  await api('/api/hr/employees', 'POST', {id: 'EMP-014', name: '陳志明', department: '物流', job: '司機', arrivalDate: '2022-05-20'});
  await api('/api/hr/employees', 'POST', {id: 'EMP-001', name: '林美玲', department: '廠務', arrivalDate: '2020-01-01'});
  const up = async (...files) => {
    const r = await api('/api/inbox/upload', 'POST', undefined, multipart(files));
    return {status: r.status, body: await r.json()};
  };
  return {api, up, share, url, pool, store, hr, calls, stop: async () => {
    await new Promise((r) => server.close(r)); await db.close(); await rm(tmp, {recursive: true, force: true});
    for (const [k, v] of Object.entries(prev)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
  }};
}

test('pure helpers: routes, employee match, contact merge, salary detection, blob crypto, restaurants are clients', () => {
  assert.equal(routeOf('進項發票'), 'finance');
  assert.equal(routeOf('名片'), 'card');
  assert.equal(routeOf('身分證'), 'hr');
  assert.equal(routeOf('居留證'), 'hr');
  assert.equal(routeOf('存摺'), 'hr');
  assert.equal(routeOf('離職單'), 'resignation');
  assert.equal(routeOf('薪資檔'), 'salary');
  for (const t of ['名片', '身分證', '居留證', '駕照', '存摺', '履歷', '離職單', '薪資檔']) assert.ok(INBOX_TYPES.includes(t));
  const emps = [{id: 'O002', name: 'NANA'}, {id: 'A1', name: '王 小明'}, {id: 'A2', name: '李四'}, {id: 'A3', name: '李四'}];
  assert.deepEqual(suggestEmployee(emps, {employeeNo: '0002'}), {employeeId: 'O002', how: 'id'});
  assert.deepEqual(suggestEmployee(emps, {personName: '王小明'}), {employeeId: 'A1', how: 'name'});
  assert.equal(suggestEmployee(emps, {personName: '李四'}).how, 'ambiguous');
  assert.equal(suggestEmployee(emps, {personName: '王小'}).employeeId, null);
  const vendors = [{id: 'v1', name: '永福化工', kind: '原料商', aliases: ['永福']}, {id: 'v2', name: '日澤', kind: '設備商', aliases: []}];
  const rules = [{name: '永福化工股份有限公司', tax_id: '12345678', org_id: 'v1'}];
  const byTitle = suggestPassbookParty({employees: emps, organizations: vendors, rules}, {personName: '永福化工股份有限公司', accountName: '永福化工股份有限公司'});
  assert.equal(byTitle.party, 'vendor');
  assert.equal(byTitle.orgId, 'v1');
  assert.equal(byTitle.vendorMatch, 'name');
  const byTax = suggestPassbookParty({employees: emps, organizations: vendors, rules}, {counterpartyTaxId: '12345678', personName: '看不懂的戶名'});
  assert.equal(byTax.party, 'vendor');
  assert.equal(byTax.vendorMatch, 'taxId');
  const byAlias = suggestPassbookParty({employees: [], organizations: vendors}, {accountName: '永福'});
  assert.equal(byAlias.party, 'vendor');
  assert.equal(byAlias.orgId, 'v1');
  const both = suggestPassbookParty({employees: emps, organizations: [{id: 'v3', name: '王小明', kind: '原料商'}]}, {personName: '王小明'});
  assert.equal(both.party, null);
  assert.equal(both.partyAmbiguous, true);
  assert.equal(both.suggestedEmployeeId, 'A1');
  assert.equal(both.suggestedOrgId, 'v3');
  const staff = suggestPassbookParty({employees: emps, organizations: vendors}, {personName: '王小明'});
  assert.equal(staff.party, 'employee');
  assert.equal(staff.employeeId, 'A1');
  const preview = passbookPreview({bankCode: '812', branch: '信義', account: '998877665544', accountName: '永福化工股份有限公司'});
  assert.equal(preview.accountMasked, '••••5544');
  assert.equal(preview.account, undefined);
  assert.equal(JSON.stringify(preview).includes('998877665544'), false);
  const c = cleanContact({name: '張三', title: '業務', phones: ['0912-345-678'], email: 'a@b.tw'});
  assert.equal(mergeContact('尚未提供', c).contact, '張三（業務） 0912-345-678 a@b.tw');
  assert.equal(mergeContact('王小姐 0912345678', c).added, false, 'same phone is not added twice');
  assert.match(mergeContact('王小姐', c).contact, /^王小姐\n張三/);
  assert.deepEqual(cleanCardKeywords('蒸汽鍋爐維修、熱交換器、宏達鍋爐、陳師傅、蒸汽鍋爐維修', {company: '宏達鍋爐', contactName: '陳師傅'}), ['蒸汽鍋爐維修', '熱交換器']);
  assert.deepEqual(mergeCardKeywords(['洗劑'], ['雙氧水', '洗劑', '鹼片'], {company: '永福化工'}), {keywords: ['洗劑', '雙氧水', '鹼片'], added: true});
  assert.equal(guessCardKind('宏達鍋爐機電行 蒸汽鍋爐維修'), '設備商');
  assert.equal(guessCardKind('山海樓精緻餐廳 私廚料理'), '餐廳');
  assert.equal(guessCardKind('永福化工 洗劑 雙氧水'), '原料商');
  const cf = cardFields({docType: '名片', counterpartyName: '新天地五金行', contactName: '郭先生', contactPhones: ['07-555-6666'], cardKeywords: ['不鏽鋼管件', '閥門'], description: '白鐵管件與氣動閥門'}, [], []);
  assert.equal(cf.suggestedName, '新天地五金行');
  assert.equal(cf.suggestedKind, '設備商');
  assert.deepEqual(cf.keywords, ['不鏽鋼管件', '閥門']);
  assert.equal(detectSalary([{name: 'x', rows: [['計算月份', '員工編號', '員工姓名', '實領薪資'], ['2026-10', 'A1', '王', '30000']]}]).months[0], '2026-10');
  assert.equal(detectSalary([{name: 'x', rows: [['姓名', '本薪', '勞保', '實發']]}]).isSalary, true);
  assert.equal(detectSalary([{name: 'x', rows: [['品名', '數量']]}]).isSalary, false);
  const prev = process.env.HR_PII_KEY;
  process.env.HR_PII_KEY = KEY;
  try {
    const enc = encryptBlob(Buffer.from(SECRET));
    assert.equal(enc.includes(Buffer.from(SECRET)), false);
    assert.equal(decryptBlob(enc).toString(), SECRET);
  } finally { if (prev == null) delete process.env.HR_PII_KEY; else process.env.HR_PII_KEY = prev; }
  assert.deepEqual(CLIENT_KINDS, ['飯店', '餐廳']);
  assert.equal(orgDirectoryKind({kind: '餐廳'}), 'clients');
  assert.equal(orgDirectoryKind({kind: '飯店'}), 'clients');
  assert.equal(orgDirectoryKind({kind: '原料商'}), 'vendors');
  const values = [['員工編號', '員工姓名', '到職日', '實際最後在職日'], ['EMP-014', '陳志明', '2022/05/20', '2026/10/31'], ['EMP-001', '林美玲', '2020/01/01', '']];
  assert.deepEqual({...locateDeparture(values, 'EMP-014'), header: undefined}, {ok: true, row: 2, cell: 'D2', column: 'D', header: undefined, raw: '2026/10/31', current: '2026-10-31', currentInvalid: false});
  assert.equal(locateDeparture(values, 'EMP-001').current, '');
  assert.equal(locateDeparture(values, 'X9').ok, false);
});

test('PII is staged encrypted (never on the NAS) and always asks; confirm files to the existing HR folder', async () => {
  const ctx = await start({answers: {
    'id.jpg': {docType: '身分證', personName: '陳志明', confidence: 0.99},
    'bank.jpg': {docType: '存摺', personName: '陳志明', confidence: 0.99},
    'arc.png': {docType: '居留證', personName: '不認識', confidence: 0.9},
  }});
  try {
    const r = await ctx.up(['id.jpg', SECRET], ['bank.jpg', SECRET + '-bank'], ['arc.png', SECRET + '-arc']);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [id, bank, arc] = r.body.documents;
    for (const d of [id, bank, arc]) {
      assert.equal(d.status, 'needs_review', 'personal documents always ask');
      assert.equal(d.pii, true);
      assert.equal(d.storedPath, '');
    }
    assert.equal(id.route, 'hr');
    assert.equal(id.fields.employeeId, 'EMP-014');
    assert.equal(arc.fields.employeeId, null);
    assert.equal(bank.fields.party, 'employee');
    assert.equal(bank.fields.employeeId, 'EMP-014');
    assert.equal(JSON.stringify(bank.fields).includes('12345678901234'), false, 'full account stays out of inbox fields');
    // 沒有任何檔案寫到 NAS；資料庫裡只有加密內容
    assert.equal((await walk(ctx.share)).length, 0, 'nothing written to the NAS before confirm');
    const blobs = (await ctx.pool.query('SELECT enc FROM inbox_pii_blobs')).rows;
    assert.equal(blobs.length, 3);
    for (const b of blobs) assert.equal(Buffer.from(b.enc).includes(Buffer.from(SECRET)), false);
    // 原檔可以預覽（no-store），並留下稽核紀錄
    const f = await ctx.api(`/api/inbox/${id.id}/file`);
    assert.equal(f.headers.get('cache-control'), 'no-store');
    assert.equal(await f.text(), SECRET);
    // 財務的已歸檔清單看不到個資文件；財務動作被擋
    const finList = await (await ctx.api('/api/finance/documents?status=all&scope=finance')).json();
    assert.equal(finList.documents.length, 0);
    assert.equal((await ctx.api(`/api/finance/documents/${id.id}/confirm`, 'POST', {})).status, 409);

    const ok = await ctx.api(`/api/inbox/${id.id}/confirm`, 'POST', {docType: '身分證', employeeId: 'EMP-014'});
    assert.equal(ok.status, 200, await ok.clone().text());
    const done = await ok.json();
    assert.equal(done.document.status, 'filed');
    assert.equal(done.result.category, 'identity');
    const idFiles = await walk(process.env.NAS_IDENTITY_PATH);
    assert.equal(idFiles.length, 1);
    assert.match(path.basename(idFiles[0]), /^EMP-014_陳志明_身分證_/);
    assert.equal(await readFile(idFiles[0], 'utf8'), SECRET);
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM inbox_pii_blobs WHERE doc_id=$1', [id.id])).rows[0].n, 0, 'blob dropped after filing');
    assert.equal((await ctx.pool.query("SELECT count(*)::int AS n FROM hr_documents WHERE category='identity' AND employee_id='EMP-014'")).rows[0].n, 1);

    // 存摺：走原本的 OCR 確認（加密帳號＋匯款類型），收件匣只建立待確認
    const b = await (await ctx.api(`/api/inbox/${bank.id}/confirm`, 'POST', {docType: '存摺', employeeId: 'EMP-014'})).json();
    assert.equal(b.result.category, 'bank');
    assert.ok(b.result.ocrReviewId, 'bank OCR review created for the existing confirm flow');
    const review = (await ctx.pool.query('SELECT status FROM hr_ocr_reviews WHERE id=$1', [b.result.ocrReviewId])).rows[0];
    assert.equal(review.status, 'pending');
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM fin_org_remit')).rows[0].n, 0, 'employee passbook does not write vendor remit');

    // 不要的個資：刪掉暫存
    const ig = await (await ctx.api(`/api/inbox/${arc.id}/ignore`, 'POST', {})).json();
    assert.equal(ig.document.status, 'ignored');
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM inbox_pii_blobs')).rows[0].n, 0);

    // 稽核紀錄沒有個資內容
    const audit = await (await ctx.api('/api/inbox/audit')).json();
    assert.ok(audit.entries.some((e) => e.action === 'confirm'));
    assert.ok(audit.entries.some((e) => e.action === 'view'));
    assert.equal(JSON.stringify(audit).includes('陳志明') || JSON.stringify(audit).includes(SECRET), false);

    // 同一個檔案再上傳 → 重複
    const dup = await ctx.up(['id-again.jpg', SECRET]);
    assert.equal(dup.body.documents[0].duplicate, true);
  } finally { await ctx.stop(); }
});

test('vendor passbook files into that vendor folder and updates encrypted remit', async () => {
  const ACCOUNT = '998877665544';
  const ctx = await start({
    answers: {
      'vendor-bank.jpg': {docType: '存摺', personName: '永福化工股份有限公司', counterpartyName: '永福化工股份有限公司', confidence: 0.9},
      'maybe-staff.jpg': {docType: '存摺', personName: '陳志明', confidence: 0.9},
    },
    extract: async ({category}) => (category === 'bank' ? {bankCode: '812', branch: '信義分行', account: ACCOUNT, accountName: '永福化工股份有限公司', warnings: []} : {}),
  });
  try {
    assert.equal((await ctx.api(`/api/finance/orgs/${VENDOR}/remit`, 'PUT', {payTerms: '月結', bank: '舊銀行'})).status, 200);
    const up = await ctx.up(['vendor-bank.jpg', 'vendor-passbook-bytes']);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const doc = up.body.documents[0];
    assert.equal(doc.fields.party, 'vendor');
    assert.equal(doc.fields.orgId, VENDOR);
    assert.equal(doc.fields.accountMasked, '••••5544');
    assert.equal(JSON.stringify(doc).includes(ACCOUNT), false);
    const ok = await ctx.api(`/api/inbox/${doc.id}/confirm`, 'POST', {docType: '存摺', party: 'vendor', orgId: VENDOR, accountName: '永福化工股份有限公司'});
    assert.equal(ok.status, 200, await ok.clone().text());
    const done = await ok.json();
    assert.equal(done.result.type, 'vendor-bank');
    assert.equal(done.result.remitUpdated, true);
    assert.match(done.result.storedPath, new RegExp(`廠商/${VENDOR}_永福化工/`));
    const files = (await walk(ctx.share)).filter((p) => p.includes('永福化工'));
    assert.equal(files.length, 1);
    assert.equal(await readFile(files[0], 'utf8'), 'vendor-passbook-bytes');
    assert.equal((await walk(process.env.NAS_BANK_PATH)).length, 0);
    const masked = await (await ctx.api(`/api/finance/orgs/${VENDOR}/remit`)).json();
    assert.equal(masked.account, '');
    assert.equal(masked.accountMasked, '••••5544');
    assert.equal(masked.bank, '812');
    assert.equal(masked.branch, '信義分行');
    assert.equal(masked.accountName, '永福化工股份有限公司');
    assert.equal(masked.payTerms, '月結');
    const full = await (await ctx.api(`/api/finance/orgs/${VENDOR}/remit?reveal=1`)).json();
    assert.equal(full.account, ACCOUNT);
    const stored = (await ctx.pool.query('SELECT account_enc FROM fin_org_remit WHERE org_id=$1', [VENDOR])).rows[0];
    assert.notEqual(stored.account_enc, ACCOUNT);
    assert.equal(decryptSecret(stored.account_enc), ACCOUNT);
    const listed = await (await ctx.api(`/api/directory/vendors/${VENDOR}/documents`)).json();
    assert.ok(listed.files.some((f) => f.name === 'vendor-bank.jpg'));
    const audit = await (await ctx.api('/api/inbox/audit')).json();
    assert.equal(JSON.stringify(audit).includes(ACCOUNT), false);

    const mixed = await ctx.up(['maybe-staff.jpg', 'staff-bytes']);
    const mixedDoc = mixed.body.documents[0];
    assert.equal(mixedDoc.fields.party, null);
    assert.equal(mixedDoc.fields.partyAmbiguous, true);
    assert.equal(mixedDoc.fields.suggestedEmployeeId, 'EMP-014');
    assert.equal(mixedDoc.fields.suggestedOrgId, VENDOR);
    const asEmployee = await ctx.api(`/api/inbox/${mixedDoc.id}/confirm`, 'POST', {docType: '存摺', party: 'employee', employeeId: 'EMP-014'});
    assert.equal(asEmployee.status, 200, await asEmployee.clone().text());
    const empFiled = await asEmployee.json();
    assert.equal(empFiled.result.category, 'bank');
    assert.equal(empFiled.result.employeeId, 'EMP-014');
    const bankFiles = await walk(process.env.NAS_BANK_PATH);
    assert.equal(bankFiles.length, 1);
    assert.match(path.basename(bankFiles[0]), /^EMP-014_陳志明_存摺_/);
  } finally { await ctx.stop(); }
});

test('without HR_PII_KEY personal documents are refused and nothing is stored', async () => {
  const ctx = await start({piiKey: null, answers: {'id.jpg': {docType: '身分證', personName: '陳志明'}}});
  try {
    const r = await ctx.up(['id.jpg', SECRET]);
    assert.equal(r.status, 503);
    assert.match(r.body.error, /HR_PII_KEY/);
    assert.equal((await walk(ctx.share)).length, 0);
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM fin_documents')).rows[0].n, 0);
  } finally { await ctx.stop(); }
});

test('business cards: exact match auto-files into the org 名片 folder and adds the contact; unknown company asks', async () => {
  const ctx = await start({answers: {
    'card1.jpg': {docType: '名片', counterpartyName: '永福化工', counterpartyTaxId: '24681357', contactName: '張三', contactTitle: '業務經理', contactPhones: ['0912-345-678'], contactEmail: 'zhang@yf.tw', contactAddress: '高雄市仁武區工業路88號', cardKeywords: ['雙氧水', '工業用鹼片', '漂白助劑'], description: '專營工業洗劑、雙氧水與漂白助劑'},
    'card2.jpg': {docType: '名片', counterpartyName: '新開的餐廳', contactName: '李四', contactTitle: '店長', contactPhones: ['02-2222-3333'], contactAddress: '台北市中山區南京東路10號', cardKeywords: ['法式料理', '桌巾送洗'], description: '法式料理私廚'},
    'card3.jpg': {docType: '名片', counterpartyName: '永福化工', contactName: '王五', confidence: 0.6},
    'card4.jpg': {docType: '名片', counterpartyName: '宏達鍋爐機電行', counterpartyTaxId: '87654321', contactName: '陳師傅', contactTitle: '技師', contactPhones: ['0933-111-222', '07-333-4444'], contactEmail: 'boiler@hd.tw', contactAddress: '高雄市三民區建工路100號', cardKeywords: ['蒸汽鍋爐維修', '熱交換器', '管路焊接'], description: '專業蒸汽鍋爐維修保養、熱交換器清洗'},
    'card5.jpg': {docType: '名片', counterpartyName: '宏達鍋爐機電行有限公司', counterpartyTaxId: '87654321', contactName: '林小姐', contactTitle: '會計', contactPhones: ['07-333-4445'], cardKeywords: ['鍋爐零件']},
  }});
  try {
    const r = await ctx.up(['card1.jpg', 'c1'], ['card2.jpg', 'c2'], ['card3.jpg', 'c3'], ['card4.jpg', 'c4']);
    const [c1, c2, c3, c4] = r.body.documents;
    assert.equal(c1.status, 'filed', JSON.stringify(c1.questions));
    assert.match(c1.storedPath, new RegExp(`^廠商/${VENDOR}_永福化工/名片/.+_張三\\.jpg$`));
    const st = await (await ctx.api('/api/state')).json();
    const yf = st.organizations.find((o) => o.id === VENDOR);
    assert.equal(yf.contact, '張三（業務經理） 0912-345-678 zhang@yf.tw 高雄市仁武區工業路88號');
    assert.deepEqual(yf.keywords, ['雙氧水', '工業用鹼片', '漂白助劑']);
    assert.match(yf.memo, /專營工業洗劑/);
    assert.match(yf.memo, /24681357/);
    // 名片關鍵字可透過搜尋找到既有廠商
    const yfHits = searchOrganizations(st, '雙氧水');
    assert.equal(yfHits[0]?.org.id, VENDOR);
    assert.equal(yfHits[0]?.matchType, 'keyword');

    assert.equal(c2.status, 'needs_review');
    assert.ok(c2.questions.some((q) => q.includes('名錄裡找不到')));
    assert.equal(c2.fields.suggestedKind, '餐廳');
    assert.deepEqual(c2.fields.keywords, ['法式料理', '桌巾送洗']);
    assert.equal(c3.status, 'needs_review', 'low confidence asks');

    // 新公司：直接按確認（即使未手動覆寫 newOrg，也會用名片辨識出的店家名稱與分類建立店家並帶入關鍵字）
    const done = await (await ctx.api(`/api/inbox/${c2.id}/confirm`, 'POST', {docType: '名片', newOrg: {name: '新開的餐廳', kind: '餐廳'}, contact: {name: '李四', title: '店長', phones: ['02-2222-3333'], address: '台北市中山區南京東路10號'}})).json();
    assert.equal(done.document.status, 'filed');
    assert.equal(done.result.newOrg, true);
    assert.equal(done.result.keywordsAdded, true);
    assert.match(done.document.storedPath, /^客戶\/[0-9a-f-]{36}_新開的餐廳\/名片\//);
    const st2 = await (await ctx.api('/api/state')).json();
    const newRest = st2.organizations.find((o) => o.name === '新開的餐廳');
    assert.equal(newRest.contact, '李四（店長） 02-2222-3333 台北市中山區南京東路10號');
    assert.equal(newRest.role, '店長');
    assert.deepEqual(newRest.keywords, ['法式料理', '桌巾送洗']);
    assert.equal(searchOrganizations(st2, '法式料理')[0]?.org.id, newRest.id);

    // 另一張未知店家名片（c4）：不傳 newOrg 也能直接依名片辨識欄位自動建立店家、儲存關鍵字並歸檔
    assert.equal(c4.status, 'needs_review');
    assert.equal(c4.fields.suggestedName, '宏達鍋爐機電行');
    assert.equal(c4.fields.suggestedKind, '設備商');
    assert.deepEqual(c4.fields.keywords, ['蒸汽鍋爐維修', '熱交換器', '管路焊接']);
    const done4 = await (await ctx.api(`/api/inbox/${c4.id}/confirm`, 'POST', {docType: '名片'})).json();
    assert.equal(done4.document.status, 'filed');
    assert.equal(done4.result.orgName, '宏達鍋爐機電行');
    assert.equal(done4.result.newOrg, true);
    assert.match(done4.document.storedPath, /^廠商\/[0-9a-f-]{36}_宏達鍋爐機電行\/名片\//);
    const st3 = await (await ctx.api('/api/state')).json();
    const boiler = st3.organizations.find((o) => o.name === '宏達鍋爐機電行');
    assert.ok(boiler);
    assert.equal(boiler.kind, '設備商');
    assert.deepEqual(boiler.keywords, ['蒸汽鍋爐維修', '熱交換器', '管路焊接']);
    assert.match(boiler.contact, /陳師傅（技師）/);
    assert.match(boiler.contact, /0933-111-222/);
    assert.match(boiler.contact, /高雄市三民區建工路100號/);
    assert.match(boiler.memo, /87654321/);

    // 用名片上的關鍵字、聯絡人、電話、地址、統編都能搜尋到這家新店家，且 AI 查詢也能定位到該店家
    for (const kw of ['蒸汽鍋爐維修', '熱交換器', '管路焊接', '陳師傅', '0933-111-222', '建工路100號', '87654321']) {
      const hits = searchOrganizations(st3, kw);
      assert.equal(hits[0]?.org.id, boiler.id, `expected searching "${kw}" to find 宏達鍋爐機電行`);
    }
    assert.equal(resolveOrganization(null, st3.organizations, '請問熱交換器廠商是誰', st3)?.id, boiler.id);
    const ev = retrieve(st3, {keywords: ['蒸汽鍋爐維修'], orgIds: []}, '蒸汽鍋爐維修找哪家');
    assert.equal(ev.organizations[0]?.id, boiler.id);

    // 同統編／同店家的第二張名片（c5）上傳時，因為已學到規則與建立店家，能直接匹配既有店家自動歸檔、不重複建檔，並把新關鍵字補進去
    const r5 = await ctx.up(['card5.jpg', 'c5']);
    const [c5] = r5.body.documents;
    assert.equal(c5.status, 'filed');
    assert.equal(c5.fields.orgId, boiler.id);
    const st4 = await (await ctx.api('/api/state')).json();
    assert.equal(st4.organizations.filter((o) => o.name.includes('宏達鍋爐')).length, 1, 'should not create duplicate organization');
    const boilerAfter = st4.organizations.find((o) => o.id === boiler.id);
    assert.ok(boilerAfter.keywords.includes('鍋爐零件'));
    assert.match(boilerAfter.contact, /林小姐（會計）/);
    assert.equal(searchOrganizations(st4, '鍋爐零件')[0]?.org.id, boiler.id);

    // 待確認的暫存檔已搬走
    assert.equal((await walk(path.join(ctx.share, '財務收件匣', '待確認'))).length, 1, 'only card3 left in staging');
  } finally { await ctx.stop(); }
});

test('resignation: shows the sheet value, guards overwrite, writes 實際最後在職日 to an injected fake sheet only', async () => {
  const values = [['員工編號', '員工姓名', '到職日', '實際最後在職日'], ['EMP-014', '陳志明', '2022/05/20', '2026/10/31'], ['EMP-001', '林美玲', '2020/01/01', '']];
  const updates = [];
  const sheet = (hr) => createResignationSheet({hr, env: {HR_SHEET_WRITE: 'on'}, loadTabs: async () => ({員工資料: values}), update: async (a) => { updates.push(a); }});
  const ctx = await start({sheet, answers: {
    'quit.pdf': {docType: '離職單', personName: '陳志明', departureDate: '2026-11-15'},
    'quit2.pdf': {docType: '離職單', personName: '林美玲', departureDate: '115/11/20'},
  }});
  try {
    const r = await ctx.up(['quit.pdf', 'q1'], ['quit2.pdf', 'q2']);
    const [q1, q2] = r.body.documents;
    assert.equal(q1.status, 'needs_review');
    assert.equal(q1.fields.departureDate, '2026-11-15');
    assert.equal(q2.fields.departureDate, '2026-11-20');
    const pv = await (await ctx.api(`/api/inbox/${q1.id}/resignation-preview?employeeId=EMP-014`)).json();
    assert.equal(pv.sheet.current, '2026-10-31');
    assert.equal(pv.sheet.cell, 'D2');
    const conflict = await ctx.api(`/api/inbox/${q1.id}/confirm`, 'POST', {docType: '離職單', employeeId: 'EMP-014', departureDate: '2026-11-15'});
    assert.equal(conflict.status, 409);
    assert.match((await conflict.json()).error, /覆蓋/);
    assert.equal(updates.length, 0);
    const ok = await (await ctx.api(`/api/inbox/${q1.id}/confirm`, 'POST', {docType: '離職單', employeeId: 'EMP-014', departureDate: '2026-11-15', overwriteSheet: true})).json();
    assert.equal(ok.document.status, 'filed');
    assert.equal(ok.result.sheet.written, true);
    assert.deepEqual(updates[0], {spreadsheetId: updates[0].spreadsheetId, tab: '員工資料', cell: 'D2', value: '2026/11/15'});
    assert.match(ok.document.storedPath, /^員工\/EMP-014_陳志明\/離職單\/2026-11-15_離職單\.pdf$/);
    const emp = await ctx.hr.getEmployee('EMP-014');
    assert.equal(emp.departureDate, '2026-11-15');
    // 試算表空白 → 直接寫
    const ok2 = await (await ctx.api(`/api/inbox/${q2.id}/confirm`, 'POST', {docType: '離職單', employeeId: 'EMP-001', departureDate: '2026-11-20'})).json();
    assert.equal(ok2.result.sheet.written, true);
    assert.equal(updates[1].cell, 'D3');
  } finally { await ctx.stop(); }
});

test('resignation with HR_SHEET_WRITE off still files the document and flags the date as not written', async () => {
  const sheet = (hr) => createResignationSheet({hr, env: {HR_SHEET_WRITE: 'off'}, loadTabs: async () => { throw new Error('must not read'); }, update: async () => { throw new Error('must not write'); }});
  const ctx = await start({sheet, answers: {'quit.jpg': {docType: '離職單', personName: '陳志明', departureDate: '2026-11-15'}}});
  try {
    const [q] = (await ctx.up(['quit.jpg', 'q'])).body.documents;
    const pv = await (await ctx.api(`/api/inbox/${q.id}/resignation-preview?employeeId=EMP-014`)).json();
    assert.equal(pv.sheet.writeEnabled, false);
    const ok = await (await ctx.api(`/api/inbox/${q.id}/confirm`, 'POST', {docType: '離職單', employeeId: 'EMP-014', departureDate: '2026-11-15'})).json();
    assert.equal(ok.document.status, 'filed');
    assert.equal(ok.result.sheet.written, false);
    assert.match(ok.result.sheet.reason, /HR_SHEET_WRITE/);
    assert.ok(ok.document.questions.some((x) => x.includes('未寫入試算表')));
    assert.equal((await ctx.hr.getEmployee('EMP-014')).departureDate, '2026-11-15');
  } finally { await ctx.stop(); }
});

test('salary file is detected locally (not sent to AI), previewed, imported without overwriting paid rows, original saved per company', async () => {
  const ctx = await start({answers: {}});
  try {
    await ctx.api('/api/hr/salaries', 'POST', {employeeId: 'EMP-001', month: '2026-10', netPay: 38000, remittance: '已匯'});
    const csv = '計算月份,員工編號,員工姓名,實領薪資\n2026-10,EMP-014,陳志明,41000\n2026-10,EMP-001,林美玲,39000\n2026-10,ZZZ,不存在,1000\n';
    const [s] = (await ctx.up(['薪資10月.csv', csv])).body.documents;
    assert.equal(ctx.calls.length, 0, 'salary files never go to the AI');
    assert.equal(s.route, 'salary');
    assert.equal(s.pii, true);
    assert.equal(s.status, 'needs_review');
    assert.equal(s.fields.month, '2026-10');
    const pv = await (await ctx.api(`/api/inbox/${s.id}/salary-preview`)).json();
    assert.equal(pv.summary.new, 1);
    assert.equal(pv.summary.changed, 1);
    assert.equal(pv.summary.unmatched, 1);
    assert.equal(pv.defaultCompany, '百麒');
    const done = await (await ctx.api(`/api/inbox/${s.id}/confirm`, 'POST', {docType: '薪資檔', month: '2026-10', company: '日聖'})).json();
    assert.equal(done.document.status, 'filed');
    assert.equal(done.result.saved, 1);
    assert.equal(done.result.protected, 1, 'already-paid salary with a different amount is not overwritten');
    assert.match(done.document.storedPath, /^薪資表\/日聖\/2026-10_薪資10月\.csv$/);
    const state = await (await ctx.api('/api/hr/state')).json();
    assert.equal(state.salaries.find((x) => x.employeeId === 'EMP-014' && x.month === '2026-10').netPay, 41000);
    assert.equal(state.salaries.find((x) => x.employeeId === 'EMP-001' && x.month === '2026-10').netPay, 38000);
  } finally { await ctx.stop(); }
});

test('finance documents still flow through the inbox; unreadable files are staged encrypted; purge removes old PII', async () => {
  const ctx = await start({answers: {
    'inv.jpg': {docType: '進項發票', counterpartyName: '永福化工', counterpartyTaxId: '12345678', sellerTaxId: '12345678', orgId: VENDOR, invoiceNumber: 'AB12345678', date: '2026-11-05', month: '2026-11', net: 1000, tax: 50, total: 1050, category: '原物料', description: '鹽'},
    'blur.jpg': new Error('boom'),
  }});
  try {
    const [inv, blur] = (await ctx.up(['inv.jpg', 'i'], ['blur.jpg', 'b'])).body.documents;
    assert.equal(inv.status, 'filed', JSON.stringify(inv.questions));
    assert.equal(inv.route, 'finance');
    assert.equal(blur.status, 'error');
    assert.equal(blur.pii, true, 'unknown documents are encrypted until someone looks');
    const list = await (await ctx.api('/api/inbox')).json();
    assert.deepEqual(list.documents.map((d) => d.id), [blur.id]);
    // 舊網址仍可上傳
    const old = await ctx.api('/api/finance/inbox', 'POST', undefined, multipart([['inv.jpg', 'i']]));
    assert.equal((await old.json()).documents[0].duplicate, true);
    // 30 天未確認 → 刪除暫存
    await ctx.pool.query("UPDATE inbox_pii_blobs SET created_at = now() - interval '31 days'");
    const n = await new InboxStore(ctx.pool).purgeExpired(30);
    assert.equal(n, 1);
    const row = (await ctx.pool.query('SELECT status FROM fin_documents WHERE id=$1', [blur.id])).rows[0];
    assert.equal(row.status, 'purged');
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM inbox_pii_blobs')).rows[0].n, 0);
    assert.equal((await ctx.api(`/api/inbox/${blur.id}/file`)).status, 410);
  } finally { await ctx.stop(); }
});

test('restaurant folder links move from 廠商 to 客人 without touching files; primary folders untouched; idempotent', async () => {
  const {db, pool} = openPglite();
  try {
    const store = new Store(pool);
    await store.init('admin1', 'abcdefghijklmnop');
    const st = await store.read();
    const base = {mark: 'x', en: 'X', contact: '—', role: '—', manager: '—', contract: '—', memo: '', prices: []};
    await store.save(st.revision, {...st, organizations: [...st.organizations, {...base, id: REST, name: '鼎王', kind: '餐廳'}, {...base, id: VENDOR, name: '永福化工', kind: '原料商'}]}, 'admin1');
    await store.saveDirectoryFolder('vendors', REST, '合約書、報價單/餐廳/鼎王', {role: 'linked', source: 'auto'});
    await store.saveDirectoryFolder('vendors', REST, '廠商/' + REST + '_鼎王', {role: 'primary', source: 'system'});
    await store.saveDirectoryFolder('vendors', VENDOR, '合約書、報價單/永福', {role: 'linked', source: 'auto'});
    const moved = await syncLinkedFolderKinds(store);
    assert.deepEqual(moved.map((m) => [m.from, m.to, m.relativePath]), [['vendors', 'clients', '合約書、報價單/餐廳/鼎王']]);
    assert.deepEqual((await store.directoryFolders('clients', REST)).map((r) => [r.relative_path, r.role, r.source]), [['合約書、報價單/餐廳/鼎王', 'linked', 'auto']]);
    assert.deepEqual((await store.directoryFolders('vendors', REST)).map((r) => r.role), ['primary'], 'primary rows are left alone');
    assert.equal((await store.directoryFolders('vendors', VENDOR)).length, 1);
    assert.equal((await syncLinkedFolderKinds(store)).length, 0, 'second run changes nothing');
  } finally { await db.close(); }
});

test('高廬 kind fix: 飯店 → 餐廳 once, by exact id and name, only if still 飯店', async () => {
  const {db, pool} = openPglite();
  try {
    const store = new Store(pool);
    await store.init('admin1', 'abcdefghijklmnop');
    const st = await store.read();
    const base = {mark: 'x', en: 'X', contact: '—', role: '—', manager: '—', contract: '—', memo: '', prices: []};
    const G = ORG_KIND_FIXES[0].id;
    const OTHER = 'aaaaaaaa-bbbb-4ccc-8ddd-000000000099';
    await store.save(st.revision, {...st, organizations: [...st.organizations, {...base, id: G, name: '高廬', kind: '飯店'}, {...base, id: OTHER, name: '高廬', kind: '飯店'}]}, 'admin1');
    await store.saveDirectoryFolder('clients', G, '合約書、報價單/餐廳/高廬', {role: 'linked', source: 'auto'});
    const logs = [];
    const changed = await applyOrgKindFixes(store, {log: (m) => logs.push(m)});
    assert.deepEqual(changed, [{id: G, name: '高廬', from: '飯店', to: '餐廳'}]);
    assert.match(logs[0], /高廬 飯店→餐廳（未搬動任何檔案）/);
    const after = await store.read();
    assert.equal(after.organizations.find((o) => o.id === G).kind, '餐廳');
    assert.equal(after.organizations.find((o) => o.id === OTHER).kind, '飯店', 'same name but different id is untouched');
    assert.equal(orgDirectoryKind(after.organizations.find((o) => o.id === G)), 'clients', 'still a customer');
    assert.equal((await syncLinkedFolderKinds(store)).length, 0, 'folder links stay under 客人');
    assert.deepEqual((await applyOrgKindFixes(store)), [], 'second run changes nothing');
    // 已被手動改成別的種類就不動
    const cur = await store.read();
    await store.save(cur.revision, {...cur, organizations: cur.organizations.map((o) => o.id === G ? {...o, kind: '飯店'} : o)}, 'admin1');
    assert.equal((await applyOrgKindFixes(store, {fixes: [{...ORG_KIND_FIXES[0], from: '其他'}]})).length, 0);
  } finally { await db.close(); }
});
