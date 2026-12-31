import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadDefaultMapping, resolveCustomer, resolveQuoteTargets, expandDepartments, expandItems, resolveItemName,
} from '../backend/price-sheet-mapping.mjs';
import {previewApply} from '../backend/quotations.mjs';
import {buildBulkDiff, formatBulkReport} from '../backend/price-sheet-sync.mjs';
import {sheetPricesFromRows} from '../backend/billing-prices.mjs';

const mapping = loadDefaultMapping();

const sheetRows = [
  ['飯店名稱', '部門分類', '品項名稱', '價格', '啟用日'],
  ['文一', '房務', '床單', '', ''],
  ['文七', '房務', '床單', '', ''],
  ['文旅', '房務', '床單', '10', ''],
  ['秝二', '房務', '床單', '', ''],
  ['秝芯', '房務', '床單', '11', ''],
  ['好六', '房務', '床單', '', ''],
  ['好地方', '房務', '床單', '12', ''],
  ['林森', '餐廳', '檯布', '30', ''],
  ['承億', '房務', '中毛', '5.8', ''],
  ['捷中正', '房務', '足巾', '', ''],
  ['捷站前', '房務', '足巾', '', ''],
  ['富野', '房務', '床單大', '', ''],
  ['富野', '房務', '床單中', '', ''],
  ['富野', '房務', '床單小', '', ''],
  ['富野', '房務', '被套大', '', ''],
  ['富野', '房務', '被套中', '', ''],
  ['富野', '房務', '被套小', '', ''],
  ['富野', '房務', '足巾', '', ''],
  ['富野', '房務', '中毛巾', '', ''],
  ['富野', '房務', '浴巾', '', ''],
  ['富野', '房務', '床單', '11.5', '2027-02-01'],
  ['花季', '餐廳', '口布', '', ''],
  ['花季Ａ館', '房務', '床單', '', ''],
  ['花季Ａ館', '房務', '足巾', '', ''],
  ['花季Ａ館', '房務', '方巾', '', ''],
  ['花季Ａ館', '房務', '中毛巾', '', ''],
  ['花季Ｃ館', '房務', '床單', '', ''],
  ['花季Ｃ館', '房務', '足巾', '', ''],
  ['花季Ｃ館', '房務', '方巾', '', ''],
  ['花季', '房務', '小方巾', '3.4', '2027-01-01'],
  ['花季', '回洗', '羽被', '', ''],
  ['H2O', '回洗', '羽被', '', ''],
];

const catalog = {
  sheetRows,
  sheetPrices: sheetPricesFromRows(sheetRows),
  customPrices: {},
  rules: [],
  hotelNames: [...new Set(sheetRows.slice(1).map((row) => row[0]))],
  warnings: [],
  mapping,
};

function org(name, aliases = []) {
  return {id: name, name, kind: '飯店', aliases, prices: [], priceNotes: ''};
}

test('known customer names map to sign-off sheet names and never guess blocked aliases', () => {
  assert.equal(resolveCustomer({org: org('旅居文旅一心館'), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '文一');
  assert.equal(resolveCustomer({org: org('旅居文旅七賢館'), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '文七');
  assert.equal(resolveCustomer({org: org('秝芯駁二館'), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '秝二');
  assert.equal(resolveCustomer({org: org('好地方六合館'), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '好六');
  assert.equal(resolveCustomer({org: org('雅樂十刻', ['雅樂林森', '林森']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '雅樂十刻');
  assert.notEqual(resolveCustomer({org: org('雅樂十刻', ['雅樂林森']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '林森');
  assert.equal(resolveCustomer({org: org('雅樂廚苑'), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '雅樂廚苑');
  assert.equal(resolveCustomer({org: org('夏登', ['承億 夏登', '承億']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '夏登');
  assert.notEqual(resolveCustomer({org: org('夏登', ['承億 夏登']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '承億');
  assert.equal(resolveCustomer({org: org('捷絲旅中正館', ['捷中正']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '捷中正');
  assert.equal(resolveCustomer({org: org('捷絲旅站前館', ['捷站前']), mapping, sheetHotelNames: catalog.hotelNames}).sheetHotelName, '捷站前');
  const jie = resolveCustomer({org: org('捷絲旅'), mapping, sheetHotelNames: catalog.hotelNames});
  assert.equal(jie.status, 'ambiguous');
  assert.deepEqual(jie.candidates, ['捷中正', '捷站前']);
});

test('花季 房務 expands to A館 and C館 billing labels; item aliases follow sheet names', () => {
  const branches = expandDepartments({sheetHotelName: '花季', department: '房務', mapping});
  assert.deepEqual(branches.map((row) => `${row.hotelName} ${row.department}`), ['花季 A館 房務', '花季 C館 房務']);
  const named = resolveItemName({
    itemName: '小方巾', hotelName: '花季', department: 'A館 房務',
    lookupHotel: '花季Ａ館', lookupDepartment: '房務', mapping, sheetRows,
  });
  assert.equal(named.itemName, '方巾');
  const foot = resolveItemName({
    itemName: '足布', hotelName: '花季', department: 'A館 房務',
    lookupHotel: '花季Ａ館', lookupDepartment: '房務', mapping, sheetRows,
  });
  assert.equal(foot.itemName, '足巾');
  const towel = resolveItemName({
    itemName: '中毛', hotelName: '富野', department: '房務', mapping, sheetRows,
  });
  assert.equal(towel.itemName, '中毛巾');
});

test('富野 床單/被套 expand only when the quotation has one price for all sizes', () => {
  const one = expandItems({
    itemName: '床單', price: 11.5, hotelName: '富野', department: '房務', mapping,
    quotationItems: [{name: '床單', price: 11.5}],
  });
  assert.deepEqual(one.items.map((row) => row.itemName), ['床單大', '床單中', '床單小']);
  const mixed = expandItems({
    itemName: '床單', price: 11.5, hotelName: '富野', department: '房務', mapping,
    quotationItems: [{name: '床單', price: 11.5}, {name: '床單大', price: 12}],
  });
  assert.equal(mixed.status, 'ambiguous');
});

test('羽被 vs 羽毛被 is listed when the sheet has neither name for that department', () => {
  const hit = resolveItemName({
    itemName: '羽毛被', hotelName: '花季', department: '回洗', mapping, sheetRows,
  });
  assert.equal(hit.itemName, '羽被');
  const miss = resolveItemName({
    itemName: '羽被', hotelName: '富野', department: '房務', mapping, sheetRows,
  });
  assert.equal(miss.status, 'ambiguous');
});

test('preview writes mapped sheet names, fills blanks, and does not skip same resolved price', () => {
  const preview = previewApply({
    quotation: {
      category: '房務',
      effectiveDate: '2026-06-01',
      payload: {
        header: {companyName: '旅居文旅一心館', calcMode: 'original'},
        sections: [{department: '房務', items: [{name: '床單', unit: '件', price: 10}]}],
      },
    },
    org: org('旅居文旅一心館'),
    catalog,
    mapping,
    skipUnchanged: false,
  });
  assert.equal(preview.matchedHotelName, '文一');
  assert.deepEqual(preview.sheetRows[0], ['文一', '房務', '床單', 10, '2026-06-01']);
  assert.equal(preview.items[0].sheetBlank, true);

  const same = previewApply({
    quotation: {
      category: '房務',
      effectiveDate: '2026-06-01',
      payload: {
        header: {companyName: '文旅', calcMode: 'original'},
        sections: [{department: '房務', items: [{name: '床單', unit: '件', price: 10}]}],
      },
    },
    org: org('文旅'),
    catalog,
    mapping,
    skipUnchanged: false,
  });
  assert.equal(same.items[0].kind, 'same');
  assert.equal(same.sheetRows.length, 1);
});

test('bulk diff covers current official quotes, 富野/花季 corrections, and stays append-only', () => {
  const organizations = [
    org('旅居文旅一心館'),
    org('富野'),
    org('花季'),
    org('雅樂十刻', ['雅樂林森']),
    org('夏登', ['承億 夏登']),
  ];
  const quotations = [
    {
      id: 'wen', orgId: '旅居文旅一心館', category: '房務', isOfficial: true, effectiveDate: '2026-01-01',
      payload: {header: {calcMode: 'original', quoteDate: '2025-12-01'}, sections: [{department: '房務', items: [{name: '床單', price: 9}]}]},
    },
    {
      id: 'fy', orgId: '富野', category: '房務', isOfficial: true, effectiveDate: '2027-02-01', appliedAt: '2026-12-21',
      payload: {header: {calcMode: 'original'}, sections: [{department: '房務', items: [
        {name: '床單', price: 11.5}, {name: '被套', price: 32}, {name: '足布', price: 7},
      ]}]},
    },
    {
      id: 'hj', orgId: '花季', category: '房務', isOfficial: true, effectiveDate: '2027-01-01', appliedAt: '2026-12-21',
      payload: {header: {calcMode: 'original'}, sections: [{department: '房務', items: [
        {name: '床單', price: 13.3}, {name: '小方巾', price: 3.4}, {name: '足布', price: 6.5},
      ]}]},
    },
    {
      id: 'yale', orgId: '雅樂十刻', category: '餐廳', isOfficial: true, effectiveDate: '2026-03-01',
      payload: {header: {calcMode: 'original'}, sections: [{department: '餐廳', items: [{name: '檯布', price: 30}]}]},
    },
    {
      id: 'xiadeng', orgId: '夏登', category: '餐廳', isOfficial: true, effectiveDate: '2026-03-01',
      payload: {header: {calcMode: 'original'}, sections: [{department: '餐廳', items: [{name: '口布', price: 4}]}]},
    },
  ];
  const diff = buildBulkDiff({organizations, quotations, catalog, mapping, today: '2026-12-31'});
  const report = formatBulkReport(diff);
  assert.match(report, /dry-run/);
  assert.match(report, /文一/);
  assert.equal(diff.customers.find((row) => row.orgName === '旅居文旅一心館').matchedHotelName, '文一');
  const fuyano = diff.sheetRows.filter((row) => row[0] === '富野' && row[4] === '2027-02-01');
  assert.deepEqual(fuyano.filter((row) => row[2].startsWith('床單')).map((row) => row[2]).sort(), ['床單中', '床單大', '床單小'].sort());
  assert.equal(fuyano.some((row) => row[2] === '床單'), false);
  assert.equal(fuyano.some((row) => row[2] === '足巾' && row[3] === 7), true);
  const flower = diff.sheetRows.filter((row) => row[4] === '2027-01-01');
  assert.equal(flower.some((row) => row[0] === '花季' && row[1] === 'A館 房務' && row[2] === '方巾'), true);
  assert.equal(flower.some((row) => row[0] === '花季' && row[1] === 'C館 房務' && row[2] === '足巾'), true);
  assert.equal(flower.some((row) => row[0] === '花季' && row[1] === '房務' && row[2] === '小方巾'), false);
  assert.equal(diff.sheetRows.some((row) => row[0] === '林森'), false);
  assert.equal(diff.sheetRows.some((row) => row[0] === '承億'), false);
  assert.equal(diff.sheetRows.some((row) => row[0] === '雅樂十刻' && row[2] === '檯布'), true);
  assert.equal(diff.sheetRows.some((row) => row[0] === '夏登' && row[2] === '口布'), true);
  const blank = diff.customers.find((row) => row.orgName === '旅居文旅一心館').rows[0];
  assert.equal(blank.sheetBlank, true);
  assert.equal(blank.effectiveDate, '2026-01-01');
});

test('resolveQuoteTargets lists ambiguous 捷絲旅 instead of writing both branches', () => {
  const mapped = resolveQuoteTargets({
    org: org('捷絲旅'),
    quotation: {category: '房務', payload: {sections: [{department: '房務', items: [{name: '床單', price: 10}]}]}},
    mapping,
    catalog,
  });
  assert.equal(mapped.customer.status, 'ambiguous');
  assert.equal(mapped.targets.length, 0);
});
