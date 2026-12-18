"""Import a complete KDP Orders export. Supply the actual inclusive export bounds,
not the first/last sale: the report omits zero days. No network or Sheets writes.
"""
import argparse
import json
import re
import tempfile
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from zipfile import ZipFile

OUTPUT = Path(__file__).resolve().parents[1] / 'data/kdp/orders.json'
US = 'Amazon.com'


def _tables(source):
    # KDP exports use inline strings and may incorrectly declare dimension A1.
    with ZipFile(source) as book:
        def xml(path):
            return ET.fromstring(book.read(path))

        targets = {r.attrib['Id']: r.attrib['Target'] for r in xml('xl/_rels/workbook.xml.rels')}
        strings = []
        if 'xl/sharedStrings.xml' in book.namelist():
            strings = [''.join(s.itertext()) for s in xml('xl/sharedStrings.xml')]
        tables = {}
        for sheet in xml('xl/workbook.xml').findall('.//{*}sheet'):
            name = sheet.attrib['name']
            if name not in ('Orders Processed', 'Combined Sales', 'Paperback Royalty', 'Hardcover Royalty'):
                continue
            rid = sheet.attrib['{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id']
            path = targets[rid]
            rows = []
            for row in xml(path[1:] if path.startswith('/') else 'xl/' + path).findall('.//{*}row'):
                cells = {}
                for cell in row.findall('{*}c'):
                    col = cell.attrib['r'].rstrip('0123456789')
                    value = cell.findtext('{*}v') or ''
                    if cell.get('t') == 'inlineStr':
                        value = ''.join(cell.itertext())
                    elif cell.get('t') == 's':
                        value = strings[int(value)]
                    cells[col] = value.strip()
                if any(cells.values()):
                    rows.append(cells)
            header = rows[0] if rows else {}
            required = {
                'Orders Processed': {'Date', 'Marketplace', 'ASIN', 'Paid Units'},
                'Combined Sales': {'Royalty Date', 'Marketplace', 'Currency', 'ASIN/ISBN',
                                   'Net Units Sold', 'Units Refunded', 'Royalty',
                                   'Avg. Offer Price without tax'},
            }.get(name, {'ISBN', 'ASIN'})
            missing = required.difference(header.values())
            if missing:
                raise ValueError(f'{name}: missing columns {sorted(missing)}')
            tables[name] = [{key: row.get(col, '') for col, key in header.items()} for row in rows[1:]]
        return tables


def _asin(value):
    if not re.fullmatch('[A-Z0-9]{10}', value):
        raise ValueError(f'Invalid ASIN: {value!r}')
    return value


def _count(value):
    number = Decimal(value)
    if number != int(number):
        raise ValueError(f'Non-integral units: {value}')
    return int(number)


def _days(start, end):
    first, last = date.fromisoformat(start), date.fromisoformat(end)
    if first > last:
        raise ValueError('Reversed report range')
    return {(first + timedelta(days=i)).isoformat(): {} for i in range((last-first).days + 1)}


def _parse(source, start, end):
    tables = _tables(source)
    by_isbn = {}
    for sheet in ('Paperback Royalty', 'Hardcover Royalty'):
        for row in tables.get(sheet, []):
            isbn = row['ISBN']
            if isbn and row['ASIN']:
                if by_isbn.setdefault(isbn, _asin(row['ASIN'])) != row['ASIN']:
                    raise ValueError(f'Ambiguous ISBN: {isbn}')
    orders, sales = _days(start, end), _days(start, end)
    other = {}
    known = set()
    for row in tables['Orders Processed']:
        bucket = orders[row['Date']]
        asin = _asin(row['ASIN'])
        known.add(asin)
        market, units = row['Marketplace'], _count(row['Paid Units'])
        if market != US:
            stats = other.setdefault(market, {})
            stats['paid_units'] = stats.get('paid_units', 0) + units
        elif units:
            bucket[asin] = bucket.get(asin, 0) + units
    for row in tables['Combined Sales']:
        bucket = sales[row['Royalty Date']]
        market, currency = row['Marketplace'], row['Currency']
        units, royalty = _count(row['Net Units Sold']), Decimal(row['Royalty'])
        if (market, currency) != (US, 'USD'):
            stats = other.setdefault(market, {}).setdefault(currency, dict(units=0, royalty=0))
            stats['units'] += units
            stats['royalty'] += royalty
            continue
        key = row['ASIN/ISBN']
        if key not in by_isbn and key not in known and not key.startswith('B'):
            raise ValueError(f'Unmapped ISBN: {key}')
        asin = _asin(by_isbn.get(key, key))
        item = bucket.setdefault(asin, dict(asin=asin, units=0, refunds=0, royalty=0, revenue=0))
        item['units'] += units
        item['refunds'] += _count(row['Units Refunded'])
        item['royalty'] += royalty
        item['revenue'] += Decimal(row['Avg. Offer Price without tax']) * units
    return {day: dict(date=day, units_by_asin=orders[day], royalties=list(items.values()))
            for day, items in sales.items()}, other


def import_orders(source, start, end, output=OUTPUT):
    days, other = _parse(source, start, end)
    output = Path(output)
    if output.exists():
        previous = json.loads(output.read_text(encoding='utf-8'), parse_float=Decimal)
        history = {row['date']: row for row in previous['days']}
        if list(history) != list(_days(previous['start'], previous['end'])):
            raise ValueError('Incomplete existing history')
        history.update(days)
        start, end = min(history), max(history)
        if len(history) != len(_days(start, end)):
            raise ValueError('Missing report between export windows')
        days = history
        if previous['days'] == [days[k] for k in sorted(days)]:
            return other
    data = dict(start=start, end=end, days=[days[k] for k in sorted(days)],
                updated_at=datetime.now(timezone.utc).isoformat())
    output.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    text = json.dumps(data, default=float, allow_nan=False, sort_keys=True)
    f = tempfile.NamedTemporaryFile(dir=output.parent, delete=False, mode='w', encoding='utf-8')
    temp = Path(f.name)
    try:
        with f:
            f.write(text)
        temp.replace(output)
    finally:
        temp.unlink(missing_ok=True)
    return other


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('xlsx', type=Path)
    parser.add_argument('--start', required=True)
    parser.add_argument('--end', required=True)
    args = parser.parse_args()
    excluded = import_orders(args.xlsx, args.start, args.end)
    print(json.dumps({'excluded': excluded}, default=float, allow_nan=False))