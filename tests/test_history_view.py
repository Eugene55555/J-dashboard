import unittest
import tempfile
from pathlib import Path
from app import queries
from ingest.load import connect


class HistoryReadTest(unittest.TestCase):
    def test_no_silent_cap_and_campaign_distinct_from_object(self):
        with tempfile.TemporaryDirectory() as d:
            db = connect(Path(d) / 'test.db')
            self.addCleanup(db.close)
            db.execute("INSERT INTO dim_campaign(campaign_id,name) VALUES('one','Blue')")
            # События должны быть разными: одинаковые записи об одном событии журнал
            # теперь склеивает (collapse_same_events), и повторять их здесь нельзя —
            # иначе тест проверял бы не отсутствие среза, а работу склейки.
            db.executemany(
                """INSERT INTO changes(change_id,change_date,change_ts,entity_type,entity_id,
                                      campaign_id,field,old_value,new_value)
                   VALUES(?, '2026-01-01','2026-01-01T00:00:00Z','KEYWORD',?,'one','BID','0.1',?)""",
                [(str(i), f'kw{i}', f'0.{i}') for i in range(2001)],
            )
            rows = queries.changes(db, '2026-01-01', '2026-01-02', ['one'])
            self.assertEqual(len(rows), 2001, 'тихого среза списка быть не должно')
            self.assertEqual(rows[0]['campaign_name'], 'Blue')
            self.assertTrue(rows[0]['entity_label'].startswith('kw'))
            self.assertTrue(all(r['campaign_name'] == 'Blue' for r in rows))

