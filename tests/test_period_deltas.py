"""Дельты к прошлому периоду: окно сравнения и изменения в трёх разрезах.

Проверяем то, что легко сломать молча: окно сравнения считается той же длины,
процент не берётся от нуля, запрет на деньги гасит и денежные дельты, а пустой
прошлый период честно помечен, а не показан как «рост на 100%».

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import sqlite3
import unittest

from app import queries
from ingest.load import SCHEMA

CUR, PREV = "2026-11-20", "2026-11-19"


class Base(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text())
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c1','Blue','ENABLED')")
        self.db.execute("""INSERT INTO dim_adgroup(ad_group_id,campaign_id,name,state,default_bid)
                           VALUES ('g1','c1','Group','ENABLED',0.3)""")
        self.db.execute("""INSERT INTO dim_target(target_id,campaign_id,ad_group_id,kind,targeting,state,bid,bid_source)
                           VALUES ('t1','c1','g1','KEYWORD','крем','ENABLED',0.3,'OWN')""")

    def campaign_day(self, day, spend, sales=0.0, clicks=1, orders=0, impressions=10, currency='USD'):
        self.db.execute(
            """INSERT INTO fact_campaign_day(date,campaign_id,impressions,clicks,spend,orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (day, 'c1', impressions, clicks, spend, orders, sales, orders, currency))

    def target_day(self, day, spend, orders=0):
        self.db.execute(
            """INSERT INTO fact_target_day(date,campaign_id,ad_group_id,target_id,impressions,clicks,spend,
                                           orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (day, 'c1', 'g1', 't1', 10, 1, spend, orders, orders * 9.99, orders, 'USD'))

    def term_day(self, day, term, spend, orders=0):
        self.db.execute(
            """INSERT INTO fact_searchterm_day(date,campaign_id,ad_group_id,target_id,search_term,impressions,
                                               clicks,spend,orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (day, 'c1', 'g1', 't1', term, 10, 1, spend, orders, orders * 9.99, orders, 'USD'))


class WindowTest(unittest.TestCase):
    def test_window_is_same_length_and_ends_the_day_before(self):
        self.assertEqual(queries.previous_window('2026-11-27', '2026-12-10'), ('2026-11-13', '2026-11-26'))
        self.assertEqual(queries.previous_window('2026-12-10', '2026-12-10'), ('2026-12-09', '2026-12-09'))
        self.assertEqual(queries.previous_window('2026-12-01', '2026-12-07'), ('2026-11-24', '2026-11-30'))


class CampaignDeltaTest(Base):
    def test_growth_gets_percent_and_absolute_difference(self):
        self.campaign_day(PREV, spend=1.0, sales=10.0, clicks=2)
        self.campaign_day(CUR, spend=1.5, sales=20.0, clicks=3)
        row = queries.campaigns(self.db, CUR, CUR, None)[0]
        self.assertEqual(row['spend_prev'], 1.0)
        self.assertAlmostEqual(row['spend_diff'], 0.5, 6)
        self.assertAlmostEqual(row['spend_delta'], 50.0, 6)
        self.assertAlmostEqual(row['sales_delta'], 100.0, 6)
        self.assertTrue(row['prev_has_data'])

    def test_zero_baseline_gives_absolute_difference_not_percent(self):
        self.campaign_day(CUR, spend=1.5)
        row = queries.campaigns(self.db, CUR, CUR, None)[0]
        self.assertEqual(row['spend_prev'], 0)
        self.assertAlmostEqual(row['spend_diff'], 1.5, 6)
        self.assertIsNone(row['spend_delta'], 'процент от нуля не выдумываем')
        self.assertFalse(row['prev_has_data'], 'сравнивать было не с чем')

    def test_drop_is_negative(self):
        self.campaign_day(PREV, spend=2.0, sales=20.0)
        self.campaign_day(CUR, spend=1.0, sales=10.0, orders=1)
        row = queries.campaigns(self.db, CUR, CUR, None)[0]
        self.assertAlmostEqual(row['spend_delta'], -50.0, 6)
        self.assertEqual(row['acos'], 10.0)
        self.assertEqual(row['acos_prev'], 10.0)
        self.assertEqual(row['acos_diff'], 0.0)

    def test_other_currency_in_previous_window_blocks_money_comparison(self):
        """Текущий период в долларах — сумму показываем; прошлый в евро — сравнение гасим.

        «Стало 1.0 против 1.0» из разных валют — не сравнение, а совпадение цифр.
        """
        self.campaign_day(PREV, spend=1.0, currency='EUR')
        self.campaign_day(CUR, spend=1.0)
        row = queries.campaigns(self.db, CUR, CUR, None)[0]
        self.assertEqual(row['spend'], 1.0, 'валюта текущего окна одна — сумма видна')
        self.assertIsNone(row['spend_prev'])
        self.assertIsNone(row['spend_diff'])
        self.assertIsNone(row['spend_delta'])
        self.assertEqual(row['clicks_prev'], 1, 'показы и клики — не деньги, считаются всегда')

    def test_mixed_currency_inside_current_window_blocks_money_deltas(self):
        # ключ дня уникален, поэтому вторую валюту даём второй кампанией
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c2','Green','ENABLED')")
        self.campaign_day(CUR, spend=1.0)
        self.db.execute(
            """INSERT INTO fact_campaign_day(date,campaign_id,impressions,clicks,spend,orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?)""", (CUR, 'c2', 10, 1, 1.0, 0, 0.0, 0, 'EUR'))
        rows = {r['campaign_id']: r for r in queries.campaigns(self.db, CUR, CUR, None)}
        self.assertIsNone(rows['c1']['spend'], 'две валюты в окне — деньги не суммируем')
        self.assertIsNone(rows['c1']['spend_delta'])


class TargetAndTermDeltaTest(Base):
    def test_target_delta_matches_its_own_previous_window(self):
        self.target_day(PREV, spend=0.5, orders=1)
        self.target_day(CUR, spend=1.0, orders=2)
        row = queries.targets(self.db, CUR, CUR, None)[0]
        self.assertEqual(row['spend_prev'], 0.5)
        self.assertAlmostEqual(row['spend_delta'], 100.0, 6)
        self.assertAlmostEqual(row['orders_diff'], 1.0, 6)

    def test_term_delta_is_computed_per_term_and_campaign(self):
        self.term_day(PREV, 'крем', 2.0)
        self.term_day(CUR, 'крем', 1.0)
        self.term_day(CUR, 'новый термин', 3.0)
        rows = {r['search_term']: r for r in queries.search_terms(self.db, CUR, CUR, None, limit=10)}
        self.assertAlmostEqual(rows['крем']['spend_delta'], -50.0, 6)
        self.assertIsNone(rows['новый термин']['spend_delta'], 'термин впервые появился в этом периоде')
        self.assertAlmostEqual(rows['новый термин']['spend_diff'], 3.0, 6)

    def test_previous_window_outside_data_is_counted_as_empty(self):
        # период сравнения целиком до первого дня данных: дельт нет, флаг снят
        self.target_day(CUR, spend=1.0)
        row = queries.targets(self.db, CUR, CUR, None)[0]
        self.assertFalse(row['prev_has_data'])
        self.assertEqual(row['spend_prev'], 0)

    def test_delta_uses_only_the_compared_window(self):
        # день вне обоих окон не должен попадать ни в текущие метрики, ни в прошлые
        self.term_day('2026-11-15', 'крем', 100.0)
        self.term_day(PREV, 'крем', 2.0)
        self.term_day(CUR, 'крем', 4.0)
        row = queries.search_terms(self.db, CUR, CUR, None, limit=10)[0]
        self.assertEqual(row['spend'], 4.0)
        self.assertEqual(row['spend_prev'], 2.0)
        self.assertAlmostEqual(row['spend_delta'], 100.0, 6)


if __name__ == '__main__':
    unittest.main()
