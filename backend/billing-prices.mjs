// Read-only billed-price resolution matching hotellinen_service price-catalog.js.
// Precedence: dated rules (start <= date; Firestore wins same-day ties) → undated custom_prices → undated 價格總表.
// Never writes Firestore custom_prices. Sheet writes are append-only elsewhere.
import {getAccessToken, DATASTORE_READ_SCOPE, fetchSheetValues} from './google-sa.mjs';
import {decodeFields} from './finance-revenue.mjs';

export const DEFAULT_PRICE_SHEET_ID = '1AI3RjKdCf5jtLYn7jJf2bYo9e_yaDUdQk7nklzsooBk';
export const PRICE_SHEET_TAB = '價格總表';
export const FIRESTORE_PROJECT = process.env.FINANCE_FIRESTORE_PROJECT || 'hotel-inventory-3a1ad';

export function priceSheetId(env = process.env) {
  return String(env.QUOTATION_SHEET_ID || env.PRICE_SHEET_ID || DEFAULT_PRICE_SHEET_ID).trim() || DEFAULT_PRICE_SHEET_ID;
}

export function parsePriceCell(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value === null || value === undefined) return null;
  const text = String(value).trim()
    .replace(/,/g, '')
    .replace(/＄/g, '$')
    .replace(/^NT\$/i, '')
    .replace(/^\$/, '')
    .replace(/元$/, '')
    .trim();
  if (text === '') return null;
  const price = Number(text);
  return Number.isFinite(price) ? price : null;
}

export function normalizePriceDate(value) {
  const text = String(value ?? '').trim();
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (date.getUTCFullYear() !== Number(y) || date.getUTCMonth() + 1 !== Number(m) || date.getUTCDate() !== Number(d)) return null;
  return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
}

export function sheetPricesFromRows(rows) {
  const prices = {};
  (rows || []).forEach((row, index) => {
    if (index === 0 || !Array.isArray(row)) return;
    const hotel = String(row[0] ?? '').trim();
    const dept = String(row[1] ?? '').trim();
    const item = String(row[2] ?? '').trim();
    const price = parsePriceCell(row[3]);
    if (!hotel || !item || price === null) return;
    const combined = dept && dept !== hotel ? `${hotel} ${dept}` : hotel;
    const key = `${combined}_${item}`;
    const rawStart = String(row[4] ?? '').trim();
    if (!rawStart || !/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(rawStart)) {
      if (prices[key] && typeof prices[key] === 'object') {
        if (parsePriceCell(prices[key].baseline) === null) prices[key].baseline = price;
      } else prices[key] = price;
      return;
    }
    const start = normalizePriceDate(rawStart);
    if (!start) throw new Error(`價格總表第 ${index + 1} 列生效日無效，請填 YYYY-MM-DD`);
    if (!prices[key] || typeof prices[key] !== 'object') {
      prices[key] = {baseline: parsePriceCell(prices[key]), history: []};
    }
    const duplicate = prices[key].history.find((rule) => rule.start === start);
    if (duplicate && duplicate.price !== price) throw new Error(`價格總表第 ${index + 1} 列有同品項同生效日的不同價格`);
    if (!duplicate) prices[key].history.push({start, price});
  });
  return prices;
}

function lookup(map, key) {
  if (!map || !Object.prototype.hasOwnProperty.call(map, key)) return null;
  const value = map[key];
  return parsePriceCell(value && typeof value === 'object' ? value.baseline : value);
}

function guestLaundryLabels(hotel, deptName = '') {
  const name = String(hotel || '').trim();
  const dept = String(deptName || '').trim();
  const labels = [];
  const add = (label) => {
    const text = String(label || '').trim();
    if (text && !labels.includes(text)) labels.push(text);
  };
  if (dept.includes('客衣')) add(name.endsWith('客衣') ? name : `${name} ${dept}`.trim());
  if (/(?:^|\s)客衣$/.test(name)) add(name);
  return labels;
}

function sheetPriceForDate(value, date) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') return parsePriceCell(value);
  const dated = normalizePriceDate(date);
  const history = Array.isArray(value.history) ? value.history : [];
  if (dated) {
    const match = history
      .filter((rule) => normalizePriceDate(rule?.start) && rule.start <= dated && parsePriceCell(rule.price) !== null)
      .sort((a, b) => String(b.start).localeCompare(String(a.start)))[0];
    if (match) return parsePriceCell(match.price);
  }
  return parsePriceCell(value.baseline);
}

export function guestLaundryUniformPrice(record, sheetPrices) {
  const hotel = record && typeof record === 'object' ? record.hotel : record;
  const dept = record && typeof record === 'object' ? record.deptName : '';
  const date = record && typeof record === 'object' ? record.date : null;
  if (!sheetPrices) return null;
  for (const label of guestLaundryLabels(hotel, dept)) {
    const key = `${label}_統一折扣`;
    if (!Object.prototype.hasOwnProperty.call(sheetPrices, key)) continue;
    const price = sheetPriceForDate(sheetPrices[key], date);
    if (price !== null) return price;
  }
  return null;
}

function flowerBranchLabels(hotel) {
  const name = String(hotel || '').trim();
  if (name === '承億 健身房') return ['承億 健身房 健身房', '承億健身房 健身房'];
  if (name === '承億 休閒') return ['承億 休閒 休閒', '承億休閒 休閒'];
  if (name === '日航 休閒中心') return ['日航 休閒中心 休閒中心', '日航休閒中心 休閒中心'];
  if (name === '日航 休閒中心 特處') return ['日航休閒中心 特處'];
  return [];
}

function priceHotels(hotel) {
  const name = String(hotel || '').trim();
  const labels = [name];
  for (const extra of flowerBranchLabels(name)) {
    if (extra && !labels.includes(extra)) labels.push(extra);
  }
  return labels;
}

function effectiveRule(catalog, hotel, item, date) {
  if (!normalizePriceDate(date)) return null;
  let chosen = null;
  for (const label of priceHotels(hotel)) {
    const key = `${label}_${item}`;
    const sheet = catalog?.sheetPrices?.[key];
    const sheetRules = sheet && typeof sheet === 'object' && Array.isArray(sheet.history) ? sheet.history : [];
    const match = [
      ...sheetRules.map((rule) => ({...rule, source: 'sheet-effective', priority: 0})),
      ...(catalog?.rules || []).filter((rule) => rule?.key === key).map((rule) => ({...rule, source: 'effective', priority: 1})),
    ].filter((rule) => normalizePriceDate(rule.start) && rule.start <= date && parsePriceCell(rule.price) !== null)
      .sort((a, b) => b.start.localeCompare(a.start) || b.priority - a.priority)[0] || null;
    if (!match) continue;
    if (!chosen || match.start > chosen.start || (match.start === chosen.start && match.priority > chosen.priority)) chosen = match;
  }
  return chosen;
}

export function catalogPrice({hotel, item, date = null, rules = [], customPrices = {}, sheetPrices = {}} = {}) {
  const uniform = guestLaundryUniformPrice({hotel, date}, sheetPrices);
  if (uniform !== null) return {price: uniform, source: 'sheet-unified'};
  const effective = effectiveRule({rules, sheetPrices}, hotel, item, date);
  if (effective) return {price: parsePriceCell(effective.price), source: effective.source};
  for (const label of priceHotels(hotel)) {
    const exact = `${label}_${item}`;
    const unified = `${label}_統一折扣`;
    const custom = lookup(customPrices, exact);
    if (custom !== null) return {price: custom, source: 'firebase'};
    const sheet = lookup(sheetPrices, exact);
    if (sheet !== null) return {price: sheet, source: 'sheet'};
    const customUnified = lookup(customPrices, unified);
    if (customUnified !== null) return {price: customUnified, source: 'firebase-unified'};
    const sheetUnified = lookup(sheetPrices, unified);
    if (sheetUnified !== null) return {price: sheetUnified, source: 'sheet-unified'};
  }
  return {price: null, source: 'missing'};
}

export function billingHotelLabel(hotelName, department) {
  const hotel = String(hotelName || '').trim();
  const dept = String(department || '').trim();
  if (!hotel) return '';
  if (!dept || dept === hotel) return hotel;
  return `${hotel} ${dept}`;
}

export function sourceLabel(source) {
  return {
    'sheet-effective': '價格總表',
    effective: 'finance_effective_prices',
    firebase: 'custom_prices',
    sheet: '價格總表',
    'firebase-unified': 'custom_prices',
    'sheet-unified': '價格總表',
    missing: '',
  }[source] || '';
}

export function hotelNamesFromSheet(rows) {
  const names = [];
  (rows || []).forEach((row, index) => {
    if (index === 0 || !Array.isArray(row)) return;
    const hotel = String(row[0] ?? '').trim();
    if (hotel && !names.includes(hotel)) names.push(hotel);
  });
  return names;
}

const normalizeName = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s·・．.（）()／/—–-]/g, '');

export function matchBillingHotelName(org, sheetHotelNames = []) {
  const candidates = [org?.name, ...(org?.aliases || [])].filter(Boolean);
  const names = sheetHotelNames.filter(Boolean);
  for (const candidate of candidates) {
    const exact = names.find((n) => n === candidate);
    if (exact) return exact;
  }
  for (const candidate of candidates) {
    const key = normalizeName(candidate);
    const hit = names.find((n) => normalizeName(n) === key);
    if (hit) return hit;
  }
  for (const candidate of candidates) {
    const key = normalizeName(candidate);
    if (key.length < 2) continue;
    const hits = names.filter((n) => {
      const nk = normalizeName(n);
      return nk.includes(key) || key.includes(nk);
    });
    if (hits.length === 1) return hits[0];
  }
  return candidates[0] || '';
}

export function firestoreConflictRules(rules, hotelLabel, itemName, effectiveDate) {
  const key = `${hotelLabel}_${itemName}`;
  return (rules || []).filter((rule) => rule && rule.key === key && normalizePriceDate(rule.start) && rule.start >= effectiveDate);
}

export async function fetchFirestoreDoc({project = FIRESTORE_PROJECT, path, fetchImpl = fetch, token} = {}) {
  const access = token || await getAccessToken({fetchImpl, scope: DATASTORE_READ_SCOPE});
  if (!access) return {ok: false, reason: 'no-sa', data: null};
  const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(project)}/databases/(default)/documents/${path}`;
  const res = await fetchImpl(url, {headers: {authorization: 'Bearer ' + access}, signal: AbortSignal.timeout(20000)});
  if (res.status === 404) return {ok: true, reason: '', data: {}};
  if (res.status === 403) return {ok: false, reason: 'forbidden', data: null};
  if (!res.ok) return {ok: false, reason: 'http-' + res.status, data: null};
  const doc = await res.json();
  return {ok: true, reason: '', data: decodeFields(doc.fields || {})};
}

export async function loadBillingCatalog({
  fetchImpl = fetch,
  sheetClient,
  firestoreClient,
  env = process.env,
} = {}) {
  const warnings = [];
  let sheetRows = [];
  let customPrices = {};
  let rules = [];
  const spreadsheetId = priceSheetId(env);

  try {
    if (sheetClient?.readPriceSheet) sheetRows = await sheetClient.readPriceSheet();
    else sheetRows = await fetchSheetValues({spreadsheetId, sheetTab: PRICE_SHEET_TAB, fetchImpl});
  } catch (err) {
    warnings.push(err.message || '無法讀取價格總表');
  }

  try {
    if (firestoreClient?.readCustomPrices) customPrices = await firestoreClient.readCustomPrices() || {};
    else {
      const doc = await fetchFirestoreDoc({path: 'inventory_config/custom_prices', fetchImpl});
      if (!doc.ok) warnings.push(doc.reason === 'no-sa' ? '尚未設定 Google 服務帳戶，無法讀取 custom_prices' : '無法讀取 custom_prices');
      else customPrices = doc.data?.prices && typeof doc.data.prices === 'object' ? doc.data.prices : {};
    }
  } catch (err) {
    warnings.push(err.message || '無法讀取 custom_prices');
  }

  try {
    if (firestoreClient?.readEffectivePrices) rules = await firestoreClient.readEffectivePrices() || [];
    else {
      const doc = await fetchFirestoreDoc({path: 'inventory_config/finance_effective_prices', fetchImpl});
      if (!doc.ok) warnings.push(doc.reason === 'no-sa' ? '尚未設定 Google 服務帳戶，無法讀取 finance_effective_prices' : '無法讀取 finance_effective_prices');
      else rules = Array.isArray(doc.data?.rules) ? doc.data.rules : [];
    }
  } catch (err) {
    warnings.push(err.message || '無法讀取 finance_effective_prices');
  }

  let sheetPrices = {};
  try { sheetPrices = sheetPricesFromRows(sheetRows); }
  catch (err) { warnings.push(err.message || '價格總表格式不正確'); }

  return {
    sheetRows,
    sheetPrices,
    customPrices,
    rules,
    hotelNames: hotelNamesFromSheet(sheetRows),
    warnings,
    spreadsheetId,
  };
}

/** Append-only payload. Date stays YYYY-MM-DD text. Never edits existing rows. */
export function formatPriceSheetAppendRow({hotelName, department, itemName, price, effectiveDate}) {
  const date = normalizePriceDate(effectiveDate);
  if (!date) throw new Error('啟用日必須是 YYYY-MM-DD');
  const amount = parsePriceCell(price);
  if (amount === null) throw new Error('價格不正確');
  return [String(hotelName || '').trim(), String(department || '').trim(), String(itemName || '').trim(), amount, date];
}

export async function appendPriceSheetRows({spreadsheetId, rows, fetchImpl = fetch, token, sheetClient} = {}) {
  if (!rows?.length) return {appended: 0, dryRun: false};
  if (sheetClient?.appendPriceRows) return sheetClient.appendPriceRows(rows);
  const access = token || await getAccessToken({fetchImpl});
  if (!access) return {appended: 0, dryRun: true, reason: 'no-sa'};
  const id = spreadsheetId || priceSheetId();
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(id)
    + '/values/' + encodeURIComponent("'" + PRICE_SHEET_TAB + "'!A1")
    + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS&includeValuesInResponse=false';
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {Authorization: 'Bearer ' + access, 'content-type': 'application/json'},
    body: JSON.stringify({majorDimension: 'ROWS', values: rows}),
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 403) throw new Error('服務帳戶沒有編輯價格總表的權限，請把服務帳戶改成編輯者。');
  if (!res.ok) throw new Error('寫入價格總表失敗（' + res.status + '）');
  const data = await res.json();
  return {appended: rows.length, dryRun: false, updatedRange: data.updates?.updatedRange || ''};
}
