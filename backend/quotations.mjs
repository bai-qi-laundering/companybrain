import {randomUUID} from 'node:crypto';
import {
  billingHotelLabel, catalogPrice, firestoreConflictRules, formatPriceSheetAppendRow,
  normalizePriceDate, parsePriceCell, sourceLabel,
} from './billing-prices.mjs';
import {
  existingDatedRow, loadDefaultMapping, resolveQuoteTargets, sheetCellValue,
} from './price-sheet-mapping.mjs';

export const QUOTATION_CATEGORIES = ['房務', '餐廳', '制服', '客衣', '其他'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const fail = (message, status = 400) => { throw Object.assign(new Error(message), {status}); };

export const QUOTATION_COLUMN_KEYS = ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice', 'note'];
export const QUOTATION_PRICE_COLUMN_KEYS = ['original', 'up', 'diff', 'neg', 'negdiff'];
export const QUOTATION_TEMPLATE_COLUMNS = ['index', 'name', 'unit', 'unitPrice'];
const OLD_CUSTOMER_DEFAULT_COLUMNS = ['index', 'name', 'spec', 'unit', 'unitPrice', 'note'];
export function defaultQuotationColumns(mode) {
  return mode === 'internal'
    ? ['index', 'name', 'spec', 'unit', 'original', 'up', 'diff', 'note']
    : QUOTATION_TEMPLATE_COLUMNS.slice();
}
export function normalizeQuotationColumns(raw, mode = 'customer') {
  const chosen = Array.isArray(raw) ? raw.filter((key) => QUOTATION_COLUMN_KEYS.includes(key)) : [];
  if (!chosen.length) return defaultQuotationColumns(mode);
  const ordered = QUOTATION_COLUMN_KEYS.filter((key) => chosen.includes(key));
  if (mode !== 'internal' && ordered.length === OLD_CUSTOMER_DEFAULT_COLUMNS.length
    && ordered.every((key, i) => key === OLD_CUSTOMER_DEFAULT_COLUMNS[i])) {
    return defaultQuotationColumns('customer');
  }
  if (chosen.every((key) => QUOTATION_PRICE_COLUMN_KEYS.includes(key))) {
    const base = defaultQuotationColumns(mode).filter((key) => key !== 'unitPrice' || mode !== 'internal');
    return [...base, ...chosen.filter((key) => !base.includes(key))];
  }
  return ordered;
}
export function usesSplitItemTable(columns) {
  const cols = Array.isArray(columns) ? columns : [];
  return cols.length > 0 && cols.every((key) => QUOTATION_TEMPLATE_COLUMNS.includes(key));
}

export const DEFAULT_TERMS = `※報價有效期限：本報價單自報價日起 30天內有效，逾期需重新確認價格。
※付款相關事宜：1.對帳單於每月5日前送達。
　　　　　　　　2.次月31日前以匯款或支票付款。
　　　　　　　　3.支票票期為一個月。
※洗滌物品未列出者，以雙方議價訂定之。
※本公司報價皆不含稅。
※因農曆春節期間（小年夜至初三）因應勞基法。春節期間所有報價單價將調漲 30%。
※目前有服務五星級飯店：然一、洲際、日航、H2O、承億`;

export const QUOTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS cb_quotations (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES cb_organizations(id) ON DELETE CASCADE,
  category text NOT NULL,
  title text NOT NULL DEFAULT '',
  version_note text NOT NULL,
  effective_date date,
  is_official boolean NOT NULL DEFAULT false,
  superseded_at timestamptz,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz,
  applied_summary jsonb
);
CREATE INDEX IF NOT EXISTS cb_quotations_org ON cb_quotations (org_id, created_at DESC);
DROP INDEX IF EXISTS cb_quotations_one_official;
CREATE UNIQUE INDEX IF NOT EXISTS cb_quotations_one_official_date
  ON cb_quotations (org_id, category, effective_date) WHERE is_official;
`;

const text = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const multilineText = (v, max = 4000) => String(v ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').slice(0, max);

export function taipeiToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);
}

export function normalizeOrgPriceDate(value) {
  const raw = String(value ?? '').trim();
  const dashed = normalizePriceDate(raw);
  if (dashed) return dashed;
  const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(raw);
  return match ? normalizePriceDate(`${match[1]}-${match[2]}-${match[3]}`) : null;
}

export function headerNote(raw) {
  const note = multilineText(raw, 4000);
  return note.trim() ? note : DEFAULT_TERMS;
}

/** Classify official quotes for each category against Asia/Taipei today. */
export function classifyOfficialQuotes(quotes, today = taipeiToday()) {
  const official = (quotes || []).filter((q) => q?.isOfficial && q.effectiveDate);
  const byCategory = new Map();
  for (const quote of official) {
    if (!byCategory.has(quote.category)) byCategory.set(quote.category, []);
    byCategory.get(quote.category).push(quote);
  }
  const statusById = {};
  const active = [];
  const scheduled = [];
  const historical = [];
  for (const list of byCategory.values()) {
    const current = list
      .filter((q) => q.effectiveDate <= today)
      .sort((a, b) => String(b.effectiveDate).localeCompare(String(a.effectiveDate)) || String(b.id).localeCompare(String(a.id)))[0] || null;
    for (const quote of list) {
      let status = 'historical';
      if (quote.effectiveDate > today) status = 'scheduled';
      else if (current && quote.id === current.id) status = 'active';
      statusById[quote.id] = status;
      if (status === 'active') active.push(quote);
      else if (status === 'scheduled') scheduled.push(quote);
      else historical.push(quote);
    }
  }
  return {today, statusById, active, scheduled, historical};
}

export function decorateQuotations(quotes, today = taipeiToday()) {
  const classified = classifyOfficialQuotes(quotes, today);
  return {
    today: classified.today,
    quotations: (quotes || []).map((quote) => ({
      ...quote,
      officialStatus: quote.isOfficial ? (classified.statusById[quote.id] || null) : null,
    })),
    officialActive: classified.active,
    officialScheduled: classified.scheduled,
    officialHistorical: classified.historical,
  };
}

/** Resolve currently active vs scheduled org price rows by Asia/Taipei today. */
export function resolveOrgPrices(prices, today = taipeiToday()) {
  const rows = Array.isArray(prices) ? prices.filter((row) => Array.isArray(row) && row[0]) : [];
  const byName = new Map();
  for (const row of rows) {
    if (!byName.has(row[0])) byName.set(row[0], []);
    byName.get(row[0]).push(row);
  }
  const active = [];
  const scheduled = [];
  const historical = [];
  for (const list of byName.values()) {
    const dated = list.map((row) => ({row, date: normalizeOrgPriceDate(row[2])}));
    const current = dated
      .filter((item) => !item.date || item.date <= today)
      .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')))
      .at(-1) || null;
    for (const item of dated) {
      if (item.date && item.date > today) scheduled.push(item.row);
      else if (current && item.row === current.row) active.push(item.row);
      else historical.push(item.row);
    }
  }
  return {today, active, scheduled, historical};
}
const numOrNull = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export function emptyPayload({orgName = '', category = '房務'} = {}) {
  const quoteDate = new Date().toISOString().slice(0, 10);
  return {
    header: {
      companyName: orgName,
      clientTaxId: '',
      quoteDate,
      validUntil: '',
      quoteNo: '',
      contact: '',
      phone: '',
      email: '',
      preparer: '',
      contactWindow: '黃彥銘',
      contactMobile: '0912-931609',
      note: DEFAULT_TERMS,
      calcMode: 'up',
      pct: 0,
      negPct: 0,
    },
    sections: [{department: category, items: []}],
  };
}

export function normalizeItem(raw, fallbackDept) {
  const name = text(raw?.name || raw?.itemName, 80);
  const price = numOrNull(raw?.price ?? raw?.unitPrice);
  return {
    name,
    spec: text(raw?.spec || raw?.size, 120),
    unit: text(raw?.unit, 20) || '件',
    price,
    note: text(raw?.note || raw?.remark, 200),
    department: text(raw?.department || fallbackDept, 40) || fallbackDept,
    up: raw?.up === '' || raw?.up == null ? '' : (numOrNull(raw.up) ?? ''),
    neg: raw?.neg === '' || raw?.neg == null ? '' : (numOrNull(raw.neg) ?? ''),
  };
}

export function normalizePayload(input, {orgName = '', category = '房務'} = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const headerIn = src.header && typeof src.header === 'object' ? src.header : {};
  const calcMode = ['original', 'up', 'neg'].includes(headerIn.calcMode) ? headerIn.calcMode : 'up';
  const header = {
    companyName: text(headerIn.companyName || orgName, 80),
    clientTaxId: text(headerIn.clientTaxId, 20),
    quoteDate: DATE.test(headerIn.quoteDate) ? headerIn.quoteDate : new Date().toISOString().slice(0, 10),
    validUntil: DATE.test(headerIn.validUntil) ? headerIn.validUntil : '',
    validUntilManual: headerIn.validUntilManual === true,
    previewMode: headerIn.previewMode === 'internal' ? 'internal' : 'customer',
    columns: normalizeQuotationColumns(headerIn.columns, headerIn.previewMode === 'internal' ? 'internal' : 'customer'),
    quoteNo: text(headerIn.quoteNo, 40),
    contact: text(headerIn.contact, 40),
    phone: text(headerIn.phone, 40),
    email: text(headerIn.email, 80),
    preparer: text(headerIn.preparer, 40),
    contactWindow: text(headerIn.contactWindow, 40) || '黃彥銘',
    contactMobile: text(headerIn.contactMobile, 40) || '0912-931609',
    note: headerNote(headerIn.note),
    calcMode,
    pct: numOrNull(headerIn.pct) ?? 0,
    negPct: numOrNull(headerIn.negPct) ?? 0,
  };
  const sectionsIn = Array.isArray(src.sections) && src.sections.length ? src.sections : [{department: category, items: []}];
  const sections = sectionsIn.slice(0, 20).map((section) => {
    const department = text(section?.department, 40) || category;
    const items = (Array.isArray(section?.items) ? section.items : []).slice(0, 200).map((item) => normalizeItem(item, department));
    return {department, items};
  });
  return {header, sections};
}

export function flattenItems(payload) {
  const out = [];
  for (const section of payload?.sections || []) {
    for (const item of section.items || []) {
      if (!item?.name) continue;
      out.push({
        ...item,
        department: item.department || section.department,
      });
    }
  }
  return out;
}

function roundHalfUp1(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const sign = n < 0 ? -1 : 1;
  return sign * Math.floor(Math.abs(n) * 10 + 0.5 + 1e-9) / 10;
}

export function hasExplicitPrice(value) {
  return value !== '' && value != null && parsePriceCell(value) !== null;
}

/** 原價 → 漲價（手改優先於漲幅公式）→ 議價（有填才覆寫）。議價空白時不把漲價填進議價欄。 */
export function calcQuotationItem(item, header = {}) {
  const parsed = parsePriceCell(item?.price);
  const original = parsed === null ? 0 : roundHalfUp1(parsed);
  const computedUp = roundHalfUp1(original * (1 + (Number(header.pct) || 0) / 100));
  const hasUp = hasExplicitPrice(item?.up);
  const up = hasUp ? roundHalfUp1(item.up) : computedUp;
  const diff = roundHalfUp1(up - original);
  const hasNeg = hasExplicitPrice(item?.neg);
  const neg = hasNeg ? roundHalfUp1(item.neg) : null;
  const negdiff = hasNeg ? roundHalfUp1(neg - original) : null;
  const calcMode = header.calcMode || 'up';
  const unit = calcMode === 'original' ? original : (hasNeg ? neg : up);
  return {original, computedUp, up, diff, neg, negdiff, unit, hasUp, hasNeg};
}

export function quotedPrice(item, calcMode, header = {}) {
  const original = parsePriceCell(item?.price);
  if (original === null) return null;
  return calcQuotationItem(item, {...header, calcMode: calcMode || header.calcMode || 'up'}).unit;
}

/** Partial update: listed items keep other effective dates; same name+date is replaced. Unlisted prices and all priceNotes stay. */
export function mergeOrgPrices(org, items, effectiveDate) {
  const date = normalizePriceDate(effectiveDate);
  if (!date) fail('啟用日必須是 YYYY-MM-DD');
  const prices = Array.isArray(org.prices) ? org.prices.map((row) => Array.isArray(row) ? [...row] : row) : [];
  const notes = org.priceNotes;
  const seen = new Set();
  for (const item of items) {
    const name = text(item.name, 80);
    const price = parsePriceCell(item.price);
    if (!name || price === null) continue;
    if (seen.has(name)) continue;
    seen.add(name);
    const idx = prices.findIndex((row) => Array.isArray(row) && row[0] === name && normalizeOrgPriceDate(row[2]) === date);
    if (idx >= 0) prices[idx] = [name, price, date];
    else prices.push([name, price, date]);
  }
  return {prices, priceNotes: notes};
}

export function validateQuotationInput(body, {requireNote = true} = {}) {
  const category = text(body?.category, 40);
  if (!category) fail('請選擇部門分類');
  const title = text(body?.title, 80) || `${category}報價`;
  const versionNote = text(body?.versionNote ?? body?.version_note, 200);
  if (requireNote && !versionNote) fail('請填寫版本說明');
  const isOfficial = body?.isOfficial === true || body?.is_official === true;
  const rawDate = body?.effectiveDate ?? body?.effective_date ?? '';
  const effectiveDate = rawDate ? normalizePriceDate(rawDate) : null;
  if (rawDate && !effectiveDate) fail('啟用日必須是 YYYY-MM-DD');
  if (isOfficial && !effectiveDate) fail('正式報價必須填寫啟用日（合約有效日期）');
  return {category, title, versionNote, isOfficial, effectiveDate};
}

function isoDate(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;
  }
  const text = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : normalizePriceDate(text);
}

function rowToQuote(row) {
  if (!row) return null;
  return {
    id: row.id,
    orgId: row.org_id,
    category: row.category,
    title: row.title,
    versionNote: row.version_note,
    effectiveDate: isoDate(row.effective_date),
    isOfficial: row.is_official === true,
    supersededAt: row.superseded_at,
    payload: row.payload,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    appliedAt: row.applied_at,
    appliedSummary: row.applied_summary,
  };
}

export class QuotationStore {
  constructor(pool) { this.pool = pool; this.ready = null; }
  async ensure() {
    if (!this.ready) this.ready = this.pool.query(QUOTATION_SCHEMA).catch((err) => { this.ready = null; throw err; });
    await this.ready;
  }
  async list(orgId) {
    await this.ensure();
    const {rows} = await this.pool.query(
      'SELECT * FROM cb_quotations WHERE org_id=$1 ORDER BY created_at DESC, id DESC', [orgId]);
    return rows.map(rowToQuote);
  }
  async listAll() {
    await this.ensure();
    const {rows} = await this.pool.query('SELECT * FROM cb_quotations ORDER BY org_id, category, effective_date, id');
    return rows.map(rowToQuote);
  }
  async get(orgId, id) {
    await this.ensure();
    const {rows} = await this.pool.query('SELECT * FROM cb_quotations WHERE org_id=$1 AND id=$2', [orgId, id]);
    return rowToQuote(rows[0]);
  }
  async insert(orgId, fields, payload) {
    await this.ensure();
    const id = randomUUID();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      if (fields.isOfficial) await this.supersede(client, orgId, fields.category, fields.effectiveDate);
      const {rows} = await client.query(
        `INSERT INTO cb_quotations (id, org_id, category, title, version_note, effective_date, is_official, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [id, orgId, fields.category, fields.title, fields.versionNote, fields.effectiveDate, fields.isOfficial, payload]);
      await client.query('COMMIT');
      return rowToQuote(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }
  async update(orgId, id, fields, payload) {
    await this.ensure();
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT * FROM cb_quotations WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, id]);
      if (!current.rows[0]) { await client.query('ROLLBACK'); return null; }
      if (fields.isOfficial) await this.supersede(client, orgId, fields.category, fields.effectiveDate, id);
      const {rows} = await client.query(
        `UPDATE cb_quotations SET category=$3, title=$4, version_note=$5, effective_date=$6, is_official=$7,
           superseded_at=CASE WHEN $7 THEN NULL ELSE superseded_at END,
           payload=$8, updated_at=now()
         WHERE org_id=$1 AND id=$2 RETURNING *`,
        [orgId, id, fields.category, fields.title, fields.versionNote, fields.effectiveDate, fields.isOfficial, payload]);
      await client.query('COMMIT');
      return rowToQuote(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally { client.release(); }
  }
  async supersede(client, orgId, category, effectiveDate, exceptId = null) {
    await client.query(
      `UPDATE cb_quotations SET is_official=false, superseded_at=now(), updated_at=now()
       WHERE org_id=$1 AND category=$2 AND is_official=true AND effective_date=$3
         AND ($4::text IS NULL OR id<>$4)`,
      [orgId, category, effectiveDate, exceptId]);
  }
  async markApplied(orgId, id, summary) {
    await this.ensure();
    const {rows} = await this.pool.query(
      `UPDATE cb_quotations SET applied_at=now(), applied_summary=$3, updated_at=now()
       WHERE org_id=$1 AND id=$2 RETURNING *`, [orgId, id, summary]);
    return rowToQuote(rows[0]);
  }
  async markOfficial(orgId, id) {
    const current = await this.get(orgId, id);
    if (!current) return null;
    if (!current.effectiveDate) fail('正式報價必須填寫啟用日（合約有效日期）');
    return this.update(orgId, id, {
      category: current.category,
      title: current.title,
      versionNote: current.versionNote,
      effectiveDate: current.effectiveDate,
      isOfficial: true,
    }, current.payload);
  }
}

export function quotationEffectiveDate(quotation) {
  const official = normalizePriceDate(quotation?.effectiveDate);
  if (official) return {date: official, fallback: ''};
  const quoteDate = normalizePriceDate(quotation?.payload?.header?.quoteDate);
  if (quoteDate) return {date: quoteDate, fallback: '報價沒有啟用日，改用報價日期'};
  return {date: '2000-01-01', fallback: '報價沒有啟用日也沒有報價日期，改用 2000-01-01，讓這筆價格涵蓋既有簽收單'};
}

export function previewApply({quotation, org, catalog, hotelName, skipUnchanged = false, mapping} = {}) {
  const payload = quotation.payload || {};
  const calcMode = payload.header?.calcMode || 'up';
  const dated = quotationEffectiveDate(quotation);
  const effectiveDate = dated.date;
  if (!effectiveDate) fail('正式報價必須填寫啟用日（合約有效日期）');
  const resolvedMap = mapping || catalog?.mapping || loadDefaultMapping();
  const mapped = resolveQuoteTargets({
    org, quotation: {...quotation, payload: {...payload, sections: (payload.sections || []).map((section) => ({
      ...section,
      items: (section.items || []).map((item) => ({
        ...item,
        price: quotedPrice(item, calcMode, payload.header || {}),
      })),
    }))}}, mapping: resolvedMap, catalog, hotelName,
  });
  const itemsByKey = new Map(flattenItems(payload).map((item) => [`${item.department || quotation.category}\t${item.name}`, item]));
  const diffs = [];
  for (const target of mapped.targets) {
    const item = itemsByKey.get(`${target.quoteDepartment}\t${target.quoteItemName}`) || {name: target.quoteItemName, department: target.quoteDepartment};
    const hotelLabel = billingHotelLabel(target.hotelName, target.department);
    const newPrice = quotedPrice(item, calcMode, payload.header || {});
    const sheetCell = sheetCellValue(catalog.sheetRows || [], {
      hotelName: target.hotelName,
      department: target.department,
      itemName: target.itemName,
      date: effectiveDate,
      lookupHotel: target.lookupHotel,
      lookupDepartment: target.lookupDepartment,
    });
    const resolved = catalogPrice({
      hotel: hotelLabel,
      item: target.itemName,
      date: effectiveDate,
      rules: catalog.rules,
      customPrices: catalog.customPrices,
      sheetPrices: catalog.sheetPrices,
    });
    const conflicts = firestoreConflictRules(catalog.rules, hotelLabel, target.itemName, effectiveDate);
    const already = existingDatedRow(catalog.sheetRows || [], {
      hotelName: target.hotelName, department: target.department, itemName: target.itemName, date: effectiveDate, price: newPrice,
    });
    const sheetBlank = Boolean((catalog.sheetRows || []).length) && (!sheetCell.found || sheetCell.blank || sheetCell.price === null);
    let kind = 'new';
    if (sheetBlank) kind = sheetCell.found ? 'blank' : 'new';
    else if (sheetCell.price !== null && newPrice !== null && sheetCell.price === newPrice) kind = 'same';
    else if (sheetCell.price !== null) kind = 'changed';
    else if (resolved.price !== null && newPrice !== null && resolved.price === newPrice) kind = 'same';
    else if (resolved.price !== null) kind = 'changed';
    const currentPrice = sheetCell.price !== null ? sheetCell.price : resolved.price;
    const delta = currentPrice !== null && newPrice !== null ? Math.round((newPrice - currentPrice) * 1000) / 1000 : null;
    const skipSame = skipUnchanged && kind === 'same' && !sheetBlank;
    const skipDup = already.same && !already.conflict;
    diffs.push({
      name: target.quoteItemName,
      department: target.quoteDepartment,
      sheetHotelName: target.hotelName,
      sheetDepartment: target.department,
      sheetItemName: target.itemName,
      spec: item.spec,
      unit: item.unit,
      note: item.note,
      newPrice,
      currentPrice,
      sheetPrice: sheetCell.price,
      sheetBlank,
      sheetFound: sheetCell.found,
      source: resolved.source,
      sourceLabel: sourceLabel(resolved.source),
      kind,
      kindLabel: kind === 'new' ? '新增品項' : kind === 'blank' ? '總表空白，將補上' : kind === 'changed' ? '價格變動' : '價格相同',
      delta,
      skip: skipSame || skipDup || already.conflict || newPrice === null,
      alreadyPresent: skipDup,
      dateConflict: already.conflict,
      conflict: conflicts.length > 0 || already.conflict,
      conflictLabel: already.conflict ? '同日不同價，不寫入' : conflicts.length ? '生效日衝突警示' : '',
      conflicts: conflicts.map((rule) => ({start: rule.start, price: rule.price, key: rule.key})),
      hotelLabel,
      aliasNote: target.aliasNote || '',
    });
  }
  for (const row of mapped.ambiguous) {
    diffs.push({
      name: row.name,
      department: row.department || quotation.category,
      sheetHotelName: row.hotelName || mapped.customer.sheetHotelName || '',
      sheetDepartment: row.sheetDepartment || '',
      sheetItemName: '',
      newPrice: null,
      currentPrice: null,
      sheetPrice: null,
      sheetBlank: true,
      kind: 'ambiguous',
      kindLabel: '名稱不明確，不寫入',
      delta: null,
      skip: true,
      conflict: false,
      conflictLabel: '',
      conflicts: [],
      hotelLabel: '',
      aliasNote: row.reason,
      ambiguous: true,
    });
  }
  const matchedHotel = mapped.customer.sheetHotelName || '';
  return {
    orgId: org.id,
    orgName: org.name,
    matchedHotelName: matchedHotel,
    mappedHotels: [...new Set(diffs.map((d) => d.sheetHotelName).filter(Boolean))],
    hotelNameChoices: catalog.hotelNames,
    category: quotation.category,
    effectiveDate,
    dateFallback: dated.fallback,
    skipUnchanged,
    mappingStatus: mapped.customer.status,
    mappingReason: mapped.customer.reason || '',
    ambiguous: mapped.ambiguous,
    items: diffs,
    counts: {
      new: diffs.filter((d) => d.kind === 'new' || d.kind === 'blank').length,
      changed: diffs.filter((d) => d.kind === 'changed').length,
      same: diffs.filter((d) => d.kind === 'same').length,
      conflict: diffs.filter((d) => d.conflict).length,
      ambiguous: diffs.filter((d) => d.ambiguous).length,
      append: diffs.filter((d) => !d.skip && d.newPrice !== null).length,
    },
    warnings: [
      ...(catalog.warnings || []),
      ...(dated.fallback ? [dated.fallback] : []),
      ...(mapped.customer.reason ? [mapped.customer.reason] : []),
      ...mapped.ambiguous.map((row) => row.reason),
      ...diffs.filter((d) => d.conflict).map((d) => `${d.sheetHotelName}／${d.sheetDepartment}／${d.sheetItemName || d.name}：${d.conflictLabel}`),
    ],
    sheetRows: diffs.filter((d) => !d.skip && d.newPrice !== null && d.sheetHotelName && d.sheetItemName).map((d) => formatPriceSheetAppendRow({
      hotelName: d.sheetHotelName,
      department: d.sheetDepartment,
      itemName: d.sheetItemName,
      price: d.newPrice,
      effectiveDate,
    })),
  };
}

export async function applyOfficialQuote({
  store, quotations, quotation, org, catalog, hotelName, skipUnchanged = false, sheetWriter, actor, mapping,
}) {
  const official = quotation.isOfficial ? quotation : await quotations.markOfficial(org.id, quotation.id);
  if (!official) fail('找不到這份報價', 404);
  const preview = previewApply({quotation: official, org, catalog, hotelName, skipUnchanged, mapping});
  const items = flattenItems(official.payload).map((item) => ({
    ...item,
    price: quotedPrice(item, official.payload?.header?.calcMode, official.payload?.header || {}),
  }));
  const merged = mergeOrgPrices(org, items, preview.effectiveDate);
  const nextOrg = {...org, prices: merged.prices, priceNotes: merged.priceNotes};
  const current = await store.read();
  const saved = await store.save(current.revision, {
    organizations: current.organizations.map((o) => o.id === org.id ? nextOrg : o),
    records: current.records,
    tasks: current.tasks,
  }, actor || 'admin');
  let sheet = {appended: 0, dryRun: true, reason: 'skipped'};
  try {
    sheet = await sheetWriter(preview.sheetRows);
  } catch (err) {
    sheet = {appended: 0, dryRun: false, error: err.message};
  }
  const summary = {
    effectiveDate: preview.effectiveDate,
    matchedHotelName: preview.matchedHotelName,
    orgPricesUpdated: items.filter((i) => i.name && i.price !== null).map((i) => i.name),
    preservedPriceCount: (org.prices || []).filter((row) => Array.isArray(row) && !items.some((i) => i.name === row[0])).length,
    priceNotesPreserved: true,
    sheet,
    previewCounts: preview.counts,
    warnings: preview.warnings,
    mappedHotels: preview.mappedHotels,
    ambiguous: preview.ambiguous,
    appendedRows: preview.sheetRows,
    ok: !sheet.error && !sheet.dryRun && !(preview.ambiguous || []).length,
    sheetError: sheet.error || (sheet.reason === 'no-sa' ? '尚未設定 Google 服務帳戶，價格總表沒有寫入' : (sheet.dryRun ? '價格總表沒有寫入' : '')),
  };
  const applied = await quotations.markApplied(org.id, official.id, summary);
  return {quotation: applied, preview, org: nextOrg, revision: saved.revision, summary};
}

export function parseImportRecords(raw) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = Array.isArray(data) ? data : Array.isArray(data?.quotations) ? data.quotations : [data];
  return list.map((row, index) => {
    if (!row || typeof row !== 'object') fail(`第 ${index + 1} 筆報價格式不正確`);
    const orgId = text(row.orgId || row.org_id, 100);
    if (!orgId) fail(`第 ${index + 1} 筆缺少 org_id`);
    const fields = validateQuotationInput({
      category: row.category,
      title: row.title,
      versionNote: row.versionNote || row.version_note || 'NAS 匯入',
      isOfficial: row.isOfficial === true || row.is_official === true,
      effectiveDate: row.effectiveDate || row.effective_date || '',
    });
    const payload = normalizePayload(row.payload || row, {orgName: row.orgName || '', category: fields.category});
    return {orgId, fields, payload, hotelName: text(row.hotelName || row.billingHotelName, 80)};
  });
}

export async function importQuotations({
  records, store, quotations, catalogForOrg, apply = false, writeBack = false, sheetWriter, actor = 'import',
}) {
  const parsed = parseImportRecords(records);
  const report = [];
  for (const row of parsed) {
    const state = await store.read();
    const org = state.organizations.find((o) => o.id === row.orgId);
    if (!org) {
      report.push({orgId: row.orgId, error: '找不到對象'});
      continue;
    }
    const catalog = catalogForOrg ? await catalogForOrg(org) : {sheetPrices: {}, customPrices: {}, rules: [], hotelNames: [], warnings: []};
    const draft = {
      id: 'import-preview',
      orgId: org.id,
      category: row.fields.category,
      title: row.fields.title,
      versionNote: row.fields.versionNote,
      effectiveDate: row.fields.effectiveDate,
      isOfficial: row.fields.isOfficial,
      payload: row.payload,
    };
    let preview = null;
    if (row.fields.effectiveDate) {
      preview = previewApply({quotation: draft, org, catalog, hotelName: row.hotelName, skipUnchanged: false, mapping: catalog.mapping});
    }
    if (!apply) {
      report.push({orgId: org.id, orgName: org.name, category: row.fields.category, dryRun: true, preview});
      continue;
    }
    const saved = await quotations.insert(org.id, row.fields, row.payload);
    let applied = null;
    if (writeBack && row.fields.isOfficial) {
      applied = await applyOfficialQuote({
        store, quotations, quotation: saved, org, catalog, hotelName: row.hotelName, skipUnchanged: false, sheetWriter, actor, mapping: catalog.mapping,
      });
    }
    report.push({orgId: org.id, quotationId: saved.id, category: saved.category, preview, applied: applied?.summary || null});
  }
  return report;
}
