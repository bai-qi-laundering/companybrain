import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {cp, mkdir, mkdtemp, rm, symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import vm from 'node:vm';
import {Store} from '../backend/store.mjs';
import {createHandler} from '../backend/app.mjs';
import {openPglite} from '../scripts/pglite-pool.mjs';
import {
  QuotationStore, mergeOrgPrices, previewApply, importQuotations, quotedPrice, calcQuotationItem,
  DEFAULT_TERMS, classifyOfficialQuotes, decorateQuotations, resolveOrgPrices, taipeiToday, normalizePayload,
  normalizeQuotationColumns, defaultQuotationColumns,
} from '../backend/quotations.mjs';
import {
  catalogPrice, formatPriceSheetAppendRow, sheetPricesFromRows, appendPriceSheetRows,
} from '../backend/billing-prices.mjs';
import {
  TEMPLATE_COLUMN_WIDTHS, TEMPLATE_ITEM_ROWS, TEMPLATE_ROW_HEIGHTS,
} from '../backend/quotation-xlsx.mjs';

delete process.env.GOOGLE_SA_JSON;
delete process.env.GOOGLE_SA_JSON_B64;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

const root = fileURLToPath(new URL('..', import.meta.url));
const origin = 'http://companybrain.test';

const hotel = {
  id: 'hotel1', name: '洲際', kind: '飯店', mark: '洲', en: 'HOTEL',
  contact: '王', role: '窗口', manager: '', contract: '2026', memo: '',
  aliases: ['洲際酒店'],
  prices: [['浴巾', 8, '2026-01-01'], ['枕套', 6, '2026-01-01'], ['桌巾', 20, '2025-06-01']],
  priceNotes: '浴巾 尺寸說明 70x140',
};

function payload(items, department = '房務') {
  return {
    header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'original'},
    sections: [{department, items}],
  };
}

async function start(billing) {
  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const state = await store.read();
  await store.save(state.revision, {
    organizations: [...state.organizations, hotel],
    records: state.records,
    tasks: state.tasks,
  }, 'admin1');
  const quotations = new QuotationStore(pool);
  await quotations.ensure();
  const appended = [];
  const catalog = {
    sheetRows: [
      ['飯店名稱', '部門分類', '品項名稱', '價格', '啟用日'],
      ['洲際', '房務', '浴巾', '8', ''],
      ['洲際', '房務', '枕套', '6', '2026-01-01'],
      ['洲際', '餐廳', '桌巾', '20', ''],
    ],
    sheetPrices: null,
    customPrices: {'洲際 房務_毛巾': 5},
    rules: [{key: '洲際 房務_床單', start: '2026-04-01', price: 12}],
    hotelNames: ['洲際'],
    warnings: [],
  };
  catalog.sheetPrices = sheetPricesFromRows(catalog.sheetRows);
  const server = http.createServer(createHandler({
    store,
    config: {origin, secure: false, key: '', model: 'm'},
    htmlPath: path.join(root, 'index.html'),
    publicDir: path.join(root, 'public'),
    quotations,
    quotationBilling: billing || {
      loadCatalog: async () => catalog,
      appendRows: async (rows) => { appended.push(...rows); return {appended: rows.length, dryRun: false}; },
    },
  }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  let cookie = '', csrf = '';
  async function api(p, method = 'GET', body, extra = {}) {
    const headers = {Origin: origin, Cookie: cookie, 'x-csrf-token': csrf, ...extra.headers};
    const payloadBody = body !== undefined
      ? {headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(body)}
      : {headers};
    return fetch(url + p, {method, ...payloadBody});
  }
  const login = await api('/api/login', 'POST', {username: 'admin1', password: 'abcdefghijklmnop'});
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = (await login.json()).csrf;
  return {api, store, quotations, appended, catalog, server, db, csrf, cookie, url};
}

test('quotation CRUD, version history, CSRF and public editor assets', async () => {
  const ctx = await start();
  try {
    const created = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '春季房務', versionNote: '初稿',
      payload: payload([{name: '浴巾', unit: '件', price: 9, spec: '70x140', note: ''}]),
    });
    assert.equal(created.status, 200);
    const quote = (await created.json()).quotation;
    assert.equal(quote.orgId, 'hotel1');
    assert.equal(quote.versionNote, '初稿');
    const listed = await (await ctx.api('/api/organizations/hotel1/quotations')).json();
    assert.equal(listed.quotations.length, 1);
    const updated = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id, 'PUT', {
      category: '房務', title: '春季房務', versionNote: '改價',
      payload: {
        header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'neg', pct: 10, negPct: 5, previewMode: 'internal', validUntilManual: true, columns: ['original', 'up', 'neg', 'diff']},
        sections: [{department: '房務', items: [{name: '浴巾', unit: '件', price: 10, neg: 9}]}],
      },
    });
    const updatedQuote = (await updated.json()).quotation;
    assert.equal(updatedQuote.payload.sections[0].items[0].price, 10);
    assert.equal(updatedQuote.payload.sections[0].items[0].neg, 9);
    assert.equal(updatedQuote.payload.header.previewMode, 'internal');
    assert.equal(updatedQuote.payload.header.pct, 10);
    assert.equal(updatedQuote.payload.header.negPct, 5);
    const dup = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/duplicate', 'POST', {versionNote: '複製稿'});
    assert.equal(dup.status, 200);
    const history = await (await ctx.api('/api/organizations/hotel1/quotations')).json();
    assert.equal(history.quotations.length, 2);
    const noCsrf = await fetch(ctx.url + '/api/organizations/hotel1/quotations', {
      method: 'POST', headers: {Origin: origin, Cookie: ctx.cookie, 'content-type': 'application/json'},
      body: JSON.stringify({category: '房務', versionNote: 'x', payload: payload([])}),
    });
    assert.equal(noCsrf.status, 403);
    assert.equal((await ctx.api('/quotation-app.js')).status, 200);
    assert.equal((await ctx.api('/html2canvas.min.js')).status, 200);
    assert.equal((await ctx.api('/jspdf.umd.min.js')).status, 200);
    const css = await (await ctx.api('/quotation.css')).text();
    assert.match(css, /\.quotation-head button\{min-height:44px/);
    assert.match(css, /content:attr\(data-label\)/);
    const app = await (await ctx.api('/quotation-app.js')).text();
    assert.match(app, /calcMode: 'up'/);
    assert.match(app, /欄位較多時可左右滑動查看完整表格/);
    for (const label of ['內部核價版（給老闆）', '客戶正式版（出 PDF）', '+5%', '+10%', '+15%', '+20%', '重設 0%', '漲價改回依漲幅計算', '套用議價幅度至全部品項', '清空議價', '依報價日重算有效期限（+30 天）', '適合寬度', '匯出 PDF', '匯出 Excel', '下載圖片 (PNG)', '匯出 JSON 備份', '匯入 JSON']) {
      assert.match(app, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    const html = await (await ctx.api('/')).text();
    assert.match(html, /quotation-app\.js/);
    assert.doesNotMatch(html, /cdn\.jsdelivr|unpkg\.com/);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('official quotes supersede only the same category', async () => {
  const ctx = await start();
  try {
    const make = async (category, note) => (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category, title: category, versionNote: note, effectiveDate: '2026-05-01',
      payload: payload([{name: category + '品', unit: '件', price: 11}], category),
    })).json()).quotation;
    const house1 = await make('房務', '房務一');
    const food = await make('餐廳', '餐廳一');
    const uniform = await make('制服', '制服一');
    for (const q of [house1, food, uniform]) {
      const applied = await ctx.api('/api/organizations/hotel1/quotations/' + q.id + '/apply', 'POST', {
        confirm: true, hotelName: '洲際', skipUnchanged: true,
      });
      assert.equal(applied.status, 200, await applied.clone().text());
    }
    const house2 = await make('房務', '房務二');
    await ctx.api('/api/organizations/hotel1/quotations/' + house2.id + '/apply', 'POST', {confirm: true, hotelName: '洲際'});
    const list = (await (await ctx.api('/api/organizations/hotel1/quotations')).json()).quotations;
    const official = list.filter((q) => q.isOfficial).map((q) => q.category).sort();
    assert.deepEqual(official, ['制服', '房務', '餐廳']);
    assert.equal(list.find((q) => q.id === house1.id).isOfficial, false);
    assert.ok(list.find((q) => q.id === house1.id).supersededAt);
    assert.equal(list.find((q) => q.id === food.id).isOfficial, true);
    assert.equal(list.find((q) => q.id === uniform.id).isOfficial, true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('official apply partially updates org prices and preserves unlisted items and priceNotes', async () => {
  const ctx = await start();
  try {
    const quote = (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '房務', versionNote: '調浴巾', effectiveDate: '2026-06-01',
      payload: payload([{name: '浴巾', unit: '件', price: 9.5}]),
    })).json()).quotation;
    const denied = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/apply', 'POST', {hotelName: '洲際'});
    assert.equal(denied.status, 400);
    const applied = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/apply', 'POST', {
      confirm: true, hotelName: '洲際', skipUnchanged: true,
    });
    assert.equal(applied.status, 200, await applied.clone().text());
    const org = (await ctx.store.read()).organizations.find((o) => o.id === 'hotel1');
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-06-01'), ['浴巾', 9.5, '2026-06-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-01-01'), ['浴巾', 8, '2026-01-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '枕套'), ['枕套', 6, '2026-01-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '桌巾'), ['桌巾', 20, '2025-06-01']);
    assert.equal(org.priceNotes, '浴巾 尺寸說明 70x140');
    assert.equal(ctx.appended.length, 1);
    assert.deepEqual(ctx.appended[0], ['洲際', '房務', '浴巾', 9.5, '2026-06-01']);
    assert.equal(typeof ctx.appended[0][4], 'string');
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('billing precedence, preview categories, conflict warning, and append-only date text', async () => {
  const sheetPrices = sheetPricesFromRows([
    ['飯店名稱', '部門分類', '品項名稱', '價格', '啟用日'],
    ['洲際', '房務', '浴巾', 8, ''],
    ['洲際', '房務', '浴巾', 9, '2026-02-01'],
    ['洲際', '房務', '枕套', 6, ''],
  ]);
  const customPrices = {'洲際 房務_毛巾': 5, '洲際 房務_枕套': 7};
  const rules = [
    {key: '洲際 房務_浴巾', start: '2026-02-01', price: 10},
    {key: '洲際 房務_床單', start: '2026-07-01', price: 13},
  ];
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '浴巾', date: '2026-03-01', rules, customPrices, sheetPrices}).price, 10);
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '浴巾', date: '2026-03-01', rules, customPrices, sheetPrices}).source, 'effective');
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '浴巾', date: '2026-01-15', rules: [], customPrices, sheetPrices}).price, 8);
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '枕套', date: '2026-03-01', rules: [], customPrices, sheetPrices}).source, 'firebase');
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '枕套', date: '2026-03-01', rules: [], customPrices: {}, sheetPrices}).source, 'sheet');
  assert.equal(catalogPrice({hotel: '洲際 房務', item: '沒有這個', date: '2026-03-01', rules: [], customPrices: {}, sheetPrices}).source, 'missing');
  const datedWins = catalogPrice({
    hotel: '洲際 房務', item: '浴巾', date: '2026-02-01',
    rules: [], customPrices, sheetPrices,
  });
  assert.equal(datedWins.price, 9);
  assert.equal(datedWins.source, 'sheet-effective');

  const preview = previewApply({
    quotation: {
      category: '房務',
      effectiveDate: '2026-06-01',
      payload: payload([
        {name: '浴袍', unit: '件', price: 30},
        {name: '浴巾', unit: '件', price: 11},
        {name: '枕套', unit: '件', price: 7},
        {name: '床單', unit: '件', price: 14},
      ]),
    },
    org: hotel,
    catalog: {sheetPrices, customPrices, rules, hotelNames: ['洲際'], warnings: []},
    hotelName: '洲際',
    skipUnchanged: true,
  });
  const byName = Object.fromEntries(preview.items.map((i) => [i.name, i]));
  assert.equal(byName['浴袍'].kindLabel, '新增品項');
  assert.equal(byName['浴袍'].sourceLabel, '');
  assert.equal(byName['浴巾'].kindLabel, '價格變動');
  assert.equal(byName['枕套'].kindLabel, '價格相同');
  assert.equal(byName['枕套'].skip, true);
  assert.equal(byName['床單'].conflict, true);
  assert.equal(byName['床單'].conflictLabel, '生效日衝突警示');
  assert.ok(preview.warnings.some((w) => w.includes('生效') || w.includes('finance_effective_prices')));
  assert.deepEqual(preview.sheetRows.find((r) => r[2] === '枕套'), undefined);
  assert.deepEqual(formatPriceSheetAppendRow({
    hotelName: '洲際', department: '房務', itemName: '浴巾', price: 11, effectiveDate: '2026-06-01',
  }), ['洲際', '房務', '浴巾', 11, '2026-06-01']);

  const calls = [];
  const result = await appendPriceSheetRows({
    spreadsheetId: 'sheet-id',
    rows: [['洲際', '房務', '浴巾', 11, '2026-06-01']],
    token: 'tok',
    fetchImpl: async (url, opts) => {
      calls.push({url, opts});
      return {ok: true, status: 200, json: async () => ({updates: {updatedRange: '價格總表!A9:E9'}})};
    },
  });
  assert.equal(result.appended, 1);
  assert.match(calls[0].url, /valueInputOption=RAW/);
  assert.match(calls[0].url, /:append/);
  assert.doesNotMatch(calls[0].url, /custom_prices/);
  const body = JSON.parse(calls[0].opts.body);
  assert.deepEqual(body.values[0], ['洲際', '房務', '浴巾', 11, '2026-06-01']);
});

test('quoted prices round half up to one decimal and keep per-item negotiation overrides', () => {
  assert.equal(quotedPrice({price: 8.5}, 'up', {pct: 10}), 9.4);
  assert.equal(quotedPrice({price: 3.5}, 'up', {pct: 10}), 3.9);
  assert.equal(quotedPrice({price: 6.5}, 'up', {pct: 10}), 7.2);
  assert.equal(quotedPrice({price: 8.5, neg: ''}, 'neg', {pct: 10}), 9.4);
  assert.equal(quotedPrice({price: 8.5, neg: 8}, 'neg', {pct: 10}), 8);
  assert.equal(quotedPrice({price: 10, neg: 12}, 'up', {pct: 10}), 12);
  assert.equal(quotedPrice({price: 10, neg: ''}, 'up', {pct: 10}), 11);
  assert.equal(quotedPrice({price: 10, neg: 12}, 'original', {pct: 10}), 10);
  assert.equal(quotedPrice({price: 21, up: 23, neg: ''}, 'up', {pct: 10}), 23);
  assert.equal(quotedPrice({price: 21, up: '', neg: ''}, 'up', {pct: 10}), 23.1);
  assert.equal(quotedPrice({price: 21, up: 23, neg: 22}, 'up', {pct: 10}), 22);
  assert.equal(quotedPrice({price: 21, up: 23, neg: ''}, 'neg', {pct: 10}), 23);
  assert.equal(quotedPrice({price: 21, up: 23, neg: 22}, 'original', {pct: 10}), 21);
  const blankNeg = calcQuotationItem({price: 21, up: 23, neg: ''}, {calcMode: 'up', pct: 10});
  assert.equal(blankNeg.up, 23);
  assert.equal(blankNeg.neg, null);
  assert.equal(blankNeg.negdiff, null);
  assert.equal(blankNeg.unit, 23);
  const legacy = normalizePayload({
    header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10},
    sections: [{department: '房務', items: [{name: '浴巾', unit: '件', price: 21, neg: 20}]}],
  });
  assert.equal(legacy.sections[0].items[0].up, '');
  assert.equal(legacy.sections[0].items[0].neg, 20);
  assert.equal(quotedPrice(legacy.sections[0].items[0], 'up', legacy.header), 20);
});

test('mergeOrgPrices keeps size notes and import dry-run writes nothing', async () => {
  const merged = mergeOrgPrices(hotel, [{name: '浴巾', price: 9}], '2026-06-01');
  assert.equal(merged.priceNotes, hotel.priceNotes);
  assert.equal(merged.prices.find((p) => p[0] === '枕套')[1], 6);
  assert.deepEqual(merged.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-01-01'), ['浴巾', 8, '2026-01-01']);
  assert.deepEqual(merged.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-06-01'), ['浴巾', 9, '2026-06-01']);

  const {db, pool} = openPglite();
  const store = new Store(pool);
  await store.init('admin1', 'abcdefghijklmnop');
  const state = await store.read();
  await store.save(state.revision, {organizations: [...state.organizations, hotel], records: [], tasks: []}, 'admin1');
  const quotations = new QuotationStore(pool);
  const report = await importQuotations({
    records: [{
      org_id: 'hotel1', category: '房務', version_note: 'NAS', effective_date: '2026-06-01',
      payload: payload([{name: '浴巾', unit: '件', price: 9}]),
    }],
    store, quotations, apply: false,
    catalogForOrg: async () => ({
      sheetPrices: sheetPricesFromRows([['飯店名稱', '部門分類', '品項名稱', '價格', '啟用日'], ['洲際', '房務', '浴巾', 8, '']]),
      customPrices: {}, rules: [], hotelNames: ['洲際'], warnings: [],
    }),
  });
  assert.equal(report[0].dryRun, true);
  assert.equal((await quotations.list('hotel1')).length, 0);
  await db.close();
});

test('preview-apply is read-only and official quotes require an effective date', async () => {
  const ctx = await start();
  try {
    const missing = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '無日期', isOfficial: true,
      payload: payload([{name: '浴巾', price: 9}]),
    });
    assert.equal(missing.status, 400);
    const quote = (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '預覽', effectiveDate: '2026-06-01',
      payload: payload([{name: '浴巾', price: 9}]),
    })).json()).quotation;
    const before = (await ctx.store.read()).revision;
    const preview = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/preview-apply', 'POST', {hotelName: '洲際'});
    assert.equal(preview.status, 200);
    const body = await preview.json();
    assert.equal(body.matchedHotelName, '洲際');
    assert.equal((await ctx.store.read()).revision, before);
    assert.equal(ctx.appended.length, 0);
    const unsaved = await ctx.api('/api/organizations/hotel1/quotations/preview-apply', 'POST', {
      category: '房務', effectiveDate: '2026-06-01', payload: payload([{name: '浴巾', price: 9}]),
    });
    assert.equal(unsaved.status, 200);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('official quotes with different effective dates coexist and same date still supersedes', async () => {
  const ctx = await start();
  try {
    const make = async (note, effectiveDate) => (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '房務', versionNote: note, effectiveDate,
      payload: payload([{name: '浴巾', unit: '件', price: 11}]),
    })).json()).quotation;
    const current = await make('現行合約', '2025-01-01');
    const next = await make('下期合約', '2027-01-01');
    for (const q of [current, next]) {
      const applied = await ctx.api('/api/organizations/hotel1/quotations/' + q.id + '/apply', 'POST', {
        confirm: true, hotelName: '洲際', skipUnchanged: true,
      });
      assert.equal(applied.status, 200, await applied.clone().text());
    }
    let list = (await (await ctx.api('/api/organizations/hotel1/quotations')).json()).quotations;
    assert.equal(list.find((q) => q.id === current.id).isOfficial, true);
    assert.equal(list.find((q) => q.id === next.id).isOfficial, true);
    const replacement = await make('同日新版', '2027-01-01');
    const replaced = await ctx.api('/api/organizations/hotel1/quotations/' + replacement.id + '/apply', 'POST', {
      confirm: true, hotelName: '洲際',
    });
    assert.equal(replaced.status, 200, await replaced.clone().text());
    list = (await (await ctx.api('/api/organizations/hotel1/quotations')).json()).quotations;
    assert.equal(list.find((q) => q.id === current.id).isOfficial, true);
    assert.equal(list.find((q) => q.id === next.id).isOfficial, false);
    assert.ok(list.find((q) => q.id === next.id).supersededAt);
    assert.equal(list.find((q) => q.id === replacement.id).isOfficial, true);
    const org = (await ctx.store.read()).organizations.find((o) => o.id === 'hotel1');
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-01-01'), ['浴巾', 8, '2026-01-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2025-01-01'), ['浴巾', 11, '2025-01-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2027-01-01'), ['浴巾', 11, '2027-01-01']);
    assert.equal(ctx.appended.some((row) => row[4] === '2027-01-01'), true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('official quotes resolve active, scheduled and historical by Asia/Taipei date', async () => {
  const today = taipeiToday();
  const quotes = [
    {id: 'old', category: '房務', isOfficial: true, effectiveDate: '2020-01-01'},
    {id: 'now', category: '房務', isOfficial: true, effectiveDate: '2024-06-01'},
    {id: 'next', category: '房務', isOfficial: true, effectiveDate: '2099-01-01'},
    {id: 'food', category: '餐廳', isOfficial: true, effectiveDate: '2099-02-01'},
    {id: 'draft', category: '房務', isOfficial: false, effectiveDate: '2024-06-01'},
  ];
  const classified = classifyOfficialQuotes(quotes, '2026-12-21');
  assert.equal(classified.active.find((q) => q.category === '房務').id, 'now');
  assert.equal(classified.scheduled.some((q) => q.id === 'next'), true);
  assert.equal(classified.historical.some((q) => q.id === 'old'), true);
  assert.equal(classified.statusById.now, 'active');
  assert.equal(classified.statusById.next, 'scheduled');
  assert.equal(classified.statusById.old, 'historical');
  assert.equal(classified.statusById.food, 'scheduled');
  const decorated = decorateQuotations(quotes, today);
  assert.equal(decorated.today, today);
  const prices = resolveOrgPrices([
    ['浴巾', 8, '2026-01-01'],
    ['浴巾', 9.5, '2027-01-01'],
    ['枕套', 6, '2025-06-01'],
  ], '2026-12-21');
  assert.deepEqual(prices.active.find((p) => p[0] === '浴巾'), ['浴巾', 8, '2026-01-01']);
  assert.deepEqual(prices.scheduled.find((p) => p[0] === '浴巾'), ['浴巾', 9.5, '2027-01-01']);
  const switched = resolveOrgPrices([
    ['浴巾', 8, '2026-01-01'],
    ['浴巾', 9.5, '2027-01-01'],
  ], '2027-01-01');
  assert.deepEqual(switched.active.find((p) => p[0] === '浴巾'), ['浴巾', 9.5, '2027-01-01']);
  assert.equal(switched.scheduled.length, 0);

  const ctx = await start();
  try {
    const current = (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '現行', effectiveDate: '2020-01-01',
      payload: payload([{name: '浴巾', price: 8}]),
    })).json()).quotation;
    const future = (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '預約', effectiveDate: '2099-01-01',
      payload: payload([{name: '浴巾', price: 12}]),
    })).json()).quotation;
    await ctx.api('/api/organizations/hotel1/quotations/' + current.id + '/apply', 'POST', {confirm: true, hotelName: '洲際'});
    await ctx.api('/api/organizations/hotel1/quotations/' + future.id + '/apply', 'POST', {confirm: true, hotelName: '洲際'});
    const listed = await (await ctx.api('/api/organizations/hotel1/quotations')).json();
    assert.equal(listed.today, today);
    assert.equal(listed.quotations.find((q) => q.id === current.id).officialStatus, 'active');
    assert.equal(listed.quotations.find((q) => q.id === future.id).officialStatus, 'scheduled');
    assert.equal(listed.officialActive.some((q) => q.id === current.id), true);
    assert.equal(listed.officialScheduled.some((q) => q.id === future.id), true);
    const org = (await ctx.store.read()).organizations.find((o) => o.id === 'hotel1');
    const resolved = resolveOrgPrices(org.prices, today);
    assert.equal(resolved.active.find((p) => p[0] === '浴巾')[1], 8);
    assert.equal(resolved.scheduled.find((p) => p[0] === '浴巾' && p[2] === '2099-01-01')[1], 12);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('multiline terms, default template, textarea and TERMS header stay intact', async () => {
  const pasted = '第一行\n　　第二行縮排\n第三行  半形空白';
  const normalized = normalizePayload({header: {note: pasted, companyName: '洲際', quoteDate: '2026-03-01'}});
  assert.equal(normalized.header.note, pasted);
  assert.equal(normalizePayload({header: {note: '', companyName: '洲際'}}).header.note, DEFAULT_TERMS);
  assert.match(DEFAULT_TERMS, /※報價有效期限：本報價單自報價日起 30天內有效/);
  assert.match(DEFAULT_TERMS, /　　　　　　　　2\.次月31日前以匯款或支票付款。/);
  assert.equal(DEFAULT_TERMS.includes('\n'), true);

  const ctx = await start();
  try {
    const created = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '條款',
      payload: {header: {companyName: '洲際', quoteDate: '2026-03-01', note: pasted}, sections: [{department: '房務', items: []}]},
    });
    assert.equal(created.status, 200);
    const quote = (await created.json()).quotation;
    assert.equal(quote.payload.header.note, pasted);
    const blank = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '餐廳', versionNote: '公版',
      payload: {header: {companyName: '洲際', quoteDate: '2026-03-01', note: ''}, sections: [{department: '餐廳', items: []}]},
    });
    assert.equal((await blank.json()).quotation.payload.header.note, DEFAULT_TERMS);
    const app = await (await ctx.api('/quotation-app.js')).text();
    const css = await (await ctx.api('/quotation.css')).text();
    assert.match(app, /<textarea name="headerNote" rows="8">/);
    assert.match(app, /套用公版條款/);
    assert.match(app, /交易條款與備註  TERMS &amp; CONDITIONS/);
    assert.match(app, /客戶資料  CLIENT INFORMATION/);
    assert.match(app, /報價資訊  QUOTE DETAILS/);
    assert.match(app, /品名 \/ 服務項目/);
    assert.match(app, /單價 \(NTD\)/);
    assert.match(app, /white-space:pre-wrap|q-terms-text/);
    assert.match(app, /已排程正式/);
    assert.match(app, /歷史正式/);
    assert.match(app, /DEFAULT_TERMS/);
    assert.match(css, /\.q-terms-text\{[^}]*white-space:pre-wrap/);
    assert.match(css, /word-break:break-word/);
    assert.match(css, /line-height:1\.65/);
    assert.match(css, /\.q-terms-head\{/);
    const html = await (await ctx.api('/')).text();
    assert.match(html, /已排程價格/);
    assert.match(html, /resolveOrgPriceRows/);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('column visibility checkboxes persist and paper title stays clean', async () => {
  assert.deepEqual(defaultQuotationColumns('internal'), ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'note']);
  assert.deepEqual(defaultQuotationColumns('customer'), ['index', 'name', 'unit', 'unitPrice']);
  assert.deepEqual(
    normalizeQuotationColumns(['index', 'name', 'spec', 'unit', 'unitPrice', 'note'], 'customer'),
    ['index', 'name', 'unit', 'unitPrice'],
  );
  assert.deepEqual(
    normalizeQuotationColumns(['original', 'up', 'neg', 'diff'], 'internal'),
    ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'note', 'neg'],
  );
  assert.deepEqual(
    normalizeQuotationColumns(['index', 'name', 'original', 'neg', 'negdiff', 'note'], 'internal'),
    ['index', 'name', 'original', 'neg', 'negdiff', 'note'],
  );
  const normalized = normalizePayload({
    header: {companyName: '洲際', quoteDate: '2026-03-01', previewMode: 'internal', columns: ['original', 'up', 'diff', 'neg', 'negdiff', 'spec', 'unit', 'note']},
  });
  assert.deepEqual(normalized.header.columns, ['spec', 'unit', 'original', 'up', 'diff', 'neg', 'negdiff', 'note']);

  const ctx = await start();
  try {
    const created = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '欄位',
      payload: {
        header: {
          companyName: '洲際', quoteDate: '2026-03-01', previewMode: 'internal',
          columns: ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'neg', 'negdiff', 'note'],
        },
        sections: [{department: '房務', items: [{name: '浴巾', unit: '件', price: 10, spec: '70x140', note: '含稅前'}]}],
      },
    });
    assert.equal(created.status, 200);
    const quote = (await created.json()).quotation;
    assert.deepEqual(quote.payload.header.columns, ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'neg', 'negdiff', 'note']);
    const listed = await (await ctx.api('/api/organizations/hotel1/quotations')).json();
    assert.deepEqual(listed.quotations[0].payload.header.columns, quote.payload.header.columns);

    const app = await (await ctx.api('/quotation-app.js')).text();
    const css = await (await ctx.api('/quotation.css')).text();
    for (const label of ['顯示欄位', '項次', '品名', '規格', '單位', '原價', '漲價', '差價', '議價', '議價差價', '單價', '備註']) {
      assert.match(app, new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.match(app, /data-col=/);
    assert.match(app, /negdiff/);
    assert.match(app, /內部核價版（給老闆）/);
    assert.match(app, /客戶正式版（出 PDF）/);
    assert.doesNotMatch(app, /q-mode/);
    assert.doesNotMatch(app, /<div class="q-mode">/);
    assert.match(app, /<div class="q-header">[\s\S]*<div class="q-brand">[\s\S]*<div class="q-title-bar"><div class="zh">報 價 單<\/div><div class="en">QUOTATION<\/div><\/div>/);
    assert.match(app, /客戶資料  CLIENT INFORMATION/);
    assert.match(app, /報價資訊  QUOTE DETAILS/);
    assert.match(app, /q-items/);
    assert.match(css, /\.q-header\{display:flex;justify-content:space-between;align-items:flex-end/);
    assert.match(css, /@media print\{[\s\S]*\.q-header\{display:flex;justify-content:space-between;align-items:flex-end\}/);
    assert.match(css, /\.q-terms\{[^}]*align-items:center/);
    assert.match(css, /\.q-terms img\{width:108px;height:108px/);
    assert.match(css, /@media print\{[\s\S]*\.q-terms img\{width:108px;height:108px\}/);
    assert.match(css, /\.q-info\{display:grid;grid-template-columns:1fr 1fr/);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('signature block, A4 portrait CSS, PDF export logic, and Excel xlsx download', async () => {
  const require = createRequire(path.join(root, 'backend/package.json'));
  const ExcelJS = require('exceljs');
  const ctx = await start();
  try {
    const app = await (await ctx.api('/quotation-app.js')).text();
    const css = await (await ctx.api('/quotation.css')).text();
    const html = await (await ctx.api('/')).text();
    assert.match(app, /class="q-sheet q-paper/);
    assert.match(app, /客戶確認回簽  CLIENT APPROVAL/);
    assert.match(app, /報價單位簽章  ISSUED BY/);
    assert.match(app, /授權簽名 \/ 公司大小章：_______________________/);
    assert.match(app, /業務經辦 \/ 主管核准：_______________________/);
    assert.match(app, /確認日期：　　　　年　　　月　　　日/);
    assert.match(app, /公司印鑑 \/ 報價專用章/);
    assert.match(app, /q-signs/);
    assert.match(app, /傳真：\(07\) 375-5809/);
    assert.match(app, /h073756936@gmail.com/);
    assert.match(css, /\.q-sheet,\.q-paper\{width:794px;min-width:794px;max-width:794px;min-height:1123px/);
    assert.match(css, /\.q-signs\{display:grid;grid-template-columns:1fr 1fr/);
    assert.match(css, /#e8eef2/);
    assert.match(css, /#f4f6f8/);
    assert.match(css, /#d0d7de/);
    assert.match(css, /\.q-items\{table-layout:fixed;width:100%\}/);
    assert.match(css, /width:9\.6%/);
    assert.match(css, /width:20\.9%/);
    assert.match(css, /\.q-items-single\{table-layout:fixed;width:100%\}/);
    assert.match(css, /@page\{size:A4 portrait;margin:0\}/);
    assert.match(css, /@media print\{[\s\S]*width:210mm!important/);
    assert.match(css, /@media print\{[\s\S]*aside,header,nav,dialog/);
    assert.match(app, /capturePaper\(root, 2\)/);
    assert.match(app, /scale,/);
    assert.match(app, /html2canvas\(paper/);
    assert.match(app, /orientation: 'portrait'/);
    assert.match(app, /format: 'a4'/);
    assert.match(app, /jspdf/);
    assert.match(app, /\/api\/quotations\/export-xlsx/);
    assert.match(html, /jspdf\.umd\.min\.js/);
    assert.doesNotMatch(html, /cdn\.jsdelivr|unpkg\.com|cdnjs/);

    const noCsrf = await fetch(ctx.url + '/api/quotations/export-xlsx', {
      method: 'POST', headers: {Origin: origin, Cookie: ctx.cookie, 'content-type': 'application/json'},
      body: JSON.stringify({payload: payload([{name: '浴巾', unit: '件', price: 9}])}),
    });
    assert.equal(noCsrf.status, 403);

    const exported = await ctx.api('/api/quotations/export-xlsx', 'POST', {
      category: '房務',
      orgName: '洲際',
      columns: ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'unitPrice', 'note'],
      payload: {
        header: {
          companyName: '洲際', clientTaxId: '12345678', contact: '王', phone: '07-123',
          quoteDate: '2026-03-01', validUntil: '2026-03-31', calcMode: 'up', pct: 10,
          previewMode: 'internal',
          columns: ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'unitPrice', 'note'],
          note: '第一行條款\n第二行備註',
          contactWindow: '黃彥銘', contactMobile: '0912-931609',
        },
        sections: [{department: '房務', items: [{name: '浴巾', unit: '件', price: 10, spec: '70x140', note: '含稅前'}]}],
      },
    });
    assert.equal(exported.status, 200, await exported.clone().text());
    assert.match(exported.headers.get('content-type') || '', /spreadsheetml/);
    assert.match(exported.headers.get('content-disposition') || '', /filename\*=UTF-8''/);
    const bytes = Buffer.from(await exported.arrayBuffer());
    assert.ok(bytes.length > 1000);
    assert.equal(bytes.subarray(0, 4).toString('binary'), 'PK\u0003\u0004');

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes);
    const ws = wb.getWorksheet('報價單') || wb.worksheets[0];
    const texts = [];
    ws.eachRow((row) => row.eachCell((cell) => { if (cell.value != null) texts.push(String(cell.value)); }));
    const blob = texts.join('\n');
    for (const expected of [
      '統一編號：96842769  ｜  電話：(07) 375-6936  ｜  傳真：(07) 375-5809',
      '公司地址：高雄市仁武區八德西路81巷63號  ｜  Email：h073756936@gmail.com',
      '報 價 單', 'QUOTATION', '客戶資料  CLIENT INFORMATION', '報價資訊  QUOTE DETAILS',
      '客戶名稱', '洲際', '統一編號', '12345678', '聯 絡 人', '聯絡電話', '電子信箱',
      '製表人', '報價日期', '2026/03/01', '有效期限', '聯絡窗口', '聯絡手機',
      '項次', '品名 / 服務項目', '單位', '單價 (NTD)', '浴巾', '規格', '原價', '漲價', '差價', '備註',
      '交易條款與備註  TERMS & CONDITIONS', '第一行條款', '第二行備註',
      '客戶確認回簽  CLIENT APPROVAL', '報價單位簽章  ISSUED BY',
      '授權簽名 / 公司大小章：_______________________', '業務經辦 / 主管核准：_______________________',
      '確認日期：　　　　年　　　月　　　日', '公司印鑑 / 報價專用章',
    ]) {
      assert.match(blob, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.equal(blob.includes('議價'), false);
    assert.equal(blob.includes('辦公室可愛小夥伴'), false);
    assert.equal(blob.includes('報價單紀錄表'), false);
    const blank = (v) => v == null || v === '';
    let towelRow = null;
    ws.eachRow((row) => {
      row.eachCell((cell) => { if (cell.value === '浴巾') towelRow = row; });
    });
    assert.ok(towelRow);
    assert.equal(blank(ws.getCell(16, 2).value) || ws.getCell(16, 2).value !== '浴巾', true);
    assert.equal(ws.pageSetup.paperSize, 9);
    assert.equal(ws.pageSetup.orientation, 'portrait');
    assert.equal(ws.pageSetup.fitToPage, true);
    assert.equal(ws.pageSetup.fitToWidth, 1);
    assert.equal(Number(ws.pageSetup.fitToHeight || 0), 1);
    const termsCell = [];
    ws.eachRow((row) => row.eachCell((cell) => {
      if (String(cell.value || '').includes('第一行條款')) termsCell.push(cell);
    }));
    assert.equal(termsCell[0].alignment?.wrapText, true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

function loadQuotationApp() {
  const src = readFileSync(path.join(root, 'public/quotation-app.js'), 'utf8');
  const windowObj = {};
  const sandbox = {window: windowObj, document: {}, console};
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);
  return {app: windowObj.CompanyQuotations, src};
}

test('manual item.neg overrides +10% unit price in frontend, official apply, and Excel', async () => {
  const {app, src} = loadQuotationApp();
  assert.equal(typeof app.calcItem, 'function');
  assert.equal(app.calcItem({price: 10, neg: 12}, {calcMode: 'up', pct: 10}).unit, 12);
  assert.equal(app.calcItem({price: 10, neg: ''}, {calcMode: 'up', pct: 10}).unit, 11);
  assert.equal(app.calcItem({price: 10, neg: 12}, {calcMode: 'neg', pct: 10}).unit, 12);
  assert.equal(app.calcItem({price: 10, neg: ''}, {calcMode: 'neg', pct: 10}).unit, 11);
  assert.equal(app.calcItem({price: 10, neg: 12}, {calcMode: 'original', pct: 10}).unit, 10);
  assert.match(src, /name="itemNeg"/);
  assert.match(src, /el\.name === 'pct' \|\| el\.name === 'calcMode'/);
  assert.match(src, /refreshAllItemLive/);

  const preview = previewApply({
    quotation: {
      category: '房務',
      effectiveDate: '2026-08-01',
      payload: {
        header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10},
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 10, neg: 12},
          {name: '枕套', unit: '件', price: 10, neg: ''},
        ]}],
      },
    },
    org: hotel,
    catalog: {sheetPrices: {}, customPrices: {}, rules: [], hotelNames: ['洲際'], warnings: []},
    hotelName: '洲際',
    skipUnchanged: false,
  });
  const byName = Object.fromEntries(preview.items.map((item) => [item.name, item]));
  assert.equal(byName['浴巾'].newPrice, 12);
  assert.equal(byName['枕套'].newPrice, 11);
  assert.deepEqual(preview.sheetRows.find((row) => row[2] === '浴巾'), ['洲際', '房務', '浴巾', 12, '2026-08-01']);
  assert.deepEqual(preview.sheetRows.find((row) => row[2] === '枕套'), ['洲際', '房務', '枕套', 11, '2026-08-01']);

  const ctx = await start();
  try {
    const quote = (await (await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '房務', versionNote: '手改單價', effectiveDate: '2026-08-01',
      payload: {
        header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10},
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 10, neg: 12},
          {name: '枕套', unit: '件', price: 10, neg: ''},
        ]}],
      },
    })).json()).quotation;
    const applied = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/apply', 'POST', {
      confirm: true, hotelName: '洲際', skipUnchanged: false,
    });
    assert.equal(applied.status, 200, await applied.clone().text());
    const org = (await ctx.store.read()).organizations.find((o) => o.id === 'hotel1');
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-08-01'), ['浴巾', 12, '2026-08-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '枕套' && p[2] === '2026-08-01'), ['枕套', 11, '2026-08-01']);
    assert.deepEqual(ctx.appended.find((row) => row[2] === '浴巾' && row[4] === '2026-08-01'), ['洲際', '房務', '浴巾', 12, '2026-08-01']);
    assert.deepEqual(ctx.appended.find((row) => row[2] === '枕套' && row[4] === '2026-08-01'), ['洲際', '房務', '枕套', 11, '2026-08-01']);

    const require = createRequire(path.join(root, 'backend/package.json'));
    const ExcelJS = require('exceljs');
    const exported = await ctx.api('/api/quotations/export-xlsx', 'POST', {
      category: '房務',
      orgName: '洲際',
      columns: ['index', 'name', 'unitPrice'],
      payload: {
        header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10, previewMode: 'customer'},
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 10, neg: 12},
          {name: '枕套', unit: '件', price: 10, neg: ''},
        ]}],
      },
    });
    assert.equal(exported.status, 200, await exported.clone().text());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await exported.arrayBuffer()));
    const ws = wb.getWorksheet('報價單') || wb.worksheets[0];
    const units = [];
    ws.eachRow((row) => {
      const left = String(row.getCell(2).value || '');
      const right = String(row.getCell(6).value || '');
      if (left === '浴巾' || left === '枕套') units.push([left, Number(row.getCell(4).value)]);
      if (right === '浴巾' || right === '枕套') units.push([right, Number(row.getCell(8).value)]);
    });
    assert.deepEqual(units, [['浴巾', 12], ['枕套', 11]]);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('edited 漲價 stays in 漲價, 議價 stays blank, and official price uses 23', async () => {
  const {app, src} = loadQuotationApp();
  const edited = app.calcItem({price: 21, up: 23, neg: ''}, {calcMode: 'up', pct: 10});
  assert.equal(edited.original, 21);
  assert.equal(edited.computedUp, 23.1);
  assert.equal(edited.up, 23);
  assert.equal(edited.diff, 2);
  assert.equal(edited.neg, null);
  assert.equal(edited.hasNeg, false);
  assert.equal(edited.unit, 23);
  const negotiated = app.calcItem({price: 21, up: 23, neg: 22}, {calcMode: 'up', pct: 10});
  assert.equal(negotiated.up, 23);
  assert.equal(negotiated.neg, 22);
  assert.equal(negotiated.unit, 22);
  const legacyNeg = app.calcItem({price: 21, neg: 20}, {calcMode: 'up', pct: 10});
  assert.equal(legacyNeg.up, 23.1);
  assert.equal(legacyNeg.unit, 20);
  assert.match(src, /name="itemUp"/);
  assert.match(src, /data-up-override/);
  assert.match(src, /placeholder="客人填"/);
  assert.doesNotMatch(src, /議價／自訂單價/);

  const preview = previewApply({
    quotation: {
      category: '房務',
      effectiveDate: '2026-08-01',
      payload: {
        header: {companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10},
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 21, up: 23, neg: ''},
          {name: '枕套', unit: '件', price: 21, up: '', neg: ''},
          {name: '床單', unit: '件', price: 21, up: 23, neg: 22},
        ]}],
      },
    },
    org: hotel,
    catalog: {sheetPrices: {}, customPrices: {}, rules: [], hotelNames: ['洲際'], warnings: []},
    hotelName: '洲際',
    skipUnchanged: false,
  });
  const byName = Object.fromEntries(preview.items.map((item) => [item.name, item]));
  assert.equal(byName['浴巾'].newPrice, 23);
  assert.equal(byName['枕套'].newPrice, 23.1);
  assert.equal(byName['床單'].newPrice, 22);
  assert.deepEqual(preview.sheetRows.find((row) => row[2] === '浴巾'), ['洲際', '房務', '浴巾', 23, '2026-08-01']);

  const ctx = await start();
  try {
    const created = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '房務', versionNote: '手改漲價', effectiveDate: '2026-08-01',
      payload: {
        header: {
          companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10, previewMode: 'internal',
          columns: ['index', 'name', 'original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice'],
        },
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 21, up: 23, neg: ''},
          {name: '枕套', unit: '件', price: 21, neg: ''},
        ]}],
      },
    });
    assert.equal(created.status, 200, await created.clone().text());
    const quote = (await created.json()).quotation;
    assert.equal(quote.payload.sections[0].items[0].up, 23);
    assert.equal(quote.payload.sections[0].items[0].neg, '');
    assert.equal(quote.payload.sections[0].items[1].up, '');
    const listed = await (await ctx.api('/api/organizations/hotel1/quotations')).json();
    assert.equal(listed.quotations[0].payload.sections[0].items[0].up, 23);
    assert.equal(listed.quotations[0].payload.sections[0].items[0].neg, '');

    const dup = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/duplicate', 'POST', {versionNote: '複製手改漲價'});
    assert.equal(dup.status, 200);
    const duplicated = (await dup.json()).quotation;
    assert.equal(duplicated.payload.sections[0].items[0].up, 23);
    assert.equal(duplicated.payload.sections[0].items[0].neg, '');

    const applied = await ctx.api('/api/organizations/hotel1/quotations/' + quote.id + '/apply', 'POST', {
      confirm: true, hotelName: '洲際', skipUnchanged: false,
    });
    assert.equal(applied.status, 200, await applied.clone().text());
    const org = (await ctx.store.read()).organizations.find((o) => o.id === 'hotel1');
    assert.deepEqual(org.prices.find((p) => p[0] === '浴巾' && p[2] === '2026-08-01'), ['浴巾', 23, '2026-08-01']);
    assert.deepEqual(org.prices.find((p) => p[0] === '枕套' && p[2] === '2026-08-01'), ['枕套', 23.1, '2026-08-01']);
    assert.deepEqual(ctx.appended.find((row) => row[2] === '浴巾' && row[4] === '2026-08-01'), ['洲際', '房務', '浴巾', 23, '2026-08-01']);

    const require = createRequire(path.join(root, 'backend/package.json'));
    const ExcelJS = require('exceljs');
    const exported = await ctx.api('/api/quotations/export-xlsx', 'POST', {
      category: '房務',
      orgName: '洲際',
      columns: ['index', 'name', 'original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice'],
      payload: {
        header: {
          companyName: '洲際', quoteDate: '2026-03-01', calcMode: 'up', pct: 10, previewMode: 'internal',
          columns: ['index', 'name', 'original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice'],
        },
        sections: [{department: '房務', items: [
          {name: '浴巾', unit: '件', price: 21, up: 23, neg: ''},
        ]}],
      },
    });
    assert.equal(exported.status, 200, await exported.clone().text());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(Buffer.from(await exported.arrayBuffer()));
    const ws = wb.getWorksheet('報價單') || wb.worksheets[0];
    const headers = [];
    ws.getRow(14).eachCell((cell) => { if (cell.value) headers.push(String(cell.value)); });
    assert.equal(headers.includes('原價'), true);
    assert.equal(headers.includes('漲價'), true);
    assert.equal(headers.includes('議價'), true);
    let towel = null;
    ws.eachRow((row, n) => {
      if (n >= 15 && n <= 31) {
        row.eachCell((cell) => { if (cell.value === '浴巾') towel = row; });
      }
    });
    assert.ok(towel);
    const values = [];
    towel.eachCell((cell) => { if (cell.value != null && cell.value !== '') values.push(cell.value); });
    assert.equal(values.includes(21) || values.includes('21'), true);
    assert.equal(values.includes(23) || values.includes('23'), true);
    assert.equal(values.includes(2) || values.includes('2'), true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('customer Excel export matches template widths, heights, two-column grid and blank rows', async () => {
  const require = createRequire(path.join(root, 'backend/package.json'));
  const ExcelJS = require('exceljs');
  const ctx = await start();
  try {
    const items = Array.from({length: 20}, (_, i) => ({
      name: '品項' + (i + 1), unit: '件', price: 10 + i, up: i === 0 ? 23 : '', neg: i === 1 ? 18 : '',
    }));
    const exported = await ctx.api('/api/quotations/export-xlsx', 'POST', {
      category: '制服',
      orgName: '凱悅國際飯店',
      payload: {
        header: {
          companyName: '凱悅國際飯店', clientTaxId: '', contact: '', phone: '', email: '',
          preparer: '陳小姐', quoteDate: '2026-12-18', validUntil: '2027-01-17',
          calcMode: 'up', pct: 10, previewMode: 'customer',
          contactWindow: '黃彥銘', contactMobile: '0912-931609',
        },
        sections: [{department: '制服', items}],
      },
    });
    assert.equal(exported.status, 200, await exported.clone().text());
    const bytes = Buffer.from(await exported.arrayBuffer());
    const samplePath = path.join('/tmp', 'companybrain-quotation-sample.xlsx');
    const {writeFileSync} = await import('node:fs');
    writeFileSync(samplePath, bytes);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes);
    assert.equal(wb.worksheets.length, 1);
    const ws = wb.getWorksheet('報價單');
    assert.ok(ws);
    TEMPLATE_COLUMN_WIDTHS.forEach((width, idx) => {
      assert.ok(Math.abs(Number(ws.getColumn(idx + 1).width) - width) < 0.02, `col ${idx + 1} width ${ws.getColumn(idx + 1).width}`);
    });
    for (const [row, height] of Object.entries(TEMPLATE_ROW_HEIGHTS)) {
      assert.equal(Number(ws.getRow(Number(row)).height), height, `row ${row} height`);
    }
    for (let r = 15; r <= 31; r += 1) assert.equal(Number(ws.getRow(r).height), 24);
    assert.equal(ws.getCell(14, 1).value, '項次');
    assert.equal(ws.getCell(14, 2).value, '品名 / 服務項目');
    assert.equal(ws.getCell(14, 4).value, '單價 (NTD)');
    assert.equal(ws.getCell(14, 5).value, '項次');
    assert.equal(ws.getCell(15, 2).value, '品項1');
    assert.equal(Number(ws.getCell(15, 4).value), 23);
    assert.equal(ws.getCell(16, 2).value, '品項2');
    assert.equal(Number(ws.getCell(16, 4).value), 18);
    assert.equal(ws.getCell(15, 6).value, '品項18');
    assert.equal(ws.getCell(17, 6).value, '品項20');
    assert.equal(ws.getCell(18, 6).value == null || ws.getCell(18, 6).value === '', true);
    assert.equal(Number(ws.getCell(31, 1).value), 17);
    assert.equal(ws.getCell(31, 5).value == null || ws.getCell(31, 5).value === '', true);
    assert.equal(TEMPLATE_ITEM_ROWS, 17);
    assert.equal(ws.getImages().length, 2);
    assert.equal(String(ws.getCell(8, 6).value), '陳小姐');
    assert.equal(String(ws.getCell(9, 6).value), '2026/12/18');
    assert.equal(String(ws.getCell(10, 6).value), '2027/01/17');

    const checked = await ctx.api('/api/quotations/export-xlsx', 'POST', {
      category: '制服',
      orgName: '凱悅國際飯店',
      columns: ['index', 'name', 'unit', 'original', 'up', 'neg', 'unitPrice'],
      payload: {
        header: {
          companyName: '凱悅國際飯店', quoteDate: '2026-12-18', validUntil: '2027-01-17',
          calcMode: 'up', pct: 10, previewMode: 'customer',
          columns: ['index', 'name', 'unit', 'original', 'up', 'neg', 'unitPrice'],
          contactWindow: '黃彥銘', contactMobile: '0912-931609',
        },
        sections: [{department: '制服', items: [
          {name: '浴巾', unit: '件', price: 21, up: 23, neg: ''},
          {name: '枕套', unit: '件', price: 21, up: 23, neg: 22},
        ]}],
      },
    });
    assert.equal(checked.status, 200, await checked.clone().text());
    const checkedWb = new ExcelJS.Workbook();
    await checkedWb.xlsx.load(Buffer.from(await checked.arrayBuffer()));
    const checkedWs = checkedWb.getWorksheet('報價單');
    TEMPLATE_COLUMN_WIDTHS.forEach((width, idx) => {
      assert.ok(Math.abs(Number(checkedWs.getColumn(idx + 1).width) - width) < 0.02);
    });
    for (let r = 15; r <= 31; r += 1) assert.equal(Number(checkedWs.getRow(r).height), 24);
    const checkedHeaders = [];
    checkedWs.getRow(14).eachCell((cell) => { if (cell.value) checkedHeaders.push(String(cell.value)); });
    for (const label of ['項次', '品名 / 服務項目', '單位', '原價', '漲價', '議價', '單價 (NTD)']) {
      assert.equal(checkedHeaders.includes(label), true, label);
    }
    assert.equal(checkedWs.getCell(14, 5).value === '項次', false);
    const checkedRows = {};
    checkedWs.eachRow((row, n) => {
      if (n < 15 || n > 31) return;
      const name = [];
      row.eachCell((cell) => { if (typeof cell.value === 'string' && cell.value) name.push(cell.value); });
      if (name.includes('浴巾') || name.includes('枕套')) checkedRows[name.find((v) => v === '浴巾' || v === '枕套')] = row;
    });
    const towelValues = [];
    checkedRows['浴巾'].eachCell((cell) => towelValues.push(cell.value));
    assert.equal(towelValues.includes(21), true);
    assert.equal(towelValues.includes(23), true);
    assert.equal(towelValues.some((v) => v === '' || v == null), true);
    const pillowValues = [];
    checkedRows['枕套'].eachCell((cell) => pillowValues.push(cell.value));
    assert.equal(pillowValues.includes(22), true);
    assert.match(String(checkedWs.getCell(2, 4).value), /傳真/);
    assert.equal(String(checkedWs.getCell(33, 1).value).includes('交易條款'), true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('production container layout embeds quotation logo and QR in Excel', async () => {
  const dockerfile = readFileSync(path.join(root, 'backend/Dockerfile'), 'utf8');
  const deploy = readFileSync(path.join(root, 'scripts/nas-auto-deploy.py'), 'utf8');
  assert.match(dockerfile, /COPY public \.\/public/);
  assert.match(deploy, /public\/quotation-logo\.jpg/);
  assert.match(deploy, /public\/quotation-qr\.png/);
  assert.equal(readFileSync(path.join(root, 'public/quotation-logo.jpg')).subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), true);
  assert.equal(readFileSync(path.join(root, 'public/quotation-qr.png')).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), true);

  const app = readFileSync(path.join(root, 'public/quotation-app.js'), 'utf8');
  const assets = readFileSync(path.join(root, 'public/quotation-assets.js'), 'utf8');
  assert.match(app, /assets\.logo/);
  assert.match(app, /assets\.qr/);
  assert.match(assets, /logo:"data:image\/jpeg;base64,/);
  assert.match(assets, /qr:"data:image\/png;base64,/);
  assert.doesNotMatch(app, /quotation-logo\.jpg|quotation-qr\.png/);

  const layout = await mkdtemp(path.join(tmpdir(), 'quote-prod-'));
  try {
    await mkdir(path.join(layout, 'public'));
    const {readdirSync} = await import('node:fs');
    for (const name of readdirSync(path.join(root, 'backend'))) {
      if (name.endsWith('.mjs')) await cp(path.join(root, 'backend', name), path.join(layout, name));
    }
    await symlink(path.join(root, 'backend/node_modules'), path.join(layout, 'node_modules'));
    // Current NAS allowlist copies quotation-assets.js, not the image files.
    await cp(path.join(root, 'public/quotation-assets.js'), path.join(layout, 'public/quotation-assets.js'));

    const runExport = (columns) => {
      const script = `
        import {writeFileSync} from 'node:fs';
        import {buildQuotationXlsx} from ${JSON.stringify(path.join(layout, 'quotation-xlsx.mjs'))};
        const built = await buildQuotationXlsx({
          category: '制服',
          orgName: '示意飯店',
          columns: ${JSON.stringify(columns)},
          payload: {
            header: {companyName: '示意飯店', quoteDate: '2026-12-22', calcMode: 'up', pct: 10, previewMode: 'customer', columns: ${JSON.stringify(columns)}},
            sections: [{department: '制服', items: [
              {name: '浴巾', unit: '件', price: 21, up: 23, neg: ''},
              {name: '枕套', unit: '件', price: 21, up: 23, neg: 22},
            ]}],
          },
        });
        writeFileSync(${JSON.stringify(path.join(layout, 'out.xlsx'))}, built.buffer);
        console.log(JSON.stringify({split: built.split, lastCol: built.lastCol}));
      `;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {encoding: 'utf8'});
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout);
    };

    const require = createRequire(path.join(root, 'backend/package.json'));
    const ExcelJS = require('exceljs');
    const logo = readFileSync(path.join(root, 'public/quotation-logo.jpg'));
    const qr = readFileSync(path.join(root, 'public/quotation-qr.png'));

    for (const columns of [
      ['index', 'name', 'unit', 'unitPrice'],
      ['index', 'name', 'unit', 'original', 'up', 'neg', 'unitPrice'],
    ]) {
      const meta = runExport(columns);
      assert.equal(meta.split, columns.length === 4);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(path.join(layout, 'out.xlsx'));
      const ws = wb.getWorksheet('報價單');
      const images = ws.getImages();
      assert.equal(images.length, 2, columns.join(','));
      const media = wb.model.media || [];
      const buffers = media.map((item) => Buffer.from(item.buffer));
      assert.equal(buffers.some((buf) => buf.equals(logo)), true);
      assert.equal(buffers.some((buf) => buf.equals(qr)), true);
      TEMPLATE_COLUMN_WIDTHS.forEach((width, idx) => {
        assert.ok(Math.abs(Number(ws.getColumn(idx + 1).width) - width) < 0.02);
      });
      assert.equal(Number(ws.getRow(15).height), 24);
      const logoRange = images.find((image) => image.range?.tl?.nativeCol === 0 || image.range?.tl?.col < 1);
      const qrRange = images.find((image) => (image.range?.tl?.col ?? 0) > 4);
      assert.ok(logoRange, 'logo sits at the top left');
      assert.ok(qrRange, 'QR sits by the terms block');
    }

    await rm(path.join(layout, 'public/quotation-assets.js'));
    const missing = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import {buildQuotationXlsx} from ${JSON.stringify(path.join(layout, 'quotation-xlsx.mjs'))};
      await buildQuotationXlsx({payload: {header: {companyName: '示意飯店'}, sections: [{items: [{name: '浴巾', price: 21}]}]}});
    `], {encoding: 'utf8'});
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /缺少公司標誌/);
  } finally {
    await rm(layout, {recursive: true, force: true});
  }
});

test('marking 正式報價 auto-writes mapped rows and bulk dry-run does not write', async () => {
  const ctx = await start();
  try {
    const created = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', title: '房務', versionNote: '自動寫入', effectiveDate: '2026-06-01', isOfficial: true,
      payload: payload([{name: '浴巾', unit: '件', price: 9.5}]),
    });
    assert.equal(created.status, 200, await created.clone().text());
    const body = await created.json();
    assert.equal(body.quotation.isOfficial, true);
    assert.ok(body.quotation.appliedAt);
    assert.equal(body.apply.ok, true);
    assert.equal(ctx.appended.length, 1);
    assert.deepEqual(ctx.appended[0], ['洲際', '房務', '浴巾', 9.5, '2026-06-01']);
    const preview = await ctx.api('/api/organizations/hotel1/quotations/' + body.quotation.id + '/preview-apply', 'POST', {});
    assert.equal(preview.status, 200);
    const diff = await preview.json();
    assert.equal(diff.items[0].sheetHotelName, '洲際');
    assert.equal(diff.items[0].sheetItemName, '浴巾');
    const dry = await ctx.api('/api/quotations/price-sheet-sync', 'POST', {});
    assert.equal(dry.status, 200, await dry.clone().text());
    const report = await dry.json();
    assert.equal(report.dryRun, true);
    assert.match(report.report, /洲際/);
    const before = ctx.appended.length;
    const denied = await ctx.api('/api/quotations/price-sheet-sync', 'POST', {apply: true});
    assert.equal(denied.status, 400);
    assert.equal(ctx.appended.length, before);
    const mapping = await ctx.api('/api/quotations/price-sheet-mapping');
    assert.equal(mapping.status, 200);
    const mapped = await mapping.json();
    assert.equal(mapped.defaults.customers.some((row) => row.sheet === '文一'), true);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});

test('save and duplicate always prompt for 版本備註 and cancel aborts cleanly', async () => {
  const {src} = loadQuotationApp();
  assert.match(src, /promptVersionNote: true/);
  assert.match(src, /askVersionNote\('請填寫版本備註（將顯示於版本紀錄）'/);
  assert.match(src, /askVersionNote\('請填寫新版本的版本備註'/);
  assert.match(src, /const note = prompt\(message, defaultNote\)/);
  assert.match(src, /if \(note === null\) return \{cancelled: true\}/);
  assert.match(src, /請填寫版本備註/);
  assert.match(src, /if \(err\.cancelled\) return/);
  assert.match(src, /（複製）/);
  assert.doesNotMatch(src, /prompt\('請填寫版本說明'\)/);
  assert.match(src, /saveDraft\(root, \{effectiveDate: data\.effectiveDate, isOfficial: true\}\)/);
  assert.match(src, /查看寫入差異/);
  assert.match(src, /對到的價格總表名稱/);
  assert.doesNotMatch(src, /data-official[\s\S]{0,400}promptVersionNote: true/);

  const ctx = await start();
  try {
    const app = await (await ctx.api('/quotation-app.js')).text();
    assert.match(app, /data-save/);
    assert.match(app, /promptVersionNote: true/);
    assert.match(app, /請填寫新版本的版本備註/);
    const missing = await ctx.api('/api/organizations/hotel1/quotations', 'POST', {
      category: '房務', versionNote: '   ',
      payload: payload([{name: '浴巾', price: 9}]),
    });
    assert.equal(missing.status, 400);
  } finally {
    ctx.server.close();
    await ctx.db.close();
  }
});
