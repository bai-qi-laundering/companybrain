import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm, mkdir} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../backend/store.mjs';
import {HrStore} from '../backend/hr-store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {createEquipmentClient} from '../backend/equipment-client.mjs';
import {editedFields} from '../backend/finance-routes.mjs';
import {FinanceStore} from '../backend/finance.mjs';
import {
  matchVendorOrg, vendorKey, taipeiToday, buildRepairRecord, MACHINE_CATEGORIES,
} from '../backend/equipment-repairs.mjs';

delete process.env.GOOGLE_SA_JSON;
delete process.env.GOOGLE_SA_JSON_B64;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
process.env.HR_SHEET_WRITE = 'off';

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';
const KEY = 'ab'.repeat(32);
const MANTON = 'aaaaaaaa-bbbb-4ccc-8ddd-0000000000a1';
const DASHIN = 'aaaaaaaa-bbbb-4ccc-8ddd-0000000000a2';
const HOTEL = 'aaaaaaaa-bbbb-4ccc-8ddd-0000000000a3';

const orgs = [
  {id: 'manton', name: '曼頓', kind: '設備商', aliases: ['曼頓電機']},
  {id: 'dashin', name: '大信', kind: '設備商', aliases: []},
  {id: 'both', name: '電機行', kind: '設備商', aliases: ['電機']},
  {id: 'other-both', name: '另一電機', kind: '設備商', aliases: ['電機']},
  {id: 'parts', name: '皮帶行', kind: '其他', aliases: [], keywords: ['皮帶']},
];

test('vendor matching uses name and aliases, ignores keywords, and does not duplicate an ambiguous name', () => {
  assert.equal(vendorKey(' 曼頓股份有限公司 '), '曼頓');
  assert.equal(matchVendorOrg('曼頓', orgs), 'manton');
  assert.equal(matchVendorOrg('曼頓電機有限公司', orgs), 'manton');
  assert.equal(matchVendorOrg('大信', orgs), 'dashin');
  assert.equal(matchVendorOrg('皮帶', orgs), null);
  assert.equal(matchVendorOrg('電機', orgs), null);
  assert.equal(matchVendorOrg('', orgs), null);
  assert.ok(MACHINE_CATEGORIES.includes('機器修繕費') && MACHINE_CATEGORIES.includes('零件、備品'));
});

test('invoice machine fields stay off the ledger categories and repair amounts are not entries', () => {
  const today = taipeiToday();
  const id = randomUUID();
  const current = {docType: '進項發票', category: '機器修繕費', countInPnl: true, total: 1000, month: today.slice(0, 7), net: 1000, tax: 0};
  const linked = editedFields({
    category: '機器修繕費',
    machines: [{id: 'ICC-1', name: 'ICC'}, {id: 'ICC-1', name: 'ICC'}],
    repairLink: {id, equipmentId: 'ICC-1', equipmentName: 'ICC', date: today, issue: '皮帶'},
  }, current, [], []);
  assert.deepEqual(linked.machines, [{id: 'ICC-1', name: 'ICC'}]);
  assert.equal(linked.repairLink.id, id);
  assert.equal(linked.total, 1000);
  const parts = editedFields({category: '零件、備品', machines: [{id: 'DRY-1', name: '烘乾'}]}, current, [], []);
  assert.equal(parts.category, '零件、備品');
  assert.equal(parts.machines[0].id, 'DRY-1');
  const cleared = editedFields({category: '電費', machines: [{id: 'ICC-1', name: 'ICC'}], repairLink: {id, equipmentId: 'ICC-1'}}, linked, [], []);
  assert.equal(cleared.category, '電費');
  assert.deepEqual(cleared.machines, []);
  assert.equal(cleared.repairLink, null);
  assert.throws(() => editedFields({category: '機器修繕費', machines: [{id: 'a/b', name: 'x'}]}, current, [], []), /機台/);
  assert.throws(() => buildRepairRecord({idempotencyKey: id, date: '2999-01-01', equipmentId: 'ICC-1', technician: '方師父', issue: '皮帶'}, {org: {id: 'manton', kind: '設備商', name: '曼頓'}}), /不能晚於今天/);
});

function layoutOf(remoteId) {
  const prefix = 'FACTORY_EQUIPMENT_METADATA_V1\n';
  return {
    positions: [
      {id: 'ICC-1', name: 'ICC', type: '燙平機', kind: 'washer', status: '正常', notes: '', repairs: remoteId ? [{
        id: remoteId, date: '2026-12-01', issue: '舊皮帶', parts: '皮帶', notes: '', cost: 100,
        vendor: '曼頓', recorder: '方師父', createdAt: '2026-12-01T01:00:00.000Z', currency: 'TWD',
      }] : []},
      {id: 'DRY-1', name: '烘乾機', type: '烘乾', kind: 'dryer', status: '正常', notes: prefix + JSON.stringify({version: 1, notes: '', vendor: '大信', repairs: []}), repairs: [{
        id: randomUUID(), date: '2026-11-02', issue: '軸承異音', parts: '軸承', notes: '', cost: null,
        vendor: '', recorder: '王先生', createdAt: '2026-11-02T01:00:00.000Z',
      }]},
    ],
  };
}

async function boot({mode = 'object'} = {}) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'repairs-'));
  const share = path.join(tmp, '百麒');
  const prev = {};
  const env = {
    NAS_DIRECTORY_ROOT: share,
    NAS_IDENTITY_PATH: path.join(share, '員工', '員工身分證(在職)'),
    NAS_IDENTITY_LEFT_PATH: path.join(share, '員工', '員工身分證(離職)'),
    NAS_BANK_PATH: path.join(share, '員工', '存簿匯款資料'),
    NAS_LICENSE_PATH: path.join(share, '員工', '員工駕照'),
    NAS_RESUME_PATH: path.join(share, '員工', '履歷表'),
    HR_PII_KEY: 'cd'.repeat(32),
  };
  for (const [k, v] of Object.entries(env)) { prev[k] = process.env[k]; process.env[k] = v; }
  await mkdir(path.join(share, '員工'), {recursive: true});
  const remoteId = randomUUID();
  const state = {layout: layoutOf(remoteId), fail: null, posts: []};
  const pushRepair = (equipmentId, record) => {
    const machine = state.layout.positions.find((item) => item.id === equipmentId);
    if (!machine.repairs.some((item) => item.id === record.id)) machine.repairs.push(record);
  };
  let equipment;
  let eqServer;
  if (mode === 'http') {
    eqServer = http.createServer(async (req, res) => {
      state.posts.push({url: req.url, authorization: req.headers.authorization || '', method: req.method});
      if (req.method === 'GET' && req.url === '/api/layout') {
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(state.layout));
        return;
      }
      if ((req.method === 'PUT' || req.method === 'DELETE') && state.fail === 'not_deployed') {
        res.writeHead(404); res.end();
        return;
      }
      if (req.method === 'PUT' && req.url.startsWith('/api/repairs/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const record = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        state.posts.at(-1).body = record;
        const equipmentId = decodeURIComponent(req.url.split('/')[3]);
        for (const machine of state.layout.positions) machine.repairs = machine.repairs.filter((item) => item.id !== record.id);
        pushRepair(equipmentId, record);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, id: record.id}));
        return;
      }
      if (req.method === 'DELETE' && req.url.startsWith('/api/repairs/')) {
        const parts = req.url.split('/');
        const equipmentId = decodeURIComponent(parts[3]);
        const id = decodeURIComponent(parts[4]);
        const machine = state.layout.positions.find((item) => item.id === equipmentId);
        if (!machine?.repairs.some((item) => item.id === id)) {
          res.writeHead(404, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({error: 'repair_not_found'}));
          return;
        }
        machine.repairs = machine.repairs.filter((item) => item.id !== id);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true}));
        return;
      }
      if (req.method === 'POST' && req.url.startsWith('/api/repairs/')) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const record = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        state.posts.at(-1).body = record;
        if (state.fail === 'offline') { res.writeHead(503); res.end(JSON.stringify({error: 'down'})); return; }
        if (state.fail === 'conflict') { res.writeHead(409); res.end(JSON.stringify({error: 'repair_id_conflict'})); return; }
        if (state.fail === 'unauthorized') { res.writeHead(401); res.end(JSON.stringify({error: 'access_required'})); return; }
        pushRepair(decodeURIComponent(req.url.split('/')[3]), record);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({ok: true, id: record.id}));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((resolve) => eqServer.listen(0, '127.0.0.1', resolve));
    equipment = createEquipmentClient({
      baseUrl: 'http://127.0.0.1:' + eqServer.address().port,
      apiKey: KEY,
      fetchImpl: fetch,
      timeoutMs: 2000,
    });
  } else {
    equipment = {
      configured: () => true,
      async listLayout() {
        if (state.fail === 'offline') { const error = new Error('設備系統連不上'); error.code = 'offline'; throw error; }
        return state.layout;
      },
      async saveRepair(equipmentId, record) {
        state.posts.push({method: 'POST', equipmentId, body: record, authorization: 'Bearer ' + KEY});
        if (state.fail === 'offline') { const error = new Error('設備系統連不上'); error.code = 'offline'; throw error; }
        if (state.fail === 'conflict') { const error = new Error('設備系統已有不同內容的同一筆維修'); error.code = 'conflict'; throw error; }
        if (state.fail === 'unauthorized') { const error = new Error('設備系統金鑰不正確，請檢查 NAS 的 EQUIPMENT_API_KEY'); error.code = 'unauthorized'; throw error; }
        pushRepair(equipmentId, record);
        return {ok: true, id: record.id};
      },
      async updateRepair(equipmentId, record) {
        state.posts.push({method: 'PUT', equipmentId, body: record, authorization: 'Bearer ' + KEY});
        if (state.fail === 'not_deployed') { const error = new Error('設備系統尚未提供修改或刪除，已先留在公司大腦，更新後會自動再試'); error.code = 'not_deployed'; throw error; }
        if (state.fail === 'offline') { const error = new Error('設備系統連不上'); error.code = 'offline'; throw error; }
        for (const machine of state.layout.positions) machine.repairs = machine.repairs.filter((item) => item.id !== record.id);
        pushRepair(equipmentId, record);
        return {ok: true, id: record.id};
      },
      async deleteRepair(equipmentId, id) {
        state.posts.push({method: 'DELETE', equipmentId, id, authorization: 'Bearer ' + KEY});
        if (state.fail === 'not_deployed') { const error = new Error('設備系統尚未提供修改或刪除，已先留在公司大腦，更新後會自動再試'); error.code = 'not_deployed'; throw error; }
        if (state.fail === 'offline') { const error = new Error('設備系統連不上'); error.code = 'offline'; throw error; }
        const machine = state.layout.positions.find((item) => item.id === equipmentId);
        if (machine) machine.repairs = machine.repairs.filter((item) => item.id !== id);
        return {ok: true};
      },
    };
  }
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const hr = new HrStore(pool);
  await hr.ensure();
  const blank = {docType: '其他', counterpartyName: null, counterpartyTaxId: null, sellerTaxId: null, buyerTaxId: null, sellerName: null, buyerName: null, orgId: null, invoiceNumber: null, date: null, month: null, net: null, tax: null, total: null, category: null, description: '', confidence: 0.4, uncertainties: ['請確認科目'], personName: null};
  const server = http.createServer(createHandler({
    store, hr, equipment,
    config: {origin, secure: false, key: '', model: 'm'},
    htmlPath: path.join(root, 'index.html'),
    publicDir: path.join(root, 'public'),
    classifyFinance: async () => ({...blank, docType: '進項發票', counterpartyName: '曼頓', invoiceNumber: 'AB12345678', date: taipeiToday(), month: taipeiToday().slice(0, 7), net: 1000, tax: 0, total: 1000, category: '機器修繕費', confidence: 0.4}),
  }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  const session = {cookie: '', csrf: ''};
  const api = async (p, method = 'GET', body) => {
    const headers = {Origin: origin, Cookie: session.cookie, 'x-csrf-token': session.csrf};
    if (body !== undefined) return fetch(url + p, {method, headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(body)});
    return fetch(url + p, {method, headers});
  };
  const login = await api('/api/login', 'POST', {username: 'admin1', password: 'abcdefghijklmnop'});
  session.cookie = login.headers.get('set-cookie').split(';')[0];
  session.csrf = (await login.json()).csrf;
  const current = await (await api('/api/state')).json();
  const base = {mark: '曼', en: '', contact: '方師父', role: '師傅', manager: '', contract: '', memo: '', prices: []};
  assert.equal((await api('/api/state', 'PUT', {...current, organizations: [
    ...current.organizations,
    {...base, id: MANTON, name: '曼頓', kind: '設備商', aliases: ['曼頓電機']},
    {...base, id: DASHIN, name: '大信', kind: '設備商', mark: '大', aliases: []},
    {...base, id: HOTEL, name: '日航', kind: '飯店', mark: '日', aliases: []},
  ]})).status, 200);
  return {
    api, pool, state, remoteId, url, key: KEY, session,
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
      if (eqServer) await new Promise((resolve) => eqServer.close(resolve));
      await db.close();
      await rm(tmp, {recursive: true, force: true});
      for (const [k, v] of Object.entries(prev)) { if (v == null) delete process.env[k]; else process.env[k] = v; }
    },
  };
}

function repairBody(extra = {}) {
  return {
    orgId: MANTON,
    idempotencyKey: randomUUID(),
    equipmentId: 'ICC-1',
    equipmentName: 'ICC',
    date: taipeiToday(),
    technician: '方師父',
    issue: '來廠維修 ICC 皮帶',
    parts: '皮帶',
    notes: '',
    amount: 880,
    ...extra,
  };
}

test('one repair is stored for the vendor and the machine, retried with the same body, and not posted to the P&L', async () => {
  const ctx = await boot();
  try {
    const script = await ctx.api('/repairs-app.js');
    assert.equal(script.status, 200);
    assert.match(await script.text(), /維修師傅/);
    const listed = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(listed.online, true);
    assert.ok(listed.machines.some((item) => item.id === 'ICC-1' && item.name === 'ICC'));
    assert.equal(listed.repairs.length, 1);
    assert.equal(listed.repairs[0].id, ctx.remoteId);
    assert.equal(listed.repairs[0].source, 'equipment');
    assert.equal(listed.repairs[0].technician, '方師父');
    const dashin = await (await ctx.api('/api/equipment-repairs?orgId=' + DASHIN)).json();
    assert.equal(dashin.repairs.length, 1);
    assert.equal(dashin.repairs[0].issue, '軸承異音');
    assert.equal(dashin.repairs[0].vendor, '大信');
    assert.equal((await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json()).repairs.some((item) => item.issue === '軸承異音'), false);

    ctx.state.fail = 'offline';
    const body = repairBody();
    const queued = await ctx.api('/api/equipment-repairs', 'POST', body);
    assert.equal(queued.status, 200, await queued.clone().text());
    const queuedBody = await queued.json();
    assert.equal(queuedBody.repair.syncStatus, 'pending');
    assert.match(queuedBody.message, /設備系統/);
    assert.equal(ctx.state.posts.length, 1);
    const firstRecord = ctx.state.posts[0].body;
    assert.equal(firstRecord.vendor, '曼頓');
    assert.equal(firstRecord.recorder, '方師父');
    assert.equal(firstRecord.issue, '來廠維修 ICC 皮帶');
    assert.equal(firstRecord.cost, 880);
    assert.equal(JSON.stringify(queuedBody).includes(KEY), false);
    const again = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(again.repairs.filter((item) => item.issue === '來廠維修 ICC 皮帶').length, 1);
    assert.equal(ctx.state.posts.length, 1, 'pending retry waits for the backoff');

    ctx.state.fail = null;
    const replay = await ctx.api('/api/equipment-repairs', 'POST', body);
    assert.equal(replay.status, 200, await replay.clone().text());
    const replayBody = await replay.json();
    assert.equal(replayBody.repair.syncStatus, 'synced');
    assert.equal(replayBody.repair.id, body.idempotencyKey);
    assert.equal(ctx.state.posts.length, 2);
    assert.deepEqual(ctx.state.posts[1].body, firstRecord);
    const merged = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(merged.repairs.filter((item) => item.id === body.idempotencyKey).length, 1);
    await new FinanceStore(ctx.pool).ensure();
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM fin_entries')).rows[0].n, 0);

    const future = await ctx.api('/api/equipment-repairs', 'POST', repairBody({date: '2999-01-01'}));
    assert.equal(future.status, 400);
    const hotel = await ctx.api('/api/equipment-repairs', 'POST', repairBody({orgId: HOTEL}));
    assert.equal(hotel.status, 400);
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM cb_equipment_repairs')).rows[0].n, 1);
  } finally { await ctx.stop(); }
});

test('a conflicting or unauthorized equipment write is kept locally and can be retried without leaking the key', async () => {
  const ctx = await boot({mode: 'http'});
  try {
    ctx.state.fail = 'conflict';
    const body = repairBody({amount: null});
    const saved = await (await ctx.api('/api/equipment-repairs', 'POST', body)).json();
    assert.equal(saved.repair.syncStatus, 'error');
    assert.match(saved.repair.syncError, /不同內容/);
    const posts = ctx.state.posts.filter((item) => item.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].authorization, 'Bearer ' + KEY);
    const listed = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(JSON.stringify(listed).includes(KEY), false);
    assert.equal(ctx.state.posts.filter((item) => item.method === 'POST').length, 1);
    ctx.state.fail = null;
    const retried = await (await ctx.api('/api/equipment-repairs/' + body.idempotencyKey + '/retry', 'POST', {})).json();
    assert.equal(retried.repair.syncStatus, 'synced');
    assert.equal(ctx.state.posts.filter((item) => item.method === 'POST').at(-1).body.cost, null);
    assert.equal(ctx.state.posts.filter((item) => item.method === 'POST').at(-1).body.createdAt, posts[0].body.createdAt);

    ctx.state.fail = 'unauthorized';
    const denied = await (await ctx.api('/api/equipment-repairs', 'POST', repairBody())).json();
    assert.equal(denied.repair.syncStatus, 'error');
    assert.match(denied.repair.syncError, /金鑰/);
    assert.equal(JSON.stringify(denied).includes(KEY), false);
  } finally { await ctx.stop(); }
});

test('invoice confirmation can name machines and a repair without posting the repair amount', async () => {
  const ctx = await boot();
  try {
    const created = await (await ctx.api('/api/equipment-repairs', 'POST', repairBody())).json();
    assert.equal(created.repair.syncStatus, 'synced');
    const dashinId = (await (await ctx.api('/api/equipment-repairs?orgId=' + DASHIN)).json()).repairs[0].id;
    const boundary = '----RepairBound';
    const raw = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="belt.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      Buffer.from('invoice-bytes'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await fetch(ctx.url + '/api/inbox/upload', {
      method: 'POST',
      headers: {Origin: origin, Cookie: ctx.session.cookie, 'x-csrf-token': ctx.session.csrf, 'content-type': 'multipart/form-data; boundary=' + boundary},
      body: raw,
    });
    const uploaded = await up.json();
    assert.equal(up.status, 200, JSON.stringify(uploaded));
    const doc = uploaded.documents[0];
    assert.equal(doc.status, 'needs_review');
    const wrong = await ctx.api('/api/inbox/' + doc.id + '/confirm', 'POST', {
      docType: '進項發票', orgId: MANTON, counterpartyName: '曼頓', invoiceNumber: 'AB12345678',
      date: taipeiToday(), month: taipeiToday().slice(0, 7), net: 1000, tax: 0, total: 1000,
      category: '機器修繕費', description: 'ICC 皮帶', countInPnl: true,
      repairLink: {id: dashinId, equipmentId: 'DRY-1', equipmentName: '烘乾機', date: '2026-11-02', issue: '軸承異音'},
    });
    assert.equal(wrong.status, 400);
    assert.match((await wrong.json()).error, /另一家/);
    const ok = await ctx.api('/api/inbox/' + doc.id + '/confirm', 'POST', {
      docType: '進項發票', orgId: MANTON, counterpartyName: '曼頓', invoiceNumber: 'AB12345678',
      date: taipeiToday(), month: taipeiToday().slice(0, 7), net: 1000, tax: 0, total: 1000,
      category: '機器修繕費', description: 'ICC 皮帶', countInPnl: true,
      machines: [{id: 'ICC-1', name: 'ICC'}],
      repairLink: {id: created.repair.id, equipmentId: 'ICC-1', equipmentName: 'ICC', date: taipeiToday(), issue: '來廠維修 ICC 皮帶'},
    });
    assert.equal(ok.status, 200, await ok.clone().text());
    const filed = await ok.json();
    assert.equal(filed.document.fields.machines[0].id, 'ICC-1');
    assert.equal(filed.document.fields.repairLink.id, created.repair.id);
    const entries = (await ctx.pool.query('SELECT category, total FROM fin_entries')).rows;
    assert.equal(entries.length, 1);
    assert.equal(entries[0].category, '機器修繕費');
    assert.equal(Number(entries[0].total), 1000);
    const shown = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    const row = shown.repairs.find((item) => item.id === created.repair.id);
    assert.equal(row.invoices[0].invoiceNumber, 'AB12345678');
    assert.equal(row.amount, 880);
    const power = editedFields({category: '電費', countInPnl: true, total: 50, month: taipeiToday().slice(0, 7), machines: [{id: 'ICC-1', name: 'ICC'}]}, {docType: '進項發票'}, [], []);
    assert.deepEqual(power.machines, []);
  } finally { await ctx.stop(); }
});

test('repair pages keep every equipment photo and drop missing or unsafe ones', async () => {
  const ctx = await boot();
  try {
    const access = 'cd'.repeat(32);
    const url = 'https://files.example/api/photos/1?access=' + access;
    const thumb = 'https://files.example/api/photos/1/thumb?access=' + access;
    const remote = ctx.state.layout.positions.find((item) => item.id === 'ICC-1').repairs[0];
    remote.photos = [
      {id: 'p1', url, thumbnailUrl: thumb, createdAt: '2026-12-01T01:00:00.000Z', by: '方師父'},
      {id: 'bad', url: 'javascript:alert(1)'},
      {id: 'dup', url},
    ];
    const listed = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    const shown = listed.repairs.find((item) => item.id === ctx.remoteId);
    assert.equal(shown.photos.length, 1);
    assert.equal(shown.photos[0].id, 'p1');
    assert.equal(shown.photos[0].url, url);
    assert.equal(shown.photos[0].thumbnailUrl, thumb);
    assert.equal(shown.photos[0].by, '方師父');
    assert.equal(JSON.stringify(listed).includes(KEY), false);
    const dashin = await (await ctx.api('/api/equipment-repairs?orgId=' + DASHIN)).json();
    assert.deepEqual(dashin.repairs[0].photos, []);
    const created = await (await ctx.api('/api/equipment-repairs', 'POST', repairBody())).json();
    const saved = ctx.state.layout.positions.find((item) => item.id === 'ICC-1').repairs.find((item) => item.id === created.repair.id);
    const localUrl = 'https://files.example/api/photos/9?access=' + access;
    saved.photos = [{id: 'p9', url: localUrl, thumbnailUrl: thumb, createdAt: '2026-12-02T01:00:00.000Z', by: '方師父'}];
    const again = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(again.repairs.find((item) => item.id === created.repair.id).photos[0].url, localUrl);
    const script = await (await ctx.api('/repairs-app.js')).text();
    assert.match(script, /repair-photos/);
    assert.match(script, /referrerpolicy="no-referrer"/);
    const page = await (await ctx.api('/')).text();
    assert.match(page, /fillQuestionAnswer/);
  } finally { await ctx.stop(); }
});

test('equipment layout fetches are reused for a few seconds', async () => {
  let calls = 0;
  const client = createEquipmentClient({
    baseUrl: 'http://equipment.test',
    apiKey: KEY,
    fetchImpl: async (url, options) => {
      calls += 1;
      assert.equal(options.headers.Authorization, 'Bearer ' + KEY);
      assert.equal(url, 'http://equipment.test/api/layout');
      return Response.json({positions: []});
    },
  });
  await client.listLayout();
  await client.listLayout();
  assert.equal(calls, 1);
  await client.listLayout({fresh: true});
  assert.equal(calls, 2);
});

test('every repair can be edited and deleted, including ones read from the equipment system', async () => {
  const ctx = await boot({mode: 'http'});
  try {
    const script = await (await ctx.api('/repairs-app.js')).text();
    assert.match(script, /data-edit=/);
    assert.match(script, /data-delete=/);
    assert.match(script, /確定刪除這筆維修紀錄/);
    assert.match(script, /min-height:44px/);
    assert.match(script, /font-size:16px/);

    const remote = ctx.state.layout.positions.find((item) => item.id === 'ICC-1').repairs[0];
    remote.type = '故障';
    remote.status = '待修';
    remote.reporter = '值班';
    const listed = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    const shown = listed.repairs.find((item) => item.id === ctx.remoteId);
    assert.equal(shown.source, 'equipment');
    assert.equal(shown.type, '故障');
    assert.equal(shown.status, '待修');
    assert.equal(shown.reporter, '值班');
    const dashin = await (await ctx.api('/api/equipment-repairs?orgId=' + DASHIN)).json();
    assert.equal(dashin.repairs[0].type, '維修');
    assert.equal(dashin.repairs[0].status, '');

    const edited = await ctx.api('/api/equipment-repairs/' + ctx.remoteId, 'PUT', repairBody({
      idempotencyKey: ctx.remoteId,
      issue: '更換 ICC 皮帶',
      type: '維修',
      status: '處理中',
      reporter: '值班',
    }));
    assert.equal(edited.status, 200, await edited.clone().text());
    const editedBody = await edited.json();
    assert.equal(editedBody.repair.syncStatus, 'synced');
    assert.equal(editedBody.repair.type, '維修');
    assert.equal(editedBody.repair.status, '處理中');
    assert.equal(JSON.stringify(editedBody).includes(KEY), false);
    const put = ctx.state.posts.filter((item) => item.method === 'PUT').at(-1);
    assert.equal(put.authorization, 'Bearer ' + KEY);
    assert.equal(put.body.id, ctx.remoteId);
    assert.equal(put.body.createdAt, '2026-12-01T01:00:00.000Z');
    assert.equal(put.body.issue, '更換 ICC 皮帶');
    assert.equal(put.body.type, '維修');
    assert.equal(put.body.status, '處理中');
    assert.equal(put.body.reporter, '值班');
    assert.equal(put.body.vendor, '曼頓');
    assert.ok(put.body.updatedAt);
    const once = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(once.repairs.filter((item) => item.id === ctx.remoteId).length, 1);

    const moved = await ctx.api('/api/equipment-repairs/' + ctx.remoteId, 'PUT', repairBody({
      idempotencyKey: ctx.remoteId,
      equipmentId: 'DRY-1',
      equipmentName: '烘乾機',
      issue: '更換 ICC 皮帶',
      type: '維修',
      status: '已修復',
      reporter: '值班',
    }));
    assert.equal(moved.status, 200, await moved.clone().text());
    assert.equal((await moved.json()).repair.equipmentId, 'DRY-1');
    assert.ok(ctx.state.posts.some((item) => item.method === 'DELETE' && String(item.url).includes('/ICC-1/')));
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.some((item) => item.id === ctx.remoteId), true);
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'ICC-1').repairs.some((item) => item.id === ctx.remoteId), false);

    ctx.state.fail = 'not_deployed';
    const waiting = await ctx.api('/api/equipment-repairs/' + ctx.remoteId, 'PUT', repairBody({
      idempotencyKey: ctx.remoteId,
      equipmentId: 'DRY-1',
      equipmentName: '烘乾機',
      issue: '再調整張力',
      type: '故障',
      status: '待修',
      reporter: '值班',
    }));
    assert.equal(waiting.status, 200, await waiting.clone().text());
    const waitingBody = await waiting.json();
    assert.equal(waitingBody.repair.syncStatus, 'pending');
    assert.match(waitingBody.message, /尚未提供/);
    const held = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(held.repairs.find((item) => item.id === ctx.remoteId).issue, '再調整張力');
    assert.equal(held.repairs.find((item) => item.id === ctx.remoteId).type, '故障');
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.find((item) => item.id === ctx.remoteId).issue, '更換 ICC 皮帶');

    ctx.state.fail = null;
    const retried = await ctx.api('/api/equipment-repairs/' + ctx.remoteId + '/retry', 'POST', {});
    assert.equal(retried.status, 200, await retried.clone().text());
    assert.equal((await retried.json()).repair.syncStatus, 'synced');
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.find((item) => item.id === ctx.remoteId).issue, '再調整張力');
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.find((item) => item.id === ctx.remoteId).type, '故障');

    ctx.state.fail = 'not_deployed';
    const queuedDelete = await ctx.api('/api/equipment-repairs/' + ctx.remoteId, 'DELETE', {orgId: MANTON});
    assert.equal(queuedDelete.status, 200, await queuedDelete.clone().text());
    assert.match((await queuedDelete.json()).message, /稍後會再刪/);
    const hidden = await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json();
    assert.equal(hidden.repairs.some((item) => item.id === ctx.remoteId), false);
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.some((item) => item.id === ctx.remoteId), true);

    ctx.state.fail = null;
    const removed = await ctx.api('/api/equipment-repairs/' + ctx.remoteId + '/retry', 'POST', {});
    assert.equal(removed.status, 200, await removed.clone().text());
    assert.equal((await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json()).repairs.some((item) => item.id === ctx.remoteId), false);
    assert.equal(ctx.state.layout.positions.find((item) => item.id === 'DRY-1').repairs.some((item) => item.id === ctx.remoteId), false);

    const created = await ctx.api('/api/equipment-repairs', 'POST', repairBody());
    assert.equal(created.status, 200, await created.clone().text());
    const createdId = (await created.json()).repair.id;
    for (const machine of ctx.state.layout.positions) machine.repairs = machine.repairs.filter((item) => item.id !== createdId);
    const gone = await ctx.api('/api/equipment-repairs/' + createdId, 'DELETE', {orgId: MANTON});
    assert.equal(gone.status, 200, await gone.clone().text());
    assert.match((await gone.json()).message, /刪/);
    assert.equal((await (await ctx.api('/api/equipment-repairs?orgId=' + MANTON)).json()).repairs.some((item) => item.id === createdId), false);
    await new FinanceStore(ctx.pool).ensure();
    assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM fin_entries')).rows[0].n, 0);
  } finally { await ctx.stop(); }
});
