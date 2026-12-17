import unittest
from datetime import datetime
from ingest import daily_history as daily


class DailyTest(unittest.TestCase):
    def test_empty_import_and_repeat(self):
        import tempfile, sqlite3, json
        from pathlib import Path
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as td, sqlite3.connect(':memory:') as conn:
            folder = Path(td)
            acc = SimpleNamespace(profile_id='1', db_path=folder/'accounts'/'a.db')
            conn.executescript((Path(daily.__file__).parent/'schema.sql').read_text())
            end = '2025-01-02T00:00:00+00:00'
            m = dict(profile='1', complete=True, batches=1, chunks=1, events=0,
                     file='history_2025-01-02.json', window=['2025-01-01T00:00:00+00:00', end])
            (folder/str(m['file'])).write_text('[]')
            (folder/'history_manifest.json').write_text(json.dumps(m))
            result = daily.accept(conn, acc, folder)
            assert isinstance(result, dict)
            self.assertEqual(result['loaded'], 0)
            self.assertEqual(daily.through(conn, acc), end)
            self.assertEqual(daily.accept(conn, acc, folder), 'Уже учтено')
            self.assertEqual(conn.execute('SELECT count(*) FROM sync_runs').fetchone()[0], 1)

    def test_account_midnight(self):
        last = '2026-12-16T22:16:18+00:00'
        self.assertEqual(daily.days_due(last, datetime.fromisoformat('2026-12-17T07:59:00+00:00')), 0)
        self.assertEqual(daily.days_due(last, datetime.fromisoformat('2026-12-17T08:00:00+00:00')), 2)
        self.assertEqual(daily.days_due(None, datetime.fromisoformat(last)), 30)

    def test_complete_even_without_events(self):
        m = dict(profile='1', complete=True, batches=3, chunks=3, events=0,
                 window=['2026-12-14T22:00:00+00:00','2026-12-16T22:00:00+00:00'])
        self.assertTrue(daily.valid(m, '1'))
        for bad in [dict(profile='2'), dict(complete=False), dict(batches=2), dict(chunks=0)]:
            self.assertFalse(daily.valid(dict(m, **bad), '1'))
