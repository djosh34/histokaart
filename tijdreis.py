"""Copy every Topotijdreis map tile, all years and zoom levels, into the private B2 archive."""

import argparse
from array import array
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import gzip
import hashlib
import http.client
import json
import os
import random
import sqlite3
import struct
import sys
import threading
import time
from urllib.parse import urlencode
import zlib

from archive import B2, GB, HOME, Stop, encode, request, require


HOST = 'tiles.arcgis.com'
TILE = '/tiles/nSZVuSZjHpEZZbRo/arcgis/rest/services/Historische_tijdreis_{}/MapServer/tile/{}/{}/{}'
SHARED = {1816: 1819, 1823: 1829, 1830: 1835, 1836: 1849}   # these years share one service
LEVELS = range(12)
SHARED_LEVELS = 9   # up to here a map in one year makes the tile wanted for every year
START = [(r, c) for r in range(35, 39) for c in range(35, 39)]   # level 0, far beyond every service
X0, Y0, SIZE0 = -30515500, 31112400, 256 * 3251.206502413005     # RD New, EPSG:28992
AMSTERDAM = 121700, 487400

ROOT = 'tiles/v1/'
COMPLETE = ROOT + 'complete.json'   # the finished levels, replaced after each level
ABSENT, SKIPPED, IMAGE = 0, 1, 4   # codes from IMAGE up are images in the pack
BLANK = {
    '2979eae997e34b04': 2,   # fully transparent PNG
    '5c7e1c25fde178d9': 3,   # plain white JPEG
}

RATE = 600          # requests per second to Esri, at most. The owner allows up to 1000.
CONNECTIONS = 400   # enough for 1000 requests per second at 0.4 s each
PACKS = 6           # packs downloading or uploading at the same time
STORAGE = 500 * GB  # $3.59 for 31 days at $6.95 per TB per 30 days. The owner's limit is $4.


class Retry(Stop):
    """A later run can succeed, so systemd may restart the copy. Any other stop is final."""


def services():
    names, year = [], 1815
    while year <= 2026:
        last = SHARED.get(year, year)
        names.append(str(year) if last == year else f'{year}_{last}')
        year = last + 1
    return names


SERVICES = services()


class Pace:
    """One shared request rate. It halves when Esri asks us to slow down and recovers slowly."""

    def __init__(self):
        self.lock = threading.Lock()
        self.rate = RATE
        self.next = self.slowed = self.resume = 0
        self.requests = 0

    def wait(self):
        while True:
            with self.lock:
                now = time.monotonic()
                turn = max(now, self.next, self.resume)
                self.next = turn + 1 / self.rate
            time.sleep(turn - now)
            with self.lock:
                if time.monotonic() >= self.resume:   # else Esri asked for a pause meanwhile
                    self.rate = min(RATE, self.rate + 0.005)
                    self.requests += 1
                    return

    def slower(self, pause):
        with self.lock:
            now = time.monotonic()
            self.resume = max(self.resume, now + pause)
            if now - self.slowed > 30:   # one halving per burst of refusals
                self.rate, self.slowed = max(self.rate / 2, 2), now
                print(f'Esri throttles: {self.rate:.0f} requests/s after {pause} s', flush=True)


class Esri:
    def __init__(self):
        self.pace = Pace()
        self.local = threading.local()
        self.stopped = None   # the first failure, which also ends every queued request

    def get(self, service, z, row, col):
        """Return the tile's bundle tag and bytes. Both are None where Esri has no tile."""
        name = SERVICES[service]
        for attempt in range(12):
            if not self.stopped:
                self.pace.wait()
            if self.stopped:
                raise self.stopped
            try:
                if not getattr(self.local, 'conn', None):
                    self.local.conn = http.client.HTTPSConnection(HOST, timeout=60)
                self.local.conn.request('GET', TILE.format(name, z, row, col))
                response = self.local.conn.getresponse()
                data = response.read()
            except (OSError, http.client.HTTPException):
                self.local.conn = None
                time.sleep(min(2 ** attempt, 60))
                continue
            if response.status == 404:
                return None, None
            if response.status in (401, 403):
                self.stopped = Stop(f'Esri refuses access with HTTP {response.status}')
                raise self.stopped
            if response.status == 200 and data[:2] in (b'\xff\xd8', b'\x89P'):
                return response.getheader('ETag') or name, data
            wait = response.getheader('Retry-After') or ''
            self.pace.slower(int(wait) if wait.isdigit() else min(5 * 2 ** attempt, 300))
        raise Retry(f'Esri does not answer for {name}/{z}/{row}/{col}')


class Bucket:
    """B2 with retries. A failed call logs in again, which also renews the daily token."""

    def __init__(self):
        self.b2 = None
        self.lock = threading.Lock()

    def retry(self, work):
        for attempt in range(9):
            b2 = None
            try:
                with self.lock:
                    b2 = self.b2 = self.b2 or B2()
                return work(b2)
            except (Stop, OSError, http.client.HTTPException, ValueError) as error:
                if str(error).endswith('HTTP 403'):
                    raise   # a storage cap or a lost permission, which no restart can fix
                # The text of a Stop is safe to show. Others can hold private URLs.
                reason = error if isinstance(error, Stop) else type(error).__name__
                print(f'B2 retry after {reason}', flush=True)
                with self.lock:
                    if self.b2 is b2:
                        self.b2 = None
                time.sleep(2 ** attempt)
        raise Retry('B2 does not answer')

    def list(self, prefix=''):
        """Name to size and SHA-1 of every stored version."""
        found, start = {}, {}
        while True:
            page = self.retry(lambda b2: b2.call('b2_list_file_versions', prefix=prefix,
                                                 maxFileCount=1000, **start))
            for f in page['files']:
                if f['fileName'] == COMPLETE:
                    continue
                require(f['action'] == 'upload' and f['fileName'] not in found, 'Unexpected B2 version')
                found[f['fileName']] = f['contentLength'], f['contentSha1']
            if not page['nextFileName']:
                return found
            start = dict(startFileName=page['nextFileName'], startFileId=page['nextFileId'])

    def put(self, name, data, **headers):
        """Store once. B2 checks the SHA-1. A lost reply must not lead to a second copy."""
        info = len(data), hashlib.sha1(data).hexdigest()

        def work(b2):
            files = b2.call('b2_list_file_versions', prefix=name, maxFileCount=1)['files']
            if files and files[0]['fileName'] == name:
                return files[0]['contentLength'], files[0]['contentSha1']
            b2.put(name, data, info[1], **headers)
            return info
        require(self.retry(work) == info, f'{name} already exists with other content')
        return info

    def read(self, name, first, last):
        def work(b2):
            headers = {**b2.headers, 'Range': f'bytes={first}-{last}'}
            with request(b2.download + name, headers=headers) as response:
                return response.read()
        return self.retry(work)


def pack_name(z, row, col):
    return f'{ROOT}{z}/{row}-{col}'


def pack(codes, images):
    """Lay out one pack. The README describes the format."""
    head = struct.pack('<4sII', b'HKT1', len(codes) // 64, len(images))
    offsets = [len(head) + 2 * len(codes) + 4 * (len(images) + 1)]
    for image in images:
        offsets.append(offsets[-1] + len(image))
    return b''.join([head, struct.pack(f'<{len(codes)}H', *codes),
                     struct.pack(f'<{len(offsets)}I', *offsets), *images])


def unpack(data):
    """Return the codes and offsets from the first bytes of a pack."""
    magic, count, images = struct.unpack_from('<4sII', data)
    require(magic == b'HKT1', 'Not a tile pack')
    codes = struct.unpack_from(f'<{64 * count}H', data, 12)
    return codes, struct.unpack_from(f'<{images + 1}I', data, 12 + 128 * count)


class Progress:
    """The finished packs. Only their lookup tables stay on this device."""

    def __init__(self, path):
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute('CREATE TABLE IF NOT EXISTS packs (z, row, col, codes, images, size, sha1,'
                        ' PRIMARY KEY (z, row, col))')

    def add(self, z, row, col, codes, images, info):
        table = zlib.compress(array('H', codes).tobytes())
        with self.lock, self.db:
            self.db.execute('INSERT INTO packs VALUES (?,?,?,?,?,?,?)',
                            (z, row, col, table, images, *info))

    def level(self, z):
        with self.lock:
            rows = self.db.execute('SELECT row, col, codes FROM packs WHERE z=?', (z,)).fetchall()
        for row, col, table in rows:
            yield row, col, array('H', zlib.decompress(table))

    def done(self, z):
        with self.lock:
            return set(self.db.execute('SELECT row, col FROM packs WHERE z=?', (z,)))

    def objects(self):
        with self.lock:
            rows = self.db.execute('SELECT z, row, col, size, sha1 FROM packs WHERE images>0').fetchall()
        return {pack_name(*row[:3]): row[3:] for row in rows}


def maps(progress, z):
    """Tiles that hold a map: position to a bit per service."""
    for prow, pcol, codes in progress.level(z):
        for tile in range(64):
            part = codes[tile * len(SERVICES):(tile + 1) * len(SERVICES)]
            bits = sum(1 << s for s, code in enumerate(part) if code >= IMAGE)
            if bits:
                yield prow * 8 + tile // 8, pcol * 8 + tile % 8, bits


def wanted(progress, z):
    """Tiles to request at a level: position to a bit per service.

    A tile is wanted when its parent, or a neighbour of that parent, holds a map. Blank sea and
    foreign land around the maps would otherwise take most of the requests. Some services lack a
    level, such as 0 and 1 for 1924, and the most detailed series starts at level 9. So up to that
    level a map in one service counts for all of them. From there on a map two levels up counts too.
    """
    everything = (1 << len(SERVICES)) - 1
    if z == 0:
        return dict.fromkeys(START, everything)
    want = {}
    for row, col, bits in maps(progress, z - 1):
        bits = everything if z <= SHARED_LEVELS else bits
        for r in range(2 * row - 2, 2 * row + 4):
            for c in range(2 * col - 2, 2 * col + 4):
                want[r, c] = want.get((r, c), 0) | bits
    if z >= SHARED_LEVELS:
        for row, col, bits in maps(progress, z - 2):
            bits = everything if z == SHARED_LEVELS else bits
            for r in range(4 * row, 4 * row + 4):
                for c in range(4 * col, 4 * col + 4):
                    want[r, c] = want.get((r, c), 0) | bits
    return want


def verify(progress, z, want):
    """Stop if a level lacks packs or tiles that the current rule wants."""
    missing = {(r >> 3, c >> 3) for r, c in want} - progress.done(z)
    require(not missing, f'Level {z} misses {len(missing)} packs')
    for row, col, codes in progress.level(z):
        for t in range(64):
            bits = want.get((row * 8 + t // 8, col * 8 + t % 8), 0)
            part = codes[t * len(SERVICES):(t + 1) * len(SERVICES)]
            require(not any(bits >> s & 1 and code == SKIPPED for s, code in enumerate(part)),
                    f'{pack_name(z, row, col)} lacks tiles that it should have')


def distance(z, row, col):
    """Distance from Amsterdam to the middle of a pack, to copy the most used area first."""
    size = SIZE0 / 2 ** z
    return max(abs(X0 + (col * 8 + 4) * size - AMSTERDAM[0]),
               abs(Y0 - (row * 8 + 4) * size - AMSTERDAM[1]))


class Copy:
    def __init__(self, esri, bucket, progress):
        self.esri, self.bucket, self.progress = esri, bucket, progress
        self.pool = ThreadPoolExecutor(CONNECTIONS)
        self.tags = {}     # Esri bundle of 128 x 128 tiles to {service: ETag}
        self.lock = threading.Lock()
        self.stored = 0

    def fetch(self, z, row, col, want):
        """Return {(service, tile): bytes or None} for one pack.

        Esri stores tiles in bundles of 128 x 128 and the ETag is that of the bundle. Services with
        the same ETag have the same tiles there, so one request answers for all of them.
        """
        tags = self.tags.setdefault((z, row >> 4, col >> 4), {})
        answers = {}

        def ask(jobs):
            futures = {self.pool.submit(self.esri.get, s, z, row * 8 + t // 8, col * 8 + t % 8): (s, t)
                       for s, t in jobs}
            for future in as_completed(futures):
                s, t = futures[future]
                tag, data = future.result()
                if data is None:
                    tag = tags.get(s, s)
                else:
                    if tags.setdefault(s, tag) != tag:
                        raise Retry('Esri replaced a bundle during the copy')
                require(answers.setdefault((tag, t), data) == data, 'Equal ETags with different tiles')

        # A missing tile has no ETag, so ask on until each service has shown one.
        for first, last in (0, 1), (1, 4), (4, 64):
            ask([(s, t) for s, tiles in want.items() if s not in tags for t in tiles[first:last]])
        jobs, repeat = {}, []
        for s, tiles in want.items():
            for t in tiles:
                key = tags.get(s, s), t
                if key in answers:
                    continue
                if key not in jobs:
                    jobs[key] = s, t
                elif random.random() < 0.002:
                    repeat.append((s, t))   # keep testing that equal ETags mean equal tiles
        ask(list(jobs.values()) + repeat)
        found = {}
        for s, tiles in want.items():
            for t in tiles:
                key = tags.get(s, s), t
                found[s, t] = answers[key if key in answers else (s, t)]
        return found

    def copy(self, z, row, col, want):
        """Download one pack, upload it and record it."""
        tiles = {}
        for t in range(64):
            bits = want.get((row * 8 + t // 8, col * 8 + t % 8), 0)
            for s in range(len(SERVICES)):
                if bits >> s & 1:
                    tiles.setdefault(s, []).append(t)
        codes = [SKIPPED] * (64 * len(SERVICES))
        images = {}   # original bytes to code, so identical images are stored once
        for (s, t), data in sorted(self.fetch(z, row, col, tiles).items(), key=lambda a: a[0]):
            if data is None:
                code = ABSENT
            elif data in images:
                code = images[data]
            else:
                code = BLANK.get(hashlib.sha256(data).hexdigest()[:16])
                if code is None:
                    code = images[data] = IMAGE + len(images)
            codes[t * len(SERVICES) + s] = code
        info = 0, None
        if images:
            data = pack(codes, images)
            with self.lock:
                require(self.stored + len(data) <= STORAGE, 'The next pack would exceed US$4 per month')
                self.stored += len(data)
            info = self.bucket.put(pack_name(z, row, col), data)
        self.progress.add(z, row, col, codes, len(images), info)

    def level(self, z):
        want = wanted(self.progress, z)
        packs = {(r >> 3, c >> 3) for r, c in want}
        todo = sorted(packs - self.progress.done(z), key=lambda p: distance(z, *p))
        print(f'Level {z}: {len(packs)} packs, {len(todo)} to do', flush=True)
        shown, count = time.monotonic(), self.esri.pace.requests
        with ThreadPoolExecutor(PACKS) as pool:
            futures = [pool.submit(self.copy, z, *p, want) for p in todo]
            try:
                for n, future in enumerate(as_completed(futures), 1):
                    future.result()
                    now = time.monotonic()
                    if now - shown > 60 or n == len(todo):
                        total = self.esri.pace.requests
                        print(f'Level {z}: {n}/{len(todo)} packs, {self.stored / GB:.2f} GB stored,'
                              f' {(total - count) / max(now - shown, 1):.0f} requests/s', flush=True)
                        shown, count = now, total
            except BaseException as error:
                self.esri.stopped = self.esri.stopped or error
                for future in futures:
                    future.cancel()
                raise
        verify(self.progress, z, want)
        if todo or z == LEVELS[-1]:   # a restart must not shorten the list
            data = encode(dict(levels=list(range(z + 1))))
            self.bucket.retry(lambda b2: b2.put(COMPLETE, data, hashlib.sha1(data).hexdigest()))

    def run(self):
        stored = self.bucket.list()
        self.stored = sum(size for size, _ in stored.values())
        for name, info in self.progress.objects().items():
            require(stored.get(name) == info, f'{name} is missing or changed in B2')
        put_sheets(self.bucket, stored)
        for z in LEVELS:
            self.level(z)


# Kadaster's sheet index, most detailed series first, with the levels that show each series.
METADATA = ('https://services.arcgis.com/nSZVuSZjHpEZZbRo/arcgis/rest/services/'
            'Topotijdreis_metadata/FeatureServer')
SERIES = [('top25_', 9, 11), ('bonnebladen', 9, 11), ('top50', 7, 8), ('tmk50', 7, 11),
          ('tmk1850', 7, 11), ('nettekeningen', 7, 11), ('tranchot', 7, 11), ('krayenhoff', 7, 11),
          ('top250', 5, 6), ('wegenkaart', 5, 6), ('esso', 5, 6), ('top200', 5, 6),
          ('gemeentekaart', 0, 4), ('herziening', 0, 6), ('nieuwe', 0, 6), ('algemenekaart', 0, 6),
          ('postroute', 0, 6)]


def sheet(feature, zoom):
    """One sheet with its editions, or None if Topotijdreis never shows it."""
    a = feature['attributes']
    years = [int(k[1:]) for k, v in a.items() if k[0] == 'F' and k[1:].isdigit() and v]
    if not years:
        return None
    editions = [int(y) for y in (a.get('beschikbare_uitgaven') or '').split(',') if y.strip().isdigit()]
    return dict(series=a['kaartserie_naam'], sheet=a['identificatie'], name=a['naam'],
                editions=sorted(editions), period=(a.get('uitgave_extra') or '').strip(), zoom=zoom,
                rings=feature['geometry']['rings'], **{'from': min(years), 'through': max(years)})


def sheets():
    def get(path, **query):
        with request(f'{METADATA}{path}?' + urlencode(dict(query, f='json')), service='Esri') as r:
            return json.loads(r.read())
    layers, found = get('')['layers'], []
    for prefix, first, last in SERIES:
        matches = [layer for layer in layers if layer['name'].startswith(prefix)]
        require(matches, f'No sheet index for {prefix}')
        for layer in matches:
            page = get(f"/{layer['id']}/query", where='1=1', outFields='*', outSR=28992,
                       geometryPrecision=0, maxAllowableOffset=5)
            require(not page.get('exceededTransferLimit'), 'Incomplete sheet index')
            found += [sheet(f, [first, last]) for f in page['features']]
    return [item for item in found if item]


def squares(index):
    """Cut the index into the squares of the level 8 packs, so a phone needs only one small file."""
    size, found = 8 * SIZE0 / 2 ** 8, {}
    for item in index:
        xs, ys = zip(*(point for ring in item['rings'] for point in ring))
        for row in range(int((Y0 - max(ys)) // size), int((Y0 - min(ys)) // size) + 1):
            for col in range(int((min(xs) - X0) // size), int((max(xs) - X0) // size) + 1):
                found.setdefault(f'{ROOT}sheets/{row}-{col}.json', []).append(item)
    return {name: gzip.compress(encode(dict(credit='Kadaster', sheets=items)), mtime=0)
            for name, items in found.items()}


def read_index(bucket, size):
    return json.loads(bucket.read(ROOT + 'sheets.json', 0, size - 1))['sheets']


def put_sheets(bucket, stored):
    """Store the sheet index, whole and per square. Browsers unpack the squares themselves."""
    if ROOT + 'sheets.json' in stored:
        index = read_index(bucket, stored[ROOT + 'sheets.json'][0])
    else:
        index = sheets()
        bucket.put(ROOT + 'sheets.json', encode(dict(credit='Kadaster', sheets=index)))
    headers = {'Content-Type': 'application/json', 'X-Bz-Info-b2-content-encoding': 'gzip'}
    with ThreadPoolExecutor(PACKS) as pool:
        jobs = [pool.submit(bucket.put, name, data, **headers)
                for name, data in squares(index).items() if name not in stored]
    for job in jobs:
        job.result()


def inside(rings):
    """A point inside a sheet: the middle of the widest crossing of a line through its centre."""
    ys = [y for ring in rings for _, y in ring]
    y = (min(ys) + max(ys)) / 2 + 0.5
    xs = sorted(x1 + (y - y1) * (x2 - x1) / (y2 - y1) for ring in rings
                for (x1, y1), (x2, y2) in zip(ring, ring[1:]) if (y1 > y) != (y2 > y))
    left, right = max(zip(xs[::2], xs[1::2]), key=lambda pair: pair[1] - pair[0])
    return (left + right) / 2, y


def uncovered(index, z, tables):
    """Sheets of this level without an image at their middle, per service that should show them."""
    size, years = SIZE0 / 2 ** z, [int(name[:4]) for name in SERVICES]
    for item in index:
        if item['zoom'][0] <= z <= item['zoom'][1]:
            x, y = inside(item['rings'])
            row, col = int((Y0 - y) // size), int((x - X0) // size)
            codes = tables.get((row >> 3, col >> 3))
            for s, year in enumerate(years):
                if item['from'] <= year <= item['through']:
                    code = codes[(row % 8 * 8 + col % 8) * len(SERVICES) + s] if codes else SKIPPED
                    if code < IMAGE:
                        yield item['series'], item['sheet'], SERVICES[s], z, row, col, code


def check(esri, bucket, progress, samples=1000):
    """Compare the whole archive with the lookup tables, and samples of it with Esri."""
    stored, objects = bucket.list(ROOT), progress.objects()
    index = read_index(bucket, stored[ROOT + 'sheets.json'][0])
    expected = objects.keys() | squares(index).keys() | {ROOT + 'sheets.json'}
    require(stored.keys() - {ROOT + 'manifest.json'} == expected
            and all(stored[name] == info for name, info in objects.items()), 'B2 differs from the tables')
    counts, copied, skipped, gaps = [], [], [], []
    for z in LEVELS:
        want = wanted(progress, z)
        verify(progress, z, want)
        for _ in range(samples):   # anywhere from the North Sea to Germany
            s, row, col = random.randrange(len(SERVICES)), *(
                int(random.uniform(low, high) / SIZE0 * 2 ** z)
                for low, high in ((Y0 - 903402, Y0 - 62693), (-285402 - X0, 555306 - X0)))
            if not want.get((row, col), 0) >> s & 1:
                skipped.append((s, z, row, col))
        total, tables = [Counter() for _ in SERVICES], {}
        for row, col, codes in progress.level(z):
            tables[row, col] = codes
            for i, code in enumerate(codes):
                total[i % len(SERVICES)][min(code, IMAGE)] += 1
            for i in random.sample(range(len(codes)), 40):
                t, s = divmod(i, len(SERVICES))
                place = s, z, row * 8 + t // 8, col * 8 + t % 8
                if codes[i] >= IMAGE:
                    copied.append((place, codes[i] - IMAGE))
                elif codes[i] == SKIPPED:
                    skipped.append(place)
        gaps += uncovered(index, z, tables)
        counts.append([[c[code] for code in range(IMAGE + 1)] for c in total])
        print(f'Level {z}: {sum(c[IMAGE] for c in total)} addresses with an image', flush=True)

    def same(item):
        (s, z, row, col), image = item
        name = pack_name(z, row >> 3, col >> 3)
        _, offsets = unpack(bucket.read(name, 0, 2 ** 17))
        return bucket.read(name, offsets[image], offsets[image + 1] - 1) == esri.get(s, z, row, col)[1]

    def blank(place):
        data = esri.get(*place)[1]
        return data is None or hashlib.sha256(data).hexdigest()[:16] in BLANK
    with ThreadPoolExecutor(16) as pool:
        good = list(pool.map(same, random.sample(copied, min(samples, len(copied)))))
        places = random.sample(skipped, min(10 * samples, len(skipped)))
        places += [(SERVICES.index(name), *place) for _, _, name, *place, code in gaps if code == SKIPPED]
        empty = list(pool.map(blank, places))
    print(f'{sum(good)} of {len(good)} sampled images equal Esri. '
          f'{sum(empty)} of {len(empty)} checked skipped tiles are blank.', flush=True)
    print(f'{len(gaps)} times a sheet has no image at its middle, most often '
          f'{Counter(gap[:2] for gap in gaps).most_common(20)}', flush=True)
    require(all(good), 'A stored image differs from Esri')
    require(all(empty), f'Skipped maps at {[p for p, ok in zip(places, empty) if not ok][:20]}')
    bucket.put(ROOT + 'manifest.json', encode(dict(
        services=SERVICES, counts=counts, packs=len(objects), gaps=gaps,
        count_order=['absent', 'skipped', 'transparent', 'white', 'image'])))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='verify the finished copy')
    args = parser.parse_args()
    os.umask(0o077)
    folder = HOME / 'tijdreis'
    folder.mkdir(exist_ok=True)
    with (folder / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        esri, bucket, progress = Esri(), Bucket(), Progress(folder / 'progress.db')
        if args.check:
            check(esri, bucket, progress)
        else:
            Copy(esri, bucket, progress).run()


if __name__ == '__main__':
    try:
        main()
    except Retry as e:
        sys.exit(str(e))
    except Exception as e:
        # Other exception texts can include private URLs, headers or input data.
        print(e if isinstance(e, Stop) else f'Copy stopped: {type(e).__name__}', file=sys.stderr)
        sys.exit(2)   # systemd must not restart this one
