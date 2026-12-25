import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {mkdtemp, rm, writeFile, readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../backend/store.mjs';
import {HrStore} from '../backend/hr-store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {prepareDocFolders} from '../scripts/seed-hr.mjs';
import {scanFolders, suggestEmployeesForDoc} from '../backend/hr-docs.mjs';
import {batchScanDocuments} from '../backend/hr-ocr.mjs';
import {readdir, utimes} from 'node:fs/promises';

delete process.env.GOOGLE_SA_JSON; delete process.env.GOOGLE_SA_JSON_B64; delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.HR_SHEET_WRITE = 'off';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';

async function start(opts = {}) {
  const docRoot = await mkdtemp(path.join(os.tmpdir(), 'hr-scan-'));
  await prepareDocFolders(docRoot);
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const hr = new HrStore(pool);
  await hr.ensure();
  const server = http.createServer(createHandler({
    store, hr,
    config: {origin, secure: false, key: opts.geminiKey || '', model: 'model'},
    extract: opts.extract || null,
    htmlPath: path.join(root, 'index.html'),
    publicDir: path.join(root, 'public'),
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  let cookie = '', csrf = '';
  async function api(p, method = 'GET', body) {
    const headers = {Origin: origin, Cookie: cookie, 'x-csrf-token': csrf};
    const payload = body !== undefined
      ? {headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body)}
      : {headers};
    return fetch(url + p, {method, ...payload});
  }
  const login = await api('/api/login', 'POST', {username: 'admin1', password: 'abcdefghijklmnop'});
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;
  return {url, api, db, server, hr, cookie, csrf, docRoot};
}

async function stop(ctx) {
  await new Promise((r) => ctx.server.close(r));
  await ctx.db.close();
  await rm(ctx.docRoot, {recursive: true, force: true});
}

test('old filenames pair only when exactly one employee name or id matches', () => {
  const employees = [
    {id: 'F114', name: '王小明'},
    {id: 'W002', name: '王小明華'},
    {id: 'O001', name: '陳美玲'},
    {id: 'W113', name: '陳美玲'},
  ];
  const unique = suggestEmployeesForDoc('王小明華-身分證.jpg', '王小明華-身分證.jpg', employees);
  assert.equal(unique.employeeId, 'W002');
  const shorter = suggestEmployeesForDoc('存摺/王小明.jpg', '王小明.jpg', employees);
  assert.equal(shorter.employeeId, 'F114');
  const amb = suggestEmployeesForDoc('陳美玲存摺.jpg', '陳美玲存摺.jpg', employees);
  assert.equal(amb.employeeId, null);
  assert.equal(amb.suggestions.length, 2);
  const byId = suggestEmployeesForDoc('F114-old.jpg', 'F114-old.jpg', employees);
  assert.equal(byId.employeeId, 'F114');
  const none = suggestEmployeesForDoc('JOHN SMITH.jpg', 'JOHN SMITH.jpg', employees);
  assert.equal(none.employeeId, null);
  assert.equal(none.suggestions.length, 0);
});

test('folder scan pairs unique old names, keeps existing bindings, and reports unmatched files', async () => {
  const ctx = await start();
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'F114', name: '林佳蓉', department: '摺疊', job: '作業員', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'W002', name: '黃志偉', department: '洗滌', job: '洗滌人員', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'O001', name: '黃志偉', department: '辦公室', job: '行政', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    const identity = process.env.NAS_IDENTITY_PATH;
    const bank = process.env.NAS_BANK_PATH;
    await writeFile(path.join(identity, '林佳蓉-正.jpg'), Buffer.from('id-unique'));
    await writeFile(path.join(identity, '黃志偉.jpg'), Buffer.from('id-amb'));
    await writeFile(path.join(bank, 'JOHN.jpg'), Buffer.from('bank-none'));
    await writeFile(path.join(identity, 'F114_林佳蓉_身分證_20260501T100000_aabbccddeeff.jpg'), Buffer.from('managed'));
    await ctx.hr.insertDocument({
      id: 'D-keep', category: 'identity', relativePath: 'already-bound.jpg', filename: 'already-bound.jpg',
      size: 4, mtime: Date.now(), available: true, employeeId: 'W002', suggestions: [],
    }, null);
    await writeFile(path.join(identity, 'already-bound.jpg'), Buffer.from('keep'));

    const scan = await (await ctx.api('/api/hr/documents/scan', 'POST', {})).json();
    assert.ok(scan.count >= 5);
    assert.ok(scan.paired >= 2);
    assert.ok(scan.unmatched >= 2);
    assert.equal(typeof scan.pendingOcr, 'number');

    const state = await (await ctx.api('/api/hr/state?view=staff')).json();
    const unique = state.documents.find((d) => d.filename === '林佳蓉-正.jpg');
    const amb = state.documents.find((d) => d.filename === '黃志偉.jpg');
    const none = state.documents.find((d) => d.filename === 'JOHN.jpg');
    const managed = state.documents.find((d) => d.filename.startsWith('F114_林佳蓉_身分證_'));
    const kept = state.documents.find((d) => d.id === 'D-keep');
    assert.equal(unique.employeeId, 'F114');
    assert.equal(amb.employeeId, null);
    assert.equal(amb.suggestions.length, 2);
    assert.equal(none.employeeId, null);
    assert.equal(managed.employeeId, 'F114');
    assert.equal(kept.employeeId, 'W002');
    assert.ok(state.settings.lastScan.count >= 5);

    const bind = await ctx.api('/api/hr/documents/' + encodeURIComponent(amb.id), 'PATCH', {employeeId: 'W002'});
    assert.equal(bind.status, 200);
    const after = await (await ctx.api('/api/hr/state?view=staff')).json();
    assert.equal(after.documents.find((d) => d.id === amb.id).employeeId, 'W002');
  } finally {
    await stop(ctx);
  }
});

test('concurrent folder scan is rejected while another scan is running', async () => {
  const ctx = await start();
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'F139', name: '蔡宜庭', department: '摺疊', job: '作業員', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    const employees = (await ctx.hr.state()).employees;
    const first = scanFolders(ctx.hr, employees);
    const second = scanFolders(ctx.hr, employees);
    const settled = await Promise.allSettled([first, second]);
    const rejected = settled.filter((s) => s.status === 'rejected');
    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.status, 409);
    assert.match(rejected[0].reason.message, /正在掃描或辨識/);
  } finally {
    await stop(ctx);
  }
});

test('batch OCR reads identity files from the sibling 在職 folder and records skip reasons', async () => {
  const ctx = await start({
    extract: async ({filename}) => ({name: '測試', nationalId: 'A123456789', birthDate: '1990-01-02', warnings: [], filename}),
  });
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'F114', name: '林佳蓉', department: '摺疊', job: '作業員', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    const identityDir = process.env.NAS_IDENTITY_PATH;
    const licenseDir = process.env.NAS_LICENSE_PATH;
    const left = process.env.NAS_IDENTITY_LEFT_PATH;
    await writeFile(path.join(licenseDir, '林佳蓉-側.jpg'), Buffer.from('id-in-license'));
    await writeFile(path.join(identityDir, '林佳蓉.docx'), Buffer.from('not-an-image'));
    await writeFile(path.join(left, '離職樣本.jpg'), Buffer.from('left-bytes'));
    await ctx.hr.insertDocument({
      id: 'D-cross-id', category: 'identity', relativePath: '林佳蓉-側.jpg', filename: '林佳蓉-側.jpg',
      size: 13, mtime: Date.now(), available: false, employeeId: 'F114', suggestions: [],
    }, null);
    await ctx.hr.insertDocument({
      id: 'D-docx', category: 'identity', relativePath: '林佳蓉.docx', filename: '林佳蓉.docx',
      size: 12, mtime: Date.now(), available: true, employeeId: 'F114', suggestions: [],
    }, null);
    await ctx.hr.insertDocument({
      id: 'D-left', category: 'identity', relativePath: '離職樣本.jpg', filename: '離職樣本.jpg',
      size: 10, mtime: Date.now(), available: false, employeeId: 'F114', suggestions: [],
    }, null);

    const result = await batchScanDocuments({
      hr: ctx.hr,
      config: {key: 'test-key', model: 'model'},
      extract: async () => ({name: '林佳蓉', nationalId: 'A123456789', birthDate: '1990-01-02', warnings: []}),
      actor: 'test',
      categories: ['identity'],
    });
    assert.equal(result.ok, true);
    const reviews = (await ctx.hr.state()).ocrReviews || [];
    assert.ok(reviews.some((r) => r.documentId === 'D-cross-id' && r.status === 'pending'));
    assert.equal(reviews.filter((r) => r.documentId === 'D-docx' || r.documentId === 'D-left').length, 0);
    assert.ok((result.skips || []).some((s) => s.file === '林佳蓉.docx' && s.reason === 'unsupported-type'));
    assert.ok((result.skips || []).some((s) => s.file === '離職樣本.jpg' && s.reason === 'left-job-folder'));
    const saved = (await ctx.hr.state()).settings.lastOcrBatch;
    assert.ok(saved.skips.some((s) => s.reason === 'unsupported-type'));
    assert.ok(!JSON.stringify(saved).includes('A123456789'));
  } finally {
    await stop(ctx);
  }
});

test('unlinked OCR reviews can be assigned, confirmed, or dismissed from the employee list APIs', async () => {
  const prev = process.env.HR_PII_KEY;
  process.env.HR_PII_KEY = 'ab'.repeat(32);
  const ctx = await start();
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'W113', name: '吳佩珊', department: '洗滌', job: '洗滌人員', employmentType: '正職', arrivalDate: '2024-01-01',
    });
    await ctx.hr.insertDocument({
      id: 'D-unlinked', category: 'bank', relativePath: 'passbook.jpg', filename: 'passbook.jpg',
      size: 8, mtime: Date.now(), available: true, suggestions: [{employeeId: 'W113', name: '吳佩珊'}],
    }, null);
    const review = await ctx.hr.insertOcrReview({
      documentId: 'D-unlinked', category: 'bank', status: 'pending',
      extracted: {bankCode: '004', branch: '測試分行', account: '123456789012', accountName: '吳佩珊', warnings: []},
    }, 'test');
    const staff = await (await ctx.api('/api/hr/state?view=staff')).json();
    const pending = staff.ocrReviews.find((r) => r.id === review.id);
    assert.equal(pending.employeeId, null);
    assert.equal(staff.documents.find((d) => d.id === 'D-unlinked').employeeId, null);

    const assigned = await (await ctx.api('/api/hr/ocr-reviews/' + review.id + '/assign', 'POST', {employeeId: 'W113'})).json();
    assert.equal(assigned.employeeId, 'W113');
    const confirmed = await ctx.api('/api/hr/ocr-reviews/' + review.id + '/confirm', 'POST', {
      bankCode: '004', branch: '測試分行', account: '123456789012', accountName: '吳佩珊',
    });
    assert.equal(confirmed.status, 200);

    const other = await ctx.hr.insertOcrReview({
      documentId: 'D-unlinked', category: 'identity', status: 'pending',
      extracted: {name: '吳佩珊', nationalId: 'A123456789', birthDate: '1991-02-03', warnings: []},
    }, 'test');
    const dismissed = await ctx.api('/api/hr/ocr-reviews/' + other.id + '/dismiss', 'POST', {});
    assert.equal(dismissed.status, 200);
  } finally {
    if (prev == null) delete process.env.HR_PII_KEY;
    else process.env.HR_PII_KEY = prev;
    await stop(ctx);
  }
});

test('employee page keeps scan controls, unmatched pairing, and longer NAS timeouts', async () => {
  const js = await readFile(new URL('../public/hr-app.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../public/hr.css', import.meta.url), 'utf8');
  assert.match(js, /待辨識確認員工（/);
  assert.match(js, /staffView === 'docs' \? unmatchedSectionHtml\(\)/);
  assert.match(js, /if \(!staffView\) return '';/);
  assert.doesNotMatch(js, /pill warn">待確認辨識/);
  assert.doesNotMatch(js, /data-unmatched-ocr=/);
  assert.match(js, /scanBusy/);
  assert.match(js, /data-act="scan"/);
  assert.match(js, /正在掃描或辨識文件/);
  assert.match(js, /新配對/);
  assert.match(js, /尚未設定 Gemini，無法批次辨識/);
  assert.match(js, /refresh\(\{view: 'staff'\}\)/);
  assert.match(html, /\/documents\/scan'\)\?180000/);
  assert.match(html, /\/ocr\/batch'\)\?1200000/);
  assert.match(css, /unmatched-card/);
  assert.match(css, /max-width:760px/);
});

test('a resume uploaded to an existing employee can be confirmed into that employee', async () => {
  const prev = process.env.HR_PII_KEY;
  process.env.HR_PII_KEY = 'ab'.repeat(32);
  const ctx = await start();
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'W113', name: '吳佩珊', department: '洗滌', job: '洗滌人員', employmentType: '正職', arrivalDate: '2020-01-01', phone: '0911000111',
    });
    await ctx.hr.insertDocument({
      id: 'D-resume', category: 'resume', relativePath: 'r.pdf', filename: 'r.pdf', size: 8, mtime: 1000, available: true, employeeId: 'W113', suggestions: [],
    }, null);
    const experience = '洗衣廠作業員'.repeat(60);
    const extracted = {name: '吳佩珊', phone: '0922000222', birthDate: '1991-02-03', nationalId: 'A123456789', address: '高雄市', education: '高雄科技大學 企管系', experience, warnings: []};
    const review = await ctx.hr.insertOcrReview({documentId: 'D-resume', employeeId: 'W113', category: 'resume', extracted}, 'test');
    const res = await ctx.api('/api/hr/ocr-reviews/' + review.id + '/confirm', 'POST', extracted);
    assert.equal(res.status, 200, await res.clone().text());
    const emp = await ctx.hr.getEmployee('W113');
    assert.equal(emp.education, '高雄科技大學 企管系');
    assert.equal(emp.experience, experience);
    assert.equal(emp.address, '高雄市');
    assert.equal(emp.phone, '0911000111', 'an existing phone is kept');
    assert.equal(emp.job, '洗滌人員');
    assert.equal((await ctx.hr.getEmployeePii('W113')).birthDate, '1991-02-03');
  } finally {
    if (prev == null) delete process.env.HR_PII_KEY;
    else process.env.HR_PII_KEY = prev;
    await stop(ctx);
  }
});

test('batch OCR reads a file again only after it was replaced under the same name', async () => {
  const ctx = await start();
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'F114', name: '林佳蓉', department: '摺疊', job: '作業員', employmentType: '正職', arrivalDate: '2020-01-01',
    });
    const file = path.join(process.env.NAS_IDENTITY_PATH, '林佳蓉.jpg');
    await writeFile(file, Buffer.from('old-photo'));
    let name = '第一次';
    const run = () => batchScanDocuments({
      hr: ctx.hr, config: {key: 'test-key', model: 'model'}, actor: 'test', categories: ['identity'],
      extract: async () => ({name, nationalId: '', birthDate: '1990-01-02', warnings: []}),
    });
    assert.equal((await run()).pending, 1);
    assert.equal((await run()).pending, 0, 'an unchanged file is not read twice');
    name = '第二次';
    await writeFile(file, Buffer.from('new-photo-bytes'));
    await utimes(file, new Date(), new Date(Date.now() + 5000));
    assert.equal((await run()).pending, 1);
    const pending = (await ctx.hr.state()).ocrReviews.filter((r) => r.status === 'pending');
    assert.equal(pending.length, 1, 'the newer reading replaces the old one');
    assert.equal(pending[0].extracted.name, '第二次');
  } finally {
    await stop(ctx);
  }
});

test('an unconfirmed result keeps edits, and a stored file can be read again', async () => {
  const prev = process.env.HR_PII_KEY;
  process.env.HR_PII_KEY = 'ab'.repeat(32);
  let education = '第一次';
  let fail = false;
  const ctx = await start({extract: async () => {
    if (fail) throw new Error('down');
    return {name: '吳佩珊', phone: '', birthDate: '', nationalId: 'A123456789', address: '', education, experience: '', desiredPosition: '', warnings: []};
  }});
  try {
    await ctx.api('/api/hr/employees', 'POST', {
      id: 'W113', name: '吳佩珊', department: '洗滌', job: '洗滌人員', employmentType: '正職', arrivalDate: '2020-01-01',
    });
    await writeFile(path.join(process.env.NAS_RESUME_PATH, 'r.pdf'), Buffer.from('resume'));
    await ctx.hr.insertDocument({
      id: 'D-r', category: 'resume', relativePath: 'r.pdf', filename: 'r.pdf', size: 6, mtime: 1000, available: true, employeeId: 'W113', suggestions: [],
    }, null);
    const read = () => ctx.api('/api/hr/documents/D-r/ocr', 'POST', {});
    const pending = async () => (await (await ctx.api('/api/hr/state?view=profile&id=W113')).json()).ocrReviews.filter((r) => r.status === 'pending');

    const first = await read();
    assert.equal(first.status, 200, await first.clone().text());
    const {id} = await first.json();
    const patch = await ctx.api('/api/hr/ocr-reviews/' + id, 'PATCH', {education: '手動改過', nationalId: 'B123456780', status: 'confirmed'});
    assert.equal(patch.status, 200, await patch.clone().text());
    let rows = await pending();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].extracted.education, '手動改過');
    assert.equal(rows[0].extracted.nationalId, 'B123456780');
    assert.equal((await ctx.hr.getEmployee('W113')).education || '', '', 'a draft is not written to the employee');
    const raw = await ctx.db.query('SELECT extracted FROM hr_ocr_reviews WHERE id=$1', [id]);
    assert.ok(!JSON.stringify(raw.rows).includes('B123456780'), 'the draft id number is stored encrypted');

    fail = true;
    assert.equal((await read()).status, 502);
    assert.equal((await pending())[0].extracted.education, '手動改過', 'a failed reading keeps the earlier result');
    fail = false;
    education = '第二次';
    assert.equal((await read()).status, 200);
    rows = await pending();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].extracted.education, '第二次');
    assert.equal((await ctx.api('/api/hr/ocr-reviews/' + id, 'PATCH', {education: 'x'})).status, 400, 'a replaced result cannot be edited');
  } finally {
    if (prev == null) delete process.env.HR_PII_KEY;
    else process.env.HR_PII_KEY = prev;
    await stop(ctx);
  }
});

test('recognized values stay out of the employee list and show only on that employee', async () => {
  const ctx = await start();
  try {
    for (const [id, name] of [['W113', '吳佩珊'], ['F114', '林佳蓉']]) {
      await ctx.api('/api/hr/employees', 'POST', {id, name, department: '洗滌', job: '洗滌人員', employmentType: '正職', arrivalDate: '2020-01-01'});
    }
    await ctx.hr.insertDocument({
      id: 'D-late', category: 'bank', relativePath: 'p.jpg', filename: 'p.jpg', size: 8, mtime: 1000, available: true, suggestions: [],
    }, null);
    // Recognized before the file had an owner, then paired by a later folder scan.
    await ctx.hr.insertOcrReview({documentId: 'D-late', category: 'bank', extracted: {branch: '機密分行', warnings: []}}, 'test');
    await ctx.hr.insertDocument({
      id: 'D-late', category: 'bank', relativePath: 'p.jpg', filename: 'p.jpg', size: 8, mtime: 1000, available: true, employeeId: 'W113', suggestions: [],
    }, null);
    const staff = await (await ctx.api('/api/hr/state?view=staff')).json();
    assert.ok(!JSON.stringify(staff).includes('機密分行'));
    assert.deepEqual(staff.ocrReviews.map((r) => r.employeeId), ['W113'], 'the menu can still list who is waiting');
    const own = await (await ctx.api('/api/hr/state?view=profile&id=W113')).json();
    assert.equal(own.ocrReviews.length, 1);
    assert.equal(own.ocrReviews[0].extracted.branch, '機密分行');
    assert.equal(own.ocrReviews[0].employeeId, 'W113');
    const other = await (await ctx.api('/api/hr/state?view=profile&id=F114')).json();
    assert.equal(other.ocrReviews.length, 0);
  } finally {
    await stop(ctx);
  }
});

test('NAS auto-deploy copies every backend module, so a merged fix cannot be left behind', async () => {
  const script = await readFile(new URL('../scripts/nas-auto-deploy.py', import.meta.url), 'utf8');
  const modules = (await readdir(new URL('../backend/', import.meta.url))).filter((f) => f.endsWith('.mjs'));
  const missing = modules.filter((f) => !script.includes('"backend/' + f + '"'));
  assert.deepEqual(missing, []);
});
