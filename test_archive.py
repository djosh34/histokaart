import hashlib
from io import BytesIO
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
import zipfile

import archive as a


class Storage:
    def __init__(self):
        self.login = time.monotonic()
        self.files = {str(n): b'initial' for n in range(7)}

    def inventory(self):
        return {k: (len(v), hashlib.sha1(v).hexdigest()) for k, v in self.files.items()}

    def put(self, name, data, sha1):
        if name in self.files:
            raise AssertionError('duplicate write')
        self.files[name] = data

    def get(self, name, size):
        return self.files[name]


class Transfer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.folder = Path(temp.name)
        self.storage = Storage()
        self.stage = self.folder / 'TOP25 2023.zip'
        with zipfile.ZipFile(self.stage, 'w') as z:
            z.writestr('TOP100raster_Produktinformatie/Legenda/Legenda 100d.tif', b'legend')
            z.writestr('folder/sheet-2021.tif', b'unchanged image')
        self.data = self.stage.read_bytes()
        self.stage.unlink()
        self.row = dict(year=2023, scale=25, url='example', size=len(self.data))
        delay = patch.object(a.time, 'sleep')
        delay.start()
        self.addCleanup(delay.stop)
        request = patch.object(a, 'request', side_effect=self.download)
        self.request = request.start()
        self.addCleanup(request.stop)

    def download(self, url, service):
        self.assertEqual((url, service), ('example', 'PDOK'))
        stream = BytesIO(self.data)
        stream.getheader = lambda name: str(self.row['size'])
        return stream

    def restart(self):
        archive = a.Archive(self.folder, self.storage)
        archive.sheets = set()
        return archive

    @patch.object(a, 'BLOCK', 50)
    def test_bad_read_then_restart(self):
        archive = self.restart()
        with patch.object(self.storage, 'get', return_value=b'corrupt'):
            with self.assertRaisesRegex(a.Stop, 'SHA-256'):
                archive.copy(self.row)
        self.assertEqual(self.data, self.stage.read_bytes())
        self.assertEqual(len(self.storage.files), 8)
        archive = self.restart()
        archive.copy(self.row)
        self.assertFalse(self.stage.exists())
        self.request.assert_called_once()
        self.assertEqual(archive.state['read'], len(self.data) + 50)
        package, = archive.state['packages']
        sheet, = package['sheets']
        self.assertEqual(sheet['member'], 'folder/sheet-2021.tif')
        restored = b''.join(self.storage.files[a.PREFIX + h] for h in package['parts'])
        self.assertEqual(self.data, restored)
        with patch.object(a.Archive, 'stage', side_effect=AssertionError):
            self.restart().copy(self.row)

    def test_remote_change_stops_restart(self):
        self.restart().copy(self.row)
        self.storage.files.popitem()
        with self.assertRaisesRegex(a.Stop, 'changed'):
            self.restart()

    def test_duplicate_sheet_stops_before_upload(self):
        archive = self.restart()
        archive.sheets.add(hashlib.sha256(b'unchanged image').hexdigest())
        with self.assertRaisesRegex(a.Stop, 'Repeated sheet'):
            archive.copy(self.row)
        self.assertEqual(len(self.storage.files), 7)
        self.assertTrue(self.stage.exists())

    def test_reservations_survive_restart(self):
        for kind, limit in [('pdok', 60), ('read', 100)]:
            self.restart().reserve(kind, limit * a.GB)
            with self.assertRaisesRegex(a.Stop, 'limit'):
                self.restart().reserve(kind, 1)
        with self.assertRaisesRegex(a.Stop, 'limit'):
            self.restart().store(b'excess')
        self.assertEqual(len(self.storage.files), 7)

    def test_untracked_file_is_untouched(self):
        self.stage.write_bytes(self.data)
        with self.assertRaisesRegex(a.Stop, 'Untracked'):
            self.restart().copy(self.row)
        self.assertEqual(self.data, self.stage.read_bytes())
        self.request.assert_not_called()

    def test_short_download_counts_against_limit(self):
        with patch.object(self, 'data', self.data[:-1]):
            with self.assertRaisesRegex(a.Stop, 'Short'):
                self.restart().copy(self.row)
        archive = self.restart()
        archive.copy(self.row)
        self.assertEqual(archive.state['pdok'], 2 * len(self.data))
        self.assertFalse((self.folder / 'incomplete').exists())

    def test_bad_zip_is_not_removed(self):
        self.data = b'?' * len(self.data)
        with self.assertRaises(zipfile.BadZipFile):
            self.restart().copy(self.row)
        self.assertTrue(self.stage.exists())


class Sources(unittest.TestCase):
    def test_national_packages_only(self):
        links = ''.join(
            f'<link type="application/zip" time="{year}-01-01" length="10" '
            f'href="{a.ROOT}downloads/top25raster-geotiff-landsdekkend{suffix}.zip"/>'
            for year, suffix in [(2026, ''), (2025, '-2025'), (2024, '-2024'), (2023, '-2023')])
        xml = f'<feed xmlns="http://www.w3.org/2005/Atom"><entry>{links}</entry></feed>'
        self.assertEqual([r['year'] for r in a.releases(25, xml)], list(a.YEARS))
        for invalid in [xml.replace(a.ROOT, 'https://example.org/'),
                        xml.replace('application/zip', 'image/tiff', 1),
                        xml.replace('length="10"', 'length="6000000001"')]:
            with self.assertRaises(a.Stop):
                a.releases(25, invalid)

    def test_reject_untrusted_endpoints_before_connecting(self):
        for url in ['https://backblazeb2.com.invalid', 'http://api.backblazeb2.com',
                    'https://api.backblaze.com', a.ROOT]:
            with self.assertRaisesRegex(a.Stop, 'endpoint'), a.request(url):
                self.fail('unexpected connection')
