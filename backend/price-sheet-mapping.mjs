// Brain customer / quotation category / item → 價格總表 names used by sign-offs.
// Defaults live in price-sheet-mapping.json; DB overrides replace matching keys.
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {normalizePriceDate, parsePriceCell} from './billing-prices.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export const MAPPING_SCHEMA = `
CREATE TABLE IF NOT EXISTS cb_price_sheet_mapping (
  id integer PRIMARY KEY CHECK (id = 1),
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

const fold = (value) => String(value || '').normalize('NFKC').toLowerCase().replace(/[\s·・．.（）()／/—–-]/g, '');
const text = (value) => String(value || '').trim();

export function loadDefaultMapping() {
  const candidates = [
    path.join(here, 'price-sheet-mapping.json'),
    path.join(here, '../backend/price-sheet-mapping.json'),
  ];
  for (const file of candidates) {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch { /* try next */ }
  }
  throw new Error('找不到 price-sheet-mapping.json');
}

export function mergeMapping(base, override) {
  const src = base && typeof base === 'object' ? base : {};
  const extra = override && typeof override === 'object' ? override : {};
  const mergeList = (key) => {
    const left = Array.isArray(src[key]) ? src[key] : [];
    const right = Array.isArray(extra[key]) ? extra[key] : [];
    return right.length ? [...right, ...left] : left.slice();
  };
  return {
    version: extra.version || src.version || 1,
    notes: extra.notes || src.notes || '',
    customers: mergeList('customers'),
    departments: mergeList('departments'),
    itemAliases: mergeList('itemAliases'),
    itemExpansions: mergeList('itemExpansions'),
    itemMaps: mergeList('itemMaps'),
    ambiguousItems: mergeList('ambiguousItems'),
  };
}

export class MappingStore {
  constructor(pool) { this.pool = pool; this.ready = null; }
  async ensure() {
    if (!this.ready) this.ready = this.pool.query(MAPPING_SCHEMA).catch((err) => { this.ready = null; throw err; });
    await this.ready;
  }
  async readOverride() {
    await this.ensure();
    const {rows} = await this.pool.query('SELECT payload, updated_at FROM cb_price_sheet_mapping WHERE id=1');
    return rows[0] ? {payload: rows[0].payload, updatedAt: rows[0].updated_at} : {payload: null, updatedAt: null};
  }
  async saveOverride(payload) {
    await this.ensure();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw Object.assign(new Error('對照表必須是 JSON 物件'), {status: 400});
    }
    const {rows} = await this.pool.query(
      `INSERT INTO cb_price_sheet_mapping (id, payload, updated_at) VALUES (1, $1, now())
       ON CONFLICT (id) DO UPDATE SET payload=excluded.payload, updated_at=now()
       RETURNING payload, updated_at`,
      [payload],
    );
    return {payload: rows[0].payload, updatedAt: rows[0].updated_at};
  }
  async load() {
    const defaults = loadDefaultMapping();
    const override = await this.readOverride();
    return {
      defaults,
      override: override.payload,
      updatedAt: override.updatedAt,
      mapping: mergeMapping(defaults, override.payload),
    };
  }
}

function customerRows(mapping) {
  return Array.isArray(mapping?.customers) ? mapping.customers : [];
}

function namesOf(org) {
  return [org?.name, ...(org?.aliases || [])].map(text).filter(Boolean);
}

function neverHits(rule, names) {
  const blocked = (rule?.never || []).map(fold);
  return names.some((name) => blocked.includes(fold(name)));
}

export function resolveCustomer({org, mapping, sheetHotelNames = [], hotelName} = {}) {
  const names = namesOf(org);
  const override = text(hotelName);
  const sheetNames = (sheetHotelNames || []).map(text).filter(Boolean);
  const rules = customerRows(mapping);

  const matchRule = (candidate) => rules.find((rule) => (rule.brain || []).some((name) => fold(name) === fold(candidate)));

  if (override) {
    const blocked = rules.find((rule) => names.some((name) => (rule.brain || []).some((b) => fold(b) === fold(name))) && neverHits(rule, [override]));
    if (blocked) {
      return {
        status: 'ambiguous',
        sheetHotelName: '',
        department: '',
        candidates: [blocked.sheet].filter(Boolean),
        reason: `${org?.name || ''} 不可對到 ${override}`,
      };
    }
  }

  for (const candidate of names) {
    const rule = matchRule(candidate);
    if (!rule) continue;
    if (rule.ambiguous?.length) {
      return {
        status: 'ambiguous',
        sheetHotelName: '',
        department: '',
        candidates: rule.ambiguous,
        reason: rule.reason || `${candidate} 對到多個價格總表名稱`,
      };
    }
    if (rule.sheet) {
      return {status: 'mapped', sheetHotelName: rule.sheet, department: rule.department || '', reason: rule.reason || '', source: 'mapping'};
    }
  }

  const usable = names.filter((name) => !rules.some((rule) => neverHits(rule, [name]) && (rule.brain || []).some((b) => names.some((n) => fold(n) === fold(b)))));
  for (const candidate of usable) {
    const exact = sheetNames.find((name) => name === candidate);
    if (exact) return {status: 'mapped', sheetHotelName: exact, department: '', reason: '', source: 'sheet-exact'};
  }
  for (const candidate of usable) {
    const hits = sheetNames.filter((name) => fold(name) === fold(candidate));
    if (hits.length === 1) return {status: 'mapped', sheetHotelName: hits[0], department: '', reason: '', source: 'sheet-nfkc'};
    if (hits.length > 1) {
      return {status: 'ambiguous', sheetHotelName: '', department: '', candidates: hits, reason: `${candidate} 對到多個價格總表名稱`};
    }
  }

  if (override && sheetNames.includes(override)) {
    return {status: 'mapped', sheetHotelName: override, department: '', reason: '', source: 'override'};
  }

  const fallback = names[0] || override;
  if (fallback) {
    return {
      status: sheetNames.includes(fallback) ? 'mapped' : 'unlisted',
      sheetHotelName: fallback,
      department: '',
      reason: sheetNames.includes(fallback) ? '' : `${fallback} 尚未出現在價格總表，將用這個名稱寫入`,
      source: 'brain-name',
    };
  }
  return {status: 'ambiguous', sheetHotelName: '', department: '', candidates: [], reason: '找不到客戶名稱'};
}

export function expandDepartments({sheetHotelName, department, mapping} = {}) {
  const hotel = text(sheetHotelName);
  const dept = text(department);
  const rules = Array.isArray(mapping?.departments) ? mapping.departments : [];
  const rule = rules.find((row) => fold(row.hotel) === fold(hotel) && fold(row.department) === fold(dept));
  if (rule?.expand?.length) {
    return rule.expand.map((row) => ({
      hotelName: text(row.hotelName) || hotel,
      department: text(row.department) || dept,
      lookupHotel: text(row.lookupHotel) || text(row.hotelName) || hotel,
      lookupDepartment: text(row.lookupDepartment) || text(row.department) || dept,
    }));
  }
  return [{hotelName: hotel, department: dept, lookupHotel: hotel, lookupDepartment: dept}];
}

function sheetItemsFor(rows, hotel, department) {
  const items = [];
  (rows || []).forEach((row, index) => {
    if (index === 0 || !Array.isArray(row)) return;
    if (text(row[0]) !== hotel || text(row[1]) !== department) return;
    const item = text(row[2]);
    if (item && !items.includes(item)) items.push(item);
  });
  return items;
}

function aliasGroup(name, mapping) {
  const key = fold(name);
  for (const pair of mapping?.itemAliases || []) {
    if ((pair || []).some((item) => fold(item) === key)) return pair.map(text).filter(Boolean);
  }
  return [text(name)];
}

export function resolveItemName({itemName, hotelName, department, lookupHotel, lookupDepartment, mapping, sheetRows} = {}) {
  const raw = text(itemName);
  const hotel = text(hotelName);
  const dept = text(department);
  const lookHotel = text(lookupHotel) || hotel;
  const lookDept = text(lookupDepartment) || dept;
  const maps = Array.isArray(mapping?.itemMaps) ? mapping.itemMaps : [];
  const mapped = maps.find((row) => fold(row.hotel) === fold(hotel) && fold(row.department) === fold(dept) && fold(row.from) === fold(raw))
    || maps.find((row) => fold(row.hotel) === fold(lookHotel) && fold(row.department) === fold(lookDept) && fold(row.from) === fold(raw));
  if (mapped?.to) return {status: 'mapped', itemName: mapped.to, reason: ''};

  const ambiguous = (mapping?.ambiguousItems || []).find((row) => fold(row.from) === fold(raw) && (!row.hotel || fold(row.hotel) === fold(hotel)));
  if (ambiguous) return {status: 'ambiguous', itemName: '', reason: ambiguous.reason || `${raw} 品名不明確`};

  const catalog = [
    ...sheetItemsFor(sheetRows, lookHotel, lookDept),
    ...sheetItemsFor(sheetRows, hotel, dept),
  ];
  if (catalog.includes(raw)) return {status: 'mapped', itemName: raw, reason: ''};

  const group = aliasGroup(raw, mapping);
  const hits = [...new Set(group.filter((name) => catalog.includes(name)))];
  if (hits.length === 1) return {status: 'mapped', itemName: hits[0], reason: hits[0] === raw ? '' : `${raw} → ${hits[0]}`};
  if (hits.length > 1) {
    return {status: 'ambiguous', itemName: '', reason: `${raw} 在價格總表同時有 ${hits.join('、')}`};
  }
  if (group.length > 1) {
    const preferred = group.find((name) => name !== raw) || raw;
    if (catalog.length === 0) return {status: 'mapped', itemName: preferred, reason: `${raw} → ${preferred}`};
    return {status: 'ambiguous', itemName: '', reason: `${raw} 在 ${lookHotel} ${lookDept} 找不到 ${group.join('／')}`};
  }
  return {status: 'mapped', itemName: raw, reason: ''};
}

export function expandItems({itemName, price, hotelName, department, mapping, quotationItems} = {}) {
  const rules = Array.isArray(mapping?.itemExpansions) ? mapping.itemExpansions : [];
  const rule = rules.find((row) => fold(row.hotel) === fold(hotelName) && fold(row.department) === fold(department) && fold(row.from) === fold(itemName));
  if (!rule) return {status: 'mapped', items: [{itemName, price}]};
  const sized = (quotationItems || []).filter((item) => (rule.to || []).some((name) => fold(item.name) === fold(name)));
  if (sized.length) {
    const prices = [...new Set(sized.map((item) => item.price).filter((value) => value !== null && value !== undefined))];
    if (sized.length === rule.to.length && prices.length === 1 && Number(prices[0]) === Number(price)) {
      return {status: 'skip', items: [], reason: `${itemName} 已有分尺寸品項，改寫分尺寸列`};
    }
    return {
      status: 'ambiguous',
      items: [],
      reason: `${hotelName} ${department} ${itemName} 同時有不分尺寸與分尺寸價格，無法判斷是否同一價`,
    };
  }
  return {status: 'mapped', items: (rule.to || []).map((name) => ({itemName: name, price}))};
}

export function sheetCellValue(rows, {hotelName, department, itemName, date, lookupHotel, lookupDepartment} = {}) {
  const targets = [
    {hotel: text(hotelName), dept: text(department)},
    {hotel: text(lookupHotel), dept: text(lookupDepartment)},
  ].filter((row) => row.hotel && row.dept);
  const wantedDate = normalizePriceDate(date);
  let undated = {found: false, price: null, blank: false};
  let dated = null;
  (rows || []).forEach((row, index) => {
    if (index === 0 || !Array.isArray(row)) return;
    const hotel = text(row[0]);
    const dept = text(row[1]);
    const item = text(row[2]);
    if (item !== text(itemName)) return;
    if (!targets.some((target) => target.hotel === hotel && target.dept === dept)) return;
    const rawStart = text(row[4]);
    const price = parsePriceCell(row[3]);
    if (!rawStart) {
      undated = {found: true, price, blank: price === null, hotel, department: dept};
      return;
    }
    const start = normalizePriceDate(rawStart);
    if (!start) return;
    if (wantedDate && start > wantedDate) return;
    if (!dated || start > dated.start) dated = {found: true, price, blank: price === null, start, hotel, department: dept};
  });
  if (dated) return dated;
  if (undated.found) return undated;
  return {found: false, price: null, blank: true};
}

export function existingDatedRow(rows, {hotelName, department, itemName, date, price} = {}) {
  const wanted = normalizePriceDate(date);
  let same = false;
  let conflict = false;
  (rows || []).forEach((row, index) => {
    if (index === 0 || !Array.isArray(row)) return;
    if (text(row[0]) !== text(hotelName) || text(row[1]) !== text(department) || text(row[2]) !== text(itemName)) return;
    if (normalizePriceDate(row[4]) !== wanted) return;
    const current = parsePriceCell(row[3]);
    if (current === parsePriceCell(price)) same = true;
    else conflict = true;
  });
  return {same, conflict};
}

export function resolveQuoteTargets({org, quotation, mapping, catalog, hotelName} = {}) {
  const customer = resolveCustomer({org, mapping, sheetHotelNames: catalog?.hotelNames || [], hotelName});
  const payload = quotation?.payload || {};
  const items = [];
  for (const section of payload.sections || []) {
    for (const item of section.items || []) {
      if (!item?.name) continue;
      items.push({...item, department: item.department || section.department || quotation.category});
    }
  }
  const quoted = items.map((item) => ({name: item.name, price: item.price, department: item.department}));
  const targets = [];
  const ambiguous = [];
  if (customer.status === 'ambiguous') {
    ambiguous.push({kind: 'customer', name: org?.name || '', reason: customer.reason, candidates: customer.candidates || []});
    return {customer, targets, ambiguous};
  }
  const hotel = customer.sheetHotelName;
  for (const item of items) {
    const department = customer.department || item.department || quotation.category;
    const branches = expandDepartments({sheetHotelName: hotel, department, mapping});
    for (const branch of branches) {
      const expansion = expandItems({
        itemName: item.name,
        price: item.price,
        hotelName: hotel,
        department: item.department || quotation.category,
        mapping,
        quotationItems: quoted.filter((row) => (row.department || quotation.category) === (item.department || quotation.category)),
      });
      if (expansion.status === 'skip') continue;
      if (expansion.status === 'ambiguous') {
        ambiguous.push({kind: 'item', name: item.name, department: item.department, reason: expansion.reason, hotelName: branch.hotelName});
        continue;
      }
      for (const piece of expansion.items) {
        const named = resolveItemName({
          itemName: piece.itemName,
          hotelName: branch.hotelName,
          department: branch.department,
          lookupHotel: branch.lookupHotel,
          lookupDepartment: branch.lookupDepartment,
          mapping,
          sheetRows: catalog?.sheetRows || [],
        });
        if (named.status === 'ambiguous') {
          ambiguous.push({
            kind: 'item',
            name: item.name,
            department: item.department,
            reason: named.reason,
            hotelName: branch.hotelName,
            sheetDepartment: branch.department,
          });
          continue;
        }
        targets.push({
          quoteItemName: item.name,
          quoteDepartment: item.department,
          hotelName: branch.hotelName,
          department: branch.department,
          itemName: named.itemName,
          lookupHotel: branch.lookupHotel,
          lookupDepartment: branch.lookupDepartment,
          aliasNote: named.reason,
        });
      }
    }
  }
  return {customer, targets, ambiguous};
}
