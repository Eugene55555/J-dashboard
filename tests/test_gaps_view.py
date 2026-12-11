"""Пропуски дней: сервер отдаёт те же отрезки, что «Обзор» показывает предупреждением.

Разделы не должны молчать о неполном периоде: суммы по части дней выглядят как
полные, а дельты к неполному прошлому периоду врут. Здесь закреплено, что
отрезки, окно сравнения и границы считаются одинаково.

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import sqlite3
import unittest

from app import queries
from ingest.load import SCHEMA


class GapsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text())
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c1','Blue','ENABLED')")

    def day(self, date, spend=1.0):
        self.db.execute(
            """INSERT INTO fact_campaign_day(date,campaign_id,impressions,clicks,spend,orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (date, 'c1', 10, 1, spend, 0, 0.0, 0, 'USD'))

    def test_complete_period_has_no_gaps(self):
        for day in ('2026-12-08', '2026-12-09', '2026-12-10'):
            self.day(day)
        out = queries.gaps(self.db, '2026-12-08', '2026-12-10')
        self.assertEqual(out['missing'], [])
        self.assertEqual((out['days'], out['expected']), (3, 3))
        self.assertEqual(out['previous']['start'], '2026-12-05')
        self.assertEqual(out['previous']['end'], '2026-12-07')

    def test_gap_in_the_middle_is_one_range(self):
        self.day('2026-12-05')
        self.day('2026-12-09')
        out = queries.gaps(self.db, '2026-12-05', '2026-12-09')
        self.assertEqual(out['missing'], [['2026-12-06', '2026-12-08']])
        self.assertEqual(out['days'], 2)

    def test_empty_period_is_one_range_for_the_whole_window(self):
        out = queries.gaps(self.db, '2026-12-01', '2026-12-03')
        self.assertEqual(out['missing'], [['2026-12-01', '2026-12-03']])
        self.assertEqual(out['days'], 0)

    def test_previous_window_gaps_are_reported_separately(self):
        # прошлое окно 06–08.12 пустое, текущее 09–11.12 полное
        for day in ('2026-12-09', '2026-12-10', '2026-12-11'):
            self.day(day)
        out = queries.gaps(self.db, '2026-12-09', '2026-12-11')
        self.assertEqual(out['missing'], [])
        self.assertEqual(out['previous']['days'], 0)
        self.assertEqual(out['previous']['missing'], [['2026-12-06', '2026-12-08']])

    def test_gap_inside_previous_window(self):
        # текущее окно 09–10.12 (есть только 09), прошлое 07–08.12 (есть только 07)
        self.day('2026-12-09')
        self.day('2026-12-07')
        out = queries.gaps(self.db, '2026-12-09', '2026-12-10')
        self.assertEqual(out['missing'], [['2026-12-10', '2026-12-10']])
        self.assertEqual(out['previous']['missing'], [['2026-12-08', '2026-12-08']])

    def test_day_outside_both_windows_is_not_counted(self):
        # факт 01.12 лежит до окна сравнения 07–08.12 — покрытие прошлого окна он не закрывает
        self.day('2026-12-01')
        self.day('2026-12-09')
        self.day('2026-12-10')
        out = queries.gaps(self.db, '2026-12-09', '2026-12-10')
        self.assertEqual(out['missing'], [])
        self.assertEqual(out['previous']['days'], 0)
        self.assertEqual(out['previous']['missing'], [['2026-12-07', '2026-12-08']])

    def test_ranges_cover_every_day_exactly_once(self):
        self.day('2026-12-02')
        self.day('2026-12-05')
        out = queries.gaps(self.db, '2026-12-01', '2026-12-06')
        covered = []
        for start, end in out['missing']:
            day = start
            while day <= end:
                covered.append(day)
                y, m, d = map(int, day.split('-'))
                from datetime import date, timedelta
                day = (date(y, m, d) + timedelta(days=1)).isoformat()
        self.assertEqual(sorted(covered), ['2026-12-01', '2026-12-03', '2026-12-04', '2026-12-06'])
        self.assertEqual(len(covered), len(set(covered)), 'день не должен попадать в два отрезка')


if __name__ == '__main__':
    unittest.main()
