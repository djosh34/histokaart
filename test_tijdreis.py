from collections import Counter
import hashlib
from pathlib import Path
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

import tijdreis as t

WHITE, CLEAR = b'\xff\xd8white', b'\x89Pclear'
BLANK = {hashlib.sha256(CLEAR).hexdigest()[:16]: 2, hashlib.sha256(WHITE).hexdigest()[:16]: 3}


class Esri:
    """Services 0 and 1 share a bundle, 2 differs, 3 has no tiles. The map is one level 0 tile."""

    def __init__(self):
        self.pace = t.Pace()
        self.stopped = None
        self.asked = Counter()
        self.hiccups = Counter()   # places that answer 404 this many times although there is a map

    def tile(self, s, z, row, col):
        if s == 3 or row >> z == 38:
            return None
        if (row >> z, col >> z) != (36, 36):
            return CLEAR if col >> z < 36 else WHITE
        return b'\xff\xd8%d %d %d %d' % (s // 2, z, row, col)

    def get(self, *place):
        self.asked[place] += 1
        data = self.tile(*place)
        if self.hiccups[place]:
            self.hiccups[place] -= 1
            data = None
        return None if data is None else f'tag {place[0] // 2}', data


class Bucket:
    def __init__(self):
        self.files, self.fail, self.levels = dict.fromkeys(t.LEFTOVERS, b'x'), 0, []

    def list(self, prefix=''):
        return {k: (len(v), hashlib.md5(v).hexdigest()) for k, v in self.files.items()
                if k.startswith(prefix)}

    def put(self, name, data, **headers):
        if self.fail:
            self.fail -= 1
            raise t.Stop('Bucket down')
        if name == t.COMPLETE:
            self.levels.append(data)
        self.files[name] = data
        return len(data), hashlib.md5(data).hexdigest()

    def call(self, method, name):
        return None, self.files[name]

    def read(self, name, first, last):
        return self.files[name][first:last + 1]


class Copy(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'progress.db'
        ring = [[x, y] for x, y in [(0, 400000), (0, 500000), (100000, 500000), (100000, 400000), (0, 400000)]]
        index = [dict(series='Test', sheet='1', zoom=[0, 1], rings=[ring], **{'from': 1815, 'through': 1816})]
        for name, value in dict(SERVICES=['1815', '1816', '1817', '1818'], LEVELS=range(3), BLANK=BLANK,
                                SPEEDS=(10**6,), CONNECTIONS=8, sheets=lambda: index).items():
            change = patch.object(t, name, value)
            change.start()
            self.addCleanup(change.stop)
        self.esri, self.bucket = Esri(), Bucket()

    def run_copy(self):
        self.progress = t.Progress(self.path)
        t.Copy(self.esri, self.bucket, self.progress).run()

    def lookup(self, s, z, row, col):
        data = self.bucket.files[t.pack_name(z, row >> 3, col >> 3)]
        codes, offsets = t.unpack(data)
        code = codes[(row % 8 * 8 + col % 8) * 4 + s]
        return data[offsets[code - 4]:offsets[code - 3]] if code >= 4 else code

    def test_every_map_tile_resolves_to_its_original(self):
        self.run_copy()
        for z in range(3):
            for row in range(36 << z, 37 << z):
                for col in range(36 << z, 37 << z):
                    for s in range(3):
                        self.assertEqual(self.lookup(s, z, row, col), self.esri.tile(s, z, row, col))
                    self.assertEqual(self.lookup(3, z, row, col), 0)
        self.assertEqual([self.lookup(0, 0, 36, c) for c in (35, 37)], [2, 3])
        self.assertEqual(self.lookup(0, 0, 38, 36), 0)
        t.check(self.esri, self.bucket, self.progress, samples=50)
        self.assertIn('tiles/v1/manifest.json', self.bucket.files)

    def test_missing_level_does_not_hide_deeper_maps(self):
        tile = self.esri.tile
        for shared, hole, lacking in (2, 0, {2}), (0, 1, {2}), (2, 1, {0, 1, 2}):
            self.path = self.path.with_name(f'{shared}-{hole}.db')
            self.bucket = Bucket()
            blank = lambda s, z, *p: CLEAR if z == hole and s in lacking else tile(s, z, *p)
            with patch.object(t, 'SHARED_LEVELS', shared), patch.object(self.esri, 'tile', blank):
                self.run_copy()
            self.assertEqual(self.lookup(2, 2, 146, 146), tile(2, 2, 146, 146))

    def test_check_finds_packs_copied_under_a_narrower_rule(self):
        with patch.object(t, 'SHARED_LEVELS', 0):
            self.run_copy()
        with self.assertRaisesRegex(t.Stop, 'lacks tiles'):
            t.check(self.esri, self.bucket, self.progress, samples=5)
        self.bucket.levels.clear()
        with self.assertRaisesRegex(t.Stop, 'lacks tiles'):
            self.run_copy()
        self.assertEqual(self.bucket.levels, [])   # the app must not see such a level as finished

    def test_a_single_404_is_asked_again(self):
        place = 0, 2, 145, 146
        self.esri.hiccups[place] = self.esri.hiccups[1, 2, 145, 146] = 1
        with patch.object(t.random, 'random', return_value=0):   # with every repeat for equal ETags
            self.run_copy()
        for s in range(2):
            self.assertEqual(self.lookup(s, 2, 145, 146), self.esri.tile(0, *place[1:]))

    def test_a_lone_map_is_asked_again(self):
        lone = lambda s, z, r, c: b'\xff\xd8lone' if (s, z, r, c) == (2, 0, 36, 36) else None
        self.esri.hiccups[2, 0, 36, 36] = 1
        with patch.object(self.esri, 'tile', lone):
            self.run_copy()
        self.assertEqual(self.lookup(2, 0, 36, 36), b'\xff\xd8lone')

    def test_a_blank_tile_instead_of_a_404_changes_nothing(self):
        self.run_copy()
        files, tile = dict(self.bucket.files), self.esri.tile
        with patch.object(self.esri, 'tile', lambda *p: tile(*p) or CLEAR):
            t.repair(self.esri, self.bucket, self.progress, [[0, 38, 36, '1815'], [2, 145, 146, '1818']])
            self.assertEqual(self.bucket.files, files)
            t.check(self.esri, self.bucket, self.progress, samples=5)

    def lose(self, *places):
        """Copy with a 404 that lasts for the whole copy, as if Esri had a longer hiccup."""
        for place in places:
            self.esri.hiccups[place] = 99
        self.run_copy()
        self.esri.hiccups.clear()

    def find(self):
        with self.assertRaisesRegex(t.Stop, 'that the archive lacks'):
            t.check(self.esri, self.bucket, self.progress, samples=5)
        self.assertNotIn('tiles/v1/manifest.json', self.bucket.files)
        return t.json.loads(self.path.with_name('missing.json').read_text())

    def test_check_asks_for_every_missing_tile_and_repair_fills_them(self):
        self.lose((2, 2, 145, 146), (0, 2, 146, 145), (1, 2, 146, 145))
        name = t.pack_name(2, 18, 18)
        old, others = self.bucket.files[name], {k: v for k, v in self.bucket.files.items() if k != name}
        places = self.find()
        self.assertEqual(sorted(places), [[2, 145, 146, '1817'], [2, 146, 145, '1815'], [2, 146, 145, '1816']])
        t.repair(self.esri, self.bucket, self.progress, places)
        self.assertEqual(self.lookup(2, 2, 145, 146), self.esri.tile(2, 2, 145, 146))
        self.assertEqual([self.lookup(s, 2, 146, 145) for s in (0, 1)], [self.esri.tile(0, 2, 146, 145)] * 2)
        new = self.bucket.files[name]
        (a, x), (b, y) = t.unpack(old), t.unpack(new)
        self.assertEqual((len(x) + 2, sum(i != j for i, j in zip(a, b))), (len(y), 3))
        self.assertEqual(new[y[0]:y[len(x) - 1]], old[x[0]:x[-1]])   # the images that were there, unchanged
        self.assertEqual({k: v for k, v in self.bucket.files.items() if k != name}, others)
        t.check(self.esri, self.bucket, self.progress, samples=20)
        self.assertIn('tiles/v1/manifest.json', self.bucket.files)
        self.run_copy()   # a later start finds every pack as recorded

    def test_repair_continues_after_a_stop_between_upload_and_record(self):
        self.lose((2, 2, 145, 146))
        places = self.find()
        with patch.object(t.Progress, 'add', side_effect=t.Stop('power cut')), self.assertRaisesRegex(t.Stop, 'cut'):
            t.repair(self.esri, self.bucket, self.progress, places)
        self.esri.hiccups[2, 2, 145, 146] = 1   # another 404 must not remove the map that was just found
        t.repair(self.esri, self.bucket, self.progress, places)
        self.esri.hiccups.clear()
        self.assertEqual(self.lookup(2, 2, 145, 146), self.esri.tile(2, 2, 145, 146))
        t.check(self.esri, self.bucket, self.progress, samples=5)

    def lose_level(self, *levels):
        self.lose(*[(2, z, r, c) for z in levels for r in range(36 << z, 37 << z) for c in range(36 << z, 37 << z)])

    def test_repair_finds_the_maps_below_after_a_stop(self):
        with patch.object(t, 'SHARED_LEVELS', 0):
            self.lose_level(0, 1)
            places, add, done = self.find(), t.Progress.add, []

            def once(*args):
                if done:
                    raise t.Stop('power cut')
                done.append(add(*args))
            with patch.object(t.Progress, 'add', once), self.assertRaisesRegex(t.Stop, 'cut'):
                t.repair(self.esri, self.bucket, self.progress, places)
            t.repair(self.esri, self.bucket, self.progress, places)
            t.check(self.esri, self.bucket, self.progress, samples=20)

    def test_repair_keeps_the_codes_of_a_new_pack_after_a_stop(self):
        only = lambda s, z, r, c: b'\xff\xd8%d %d' % (r, c) if s == 2 and z == 2 else None if z == 2 else CLEAR
        with patch.object(self.esri, 'tile', only), patch.object(t, 'wanted', lambda p, z: {
                (r, c): 4 for r in range(144, 148) for c in range(144, 148)} if z == 2 else {(35, 35): 4}):
            self.lose(*[(2, 2, r, c) for r in range(144, 148) for c in range(144, 148)])
            name, places = t.pack_name(2, 18, 18), [[2, r, c, '1817'] for r in range(144, 148) for c in range(144, 148)]
            self.assertNotIn(name, self.bucket.files)
            with patch.object(t.Progress, 'add', side_effect=t.Stop('cut')), self.assertRaisesRegex(t.Stop, 'cut'):
                t.repair(self.esri, self.bucket, self.progress, places)
            first = self.bucket.files[name]
            self.esri.hiccups[2, 2, 144, 144] = 1
            with patch.object(self.bucket, 'put', side_effect=AssertionError('uploaded twice')):
                t.repair(self.esri, self.bucket, self.progress, places)
            self.assertEqual(self.bucket.files[name], first)
            self.assertEqual(self.progress.objects()[name], t.facts(first))

    def test_repair_refuses_a_damaged_or_missing_pack_and_the_storage_limit(self):
        self.lose((2, 2, 145, 146))
        places, name = self.find(), t.pack_name(2, 18, 18)
        good = self.bucket.files[name]
        with patch.object(t, 'STORAGE', sum(map(len, self.bucket.files.values()))), \
                self.assertRaisesRegex(t.Stop, '€6'):
            t.repair(self.esri, self.bucket, self.progress, places)
        self.bucket.files[name] = damaged = good[:-1] + b'?'
        with self.assertRaisesRegex(t.Stop, 'not as recorded'):
            t.repair(self.esri, self.bucket, self.progress, places)
        self.assertEqual(self.bucket.files[name], damaged)
        del self.bucket.files[name]
        with self.assertRaisesRegex(t.Stop, 'missing from the bucket'):
            t.repair(self.esri, self.bucket, self.progress, places)
        self.assertNotIn(name, self.bucket.files)
        self.assertEqual(self.progress.objects()[name], t.facts(good))

    def test_repair_changes_nothing_when_esri_still_answers_404(self):
        self.run_copy()
        files = dict(self.bucket.files)
        t.repair(self.esri, self.bucket, self.progress, [[2, 145, 146, '1818']])
        self.assertEqual(self.bucket.files, files)

    def test_repair_also_fetches_the_maps_below(self):
        with patch.object(t, 'SHARED_LEVELS', 0):
            self.lose_level(0, 1)
            self.assertEqual(self.lookup(2, 2, 145, 146), 1)
            t.repair(self.esri, self.bucket, self.progress, self.find())
            self.assertEqual(self.lookup(2, 2, 145, 146), self.esri.tile(2, 2, 145, 146))
            t.check(self.esri, self.bucket, self.progress, samples=20)

    def test_services_without_a_map_are_skipped(self):
        with patch.object(t, 'SHARED_LEVELS', 0):
            self.run_copy()
        self.assertEqual(self.lookup(3, 2, 146, 146), 1)
        self.assertFalse(any(p[0] == 3 and p[1] > 0 for p in self.esri.asked))

    def test_identical_images_are_requested_and_stored_once(self):
        with patch.object(t.random, 'random', return_value=1):
            self.run_copy()
        data = self.bucket.files[t.pack_name(2, 18, 18)]
        self.assertEqual(data.count(b'\xff\xd80 2 144 144'), 1)
        both = [p for p in self.esri.asked if p[0] == 0 and (1, *p[1:]) in self.esri.asked and p[1] == 2]
        self.assertLessEqual(len(both), 9)   # only the first request per pack, to learn the ETag
        for place, times in self.esri.asked.items():   # a missing tile is asked for twice, a map once
            self.assertLessEqual(times, 2 if self.esri.tile(*place) is None else 1)

    def test_a_reader_of_the_progress_file_does_not_stop_the_copy(self):
        self.run_copy()
        self.assertEqual(self.progress.db.execute('PRAGMA busy_timeout').fetchone(), (600000,))
        reader = sqlite3.connect(self.path, check_same_thread=False)
        reader.execute('BEGIN')
        reader.execute('SELECT * FROM packs').fetchone()
        release = threading.Timer(0.3, reader.rollback)
        release.start()
        self.progress.add(9, 0, 0, [0], 0, (0, None))
        release.join()
        reader.close()
        self.assertIn((0, 0), self.progress.done(9))

    def test_restart_continues_after_failed_upload(self):
        t.put_sheets(self.bucket, {})
        self.bucket.fail = 1
        with self.assertRaisesRegex(t.Stop, 'Bucket down'):
            self.run_copy()
        self.esri.stopped = None
        self.run_copy()
        self.assertEqual(self.bucket.levels[-1], b'{"levels":[0,1,2]}')
        packs = len(self.bucket.files)
        self.esri.asked.clear()
        self.run_copy()
        self.assertEqual((len(self.bucket.files), len(self.esri.asked)), (packs, 0))
        del self.bucket.files[t.pack_name(2, 18, 18)]
        with self.assertRaisesRegex(t.Stop, 'missing or changed'):
            self.run_copy()

    def test_pack_from_just_before_a_stop_never_changes(self):
        with patch.object(t.Progress, 'add', side_effect=t.Stop('power cut')), self.assertRaisesRegex(t.Stop, 'cut'):
            self.run_copy()
        self.esri.stopped = None
        name = t.pack_name(0, 4, 4)
        stored = self.bucket.files[name]
        self.run_copy()
        self.assertIs(self.bucket.files[name], stored)
        with patch.object(t.Progress, 'objects', return_value={}):
            t.Copy(self.esri, self.bucket, t.Progress(self.path.with_name('new.db'))).run()
            self.bucket.files[name] = b'other'
            for esri_now in self.esri.tile, lambda *p: CLEAR:   # another pack, or no map at all
                self.esri.stopped = None
                with patch.object(self.esri, 'tile', esri_now), self.assertRaisesRegex(t.Stop, 'other content'):
                    t.Copy(self.esri, self.bucket, t.Progress(self.path.with_name('newer.db'))).run()

    def test_check_compares_the_small_files_too(self):
        self.run_copy()
        for name in self.bucket.files:
            if 'sheets/' in name or name == t.COMPLETE:
                with patch.dict(self.bucket.files, {name: b'damaged'}), self.assertRaisesRegex(t.Stop, 'differs'):
                    t.check(self.esri, self.bucket, self.progress, samples=5)
        for name in t.LEFTOVERS:
            del self.bucket.files[name]
        t.check(self.esri, self.bucket, self.progress, samples=5)

    def test_wrong_etag_group_stops(self):
        with patch.object(t.random, 'random', return_value=0), \
                patch.object(self.esri, 'tile', lambda *p: b'\xff\xd8%d %d %d %d' % p):
            with self.assertRaisesRegex(t.Stop, 'Equal ETags'):
                self.run_copy()

    def test_budget(self):
        with patch.object(t, 'STORAGE', 100), self.assertRaisesRegex(t.Stop, '€6'):
            self.run_copy()

    def test_check_finds_a_skipped_map(self):
        tile = self.esri.tile
        with patch.object(t, 'SHARED_LEVELS', 0):
            self.run_copy()
            with patch.object(self.esri, 'tile', lambda s, z, *p: b'\xff\xd8map' if s == 3 and z else tile(s, z, *p)), \
                    self.assertRaisesRegex(t.Stop, 'Skipped maps'):
                t.check(self.esri, self.bucket, self.progress, samples=50)
        self.assertNotIn('tiles/v1/manifest.json', self.bucket.files)

    def test_check_finds_a_changed_image(self):
        self.run_copy()
        tile = self.esri.tile
        with patch.object(self.esri, 'tile', lambda *p: tile(*p) and b'\xff\xd8map'), \
                self.assertRaisesRegex(t.Stop, 'differs'):
            t.check(self.esri, self.bucket, self.progress, samples=50)


class Sheets(unittest.TestCase):
    def test_no_layer_belongs_to_two_series(self):
        for layer in 'top25_1935tm1980', 'top250', 'top200', 'top50_2015totheden', 'tmk50vanaf1851':
            self.assertEqual(sum(layer.startswith(prefix) for prefix, _, _ in t.SERIES), 1, layer)

    def test_squares_hold_every_sheet_that_touches_them(self):
        def item(name, x, y, size):
            return dict(sheet=name, rings=[[[x, y], [x, y + size], [x + size, y + size], [x + size, y], [x, y]]])
        small, large = item('small', 121000, 487000, 1000), item('large', 100000, 460000, 60000)
        cut = {name: t.json.loads(t.gzip.decompress(data))['sheets']
               for name, data in t.squares([small, large]).items()}
        size = t.SIZE0 / 2 ** 5
        home = f'tiles/v1/sheets/{int((t.Y0 - 487400) // size)}-{int((121700 - t.X0) // size)}.json'
        self.assertEqual([s['sheet'] for s in cut[home]], ['small', 'large'])
        self.assertTrue(all(large in items for items in cut.values()))
        self.assertEqual(sum(small in items for items in cut.values()), 1)

    def test_editions_and_years(self):
        ring = [[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]]
        shown = dict(kaartserie_naam='Bonnebladen', identificatie='b348', naam='AMSTERDAM II',
                     beschikbare_uitgaven='1902, 1894', F1893='', F1894='x', F1895='x')
        got = t.sheet(dict(attributes=shown, geometry=dict(rings=[ring])), [9, 11])
        self.assertEqual((got['editions'], got['from'], got['through']), ([1894, 1902], 1894, 1895))
        self.assertIsNone(t.sheet(dict(attributes=dict(shown, F1894='', F1895=None)), [9, 11]))
        x, y = t.inside([ring])
        self.assertTrue(0 < x < 10 and 0 < y < 10)


class Reply:
    def __init__(self, status, data=b'', **headers):
        self.status, self.data, self.headers = status, data, headers

    def read(self):
        return self.data

    def getheader(self, name):
        return self.headers.get(name.replace('-', ''))


class Clock:
    now = 1000

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Requests(unittest.TestCase):
    def ask(self, *replies):
        self.esri, self.clock = t.Esri(), Clock()
        with patch.object(t.http.client, 'HTTPSConnection') as connection, \
                patch.object(t, 'time', self.clock):
            connection.return_value.getresponse.side_effect = replies
            return self.esri.get(0, 1, 2, 3)

    def test_throttle_slows_down_then_succeeds(self):
        reply = self.ask(Reply(429, RetryAfter='7'), OSError(), Reply(200, b'{"error":1}'),
                         Reply(200, WHITE, ETag='tag'))
        self.assertEqual(reply, ('tag', WHITE))
        self.assertLess(self.esri.pace.rate, 600)
        self.assertEqual(self.esri.pace.speeds, [300, 600])
        self.assertGreaterEqual(self.clock.now, 1007)

    def test_a_failed_tile_does_not_lower_the_maximum(self):
        self.ask(Reply(500), Reply(200, WHITE, ETag='tag'))
        self.assertEqual(self.esri.pace.rate, 500.005)
        self.assertEqual(self.esri.pace.speeds, [300, 600, 1000])
        self.ask(Reply(502), Reply(429), Reply(200, WHITE, ETag='tag'))   # the throttle still counts
        self.assertEqual(self.esri.pace.speeds, [300, 600])

    def test_a_throttle_lowers_the_maximum(self):
        pace, clock = t.Pace(), Clock()
        with patch.object(t, 'time', clock):
            for maximum in 600, 300, 300:
                clock.sleep(60)
                pace.slower(1)
                pace.slower(1)   # the same burst counts once
                for _ in range(200000):
                    pace.wait()
                self.assertEqual(pace.rate, maximum)

    def test_pause_holds_requests_that_already_wait(self):
        pace, clock = t.Pace(), Clock()
        sleep, pauses = clock.sleep, [7]

        def throttled_meanwhile(seconds):
            sleep(seconds)
            if pauses:
                pace.slower(pauses.pop())
        with patch.object(t, 'time', clock), patch.object(clock, 'sleep', throttled_meanwhile):
            pace.wait()
        self.assertGreaterEqual(clock.now, 1007)

    def test_missing_tile(self):
        self.assertEqual(self.ask(Reply(404)), (None, None))

    def test_refusal_stops_all_requests(self):
        with self.assertRaisesRegex(t.Stop, 'refuses'):
            self.ask(Reply(403))
        with self.assertRaisesRegex(t.Stop, 'refuses') as queued:
            self.esri.get(0, 1, 2, 3)
        self.assertNotIsInstance(queued.exception, t.Retry)
        self.assertEqual(self.esri.pace.requests, 1)

    def test_no_answer_may_be_retried(self):
        with self.assertRaises(t.Retry):
            self.ask(*[Reply(503)] * 12)


if __name__ == '__main__':
    unittest.main()
