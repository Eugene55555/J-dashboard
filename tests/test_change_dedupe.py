"""Правило «одно событие — одна запись» в журнале загрузки.

Одна правка приходит двумя путями (дифф снимков настроек и история Amazon) с
разными идентификаторами, поэтому INSERT OR IGNORE её не ловит, и на экране
событие двоилось. Здесь закреплено и обратное: настоящие повторные события
(«кампания вышла из бюджета и вернулась») сохраняются.

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import sqlite3
import unittest

from ingest.load import SCHEMA, _add_change, _drop_if_duplicate, import_changes


def event(conn, *, ts, source, precision='EXACT_TS', day='2026-12-09', old='95', new='100',
          entity_id='1', field='PLACEMENT_TOP', kind='history', cid=None):
    return _add_change(
        conn,
        change_id=cid or f'{kind}:{entity_id}:{field}:{old}:{new}:{ts}',
        change_date=day,
        change_ts=ts,
        precision=precision,
        entity_type='CAMPAIGN',
        entity_id=entity_id,
        campaign_id=entity_id,
        ad_group_id='',
        label='Кампания',
        field=field,
        old=old,
        new=new,
        source=source,
        actor='UNKNOWN',
    )


class DedupeTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(':memory:')
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA.read_text())

    def rows(self):
        return self.db.execute("SELECT * FROM changes ORDER BY change_ts").fetchall()

    def test_snapshot_twin_after_history_is_skipped(self):
        self.assertTrue(event(self.db, ts='2026-12-09T16:11:56.858+00:00', source='AMAZON_HISTORY'))
        self.assertFalse(event(self.db, ts='2026-12-09T16:11:56.736+00:00', source='SNAPSHOT_DIFF',
                               precision='ENTITY_TS', kind='snap'))
        self.assertEqual(len(self.rows()), 1, 'одно событие — одна строка')
        self.assertEqual(self.rows()[0]['source'], 'AMAZON_HISTORY', 'осталась точная метка времени')

    def test_history_replaces_approximate_snapshot_twin(self):
        self.assertTrue(event(self.db, ts='2026-12-09T16:11:56.736+00:00', source='SNAPSHOT_DIFF',
                              precision='ENTITY_TS', kind='snap'))
        self.assertTrue(event(self.db, ts='2026-12-09T16:11:56.858+00:00', source='AMAZON_HISTORY'))
        rows = self.rows()
        self.assertEqual(len(rows), 1, 'приблизительную запись заменила точная, а не легла рядом')
        self.assertEqual((rows[0]['source'], rows[0]['date_precision']), ('AMAZON_HISTORY', 'EXACT_TS'))

    def test_genuine_repeat_hours_apart_is_kept(self):
        # кампания вышла из бюджета утром и вечером — это два разных события
        self.assertTrue(event(self.db, ts='2026-10-01T02:31:57+00:00', source='AMAZON_HISTORY',
                              field='IN_BUDGET', old='true', new='false', day='2026-10-01'))
        self.assertTrue(event(self.db, ts='2026-10-01T19:39:38+00:00', source='AMAZON_HISTORY',
                              field='IN_BUDGET', old='true', new='false', day='2026-10-01'))
        self.assertEqual(len(self.rows()), 2, 'настоящие повторы не теряются')

    def test_same_event_from_two_calls_of_one_run_is_skipped(self):
        self.assertTrue(event(self.db, ts='2026-10-12T18:24:31.766+00:00', source='AMAZON_HISTORY',
                              field='PLACEMENT_DETAIL_PAGE', old='15', new='0', day='2026-10-12'))
        self.assertFalse(event(self.db, ts='2026-10-12T18:24:55.131+00:00', source='AMAZON_HISTORY',
                               field='PLACEMENT_DETAIL_PAGE', old='15', new='0', day='2026-10-12'))
        self.assertEqual(len(self.rows()), 1)

    def test_different_field_or_transition_or_day_is_a_different_event(self):
        self.assertTrue(event(self.db, ts='2026-12-09T10:00:00+00:00', source='AMAZON_HISTORY'))
        self.assertTrue(event(self.db, ts='2026-12-09T10:00:01+00:00', source='AMAZON_HISTORY',
                              field='PLACEMENT_REST_OF_SEARCH'))
        self.assertTrue(event(self.db, ts='2026-12-09T10:00:02+00:00', source='AMAZON_HISTORY', old='90', new='95'))
        self.assertTrue(event(self.db, ts='2026-12-10T10:00:03+00:00', source='AMAZON_HISTORY', day='2026-12-10'))
        self.assertEqual(len(self.rows()), 4)

    def test_unreadable_timestamp_never_drops_the_record(self):
        self.assertTrue(event(self.db, ts='не время', source='AMAZON_HISTORY'))
        self.assertTrue(event(self.db, ts=None, source='AMAZON_HISTORY'))
        self.assertEqual(len(self.rows()), 2, 'сомнительную метку не считаем дублем — лучше лишняя строка')

    def test_imported_journal_duplicates_are_dropped_and_counted_honestly(self):
        rows = [
            {'change_id': 'a', 'change_date': '2026-12-09', 'change_ts': '2026-12-09T16:11:56.858+00:00',
             'date_precision': 'EXACT_TS', 'entity_type': 'CAMPAIGN', 'entity_id': '1',
             'field': 'PLACEMENT_TOP', 'old_value': '95', 'new_value': '100', 'source': 'AMAZON_HISTORY'},
            {'change_id': 'b', 'change_date': '2026-12-09', 'change_ts': '2026-12-09T16:11:56.736+00:00',
             'date_precision': 'ENTITY_TS', 'entity_type': 'CAMPAIGN', 'entity_id': '1',
             'field': 'PLACEMENT_TOP', 'old_value': '95', 'new_value': '100', 'source': 'SNAPSHOT_DIFF'},
            {'change_id': 'a', 'change_date': '2026-12-09', 'change_ts': '2026-12-09T16:11:56.858+00:00',
             'date_precision': 'EXACT_TS', 'entity_type': 'CAMPAIGN', 'entity_id': '1',
             'field': 'PLACEMENT_TOP', 'old_value': '95', 'new_value': '100', 'source': 'AMAZON_HISTORY'},
        ]
        imported = import_changes(self.db, rows)
        self.assertEqual(len(self.rows()), 1, 'из трёх строк осталась одна — само событие')
        self.assertEqual(imported, 1, 'счётчик считает только реально добавленные записи')

    def test_drop_helper_reports_state_without_writing(self):
        self.db.execute(
            """INSERT INTO changes(change_id, change_date, change_ts, date_precision, entity_type,
                                   entity_id, campaign_id, ad_group_id, entity_label, field,
                                   old_value, new_value, source, actor)
               VALUES ('x','2026-12-09','2026-12-09T16:11:56.858+00:00','EXACT_TS','CAMPAIGN','1','1','',
                       'Кампания','PLACEMENT_TOP','95','100','AMAZON_HISTORY','UNKNOWN')""")
        self.assertTrue(_drop_if_duplicate(self.db, precision='ENTITY_TS', entity_type='CAMPAIGN',
                                           entity_id='1', field='PLACEMENT_TOP', change_date='2026-12-09',
                                           old='95', new='100', source='SNAPSHOT_DIFF',
                                           change_ts='2026-12-09T16:11:56.736+00:00'))
        self.assertEqual(len(self.rows()), 1, 'хелпер только читает: строку удаляет вызывающий')


if __name__ == '__main__':
    unittest.main()
