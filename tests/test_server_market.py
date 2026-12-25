import sqlite3
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import main


class MarketAPI(unittest.TestCase):
    def setUp(self):
        db = self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.addCleanup(db.close)
        db.row_factory = sqlite3.Row
        db.executescript((Path(__file__).parents[1] / "ingest/schema.sql").read_text())
        for cid, currency, day, spend in [("us", "USD", 3, 5), ("au", "AUD", 4, 9)]:
            db.execute("INSERT INTO dim_campaign(campaign_id,currency,state) VALUES (?,?,'ENABLED')",
                       (cid, currency))
            db.execute("INSERT INTO dim_adgroup(campaign_id,ad_group_id) VALUES (?,?)", (cid, cid))
            db.execute("INSERT INTO dim_target(campaign_id,ad_group_id,target_id) VALUES (?,?,?)",
                       (cid, cid, cid))
            db.execute("INSERT INTO changes(change_id,change_date,entity_type,entity_id) "
                       "VALUES (?, '2026-01-03', 'CAMPAIGN', ?)", (cid, cid))
            db.execute("INSERT INTO coverage(dataset,date,currency,spend) VALUES ('campaign_day',?,?,?)",
                       (f"2026-01-{day:02}", currency, spend))
            for grain, fields in {
                "campaign": {}, "adgroup": {"ad_group_id": cid},
                "target": {"ad_group_id": cid, "target_id": cid},
                "searchterm": {"ad_group_id": cid, "target_id": cid, "search_term": "book"},
                "placement": {"placement": "TOP_OF_SEARCH"},
                "product": {"ad_group_id": cid, "ad_id": cid, "asin": "book", "marketplace": cid},
            }.items():
                for d, amount in [(day, spend), (day - 2, 1)]:
                    row = dict(date=f"2026-01-{d:02}", campaign_id=cid, currency=currency,
                               spend=amount, sales=20, clicks=2, impressions=10, **fields)
                    db.execute(f"INSERT INTO fact_{grain}_day ({','.join(row)}) "
                               f"VALUES ({','.join('?' for _ in row)})", list(row.values()))
        acc = main.Account("demo", "Demo", Path(":memory:"))
        self.enterContext(patch.dict(main.app.dependency_overrides,
                                     {main.db: lambda: db, main.current_account: lambda: acc}))
        settings = self.enterContext(patch.object(main, "settings"))
        settings.password = ""
        settings.accounts.return_value = {acc.id: acc}
        self.client = self.enterContext(TestClient(main.app))

    def get(self, route, **params):
        response = self.client.get("/api/" + route, params={"start": "2026-01-03", "end": "2026-01-04", **params})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_market_windows(self):
        self.assertEqual({c["campaign_id"]: c["currency"] for c in self.get("meta")["campaigns"]},
                         {"us": "USD", "au": "AUD"})
        for market, cid, spend in [("USD", "us", 5), ("AUD", "au", 9)]:
            view = self.get("overview", market=market)
            self.assertEqual(view["current"]["spend"], spend)
            self.assertEqual(view["previous"]["spend"], 1)
            self.assertEqual([x["spend"] for x in view["series"]], [spend])
            self.assertEqual([x["campaign_id"] for x in view["campaigns"]], [cid])
            self.assertEqual(view["data_range"]["days"], 2)
            gaps = self.get("gaps", market=market)
            for key, window in [("coverage", gaps), ("previous_coverage", gaps["previous"])]:
                self.assertEqual(window["days"], 1)
                self.assertEqual(view[key]["missing"], window["missing"])
            self.assertEqual([x["currency"] for x in self.get("coverage", market=market)["coverage"]], [market])
            self.assertEqual(self.get("meta", market=market)["coverage_days"], 2)

    def test_details(self):
        for route in ("campaigns", "adgroups", "targets", "terms", "placements", "products", "changes"):
            for market, cid, spend in [("USD", "us", 5), ("AUD", "au", 9)]:
                with self.subTest(route=route, market=market):
                    rows = self.get(route, market=market, campaigns="us,au", status="ENABLED")
                    self.assertEqual([x["campaign_id"] for x in rows], [cid])
                    if route != "changes":
                        self.assertEqual(rows[0]["spend"], spend)
                    if route in ("campaigns", "targets", "terms"):
                        self.assertEqual(rows[0]["spend_prev"], 1)
            self.assertEqual(self.get(route, market="AUD", campaigns="us"), [])

    def test_no_market_and_unknown_market(self):
        current = self.get("overview")["current"]
        self.assertIsNone(current["spend"])
        self.assertEqual(current["clicks"], 4)
        self.assertIn(self.client.get("/api/overview?market=EUR").status_code, (400, 422))

    def test_wrong_currency_on_same_campaign(self):
        self.db.execute("INSERT INTO fact_campaign_day(date,campaign_id,currency,spend) "
                        "VALUES ('2026-01-04','us','AUD',100)")
        self.assertEqual(self.get("overview", market="USD")["current"]["spend"], 5)
        self.assertEqual(self.get("campaigns", market="USD")[0]["spend"], 5)
        self.assertEqual(self.get("gaps", market="USD")["days"], 1)
        self.assertEqual(self.get("overview", market="AUD")["current"]["spend"], 9)

    def test_idle_market_keeps_coverage_independent_of_selection(self):
        self.db.execute("INSERT INTO dim_campaign(campaign_id,currency,state) VALUES ('idle','aud','PAUSED')")
        view = self.get("overview", market="AUD", status="PAUSED")
        self.assertEqual([x["campaign_id"] for x in view["campaigns"]], ["idle"])
        self.assertEqual(view["coverage"], {"days": 1, "missing": [["2026-01-03", "2026-01-03"]]})
        self.assertEqual(view["current"]["spend"], 0)
