#!/usr/bin/env python3
"""Read monthly detail sheets（1月…12月）as cell text. Read-only; never writes the workbook.

Column H（付款月份）may have no header on sheets 1–8; cells are still returned by position.
"""
import json
import sys

MAX_ROWS = 5000
MAX_COLS = 30


def cell(v):
    if v is None:
        return ''
    if hasattr(v, 'strftime'):
        return v.strftime('%Y/%m/%d')
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v).strip()


def trim(vals):
    while vals and vals[-1] == '':
        vals.pop()
    return vals


def sheet_rows(rows):
    return [trim([cell(v) for v in row]) for row in rows]


def main(path):
    out = []
    if path.lower().endswith('.xls'):
        import xlrd
        book = xlrd.open_workbook(path)
        for sh in book.sheets():
            rows = []
            for r in range(min(sh.nrows, MAX_ROWS)):
                vals = []
                for c in range(min(sh.ncols, MAX_COLS)):
                    v = sh.cell_value(r, c)
                    if sh.cell_type(r, c) == xlrd.XL_CELL_DATE:
                        try:
                            v = xlrd.xldate.xldate_as_datetime(v, book.datemode)
                        except Exception:
                            pass
                    vals.append(cell(v))
                rows.append(trim(vals))
            out.append({'name': sh.name, 'rows': rows})
    else:
        import openpyxl
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        for ws in wb.worksheets:
            rows = []
            for i, row in enumerate(ws.iter_rows(max_col=MAX_COLS, values_only=True)):
                if i >= MAX_ROWS:
                    break
                rows.append(trim([cell(v) for v in row]))
            out.append({'name': ws.title, 'rows': rows})
    print(json.dumps({'sheets': out}, ensure_ascii=False))


if __name__ == '__main__':
    if len(sys.argv) < 2:
        sys.exit('usage: lines_import.py <path.xlsx>')
    main(sys.argv[1])
