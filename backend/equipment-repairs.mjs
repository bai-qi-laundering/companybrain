import {randomUUID} from 'node:crypto';
import {AppError, dateOK} from './domain.mjs';
import {equipmentRetryable} from './equipment-client.mjs';

export const MACHINE_CATEGORIES = ['機器修繕費', '零件、備品'];
const METADATA_PREFIX = 'FACTORY_EQUIPMENT_METADATA_V1\n';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REPAIR_TYPES = new Set(['故障', '維修']);
const REPAIR_STATUSES = new Set(['待修', '處理中', '已修復']);
export const repairTypeOf = (record) => (record?.type === '故障' ? '故障' : '維修');
export const repairStatusOf = (record) => (REPAIR_STATUSES.has(record?.status) ? record.status : '');
const SCHEMA = `
CREATE TABLE IF NOT EXISTS cb_equipment_repairs (
  id text PRIMARY KEY,
  org_id text NOT NULL,
  equipment_id text NOT NULL,
  equipment_name text NOT NULL DEFAULT '',
  idempotency_key text UNIQUE,
  payload jsonb NOT NULL,
  sync_status text NOT NULL DEFAULT 'pending',
  sync_error text,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cb_equipment_repairs_org ON cb_equipment_repairs(org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cb_equipment_repairs_due ON cb_equipment_repairs(sync_status, next_attempt);
`;

export function taipeiToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);
}

export function vendorKey(value) {
  return String(value || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
    .replace(/(?:股份有限公司|有限公司|企業社|公司)$/u, '');
}

export function orgVendorKeys(org) {
  const names = [org?.name, ...(Array.isArray(org?.aliases) ? org.aliases : [])];
  const keys = [];
  for (const name of names) {
    const key = vendorKey(name);
    if (key.length >= 2 && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

/** 一筆維修只對到一家設備商。名稱或別名完全相同優先；否則用最長且唯一的包含關係。關鍵字不算。 */
export function matchVendorOrg(vendorText, organizations = []) {
  const key = vendorKey(vendorText);
  if (key.length < 2) return null;
  const scored = [];
  for (const org of organizations) {
    if (org?.kind !== '設備商') continue;
    for (const nameKey of orgVendorKeys(org)) {
      if (nameKey === key) scored.push({id: org.id, score: 1000 + nameKey.length});
      else if (key.includes(nameKey) || nameKey.includes(key)) scored.push({id: org.id, score: nameKey.length});
    }
  }
  if (!scored.length) return null;
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = scored[0];
  if (scored.some((item) => item.id !== top.id && item.score === top.score)) return null;
  return top.id;
}

export function machineVendor(row) {
  const notes = String(row?.notes || '');
  if (!notes.startsWith(METADATA_PREFIX)) return '';
  try {
    const meta = JSON.parse(notes.slice(METADATA_PREFIX.length));
    return typeof meta.vendor === 'string' ? meta.vendor.trim() : '';
  } catch { return ''; }
}

export function readLayout(body) {
  const positions = Array.isArray(body?.positions) ? body.positions : [];
  return positions.map((row) => ({
    id: String(row?.id ?? '').trim(),
    name: String(row?.name || row?.id || '').trim() || String(row?.id ?? '').trim(),
    type: String(row?.type || ''),
    kind: String(row?.kind || ''),
    status: String(row?.status || ''),
    vendor: machineVendor(row),
    repairs: Array.isArray(row?.repairs) ? row.repairs.filter((item) => item && typeof item === 'object') : [],
  })).filter((machine) => machine.id && machine.id.length <= 100 && !/[\u0000-\u001f\\/]/.test(machine.id));
}

export function findRepairInLayout(machines, id) {
  for (const machine of machines) {
    for (const repair of machine.repairs) {
      if (repair?.id === id) {
        return {
          machine,
          repair,
          vendorText: String(repair.vendor || '').trim() || machine.vendor || '',
        };
      }
    }
  }
  return null;
}

function cleanText(value, max, label, {required = false} = {}) {
  const text = String(value ?? '').trim();
  if (required && !text) throw new AppError(400, `請填寫${label}`);
  if (text.length > max) throw new AppError(400, `${label}太長`);
  return text;
}

function cleanEquipmentId(value) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 100 || /[\u0000-\u001f\\/]/.test(id)) throw new AppError(400, '請選擇機台');
  return id;
}

function optionalType(value) {
  if (value == null || value === '') return undefined;
  if (!REPAIR_TYPES.has(value)) throw new AppError(400, '類型只能是故障或維修');
  return value;
}

function optionalStatus(value) {
  if (value == null || value === '') return undefined;
  if (!REPAIR_STATUSES.has(value)) throw new AppError(400, '狀態只能是待修、處理中或已修復');
  return value;
}

export function buildRepairRecord(input, {org, actor, now = new Date(), existing = null} = {}) {
  if (!org || org.kind !== '設備商') throw new AppError(400, '只能記在設備商');
  const id = String(input?.idempotencyKey || existing?.id || '').trim();
  if (!existing && !UUID_V4.test(id)) throw new AppError(400, '請重試一次');
  if (!id || id.length > 100 || /[\u0000-\u001f\\/]/.test(id)) throw new AppError(400, '這筆編號無法修改');
  const today = taipeiToday(now);
  const date = String(input?.date || '');
  if (!dateOK(date) || date > today) throw new AppError(400, '請填寫有效的維修日期，不能晚於今天');
  const amountRaw = input?.amount;
  let cost = null;
  if (amountRaw !== null && amountRaw !== undefined && amountRaw !== '') {
    const amount = Number(amountRaw);
    if (!Number.isFinite(amount) || amount < 0) throw new AppError(400, '金額不能小於 0');
    cost = Math.round(amount * 100) / 100;
  }
  const equipmentId = cleanEquipmentId(input?.equipmentId);
  const equipmentName = cleanText(input?.equipmentName || equipmentId, 200, '機台名稱') || equipmentId;
  const record = {
    id,
    date,
    issue: cleanText(input?.issue, 4000, '故障與處理', {required: true}),
    parts: cleanText(input?.parts, 2000, '更換零件'),
    notes: cleanText(input?.notes, 4000, '備註'),
    cost,
    currency: 'TWD',
    vendor: cleanText(org.name, 200, '廠商', {required: true}),
    recorder: cleanText(input?.technician, 100, '維修師傅', {required: true}),
    createdAt: existing?.createdAt && Number.isFinite(Date.parse(existing.createdAt)) ? existing.createdAt : new Date(now).toISOString(),
  };
  const type = optionalType(input?.type);
  const status = optionalStatus(input?.status);
  const reporter = cleanText(input?.reporter, 100, '回報人');
  if (type) record.type = type;
  if (status) record.status = status;
  if (reporter) record.reporter = reporter;
  if (existing) {
    if (!type) record.type = repairTypeOf(existing);
    if (!status && input?.status !== '' && repairStatusOf(existing)) record.status = repairStatusOf(existing);
    if (!reporter && input?.reporter !== '' && existing.reporter) record.reporter = String(existing.reporter);
    record.updatedAt = new Date(now).toISOString();
  }
  return {
    id,
    orgId: org.id,
    equipmentId,
    equipmentName,
    idempotencyKey: id,
    equipment: record,
    actor: String(actor || '').slice(0, 100) || 'admin',
  };
}

export function sameRepairIntent(a, b) {
  if (!a || !b) return false;
  const keys = ['id', 'date', 'issue', 'parts', 'notes', 'cost', 'currency', 'vendor', 'recorder'];
  return keys.every((key) => a[key] === b[key]) && repairTypeOf(a) === repairTypeOf(b) && repairStatusOf(a) === repairStatusOf(b) && String(a.reporter || '') === String(b.reporter || '');
}

export function retryDelayMs(attempts) {
  const steps = [15_000, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
  return steps[Math.min(Math.max(attempts, 1), steps.length) - 1];
}

export function cleanMachines(value) {
  if (value == null || value === '') return [];
  if (!Array.isArray(value)) throw new AppError(400, '機台格式不正確');
  if (value.length > 12) throw new AppError(400, '一次最多選 12 台機器');
  const seen = new Set();
  return value.map((item) => {
    const id = cleanEquipmentId(item?.id);
    if (seen.has(id)) return null;
    seen.add(id);
    return {id, name: cleanText(item?.name || id, 200, '機台名稱') || id};
  }).filter(Boolean);
}

export function cleanRepairLink(value) {
  if (value == null || value === '' || value === false) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new AppError(400, '維修紀錄格式不正確');
  const id = String(value.id || '').trim();
  if (!UUID_V4.test(id)) throw new AppError(400, '請選擇有效的維修紀錄');
  return {
    id,
    equipmentId: cleanEquipmentId(value.equipmentId),
    equipmentName: cleanText(value.equipmentName || value.equipmentId, 200, '機台名稱') || cleanEquipmentId(value.equipmentId),
    date: dateOK(value.date) ? value.date : null,
    issue: cleanText(value.issue, 500, '故障與處理'),
  };
}

/** 科目不是機器修繕費或零件、備品時清掉機台。這些欄位只做對帳，不產生損益。 */
export function applyMachineFields(fields, body) {
  if (!MACHINE_CATEGORIES.includes(fields.category)) {
    fields.machines = [];
    fields.repairLink = null;
    return fields;
  }
  if (body.machines !== undefined) fields.machines = cleanMachines(body.machines);
  else if (!Array.isArray(fields.machines)) fields.machines = [];
  if (body.repairLink !== undefined) fields.repairLink = cleanRepairLink(body.repairLink);
  else if (fields.repairLink) fields.repairLink = cleanRepairLink(fields.repairLink);
  else fields.repairLink = null;
  return fields;
}

export class RepairStore {
  constructor(pool) { this.pool = pool; this.ready = false; }
  async ensure() {
    if (this.ready) return;
    await this.pool.query(SCHEMA);
    await this.pool.query(`ALTER TABLE cb_equipment_repairs ADD COLUMN IF NOT EXISTS sync_action text NOT NULL DEFAULT 'upsert'`);
    await this.pool.query(`ALTER TABLE cb_equipment_repairs ADD COLUMN IF NOT EXISTS on_equipment boolean NOT NULL DEFAULT false`);
    await this.pool.query(`UPDATE cb_equipment_repairs SET on_equipment=true WHERE sync_status='synced' AND on_equipment=false`);
    this.ready = true;
  }
  async byKey(key) {
    await this.ensure();
    return (await this.pool.query('SELECT * FROM cb_equipment_repairs WHERE idempotency_key=$1', [key])).rows[0] || null;
  }
  async get(id) {
    await this.ensure();
    return (await this.pool.query('SELECT * FROM cb_equipment_repairs WHERE id=$1', [id])).rows[0] || null;
  }
  async listOrg(orgId) {
    await this.ensure();
    return (await this.pool.query('SELECT * FROM cb_equipment_repairs WHERE org_id=$1 ORDER BY created_at DESC', [orgId])).rows;
  }
  async due(now, limit, orgId = null) {
    await this.ensure();
    if (orgId) {
      return (await this.pool.query(
        `SELECT * FROM cb_equipment_repairs WHERE sync_status='pending' AND next_attempt<=$1 AND org_id=$3 ORDER BY next_attempt, created_at LIMIT $2`,
        [now, limit, orgId],
      )).rows;
    }
    return (await this.pool.query(
      `SELECT * FROM cb_equipment_repairs WHERE sync_status='pending' AND next_attempt<=$1 ORDER BY next_attempt, created_at LIMIT $2`,
      [now, limit],
    )).rows;
  }
  async insert(row) {
    await this.ensure();
    const payload = {equipment: row.equipment};
    const inserted = await this.pool.query(
      `INSERT INTO cb_equipment_repairs(id, org_id, equipment_id, equipment_name, idempotency_key, payload, sync_status, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending',$7)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [row.id, row.orgId, row.equipmentId, row.equipmentName, row.idempotencyKey, JSON.stringify(payload), row.actor],
    );
    if (inserted.rows[0]) return {row: inserted.rows[0], created: true};
    const existing = await this.byKey(row.idempotencyKey);
    if (!existing) throw new AppError(409, '這筆維修正在儲存，請再試一次');
    if (existing.org_id !== row.orgId || existing.equipment_id !== row.equipmentId || !sameRepairIntent(existing.payload?.equipment, row.equipment)) {
      throw new AppError(409, '這次的內容和上次送出的不同，請重新整理後再記一筆');
    }
    return {row: existing, created: false};
  }
  async markSynced(id) {
    await this.pool.query(`UPDATE cb_equipment_repairs SET sync_status='synced', sync_error=NULL, on_equipment=true, sync_action='upsert', updated_at=now() WHERE id=$1`, [id]);
  }
  async markPending(id, message, delayMs) {
    await this.pool.query(
      `UPDATE cb_equipment_repairs
       SET sync_status='pending', sync_error=$2, attempts=attempts+1, next_attempt=now() + ($3::int * interval '1 millisecond'), updated_at=now()
       WHERE id=$1`,
      [id, String(message || '').slice(0, 300), delayMs],
    );
  }
  async markError(id, message) {
    await this.pool.query(
      `UPDATE cb_equipment_repairs SET sync_status='error', sync_error=$2, updated_at=now() WHERE id=$1`,
      [id, String(message || '').slice(0, 300)],
    );
  }
  async queueNow(id) {
    await this.pool.query(
      `UPDATE cb_equipment_repairs SET sync_status='pending', sync_error=NULL, next_attempt=now(), updated_at=now() WHERE id=$1 AND sync_status<>'synced'`,
      [id],
    );
  }
  async replaceContent(id, {equipmentId, equipmentName, equipment, previousEquipmentId = null}) {
    await this.ensure();
    await this.pool.query(
      `UPDATE cb_equipment_repairs
       SET equipment_id=$2, equipment_name=$3, payload=$4::jsonb, sync_action='upsert', sync_status='pending', sync_error=NULL, attempts=0, next_attempt=now(), updated_at=now()
       WHERE id=$1`,
      [id, equipmentId, equipmentName, JSON.stringify({equipment, previousEquipmentId})],
    );
  }
  async insertExisting(row, {onEquipment, action = 'upsert'}) {
    await this.ensure();
    const payload = {equipment: row.equipment, previousEquipmentId: row.previousEquipmentId || null};
    const inserted = await this.pool.query(
      `INSERT INTO cb_equipment_repairs(id, org_id, equipment_id, equipment_name, idempotency_key, payload, sync_status, sync_action, on_equipment, created_by)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,'pending',$7,$8,$9)
       ON CONFLICT (id) DO NOTHING
       RETURNING *`,
      [row.id, row.orgId, row.equipmentId, row.equipmentName, row.idempotencyKey, JSON.stringify(payload), action, onEquipment, row.actor],
    );
    if (!inserted.rows[0]) throw new AppError(409, '這筆維修正在處理，請再試一次');
    return inserted.rows[0];
  }
  async markRemote(id) {
    await this.pool.query(`UPDATE cb_equipment_repairs SET on_equipment=true, updated_at=now() WHERE id=$1`, [id]);
  }
  async clearPrevious(id) {
    await this.pool.query(`UPDATE cb_equipment_repairs SET payload=payload - 'previousEquipmentId', updated_at=now() WHERE id=$1`, [id]);
  }
  async markDeleting(id) {
    await this.pool.query(
      `UPDATE cb_equipment_repairs SET sync_action='delete', sync_status='pending', sync_error=NULL, attempts=0, next_attempt=now(), updated_at=now() WHERE id=$1`,
      [id],
    );
  }
  async remove(id) {
    await this.pool.query(`DELETE FROM cb_equipment_repairs WHERE id=$1`, [id]);
  }
}

const PHOTO_URL = /^https?:\/\/\S+$/i;

/** Keep only absolute photo links. Older equipment backends omit photos; bad values are dropped. */
export function publicPhotos(repair) {
  if (!Array.isArray(repair?.photos)) return [];
  const photos = [];
  const seen = new Set();
  for (const photo of repair.photos) {
    if (!photo || typeof photo !== 'object') continue;
    const url = String(photo.url || '').trim();
    if (!PHOTO_URL.test(url) || url.length > 2000 || /[<>"']/.test(url) || seen.has(url)) continue;
    seen.add(url);
    const item = {id: String(photo.id || '').slice(0, 80) || 'photo-' + (photos.length + 1), url};
    const thumb = String(photo.thumbnailUrl || '').trim();
    if (PHOTO_URL.test(thumb) && thumb.length <= 2000 && !/[<>"']/.test(thumb)) item.thumbnailUrl = thumb;
    const createdAt = String(photo.createdAt || '').trim();
    if (createdAt) item.createdAt = createdAt.slice(0, 40);
    const by = String(photo.by || '').trim();
    if (by) item.by = by.slice(0, 100);
    photos.push(item);
    if (photos.length >= 30) break;
  }
  return photos;
}

function publicFromLocal(row) {
  const equipment = row.payload?.equipment || {};
  return {
    id: row.id,
    equipmentId: row.equipment_id,
    equipmentName: row.equipment_name,
    date: equipment.date || '',
    technician: equipment.recorder || '',
    issue: equipment.issue || '',
    parts: equipment.parts || '',
    notes: equipment.notes || '',
    amount: equipment.cost ?? null,
    vendor: equipment.vendor || '',
    type: repairTypeOf(equipment),
    status: repairStatusOf(equipment),
    reporter: String(equipment.reporter || ''),
    photos: [],
    source: 'companybrain',
    syncStatus: row.sync_status,
    syncAction: row.sync_action || 'upsert',
    syncError: row.sync_error || '',
  };
}

function publicFromRemote(machine, repair, vendorText) {
  return {
    id: String(repair.id),
    equipmentId: machine.id,
    equipmentName: machine.name,
    date: String(repair.date || ''),
    technician: String(repair.recorder || ''),
    issue: String(repair.issue || ''),
    parts: String(repair.parts || ''),
    notes: String(repair.notes || ''),
    amount: typeof repair.cost === 'number' && Number.isFinite(repair.cost) ? repair.cost : null,
    vendor: vendorText,
    type: repairTypeOf(repair),
    status: repairStatusOf(repair),
    reporter: String(repair.reporter || ''),
    photos: publicPhotos(repair),
    source: 'equipment',
    syncStatus: 'synced',
    syncAction: 'upsert',
    syncError: '',
  };
}

export async function loadLayout(equipment) {
  if (!equipment?.configured?.()) return {online: false, configured: false, machines: [], message: '尚未在 NAS 設定設備系統網址（EQUIPMENT_API_URL）'};
  try {
    const machines = readLayout(await equipment.listLayout());
    return {online: true, configured: true, machines, message: ''};
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '設備系統連不上';
    return {online: false, configured: true, machines: [], message};
  }
}

async function hold(repairs, row, error) {
  const message = error instanceof Error && error.message ? error.message : '寫入設備系統失敗';
  if (equipmentRetryable(error)) {
    const latest = await repairs.get(row.id);
    await repairs.markPending(row.id, message, retryDelayMs((latest?.attempts || 0) + 1));
    return {status: 'pending', offline: error.code !== 'unconfigured', message};
  }
  await repairs.markError(row.id, message);
  return {status: 'error', offline: false, message};
}

async function dropPreviousMachine(repairs, equipment, row) {
  const previous = row.payload?.previousEquipmentId;
  if (!previous || previous === row.equipment_id) return;
  try {
    await equipment.deleteRepair(previous, row.id);
  } catch (error) {
    if (error?.code !== 'not_found') throw error;
  }
  await repairs.clearPrevious(row.id);
}

export async function syncOne(repairs, equipment, row) {
  if (row.sync_action === 'delete') {
    if (!row.on_equipment) {
      await repairs.remove(row.id);
      return {status: 'deleted', offline: false};
    }
    try {
      await equipment.deleteRepair(row.equipment_id, row.id);
      await dropPreviousMachine(repairs, equipment, row);
      await repairs.remove(row.id);
      return {status: 'deleted', offline: false};
    } catch (error) {
      if (error?.code === 'not_found') {
        await repairs.remove(row.id);
        return {status: 'deleted', offline: false};
      }
      return hold(repairs, row, error);
    }
  }
  const record = row.payload?.equipment;
  if (!record) {
    await repairs.markError(row.id, '這筆維修內容不完整');
    return {status: 'error', offline: false};
  }
  try {
    if (row.on_equipment) {
      try {
        await equipment.updateRepair(row.equipment_id, record);
      } catch (error) {
        if (error?.code !== 'not_found') throw error;
        await equipment.saveRepair(row.equipment_id, record);
      }
    } else {
      await equipment.saveRepair(row.equipment_id, record);
    }
    await repairs.markRemote(row.id);
    await dropPreviousMachine(repairs, equipment, row);
    await repairs.markSynced(row.id);
    return {status: 'synced', offline: false};
  } catch (error) {
    return hold(repairs, row, error);
  }
}

export async function flushPending(repairs, equipment, {now = new Date(), limit = 5, orgId = null, forceId = null} = {}) {
  let rows = [];
  if (forceId) {
    const row = await repairs.get(forceId);
    if (row && row.sync_status !== 'synced') rows = [row];
  } else {
    rows = await repairs.due(now, limit, orgId);
  }
  let offline = false;
  for (const row of rows) {
    if (offline) break;
    const result = await syncOne(repairs, equipment, row);
    if (result.offline) offline = true;
  }
  return {offline};
}

async function invoicesForOrg(pool, orgId) {
  try {
    const rows = (await pool.query(
      `SELECT id, fields FROM fin_documents
       WHERE status='filed' AND fields->>'orgId'=$1 AND fields->>'category' IN ('機器修繕費', '零件、備品')
       ORDER BY filed_at DESC NULLS LAST LIMIT 200`,
      [orgId],
    )).rows;
    return rows.map((row) => {
      const fields = row.fields || {};
      const link = fields.repairLink || null;
      return {
        id: row.id,
        invoiceNumber: fields.invoiceNumber || '',
        category: fields.category || '',
        total: fields.total ?? null,
        date: fields.date || fields.month || '',
        machines: Array.isArray(fields.machines) ? fields.machines : [],
        repairId: link?.id || null,
      };
    });
  } catch { return []; }
}

export function mergeRepairs({localRows, machines, org, organizations, invoices = []}) {
  const byId = new Map();
  const known = new Set();
  for (const row of localRows) {
    known.add(row.id);
    if ((row.sync_action || 'upsert') === 'delete' && row.sync_status !== 'error') continue;
    byId.set(row.id, publicFromLocal(row));
  }
  for (const machine of machines) {
    for (const repair of machine.repairs) {
      if (typeof repair?.id !== 'string' || !repair.id) continue;
      const vendorText = String(repair.vendor || '').trim() || machine.vendor || '';
      if (matchVendorOrg(vendorText, organizations) !== org.id) continue;
      const photos = publicPhotos(repair);
      if (known.has(repair.id) || byId.has(repair.id)) {
        const current = byId.get(repair.id);
        if (current && photos.length) current.photos = photos;
        continue;
      }
      byId.set(repair.id, publicFromRemote(machine, repair, vendorText));
    }
  }
  const repairs = [...byId.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)));
  for (const repair of repairs) {
    repair.invoices = invoices.filter((item) => item.repairId === repair.id).map((item) => ({
      id: item.id, invoiceNumber: item.invoiceNumber, category: item.category, total: item.total, date: item.date,
    }));
  }
  return {
    repairs,
    unlinkedInvoices: invoices.filter((item) => !item.repairId || !known.has(item.repairId)),
  };
}

export async function listVendorRepairs({repairs, equipment, org, organizations, pool}) {
  await flushPending(repairs, equipment, {orgId: org.id, limit: 5});
  const layout = await loadLayout(equipment);
  const localRows = await repairs.listOrg(org.id);
  const invoices = pool ? await invoicesForOrg(pool, org.id) : [];
  const merged = mergeRepairs({localRows, machines: layout.machines, org, organizations, invoices});
  return {
    ...merged,
    machines: layout.machines.map(({id, name, type, kind, status}) => ({id, name, type, kind, status})),
    online: layout.online,
    configured: layout.configured,
    message: layout.message,
  };
}

export async function createVendorRepair({repairs, equipment, org, input, actor, now}) {
  const draft = buildRepairRecord(input, {org, actor, now});
  const layout = await loadLayout(equipment);
  if (layout.online && !layout.machines.some((machine) => machine.id === draft.equipmentId)) {
    throw new AppError(400, '設備系統沒有這台機器，請重新選擇');
  }
  const {row} = await repairs.insert(draft);
  if (row.sync_status !== 'synced') await syncOne(repairs, equipment, row);
  const saved = await repairs.get(row.id);
  return {
    repair: publicFromLocal(saved),
    online: layout.online,
    message: saved.sync_status === 'synced' ? '已寫入這家設備商，也寫入設備系統。' : (saved.sync_error || '已先記在這家設備商，設備系統稍後會再試。'),
  };
}

function remoteOwnedBy(found, org, organizations) {
  if (!found) return false;
  return matchVendorOrg(found.vendorText, organizations) === org.id;
}

export async function updateVendorRepair({repairs, equipment, org, organizations, id, input, actor, now}) {
  const layout = await loadLayout(equipment);
  let row = await repairs.get(id);
  if (row?.sync_action === 'delete') throw new AppError(400, '這筆正在刪除，請稍後再改');
  if (row && row.org_id !== org.id) throw new AppError(400, '這筆維修不是這家廠商的');
  let existing = row?.payload?.equipment || null;
  let remoteMachineId = null;
  if (!row) {
    const found = layout.online ? findRepairInLayout(layout.machines, id) : null;
    if (!remoteOwnedBy(found, org, organizations)) throw new AppError(layout.online ? 404 : 400, layout.online ? '找不到這筆維修' : '設備系統連不上，這筆還沒寫進公司大腦，暫時不能改');
    existing = found.repair;
    remoteMachineId = found.machine.id;
  }
  const draft = buildRepairRecord({...input, idempotencyKey: id}, {org, actor, now, existing});
  if (layout.online && !layout.machines.some((machine) => machine.id === draft.equipmentId)) {
    throw new AppError(400, '設備系統沒有這台機器，請重新選擇');
  }
  let previousEquipmentId = null;
  if (row?.on_equipment) {
    const currentRemote = row.payload?.previousEquipmentId || row.equipment_id;
    previousEquipmentId = currentRemote !== draft.equipmentId ? currentRemote : null;
  } else if (!row && remoteMachineId && remoteMachineId !== draft.equipmentId) {
    previousEquipmentId = remoteMachineId;
  }
  if (row) await repairs.replaceContent(row.id, {...draft, previousEquipmentId});
  else await repairs.insertExisting({...draft, previousEquipmentId}, {onEquipment: true});
  const savedRow = await repairs.get(id);
  await syncOne(repairs, equipment, savedRow);
  const saved = await repairs.get(id);
  return {
    repair: publicFromLocal(saved),
    message: saved.sync_status === 'synced' ? '已更新這家設備商，也更新設備系統。' : (saved.sync_error || '已先改在這家設備商，設備系統稍後會再試。'),
  };
}

export async function deleteVendorRepair({repairs, equipment, org, organizations, id, actor}) {
  const layout = await loadLayout(equipment);
  let row = await repairs.get(id);
  if (row && row.org_id !== org.id) throw new AppError(400, '這筆維修不是這家廠商的');
  if (!row) {
    const found = layout.online ? findRepairInLayout(layout.machines, id) : null;
    if (!remoteOwnedBy(found, org, organizations)) throw new AppError(layout.online ? 404 : 400, layout.online ? '找不到這筆維修' : '設備系統連不上，這筆還沒寫進公司大腦，暫時不能刪');
    const equipmentRecord = {...found.repair, id};
    row = await repairs.insertExisting({
      id,
      orgId: org.id,
      equipmentId: found.machine.id,
      equipmentName: found.machine.name,
      idempotencyKey: id,
      equipment: equipmentRecord,
      actor: actor || 'admin',
    }, {onEquipment: true, action: 'delete'});
  } else if (!row.on_equipment) {
    await repairs.remove(row.id);
    return {ok: true, message: '已刪除。'};
  } else {
    await repairs.markDeleting(row.id);
    row = await repairs.get(id);
  }
  const result = await syncOne(repairs, equipment, row);
  if (result.status === 'deleted') return {ok: true, message: '已刪除，設備系統上的同一筆也刪了。'};
  if (result.status === 'pending') return {ok: true, message: '已從這家設備商刪除，設備系統稍後會再刪。'};
  return {ok: true, message: result.message || '刪除沒有完成，請再試一次。'};
}

export async function retryVendorRepair({repairs, equipment, id}) {
  const row = await repairs.get(id);
  if (!row) throw new AppError(404, '找不到這筆維修');
  if (row.sync_status !== 'synced') {
    await repairs.queueNow(id);
    const again = await repairs.get(id);
    await syncOne(repairs, equipment, again);
  }
  const saved = await repairs.get(id);
  if (!saved) return {ok: true, repair: null, message: '已刪除，設備系統上的同一筆也刪了。'};
  return {repair: publicFromLocal(saved), message: saved.sync_status === 'synced' ? '已寫入設備系統。' : (saved.sync_error || '設備系統仍連不上，已保留這筆，稍後會再試。')};
}

export async function assertInvoiceRepairLink(fields, {organizations = [], equipment, repairs}) {
  if (!Array.isArray(fields.machines)) fields.machines = [];
  if (!fields.repairLink) return fields;
  if (!fields.orgId) throw new AppError(400, '要對維修紀錄，請先選這張發票的廠商');
  const org = organizations.find((item) => item.id === fields.orgId);
  if (!org) throw new AppError(400, '找不到這家廠商');
  const link = fields.repairLink;
  const local = repairs ? await repairs.get(link.id) : null;
  if (local && local.org_id !== org.id) throw new AppError(400, '這筆維修不是這家廠商的');
  let remote = null;
  let online = false;
  if (equipment?.configured?.()) {
    try {
      remote = findRepairInLayout(readLayout(await equipment.listLayout()), link.id);
      online = true;
    } catch (error) {
      if (error instanceof AppError) throw error;
    }
  }
  if (remote) {
    const owner = matchVendorOrg(remote.vendorText, organizations);
    if (owner && owner !== org.id) throw new AppError(400, '這筆維修在設備系統裡是另一家廠商的');
    if (!owner && !(local && local.org_id === org.id)) throw new AppError(400, '這筆維修的廠商名稱對不到這家');
  } else if (online && !local) {
    throw new AppError(400, '設備系統裡找不到這筆維修紀錄');
  }
  if (!fields.machines.some((machine) => machine.id === link.equipmentId)) {
    fields.machines = [...fields.machines, {id: link.equipmentId, name: link.equipmentName || link.equipmentId}];
  }
  return fields;
}

export function newRepairId() { return randomUUID(); }
