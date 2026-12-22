import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ExcelJS from 'exceljs';
import {
  DEFAULT_TERMS, calcQuotationItem, flattenItems, headerNote, normalizePayload,
  normalizeQuotationColumns, usesSplitItemTable,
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

export const TEMPLATE_COLUMN_WIDTHS = [11, 24, 8.140625, 14.28515625, 11, 24, 8.140625, 14.28515625];
export const TEMPLATE_ROW_HEIGHTS = {
  1: 30,
  3: 16.5,
  4: 15,
  5: 26.45,
  6: 8.1,
  7: 21.95,
  8: 21,
  9: 21,
  10: 21,
  11: 21,
  12: 21,
  13: 9.95,
  14: 26.1,
  32: 9.95,
  33: 21.95,
  34: 18.95,
  35: 18.95,
  36: 18.95,
  37: 18.95,
  38: 28.15,
  39: 9.95,
  40: 21.95,
  41: 21.95,
  42: 21.95,
  43: 21.95,
  44: 21.95,
};
export const TEMPLATE_ITEM_ROWS = 17;
export const TEMPLATE_ITEM_SLOTS = TEMPLATE_ITEM_ROWS * 2;

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const fontName = 'Microsoft JhengHei';
const thin = {style: 'thin', color: {argb: 'FFD0D7DE'}};
const medium = {style: 'medium', color: {argb: 'FF2F3E4E'}};
const border = {top: thin, left: thin, bottom: thin, right: thin};
const fillSoft = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFF2F2F2'}};
const fillHead = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFD9D9D9'}};
const fillLabel = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFF4F6F8'}};
const fillWhite = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFFFFFFF'}};
const fillSign = {type: 'pattern', pattern: 'solid', fgColor: {argb: 'FFE8EEF2'}};

function slashDate(value) {
  const raw = String(value || '').trim();
  return raw ? raw.replace(/-/g, '/') : '';
}

function priceNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : '';
}

function applyBorderRange(ws, r1, c1, r2, c2, extra = {}) {
  for (let r = r1; r <= r2; r += 1) {
    for (let c = c1; c <= c2; c += 1) {
      ws.getCell(r, c).border = {...(ws.getCell(r, c).border || {}), ...border, ...extra};
    }
  }
}

function fillRange(ws, r1, c1, r2, c2, fill) {
  for (let r = r1; r <= r2; r += 1) {
    for (let c = c1; c <= c2; c += 1) ws.getCell(r, c).fill = fill;
  }
}

function merge(ws, r1, c1, r2, c2) {
  if (r1 === r2 && c1 === c2) return;
  ws.mergeCells(r1, c1, r2, c2);
}

function setRowHeight(ws, row, height) {
  ws.getRow(row).height = height;
}

export function quotationExportFilename(header, ext) {
  const client = String(header?.companyName || '報價單').replace(/[\\/:*?"<>|]/g, '_').trim() || '報價單';
  const date = String(header?.quoteDate || '').replace(/[\\/:*?"<>|]/g, '_') || '日期';
  return `${client}_報價單_${date}.${ext}`;
}

function publicDirs() {
  // Repo layout keeps this module in backend/; the production image copies it to /app.
  return [path.join(moduleDir, 'public'), path.join(moduleDir, '../public')];
}

function readPublicFile(name) {
  for (const dir of publicDirs()) {
    try {
      const bytes = readFileSync(path.join(dir, name));
      if (bytes.length) return bytes;
    } catch {
      // Try the other layout.
    }
  }
  return null;
}

function assetFromBundle(kind) {
  const source = readPublicFile('quotation-assets.js');
  if (!source) return null;
  const pattern = kind === 'logo'
    ? /logo:"data:image\/jpeg;base64,([^"]+)"/
    : /qr:"data:image\/png;base64,([^"]+)"/;
  const match = source.toString('utf8').match(pattern);
  if (!match) return null;
  const bytes = Buffer.from(match[1], 'base64');
  return bytes.length ? bytes : null;
}

function loadQuotationImage(kind) {
  const fileName = kind === 'logo' ? 'quotation-logo.jpg' : 'quotation-qr.png';
  const bytes = readPublicFile(fileName) || assetFromBundle(kind);
  if (!bytes) {
    throw new Error(kind === 'logo' ? '報價單缺少公司標誌，無法匯出 Excel' : '報價單缺少 QR code，無法匯出 Excel');
  }
  return bytes;
}

const SHEET_LABELS = {
  index: '項次',
  name: '品名 / 服務項目',
  spec: '規格',
  unit: '單位',
  original: '原價',
  up: '漲價',
  diff: '差價',
  neg: '議價',
  negdiff: '議價差價',
  unitPrice: '單價 (NTD)',
  note: '備註',
};

const EXTRA_COLUMN_WIDTHS = {
  index: 8, name: 18, spec: 12, unit: 8, original: 10, up: 10, diff: 9, neg: 10, negdiff: 11, unitPrice: 10, note: 14,
};

function resolveExportColumns(input, header) {
  const mode = header.previewMode === 'internal' ? 'internal' : 'customer';
  return normalizeQuotationColumns(input.columns || header.columns, mode);
}

function allocateSpans(columns, totalCols) {
  const spans = columns.map(() => 1);
  let left = Math.max(0, totalCols - columns.length);
  const prefer = ['name', 'note', 'spec'];
  while (left > 0) {
    let placed = false;
    for (const key of prefer) {
      const idx = columns.indexOf(key);
      if (idx >= 0 && left > 0) {
        spans[idx] += 1;
        left -= 1;
        placed = true;
      }
    }
    if (!placed) {
      spans[Math.max(0, spans.length - 1)] += 1;
      left -= 1;
    }
  }
  return spans;
}

function columnValue(key, item, header, n) {
  if (!item) return '';
  const c = calcQuotationItem(item, header);
  if (key === 'index') return n;
  if (key === 'name') return item.name || '';
  if (key === 'spec') return item.spec || '';
  if (key === 'unit') return item.unit || '';
  if (key === 'note') return item.note || '';
  if (key === 'unitPrice') return priceNumber(c.unit);
  if (key === 'neg' || key === 'negdiff') return c.hasNeg ? c[key] : '';
  return c[key];
}

function colLetter(n) {
  let s = '';
  let x = n;
  while (x > 0) {
    const m = (x - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

function applySheetWidths(ws, columns, split, lastCol) {
  if (split || lastCol === 8) {
    TEMPLATE_COLUMN_WIDTHS.forEach((width, idx) => {
      ws.getColumn(idx + 1).width = width;
    });
    return TEMPLATE_COLUMN_WIDTHS.slice();
  }
  const widths = columns.map((key) => EXTRA_COLUMN_WIDTHS[key] || 12);
  widths.forEach((width, idx) => {
    ws.getColumn(idx + 1).width = width;
  });
  return widths;
}

export async function buildQuotationXlsx(input = {}) {
  const payload = normalizePayload(input.payload || input, {
    orgName: input.orgName || input.payload?.header?.companyName || '',
    category: input.category || '房務',
  });
  const header = payload.header;
  const columns = resolveExportColumns(input, header);
  const split = usesSplitItemTable(columns);
  const lastCol = split ? 8 : Math.max(8, columns.length);
  const mid = Math.ceil(lastCol / 2);
  const items = flattenItems(payload);
  const itemRows = split
    ? Math.max(TEMPLATE_ITEM_ROWS, Math.ceil(items.length / 2) || TEMPLATE_ITEM_ROWS)
    : Math.max(TEMPLATE_ITEM_ROWS, items.length || TEMPLATE_ITEM_ROWS);
  const extra = itemRows - TEMPLATE_ITEM_ROWS;
  const lastItemRow = 14 + itemRows;
  const spacerAfterItems = lastItemRow + 1;
  const termsHead = spacerAfterItems + 1;
  const termsStart = termsHead + 1;
  const termsEnd = termsStart + 4;
  const spacerAfterTerms = termsEnd + 1;
  const signHead = spacerAfterTerms + 1;
  const signBodyStart = signHead + 1;
  const signBodyEnd = signHead + 3;
  const signFoot = signHead + 4;
  const lastRow = signFoot;

  const wb = new ExcelJS.Workbook();
  wb.creator = '百麒國際股份有限公司';
  const ws = wb.addWorksheet('報價單', {
    pageSetup: {
      paperSize: 9,
      orientation: 'portrait',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 1,
      scale: 88,
      horizontalCentered: true,
      verticalCentered: true,
      margins: {
        left: 0.3937007874015748,
        right: 0.3937007874015748,
        top: 0.3937007874015748,
        bottom: 0.3937007874015748,
        header: 0.5118110236220472,
        footer: 0.5118110236220472,
      },
    },
    views: [{showGridLines: false}],
    properties: {defaultRowHeight: 15.75},
  });

  const sheetWidths = applySheetWidths(ws, columns, split, lastCol);
  const metaCol = lastCol === 8 ? 4 : mid;

  merge(ws, 1, 1, 1, Math.max(1, metaCol - 1));
  merge(ws, 2, metaCol, 2, lastCol);
  merge(ws, 3, metaCol, 3, lastCol);
  merge(ws, 4, 1, 5, lastCol);
  ws.getCell(2, metaCol).value = '統一編號：96842769  ｜  電話：(07) 375-6936  ｜  傳真：(07) 375-5809';
  ws.getCell(2, metaCol).font = {name: fontName, size: 9};
  ws.getCell(2, metaCol).alignment = {vertical: 'middle', horizontal: 'left'};
  ws.getCell(3, metaCol).value = '公司地址：高雄市仁武區八德西路81巷63號  ｜  Email：h073756936@gmail.com';
  ws.getCell(3, metaCol).font = {name: fontName, size: 9};
  ws.getCell(3, metaCol).alignment = {vertical: 'middle', horizontal: 'left'};
  for (let c = metaCol; c <= lastCol; c += 1) ws.getCell(3, c).border = {bottom: medium};
  ws.getCell(4, 1).value = '報 價 單\nQUOTATION';
  ws.getCell(4, 1).font = {name: fontName, size: 14, bold: true};
  ws.getCell(4, 1).alignment = {vertical: 'middle', horizontal: 'center', wrapText: true};
  fillRange(ws, 4, 1, 5, lastCol, fillSoft);
  for (let c = 1; c <= lastCol; c += 1) ws.getCell(4, c).border = {top: medium};

  merge(ws, 7, 1, 7, mid);
  merge(ws, 7, mid + 1, 7, lastCol);
  ws.getCell(7, 1).value = '客戶資料  CLIENT INFORMATION';
  ws.getCell(7, mid + 1).value = '報價資訊  QUOTE DETAILS';
  for (const c of [1, mid + 1]) {
    ws.getCell(7, c).font = {name: fontName, size: 11, bold: true};
    ws.getCell(7, c).alignment = {vertical: 'middle', horizontal: 'left', indent: 1};
  }
  fillRange(ws, 7, 1, 7, lastCol, fillHead);

  const leftInfo = [
    ['客戶名稱', header.companyName || ''],
    ['統一編號', header.clientTaxId || ''],
    ['聯 絡 人', header.contact || ''],
    ['聯絡電話', header.phone || ''],
    ['電子信箱', header.email || ''],
  ];
  const rightInfo = [
    ['製表人', header.preparer || ''],
    ['報價日期', slashDate(header.quoteDate)],
    ['有效期限', slashDate(header.validUntil || input.effectiveDate || '')],
    ['聯絡窗口', header.contactWindow || ''],
    ['聯絡手機', header.contactMobile || ''],
  ];
  for (let i = 0; i < 5; i += 1) {
    const r = 8 + i;
    merge(ws, r, 2, r, mid);
    merge(ws, r, mid + 2, r, lastCol);
    ws.getCell(r, 1).value = leftInfo[i][0];
    ws.getCell(r, 2).value = leftInfo[i][1];
    ws.getCell(r, mid + 1).value = rightInfo[i][0];
    ws.getCell(r, mid + 2).value = rightInfo[i][1];
    for (const c of [1, mid + 1]) {
      ws.getCell(r, c).font = {name: fontName, size: 11, bold: true};
      ws.getCell(r, c).fill = fillLabel;
      ws.getCell(r, c).alignment = {vertical: 'middle', horizontal: 'center'};
      ws.getCell(r, c).border = border;
    }
    for (const c of [2, mid + 2]) {
      ws.getCell(r, c).font = {name: fontName, size: 11};
      ws.getCell(r, c).fill = fillWhite;
      ws.getCell(r, c).alignment = {vertical: 'middle', horizontal: 'left', indent: 1};
    }
    applyBorderRange(ws, r, 1, r, lastCol);
  }

  if (split) {
    const heads = ['項次', '品名 / 服務項目', '單位', '單價 (NTD)'];
    heads.forEach((label, idx) => {
      for (const col of [idx + 1, idx + 5]) {
        const cell = ws.getCell(14, col);
        cell.value = label;
        cell.font = {name: fontName, size: 11, bold: true};
        cell.fill = fillHead;
        cell.alignment = {vertical: 'middle', horizontal: 'center'};
        cell.border = {top: medium, left: thin, bottom: medium, right: thin};
      }
    });

    for (let i = 0; i < itemRows; i += 1) {
      const r = 15 + i;
      const left = items[i];
      const right = items[i + itemRows];
      const writeSide = (item, n, cols) => {
        const [cIndex, cName, cUnit, cPrice] = cols;
        ws.getCell(r, cIndex).value = item ? n : '';
        ws.getCell(r, cIndex).font = {name: fontName, size: 11, bold: true};
        ws.getCell(r, cIndex).fill = fillSoft;
        ws.getCell(r, cIndex).alignment = {vertical: 'middle', horizontal: 'center'};
        ws.getCell(r, cName).value = item?.name || '';
        ws.getCell(r, cName).font = {name: fontName, size: 11};
        ws.getCell(r, cName).alignment = {vertical: 'middle', horizontal: 'center', wrapText: true};
        ws.getCell(r, cUnit).value = item ? (item.unit || '') : '';
        ws.getCell(r, cUnit).font = {name: fontName, size: 11};
        ws.getCell(r, cUnit).alignment = {vertical: 'middle', horizontal: 'center'};
        if (item) {
          const unit = priceNumber(calcQuotationItem(item, header).unit);
          ws.getCell(r, cPrice).value = unit;
          ws.getCell(r, cPrice).numFmt = Number.isInteger(unit) ? '0' : '0.0';
        } else {
          ws.getCell(r, cPrice).value = '';
        }
        ws.getCell(r, cPrice).font = {name: fontName, size: 11};
        ws.getCell(r, cPrice).alignment = {vertical: 'middle', horizontal: 'center'};
        for (const c of cols) ws.getCell(r, c).border = border;
      };
      writeSide(left, i + 1, [1, 2, 3, 4]);
      writeSide(right, i + 1 + itemRows, [5, 6, 7, 8]);
      setRowHeight(ws, r, 24);
    }
  } else {
    const spans = allocateSpans(columns, lastCol);
    let cursor = 1;
    const ranges = columns.map((key, idx) => {
      const start = cursor;
      const end = cursor + spans[idx] - 1;
      cursor = end + 1;
      return {key, start, end};
    });
    ranges.forEach(({key, start, end}) => {
      merge(ws, 14, start, 14, end);
      const cell = ws.getCell(14, start);
      cell.value = SHEET_LABELS[key] || key;
      cell.font = {name: fontName, size: 11, bold: true};
      cell.fill = fillHead;
      cell.alignment = {vertical: 'middle', horizontal: 'center', wrapText: true};
      for (let c = start; c <= end; c += 1) {
        ws.getCell(14, c).border = {top: medium, left: thin, bottom: medium, right: thin};
        ws.getCell(14, c).fill = fillHead;
      }
    });
    for (let i = 0; i < itemRows; i += 1) {
      const r = 15 + i;
      const item = items[i];
      ranges.forEach(({key, start, end}) => {
        merge(ws, r, start, r, end);
        const cell = ws.getCell(r, start);
        const value = columnValue(key, item, header, i + 1);
        cell.value = value;
        cell.font = {name: fontName, size: 11, bold: key === 'index'};
        cell.alignment = {vertical: 'middle', horizontal: 'center', wrapText: true};
        if (key === 'index') cell.fill = fillSoft;
        if (item && ['original', 'up', 'diff', 'neg', 'negdiff', 'unitPrice'].includes(key) && typeof value === 'number') {
          cell.numFmt = Number.isInteger(value) ? '0' : '0.0';
        }
        for (let c = start; c <= end; c += 1) ws.getCell(r, c).border = border;
      });
      setRowHeight(ws, r, 24);
    }
  }

  merge(ws, termsHead, 1, termsHead, lastCol);
  ws.getCell(termsHead, 1).value = '交易條款與備註  TERMS & CONDITIONS';
  ws.getCell(termsHead, 1).font = {name: fontName, size: 11, bold: true};
  ws.getCell(termsHead, 1).alignment = {vertical: 'middle', horizontal: 'left', indent: 1};
  fillRange(ws, termsHead, 1, termsHead, lastCol, fillSoft);
  for (let c = 1; c <= lastCol; c += 1) ws.getCell(termsHead, c).border = {bottom: thin};

  merge(ws, termsStart, 1, termsEnd, lastCol);
  const terms = headerNote(header.note) || DEFAULT_TERMS;
  ws.getCell(termsStart, 1).value = terms;
  ws.getCell(termsStart, 1).font = {name: fontName, size: 9};
  ws.getCell(termsStart, 1).alignment = {vertical: 'middle', horizontal: 'left', wrapText: true, indent: 1};
  fillRange(ws, termsStart, 1, termsEnd, lastCol, fillWhite);
  for (let r = termsStart; r <= termsEnd; r += 1) {
    ws.getCell(r, 1).border = {left: thin, ...(r === termsStart ? {top: thin} : {}), ...(r === termsEnd ? {bottom: thin} : {})};
    ws.getCell(r, lastCol).border = {right: thin, ...(r === termsStart ? {top: thin} : {}), ...(r === termsEnd ? {bottom: thin} : {})};
    for (let c = 2; c < lastCol; c += 1) {
      ws.getCell(r, c).border = {
        ...(r === termsStart ? {top: thin} : {}),
        ...(r === termsEnd ? {bottom: thin} : {}),
      };
    }
  }

  merge(ws, signHead, 1, signHead, mid);
  merge(ws, signHead, mid + 1, signHead, lastCol);
  ws.getCell(signHead, 1).value = '客戶確認回簽  CLIENT APPROVAL';
  ws.getCell(signHead, mid + 1).value = '報價單位簽章  ISSUED BY';
  for (const c of [1, mid + 1]) {
    ws.getCell(signHead, c).font = {name: fontName, size: 11, bold: true};
    ws.getCell(signHead, c).alignment = {vertical: 'middle', horizontal: 'center'};
  }
  fillRange(ws, signHead, 1, signHead, lastCol, fillSign);
  applyBorderRange(ws, signHead, 1, signHead, lastCol);

  merge(ws, signBodyStart, 1, signBodyEnd, mid);
  merge(ws, signBodyStart, mid + 1, signBodyEnd, lastCol);
  ws.getCell(signBodyStart, 1).value = '\n\n\n授權簽名 / 公司大小章：_______________________';
  ws.getCell(signBodyStart, mid + 1).value = '\n\n\n業務經辦 / 主管核准：_______________________';
  for (const c of [1, mid + 1]) {
    ws.getCell(signBodyStart, c).font = {name: fontName, size: 11};
    ws.getCell(signBodyStart, c).alignment = {vertical: 'top', horizontal: 'left', wrapText: true, indent: 1};
  }
  applyBorderRange(ws, signBodyStart, 1, signBodyEnd, lastCol);

  merge(ws, signFoot, 1, signFoot, mid);
  merge(ws, signFoot, mid + 1, signFoot, lastCol);
  ws.getCell(signFoot, 1).value = '確認日期：　　　　年　　　月　　　日';
  ws.getCell(signFoot, mid + 1).value = '公司印鑑 / 報價專用章';
  ws.getCell(signFoot, 1).font = {name: fontName, size: 11};
  ws.getCell(signFoot, mid + 1).font = {name: fontName, size: 11};
  ws.getCell(signFoot, 1).alignment = {vertical: 'middle', horizontal: 'left', indent: 1};
  ws.getCell(signFoot, mid + 1).alignment = {vertical: 'middle', horizontal: 'center'};
  fillRange(ws, signFoot, 1, signFoot, lastCol, fillLabel);
  applyBorderRange(ws, signFoot, 1, signFoot, lastCol);

  const logo = loadQuotationImage('logo');
  const qr = loadQuotationImage('qr');
  const logoId = wb.addImage({buffer: logo, extension: 'jpeg'});
  ws.addImage(logoId, {
    tl: {col: 0.02, row: 0.02},
    br: {col: 2.35, row: 2.85},
    editAs: 'oneCell',
  });
  const qrId = wb.addImage({buffer: qr, extension: 'png'});
  ws.addImage(qrId, {
    tl: {col: Math.max(0, lastCol - 2.28), row: termsStart - 0.85},
    br: {col: lastCol - 0.45, row: termsEnd - 0.15},
    editAs: 'oneCell',
  });

  const baseHeights = {
    1: 30, 3: 16.5, 4: 15, 5: 26.45, 6: 8.1, 7: 21.95,
    8: 21, 9: 21, 10: 21, 11: 21, 12: 21, 13: 9.95, 14: 26.1,
  };
  for (const [row, height] of Object.entries(baseHeights)) setRowHeight(ws, Number(row), height);
  for (let r = 15; r <= lastItemRow; r += 1) setRowHeight(ws, r, 24);
  setRowHeight(ws, spacerAfterItems, 9.95);
  setRowHeight(ws, termsHead, 21.95);
  for (let r = termsStart; r <= termsStart + 3; r += 1) setRowHeight(ws, r, 18.95);
  setRowHeight(ws, termsEnd, 28.15);
  setRowHeight(ws, spacerAfterTerms, 9.95);
  for (let r = signHead; r <= signFoot; r += 1) setRowHeight(ws, r, 21.95);

  applySheetWidths(ws, columns, split, lastCol);

  ws.pageSetup.paperSize = 9;
  ws.pageSetup.orientation = 'portrait';
  ws.pageSetup.fitToPage = true;
  ws.pageSetup.fitToWidth = 1;
  ws.pageSetup.fitToHeight = 1;
  ws.pageSetup.scale = 88;
  ws.pageSetup.printArea = `A1:${colLetter(lastCol)}${lastRow}`;
  ws.pageSetup.horizontalCentered = true;
  ws.pageSetup.verticalCentered = true;

  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return {
    buffer,
    filename: quotationExportFilename(header, 'xlsx'),
    columns,
    header,
    itemRows,
    lastRow,
    lastCol,
    split,
    widths: sheetWidths,
    extra,
  };
}
