import {AppError} from './domain.mjs';
import {sendJson} from './http-send.mjs';
import {createVendorRepair, deleteVendorRepair, listVendorRepairs, loadLayout, retryVendorRepair, updateVendorRepair} from './equipment-repairs.mjs';

const send = (req, res, status, body) => sendJson(res, status, body, req);

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) throw new AppError(413, '資料太大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new AppError(400, '請提供有效的 JSON'); }
}

function vendorOrg(organizations, orgId) {
  const org = (organizations || []).find((item) => item.id === orgId);
  if (!org) throw new AppError(404, '找不到這家廠商');
  if (org.kind !== '設備商') throw new AppError(400, '維修紀錄只放在設備商');
  return org;
}

export async function handleEquipment(req, res, {store, repairs, equipment, session, method, path: p}) {
  const url = new URL(req.url, 'http://localhost');
  if (p === '/api/equipment/machines' && method === 'GET') {
    const layout = await loadLayout(equipment);
    return send(req, res, 200, {
      machines: layout.machines.map(({id, name, type, kind, status}) => ({id, name, type, kind, status})),
      online: layout.online,
      configured: layout.configured,
      message: layout.message,
    }), true;
  }
  if (p === '/api/equipment-repairs' && method === 'GET') {
    const state = await store.read();
    const org = vendorOrg(state.organizations, url.searchParams.get('orgId') || '');
    const data = await listVendorRepairs({repairs, equipment, org, organizations: state.organizations, pool: store.pool});
    return send(req, res, 200, data), true;
  }
  if (p === '/api/equipment-repairs' && method === 'POST') {
    const body = await readJson(req);
    const state = await store.read();
    const org = vendorOrg(state.organizations, body.orgId || '');
    const result = await createVendorRepair({repairs, equipment, org, input: body, actor: session?.username || ''});
    return send(req, res, 200, result), true;
  }
  const retry = p.match(/^\/api\/equipment-repairs\/([^/]+)\/retry$/);
  if (retry && method === 'POST') {
    const result = await retryVendorRepair({repairs, equipment, id: decodeURIComponent(retry[1])});
    return send(req, res, 200, result), true;
  }
  const one = p.match(/^\/api\/equipment-repairs\/([^/]+)$/);
  if (one && (method === 'PUT' || method === 'DELETE')) {
    const id = decodeURIComponent(one[1]);
    const state = await store.read();
    const body = await readJson(req);
    const org = vendorOrg(state.organizations, body.orgId || url.searchParams.get('orgId') || '');
    const result = method === 'DELETE'
      ? await deleteVendorRepair({repairs, equipment, org, organizations: state.organizations, id, actor: session?.username || ''})
      : await updateVendorRepair({repairs, equipment, org, organizations: state.organizations, id, input: body, actor: session?.username || '', now: new Date()});
    return send(req, res, 200, result), true;
  }
  return false;
}
