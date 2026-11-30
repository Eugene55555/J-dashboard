import unittest
from copy import deepcopy

from ingest.kdp import parse_history, parse_settings, parse_sheet

ASINS = [f'B{i:09d}' for i in range(3)]
HEADERS = {'input': ['Дата', 'Всего', 'C', 'D', 'Выручка', 'Роялти', 'Другие'],
           'catalog': ['ASIN', 'Автор', 'Книга', 'Страниц', 'Цена', 'Роялти', 'Дата цены', 'Источник'],
           'asins': ASINS[:]}
CATALOG: list[list] = [HEADERS['catalog']] + [[a, 'Foxglen Press', 'Book — Paperback', '100', 10.0, 3.0, 46000, 'src']
                                  for a in ASINS]


def sheet_row(day, units, other=None):
    row = [day, sum(units) + (other or 0), '', '', '', ''] + units + [other]
    return row


def one_day(row, *, catalog=CATALOG, formulas=None, headers=HEADERS, **kwargs):
    header = headers['input'][:6] + ASINS + [headers['input'][6]]
    frows = None if formulas is None else [header[:6], formulas]
    return parse_sheet([header, row], catalog, headers, formula_rows=frows, **kwargs)['days'][0]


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
        with self.assertRaisesRegex(ValueError, 'duplicate'):
            parse_history(base + [[ASINS[0], 'Цена', 5, '2026-01-01', '', ''],
                                  [ASINS[0], 'Цена', 6, '2026-01-01', '', '']], set(ASINS))

    def test_one_unpriced_sale_makes_only_its_metric_unknown(self):
        for field, index in [('revenue', 4), ('royalty', 5)]:
            with self.subTest(field=field):
                catalog = deepcopy(CATALOG)
                catalog[1][index] = None
                r = one_day(sheet_row(46023, [1, 2, 0]), catalog=catalog)
                self.assertIsNone(r['total_' + field])
                self.assertEqual(r[field + '_basis'], 'unknown')
                other = 'royalty' if field == 'revenue' else 'revenue'
                self.assertEqual(r['total_' + other], 9 if other == 'royalty' else 30)
                self.assertEqual(r[other + '_basis'], 'breakdown')
                # A blank rate of an unsold edition must not spoil a valid zero rate.
                catalog[2][index] = 0
                r = one_day(sheet_row(46023, [0, 2, 0]), catalog=catalog)
                self.assertEqual((r['total_' + field], r[field + '_basis']), (0, 'breakdown'))

    def test_mixed_sources_survive_incomplete_breakdown_in_both_directions(self):
        for idx, field, peer in [(4, 'revenue', 'royalty'), (5, 'royalty', 'revenue')]:
            with self.subTest(field=field):
                row = [46023, 5, '', '', -1.25, -1.25, 1, '', '', 0]
                frow = [46023, 5, '', '', "='Дневной отчёт'!E5", "='Дневной отчёт'!F5"]
                row[idx] = frow[idx] = 0
                day = one_day(row, formulas=frow)
                self.assertEqual((day['total_' + field], day[field + '_basis']), (0, 'manual'))
                self.assertEqual((day['total_' + peer], day[peer + '_basis']), (-1.25, 'sheet'))
                self.assertEqual(day['basis'], 'manual')

    def test_catalog_formula_can_never_cover_other_books_or_missing_counts(self):
        estimate = deepcopy(HEADERS)
        estimate['input'][4:6] = ['Выручка, оценка', 'Роялти, оценка']
        for headers in [HEADERS, estimate]:
            for total, counts in [(3, [1, 0, 0, 2]), (3, [1, '', '', 0]), (1, [1, '', '', 0])]:
                with self.subTest(heading=headers['input'][4], total=total, counts=counts):
                    row = [46023, total, '', '', 10, 3] + counts
                    frow = [46023, '=SUM(G5:J5)', '', '', '=SUMPRODUCT(G5:I5,prices)', '=SUMPRODUCT(G5:I5,rates)']
                    day = one_day(row, formulas=frow, headers=headers)
                    self.assertEqual((day['total_revenue'], day['total_royalty']), (None, None))
                    self.assertEqual((day['revenue_basis'], day['royalty_basis']), ('unknown', 'unknown'))
                    self.assertEqual((day['revenue_sheet'], day['royalty_sheet']), (10, 3))
                    self.assertFalse(day['breakdown_complete'])
                    if '' in counts:
                        self.assertIsNone(day['total_units'])  # a partial SUM is not an independent daily count
                    row[4] = frow[4] = 0
                    overridden = one_day(row, formulas=frow, headers=headers)
                    self.assertEqual((overridden['total_revenue'], overridden['total_royalty']), (0, None))

    def test_estimate_column_without_formulas_does_not_claim_partial_fallback(self):
        headers = deepcopy(HEADERS)
        headers['input'][4] += ', оценка'
        day = one_day([46023, 3, '', '', 10, 8, 1, 0, 0, 2], headers=headers)
        self.assertEqual((day['total_revenue'], day['revenue_basis']), (None, 'unknown'))
        self.assertEqual((day['total_royalty'], day['royalty_basis']), (8, 'sheet'))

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