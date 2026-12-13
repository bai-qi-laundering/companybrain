import {createReadStream} from 'node:fs';
import {stat} from 'node:fs/promises';
import {AppError} from './domain.mjs';
import {sendJson} from './http-send.mjs';
import {safeJoinRoot} from './directory-docs.mjs';
import {
  FinanceStore, reviewFields, classifyWithGemini, fileDocument, publicDoc,
  financeRoot,
  buildPnl, pnlCsv, validateManualEntry, DOC_TYPES, EXPENSE_CATEGORIES, INCOME_CATEGORIES, AUTO_CONFIDENCE,
  normalizeDate, normalizeMonth, cleanInvoiceNumber, ALL_CATEGORIES,
} from './finance.mjs';
import {
  PAY_TERMS, PAY_METHODS, syncSchedules, replaceSchedules, addPayment, deletePayment, paymentRows,
  schedulesForDocs, payLabel, paymentRecordText, orgPayMap, getRemit, saveRemit, savePayTermsOnly, publicRemit,
} from './finance-pay.mjs';
import {orgDirectoryKind} from './directory-docs.mjs';
import {applyMachineFields} from './equipment-repairs.mjs';
import {fetchStatementMonth, FIRESTORE_PROJECT} from './finance-revenue.mjs';
import {serviceAccountStatus} from './google-sa.mjs';
import {parsePnlWorkbook, planExcelImport, applyExcelImport, yearFromPath, fileSha256, DEFAULT_EXCEL_PATH} from './finance-import.mjs';

const send = (req, res, status, body) => sendJson(res, status, body, req);

async function readRaw(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new AppError(413, '單次上傳總量太大，請分批上傳');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function readJson(req) {
  const raw = (await readRaw(req, 200_000)).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { throw new AppError(400, '請提供有效的 JSON'); }
}

/** 老闆手動修改後的欄位，重新整理並驗證。 */
export function editedFields(body, current, organizations, companies = []) {
  const f = {...current};
  if (body.docType !== undefined) {
    if (!DOC_TYPES.includes(body.docType)) throw new AppError(400, '文件類型不正確');
    f.docType = body.docType;
  }
  if (body.orgId !== undefined) {
    if (body.orgId) {
      const org = organizations.find((o) => o.id === body.orgId && o.kind !== '內部');
      if (!org) throw new AppError(400, '找不到這個對象');
      f.orgId = org.id; f.orgName = org.name; f.orgKind = orgDirectoryKind(org);
    } else { f.orgId = null; f.orgName = null; f.orgKind = null; }
  }
  if (body.counterpartyName !== undefined) f.counterpartyName = String(body.counterpartyName || '').trim().slice(0, 120) || null;
  if (body.invoiceNumber !== undefined) f.invoiceNumber = cleanInvoiceNumber(body.invoiceNumber);
  if (body.date !== undefined) {
    f.date = body.date ? normalizeDate(body.date) : null;
    if (body.date && !f.date) throw new AppError(400, '日期格式不正確');
  }
  if (body.month !== undefined) {
    f.month = body.month ? normalizeMonth(body.month) : null;
    if (body.month && !f.month) throw new AppError(400, '月份格式不正確');
  }
  for (const k of ['net', 'tax', 'total']) {
    if (body[k] === undefined) continue;
    if (body[k] === null || body[k] === '') f[k] = null;
    else if (!Number.isFinite(Number(body[k]))) throw new AppError(400, '金額格式不正確');
    else f[k] = Math.round(Number(body[k]) * 100) / 100;
  }
  if (body.category !== undefined) {
    if (body.category && !ALL_CATEGORIES.includes(body.category)) throw new AppError(400, '科目不正確');
    f.category = body.category || null;
  }
  if (body.description !== undefined) f.description = String(body.description || '').slice(0, 300);
  if (body.note !== undefined) f.note = String(body.note || '').slice(0, 500);
  if (body.payTerms !== undefined) {
    if (body.payTerms && !PAY_TERMS.includes(body.payTerms)) throw new AppError(400, '付款條件請選當月、月結或分期');
    f.payTerms = body.payTerms || null;
  }
  if (body.payInstallments !== undefined) {
    if (body.payInstallments === null || body.payInstallments === '') f.payInstallments = null;
    else {
      const n = Number(body.payInstallments);
      if (!Number.isInteger(n) || n < 2 || n > 36) throw new AppError(400, '分期期數請填 2～36');
      f.payInstallments = n;
    }
  }
  if (body.payFirstMonth !== undefined) {
    f.payFirstMonth = body.payFirstMonth ? normalizeMonth(body.payFirstMonth) : null;
    if (body.payFirstMonth && !f.payFirstMonth) throw new AppError(400, '首期月份格式不正確');
  }
  if (body.payAmounts !== undefined) {
    if (!Array.isArray(body.payAmounts)) throw new AppError(400, '各期金額格式不正確');
    f.payAmounts = body.payAmounts.map((x) => {
      if (!Number.isFinite(Number(x))) throw new AppError(400, '各期金額格式不正確');
      return Math.round(Number(x) * 100) / 100;
    });
  }
  if (body.company !== undefined) {
    if (body.company && !companies.some((c) => c.name === body.company)) throw new AppError(400, '公司不在集團公司清單');
    f.company = body.company || null;
  }
  if (body.countInPnl !== undefined) f.countInPnl = Boolean(body.countInPnl);
  if (['報價單', '合約', '其他', '銷項發票'].includes(f.docType)) { f.countInPnl = false; f.category = null; }
  if (f.category === '薪資') f.countInPnl = false;
  if (f.countInPnl) {
    if (f.total === null || f.total === undefined) throw new AppError(400, '要計入損益請填總金額');
    if (!f.month) throw new AppError(400, '要計入損益請填月份');
    if (!f.category) throw new AppError(400, '要計入損益請選科目');
  }
  if (f.payTerms !== '分期') { f.payInstallments = null; f.payAmounts = null; }
  applyMachineFields(f, body);
  return f;
}

function numOrNull(v) { return v === null || v === undefined ? null : Number(v); }

export function publicEntry(r, schedules = []) {
  const f = r.doc_fields || {};
  const payments = schedules.flatMap((s) => s.payments || []);
  return {
    id: r.id, month: r.month, kind: r.kind, category: r.category, counterparty: r.counterparty, description: r.description,
    net: numOrNull(r.net), tax: numOrNull(r.tax), total: Number(r.total), source: r.source, docId: r.doc_id, docName: r.original_name || null, docType: r.doc_type || f.docType || null,
    orgId: r.org_id || f.orgId || null,
    company: r.company || f.company || '', date: f.date || '', invoiceNumber: f.invoiceNumber || '', note: f.note || '',
    payTerms: f.payTerms || null, payLabel: payLabel(schedules), payMonth: schedules[0]?.payMonth || null,
    payPending: schedules.some((s) => !s.confirmed),
    payRecord: paymentRecordText(payments, f.payRecordText || ''),
    hasFile: Boolean(r.stored_path),
  };
}

export async function handleFinance(req, res, {store, session, method, path: p, config, classify, fetchRevenue = fetchStatementMonth, parseExcel = parsePnlWorkbook, repairLinks = null}) {
  const fin = store.finance || (store.finance = new FinanceStore(store.pool));
  if (!store.financeReady) { await fin.ensure(); store.financeReady = true; }
  const url = new URL(req.url, 'http://localhost');
  const actor = session.username;

  if (p === '/api/finance/meta' && method === 'GET') {
    const state = await store.read();
    return send(req, res, 200, {
      docTypes: DOC_TYPES, expenseCategories: EXPENSE_CATEGORIES, incomeCategories: INCOME_CATEGORIES, autoConfidence: AUTO_CONFIDENCE,
      payTerms: PAY_TERMS, payMethods: PAY_METHODS,
      organizations: (state.organizations || []).filter((o) => o.kind !== '內部').map((o) => ({id: o.id, name: o.name, kind: o.kind, folder: orgDirectoryKind(o)})),
      counts: await fin.counts(),
      companies: await fin.companies(),
      aiReady: Boolean(classify || (config.key && config.key !== 'PASTE_YOUR_KEY_HERE')),
    }), true;
  }

  // 上傳（含舊網址 /api/finance/inbox）改由「收件匣」處理：見 inbox-routes.mjs。

  if (p === '/api/finance/documents' && method === 'GET') {
    const rows = await fin.list({status: url.searchParams.get('status') || 'all', month: url.searchParams.get('month') || '', limit: url.searchParams.get('limit'), scope: url.searchParams.get('scope') || ''});
    return send(req, res, 200, {documents: rows.map(publicDoc), counts: await fin.counts()}), true;
  }

  const m = p.match(/^\/api\/finance\/documents\/([0-9a-f-]{36})(?:\/(file|confirm|ignore|reopen|retry|voucher|schedules))?$/);
  if (m) {
    const doc = await fin.get(m[1]);
    const action = m[2] || '';
    if (action && action !== 'file' && ((doc.route && doc.route !== 'finance') || doc.pii)) throw new AppError(409, '這份文件不是財務文件，請到「收件匣」處理');
    if (action === 'file' && doc.pii) throw new AppError(409, '個資文件請到「收件匣」開啟');
    if (action === 'file' && method === 'GET') {
      const abs = safeJoinRoot(financeRoot(), doc.stored_path);
      let st;
      try { st = await stat(abs); } catch { throw new AppError(404, '檔案已不在 NAS 上（可能被移動或刪除）'); }
      const ascii = doc.original_name.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
      res.writeHead(200, {'Content-Type': doc.mime, 'Content-Length': st.size, 'Content-Disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(doc.original_name)}`});
      createReadStream(abs).pipe(res);
      return true;
    }
    if (!action && method === 'GET') return send(req, res, 200, publicDoc(doc)), true;
    if (action === 'confirm' && method === 'POST') {
      if (!['needs_review', 'error'].includes(doc.status)) throw new AppError(409, '這份文件已處理過；要修改請先按「重新確認」');
      const body = await readJson(req);
      const state = await store.read();
      const fields = editedFields(body, doc.fields || {}, state.organizations || [], await fin.companies());
      if (repairLinks) await repairLinks(fields, state.organizations || []);
      const storedPath = await fileDocument({store, doc, fields, organizations: state.organizations || []});
      await fin.update(doc.id, {status: 'filed', fields, stored_path: storedPath, questions: [], filed_at: new Date().toISOString(), error: null});
      await fin.replaceEntry(doc, fields, actor);
      await fin.learn(fields);
      const schedules = await syncSchedules(fin.pool, doc.id, fields);
      if (body.savePayDefault && fields.orgId && fields.payTerms) await savePayTermsOnly(fin.pool, fields.orgId, fields.payTerms, fields.payInstallments, actor);
      return send(req, res, 200, {document: publicDoc(await fin.get(doc.id)), schedules, counts: await fin.counts()}), true;
    }
    if (action === 'ignore' && method === 'POST') {
      if (doc.status === 'filed') throw new AppError(409, '已歸檔的文件請先「重新確認」');
      await fin.update(doc.id, {status: 'ignored'});
      await fin.replaceEntry(doc, {countInPnl: false}, actor);
      return send(req, res, 200, {document: publicDoc(await fin.get(doc.id)), counts: await fin.counts()}), true;
    }
    if (action === 'reopen' && method === 'POST') {
      // 檔案留在已歸檔的位置，只把損益項目拿掉，等重新確認。
      await fin.replaceEntry(doc, {countInPnl: false}, actor);
      await fin.update(doc.id, {status: 'needs_review', filed_at: null});
      return send(req, res, 200, {document: publicDoc(await fin.get(doc.id)), counts: await fin.counts()}), true;
    }
    if (action === 'voucher' && method === 'PATCH') {
      const body = await readJson(req);
      const fields = {...(doc.fields || {})};
      if (body.company !== undefined) {
        const company = String(body.company || '').trim().slice(0, 40);
        const companies = await fin.companies();
        if (company && !companies.some((c) => c.name === company)) throw new AppError(400, '公司不在集團公司清單');
        fields.company = company || null;
      }
      if (body.date !== undefined) {
        fields.date = body.date ? normalizeDate(body.date) : null;
        if (body.date && !fields.date) throw new AppError(400, '憑證日期格式不正確');
      }
      if (body.invoiceNumber !== undefined) fields.invoiceNumber = cleanInvoiceNumber(body.invoiceNumber);
      if (body.note !== undefined) fields.note = String(body.note || '').slice(0, 500);
      await fin.update(doc.id, {fields});
      return send(req, res, 200, {document: publicDoc(await fin.get(doc.id))}), true;
    }
    if (action === 'schedules' && method === 'GET') {
      const map = await schedulesForDocs(fin.pool, [doc.id]);
      return send(req, res, 200, {schedules: map.get(doc.id) || [], total: doc.fields?.total ?? null}), true;
    }
    if (action === 'schedules' && method === 'PUT') {
      const body = await readJson(req);
      const schedules = await replaceSchedules(fin.pool, doc.id, doc.fields || {}, body.lines || []);
      const fields = {...(doc.fields || {}), payTerms: schedules.length > 1 ? '分期' : (doc.fields?.payTerms || '當月'), payInstallments: schedules.length > 1 ? schedules.length : null, payConfirmed: true, payMonthRaw: null};
      await fin.update(doc.id, {fields});
      return send(req, res, 200, {schedules}), true;
    }
    if (action === 'retry' && method === 'POST') {
      if (doc.status !== 'error' && doc.status !== 'needs_review') throw new AppError(409, '只有待確認或辨識失敗的文件可以重新辨識');
      const abs = safeJoinRoot(financeRoot(), doc.stored_path);
      const state = await store.read();
      const row = await processDocument({store, fin, id: doc.id, absPath: abs, organizations: state.organizations || [], config, classify, actor, allowAuto: false, companies: await fin.companies()});
      return send(req, res, 200, {document: publicDoc(row), counts: await fin.counts()}), true;
    }
  }

  if (p === '/api/finance/entries' && method === 'GET') {
    const orgParam = url.searchParams.get('orgId');
    let orgId;
    if (orgParam !== null) {
      orgId = orgParam.trim();
      if (!orgId || orgId.length > 100) throw new AppError(400, '對象不正確');
    }
    const rows = await fin.entries({
      month: normalizeMonth(url.searchParams.get('month') || '') || undefined,
      year: /^\d{4}$/.test(url.searchParams.get('year') || '') ? url.searchParams.get('year') : undefined,
      orgId,
    });
    const scheds = await schedulesForDocs(fin.pool, [...new Set(rows.map((r) => r.doc_id).filter(Boolean))]);
    return send(req, res, 200, {entries: rows.map((r) => publicEntry(r, scheds.get(r.doc_id) || []))}), true;
  }
  if (p === '/api/finance/entries' && method === 'POST') {
    const entry = validateManualEntry(await readJson(req));
    const id = await fin.addManual(entry, actor);
    return send(req, res, 200, {id}), true;
  }
  const em = p.match(/^\/api\/finance\/entries\/([0-9a-f-]{36})$/);
  if (em && method === 'DELETE') {
    await fin.deleteManual(em[1]);
    return send(req, res, 200, {ok: true}), true;
  }

  if ((p === '/api/finance/pnl' || p === '/api/finance/pnl.csv') && method === 'GET') {
    const year = /^\d{4}$/.test(url.searchParams.get('year') || '') ? url.searchParams.get('year') : new Date().getFullYear().toString();
    const basis = url.searchParams.get('basis') === 'net' ? 'net' : 'total';
    const pnl = buildPnl({year, basis, revenue: await fin.revenueMonths(year), entries: (await fin.entries({year})).map((e) => ({...e, total: Number(e.total), net: e.net === null ? null : Number(e.net), tax: e.tax === null ? null : Number(e.tax)})), payroll: url.searchParams.get('payroll') === 'off' ? {} : await fin.payrollByMonth(year)});
    if (p.endsWith('.csv')) {
      const body = Buffer.from(pnlCsv(pnl), 'utf8');
      const name = `損益表_${year}${basis === 'net' ? '_未稅' : ''}.csv`;
      res.writeHead(200, {'Content-Type': 'text/csv; charset=utf-8', 'Content-Length': body.length, 'Content-Disposition': `attachment; filename="pnl_${year}.csv"; filename*=UTF-8''${encodeURIComponent(name)}`});
      res.end(body);
      return true;
    }
    return send(req, res, 200, pnl), true;
  }
  if (p === '/api/finance/settings' && method === 'GET') {
    const sa = await serviceAccountStatus();
    return send(req, res, 200, {companies: await fin.companies(), revenueSource: {project: FIRESTORE_PROJECT, serviceAccount: sa.configured ? sa.clientEmail : '', role: 'Cloud Datastore 檢視者（roles/datastore.viewer）'}}), true;
  }
  if (p === '/api/finance/settings' && method === 'PUT') {
    const body = await readJson(req);
    return send(req, res, 200, {companies: await fin.saveCompanies(body.companies, actor)}), true;
  }
  // 匯入原本的「月份_自動損益表.xlsx」：只讀 NAS 上的原檔；dryRun 只回預覽，不寫入。
  if (p === '/api/finance/payments' && method === 'GET') {
    const month = normalizeMonth(url.searchParams.get('month') || '');
    if (!month) throw new AppError(400, '請指定付款月份（YYYY-MM）');
    return send(req, res, 200, {month, rows: await paymentRows(fin.pool, month)}), true;
  }
  if (p === '/api/finance/payments' && method === 'POST') {
    const body = await readJson(req);
    const result = await addPayment(fin.pool, body, actor);
    return send(req, res, 200, result), true;
  }
  const pm = p.match(/^\/api\/finance\/payments\/([0-9a-f-]{36})$/);
  if (pm && method === 'DELETE') {
    await deletePayment(fin.pool, pm[1]);
    return send(req, res, 200, {ok: true}), true;
  }
  const om = p.match(/^\/api\/finance\/orgs\/([^/]+)\/remit$/);
  if (om && method === 'GET') {
    const orgId = decodeURIComponent(om[1]);
    const state = await store.read();
    if (!(state.organizations || []).some((o) => o.id === orgId)) throw new AppError(404, '找不到這個廠商');
    const row = await getRemit(fin.pool, orgId);
    return send(req, res, 200, publicRemit(row, {reveal: url.searchParams.get('reveal') === '1'})), true;
  }
  if (om && method === 'PUT') {
    const orgId = decodeURIComponent(om[1]);
    const state = await store.read();
    if (!(state.organizations || []).some((o) => o.id === orgId)) throw new AppError(404, '找不到這個廠商');
    const saved = await saveRemit(fin.pool, orgId, await readJson(req), actor);
    return send(req, res, 200, publicRemit(saved)), true;
  }

  if (p === '/api/finance/import-excel' && method === 'POST') {
    const body = await readJson(req);
    const rel = String(body.path || DEFAULT_EXCEL_PATH).trim().replace(/^\/+/, '');
    if (!/\.xls[xm]$/i.test(rel)) throw new AppError(400, '只能匯入 .xlsx 損益表');
    const abs = safeJoinRoot(financeRoot(), rel);
    if (!abs) throw new AppError(400, '路徑不正確');
    try { if (!(await stat(abs)).isFile()) throw new Error(); } catch { throw new AppError(404, '在 NAS 找不到這個檔案：' + rel); }
    const year = String(body.year || yearFromPath(rel) || '');
    const plan = planExcelImport(await parseExcel(abs), {year, until: body.until ? normalizeMonth(body.until) || String(body.until) : null});
    const preview = {path: rel, year: plan.year, until: plan.until, months: plan.months, warnings: plan.warnings, importMonths: plan.importMonths, totals: plan.totals};
    if (body.dryRun !== false) return send(req, res, 200, {dryRun: true, ...preview}), true;
    const result = await applyExcelImport(fin.pool, plan, {file: rel, sha: await fileSha256(abs), actor});
    return send(req, res, 200, {dryRun: false, ...preview, ...result}), true;
  }
  // 營收只在這裡（按「更新營收」）或每日排程讀 Firestore；看損益表只讀快取。
  if (p === '/api/finance/revenue/refresh' && method === 'POST') {
    const body = await readJson(req);
    let months = [];
    if (body.month) { const m = normalizeMonth(body.month); if (!m) throw new AppError(400, '月份格式不正確'); months = [m]; }
    else if (/^\d{4}$/.test(String(body.year || ''))) {
      const now = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit'}).format(new Date());
      months = Array.from({length: 12}, (_, i) => `${body.year}-${String(i + 1).padStart(2, '0')}`).filter((m) => m <= now);
    } else throw new AppError(400, '請指定月份或年度');
    const results = [];
    for (const m of months) {
      const r = await fin.refreshRevenue(m, fetchRevenue);
      results.push(r.error ? {month: m, error: r.error} : {month: m, total: r.total, cases: r.cases.length, reads: r.reads});
      if (r.error && ['no-sa', 'forbidden'].includes(r.code)) break;
    }
    return send(req, res, 200, {results, reads: results.reduce((s, r) => s + (r.reads || 0), 0)}), true;
  }
  return false;
}

/** 辨識一份已存進收件匣的文件；有把握就自動歸檔，否則留在「待確認」。 */
export async function processDocument({store, fin, id, absPath, organizations, config, classify, actor, allowAuto = true, companies, raw: given = null}) {
  const doc = await fin.get(id);
  let raw = given;
  if (!raw) try {
    raw = classify
      ? await classify({absPath, filename: doc.original_name, organizations})
      : await classifyWithGemini({absPath, filename: doc.original_name, organizations, rules: await fin.rules(), companies, config});
  } catch (e) {
    await fin.update(id, {status: 'error', error: e?.status ? e.message : '辨識失敗，請稍後按「重新辨識」或手動填寫', questions: ['AI 沒辦法辨識這份文件，請手動填寫或稍後重新辨識']});
    return fin.get(id);
  }
  const rules = await fin.rules();
  const payProfiles = await orgPayMap(fin.pool);
  let review = reviewFields(raw, {organizations, rules, companies, payProfiles});
  const duplicates = {
    invoice: await fin.duplicateInvoice(review.fields.invoiceNumber, id),
    overlap: await fin.overlap(review.fields, id),
  };
  if (duplicates.invoice || duplicates.overlap) review = reviewFields(raw, {organizations, rules, duplicates, companies, payProfiles});
  if (allowAuto && !review.needsReview) {
    try {
      const storedPath = await fileDocument({store, doc, fields: review.fields, organizations});
      await fin.update(id, {status: 'filed', ai: raw, fields: review.fields, questions: [], confidence: review.confidence, stored_path: storedPath, filed_at: new Date().toISOString(), error: null});
      await fin.replaceEntry(doc, review.fields, actor);
      await syncSchedules(fin.pool, id, review.fields);
      return fin.get(id);
    } catch (e) {
      review.questions.push('自動歸檔失敗：' + (e?.status ? e.message : '無法搬移檔案'));
    }
  }
  await fin.update(id, {status: 'needs_review', ai: raw, fields: review.fields, questions: review.questions.length ? review.questions : ['AI 把握度不夠高，請確認內容'], confidence: review.confidence, error: null});
  return fin.get(id);
}
