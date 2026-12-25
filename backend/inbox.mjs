// 收件匣（分揀員）：什麼檔案都收 → 判斷是什麼 → 財務文件／名片照舊自動歸檔（有把握才自動），
// 身分證、居留證、駕照、存摺、履歷、離職單、薪資檔一律先加密暫存，等老闆確認後才歸到原本的人資資料夾。
// 不開立發票、不寄對帳單、不傳 LINE；個資內容不寫進稽核紀錄。
import {createCipheriv, createDecipheriv, randomBytes, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {mkdir, readFile, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {AppError} from './domain.mjs';
import {piiKey} from './hr-crypto.mjs';
import {
  CLASSIFY_SCHEMA, DOC_TYPES, AUTO_CONFIDENCE, classifyPrompt, classifyWithGemini, matchOrganization,
  financeRoot, normalizeDate, normalizeMonth, taipeiToday, moveFile, saveToInbox,
} from './finance.mjs';
import {orgDirectoryKind, isClientKind, resolveEntityFolder, safeJoinRoot, uniqueDest, safeFileName} from './directory-docs.mjs';
import {parseCsv, parseSheetRows, baiqiSalaryId} from './hr-salary-import.mjs';
import {normName} from './hr-sheet-sync.mjs';
import {normKey} from './finance.mjs';
import {normalizeExtract, extractFromFile} from './hr-ocr.mjs';
import {last4} from './hr-crypto.mjs';

export const CARD_TYPE = '名片';
export const HR_TYPE_CATEGORY = {'身分證': 'identity', '居留證': 'identity', '駕照': 'license', '存摺': 'bank', '履歷': 'resume'};
export const PERSONAL_TYPES = ['身分證', '居留證', '駕照', '存摺', '履歷', '離職單', '薪資檔'];
export const INBOX_TYPES = [...DOC_TYPES.filter((t) => t !== '其他'), CARD_TYPE, ...PERSONAL_TYPES, '其他'];
export const PII_TYPES = new Set(PERSONAL_TYPES);
export const SALARY_COMPANIES = ['百麒', '百富', '日聖', '百銘', '百麒國際', '百麒洗衣'];
export const DEFAULT_SALARY_COMPANY = '百麒';
export const SALARY_FOLDER = '薪資表';
export const PURGE_DAYS = Math.max(1, Number(process.env.INBOX_PII_PURGE_DAYS || 30));
const SHEET_EXT = new Set(['.xlsx', '.xlsm', '.xls', '.csv']);
const HR_MIME = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.pdf': 'application/pdf'};

export function routeOf(docType) {
  if (HR_TYPE_CATEGORY[docType]) return 'hr';
  if (docType === CARD_TYPE) return 'card';
  if (docType === '離職單') return 'resignation';
  if (docType === '薪資檔') return 'salary';
  return 'finance';
}

export const INBOX_SCHEMA = {
  ...CLASSIFY_SCHEMA,
  properties: {
    ...CLASSIFY_SCHEMA.properties,
    docType: {type: 'string', enum: INBOX_TYPES},
    personName: {type: ['string', 'null']},
    employeeNo: {type: ['string', 'null']},
    contactName: {type: ['string', 'null']},
    contactTitle: {type: ['string', 'null']},
    contactPhones: {type: 'array', items: {type: 'string'}},
    contactEmail: {type: ['string', 'null']},
    contactAddress: {type: ['string', 'null']},
    cardKeywords: {type: 'array', items: {type: 'string'}},
    departureDate: {type: ['string', 'null']},
  },
  required: [...CLASSIFY_SCHEMA.required, 'personName', 'employeeNo', 'contactName', 'contactTitle', 'contactPhones', 'contactEmail', 'contactAddress', 'cardKeywords', 'departureDate'],
};

export function inboxPrompt(opts) {
  return classifyPrompt(opts) + `
這個收件匣什麼檔案都收，docType 也可以是：
- 名片：公司或店家名片。counterpartyName 填名片上的店家／公司名稱、counterpartyTaxId 填統編（有才填）；contactName、contactTitle、contactPhones（電話、手機、傳真都放進陣列）、contactEmail、contactAddress 填名片上的人與聯絡方式；cardKeywords 填名片上的營業項目、服務內容、販售品項、專長、品牌等可供搜尋的關鍵字（每個詞精簡，沒有就填 []）；description 填名片上的營業項目或主要文字摘要。orgId 只在公司名稱和「已知對象」完全一樣時才填。
- 身分證（中華民國國民身分證正面或反面）、居留證（外籍人士居留證）、駕照、存摺（銀行存摺封面／帳戶資料頁）、履歷（應徵履歷表）。
- 離職單：離職申請書、離職證明、離職切結書等員工離職文件；departureDate 填文件上的最後在職日或離職日（YYYY-MM-DD，民國年換成西元）。
- 薪資檔：多位員工的薪資明細或薪資表。
個人文件：personName 填文件上的人名，employeeNo 填文件上看得到的員工編號（沒有填 null）。不要抄寫身分證字號、居留證號、銀行帳號等號碼到任何欄位。
存摺的戶名如果是公司、商號或抬頭：personName 與 counterpartyName 都填戶名上的公司名稱（不要填帳號），counterpartyTaxId 只有看得到 8 碼統編才填。戶名是人名時 personName 填人名，counterpartyName 與 counterpartyTaxId 填 null。
非財務文件的 category、金額、發票號碼欄位一律填 null。`;
}

/* ---------- 個資加密暫存 ---------- */
const MAGIC = Buffer.from('IB1');
export function encryptBlob(buf) {
  const key = piiKey();
  if (!key) throw new AppError(503, '尚未設定 HR_PII_KEY，個資文件無法安全暫存');
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}
export function decryptBlob(enc) {
  const key = piiKey();
  if (!key) throw new AppError(503, '尚未設定 HR_PII_KEY，無法讀取暫存的個資文件');
  const b = Buffer.from(enc);
  if (!b.subarray(0, 3).equals(MAGIC)) throw new AppError(500, '暫存檔格式不正確');
  const d = createDecipheriv('aes-256-gcm', key, b.subarray(3, 15));
  d.setAuthTag(b.subarray(15, 31));
  try { return Buffer.concat([d.update(b.subarray(31)), d.final()]); }
  catch { throw new AppError(500, '暫存檔無法解密（HR_PII_KEY 可能被更換）'); }
}

export class InboxStore {
  constructor(pool) { this.pool = pool; }
  async putBlob(docId, buf) {
    await this.pool.query('INSERT INTO inbox_pii_blobs(doc_id, enc) VALUES($1,$2) ON CONFLICT(doc_id) DO UPDATE SET enc=excluded.enc', [docId, encryptBlob(buf)]);
  }
  async hasBlob(docId) { return Boolean((await this.pool.query('SELECT 1 FROM inbox_pii_blobs WHERE doc_id=$1', [docId])).rows[0]); }
  async getBlob(docId) {
    const row = (await this.pool.query('SELECT enc FROM inbox_pii_blobs WHERE doc_id=$1', [docId])).rows[0];
    return row ? decryptBlob(row.enc) : null;
  }
  async dropBlob(docId) { await this.pool.query('DELETE FROM inbox_pii_blobs WHERE doc_id=$1', [docId]); }
  async setDoc(id, {route, pii, target} = {}) {
    const sets = [], vals = [];
    if (route !== undefined) { vals.push(route); sets.push(`route=$${vals.length}`); }
    if (pii !== undefined) { vals.push(Boolean(pii)); sets.push(`pii=$${vals.length}`); }
    if (target !== undefined) { vals.push(target === null ? null : JSON.stringify(target)); sets.push(`target=$${vals.length}::jsonb`); }
    if (!sets.length) return;
    vals.push(id);
    await this.pool.query(`UPDATE fin_documents SET ${sets.join(',')}, updated_at=now() WHERE id=$${vals.length}`, vals);
  }
  /** 稽核紀錄：只記動作與種類，不記個資內容。 */
  async audit(docId, action, actor, detail = '') {
    await this.pool.query('INSERT INTO inbox_audit(doc_id, action, actor, detail) VALUES($1,$2,$3,$4)', [docId || null, action, actor || 'system', String(detail || '').slice(0, 300)]);
  }
  async auditLog(limit = 100) {
    return (await this.pool.query('SELECT doc_id, action, actor, detail, created_at FROM inbox_audit ORDER BY id DESC LIMIT $1', [Math.min(Number(limit) || 100, 500)])).rows;
  }
  async pending(limit = 200) {
    return (await this.pool.query("SELECT * FROM fin_documents WHERE status IN ('needs_review','error') ORDER BY created_at DESC LIMIT $1", [limit])).rows;
  }
  async recent(limit = 40) {
    return (await this.pool.query("SELECT * FROM fin_documents WHERE status NOT IN ('needs_review','error') ORDER BY updated_at DESC LIMIT $1", [limit])).rows;
  }
  async pendingCount() {
    return Number((await this.pool.query("SELECT count(*)::int AS n FROM fin_documents WHERE status IN ('needs_review','error')")).rows[0].n);
  }
  /** 超過 PURGE_DAYS 天沒確認的個資暫存檔直接刪除。 */
  async purgeExpired(days = PURGE_DAYS) {
    const rows = (await this.pool.query(`SELECT d.id FROM fin_documents d JOIN inbox_pii_blobs b ON b.doc_id=d.id
      WHERE d.status <> 'filed' AND b.created_at < now() - ($1::int * interval '1 day')`, [days])).rows;
    for (const r of rows) {
      await this.dropBlob(r.id);
      await this.pool.query("UPDATE fin_documents SET status='purged', questions='[]'::jsonb, error=$2, updated_at=now() WHERE id=$1", [r.id, `超過 ${days} 天未確認，暫存的個資檔已刪除`]);
      await this.audit(r.id, 'purge', 'system', `${days} 天未確認`);
    }
    return rows.length;
  }
}

export function startInboxPurge({pool, log = console.log}) {
  const inbox = new InboxStore(pool);
  const run = () => inbox.purgeExpired().then((n) => { if (n) log(`收件匣：已刪除 ${n} 份逾期未確認的個資暫存檔`); }).catch((e) => console.error('Inbox purge failed:', e.name));
  setTimeout(run, 60_000).unref();
  setInterval(run, 24 * 3600_000).unref();
  return inbox;
}

/* ---------- 試算表：薪資檔在本機判斷，不送 AI ---------- */
export function readSheetValues(absPath, {timeoutMs = 30000} = {}) {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.csv') return readFile(absPath).then((b) => [{name: 'CSV', rows: parseCsv(b.toString('utf8'))}]);
  const script = fileURLToPath(new URL('./finance-excel/sheet_values.py', import.meta.url));
  return new Promise((resolve, reject) => {
    execFile('python3', [script, absPath], {timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024}, (err, stdout) => {
      if (err) return reject(new AppError(422, '無法讀取這個試算表，請另存成 .xlsx 或 CSV 後再上傳'));
      try { resolve(JSON.parse(stdout).sheets || []); } catch { reject(new AppError(422, '無法讀取這個試算表')); }
    });
  });
}

const SALARY_WORDS = ['實領', '實發', '應發', '薪資', '薪水', '本薪', '底薪', '勞保', '健保'];
/** 找出可以匯入的薪資分頁；表頭看起來像薪資但對不上欄位時也標成薪資檔（一樣不送 AI）。 */
export function detectSalary(sheets) {
  let looksLike = false;
  for (const sh of sheets || []) {
    const rows = sh.rows || [];
    if (!rows.length) continue;
    try {
      const parsed = parseSheetRows(rows, null);
      if (parsed.rows.length) {
        const months = [...new Set(parsed.rows.map((r) => r.month).filter(Boolean))].sort();
        return {isSalary: true, sheet: sh.name, rows: parsed.rows, months, warnings: parsed.warnings || []};
      }
    } catch { /* 不是可匯入的格式 */ }
    const head = rows.slice(0, 6).flat().map((c) => String(c || ''));
    const hits = SALARY_WORDS.filter((w) => head.some((c) => c.includes(w))).length;
    if (hits >= 2) looksLike = true;
  }
  return looksLike ? {isSalary: true, sheet: null, rows: [], months: [], warnings: ['看起來是薪資表，但找不到「月份／員工編號／實領」欄位，只能歸檔原檔']} : {isSalary: false};
}

/* ---------- 員工、名片 ---------- */
export async function employeeList(hr) {
  if (!hr?.pool) return [];
  const rows = (await hr.pool.query('SELECT id, payload FROM hr_employees ORDER BY id')).rows;
  return rows.map((r) => ({id: r.id, name: r.payload?.name || '', departureDate: r.payload?.departureDate || '', status: r.payload?.status || ''}));
}

/** 只在本機比對：員工編號完全相同，或姓名唯一完全相同。名單不送 AI。 */
export function suggestEmployee(employees, {personName, employeeNo} = {}) {
  const key = employeeNo ? baiqiSalaryId(employeeNo) : '';
  if (key) {
    const hits = employees.filter((e) => baiqiSalaryId(e.id) === key);
    if (hits.length === 1) return {employeeId: hits[0].id, how: 'id'};
  }
  const nm = normName(personName);
  if (nm) {
    const hits = employees.filter((e) => normName(e.name) === nm);
    if (hits.length === 1) return {employeeId: hits[0].id, how: 'name'};
    if (hits.length > 1) return {employeeId: null, how: 'ambiguous'};
  }
  return {employeeId: null, how: null};
}

/** 廠商存摺要比對的名稱：廠商名稱、別名、學過的抬頭。不含搜尋關鍵字，避免「發票」這類詞誤中。 */
function vendorLabels(org, rules = []) {
  const names = [org?.name, ...(org?.aliases || []), org?.legalName, org?.title];
  for (const rule of rules) if (rule?.org_id === org?.id && rule.name) names.push(rule.name);
  return names.map((n) => String(n || '').trim()).filter(Boolean);
}

export function vendorOrgs(organizations = []) {
  return organizations.filter((o) => o && o.id && o.kind !== '內部' && !isClientKind(o.kind));
}

/**
 * 存摺歸檔對象：員工編號或唯一同名，以及廠商名稱／別名／抬頭／統編。
 * 兩邊都中、或同一邊多筆時不自動選定，讓確認畫面改選。
 */
export function suggestPassbookParty({employees = [], organizations = [], rules = []} = {}, hints = {}) {
  let employee = suggestEmployee(employees, {personName: hints.personName, employeeNo: hints.employeeNo});
  if (!employee.employeeId && employee.how !== 'ambiguous' && hints.accountName && normName(hints.accountName) !== normName(hints.personName)) {
    const byAccount = suggestEmployee(employees, {personName: hints.accountName});
    if (byAccount.employeeId || byAccount.how === 'ambiguous') employee = byAccount;
  }
  const vendors = vendorOrgs(organizations);
  const labels = [hints.counterpartyName, hints.accountName, hints.personName].map((s) => String(s || '').trim()).filter(Boolean);
  const tax = /^\d{8}$/.test(String(hints.counterpartyTaxId || '')) ? String(hints.counterpartyTaxId) : '';
  let vendor = {orgId: null, orgName: null, how: null};
  if (tax) {
    const ruled = (rules || []).find((r) => r.tax_id === tax && r.org_id && vendors.some((o) => o.id === r.org_id));
    const byField = vendors.filter((o) => String(o.taxId || '') === tax);
    const org = ruled ? vendors.find((o) => o.id === ruled.org_id) : (byField.length === 1 ? byField[0] : null);
    if (org) vendor = {orgId: org.id, orgName: org.name, how: 'taxId'};
    else if (!ruled && byField.length > 1) vendor = {orgId: null, orgName: null, how: 'ambiguous'};
  }
  if (!vendor.orgId && vendor.how !== 'ambiguous') {
    const keys = [...new Set(labels.map((n) => normKey(n)).filter((k) => k.length >= 2))];
    const exact = vendors.filter((o) => keys.some((k) => vendorLabels(o, rules).some((nm) => normKey(nm) === k)));
    if (exact.length === 1) vendor = {orgId: exact[0].id, orgName: exact[0].name, how: 'name'};
    else if (exact.length > 1) vendor = {orgId: null, orgName: null, how: 'ambiguous'};
    else {
      const partial = vendors.filter((o) => keys.some((k) => vendorLabels(o, rules).some((nm) => {
        const n = normKey(nm);
        if (n.length < 2 || k.length < 2 || n === k) return false;
        const [shorter, longer] = n.length < k.length ? [n, k] : [k, n];
        return longer.includes(shorter) && shorter.length / longer.length >= 0.5;
      })));
      if (partial.length === 1) vendor = {orgId: partial[0].id, orgName: partial[0].name, how: 'partial'};
      else if (partial.length > 1) vendor = {orgId: null, orgName: null, how: 'ambiguous'};
    }
  }
  const empHit = Boolean(employee.employeeId);
  const venHit = Boolean(vendor.orgId);
  const partyAmbiguous = (empHit && venHit) || employee.how === 'ambiguous' || vendor.how === 'ambiguous';
  let party = null;
  if (!partyAmbiguous) {
    if (empHit) party = 'employee';
    else if (venHit) party = 'vendor';
  }
  return {
    party,
    employeeId: party === 'employee' ? employee.employeeId : null,
    employeeMatch: employee.how || null,
    orgId: party === 'vendor' ? vendor.orgId : null,
    orgName: party === 'vendor' ? vendor.orgName : null,
    vendorMatch: vendor.how || null,
    partyAmbiguous,
    suggestedEmployeeId: employee.employeeId || null,
    suggestedOrgId: vendor.orgId || null,
    suggestedOrgName: vendor.orgName || null,
  };
}

/** 辨識結果只留銀行、分行、戶名與末四碼。完整帳號不放進文件欄位。 */
export function passbookPreview(extracted) {
  if (!extracted || extracted.skipped) return {};
  const norm = normalizeExtract('bank', extracted);
  if (!norm.bankCode && !norm.branch && !norm.account && !norm.accountName) return {};
  const tail = norm.account ? last4(norm.account) : '';
  const out = {};
  if (norm.bankCode) { out.bankCode = norm.bankCode; out.bank = norm.bankCode; }
  if (norm.branch) out.branch = norm.branch;
  if (norm.accountName) out.accountName = norm.accountName;
  if (tail) { out.accountLast4 = tail; out.accountMasked = '••••' + tail; }
  return out;
}

function usableAccount(value, last4digits) {
  const s = String(value || '').trim();
  if (!s) return '';
  const cleaned = s.replace(/[^\d-]/g, '');
  if (!cleaned) return '';
  if (last4digits && cleaned === String(last4digits)) return '';
  if (/^[•*xX·.\s]+$/.test(s.replace(/\d/g, ''))) return '';
  return cleaned;
}

/** 確認歸檔時要寫進 fin_org_remit 的欄位。遮罩或末四碼不會覆蓋既有帳號。 */
export function remitPatchFromPassbook({body = {}, extracted} = {}) {
  const preview = passbookPreview(extracted);
  const norm = extracted && !extracted.skipped ? normalizeExtract('bank', extracted) : {};
  const patch = {};
  const bank = clip(body.bank, 40) || preview.bank || '';
  const branch = clip(body.branch, 80) || preview.branch || '';
  const accountName = clip(body.accountName, 80) || preview.accountName || '';
  if (bank) patch.bank = bank;
  if (branch) patch.branch = branch;
  if (accountName) patch.accountName = accountName;
  const typed = usableAccount(body.account, preview.accountLast4);
  if (typed) patch.account = typed;
  else if (norm.account) patch.account = norm.account;
  return patch;
}

const clip = (v, n = 120) => (v === null || v === undefined ? '' : String(v).trim().slice(0, n));
export function cleanContact(c = {}) {
  const phones = (Array.isArray(c.phones) ? c.phones : String(c.phones || '').split(/[、,，\n]/)).map((p) => clip(p, 40)).filter(Boolean).slice(0, 4);
  const email = clip(c.email, 120);
  return {name: clip(c.name, 60), title: clip(c.title, 60), phones, email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '', address: clip(c.address, 160)};
}
export function contactLine(c) {
  return [c.name + (c.title ? `（${c.title}）` : ''), ...c.phones, c.email, c.address].filter(Boolean).join(' ');
}
const PLACEHOLDER = /^(—|-|－|尚未提供|無|未提供|n\/a)?$/i;
const digits = (s) => String(s || '').replace(/\D/g, '');
/** 把名片聯絡人加到對象的「聯絡人」欄；同電話或同 email 已存在就不重複加。 */
export function mergeContact(existing, c) {
  const line = contactLine(c);
  const cur = String(existing || '').trim();
  if (!line) return {contact: cur, added: false};
  if (PLACEHOLDER.test(cur)) return {contact: line, added: true};
  const curDigits = digits(cur);
  const dup = (c.email && cur.toLowerCase().includes(c.email.toLowerCase())) || c.phones.some((p) => digits(p).length >= 6 && curDigits.includes(digits(p)));
  if (dup) {
    if (c.address && !cur.includes(c.address)) return {contact: (cur + ' ' + c.address).slice(0, 2000), added: true};
    return {contact: cur, added: false};
  }
  return {contact: (cur + '\n' + line).slice(0, 2000), added: true};
}

export function cleanCardKeywords(raw, {company = '', contactName = ''} = {}) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[、,，;；/\n\r]+/);
  const skip = new Set([normKey(company), normKey(contactName)].filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const kw = clip(item, 100);
    const key = normKey(kw);
    if (!kw || !key || skip.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
    if (out.length >= 20) break;
  }
  return out;
}

export function mergeCardKeywords(existing = [], incoming = [], {company = '', contactName = ''} = {}) {
  const base = Array.isArray(existing) ? existing.map((k) => clip(k, 100)).filter(Boolean) : [];
  const skip = new Set([normKey(company), normKey(contactName), ...base.map(normKey)].filter(Boolean));
  const next = [...base];
  let added = false;
  for (const kw of cleanCardKeywords(incoming, {company, contactName})) {
    const key = normKey(kw);
    if (!key || skip.has(key) || next.length >= 20) continue;
    skip.add(key);
    next.push(kw);
    added = true;
  }
  return {keywords: next.slice(0, 20), added};
}

export function guessCardKind(text = '', kinds = []) {
  const s = String(text || '');
  const pick = (k) => (!kinds.length || kinds.includes(k)) ? k : (kinds[0] || '其他');
  if (/飯店|酒店|旅館|商旅|旅店|民宿|渡假|會館/.test(s)) return pick('飯店');
  if (/餐廳|餐飲|食堂|火鍋|燒肉|料理|廚房|居酒屋|茶餐廳|牛排|早午餐|小吃|宴會/.test(s)) return pick('餐廳');
  if (/化工|化學|洗劑|清潔劑|界面活性|漂白|原料|塑料|包材|紙器|袋/.test(s)) return pick('原料商');
  if (/設備|機械|機電|電機|鍋爐|烘乾|洗衣機|整燙|天車|空壓|冷氣|冷凍|空調|幫浦|泵|五金|工具|零件|備品|自動化|儀器/.test(s)) return pick('設備商');
  if (/工程|維修|修繕|水電|營造|裝潢|建築|消防|機電工程|焊接|配管|鐵工|環保/.test(s)) return pick('維修工程');
  return pick('其他');
}

export function cardFields(raw, organizations, rules) {
  const contact = cleanContact({name: raw?.contactName, title: raw?.contactTitle, phones: raw?.contactPhones, email: raw?.contactEmail, address: raw?.contactAddress});
  const company = clip(raw?.counterpartyName);
  const taxId = /^\d{8}$/.test(String(raw?.counterpartyTaxId || '')) ? String(raw.counterpartyTaxId) : null;
  const rawKeywords = Array.isArray(raw?.cardKeywords) ? raw.cardKeywords : (Array.isArray(raw?.keywords) ? raw.keywords : []);
  const desc = clip(raw?.description, 300);
  const keywords = cleanCardKeywords(rawKeywords.length ? rawKeywords : (desc ? desc.split(/[、,，;；/\n\r]+/) : []), {company, contactName: contact.name});
  const m = matchOrganization({counterpartyName: company, counterpartyTaxId: taxId, orgId: raw?.orgId || null}, organizations, rules);
  const exact = ['taxId', 'rule', 'name'].includes(m.how);
  const suggestedName = company || (contact.name ? `${contact.name}（名片）` : '');
  const suggestedKind = m.org?.kind || guessCardKind([company, desc, ...keywords, contact.title].filter(Boolean).join(' '));
  return {
    docType: CARD_TYPE,
    counterpartyName: company || null,
    counterpartyTaxId: taxId,
    contact,
    keywords,
    description: desc || '',
    suggestedName: suggestedName || null,
    suggestedKind,
    orgId: m.org?.id || null,
    orgName: m.org?.name || null,
    orgKind: m.org?.kind || null,
    match: m.how,
    exact,
  };
}

/** 個人文件的建議欄位（不含任何證號或銀行帳號）。存摺同時比對員工與廠商。 */
export function personFields(raw, employees, organizations = [], rules = []) {
  const docType = raw.docType;
  const s = suggestEmployee(employees, {personName: raw.personName, employeeNo: raw.employeeNo});
  const f = {docType, personName: clip(raw.personName, 60) || null, employeeNo: clip(raw.employeeNo, 20) || null, employeeId: s.employeeId, employeeMatch: s.how};
  if (docType === '離職單') f.departureDate = normalizeDate(raw.departureDate);
  if (docType === '存摺') Object.assign(f, suggestPassbookParty({employees, organizations, rules}, {
    personName: raw.personName, employeeNo: raw.employeeNo, accountName: raw.accountName,
    counterpartyName: raw.counterpartyName, counterpartyTaxId: raw.counterpartyTaxId,
  }));
  return f;
}

/** 讀存摺影像補上戶名與遮罩後的帳號，再重算要歸給員工還是廠商。完整帳號只留在記憶體。 */
export async function enrichPassbookFields({buf, filename, raw, employees, organizations, rules, config, extract}) {
  let extracted = null;
  if (buf) {
    try { extracted = await withTemp(buf, filename, (tmp) => extractFromFile({absPath: tmp, category: 'bank', filename, config, extract})); }
    catch { extracted = null; }
  }
  const preview = passbookPreview(extracted);
  const fields = personFields({...raw, docType: '存摺', accountName: preview.accountName || raw?.accountName || raw?.personName}, employees, organizations, rules);
  const merged = {...fields, ...preview};
  delete merged.account;
  return {fields: merged, extracted};
}

/* ---------- 歸檔 ---------- */
export async function writeUnique(dirRel, filename, buf) {
  const root = financeRoot();
  const dirAbs = safeJoinRoot(root, dirRel);
  if (!dirAbs) throw new AppError(500, '歸檔路徑無效');
  await mkdir(dirAbs, {recursive: true});
  const u = await uniqueDest(dirAbs, safeFileName(filename) || '文件');
  await writeFile(u.dest, buf, {flag: 'wx', mode: 0o644});
  return path.posix.join(dirRel, u.filename);
}

export function mergeCardMemo(existing, {description = '', keywords = [], taxId = ''} = {}) {
  const cur = String(existing || '').trim();
  const base = /^由名片建立$/.test(cur) ? '' : cur;
  const parts = [];
  const desc = clip(description, 300);
  if (desc && !base.includes(desc)) parts.push(desc);
  if (taxId && /^\d{8}$/.test(String(taxId)) && !base.includes(String(taxId))) parts.push(`統編：${taxId}`);
  const missingKw = (keywords || []).filter((k) => k && !base.includes(k));
  if (!desc && missingKw.length) parts.push(`營業項目：${missingKw.join('、')}`);
  if (!parts.length) return {memo: cur, updated: false};
  const addedText = parts.join('；');
  const next = base ? `${base}\n${addedText}` : addedText;
  return {memo: next.slice(0, 2000), updated: next !== cur};
}

/** 名片：圖片放到對象資料夾的「名片」，聯絡人與名片關鍵字加進名錄。 */
export async function fileCard({store, org, contact, keywords = [], description = '', taxId = null, buf, srcRel, originalName, actor}) {
  const entity = await resolveEntityFolder({store, kind: orgDirectoryKind(org), entityId: org.id, entityName: org.name, create: true});
  const ext = path.extname(originalName || '').toLowerCase() || '.jpg';
  const name = `${taipeiToday()}_${contact.name || '名片'}${ext}`;
  const dirRel = path.posix.join(entity.relativePath, '名片');
  let storedPath;
  if (srcRel) {
    const root = financeRoot();
    const dirAbs = safeJoinRoot(root, dirRel);
    await mkdir(dirAbs, {recursive: true});
    const u = await uniqueDest(dirAbs, safeFileName(name) || '名片' + ext);
    await moveFile(safeJoinRoot(root, srcRel), u.dest);
    storedPath = path.posix.join(dirRel, u.filename);
  } else {
    storedPath = await writeUnique(dirRel, name, buf);
  }
  let added = false, keywordsAdded = false;
  const hasContact = Boolean(contact.name || contact.phones.length || contact.email || contact.address);
  const cleanKw = cleanCardKeywords(keywords, {company: org.name, contactName: contact.name});
  if (hasContact || cleanKw.length || description || taxId || contact.title) {
    const state = await store.read();
    let changed = false;
    const orgs = state.organizations.map((o) => {
      if (o.id !== org.id) return o;
      const next = {...o};
      if (hasContact) {
        const r = mergeContact(o.contact, contact);
        if (r.added) { next.contact = r.contact; added = true; changed = true; }
      }
      if (contact.title && PLACEHOLDER.test(String(o.role || '').trim())) {
        next.role = contact.title;
        changed = true;
      }
      if (cleanKw.length) {
        const kw = mergeCardKeywords(o.keywords, cleanKw, {company: o.name, contactName: contact.name});
        if (kw.added) { next.keywords = kw.keywords; keywordsAdded = true; changed = true; }
      }
      if (description || taxId || cleanKw.length) {
        const mm = mergeCardMemo(o.memo, {description, keywords: cleanKw, taxId});
        if (mm.updated) { next.memo = mm.memo; changed = true; }
      }
      return changed ? next : o;
    });
    if (changed) await store.save(state.revision, {...state, organizations: orgs}, actor);
  }
  return {storedPath, contactAdded: added, keywordsAdded};
}

export function salaryDest(company, month, originalName) {
  const c = SALARY_COMPANIES.includes(company) ? company : DEFAULT_SALARY_COMPANY;
  return {company: c, dirRel: path.posix.join(SALARY_FOLDER, c), filename: `${month || taipeiToday()}_${safeFileName(originalName) || '薪資檔'}`};
}

export function hrMime(name) { return HR_MIME[path.extname(String(name || '')).toLowerCase()] || ''; }
export function isSheet(name) { return SHEET_EXT.has(path.extname(String(name || '')).toLowerCase()); }

/** 把暫存的內容寫到暫存檔交給辨識（離開函式就刪掉）。 */
export async function withTemp(buf, originalName, fn) {
  const ext = path.extname(originalName || '').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.bin';
  const tmp = path.join(os.tmpdir(), `inbox-${randomUUID()}${ext}`);
  await writeFile(tmp, buf, {mode: 0o600});
  try { return await fn(tmp); } finally { await unlink(tmp).catch(() => {}); }
}

/** 辨識：試算表先在本機判斷是不是薪資檔（薪資檔不送 AI）；其他交給 AI。 */
export async function classifyInbox({absPath, filename, organizations, rules, companies, config, classify}) {
  if (isSheet(filename)) {
    let sheets = null;
    try { sheets = await readSheetValues(absPath); } catch { sheets = null; }
    const sal = sheets ? detectSalary(sheets) : {isSalary: false};
    if (sal.isSalary) {
      return {raw: {docType: '薪資檔', confidence: 1, description: sal.months.length ? `薪資 ${sal.months.join('、')}，${sal.rows.length} 筆` : '薪資表', uncertainties: sal.warnings}, salary: sal};
    }
  }
  const raw = classify
    ? await classify({absPath, filename, organizations, inbox: true})
    : await classifyWithGemini({absPath, filename, organizations, rules, companies, config, prompt: inboxPrompt({organizations, rules, companies}), schema: INBOX_SCHEMA});
  return {raw: {...raw, docType: INBOX_TYPES.includes(raw?.docType) ? raw.docType : (raw?.docType ? '其他' : '其他')}, salary: null};
}

export function needsAsk(docType) { return PII_TYPES.has(docType); }
export function lastMonth() {
  const [y, m] = taipeiToday().split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}
export {normalizeMonth, AUTO_CONFIDENCE};
