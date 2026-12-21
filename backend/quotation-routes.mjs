import {AppError} from './domain.mjs';
import {sendJson} from './http-send.mjs';
import {appendPriceSheetRows, loadBillingCatalog, priceSheetId} from './billing-prices.mjs';
import {
  QuotationStore, applyOfficialQuote, decorateQuotations, emptyPayload, normalizePayload, previewApply, validateQuotationInput,
} from './quotations.mjs';
import {buildQuotationXlsx} from './quotation-xlsx.mjs';

const send = (req, res, status, body) => sendJson(res, status, body, req);

async function readJson(req, limit = 400_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new AppError(413, '報價資料太大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new AppError(400, '請提供有效的 JSON'); }
}

function clientOrg(organizations, orgId) {
  const org = (organizations || []).find((item) => item.id === orgId);
  if (!org) throw new AppError(404, '找不到這個對象');
  if (!['飯店', '餐廳'].includes(org.kind)) throw new AppError(400, '報價單只放在飯店或餐廳客戶頁');
  return org;
}

function asQuote(body, org) {
  const fields = validateQuotationInput(body);
  const payload = normalizePayload(body.payload, {orgName: org.name, category: fields.category});
  return {fields, payload};
}

export async function handleQuotations(req, res, {
  store, quotations, session, method, path: p, billing,
}) {
  const listMatch = p.match(/^\/api\/organizations\/([^/]+)\/quotations$/);
  const previewUnsaved = p.match(/^\/api\/organizations\/([^/]+)\/quotations\/preview-apply$/);
  const oneMatch = p.match(/^\/api\/organizations\/([^/]+)\/quotations\/([^/]+)$/);
  const dupMatch = p.match(/^\/api\/organizations\/([^/]+)\/quotations\/([^/]+)\/duplicate$/);
  const previewMatch = p.match(/^\/api\/organizations\/([^/]+)\/quotations\/([^/]+)\/preview-apply$/);
  const applyMatch = p.match(/^\/api\/organizations\/([^/]+)\/quotations\/([^/]+)\/apply$/);
  if (p === '/api/quotations/export-xlsx' && method === 'POST') {
    const body = await readJson(req);
    const {buffer, filename} = await buildQuotationXlsx(body);
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="quotation.xlsx"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Content-Length': String(buffer.length),
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
    return true;
  }
  if (!listMatch && !previewUnsaved && !oneMatch && !dupMatch && !previewMatch && !applyMatch) return false;

  const orgId = decodeURIComponent((listMatch || previewUnsaved || oneMatch || dupMatch || previewMatch || applyMatch)[1]);
  const state = await store.read();
  const org = clientOrg(state.organizations, orgId);
  await quotations.ensure();

  const loadCatalog = billing?.loadCatalog || (() => loadBillingCatalog());
  const writeSheet = billing?.appendRows || ((rows) => appendPriceSheetRows({spreadsheetId: priceSheetId(), rows}));

  if (listMatch && method === 'GET') {
    const listed = decorateQuotations(await quotations.list(org.id));
    return send(req, res, 200, {...listed, categories: ['房務', '餐廳', '制服', '客衣', '其他']}), true;
  }
  if (listMatch && method === 'POST') {
    const body = await readJson(req);
    const {fields, payload} = asQuote({...body, payload: body.payload || emptyPayload({orgName: org.name, category: body.category})}, org);
    const saved = await quotations.insert(org.id, fields, payload);
    return send(req, res, 200, {quotation: saved}), true;
  }
  if (previewUnsaved && method === 'POST') {
    const body = await readJson(req);
    const fields = validateQuotationInput({...body, isOfficial: true, versionNote: body.versionNote || body.version_note || '預覽'});
    const payload = normalizePayload(body.payload, {orgName: org.name, category: fields.category});
    const catalog = await loadCatalog(org);
    const preview = previewApply({
      quotation: {category: fields.category, effectiveDate: fields.effectiveDate, payload},
      org, catalog, hotelName: body.hotelName, skipUnchanged: body.skipUnchanged !== false,
    });
    return send(req, res, 200, preview), true;
  }

  const qid = decodeURIComponent((oneMatch || dupMatch || previewMatch || applyMatch)[2]);
  const current = await quotations.get(org.id, qid);
  if (!current) throw new AppError(404, '找不到這份報價');

  if (oneMatch && method === 'GET') return send(req, res, 200, {quotation: current}), true;
  if (oneMatch && method === 'PUT') {
    const body = await readJson(req);
    const {fields, payload} = asQuote({
      category: body.category ?? current.category,
      title: body.title ?? current.title,
      versionNote: body.versionNote ?? body.version_note ?? current.versionNote,
      isOfficial: body.isOfficial ?? body.is_official ?? current.isOfficial,
      effectiveDate: body.effectiveDate ?? body.effective_date ?? current.effectiveDate,
      payload: body.payload ?? current.payload,
    }, org);
    const saved = await quotations.update(org.id, qid, fields, payload);
    return send(req, res, 200, {quotation: saved}), true;
  }
  if (dupMatch && method === 'POST') {
    const body = await readJson(req);
    const note = String(body.versionNote || body.version_note || '').trim() || `複製自 ${current.versionNote}`;
    const saved = await quotations.insert(org.id, {
      category: current.category,
      title: current.title,
      versionNote: note,
      effectiveDate: current.effectiveDate,
      isOfficial: false,
    }, current.payload);
    return send(req, res, 200, {quotation: saved}), true;
  }
  if (previewMatch && method === 'POST') {
    const body = await readJson(req);
    const catalog = await loadCatalog(org);
    const quotation = {
      ...current,
      category: body.category || current.category,
      effectiveDate: body.effectiveDate || body.effective_date || current.effectiveDate,
      payload: body.payload ? normalizePayload(body.payload, {orgName: org.name, category: body.category || current.category}) : current.payload,
    };
    const preview = previewApply({
      quotation, org, catalog, hotelName: body.hotelName, skipUnchanged: body.skipUnchanged !== false,
    });
    return send(req, res, 200, preview), true;
  }
  if (applyMatch && method === 'POST') {
    const body = await readJson(req);
    if (body.confirm !== true) throw new AppError(400, '請先確認寫入前差異比對預覽');
    if (body.payload || body.effectiveDate || body.effective_date || body.versionNote || body.category) {
      const {fields, payload} = asQuote({
        category: body.category ?? current.category,
        title: body.title ?? current.title,
        versionNote: body.versionNote ?? body.version_note ?? current.versionNote,
        isOfficial: true,
        effectiveDate: body.effectiveDate ?? body.effective_date ?? current.effectiveDate,
        payload: body.payload ?? current.payload,
      }, org);
      await quotations.update(org.id, qid, {...fields, isOfficial: false}, payload);
    }
    const latest = await quotations.get(org.id, qid);
    const catalog = await loadCatalog(org);
    const result = await applyOfficialQuote({
      store, quotations, quotation: latest, org, catalog,
      hotelName: body.hotelName, skipUnchanged: body.skipUnchanged !== false,
      sheetWriter: writeSheet, actor: session?.username || 'admin',
    });
    return send(req, res, 200, result), true;
  }
  throw new AppError(404, '找不到這項功能');
}

export {QuotationStore};
