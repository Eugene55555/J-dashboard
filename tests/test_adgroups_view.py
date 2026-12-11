"""Разрез «Группы объявлений»: сервер считает группы из fact_adgroup_day.

Проверяем то, что легко сломать молча: суммы групп сходятся с уровнем кампаний,
фильтр по кампаниям сужает список, группы без показов не выбрасываются, а деньги
не суммируются при двух валютах (тот же гейт, что у остальных разрезов).

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import sqlite3
import unittest

from app import queries
from ingest.load import SCHEMA

DAY = "2026-11-20"


class AdGroupsTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text())
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c1','Blue','ENABLED')")
        self.db.execute("INSERT INTO dim_campaign(campaign_id,name,state) VALUES ('c2','Green','PAUSED')")
        self.db.execute("""INSERT INTO dim_adgroup(ad_group_id,campaign_id,name,state,default_bid,serving_status)
                           VALUES ('g1','c1','Blue group','ENABLED',0.3,'AD_GROUP_STATUS_ENABLED')""")
        self.db.execute("""INSERT INTO dim_adgroup(ad_group_id,campaign_id,name,state,default_bid,serving_status)
                           VALUES ('g2','c1','Blue group 2','PAUSED',0.5,'AD_GROUP_STATUS_PAUSED')""")
        self.db.execute("""INSERT INTO dim_adgroup(ad_group_id,campaign_id,name,state,default_bid,serving_status)
                           VALUES ('g3','c2','Green group','ENABLED',0.2,'AD_GROUP_STATUS_ENABLED')""")

    def day(self, group, campaign='c1', impressions=100, clicks=5, spend=1.0, sales=20.0,
            orders=1, units=1, currency='USD', date=DAY):
        self.db.execute(
            """INSERT INTO fact_adgroup_day(date,campaign_id,ad_group_id,impressions,clicks,spend,
                                            orders,sales,units,currency)
               VALUES (?,?,?,?,?,?,?,?,?,?)""",
            (date, campaign, group, impressions, clicks, spend, orders, sales, units, currency))
        self.db.commit()

    def test_group_carries_its_campaign_and_settings(self):
        self.day('g1', spend=2.0, sales=40.0)
        rows = queries.adgroups(self.db, DAY, DAY, None)
        row = next(r for r in rows if r['ad_group_id'] == 'g1')
        self.assertEqual(row['name'], 'Blue group')
        self.assertEqual(row['campaign_name'], 'Blue')
        self.assertEqual(row['campaign_state'], 'ENABLED')
        self.assertEqual(row['default_bid'], 0.3)
        self.assertEqual(row['serving_status'], 'AD_GROUP_STATUS_ENABLED')
        self.assertEqual(row['spend'], 2.0)
        self.assertEqual(row['sales'], 40.0)
        self.assertEqual(row['acos'], 5.0)          # 2 / 40 * 100

    def test_groups_sum_to_campaign_level(self):
        self.day('g1', spend=1.5, sales=20.0, impressions=100, clicks=5)
        self.day('g2', spend=0.5, sales=10.0, impressions=50, clicks=2)
        self.day('g3', campaign='c2', spend=3.0, sales=30.0, impressions=70, clicks=3)
        # на уровне кампании — по одной строке на кампанию (ключ date+campaign_id)
        per_campaign = {}
        for group, campaign, spend, sales, impressions, clicks in (
                ('g1', 'c1', 1.5, 20.0, 100, 5), ('g2', 'c1', 0.5, 10.0, 50, 2),
                ('g3', 'c2', 3.0, 30.0, 70, 3)):
            acc = per_campaign.setdefault(campaign, [0, 0.0, 0.0, 0, 0])
            acc[0] += impressions; acc[1] += clicks; acc[2] += spend; acc[3] += sales; acc[4] += 1
        for campaign, (impressions, clicks, spend, sales, orders) in per_campaign.items():
            self.db.execute(
                """INSERT INTO fact_campaign_day(date,campaign_id,impressions,clicks,spend,orders,sales,units,currency)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (DAY, campaign, impressions, clicks, spend, orders, sales, orders, 'USD'))
        self.db.commit()
        groups = queries.adgroups(self.db, DAY, DAY, None)
        camps = queries.campaigns(self.db, DAY, DAY, None)
        self.assertAlmostEqual(sum(r['spend'] or 0 for r in groups), sum(r['spend'] or 0 for r in camps), 6)
        self.assertAlmostEqual(sum(r['sales'] or 0 for r in groups), sum(r['sales'] or 0 for r in camps), 6)

    def test_campaign_filter_narrows_the_list(self):
        self.day('g1')
        self.day('g3', campaign='c2')
        rows = queries.adgroups(self.db, DAY, DAY, ['c2'])
        self.assertEqual([r['ad_group_id'] for r in rows], ['g3'])

    def test_group_without_facts_is_kept_and_flagged_idle(self):
        self.day('g1')
        rows = queries.adgroups(self.db, DAY, DAY, None)
        by_id = {r['ad_group_id']: r for r in rows}
        self.assertEqual(len(rows), 3)
        self.assertEqual(by_id['g2']['idle'], 1)
        self.assertEqual(by_id['g2']['impressions'], 0)
        self.assertEqual(by_id['g1']['idle'], 0)

    def test_mixed_currency_blocks_money_but_not_counts(self):
        self.day('g1', currency='USD', spend=1.0)
        self.day('g2', currency='EUR', spend=1.0)
        rows = queries.adgroups(self.db, DAY, DAY, None)
        for row in rows:
            self.assertIsNone(row['spend'], 'деньги не суммируются при двух валютах')
            self.assertIsNone(row['sales'])
            self.assertIsNone(row['acos'])
        self.assertEqual(sum(r['impressions'] for r in rows), 200)

    def test_single_usd_currency_keeps_money(self):
        self.day('g1', currency='USD', spend=2.0)
        self.day('g2', currency='USD', spend=1.0)
        rows = queries.adgroups(self.db, DAY, DAY, None)
        self.assertAlmostEqual(sum(r['spend'] for r in rows), 3.0, 6)

    def test_schema_has_adgroup_product_column_used_by_report(self):
        # страховка от расхождения схемы: разрез опирается на факты групп
        columns = {r['name'] for r in self.db.execute("PRAGMA table_info(fact_adgroup_day)")}
        for column in ('date', 'campaign_id', 'ad_group_id', 'impressions', 'clicks', 'spend',
                       'orders', 'sales', 'units', 'currency'):
            self.assertIn(column, columns)


if __name__ == '__main__':
    unittest.main()
