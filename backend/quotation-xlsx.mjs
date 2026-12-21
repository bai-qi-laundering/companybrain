import ExcelJS from 'exceljs';
import {
  DEFAULT_TERMS, headerNote, normalizePayload, normalizeQuotationColumns, quotedPrice,
} from './quotations.mjs';

export const QUOTATION_COLUMN_LABELS = {
  index: '項次',
  name: '品名',
  spec: '規格',
  unit: '單位',
  original: '原價',
  up: '漲價',
  diff: '差價',
  neg: '議價',
  negdiff: '議價差價',
  unitPrice: '單價',
  note: '備註',
};

const PRICE_KEYS = new Set(['original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice']);
const thin = {style: 'thin', color: {argb: 'FFCBD5E1'}};
const border = {top: thin, left: thin, bottom: thin, right: thin};
const fillHead = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFEEF2F6'}};
const fillFoot = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFF5F7FA'}};
const fillLabel = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFF4F6F8'}};
const fillTable = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFD9D9D9'}};
const fontName = 'Microsoft JhengHei';

const round1 = (n) => {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  const sign = x < 0 ? -1 : 1;
  return sign * Math.floor(Math.abs(x) * 10 + 0.5 + 1e-9) / 10;
};

function calcItem(item, header) {
  const original = round1(Number(item.price) || 0);
  const up = round1(original * (1 + (Number(header.pct) || 0) / 100));
  const diff = round1(up - original);
  const hasNeg = item.neg !== '' && item.neg != null && Number.isFinite(Number(item.neg));
  const neg = hasNeg ? round1(Number(item.neg)) : up;
  const negdiff = round1(neg - original);
  const unit = quotedPrice(item, header.calcMode, header) ?? (
    header.calcMode === 'original' ? original : header.calcMode === 'neg' ? neg : (hasNeg ? neg : up)
  );
  return {original, up, diff, neg, negdiff, unit};
}

function cellValue(key, item, header, n) {
  const c = calcItem(item, header);
  if (key === 'index') return n;
  if (key === 'name') return item.name || '';
  if (key === 'spec') return item.spec || '';
  if (key === 'unit') return item.unit || '';
  if (key === 'note') return item.note || '';
  if (key === 'unitPrice') return c.unit;
  return c[key];
}

function applyRangeBorder(ws, r1, c1, r2, c2) {
  for (let r = r1; r <= r2; r += 1) {
    for (let c = c1; c <= c2; c += 1) {
      ws.getCell(r, c).border = border;
    }
  }
}

function merge(ws, r1, c1, r2, c2) {
  if (r1 === r2 && c1 === c2) return;
  ws.mergeCells(r1, c1, r2, c2);
}

export function quotationExportFilename(header, ext) {
  const client = String(header?.companyName || '報價單').replace(/[\\/:*?"<>|]/g, '_').trim() || '報價單';
  const date = String(header?.quoteDate || '').replace(/[\\/:*?"<>|]/g, '_') || '日期';
  return `${client}_報價單_${date}.${ext}`;
}

export async function buildQuotationXlsx(input = {}) {
  const payload = normalizePayload(input.payload || input, {
    orgName: input.orgName || input.payload?.header?.companyName || '',
    category: input.category || '房務',
  });
  const header = payload.header;
  const mode = header.previewMode === 'internal' ? 'internal' : 'customer';
  const columns = normalizeQuotationColumns(input.columns || header.columns, mode);
  const colCount = Math.max(columns.length, 6);
  const mid = Math.ceil(colCount / 2);

  const wb = new ExcelJS.Workbook();
  wb.creator = '百麒國際股份有限公司';
  const ws = wb.addWorksheet('報價單', {
    pageSetup: {
      paperSize: 9,
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      horizontalCentered: true,
      margins: {left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2},
    },
    views: [{showGridLines: false}],
  });

  const widths = {index: 8, name: 18, spec: 14, unit: 8, original: 10, up: 10, diff: 10, neg: 10, negdiff: 12, unitPrice: 10, note: 16};
  for (let i = 1; i <= colCount; i += 1) {
    const key = columns[i - 1];
    ws.getColumn(i).width = widths[key] || 12;
  }

  let row = 1;
  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = '百麒國際股份有限公司';
  ws.getCell(row, 1).font = {name: fontName, size: 16, bold: true, color: {argb: 'FF1C2430'}};
  ws.getCell(row, 1).alignment = {vertical: 'middle', horizontal: 'left'};
  ws.getRow(row).height = 24;
  row += 1;

  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = '統一編號：96842769 | 電話：(07) 375-6936';
  ws.getCell(row, 1).font = {name: fontName, size: 10, color: {argb: 'FF334155'}};
  row += 1;

  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = '高雄市仁武區八德西路81巷63號';
  ws.getCell(row, 1).font = {name: fontName, size: 10, color: {argb: 'FF334155'}};
  row += 1;

  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = '報價單 QUOTATION';
  ws.getCell(row, 1).font = {name: fontName, size: 18, bold: true};
  ws.getCell(row, 1).alignment = {vertical: 'middle', horizontal: 'center'};
  ws.getRow(row).height = 28;
  row += 2;

  const infoStart = row;
  const leftPairs = [
    ['客戶名稱', header.companyName || ''],
    ['統一編號', header.clientTaxId || ''],
    ['聯絡人', header.contact || ''],
    ['電話', header.phone || ''],
  ];
  const rightPairs = [
    ['報價日期', header.quoteDate || ''],
    ['有效期限', header.validUntil || input.effectiveDate || ''],
    ['部門分類', input.category || ''],
    ['聯絡窗口', `${header.contactWindow || ''} ${header.contactMobile || ''}`.trim()],
  ];
  for (let i = 0; i < 4; i += 1) {
    const r = infoStart + i;
    ws.getCell(r, 1).value = leftPairs[i][0];
    ws.getCell(r, 1).fill = fillLabel;
    ws.getCell(r, 1).font = {name: fontName, size: 10, bold: true};
    merge(ws, r, 2, r, Math.max(2, mid - 1));
    ws.getCell(r, 2).value = leftPairs[i][1];
    ws.getCell(r, mid).value = rightPairs[i][0];
    ws.getCell(r, mid).fill = fillLabel;
    ws.getCell(r, mid).font = {name: fontName, size: 10, bold: true};
    merge(ws, r, mid + 1, r, colCount);
    ws.getCell(r, mid + 1).value = rightPairs[i][1];
    for (let c = 1; c <= colCount; c += 1) {
      ws.getCell(r, c).border = border;
      ws.getCell(r, c).font = ws.getCell(r, c).font || {name: fontName, size: 10};
      ws.getCell(r, c).alignment = {vertical: 'middle', horizontal: 'left', wrapText: true};
    }
    ws.getRow(r).height = 20;
  }
  row = infoStart + 5;

  let n = 0;
  for (const section of payload.sections || []) {
    merge(ws, row, 1, row, colCount);
    ws.getCell(row, 1).value = section.department || input.category || '';
    ws.getCell(row, 1).font = {name: fontName, size: 12, bold: true};
    row += 1;

    columns.forEach((key, idx) => {
      const cell = ws.getCell(row, idx + 1);
      cell.value = QUOTATION_COLUMN_LABELS[key] || key;
      cell.font = {name: fontName, size: 10, bold: true};
      cell.fill = fillTable;
      cell.border = border;
      cell.alignment = {vertical: 'middle', horizontal: 'center', wrapText: true};
    });
    for (let c = columns.length + 1; c <= colCount; c += 1) {
      ws.getCell(row, c).border = border;
      ws.getCell(row, c).fill = fillTable;
    }
    ws.getRow(row).height = 20;
    row += 1;

    const items = (section.items || []).filter((item) => item.name);
    if (!items.length) {
      merge(ws, row, 1, row, colCount);
      ws.getCell(row, 1).value = '尚未加入品項';
      applyRangeBorder(ws, row, 1, row, colCount);
      row += 1;
    } else {
      for (const item of items) {
        n += 1;
        columns.forEach((key, idx) => {
          const cell = ws.getCell(row, idx + 1);
          cell.value = cellValue(key, item, header, n);
          cell.font = {name: fontName, size: 10};
          cell.border = border;
          cell.alignment = {
            vertical: 'middle',
            horizontal: PRICE_KEYS.has(key) || key === 'index' || key === 'unit' ? 'center' : 'left',
            wrapText: true,
          };
          if (PRICE_KEYS.has(key) && typeof cell.value === 'number') cell.numFmt = '0.0';
        });
        for (let c = columns.length + 1; c <= colCount; c += 1) ws.getCell(row, c).border = border;
        ws.getRow(row).height = 18;
        row += 1;
      }
    }
    row += 1;
  }

  merge(ws, row, 1, row, colCount);
  const showDiff = columns.some((key) => ['original', 'up', 'diff', 'neg', 'negdiff'].includes(key));
  ws.getCell(row, 1).value = `共 ${n} 項・報價皆不含稅${showDiff ? '・差價＝漲價－原價' : ''}`;
  ws.getCell(row, 1).font = {name: fontName, size: 10, bold: true};
  ws.getCell(row, 1).alignment = {horizontal: 'right'};
  row += 2;

  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = '交易條款與備註 TERMS & CONDITIONS';
  ws.getCell(row, 1).font = {name: fontName, size: 11, bold: true};
  ws.getCell(row, 1).fill = fillHead;
  ws.getCell(row, 1).alignment = {vertical: 'middle', horizontal: 'left'};
  applyRangeBorder(ws, row, 1, row, colCount);
  ws.getRow(row).height = 20;
  row += 1;

  const terms = headerNote(header.note) || DEFAULT_TERMS;
  const termLines = String(terms).split('\n').length;
  merge(ws, row, 1, row, colCount);
  ws.getCell(row, 1).value = terms;
  ws.getCell(row, 1).font = {name: fontName, size: 9};
  ws.getCell(row, 1).alignment = {vertical: 'top', horizontal: 'left', wrapText: true};
  applyRangeBorder(ws, row, 1, row, colCount);
  ws.getRow(row).height = Math.max(72, termLines * 16);
  row += 2;

  const signStart = row;
  merge(ws, row, 1, row, mid);
  merge(ws, row, mid + 1, row, colCount);
  ws.getCell(row, 1).value = '客戶確認回簽  CLIENT APPROVAL';
  ws.getCell(row, mid + 1).value = '報價單位簽章  ISSUED BY';
  for (const c of [1, mid + 1]) {
    ws.getCell(row, c).font = {name: fontName, size: 11, bold: true};
    ws.getCell(row, c).fill = fillHead;
    ws.getCell(row, c).alignment = {vertical: 'middle', horizontal: 'center'};
  }
  applyRangeBorder(ws, row, 1, row, colCount);
  ws.getRow(row).height = 22;
  row += 1;

  merge(ws, row, 1, row, mid);
  merge(ws, row, mid + 1, row, colCount);
  ws.getCell(row, 1).value = '授權簽名 / 公司大小章：________________';
  ws.getCell(row, mid + 1).value = '業務經辦 / 主管核准：________________';
  ws.getCell(row, 1).alignment = {vertical: 'bottom', horizontal: 'left'};
  ws.getCell(row, mid + 1).alignment = {vertical: 'bottom', horizontal: 'left'};
  ws.getCell(row, 1).font = {name: fontName, size: 10};
  ws.getCell(row, mid + 1).font = {name: fontName, size: 10};
  applyRangeBorder(ws, row, 1, row, colCount);
  ws.getRow(row).height = 78;
  row += 1;

  merge(ws, row, 1, row, mid);
  merge(ws, row, mid + 1, row, colCount);
  ws.getCell(row, 1).value = '確認日期：　　　年　　月　　日';
  ws.getCell(row, mid + 1).value = '公司印鑑 / 報價專用章';
  ws.getCell(row, 1).fill = fillFoot;
  ws.getCell(row, mid + 1).fill = fillFoot;
  ws.getCell(row, 1).alignment = {vertical: 'middle', horizontal: 'left'};
  ws.getCell(row, mid + 1).alignment = {vertical: 'middle', horizontal: 'center'};
  ws.getCell(row, 1).font = {name: fontName, size: 10};
  ws.getCell(row, mid + 1).font = {name: fontName, size: 10};
  applyRangeBorder(ws, row, 1, row, colCount);
  for (let c = 1; c <= colCount; c += 1) {
    ws.getCell(signStart, c).fill = fillHead;
    ws.getCell(row, c).fill = fillFoot;
  }
  ws.getRow(row).height = 22;

  ws.pageSetup.paperSize = 9;
  ws.pageSetup.orientation = 'portrait';
  ws.pageSetup.fitToPage = true;
  ws.pageSetup.fitToWidth = 1;
  ws.pageSetup.fitToHeight = 0;
  ws.pageSetup.printArea = `A1:${ws.getColumn(colCount).letter}${row}`;

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return {buffer, filename: quotationExportFilename(header, 'xlsx'), columns, header};
}
