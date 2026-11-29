import unittest

from ingest.kdp import parse_history, parse_settings, parse_sheet

ASINS = [f'B{i:09d}' for i in range(3)]
HEADERS = {'input': ['Дата', 'Всего', 'C', 'D', 'Выручка', 'Роялти', 'Другие'],
           'catalog': ['ASIN', 'Автор', 'Книга', 'Страниц', 'Цена', 'Роялти', 'Дата цены', 'Источник'],
           'asins': ASINS[:]}
CATALOG = [HEADERS['catalog']] + [[a, 'Foxglen Press', 'Book — Paperback', '100', 10.0, 3.0, 46000, 'src']
                                  for a in ASINS]


def sheet_row(day, units, other=None):
    row = [day, sum(units) + (other or 0), '', '', '', ''] + units + [other]
    return row


def book(units_total, price=10.0, royalty=3.0):
    """История и справочник уже согласованы: цена/ставка по умолчанию."""
    return units_total, price, royalty


class HistoryTest(unittest.TestCase):
    def test_price_change_applies_from_its_date_only(self):
        history = [
            {'asin': ASINS[0], 'kind': 'цена', 'value': 8.0, 'effective_from': '2026-01-01', 'source': None},
            {'asin': ASINS[0], 'kind': 'цена', 'value': 12.0, 'effective_from': '2026-01-03', 'source': None},
        ]
        rows = [HEADERS['input'][:6] + ASINS + [HEADERS['input'][6]],
                sheet_row(46023, [1, 0, 0]),   # 2026-01-01 по 8.0
                sheet_row(46024, [1, 0, 0]),   # 2026-01-02 по 8.0
                sheet_row(46025, [2, 0, 0])]   # 2026-01-03 по 12.0
        result = parse_sheet(rows, CATALOG, HEADERS, history_rows=[['ASIN', 'Что меняется', 'Значение', 'Действует с (UTC)', 'Источник', 'Примечание']] +
                             [[h['asin'], h['kind'].capitalize(), h['value'], h['effective_from'], '', ''] for h in history])
        days = {d['date']: d for d in result['days']}
        self.assertEqual(days['2026-01-01']['total_revenue'], 8.0)
        self.assertEqual(days['2026-01-02']['total_revenue'], 8.0)
        self.assertEqual(days['2026-01-03']['total_revenue'], 24.0)

    def test_royalty_change_uses_rate_in_effect(self):
        rrows = [['ASIN', 'Что меняется', 'Значение', 'Действует с (UTC)', 'Источник', 'Примечание'],
                 [ASINS[0], 'Роялти', 4.5, '2026-01-02', '', '']]
        rows = [HEADERS['input'][:6] + ASINS + [HEADERS['input'][6]],
                sheet_row(46023, [1, 0, 0]),
                sheet_row(46024, [1, 0, 0])]
        days = {d['date']: d for d in parse_sheet(rows, CATALOG, HEADERS, history_rows=rrows)['days']}
        self.assertEqual(days['2026-01-01']['total_royalty'], 3.0)
        self.assertEqual(days['2026-01-02']['total_royalty'], 4.5)

    def test_manual_number_in_revenue_wins_over_calculation(self):
        row = sheet_row(46023, [2, 0, 0])
        row[4] = 17.5  # ручной факт в E
        rows = [HEADERS['input'][:6] + ASINS + [HEADERS['input'][6]], row]
        formulas = [['Дата', 'Всего', 'C', 'D', 'Выручка', 'Роялти', 'Другие'],
                    [46023, '=SUM(...)', '', '', 17.5, '=FORMULA', '']]
        rec = parse_sheet(rows, CATALOG, HEADERS, formula_rows=formulas)['days'][0]
        self.assertEqual(rec['basis'], 'manual')
        self.assertEqual(rec['total_revenue'], 17.5)
        self.assertEqual(rec['total_royalty'], 6.0)

    def test_history_rejects_unknown_kind_and_asin(self):
        base = [['ASIN', 'Что меняется', 'Значение', 'Действует с (UTC)', 'Источник', 'Примечание']]
        with self.assertRaisesRegex(ValueError, 'unknown kind'):
            parse_history(base + [[ASINS[0], 'Скидка', 5, '2026-01-01', '', '']], set(ASINS))
        with self.assertRaisesRegex(ValueError, 'missing from catalog'):
            parse_history(base + [['B999999999', 'Цена', 5, '2026-01-01', '', '']], set(ASINS))

    def test_settings_parse_withholding_and_targets(self):
        rows = [['Параметр', 'Ключ', 'Значение', 'Примечание'],
                ['Удержание с роялти, %', 'ALL', 30, ''],
                ['Целевой ACOS рекламы, %', 'ALL', 35, ''],
                ['Целевой ROAS роялти, ×', '94066143566585', 1.5, ''],
                ['Минимальная прибыль за период, $', 'ALL', '', 'пусто — не задано']]
        settings = parse_settings(rows)
        self.assertEqual(settings['withholding_pct'], 30)
        self.assertEqual(len(settings['targets']), 2)
        self.assertIn({'scope': 'ALL', 'metric': 'target_acos', 'value': 35}, settings['targets'])
        self.assertIn({'scope': '94066143566585', 'metric': 'target_roas_royalty', 'value': 1.5}, settings['targets'])

    def test_settings_reject_unknown_parameter(self):
        with self.assertRaisesRegex(ValueError, 'unknown parameter'):
            parse_settings([['Параметр', 'Ключ', 'Значение', 'Примечание'], ['Магия', 'ALL', 1, '']])


if __name__ == '__main__':
    unittest.main()