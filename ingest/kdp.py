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
HISTORY_HEADER = ['ASIN', 'Что меняется', 'Значение', 'Действует с (UTC)', 'Источник', 'Примечание']
SETTINGS_HEADER = ['Параметр', 'Ключ', 'Значение', 'Примечание']
KIND_PRICE = 'цена'
KIND_ROYALTY = 'роялти'
SET_WITHHOLD = 'Удержание с роялти, %'
SET_ACOS = 'Целевой ACOS рекламы, %'
SET_ROAS = 'Целевой ROAS роялти, ×'
SET_PROFIT = 'Минимальная прибыль за период, $'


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


def _loose_number(value, label):
    """Число из ячейки, куда человек пишет руками: допускаем «0», «35 %», «1 234,5»."""
    if _blank(value):
        return None
    if isinstance(value, bool):
        raise ValueError(f'{label}: invalid number')
    if isinstance(value, (int, float)):
        number = float(value)
    else:
        text = str(value).strip().replace('%', '').replace('$', '').replace('\u00a0', '').replace(' ', '')
        if ',' in text and '.' in text:
            text = text.replace(',', '')
        elif ',' in text:
            parts = text.split(',')
            text = text.replace(',', '.') if len(parts) == 2 and len(parts[1]) <= 2 else text.replace(',', '')
        try:
            number = float(text)
        except ValueError:
            raise ValueError(f'{label}: invalid number') from None
    if not math.isfinite(number) or number < 0:
        raise ValueError(f'{label}: invalid number')
    return number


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



def parse_history(rows, catalog_asins):
    """История цен и ставок: строки с датой действия. Пустые строки и подсказки пропускаются."""
    if not rows:
        return []
    if [str(_cell(rows[0], i) or '').strip() for i in range(6)] != HISTORY_HEADER:
        raise ValueError('history headers do not match expected layout')
    out = []
    seen_history = set()
    for row_no, row in enumerate(rows[1:], 2):
        asin = _cell(row, 0)
        if _blank(asin):
            continue  # строка-подсказка
        if not isinstance(asin, str) or not ASIN.fullmatch(asin.strip()):
            raise ValueError(f'history row {row_no}: invalid ASIN')
        asin = asin.strip()
        if asin not in catalog_asins:
            raise ValueError(f'history row {row_no}: ASIN missing from catalog')
        kind = str(_cell(row, 1) or '').strip().lower()
        if kind not in (KIND_PRICE, KIND_ROYALTY):
            raise ValueError(f'history row {row_no}: unknown kind')
        value = _loose_number(_cell(row, 2), f'history row {row_no} value')
        if value is None:
            raise ValueError(f'history row {row_no}: value required')
        day = _date(_cell(row, 3), f'history row {row_no} effective date')
        if day is None:
            raise ValueError(f'history row {row_no}: effective date required')
        key = (asin, kind, day)
        if key in seen_history:
            raise ValueError(f'history row {row_no}: duplicate ASIN/kind/effective date')
        seen_history.add(key)
        out.append({'asin': asin, 'kind': kind, 'value': value, 'effective_from': day,
                    'source': _text(_cell(row, 4), f'history row {row_no} source')})
    return sorted(out, key=lambda h: (h['asin'], h['kind'], h['effective_from']))


def parse_settings(rows):
    """Настройки и цели: параметр / ключ (ALL, ID кампании или ASIN) / значение."""
    settings = {'withholding_pct': None, 'targets': []}
    if not rows:
        return settings
    if [str(_cell(rows[0], i) or '').strip() for i in range(4)] != SETTINGS_HEADER:
        raise ValueError('settings headers do not match expected layout')
    allowed = {SET_WITHHOLD, SET_ACOS, SET_ROAS, SET_PROFIT}
    for row_no, row in enumerate(rows[1:], 2):
        name = str(_cell(row, 0) or '').strip()
        if not name:
            continue
        if name not in allowed:
            raise ValueError(f'settings row {row_no}: unknown parameter')
        key = str(_cell(row, 1) or 'ALL').strip() or 'ALL'
        raw = _cell(row, 2)
        if _blank(raw):
            continue  # пустое значение = цель не задана
        value = _loose_number(raw, f'settings row {row_no} value')
        if name == SET_WITHHOLD:
            if value < 0 or value > 100:
                raise ValueError(f'settings row {row_no}: withholding must be 0..100')
            if key.upper() == 'ALL':
                settings['withholding_pct'] = value
            continue
        metric = {SET_ACOS: 'target_acos', SET_ROAS: 'target_roas_royalty', SET_PROFIT: 'min_profit'}[name]
        settings['targets'].append({'scope': 'ALL' if key.upper() == 'ALL' else key,
                                    'metric': metric, 'value': value})
    return settings


def _effective(history, asin, kind, day, fallback):
    """Значение, действовавшее на дату: последняя запись <= day, иначе текущее из справочника."""
    value = fallback
    for h in history:
        if h['asin'] == asin and h['kind'] == kind and h['effective_from'] <= day:
            value = h['value']
    return value


def _baseline_value(baseline, asin, kind):
    entry = (baseline or {}).get(asin) or {}
    return entry.get('price' if kind == KIND_PRICE else 'royalty')


def _day_money(sheet_value, formula_cell, complete, units, history, baseline, kind, day,
               estimate_column):
    """Money for one metric. A partial breakdown is never promoted to a full total.

    * a hand-entered cell is a fact for this metric (manual), even when counts are partial;
    * a formula over the ASIN columns (SUMPRODUCT-style) cannot cover other books or
      blank cells, so an incomplete breakdown leaves the metric unknown;
    * a reference formula (e.g. to the daily report) may already be a full total;
    * a value without a formula in an explicit “estimate” column is only a full
      estimate when the breakdown is complete.
    """
    formula = '' if _blank(formula_cell) else str(formula_cell)
    is_formula = formula.startswith('=')
    if formula and not is_formula and sheet_value is not None:
        return sheet_value, 'manual'
    if not complete:
        if is_formula:
            if 'SUMPRODUCT' in formula.upper():
                return None, 'unknown'
            return (sheet_value, 'sheet') if sheet_value is not None else (None, 'unknown')
        if estimate_column:
            return None, 'unknown'
        return (sheet_value, 'sheet') if sheet_value is not None else (None, 'unknown')
    amount = 0
    for asin, count in units.items():
        if count == 0:
            continue
        rate = _effective(history, asin, kind, day, _baseline_value(baseline, asin, kind))
        if rate is None:
            return None, 'unknown'
        amount += count * rate
    return round(amount, 2), 'breakdown'


def _text(value, label, *, required=False):
    if _blank(value) and not required:
        return None
    if not isinstance(value, str) or not value.strip() or value != value.strip():
        raise ValueError(f'{label}: expected text')
    return value


def parse_sheet(input_rows, catalog_rows, headers, history_rows=None, settings_rows=None, formula_rows=None,
                baseline=None):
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
    catalog_by_asin = {}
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
        catalog_by_asin[asin] = {'price': _number(_cell(row, 4), 'price'), 'royalty': _number(_cell(row, 5), 'royalty')}
        catalog.append({'asin': asin, 'title': match.group(1).rstrip() if match else title,
                        'author': _text(_cell(row, 1), f'catalog row {row_no} author'), 'format': fmt,
                        'pages': _pages(_cell(row, 3), f'catalog row {row_no} pages'),
                        'current_price': _number(_cell(row, 4), f'catalog row {row_no} price'),
                        'price_observed_at': _observed_at(_cell(row, 6), f'catalog row {row_no} price date'),
                        'royalty_per_unit': _number(_cell(row, 5), f'catalog row {row_no} royalty')})
    if not set(asins).issubset(catalog_asins):
        raise ValueError('input ASIN missing from catalog')
    history = parse_history(history_rows or [], catalog_asins)
    estimate_columns = ['оценка' in headers['input'][i].lower() for i in (4, 5)]
    if baseline is None:
        baseline = {a: {'price': c['price'], 'royalty': c['royalty']} for a, c in catalog_by_asin.items()}
    else:
        known = set(baseline)
        for a, c in catalog_by_asin.items():
            if a not in known:
                baseline[a] = {'price': c['price'], 'royalty': c['royalty']}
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
        all_filled = True
        for i, asin in enumerate(asins, 6):
            value = _number(_cell(row, i), f'input row {row_no} ASIN', integer=True)
            if value is None:
                all_filled = False
            else:
                units[asin] = value
        total_units = _number(_cell(row, 1), f'input row {row_no} orders', integer=True)
        other_units = _number(_cell(row, other), f'input row {row_no} other', integer=True)
        sheet_revenue = _money(_cell(row, 4), f'input row {row_no} revenue')
        sheet_royalty = _money(_cell(row, 5), f'input row {row_no} royalty')
        # A blank count is not zero: without every ASIN entered, the SUM total and
        # the breakdown cannot be independently reconciled.
        if not all_filled:
            total_units = None
        complete = (total_units is not None and not other_units
                    and sum(units.values()) == total_units)
        frow = formula_rows[row_no - 1] if formula_rows and row_no - 1 < len(formula_rows) else []
        revenue, rev_basis = _day_money(sheet_revenue, _cell(frow, 4), complete, units, history,
                                        baseline, KIND_PRICE, day, estimate_columns[0])
        royalty, roy_basis = _day_money(sheet_royalty, _cell(frow, 5), complete, units, history,
                                        baseline, KIND_ROYALTY, day, estimate_columns[1])
        # Legacy single-row tag; only per-field tags describe mixed-source rows.
        basis = 'manual' if 'manual' in (rev_basis, roy_basis) else 'breakdown' if complete else 'sheet'
        days.append({'date': day, 'total_units': total_units,
                     'total_revenue': revenue, 'total_royalty': royalty,
                     'revenue_sheet': sheet_revenue, 'royalty_sheet': sheet_royalty,
                     'basis': basis, 'revenue_basis': rev_basis, 'royalty_basis': roy_basis,
                     'breakdown_complete': complete,
                     'other_units': other_units,
                     'units_by_asin': units})
    money_basis = 'estimate_current_prices' if all(estimate_columns) else 'actual'
    return {'updated_at': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'currency': 'USD',
            'money_basis': money_basis, 'catalog': catalog,
            'baseline_rates': baseline,
            'history': history, 'settings': parse_settings(settings_rows or []),
            'days': sorted(days, key=lambda d: d['date'])}


def import_snapshot(service, sheet_id, headers, output):
    """Read both tabs, validate completely, then replace the private snapshot atomically."""
    titles = [x['properties']['title'] for x in
              service.spreadsheets().get(spreadsheetId=sheet_id, fields='sheets.properties.title').execute()['sheets']]
    wanted = {'input': f"'Ввод KDP'!A4:{_col_letters(6 + len(headers['asins']))}",
              'catalog': "'Справочник книг'!A:H"}
    if 'История цен и ставок' in titles:
        wanted['history'] = "'История цен и ставок'!A:F"
    if 'Настройки и цели' in titles:
        wanted['settings'] = "'Настройки и цели'!A:D"
    formula_rows = service.spreadsheets().values().batchGet(
        spreadsheetId=sheet_id, ranges=["'Ввод KDP'!A4:F"],
        valueRenderOption='FORMULA').execute()['valueRanges'][0].get('values', [])
    response = service.spreadsheets().values().batchGet(
        spreadsheetId=sheet_id, ranges=list(wanted.values()),
        valueRenderOption='UNFORMATTED_VALUE', dateTimeRenderOption='SERIAL_NUMBER').execute()
    ranges = response.get('valueRanges', [])
    if len(ranges) != len(wanted):
        raise ValueError('incomplete Sheets response')
    grids = {key: grid.get('values', []) for key, grid in zip(wanted, ranges)}
    output = Path(output)
    # Keep the first observed catalog rates as the historical baseline. A later
    # catalog edit must not silently re-price past days that have no dated history.
    baseline = None
    if output.is_file() and not output.is_symlink():
        try:
            previous = json.loads(output.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            previous = None
        if isinstance(previous, dict):
            baseline = previous.get('baseline_rates')
            if not isinstance(baseline, dict):
                baseline = {book['asin']: {'price': book.get('current_price'),
                                           'royalty': book.get('royalty_per_unit')}
                            for book in previous.get('catalog', [])
                            if isinstance(book, dict) and book.get('asin')}
    snapshot = parse_sheet(grids['input'], grids['catalog'], headers,
                           grids.get('history'), grids.get('settings'), formula_rows, baseline)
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
