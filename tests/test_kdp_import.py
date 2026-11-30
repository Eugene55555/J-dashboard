import unittest


class KdpImportTest(unittest.TestCase):
    def test_asin_header_reorder_requires_explicit_manifest_update(self):
        from ingest.kdp import parse_sheet
        asins = [f'B{i:09d}' for i in range(22)]
        headers = {'input': ['Date', 'Orders', 'C', 'D', 'Revenue', 'Royalty', 'Other'],
                   'catalog': ['ASIN', 'Author', 'Title', 'Pages', 'Price', 'Royalty', 'Observed', 'Link'],
                   'asins': asins[:]}
        catalog = [headers['catalog']] + [[a, 'A', 'Book', 100] for a in asins]
        reordered = asins[:]
        reordered[0], reordered[1] = reordered[1], reordered[0]
        rows = [headers['input'][:6] + reordered + [headers['input'][6]], [46000, 1]]
        with self.assertRaisesRegex(ValueError, 'ASIN.*match'):
            parse_sheet(rows, catalog, headers)

    def test_monetary_corrections_are_not_discarded(self):
        from ingest.kdp import parse_sheet
        asins = [f'B{i:09d}' for i in range(22)]
        headers = {'input': ['Date', 'Orders', 'C', 'D', 'Revenue', 'Royalty', 'Other'],
                   'catalog': ['ASIN', 'Author', 'Title', 'Pages', 'Price', 'Royalty', 'Observed', 'Link'], 'asins': asins[:]}
        catalog = [headers['catalog']] + [[a, 'A', 'Book', 100] for a in asins]
        rows = [headers['input'][:6] + asins + [headers['input'][6]], [46000, '', '', '', -1.25, -0.5]]
        day = parse_sheet(rows, catalog, headers)['days'][0]
        self.assertEqual(day['total_revenue'], -1.25)
        self.assertEqual(day['total_royalty'], -0.5)

    def test_import_preserves_empty_values_and_real_zero(self):
        from ingest.kdp import parse_sheet
        asins = [f'B{i:09d}' for i in range(22)]
        headers = {'input': ['Date', 'Orders', 'C', 'D', 'Revenue', 'Royalty', 'Other'],
                   'catalog': ['ASIN', 'Author', 'Title', 'Pages', 'Price', 'Royalty', 'Observed', 'Link'], 'asins': asins[:]}
        catalog = [headers['catalog']] + [[a, 'Author', 'Book (Paperback)', 100, 9.99, '', 46000] for a in asins]
        day = [46000, 0, '', '', '', 0] + [0] * 22 + ['']
        result = parse_sheet([headers['input'][:6] + asins + [headers['input'][6]], day], catalog, headers)
        self.assertEqual(result['days'][0]['date'], '2025-12-09')
        self.assertEqual(result['days'][0]['total_units'], 0)
        # нулевые заказы при полной разбивке дают 0 выручки — это факт, а не догадка
        self.assertEqual(result['days'][0]['total_revenue'], 0)
        self.assertEqual(result['days'][0]['total_royalty'], 0)
        self.assertEqual(result['days'][0]['basis'], 'breakdown')
        self.assertEqual(result['days'][0]['units_by_asin'], {a: 0 for a in asins})
        self.assertEqual(result['catalog'][0]['format'], 'Paperback')
        self.assertIsNone(result['catalog'][0]['royalty_per_unit'])

    def test_missing_breakdown_falls_back_to_sheet_values(self):
        from ingest.kdp import parse_sheet
        asins = [f'B{i:09d}' for i in range(5)]
        headers = {'input': ['Date', 'Orders', 'C', 'D', 'Revenue', 'Royalty', 'Other'],
                   'catalog': ['ASIN', 'Author', 'Title', 'Pages', 'Price', 'Royalty', 'Observed', 'Link'],
                   'asins': asins[:]}
        catalog = [headers['catalog']] + [[a, 'A', 'Book (Paperback)', 100, 9.99, 3.0, 46000] for a in asins]
        day = [46000, 3, '', '', 30.0, 9.0] + [''] * 5 + ['']
        result = parse_sheet([headers['input'][:6] + asins + [headers['input'][6]], day], catalog, headers)
        rec = result['days'][0]
        self.assertEqual(rec['basis'], 'sheet')
        self.assertEqual(rec['total_revenue'], 30.0)
        self.assertEqual(rec['total_royalty'], 9.0)

    def test_reimport_replaces_atomically_and_rejects_bad_values(self):
        import json
        import stat
        import tempfile
        from pathlib import Path
        from ingest.kdp import import_snapshot
        asins = [f'B{i:09d}' for i in range(22)]
        headers = {'input': ['Date', 'Orders', 'C', 'D', 'Revenue', 'Royalty', 'Other'],
                   'catalog': ['ASIN', 'Author', 'Title', 'Pages', 'Price', 'Royalty', 'Observed', 'Link'], 'asins': asins[:]}
        input_rows = [headers['input'][:6] + asins + [headers['input'][6]],
                      [46000, 1, '', '', '', '', *([1] + [0] * 21), 0]]
        catalog = [headers['catalog']] + [[a, 'A', 'Book', 100] for a in asins]
        class Values:
            def batchGet(self, **kwargs):
                self.kwargs = kwargs
                return self
            def execute(self):
                return {'valueRanges': [{'values': input_rows}, {'values': catalog}]}
        values = Values()
        class Service:
            def spreadsheets(self): return self
            def values(self): return values
            def get(self, **kwargs):
                class Meta:
                    def execute(self_inner):
                        return {'sheets': [{'properties': {'title': 'Ввод KDP'}},
                                           {'properties': {'title': 'Справочник книг'}}]}
                return Meta()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'private' / 'eugene.json'
            import_snapshot(Service(), 'sheet-id', headers, path)
            self.assertEqual(json.loads(path.read_text())['days'][0]['total_units'], 1)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
            self.assertEqual(values.kwargs['valueRenderOption'], 'UNFORMATTED_VALUE')
            self.assertEqual(values.kwargs['dateTimeRenderOption'], 'SERIAL_NUMBER')
            input_rows[1][1] = 7
            import_snapshot(Service(), 'sheet-id', headers, path)
            self.assertEqual(json.loads(path.read_text())['days'][0]['total_units'], 7)
            before = path.read_bytes()
            input_rows[1][1] = 'not a number'
            with self.assertRaises(ValueError):
                import_snapshot(Service(), 'sheet-id', headers, path)
            self.assertEqual(path.read_bytes(), before)
            input_rows[1][1] = 7
            input_rows.append(input_rows[1][:])
            with self.assertRaises(ValueError):
                import_snapshot(Service(), 'sheet-id', headers, path)
            self.assertEqual(path.read_bytes(), before)
            input_rows.pop()
            input_rows[0][6] = asins[1]  # duplicate ASIN, not a new mapping
            with self.assertRaises(ValueError):
                import_snapshot(Service(), 'sheet-id', headers, path)
            self.assertEqual(path.read_bytes(), before)

    def test_build_encrypts_snapshot_only_for_kdp_account(self):
        import base64
        import json
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import build_static
        from app.config import Account
        from ingest.load import connect
        from cryptography.hazmat.primitives import hashes
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM
        from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            snapshot = {'updated_at': '2026-01-01T00:00:00Z', 'currency': 'USD',
                        'catalog': [], 'days': [], 'marker': 'PRIVATE-KDP-ONLY-123'}
            kdp = root / 'eugene.json'
            kdp.write_text(json.dumps(snapshot))
            db = root / 'ads.db'
            connect(db).close()
            accounts = {a: Account(id=a, label=a, db_path=db, profile_id='2346284607821433') for a in ('eugene', 'other')}
            with patch.object(build_static, 'KDP_SNAPSHOT', kdp), \
                 patch.object(build_static.settings.__class__, 'accounts', return_value=accounts):
                out = root / 'encrypted'
                build_static.build('eugene', out, 'test-password', 'eugene')
                envelope = json.loads((out / 'data.enc.json').read_text())
                key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32,
                    salt=base64.b64decode(envelope['salt']), iterations=envelope['iter']).derive(b'eugene\0test-password')
                payload = json.loads(AESGCM(key).decrypt(base64.b64decode(envelope['nonce']), base64.b64decode(envelope['ct']), None))
                self.assertEqual(payload['kdp'], snapshot)
                self.assertFalse((out / 'data.json').exists())
                for f in out.rglob('*'):
                    if f.is_file(): self.assertNotIn(b'PRIVATE-KDP-ONLY-123', f.read_bytes())
                other = root / 'other'
                build_static.build('other', other, 'test-password', 'other')
                envelope = json.loads((other / 'data.enc.json').read_text())
                key = PBKDF2HMAC(algorithm=hashes.SHA256(), length=32,
                    salt=base64.b64decode(envelope['salt']), iterations=envelope['iter']).derive(b'other\0test-password')
                payload = json.loads(AESGCM(key).decrypt(base64.b64decode(envelope['nonce']), base64.b64decode(envelope['ct']), None))
                self.assertNotIn('kdp', payload)
                with self.assertRaises(SystemExit):
                    build_static.build('eugene', root / 'plaintext')
                self.assertFalse((root / 'plaintext' / 'data.json').exists())

    def test_build_rejects_kdp_key_pointing_to_different_account(self):
        import json
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import build_static
        from app.config import Account
        from ingest.load import connect
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kdp = root / 'eugene.json'
            kdp.write_text(json.dumps({'currency': 'USD', 'catalog': [], 'days': []}))
            db = root / 'other.db'
            connect(db).close()
            other = Account(id='other', label='other', db_path=db)
            with patch.object(build_static, 'KDP_SNAPSHOT', kdp), \
                 patch.object(build_static.settings.__class__, 'accounts', return_value={'eugene': other}):
                with self.assertRaises(SystemExit):
                    build_static.build('eugene', root / 'out', 'test-password')

    def test_build_rejects_wrong_profile(self):
        import json
        import tempfile
        from pathlib import Path
        from unittest.mock import patch
        import build_static
        from app.config import Account
        from ingest.load import connect
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            kdp = root / 'eugene.json'
            kdp.write_text(json.dumps({'currency': 'USD', 'catalog': [], 'days': []}))
            db = root / 'other.db'
            connect(db).close()
            account = Account(id='eugene', label='eugene', db_path=db, profile_id='other')
            with patch.object(build_static, 'KDP_SNAPSHOT', kdp), \
                 patch.object(build_static.settings.__class__, 'accounts', return_value={'eugene': account}):
                with self.assertRaises(SystemExit):
                    build_static.build('eugene', root / 'out', 'test-password')
