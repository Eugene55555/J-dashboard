"""Валютный контроль на сервере: смешанные валюты не суммируются молча.

Тот же критерий, что у статики (local.js): деньги считаем только при ровно одной
непустой валюте USD. Показы, клики, заказы и единицы — не деньги и считаются всегда.

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import sqlite3
import unittest

from app import queries
from ingest.load import SCHEMA

DAY = "2026-11-20"


class Base(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text())
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c1','Blue','ENABLED')")

    def fact(self, table, currency, campaign='c1', spend=1.0, sales=20.0, day=DAY, **extra):
        columns = {
            'fact_campaign_day': "date,campaign_id,impressions,clicks,spend,orders,sales,units,currency",
            'fact_target_day': "date,campaign_id,ad_group_id,target_id,impressions,clicks,spend,orders,sales,units,currency",
            'fact_searchterm_day': "date,campaign_id,ad_group_id,target_id,search_term,impressions,clicks,spend,orders,sales,units,currency",
            'fact_placement_day': "date,campaign_id,placement,placement_raw,impressions,clicks,spend,orders,sales,units,currency",
            'fact_product_day': "date,campaign_id,ad_group_id,ad_id,asin,marketplace,impressions,clicks,spend,orders,sales,units,currency",
        }[table]
        values = {
            'fact_campaign_day': (day, campaign, 100, 5, spend, 1, sales, 1, currency),
            'fact_target_day': (day, campaign, 'g1', 't1', 100, 5, spend, 1, sales, 1, currency),
            'fact_searchterm_day': (day, campaign, 'g1', 't1', 'term', 100, 5, spend, 1, sales, 1, currency),
            'fact_placement_day': (day, campaign, 'TOP OF SEARCH ON-AMAZON', 'Top of Search on-Amazon', 100, 5, spend, 1, sales, 1, currency),
            'fact_product_day': (day, campaign, 'g1', 'a1', 'B0TEST0000', 'AMAZON.COM', 100, 5, spend, 1, sales, 1, currency),
        }[table]
        self.db.execute(f"INSERT INTO {table}({columns}) VALUES ({','.join('?' * len(values))})", values)


class CurrencyGuardTest(Base):
    def setUp(self):
        super().setUp()
        # Две валюты в одном окне: суммировать нельзя — вторая кампания с той же датой.
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c2','Red','ENABLED')")
        self.fact('fact_campaign_day', 'USD', campaign='c1')
        self.fact('fact_campaign_day', 'EUR', campaign='c2', spend=1.0, sales=10.0)

    def test_overview_returns_no_data_for_money(self):
        data = queries.overview(self.db, DAY, DAY, None)
        self.assertIsNone(data['current']['spend'])
        self.assertIsNone(data['current']['sales'])
        self.assertIsNone(data['current']['acos'])
        self.assertIsNone(data['current']['roas'])
        self.assertIsNone(data['current']['cpc'])
        # Показы, клики и заказы — не деньги.
        self.assertEqual(data['current']['impressions'], 200)
        self.assertEqual(data['current']['clicks'], 10)
        self.assertEqual(data['current']['orders'], 2)
        self.assertIsNotNone(data['current']['ctr'])
        self.assertIsNotNone(data['current']['cvr'])

    def test_overview_series_and_top_campaigns_follow_same_rule(self):
        data = queries.overview(self.db, DAY, DAY, None)
        self.assertIsNone(data['series'][0]['spend'])
        self.assertIsNone(data['campaigns'][0]['spend'])

    def test_each_view_refuses_money(self):
        # Вторая валюта в том же окне — другая кампания (зерно содержит кампанию).
        for table in ('fact_target_day', 'fact_searchterm_day', 'fact_placement_day',
                      'fact_product_day'):
            self.fact(table, 'USD')
            self.fact(table, 'EUR', campaign='c2')
        for row in queries.campaigns(self.db, DAY, DAY, None):
            self.assertIsNone(row['spend'])
        for row in queries.targets(self.db, DAY, DAY, None):
            self.assertIsNone(row['spend'])
        for row in queries.search_terms(self.db, DAY, DAY, None):
            self.assertIsNone(row['spend'])
        for row in queries.placements(self.db, DAY, DAY, None):
            self.assertIsNone(row['spend'])
        for row in queries.products(self.db, DAY, DAY, None):
            self.assertIsNone(row['spend'])

    def test_previous_window_is_checked_separately(self):
        self.db.execute("DELETE FROM fact_campaign_day")
        self.fact('fact_campaign_day', 'USD')
        self.db.execute("""INSERT INTO fact_campaign_day(date,campaign_id,impressions,clicks,spend,
                              orders,sales,units,currency)
                           VALUES ('2026-11-19','c1',10,1,0.5,0,0,0,'EUR')""")
        data = queries.overview(self.db, DAY, DAY, None)
        self.assertEqual(data['current']['spend'], 1.0)
        self.assertIsNone(data['previous']['spend'], 'в прошлом окне вторая валюта')


class SingleCurrencyTest(Base):
    def test_single_usd_window_counts_as_before(self):
        self.fact('fact_campaign_day', 'USD')
        data = queries.overview(self.db, DAY, DAY, None)
        self.assertEqual(data['current']['spend'], 1.0)
        self.assertEqual(data['current']['sales'], 20.0)
        self.assertEqual(data['current']['acos'], 5.0)
        self.assertEqual(data['current']['roas'], 20.0)

    def test_currency_is_checked_within_campaign_scope(self):
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c2','Red','ENABLED')")
        self.fact('fact_campaign_day', 'USD', campaign='c1')
        self.fact('fact_campaign_day', 'EUR', campaign='c2')
        data = queries.overview(self.db, DAY, DAY, ['c1'])
        self.assertEqual(data['current']['spend'], 1.0, 'в окне выбранной кампании одна валюта')


class PlacementSplitTest(Base):
    def test_other_is_not_rest_of_search(self):
        self.fact('fact_placement_day', 'USD')
        self.db.execute("""INSERT INTO fact_placement_day(date,campaign_id,placement,placement_raw,
                              impressions,clicks,spend,orders,sales,units,currency)
                           VALUES (?,'c1','Other on-Amazon','Other on-Amazon',
                                   50,2,0.25,1,9.99,1,'USD')""", (DAY,))
        self.db.execute("""INSERT INTO fact_placement_day(date,campaign_id,placement,placement_raw,
                              impressions,clicks,spend,orders,sales,units,currency)
                           VALUES (?,'c1','REST OF SEARCH ON-AMAZON','Rest of Search on-Amazon',
                                   50,2,0.25,0,0,0,'USD')""", (DAY,))
        rows = queries.placements(self.db, DAY, DAY, None)
        labels = {r['placement']: r for r in rows}
        self.assertIn('Другие размещения', labels)
        self.assertIn('Rest of Search', labels)
        self.assertEqual(labels['Другие размещения']['placement_raws'], 'Other on-Amazon')
        self.assertNotIn('Rest of Search', labels['Другие размещения']['placement_raws'])

    def test_each_placement_row_counted_once(self):
        self.fact('fact_placement_day', 'USD')
        rows = queries.placements(self.db, DAY, DAY, None)
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['spend'], 1.0, 'строка не должна учитываться дважды')
        self.assertEqual(rows[0]['impressions'], 100)


class ProductNameTest(Base):
    def test_products_carry_name_from_dim_ad(self):
        self.db.execute("INSERT INTO dim_ad(ad_id,campaign_id,ad_group_id,asin,product_name)"
                        " VALUES ('a1','c1','g1','B0TEST0000','Co-Parenting Log Book')")
        self.fact('fact_product_day', 'USD')
        row = queries.products(self.db, DAY, DAY, None)[0]
        self.assertEqual(row['product_name'], 'Co-Parenting Log Book')

    def test_blank_and_garbage_names_are_ignored(self):
        self.db.execute("INSERT INTO dim_ad(ad_id,campaign_id,ad_group_id,asin,product_name)"
                        " VALUES ('a1','c1','g1','B0TEST0000','-1')")
        self.fact('fact_product_day', 'USD')
        row = queries.products(self.db, DAY, DAY, None)[0]
        self.assertIsNone(row['product_name'])


if __name__ == '__main__':
    unittest.main()