"""Журнал: одно событие — одна строка на экране, но настоящие повторы не скрываются.

Событие могло попасть в журнал двумя путями (дифф снимков настроек и история
Amazon) с разными идентификаторами. В базе такие записи больше не появляются
(это сторожит tests/test_change_dedupe.py), но в старых снимках они есть, и экран
не должен показывать событие дважды — и не должен склеивать события, которые
случились в разное время.

Только синтетические данные в памяти — ни базы, ни Amazon.
"""
import unittest

from app.queries import collapse_same_events


def row(**over):
    base = dict(change_id='c1', change_date='2026-12-09', change_ts='2026-12-09T16:11:56.858+00:00',
                date_precision='EXACT_TS', entity_type='CAMPAIGN', entity_id='1', field='PLACEMENT_TOP',
                old_value='95', new_value='100', source='AMAZON_HISTORY')
    base.update(over)
    return base


class CollapseTest(unittest.TestCase):
    def test_snapshot_and_history_twin_becomes_one_row(self):
        rows = [
            row(source='SNAPSHOT_DIFF', date_precision='ENTITY_TS', change_ts='2026-12-09T16:11:56.736+00:00'),
            row(source='AMAZON_HISTORY'),
        ]
        out = collapse_same_events(rows)
        self.assertEqual(len(out), 1, 'одно событие — одна карточка')
        self.assertEqual(out[0]['sources'], ['AMAZON_HISTORY', 'SNAPSHOT_DIFF'])
        self.assertEqual(out[0]['same_count'], 2)
        self.assertEqual(out[0]['date_precision'], 'EXACT_TS', 'показываем запись с точной меткой')

    def test_genuine_repeats_survive(self):
        # кампания вышла из бюджета утром и вечером — два разных события
        rows = [row(change_id='a', field='IN_BUDGET', old_value='true', new_value='false',
                    change_ts='2026-10-01T19:39:38.937+00:00'),
                row(change_id='b', field='IN_BUDGET', old_value='true', new_value='false',
                    change_ts='2026-10-01T02:31:57.181+00:00')]
        out = collapse_same_events(rows)
        self.assertEqual(len(out), 2, 'настоящие повторы не исчезают')
        self.assertTrue(all(i['same_count'] == 1 for i in out))

    def test_two_calls_of_one_run_are_merged(self):
        rows = [row(change_ts='2026-10-12T18:25:00.748+00:00', change_id='a'),
                row(change_ts='2026-10-12T18:24:27.663+00:00', change_id='b')]
        out = collapse_same_events(rows)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0]['same_count'], 2)

    def test_different_objects_or_transitions_stay_separate(self):
        rows = [row(), row(entity_id='2'), row(field='PLACEMENT_REST_OF_SEARCH'),
                row(old_value='90', new_value='95'), row(change_date='2026-12-10')]
        self.assertEqual(len(collapse_same_events(rows)), 5)

    def test_unreadable_timestamp_is_not_merged(self):
        rows = [row(change_ts='не время', change_id='a'), row(change_ts=None, change_id='b')]
        self.assertEqual(len(collapse_same_events(rows)), 2, 'сомнительную метку не склеиваем')

    def test_order_follows_the_journal(self):
        rows = [row(change_date='2026-12-10', change_id='new'), row(change_id='old')]
        out = collapse_same_events(rows)
        self.assertEqual([i['change_id'] for i in out], ['new', 'old'])


if __name__ == '__main__':
    unittest.main()
