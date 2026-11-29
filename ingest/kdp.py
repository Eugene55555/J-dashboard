"""Read-only KDP Sheets importer for a dashboard account."""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import tempfile
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from app.config import ROOT

ASIN = re.compile(r'[A-Z0-9]{10}\Z')


def _col_letters(index):
    letters, n = '', index + 1
    while n:
        n, rem = divmod(n - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def _cell(row, index):
    return row[index] if index < len(row) else ''


def _blank(value):
    return value is None or value == ''


def _number(value, label, *, integer=False, signed=False):
    if _blank(value):
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or (not signed and value < 0):
        raise ValueError(f'{label}: invalid number')
    if integer and value != int(value):
        raise ValueError(f'{label}: expected integer')
    return int(value) if integer else value


def _date(value, label):
    if _blank(value):
        return None
    try:
        if isinstance(value, bool):
            raise ValueError()
        if isinstance(value, (int, float)) and math.isfinite(value) and value == int(value):
            return (date(1899, 12, 30) + timedelta(days=int(value))).isoformat()
        if isinstance(value, str):
            # ISO text is unambiguous. Actual date-formatted Sheets cells arrive as serials.
            parsed = date.fromisoformat(value)
            if parsed.isoformat() == value:
                return value
    except (OverflowError, ValueError):
        pass
    raise ValueError(f'{label}: invalid date')


def _observed_at(value, label):
    # The sheet column is explicitly labelled UTC; fractional serials carry time.
    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value != int(value):
        try:
            return (datetime(1899, 12, 30, tzinfo=timezone.utc) + timedelta(days=value)).isoformat(timespec='seconds')
        except OverflowError:
            raise ValueError(f'{label}: invalid timestamp') from None
    if isinstance(value, str) and 'T' in value:
        try:
            parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
            if parsed.tzinfo is not None and parsed.utcoffset() is not None:
                return value
        except ValueError:
            pass
        raise ValueError(f'{label}: invalid timestamp')
    return _date(value, label)


def _pages(value, label):
    # Existing catalog stores page counts as exact integer text, not numbers.
    if isinstance(value, str) and re.fullmatch(r'[0-9]+', value):
        value = int(value)
    return _number(value, label, integer=True)


def _money(value, label):
    # Formula guards write these Russian sentinels instead of a number.
    if isinstance(value, str) and value.strip().lower() in ('нет цен', 'нет ставок'):
        raise ValueError(f'{label}: «{value.strip()}» — заполните цену и роялти в справочнике')
    return _number(value, label, signed=True)


def _text(value, label, *, required=False):
    if _blank(value) and not required:
        return None
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError(f'{label}: expected text')
    return value


def parse_sheet(input_rows, catalog_rows, headers):
    """Convert unformatted value grids; reject ambiguous or structurally changed sheets."""
    if (not isinstance(headers, dict) or set(headers) != {'input', 'catalog', 'asins'}
            or not isinstance(headers['input'], list) or len(headers['input']) != 7
            or not isinstance(headers['catalog'], list) or len(headers['catalog']) != 8
            or not isinstance(headers['asins'], list) or not 1 <= len(headers['asins']) <= 45
            or any(not isinstance(x, str) or not x for x in headers['input'] + headers['catalog'] + headers['asins'])):
        raise ValueError('header manifest must contain input[7], catalog[8] and asins[N] exact labels')
    other = 6 + len(headers['asins'])
    if not input_rows or not catalog_rows:
        raise ValueError('missing input or catalog header')
    header = input_rows[0]
    if [_cell(header, i) for i in list(range(6)) + [other]] != headers['input']:
        raise ValueError('input headers do not match manifest')
    if [_cell(catalog_rows[0], i) for i in range(8)] != headers['catalog'] or headers['catalog'][0] != 'ASIN':
        raise ValueError('catalog headers do not match manifest')
    asins = [_cell(header, i).split('\n', 1)[0] if isinstance(_cell(header, i), str) else _cell(header, i)
             for i in range(6, other)]
    if any(not isinstance(a, str) or not ASIN.fullmatch(a) for a in asins) or len(set(asins)) != len(asins):
        raise ValueError(f'expected {len(asins)} distinct exact ASIN headers before the other-books column')
    if asins != headers['asins']:
        raise ValueError('ASIN headers do not match manifest positions')
    catalog = []
    catalog_asins = set()
    for row_no, row in enumerate(catalog_rows[1:], 2):
        if all(_blank(v) for v in row):
            continue
        asin = _cell(row, 0)
        if not isinstance(asin, str) or not ASIN.fullmatch(asin) or asin in catalog_asins:
            raise ValueError(f'catalog row {row_no}: invalid or duplicate ASIN')
        catalog_asins.add(asin)
        title = _text(_cell(row, 2), f'catalog row {row_no} title', required=True)
        assert isinstance(title, str)
        match = re.fullmatch(r'(.+?)(?:\s*\((Paperback|Hardcover|Kindle|eBook)\)|\s+[—-]\s+(Paperback|Hardcover|Kindle|eBook))', title, flags=re.I)
        raw_format = (match.group(2) or match.group(3)).lower() if match else None
        fmt = {'paperback': 'Paperback', 'hardcover': 'Hardcover', 'kindle': 'Kindle', 'ebook': 'eBook'}.get(raw_format) if raw_format else None
        catalog.append({'asin': asin, 'title': match.group(1).rstrip() if match else title,
                        'author': _text(_cell(row, 1), f'catalog row {row_no} author'), 'format': fmt,
                        'pages': _pages(_cell(row, 3), f'catalog row {row_no} pages'),
                        'current_price': _number(_cell(row, 4), f'catalog row {row_no} price'),
                        'price_observed_at': _observed_at(_cell(row, 6), f'catalog row {row_no} price date'),
                        'royalty_per_unit': _number(_cell(row, 5), f'catalog row {row_no} royalty')})
    if not set(asins).issubset(catalog_asins):
        raise ValueError('input ASIN missing from catalog')
    days, seen_dates = [], set()
    for row_no, row in enumerate(input_rows[1:], 2):
        values = [_cell(row, i) for i in [1, 4, 5, *range(6, other + 1)]]
        if all(_blank(v) for v in values):
            continue
        day = _date(_cell(row, 0), f'input row {row_no}')
        if day is None or day in seen_dates:
            raise ValueError(f'input row {row_no}: missing or duplicate date')
        seen_dates.add(day)
        units = {}
        for i, asin in enumerate(asins, 6):
            value = _number(_cell(row, i), f'input row {row_no} ASIN', integer=True)
            if value is not None:
                units[asin] = value
        days.append({'date': day, 'total_units': _number(_cell(row, 1), f'input row {row_no} orders', integer=True),
                     'total_revenue': _money(_cell(row, 4), f'input row {row_no} revenue'),
                     'total_royalty': _money(_cell(row, 5), f'input row {row_no} royalty'),
                     'other_units': _number(_cell(row, other), f'input row {row_no} other', integer=True),
                     'units_by_asin': units})
    money_basis = 'estimate_current_prices' if all(
        'оценка' in headers['input'][i].lower() for i in (4, 5)) else 'actual'
    return {'updated_at': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'currency': 'USD',
            'money_basis': money_basis, 'catalog': catalog, 'days': sorted(days, key=lambda d: d['date'])}


def import_snapshot(service, sheet_id, headers, output):
    """Read both tabs, validate completely, then replace the private snapshot atomically."""
    response = service.spreadsheets().values().batchGet(
        spreadsheetId=sheet_id,
        ranges=[f"'Ввод KDP'!A4:{_col_letters(6 + len(headers['asins']))}", "'Справочник книг'!A:H"],
        valueRenderOption='UNFORMATTED_VALUE', dateTimeRenderOption='SERIAL_NUMBER').execute()
    ranges = response.get('valueRanges', [])
    if len(ranges) != 2:
        raise ValueError('incomplete Sheets response')
    snapshot = parse_sheet(ranges[0].get('values', []), ranges[1].get('values', []), headers)
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if output.parent.is_symlink():
        raise ValueError('snapshot directory must not be a symlink')
    os.chmod(output.parent, 0o700)
    fd, temp_name = tempfile.mkstemp(prefix='.kdp-', dir=output.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(snapshot, stream, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp_name, output)
    finally:
        if os.path.exists(temp_name):
            os.unlink(temp_name)
    return snapshot


def main():
    parser = argparse.ArgumentParser(description='Import a KDP sheet read-only into a private local snapshot')
    parser.add_argument('--service-account', required=True, help='path to existing Google service account JSON')
    parser.add_argument('--sheet-id', required=True, help='spreadsheet ID of this account only')
    parser.add_argument('--headers-json', required=True, help='path to JSON with exact input[7], catalog[8] and asins[N] headers')
    parser.add_argument('--out', default=str(ROOT / 'data' / 'kdp' / 'dimon.json'),
                        help='private snapshot path (default: data/kdp/dimon.json)')
    args = parser.parse_args()
    with open(args.headers_json, encoding='utf-8') as stream:
        headers = json.load(stream)
    try:
        from google.oauth2 import service_account
        from googleapiclient.discovery import build
    except ImportError as exc:
        raise SystemExit('Install google-auth and google-api-python-client') from exc
    credentials = service_account.Credentials.from_service_account_file(
        args.service_account, scopes=['https://www.googleapis.com/auth/spreadsheets.readonly'])
    service = build('sheets', 'v4', credentials=credentials, cache_discovery=False)
    output = Path(args.out)
    if not output.is_absolute():
        output = ROOT / output
    snapshot = import_snapshot(service, args.sheet_id, headers, output)
    print(f"Imported {len(snapshot['catalog'])} catalog entries and {len(snapshot['days'])} days into {output}.")


if __name__ == '__main__':
    main()
