// Bulk dry-run / apply of current official quotation prices onto 價格總表.
// Append-only. Never edits old rows. Default is dry-run.
import {
  classifyOfficialQuotes, flattenItems, mergeOrgPrices, previewApply, quotedPrice, quotationEffectiveDate, taipeiToday,
} from './quotations.mjs';

export function officialQuotesForBulk(quotes, today = taipeiToday()) {
  const byOrg = new Map();
  for (const quote of quotes || []) {
    if (!byOrg.has(quote.orgId)) byOrg.set(quote.orgId, []);
    byOrg.get(quote.orgId).push(quote);
  }
  const selected = [];
  for (const list of byOrg.values()) {
    const classified = classifyOfficialQuotes(list, today);
    for (const quote of classified.active) selected.push({...quote, officialStatus: 'active', bulkReason: '現行正式報價'});
    for (const quote of classified.scheduled) {
      selected.push({
        ...quote,
        officialStatus: 'scheduled',
        bulkReason: quote.appliedAt ? '已寫入的下期正式報價（更正名稱）' : '已排程正式報價',
      });
    }
  }
  return selected;
}

export function buildBulkDiff({organizations, quotations, catalog, mapping, today = taipeiToday()} = {}) {
  const orgs = new Map((organizations || []).map((org) => [org.id, org]));
  const selected = officialQuotesForBulk(quotations, today);
  const customers = [];
  const sheetRows = [];
  const ambiguous = [];
  for (const quote of selected) {
    const org = orgs.get(quote.orgId);
    if (!org) {
      ambiguous.push({orgId: quote.orgId, reason: '找不到客戶'});
      continue;
    }
    if (!['飯店', '餐廳'].includes(org.kind)) continue;
    const dated = quotationEffectiveDate(quote);
    const preview = previewApply({
      quotation: {...quote, effectiveDate: dated.date},
      org,
      catalog: {...catalog, mapping},
      skipUnchanged: false,
      mapping,
    });
    const rows = preview.items.filter((item) => !item.ambiguous).map((item) => ({
      quoteItemName: item.name,
      quoteDepartment: item.department,
      hotelName: item.sheetHotelName,
      department: item.sheetDepartment,
      itemName: item.sheetItemName,
      price: item.newPrice,
      effectiveDate: preview.effectiveDate,
      sheetPrice: item.sheetPrice,
      sheetBlank: item.sheetBlank,
      sheetFound: item.sheetFound,
      currentPrice: item.currentPrice,
      kind: item.kind,
      kindLabel: item.kindLabel,
      skip: item.skip,
      alreadyPresent: item.alreadyPresent,
      dateConflict: item.dateConflict,
      aliasNote: item.aliasNote,
    }));
    const append = preview.sheetRows;
    sheetRows.push(...append);
    if (preview.ambiguous?.length) {
      ambiguous.push({
        orgId: org.id,
        orgName: org.name,
        category: quote.category,
        quotationId: quote.id,
        items: preview.ambiguous,
      });
    }
    customers.push({
      orgId: org.id,
      orgName: org.name,
      category: quote.category,
      quotationId: quote.id,
      officialStatus: quote.officialStatus,
      bulkReason: quote.bulkReason,
      effectiveDate: preview.effectiveDate,
      dateFallback: preview.dateFallback,
      matchedHotelName: preview.matchedHotelName,
      mappedHotels: preview.mappedHotels,
      appendCount: append.length,
      rows,
      ambiguous: preview.ambiguous,
      warnings: preview.warnings,
      sheetRows: append,
    });
  }
  return {
    today,
    dryRun: true,
    quotationCount: selected.length,
    customerCount: new Set(customers.map((row) => row.orgId)).size,
    appendCount: sheetRows.length,
    customers,
    ambiguous,
    sheetRows,
  };
}

export function formatBulkReport(diff) {
  const lines = [];
  lines.push(`價格總表同步預覽（${diff.dryRun ? 'dry-run，不寫入' : 'apply'}）`);
  lines.push(`日期 ${diff.today}；正式報價 ${diff.quotationCount} 份；客戶 ${diff.customerCount}；將新增 ${diff.appendCount} 列`);
  lines.push('啟用日預設用報價的 effectiveDate。正式報價本來就必填啟用日；若缺，改用報價日期，再缺則用 2000-01-01。');
  lines.push('只追加新列，不改舊列。價格相同或總表空白都會列入，已有同名同日同價列則略過。');
  lines.push('');
  for (const customer of diff.customers) {
    lines.push(`## ${customer.orgName}／${customer.category}（${customer.bulkReason}，啟用日 ${customer.effectiveDate}）`);
    lines.push(`對照名稱：${(customer.mappedHotels || []).join('、') || customer.matchedHotelName || '（無）'}`);
    if (customer.dateFallback) lines.push(`注意：${customer.dateFallback}`);
    const writeRows = customer.rows.filter((row) => !row.skip);
    if (!writeRows.length) lines.push('（沒有要新增的列）');
    for (const row of customer.rows) {
      const sheet = !row.sheetFound ? '總表沒有這一列' : row.sheetBlank || row.sheetPrice === null ? '空白' : String(row.sheetPrice);
      const action = row.skip ? (row.alreadyPresent ? '已有相同列' : row.dateConflict ? '同日不同價，略過' : '略過') : '新增';
      lines.push(`- [${action}] ${row.hotelName}／${row.department}／${row.itemName}  價格 ${row.price}  啟用日 ${row.effectiveDate}  目前總表 ${sheet}${row.aliasNote ? '  ' + row.aliasNote : ''}`);
    }
    for (const item of customer.ambiguous || []) {
      lines.push(`- [不明確] ${item.department || ''}／${item.name}：${item.reason}`);
    }
    lines.push('');
  }
  if (diff.ambiguous.length) {
    lines.push('## 名稱不明確（不寫入）');
    for (const row of diff.ambiguous) {
      lines.push(`- ${row.orgName || row.orgId} ${row.category || ''}：${(row.items || []).map((item) => item.reason).join('；') || row.reason}`);
    }
  }
  return lines.join('\n');
}

function sheetWriteFailed(sheet, rowCount) {
  return Boolean(sheet?.error) || sheet?.reason === 'no-sa' || (rowCount > 0 && sheet?.dryRun);
}

function sheetWriteError(sheet) {
  return sheet?.error
    || (sheet?.reason === 'no-sa' ? '尚未設定 Google 服務帳戶，價格總表沒有寫入' : '')
    || (sheet?.dryRun ? '價格總表沒有寫入' : '');
}

export async function applyBulkDiff({diff, quotations, store, sheetWriter, actor} = {}) {
  const rows = diff.sheetRows || [];
  let sheet = {appended: 0, dryRun: false, reason: 'empty'};
  if (rows.length) sheet = await sheetWriter(rows);
  if (sheetWriteFailed(sheet, rows.length)) {
    return {sheet, applied: [], appendCount: 0, error: sheetWriteError(sheet)};
  }
  if (store) {
    const current = await store.read();
    let organizations = current.organizations;
    for (const customer of diff.customers) {
      if (!customer.quotationId) continue;
      const quote = await quotations.get(customer.orgId, customer.quotationId);
      const org = organizations.find((item) => item.id === customer.orgId);
      if (!quote || !org) continue;
      const items = flattenItems(quote.payload).map((item) => ({
        ...item,
        price: quotedPrice(item, quote.payload?.header?.calcMode, quote.payload?.header || {}),
      }));
      const merged = mergeOrgPrices(org, items, customer.effectiveDate);
      organizations = organizations.map((item) => item.id === org.id ? {...org, prices: merged.prices, priceNotes: merged.priceNotes} : item);
    }
    await store.save(current.revision, {
      organizations,
      records: current.records,
      tasks: current.tasks,
    }, actor || 'admin');
  }
  const applied = [];
  for (const customer of diff.customers) {
    if (!customer.quotationId) continue;
    const summary = {
      bulk: true,
      actor: actor || 'admin',
      effectiveDate: customer.effectiveDate,
      matchedHotelName: customer.matchedHotelName,
      mappedHotels: customer.mappedHotels,
      appendCount: customer.sheetRows.length,
      appendedRows: customer.sheetRows,
      ambiguous: customer.ambiguous,
      sheet,
      ok: !(customer.ambiguous || []).length,
      sheetError: '',
    };
    const saved = await quotations.markApplied(customer.orgId, customer.quotationId, summary);
    applied.push({quotationId: customer.quotationId, appliedAt: saved?.appliedAt || null, summary});
  }
  return {sheet, applied, appendCount: rows.length};
}
