import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {generateJson} from './gemini.mjs';
import {isValidTaiwanId, maskTaiwanId, normalizeTaiwanId} from './hr-twid.mjs';
import {encryptSecret, last4, hasPiiKey, decryptSecret} from './hr-crypto.mjs';
import {AppError} from './domain.mjs';
import {access} from 'node:fs/promises';
import {scanFolders, isIgnoredDocFile, resolveDocFile, leftIdentityPath, withDocumentJob} from './hr-docs.mjs';

const BANK_SCHEMA = {
  type: 'object',
  properties: {
    bankCode: {type: ['string', 'null']},
    branch: {type: ['string', 'null']},
    account: {type: ['string', 'null']},
    accountName: {type: ['string', 'null']},
    warnings: {type: 'array', items: {type: 'string'}},
  },
  required: ['bankCode', 'branch', 'account', 'accountName', 'warnings'],
};
const ID_SCHEMA = {
  type: 'object',
  properties: {
    nationalId: {type: ['string', 'null']},
    name: {type: ['string', 'null']},
    birthDate: {type: ['string', 'null']},
    warnings: {type: 'array', items: {type: 'string'}},
  },
  required: ['nationalId', 'name', 'birthDate', 'warnings'],
};
const RESUME_SCHEMA = {
  type: 'object',
  properties: {
    name: {type: ['string', 'null']},
    phone: {type: ['string', 'null']},
    birthDate: {type: ['string', 'null']},
    nationalId: {type: ['string', 'null']},
    address: {type: ['string', 'null']},
    education: {type: ['string', 'null']},
    experience: {type: ['string', 'null']},
    desiredPosition: {type: ['string', 'null']},
    warnings: {type: 'array', items: {type: 'string'}},
  },
  required: ['name', 'phone', 'birthDate', 'nationalId', 'address', 'education', 'experience', 'desiredPosition', 'warnings'],
};


export function geminiReady(config) {
  return Boolean(config?.key && config.key !== 'PASTE_YOUR_KEY_HERE');
}

function mimeOf(filename, fallback) {
  const ext = path.extname(filename || '').toLowerCase();
  return {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf'}[ext] || fallback || 'image/jpeg';
}

export function isOcrableFilename(filename) {
  const ext = path.extname(filename || '').toLowerCase();
  return ['.jpg', '.jpeg', '.png', '.webp', '.pdf'].includes(ext);
}

function safeOcrReason(value) {
  return String(value || 'ocr-error').replace(/\d{6,}/g, '****').slice(0, 160);
}

function isLeftRoot(root) {
  const left = leftIdentityPath();
  return Boolean(left && root && path.resolve(root) === path.resolve(left));
}

export async function extractFromFile({absPath, category, filename, mime, config, extract}) {
  if (extract) return extract({category, absPath, filename});
  if (!geminiReady(config)) return {skipped: 'no-gemini'};
  const buf = await readFile(absPath);
  const parts = [
    {inlineData: {mimeType: mimeOf(filename, mime), data: buf.toString('base64')}},
    {text: category === 'bank'
      ? '這是台灣存摺或帳戶資料頁的影像或 PDF。請只讀出畫面上看得到的銀行代碼（3位）、分行名稱、帳號、戶名。看不清楚的欄位填 null，不要臆測。warnings 列出無法辨識或模糊的項目。'
      : category === 'resume'
        ? '這是台灣履歷表（影像或 PDF）。請只讀出畫面上看得到的姓名、電話、出生年月日（YYYY-MM-DD）、身分證字號（若有）、住址、學歷、工作經歷、希望職缺或應徵職稱。看不清楚或沒有的欄位填 null，不要臆測。warnings 列出無法辨識或模糊的項目。'
        : '這是台灣身分證影像或 PDF。請只讀出畫面上看得到的身分證字號、姓名、出生年月日（YYYY-MM-DD）。看不清楚的欄位填 null，不要臆測。warnings 列出無法辨識或模糊的項目。'},
  ];
  const system = '你是證件與履歷辨識助手，使用繁體中文。只擷取影像中實際可見的文字，不得補造帳號、身分證字號、電話或姓名。回傳指定 JSON。';
  const schema = category === 'bank' ? BANK_SCHEMA : category === 'resume' ? RESUME_SCHEMA : ID_SCHEMA;
  const raw = await generateJson({system, parts, schema, key: config.key, model: config.model || 'gemini-3.1-flash-lite'});
  return normalizeExtract(category, raw);
}

export function normalizeExtract(category, raw = {}) {
  if (category === 'bank') {
    return {
      bankCode: raw.bankCode ? String(raw.bankCode).replace(/\D/g, '').slice(0, 3) : '',
      branch: String(raw.branch || '').slice(0, 80),
      account: String(raw.account || '').replace(/[^\d-]/g, '').slice(0, 32),
      accountName: String(raw.accountName || '').slice(0, 80),
      warnings: Array.isArray(raw.warnings) ? raw.warnings.map((w) => String(w).slice(0, 200)) : [],
    };
  }
  if (category === 'resume') {
    const nationalId = normalizeTaiwanId(raw.nationalId || '');
    const birth = String(raw.birthDate || '').replace(/\//g, '-').slice(0, 10);
    const warnings = Array.isArray(raw.warnings) ? raw.warnings.map((w) => String(w).slice(0, 200)) : [];
    if (nationalId && !isValidTaiwanId(nationalId)) warnings.push('身分證字號檢查碼不正確，請核對後再確認');
    return {
      name: String(raw.name || '').slice(0, 80),
      phone: String(raw.phone || '').slice(0, 40),
      birthDate: /^\d{4}-\d{2}-\d{2}$/.test(birth) ? birth : '',
      nationalId,
      address: String(raw.address || '').slice(0, 200),
      education: String(raw.education || '').slice(0, 2000),
      experience: String(raw.experience || '').slice(0, 4000),
      desiredPosition: String(raw.desiredPosition || '').slice(0, 80),
      warnings,
    };
  }
  const nationalId = normalizeTaiwanId(raw.nationalId || '');
  const birth = String(raw.birthDate || '').replace(/\//g, '-').slice(0, 10);
  const warnings = Array.isArray(raw.warnings) ? raw.warnings.map((w) => String(w).slice(0, 200)) : [];
  if (nationalId && !isValidTaiwanId(nationalId)) warnings.push('身分證字號檢查碼不正確，請核對後再確認');
  return {nationalId, name: String(raw.name || '').slice(0, 80), birthDate: /^\d{4}-\d{2}-\d{2}$/.test(birth) ? birth : '', warnings};
}

export function publicReview(row, {revealSecrets = false} = {}) {
  const extracted = {...(row.extracted || {})};
  if (!revealSecrets) {
    if (extracted.account) extracted.accountMasked = last4(extracted.account), delete extracted.account;
    if (extracted.nationalId) extracted.nationalIdMasked = maskTaiwanId(extracted.nationalId), delete extracted.nationalId;
  }
  return {
    id: row.id, documentId: row.documentId || row.document_id, employeeId: row.employeeId || row.employee_id,
    category: row.category, status: row.status, extracted, warnings: extracted.warnings || row.warnings || [],
    created: row.created || row.created_at,
  };
}

export function confirmedPublic(pii) {
  if (!pii) return null;
  return {
    bankCode: pii.bank_code || pii.bankCode || '',
    bankBranch: pii.bank_branch || pii.bankBranch || '',
    accountName: pii.account_name || pii.accountName || '',
    accountLast4: pii.account_last4 || pii.accountLast4 || '',
    account: pii.account || '',
    nationalIdMask: pii.national_id_mask || pii.nationalIdMask || '',
    nationalId: pii.nationalId || '',
    nationalName: pii.national_name || pii.nationalName || '',
    birthDate: pii.birth_date || pii.birthDate || '',
  };
}

export function packConfirmed(category, fields) {
  if (category === 'bank') {
    const account = String(fields.account || '').replace(/[^\d-]/g, '');
    if (!account) throw new AppError(400, '請填帳號後再確認');
    if (!hasPiiKey()) throw new AppError(400, '尚未設定 HR_PII_KEY，無法保存完整銀行帳號。請先在 NAS 的 settings.env 填入後再確認。');
    return {
      bankCode: String(fields.bankCode || '').replace(/\D/g, '').slice(0, 3),
      bankBranch: String(fields.branch || fields.bankBranch || '').slice(0, 80),
      accountName: String(fields.accountName || '').slice(0, 80),
      accountLast4: last4(account),
      accountEnc: encryptSecret(account),
    };
  }
  if (category === 'resume') {
    const nationalId = fields.nationalId ? normalizeTaiwanId(fields.nationalId) : '';
    if (nationalId && !isValidTaiwanId(nationalId)) throw new AppError(400, '身分證字號檢查碼不正確');
    const birth = String(fields.birthDate || '').replace(/\//g, '-').slice(0, 10);
    return {
      name: String(fields.name || fields.nationalName || '').slice(0, 80),
      phone: String(fields.phone || '').slice(0, 40),
      birthDate: /^\d{4}-\d{2}-\d{2}$/.test(birth) ? birth : '',
      nationalId,
      address: String(fields.address || '').slice(0, 200),
      education: String(fields.education || '').slice(0, 2000),
      experience: String(fields.experience || '').slice(0, 4000),
      desiredPosition: String(fields.desiredPosition || fields.job || '').slice(0, 80),
    };
  }
  const nationalId = normalizeTaiwanId(fields.nationalId);
  if (!nationalId) throw new AppError(400, '請填身分證字號後再確認');
  if (!isValidTaiwanId(nationalId)) throw new AppError(400, '身分證字號檢查碼不正確');
  const out = {
    nationalIdMask: maskTaiwanId(nationalId),
    nationalName: String(fields.name || fields.nationalName || '').slice(0, 80),
    birthDate: String(fields.birthDate || '').slice(0, 10),
  };
  if (hasPiiKey()) out.nationalIdEnc = encryptSecret(nationalId);
  else out.nationalIdEnc = null;
  return out;
}

export {decryptSecret, hasPiiKey, last4, isValidTaiwanId};

export async function runAfterUpload({hr, row, dest, category, config, extract, actor}) {
  if (category !== 'bank' && category !== 'identity' && category !== 'resume') return {skipped: 'not-applicable'};
  try {
    const extracted = await extractFromFile({absPath: dest, category, filename: row.filename, config, extract});
    if (extracted?.skipped) return extracted;
    const review = await hr.insertOcrReview({
      documentId: row.id, employeeId: row.employeeId, candidateId: row.candidateId, category, extracted, status: 'pending',
    }, actor);
    return {review, extracted: review.extracted};
  } catch (e) {
    console.error('hr ocr failed:', e.code || e.name || e.message);
    return {skipped: 'ocr-error', message: '檔案已存，但自動辨識失敗' + (e instanceof AppError ? '：' + safeOcrReason(e.message) : '') + '。請稍後再批次辨識或手動填寫。'};
  }
}

/** Read one stored file again on request. The previous unconfirmed result stays until the new reading succeeds. */
export async function recognizeDocument({hr, id, config, extract, actor}) {
  const doc = await hr.getDocument(id);
  if (!['bank', 'identity', 'resume'].includes(doc.category)) throw new AppError(400, '這種文件不需要辨識');
  if (!isOcrableFilename(doc.filename)) throw new AppError(400, '只能辨識 JPG、PNG、WEBP 或 PDF');
  if (!geminiReady(config) && !extract) throw new AppError(400, '尚未設定 Gemini，無法辨識');
  const located = await resolveDocFile(doc.category, doc.relative_path || doc.filename);
  if (!located) throw new AppError(404, 'NAS 上找不到這個檔案，請重新上傳');
  let extracted;
  try {
    extracted = await extractFromFile({absPath: located.abs, category: doc.category, filename: doc.filename, config, extract});
  } catch (e) {
    console.error('hr ocr failed:', e.code || e.name || e.message);
    throw new AppError(502, '辨識失敗' + (e instanceof AppError ? '：' + safeOcrReason(e.message) : '') + '。請稍後再試。');
  }
  return hr.insertOcrReview({
    documentId: doc.id, employeeId: doc.employee_id, candidateId: doc.candidate_id, category: doc.category, extracted, status: 'pending',
  }, actor);
}

/** True when the file was overwritten (same name) after this review was made, so it must be read again. */
export function fileReplaced(doc, review) {
  if (!doc) return false;
  if (review.sourceMtime != null) return doc.mtime !== review.sourceMtime || doc.size !== review.sourceSize;
  const made = new Date(review.created).getTime();
  return Number.isFinite(made) && doc.mtime > made;
}

export function isLeftJobDocPath(rel) {
  const s = String(rel || '').replaceAll('\\', '/');
  return s === '離職' || s.startsWith('離職/') || s.includes('/離職/');
}

export async function batchScanBank(opts) {
  return batchScanDocuments({...opts, categories: opts?.categories || ['bank', 'identity']});
}

export async function batchScanDocuments({hr, config, extract, actor, categories = ['bank', 'identity']} = {}) {
  if (!geminiReady(config) && !extract) {
    const result = {ok: false, skipped: 'no-gemini', message: '尚未設定 Gemini，無法批次辨識。上傳與資料夾掃描仍可使用。', scanned: 0, pending: 0, failed: 0, skippedFiles: 0, skippedLeft: 0, skippedCount: 0, paired: 0, unmatched: 0, pendingOcr: 0, errors: [], skips: []};
    await hr.setSetting('lastOcrBatch', {at: new Date().toISOString(), ...result});
    return result;
  }
  return withDocumentJob('ocr', () => batchScanDocumentsBody({hr, config, extract, actor, categories}));
}

async function batchScanDocumentsBody({hr, config, extract, actor, categories = ['bank', 'identity']} = {}) {
  const wanted = new Set(categories);
  const state = await hr.state();
  const scan = await scanFolders(hr, state.employees, {lock: false});
  const after = await hr.state();
  const docs = [];
  for (const d of after.documents.filter((row) => wanted.has(row.category))) {
    const rel = d.relativePath || d.filename || '';
    const located = await resolveDocFile(d.category, rel);
    if (located && (isLeftRoot(located.root) || isLeftJobDocPath(rel) || isLeftJobDocPath(located.displayPath))) {
      docs.push(d);
      continue;
    }
    if (located || d.available !== false) docs.push(d);
  }
  const docById = new Map(after.documents.map((d) => [d.id, d]));
  const already = new Set((after.ocrReviews || [])
    .filter((r) => (r.status === 'pending' || r.status === 'confirmed') && !fileReplaced(docById.get(r.documentId), r))
    .map((r) => r.documentId));
  let scanned = 0, pending = 0, failed = 0, skippedFiles = 0, skippedLeft = 0;
  const reviews = [];
  const errors = [];
  const skips = [];
  const noteSkip = (doc, reason, bucket) => {
    const row = {file: doc.filename, category: doc.category, reason};
    if (bucket === 'left') skippedLeft += 1;
    else skippedFiles += 1;
    skips.push(row);
    console.error('hr ocr skip:', doc.category, doc.filename, reason);
  };
  for (const doc of docs) {
    const rel = doc.relativePath || doc.filename || '';
    if (isLeftJobDocPath(rel)) { noteSkip(doc, 'left-job-folder', 'left'); continue; }
    if (isIgnoredDocFile(rel) || isIgnoredDocFile(doc.filename)) { noteSkip(doc, 'ignored-file'); continue; }
    if (!isOcrableFilename(doc.filename || rel)) { noteSkip(doc, 'unsupported-type'); continue; }
    const located = await resolveDocFile(doc.category, rel);
    if (located && (isLeftRoot(located.root) || isLeftJobDocPath(located.displayPath))) { noteSkip(doc, 'left-job-folder', 'left'); continue; }
    if (already.has(doc.id)) { noteSkip(doc, 'already-reviewed'); continue; }
    if (!located) { noteSkip(doc, 'missing-file'); continue; }
    try {
      await access(located.abs);
      const extracted = await extractFromFile({absPath: located.abs, category: doc.category, filename: doc.filename, config, extract});
      scanned += 1;
      if (extracted?.skipped) {
        noteSkip(doc, extracted.skipped);
        continue;
      }
      const review = await hr.insertOcrReview({
        documentId: doc.id, employeeId: doc.employeeId, candidateId: doc.candidateId, category: doc.category, extracted, status: 'pending',
      }, actor);
      pending += 1;
      reviews.push({id: review.id, employeeId: review.employeeId, documentId: doc.id, filename: doc.filename, category: doc.category});
    } catch (e) {
      failed += 1;
      const reason = e.code === 'ENOENT' ? 'missing-file' : safeOcrReason(e.code || e.message || 'ocr-error');
      errors.push({file: doc.filename, category: doc.category, reason});
      console.error('hr ocr failed:', doc.category, doc.filename, reason);
    }
  }
  const latest = await hr.state();
  const pendingOcr = (latest.ocrReviews || []).filter((r) => r.status === 'pending').length;
  const unmatched = (latest.documents || []).filter((d) => d.available !== false && !d.employeeId && !d.candidateId).length;
  const result = {
    ok: true,
    scanned,
    pending,
    failed,
    skippedFiles,
    skippedLeft,
    skipped: skippedFiles + skippedLeft,
    paired: scan.paired || 0,
    suggested: scan.suggested || 0,
    unmatched,
    pendingOcr,
    count: scan.count || 0,
    reviews,
    errors,
    skips,
  };
  await hr.setSetting('lastOcrBatch', {
    at: new Date().toISOString(),
    scanned: result.scanned,
    pending: result.pending,
    failed: result.failed,
    skipped: result.skipped,
    skippedFiles: result.skippedFiles,
    skippedLeft: result.skippedLeft,
    paired: result.paired,
    suggested: result.suggested,
    unmatched: result.unmatched,
    pendingOcr: result.pendingOcr,
    count: result.count,
    errors: errors.slice(0, 80),
    skips: skips.slice(0, 80),
  });
  return result;
}
