import json
import tempfile
import unittest
from pathlib import Path
from xml.sax.saxutils import escape
from zipfile import ZipFile

from ingest.kdp_orders import import_orders


class OrdersTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source = Path(tmp.name) / 'orders.xlsx'
        self.output = Path(tmp.name) / 'out.json'
        self.sheets = {
            'Orders Processed': [
                ['Date', 'Marketplace', 'ASIN', 'Paid Units', 'Free Units'],
                ['2026-01-01', 'Amazon.com', 'B000000001', 2, 1],
                ['2026-01-01', 'Amazon.ca', 'B000000001', 3, 0]],
            'Combined Sales': [
                ['Royalty Date', 'Marketplace', 'Currency', 'ASIN/ISBN', 'Net Units Sold',
                 'Units Refunded', 'Avg. Offer Price without tax', 'Royalty'],
                ['2026-01-02', 'Amazon.com', 'USD', '9780000000002', 2, 0, '9.99', '4.20'],
                ['2026-01-02', 'Amazon.com', 'USD', 'B000000001', -1, 1, '8.99', '-2.10'],
                ['2026-01-02', 'Amazon.ca', 'CAD', 'B000000001', 3, 0, 10, 6]],
            'Paperback Royalty': [['ISBN', 'ASIN'], ['9780000000002', 'B000000001']],
        }

    def load(self, start='2026-01-01', end='2026-01-03'):
        with ZipFile(self.source, 'w') as z:
            sheets, rels = [], []
            for i, (name, rows) in enumerate(self.sheets.items(), 1):
                sheets.append(f'<sheet name="{name}" r:id="r{i}"/>')
                rels.append(f'<Relationship Id="r{i}" Target="worksheets/sheet{i}.xml"/>')
                body = ''
                for n, row in enumerate(rows, 1):
                    cells = ''.join(f'<c r="{chr(65+j)}{n}" t="inlineStr"><is><t>{escape(str(v))}</t></is></c>'
                                    for j, v in enumerate(row))
                    body += f'<row>{cells}</row>'
                z.writestr(f'xl/worksheets/sheet{i}.xml', f'<worksheet><sheetData>{body}</sheetData></worksheet>')
            z.writestr('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + ''.join(sheets) + '</sheets></workbook>')
            z.writestr('xl/_rels/workbook.xml.rels', '<Relationships>' + ''.join(rels) + '</Relationships>')
        return import_orders(self.source, start, end, self.output)

    def test_dates_markets_and_refunds(self):
        other = self.load()
        self.assertEqual(other['Amazon.ca']['CAD']['royalty'], 6)
        a, b, c = json.loads(self.output.read_text())['days']
        self.assertEqual(a['units_by_asin'], {'B000000001': 2})
        self.assertEqual(a['royalties'], [])
        self.assertEqual(b['royalties'], [dict(asin='B000000001', revenue=10.99,
                                               royalty=2.1, units=1, refunds=1)])
        self.assertEqual(c, dict(date='2026-01-03', units_by_asin={}, royalties=[]))

    def test_invalid_export_cannot_clear_days(self):
        self.load()
        saved = self.output.read_bytes()
        self.sheets['Combined Sales'] = [['Wrong header']]
        with self.assertRaisesRegex(ValueError, 'Combined Sales'):
            self.load()
        self.assertEqual(saved, self.output.read_bytes())

    def test_replace_window_only_and_repeat(self):
        self.load()
        for sheet in ('Orders Processed', 'Combined Sales'):
            del self.sheets[sheet][1:]
        self.load('2026-01-02', '2026-01-04')
        saved = self.output.read_bytes()
        data = json.loads(saved)
        self.assertEqual(len(data['days']), 4)
        self.assertEqual(data['days'][0]['units_by_asin'], {'B000000001': 2})
        self.assertEqual(data['days'][1]['royalties'], [])
        self.load('2026-01-02', '2026-01-04')
        self.assertEqual(saved, self.output.read_bytes())

    def test_unknown_or_conflicting_isbn_never_overwrites(self):
        self.load()
        saved = self.output.read_bytes()
        rows = self.sheets['Paperback Royalty']
        rows.append(['9780000000002', 'B000000002'])
        with self.assertRaisesRegex(ValueError, 'Ambiguous ISBN'):
            self.load()
        del rows[1:]
        with self.assertRaisesRegex(ValueError, 'Unmapped ISBN'):
            self.load()
        self.assertEqual(saved, self.output.read_bytes())