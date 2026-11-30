"""Regression tests for the actual KDP sheet layout, using synthetic values only."""
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from ingest.kdp import parse_sheet, import_snapshot

ASINS = [f'B{i:09d}' for i in range(22)]
HEADERS = {'input': ['Дата', 'Всего', 'По книгам', 'Проверка', 'Выручка', 'Роялти', 'Другие'],
           'catalog': ['ASIN', 'Автор', 'Книга', 'Страниц', 'Цена', 'Роялти за 1', 'Дата цены', 'Источник'],
           'asins': ASINS}


def sample():
    head = HEADERS['input'][:6] + [f'{a}\nНазвание книги\n120 стр. · Paperback' for a in ASINS] + [HEADERS['input'][6]]
    cat = [HEADERS['catalog']] + [[a, 'Автор', 'Book — Paperback', '120', 9.99, '', '2026-11-29T19:02:29+00:00', 'https://www.amazon.com/dp/' + a] for a in ASINS]
    return [head, [46000, 1, '', '', 12.34, 4.32] + [1] + [0] * 21 + [0]], cat


class RealLayoutTest(unittest.TestCase):
    def test_parses_multiline_asin_header_text_pages_and_utc_timestamp(self):
        rows, catalog = sample()
        result = parse_sheet(rows, catalog, HEADERS)
        self.assertEqual(result['days'][0]['units_by_asin'], {ASINS[0]: 1, **{a: 0 for a in ASINS[1:]}})
        # разбивка полная → деньги считаются по цене книги, значение из E сохраняется отдельно
        self.assertEqual(result['days'][0]['total_revenue'], 9.99)
        self.assertEqual(result['days'][0]['revenue_sheet'], 12.34)
        self.assertEqual(result['days'][0]['basis'], 'breakdown')
        self.assertEqual(result['catalog'][0]['pages'], 120)
        self.assertEqual(result['catalog'][0]['title'], 'Book')
        self.assertEqual(result['catalog'][0]['format'], 'Paperback')
        self.assertEqual(result['catalog'][0]['price_observed_at'], '2026-11-29T19:02:29+00:00')

    def test_fetch_starts_at_row4_to_exclude_title_and_intro(self):
        rows, catalog = sample()
        class Values:
            def batchGet(self, **kwargs): self.kwargs=kwargs; return self
            def execute(self): return {'valueRanges': [{'values':rows},{'values':catalog}]}
        v=Values()
        class Service:
            def spreadsheets(self): return self
            def values(self): return v
            def get(self, **kwargs):
                class Meta:
                    def execute(self_inner):
                        return {'sheets': [{'properties': {'title': 'Ввод KDP'}},
                                           {'properties': {'title': 'Справочник книг'}}]}
                return Meta()
        with TemporaryDirectory() as tmp:
            import_snapshot(Service(), 'sheet', HEADERS, Path(tmp)/'private'/'dimon.json')
        self.assertEqual(v.kwargs['ranges'], ["'Ввод KDP'!A4:AC", "'Справочник книг'!A:H"])

    def test_money_basis_follows_header_wording(self):
        rows, catalog = sample()
        self.assertEqual(parse_sheet(rows, catalog, HEADERS)['money_basis'], 'actual')
        rows[0][4] = 'Выручка, $\nоценка по текущим ценам'
        rows[0][5] = 'Роялти, $\nоценка по текущим ставкам'
        HEADERS['input'][4], HEADERS['input'][5] = rows[0][4], rows[0][5]
        try:
            self.assertEqual(parse_sheet(rows, catalog, HEADERS)['money_basis'], 'estimate_current_prices')
        finally:
            HEADERS['input'][4], HEADERS['input'][5] = 'Выручка', 'Роялти'

    def test_formula_sentinel_is_reported_not_silently_zero(self):
        rows, catalog = sample()
        rows[1][4] = 'нет цен'
        with self.assertRaisesRegex(ValueError, 'заполните цену'):
            parse_sheet(rows, catalog, HEADERS)

    def test_price_timestamp_supports_fractional_sheets_serial_as_utc(self):
        rows, catalog = sample()
        catalog[1][6] = 46000.5
        result = parse_sheet(rows, catalog, HEADERS)
        self.assertEqual(result['catalog'][0]['price_observed_at'], '2025-12-09T12:00:00+00:00')

    def test_twenty_one_asins_shift_other_books_to_ab(self):
        asins = [f'B{i:09d}' for i in range(21)]
        headers = {'input': ['Дата', 'Всего', 'По книгам', 'Проверка', 'Выручка, $', 'Роялти, $', 'Другие'],
                   'catalog': ['ASIN', 'Автор', 'Книга', 'Страниц', 'Цена', 'Роялти', 'Дата цены', 'Источник'],
                   'asins': asins}
        head = headers['input'][:6] + [f'{a}\nКнига\n110 стр. · Paperback' for a in asins] + ['Другие книги, шт.']
        headers['input'][6] = 'Другие книги, шт.'
        catalog = [headers['catalog']] + [[a, 'Foxglen Press', 'Книга — Paperback', '110', 9.99, 2.0,
                                          '2026-11-29T20:00:00+00:00', 'https://www.amazon.com/dp/' + a] for a in asins]
        fact = [46000, 1, '', '', 12.0, 4.0] + [0] * 21 + [0]
        fact[6] = 1
        fact[6 + 8] = 2
        fact[27] = 2
        rows = [head, fact]
        result = parse_sheet(rows, catalog, headers)
        units = result['days'][0]['units_by_asin']
        self.assertEqual((units[asins[0]], units[asins[8]], units[asins[1]]), (1, 2, 0))
        self.assertEqual(len(units), 21)
        self.assertEqual(result['days'][0]['other_units'], 2)

        class Values:
            def batchGet(self, **kwargs): self.kwargs = kwargs; return self
            def execute(self): return {'valueRanges': [{'values': rows}, {'values': catalog}]}
        v = Values()

        class Service:
            def spreadsheets(self): return self
            def values(self): return v
            def get(self, **kwargs):
                class Meta:
                    def execute(self_inner):
                        return {'sheets': [{'properties': {'title': 'Ввод KDP'}},
                                           {'properties': {'title': 'Справочник книг'}}]}
                return Meta()
        with TemporaryDirectory() as tmp:
            import_snapshot(Service(), 'sheet', headers, Path(tmp) / 'eugene.json')
        self.assertEqual(v.kwargs['ranges'], ["'Ввод KDP'!A4:AB", "'Справочник книг'!A:H"])

    def test_malformed_multiline_asin_cannot_be_normalized(self):
        rows, catalog = sample()
        rows[0][6] = ' B000000000\nНеверный отступ'
        with self.assertRaises(ValueError): parse_sheet(rows, catalog, HEADERS)

if __name__ == '__main__': unittest.main()
