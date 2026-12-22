import {createWriteStream} from 'node:fs';
import {mkdir, readdir, stat, access, constants} from 'node:fs/promises';
import {createHash, randomBytes} from 'node:crypto';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {DOC_TYPES} from './hr-store.mjs';
import {AppError} from './domain.mjs';

export const UPLOAD_LIMIT = 12 * 1024 * 1024;
export const MIMES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
};
export const SCAN_NAME = /^[A-Z0-9_-]+_.+_(身分證|存摺|駕照|履歷表)_\d{8}T\d{6}_[a-f0-9]{12}\.[a-zA-Z]+$/;

const LABEL_TO_CAT = {身分證: 'identity', 存摺: 'bank', 駕照: 'license', 履歷表: 'resume'};

let documentJob = null;

export function currentDocumentJob() {
  return documentJob;
}

export function beginDocumentJob(kind) {
  if (documentJob) throw new AppError(409, '正在掃描或辨識文件，請稍候再試。');
  documentJob = kind;
}

export function endDocumentJob() {
  documentJob = null;
}

export async function withDocumentJob(kind, fn) {
  beginDocumentJob(kind);
  try {
    return await fn();
  } finally {
    endDocumentJob();
  }
}

function haystackOf(filename, relativePath) {
  return `${relativePath || ''} ${filename || ''}`;
}

/** Match old filenames/paths to employees. Unique hits may be paired; ambiguous hits stay suggestions. */
export function suggestEmployeesForDoc(filename, relativePath, employees = []) {
  const hay = haystackOf(filename, relativePath);
  const hayNorm = hay.replaceAll('_', ' ');
  const idHitsRaw = [];
  const hayUpper = hay.toUpperCase();
  for (const e of employees) {
    const id = String(e.id || '').trim();
    if (!id) continue;
    const needle = id.toUpperCase();
    let from = 0;
    let hit = false;
    while (from <= hayUpper.length) {
      const i = hayUpper.indexOf(needle, from);
      if (i < 0) break;
      const before = i === 0 ? '' : hayUpper[i - 1];
      const after = hayUpper[i + needle.length] || '';
      if ((!before || !/[A-Z0-9]/.test(before)) && (!after || !/[A-Z0-9]/.test(after))) { hit = true; break; }
      from = i + 1;
    }
    if (hit) idHitsRaw.push(e);
  }
  const idHits = idHitsRaw.filter((e) => !idHitsRaw.some((o) => o.id !== e.id && String(o.id).toUpperCase().includes(String(e.id).toUpperCase()) && String(o.id).length > String(e.id).length));
  const nameHitsRaw = employees.filter((e) => {
    const name = String(e.name || '').trim();
    return name.length >= 2 && (hay.includes(name) || hayNorm.includes(name));
  });
  const nameHits = nameHitsRaw.filter((e) => !nameHitsRaw.some((o) => o.id !== e.id && String(o.name || '').includes(e.name) && o.name !== e.name));
  const suggestions = [];
  const seen = new Set();
  for (const hit of [...idHits, ...nameHits]) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    suggestions.push({employeeId: hit.id, name: hit.name});
  }
  let employeeId = null;
  if (idHits.length === 1) employeeId = idHits[0].id;
  else if (idHits.length === 0 && nameHits.length === 1) employeeId = nameHits[0].id;
  return {employeeId, suggestions, ambiguous: !employeeId && suggestions.length > 1};
}

export function folderConfig() {
  return {
    identity: process.env.NAS_IDENTITY_PATH || '',
    bank: process.env.NAS_BANK_PATH || '',
    license: process.env.NAS_LICENSE_PATH || '',
    resume: process.env.NAS_RESUME_PATH || '',
  };
}

export function displayFolder(category) {
  const folders = folderConfig();
  return folders[category] || '';
}


export function leftIdentityPath() {
  return process.env.NAS_IDENTITY_LEFT_PATH || '';
}

/** Primary write folder first, then the other 在職 identity/license folder, then 離職. */
export function folderRoots(category) {
  const folders = folderConfig();
  const primary = folders[category] || '';
  const roots = [];
  const add = (root) => {
    if (!root) return;
    const key = path.resolve(root);
    if (!roots.some((r) => path.resolve(r) === key)) roots.push(root);
  };
  add(primary);
  if (category === 'identity' || category === 'license') {
    add(folders.identity);
    add(folders.license);
    add(leftIdentityPath());
  }
  return roots;
}

function safeJoinRoot(root, relativePath) {
  const rel = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel || rel.split('/').includes('..')) return null;
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

export async function resolveDocFile(category, relativePath) {
  for (const root of folderRoots(category)) {
    const abs = safeJoinRoot(root, relativePath);
    if (!abs) continue;
    try {
      const st = await stat(abs);
      if (st.isFile()) {
        const display = String(root).replace(/\\/g, '/') + '/' + String(relativePath || '').replace(/\\/g, '/');
        return {abs, root, displayPath: display};
      }
    } catch { /* try next root */ }
  }
  return null;
}

export function isPrimaryDocRoot(root, category) {
  const primary = folderConfig()[category];
  if (!primary || !root) return false;
  return path.resolve(root) === path.resolve(primary);
}

export async function enrichDocuments(docs = []) {
  const out = [];
  for (const d of docs) {
    const ignored = isIgnoredDocFile(d.filename) || isIgnoredDocFile(d.relativePath);
    if (ignored) {
      out.push({...d, available: false});
      continue;
    }
    const hit = await resolveDocFile(d.category, d.relativePath || d.filename);
    out.push({...d, available: Boolean(hit), displayPath: hit?.displayPath || d.displayPath || ''});
  }
  return out;
}

export function isIgnoredDocFile(filename) {
  const base = String(filename || '').split('/').pop();
  if (!base) return true;
  const lower = base.toLowerCase();
  if (lower === 'thumbs.db' || lower === '.ds_store' || lower === 'desktop.ini') return true;
  if (base.includes('@SynoEAStream') || base.includes('@SynoResource')) return true;
  if (base.startsWith('._')) return true;
  return false;
}
export function safeName(name) {
  return String(name || '').replace(/[^\w\u3400-\u9fff-]/g, '_').slice(0, 60) || '未命名';
}

export function buildFilename(employeeId, employeeName, category, ext, when = new Date(), token = randomBytes(6).toString('hex')) {
  const label = DOC_TYPES[category];
  if (!label) throw new AppError(400, '文件種類不正確');
  const stamp = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(when).reduce((a, p) => (a[p.type] = p.value, a), {});
  // en-CA with time parts: YYYY-MM-DD and HH:MM:SS. Match Python %Y%m%dT%H%M%S
  const ymd = `${stamp.year}${stamp.month}${stamp.day}`;
  const hms = `${stamp.hour}${stamp.minute}${stamp.second}`;
  return `${employeeId}_${safeName(employeeName)}_${label}_${ymd}T${hms}_${token}${ext}`;
}

export function savedPath(category, filename) {
  const root = displayFolder(category);
  if (!root) return filename;
  return path.posix.join(root.replaceAll('\\', '/'), filename);
}

export async function saveUpload({category, employeeId, employeeName, mime, stream, size}) {
  const ext = MIMES[mime];
  if (!ext) throw new AppError(400, '只接受 JPG、PNG、WEBP 或 PDF');
  if (size > UPLOAD_LIMIT) throw new AppError(400, '檔案請小於 12MB');
  const root = folderConfig()[category];
  if (!root) throw new AppError(500, '尚未設定 ' + category + ' 文件資料夾');
  await mkdir(root, {recursive: true});
  const filename = buildFilename(employeeId, employeeName, category, ext);
  const dest = path.join(root, filename);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  const out = createWriteStream(dest, {flags, mode: 0o644});
  try {
    await pipeline(stream, out);
  } catch (e) {
    throw new AppError(400, '檔案寫入失敗');
  }
  const st = await stat(dest);
  return {filename, dest, displayPath: savedPath(category, filename), size: st.size, mtime: Math.trunc(st.mtimeMs)};
}

async function walk(dir) {
  const out = [];
  let entries;
  try { entries = await readdir(dir, {withFileTypes: true}); }
  catch (e) { return out; }
  for (const ent of entries) {
    if (ent.name === '@eaDir' || ent.name === '@SynoResource' || ent.name === '@SynoEAStream') continue;
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...await walk(p));
    else if (ent.isFile() && !isIgnoredDocFile(ent.name)) out.push(p);
  }
  return out;
}

function parseManaged(filename) {
  if (!SCAN_NAME.test(filename)) return null;
  const m = filename.match(/^([A-Z0-9_-]+)_(.+)_(身分證|存摺|駕照|履歷表)_\d{8}T\d{6}_[a-f0-9]{12}\.[a-zA-Z]+$/);
  if (!m) return null;
  return {employeeId: m[1], nameHint: m[2].replaceAll('_', ' '), category: LABEL_TO_CAT[m[3]]};
}

function folderGroups() {
  const folders = folderConfig();
  const groups = [];
  const index = new Map();
  for (const [category, root] of Object.entries(folders)) {
    if (!root) continue;
    const key = path.resolve(root);
    if (!index.has(key)) {
      index.set(key, {root, categories: []});
      groups.push(index.get(key));
    }
    const g = index.get(key);
    if (!g.categories.includes(category)) g.categories.push(category);
  }
  return groups;
}

function categoriesForScan(categories, filename, relativePath, existing = []) {
  const parsed = parseManaged(filename);
  if (parsed && categories.includes(parsed.category)) return [parsed.category];
  const hits = existing.filter((d) => categories.includes(d.category) && d.relativePath === relativePath).map((d) => d.category);
  if (hits.length) return [...new Set(hits)];
  if (categories.length === 1) return categories;
  return [];
}

function existingDoc(existing, category, relativePath) {
  return (existing || []).find((d) => d.category === category && d.relativePath === relativePath) || null;
}

export async function scanFolders(hr, employees, {lock = true} = {}) {
  if (lock) return withDocumentJob('scan', () => scanFoldersBody(hr, employees));
  return scanFoldersBody(hr, employees);
}

async function scanFoldersBody(hr, employees) {
  const found = [];
  const existing = (await hr.state()).documents || [];
  const existingByKey = new Map(existing.map((d) => [d.category + ':' + d.relativePath, d]));
  let paired = 0;
  let suggested = 0;
  let unmatched = 0;
  let skipped = 0;
  for (const {root, categories} of folderGroups()) {
    try { await access(root); } catch { skipped += 1; continue; }
    for (const category of categories) await hr.markDocumentsUnavailable(category);
    const files = await walk(root);
    for (const abs of files) {
      const st = await stat(abs);
      if (!st.isFile()) continue;
      const filename = path.basename(abs);
      const relativePath = path.relative(root, abs).split(path.sep).join('/');
      const cats = categoriesForScan(categories, filename, relativePath, existing);
      if (!cats.length) { skipped += 1; continue; }
      const parsed = parseManaged(filename);
      const guessed = suggestEmployeesForDoc(filename, relativePath, employees);
      let employeeId = null;
      let suggestions = guessed.suggestions;
      if (parsed && employees.some((e) => e.id === parsed.employeeId)) {
        employeeId = parsed.employeeId;
        if (!suggestions.some((s) => s.employeeId === employeeId)) {
          const emp = employees.find((e) => e.id === employeeId);
          suggestions = [{employeeId, name: emp?.name || parsed.nameHint || employeeId}, ...suggestions];
        }
      } else if (parsed?.nameHint) {
        const hits = employees.filter((e) => e.name && (e.name === parsed.nameHint || parsed.nameHint.includes(e.name) || e.name.includes(parsed.nameHint)));
        const unique = hits.length === 1 ? hits[0] : null;
        if (unique) employeeId = unique.id;
        suggestions = hits.map((h) => ({employeeId: h.id, name: h.name}));
        if (!employeeId && guessed.employeeId) employeeId = guessed.employeeId;
        if (!suggestions.length) suggestions = guessed.suggestions;
      } else if (guessed.employeeId) {
        employeeId = guessed.employeeId;
      }
      for (const category of cats) {
        const prev = existingByKey.get(category + ':' + relativePath) || existingDoc(existing, category, relativePath);
        const alreadyBound = Boolean(prev?.employeeId || prev?.candidateId);
        const id = prev?.id || ('D-' + createHash('sha1').update(category + ':' + relativePath).digest('hex').slice(0, 16));
        const row = {id, category, relativePath, filename, size: st.size, mtime: Math.trunc(st.mtimeMs), available: true, employeeId: alreadyBound ? (prev.employeeId || null) : employeeId, candidateId: prev?.candidateId || null, suggestions};
        await hr.insertDocument(row, null);
        found.push(row);
        const bound = alreadyBound || Boolean(row.employeeId);
        if (!alreadyBound && row.employeeId) paired += 1;
        else if (!bound && suggestions.length) suggested += 1;
        if (!bound) unmatched += 1;
      }
    }
  }
  const pendingOcr = ((await hr.state()).ocrReviews || []).filter((r) => r.status === 'pending').length;
  const summary = {
    at: new Date().toISOString(),
    count: found.length,
    scanned: found.length,
    paired,
    suggested,
    unmatched,
    pendingOcr,
    failed: 0,
    skipped,
  };
  await hr.setSetting('lastScan', summary);
  return summary;
}

export function fileId() {
  return 'D-' + randomBytes(8).toString('hex');
}
