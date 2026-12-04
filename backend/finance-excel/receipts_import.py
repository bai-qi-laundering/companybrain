#!/usr/bin/env python3
"""Read a 點收表 workbook. Sheet must be named「月」.

Read-only: the workbook is never saved. Merged 入帳日 / 入帳金額 cells are expanded so a
group payment can be split later. 票號、銀行、分行 are never read and never appear in the output.
"""
import json
import re
import sys

MAX_ROWS = 8000
MAX_COLS = 40

# Longer aliases first so「發票(開票公司)」wins over「發票」.
ALIASES = (
    ('company', '發票(開票公司)'),
    ('company', '開票公司'),
    ('company', '發票'),
    ('pay', '付款(匯款/支票)'),
    ('pay', '付款方式'),
    ('pay', '付款'),
    ('received', '入帳金額'),
    ('deposit', '入帳日'),
    ('customer', '客戶名稱'),
    ('customer', '客戶'),
    ('gross', '含稅金額'),
    ('gross', '含稅'),
    ('sheetNet', '未稅金額'),
    ('sheetNet', '未稅'),
    ('sheetTax', '稅金'),
    ('sheetTax', '稅額'),
    ('note', '備註'),
)


def norm_header(value):
    text = str(value or '').replace('（', '(').replace('）', ')').replace('／', '/')
    return re.sub(r'\s+', '', text)


def header_key(value):
    text = norm_header(value)
    if not text:
        return ''
    for key, alias in ALIASES:
        if text == alias or text.startswith(alias):
            return key
    return ''


def as_text(value):
    if value is None:
        return None
    if hasattr(value, 'strftime'):
        return value.strftime('%Y-%m-%d')
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str):
        text = value.strip()
        return text or None
    return value


def merge_lookup(ws):
    found = []
    for mr in ws.merged_cells.ranges:
        if mr.max_row <= mr.min_row:
            continue
        found.append(mr)
    return found


def merged(ranges, row, col):
    for mr in ranges:
        if mr.min_row <= row <= mr.max_row and mr.min_col <= col <= mr.max_col:
            return mr
    return None


def cell_value(ws, ranges, row, col):
    mr = merged(ranges, row, col)
    if mr is not None:
        return ws.cell(mr.min_row, mr.min_col).value, mr
    return ws.cell(row, col).value, None


def main(path):
    import openpyxl
    wb = openpyxl.load_workbook(path, data_only=True)
    try:
        target = next((ws for ws in wb.worksheets if norm_header(ws.title) == '月'), None)
        if target is None:
            names = '、'.join(ws.title for ws in wb.worksheets) or '（沒有工作表）'
            sys.exit('找不到工作表「月」，現有：' + names)
        ranges = merge_lookup(target)
        width = min(target.max_column or 1, MAX_COLS)
        height = min(target.max_row or 1, MAX_ROWS)
        header_at = None
        columns = {}
        for row in range(1, min(height, 30) + 1):
            found = {}
            for col in range(1, width + 1):
                key = header_key(target.cell(row, col).value)
                if key and key not in found:
                    found[key] = col
            if 'customer' in found and 'received' in found:
                header_at = row
                columns = found
                break
        if header_at is None:
            sys.exit('工作表「月」找不到「客戶」和「入帳金額」欄')
        rows = []
        amount_col = columns.get('received')
        for row in range(header_at + 1, height + 1):
            values = {}
            amount_merge = None
            for key, col in columns.items():
                raw, mr = cell_value(target, ranges, row, col)
                values[key] = as_text(raw)
                if key == 'received':
                    amount_merge = mr
            if not any(values.get(k) not in (None, '') for k in ('customer', 'company', 'pay', 'gross', 'sheetNet', 'sheetTax', 'deposit', 'received', 'note')):
                continue
            group = ''
            if amount_merge is not None and amount_col is not None and amount_merge.min_col <= amount_col <= amount_merge.max_col:
                group = f'amt:{amount_merge.min_row}:{amount_merge.max_row}'
            rows.append({
                'excelRow': row,
                'customer': values.get('customer') or '',
                'company': values.get('company') or '',
                'payMethod': values.get('pay') or '',
                'gross': values.get('gross'),
                'sheetNet': values.get('sheetNet'),
                'sheetTax': values.get('sheetTax'),
                'depositDate': values.get('deposit') or '',
                'received': values.get('received'),
                'note': values.get('note') or '',
                'group': group,
            })
        print(json.dumps({'sheet': '月', 'rows': rows}, ensure_ascii=False))
    finally:
        wb.close()


if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.exit('usage: receipts_import.py <path.xlsx>')
    main(sys.argv[1])
