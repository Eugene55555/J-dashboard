"""Account-scoped KDP reimport tests. All Sheets responses and files are synthetic."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from ingest.kdp import HISTORY_HEADER, SETTINGS_HEADER, SET_WITHHOLD, import_snapshot


class SheetFixture:
    asin = 'B000000001'
    headers = {'input': ['Дата', 'Всего', 'C', 'D', 'Выручка, оценка', 'Роялти, оценка', 'Другие'],
               'catalog': ['ASIN', 'Автор', 'Книга', 'Страниц', 'Цена', 'Роялти', 'Дата цены', 'Источник'],
               'asins': [asin]}
    input = "'Ввод KDP'!A4:H"
    catalog = "'Справочник книг'!A:H"
    history = "'История цен и ставок'!A:F"
    settings = "'Настройки и цели'!A:D"
    formatted = "'Настройки и цели'!C:C"

    def __init__(self):
        header = self.headers['input'][:6] + [self.asin, 'Другие']
        self.grids = {self.input: [header, ['2026-01-01', 1, '', '', 10, 3, 1, 0]],
                      self.catalog: [self.headers['catalog'], [self.asin, 'A', 'Book', 100, 10, 3]]}
        self.formulas = [header[:6], ['2026-01-01', '=SUM(G5:H5)', '', '', '=SUMPRODUCT(G5:G5)', '=SUMPRODUCT(G5:G5)']]
        self.displays = [['Значение']]
        self.reads = []
        self.service = Mock()
        sheets = self.service.spreadsheets.return_value
        sheets.get.side_effect = lambda **_: Mock(execute=lambda: {'sheets': [
            {'properties': {'title': a1.split('!')[0].strip("'")}} for a1 in self.grids]})
        sheets.values.return_value.batchGet.side_effect = self.batch_get

    def batch_get(self, *, ranges, valueRenderOption, **kwargs):
        self.reads.append((valueRenderOption, ranges))
        sources = {'FORMULA': {"'Ввод KDP'!A4:F": self.formulas},
                   'UNFORMATTED_VALUE': self.grids, 'FORMATTED_VALUE': {self.formatted: self.displays}}
        result = [{'range': a1, 'values': sources[valueRenderOption][a1]} for a1 in ranges]
        return Mock(execute=lambda: {'valueRanges': result})

    def read(self, path, sheet='test-account-sheet'):
        result = import_snapshot(self.service, sheet, self.headers, path)
        assert result == json.loads(path.read_text())
        return result


class AuditImportTest(unittest.TestCase):
    def setUp(self):
        self.sheet = SheetFixture()
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'private' / 'account.json'

    def test_optional_tabs_are_independent(self):
        for has_history, has_settings in [(False, True), (True, False), (False, False), (True, True)]:
            with self.subTest(history=has_history, settings=has_settings):
                sheet = SheetFixture()
                if has_history:
                    sheet.grids[sheet.history] = [HISTORY_HEADER, [sheet.asin, 'Цена', 8, '2025-12-01']]
                if has_settings:
                    sheet.grids[sheet.settings] = [SETTINGS_HEADER, [SET_WITHHOLD, 'ALL', 0]]
                    sheet.displays.append(['0'])
                snap = sheet.read(self.path.with_name(f'{has_history}-{has_settings}.json'))
                self.assertEqual(len(snap['history']), int(has_history))
                self.assertEqual(snap['settings']['withholding_pct'], 0 if has_settings else None)
                self.assertEqual(snap['days'][0]['total_revenue'], 8 if has_history else 10)
