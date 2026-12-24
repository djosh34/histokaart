"""Copy every Topotijdreis map tile, all years and zoom levels, into the private bucket."""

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

from archive import GB, HOME, Stop, encode, request, require
from bucket import Bucket, Retry, facts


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
LEFTOVERS = {ROOT + 'probe-that-cannot-succeed', ROOT + 'speedtest'}   # 1 byte each, no key can delete them
ABSENT, SKIPPED, IMAGE = 0, 1, 4   # codes from IMAGE up are images in the pack
BLANK = {
    '2979eae997e34b04': 2,   # fully transparent PNG
    '5c7e1c25fde178d9': 3,   # plain white JPEG
}

JSON = {'Content-Type': 'application/json'}

SPEEDS = 300, 600, 1000   # requests per second to Esri. All three worked, 1000 is the owner's maximum.
CONNECTIONS = 400   # enough for that rate at 0.4 s per request
PACKS = 6           # packs downloading or uploading at the same time
# 460 GB cost €4.97 for 31 days with VAT, at €0.000012 per GB per hour without, the price from 2027 on.
# The 116.5 GB in the US bucket cost at most €1.01 more. The owner's limit for both is €6.
STORAGE = 460 * GB


def services():
    names, year = [], 1815
    while year <= 2026:
        last = SHARED.get(year, year)
        names.append(str(year) if last == year else f'{year}_{last}')
        year = last + 1
    return names


SERVICES = services()


class Pace:
    """One shared request rate. When Esri asks us to slow down it halves, then recovers to a lower speed."""

    def __init__(self):
        self.lock = threading.Lock()
        self.speeds = list(SPEEDS)
        self.rate = self.speeds[-1]
        self.next = self.slowed = self.lowered = self.resume = 0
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
                    self.rate = min(self.speeds[-1], self.rate + 0.005)
                    self.requests += 1
                    return

    def slower(self, pause, throttled=True):
        with self.lock:
            now = time.monotonic()
            self.resume = max(self.resume, now + pause)
            if throttled and now - self.lowered > 30:   # once per burst of refusals
                self.lowered = now
                if len(self.speeds) > 1:
                    self.speeds.pop()   # back to the last speed that worked
                print(f'Esri throttles: at most {self.speeds[-1]} requests/s from now on', flush=True)
            if now - self.slowed > 30:   # one halving per burst
                self.rate, self.slowed = max(self.rate / 2, 2), now
                print(f"Esri {'throttles' if throttled else 'fails'}: "
                      f'{self.rate:.0f} requests/s after {pause} s', flush=True)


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
            # One failed tile also slows down, but only a real throttle lowers the maximum.
            self.pace.slower(int(wait) if wait.isdigit() else min(5 * 2 ** attempt, 300),
                             throttled=response.status in (429, 503))
        raise Retry(f'Esri does not answer for {name}/{z}/{row}/{col}')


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


def is_map(data):
    return data is not None and hashlib.sha256(data).hexdigest()[:16] not in BLANK


def code_for(data, images):
    """The code of a tile. A new image goes to the end of the pack's images, bytes to code."""
    if data is None:
        return ABSENT
    if data not in images:
        blank = BLANK.get(hashlib.sha256(data).hexdigest()[:16])
        if blank:
            return blank
        images[data] = IMAGE + len(images)
    return images[data]


def unpack(data):
    """Return the codes and offsets from the first bytes of a pack."""
    magic, count, images = struct.unpack_from('<4sII', data)
    require(magic == b'HKT1', 'Not a tile pack')
    codes = struct.unpack_from(f'<{64 * count}H', data, 12)
    return codes, struct.unpack_from(f'<{images + 1}I', data, 12 + 128 * count)


class Progress:
    """The finished packs. Only their lookup tables stay on this device."""

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        # Someone reading the file blocks a write. Wait for that instead of stopping the copy.
        self.db = sqlite3.connect(path, check_same_thread=False, timeout=600)
        self.db.execute('CREATE TABLE IF NOT EXISTS packs (z, row, col, codes, images, size, md5,'
                        ' PRIMARY KEY (z, row, col))')

    def add(self, z, row, col, codes, images, info):
        table = zlib.compress(array('H', codes).tobytes())
        with self.lock, self.db:
            self.db.execute('REPLACE INTO packs VALUES (?,?,?,?,?,?,?)',
                            (z, row, col, table, images, *info))

    def level(self, z):
        with self.lock:
            rows = self.db.execute('SELECT row, col, codes FROM packs WHERE z=?', (z,)).fetchall()
        for row, col, table in rows:
            yield row, col, array('H', zlib.decompress(table))

    def codes(self, z, row, col):
        """A pack's table, number of images, size and MD5. Without a record nothing is requested yet."""
        with self.lock:
            found = self.db.execute('SELECT codes, images, size, md5 FROM packs WHERE z=? AND row=? AND col=?',
                                    (z, row, col)).fetchone()
        return (array('H', zlib.decompress(found[0])), *found[1:]) if found else (
            array('H', [SKIPPED] * (64 * len(SERVICES))), 0, 0, None)

    def done(self, z):
        with self.lock:
            return set(self.db.execute('SELECT row, col FROM packs WHERE z=?', (z,)))

    def objects(self):
        with self.lock:
            rows = self.db.execute('SELECT z, row, col, size, md5 FROM packs WHERE images>0').fetchall()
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


def unasked(progress, z, want):
    """Wanted tiles that were never requested: pack row and column, tile and service."""
    rest = dict(want)
    for row, col, codes in progress.level(z):
        for t in range(64):
            bits, part = rest.pop((row * 8 + t // 8, col * 8 + t % 8), 0), codes[t * len(SERVICES):][:len(SERVICES)]
            if bits and SKIPPED in part:
                yield from ((row, col, t, s) for s, code in enumerate(part) if bits >> s & 1 and code == SKIPPED)
    for (row, col), bits in rest.items():
        yield from ((row >> 3, col >> 3, row % 8 * 8 + col % 8, s) for s in range(len(SERVICES)) if bits >> s & 1)


def verify(progress, z, want):
    """Stop if a level lacks packs or tiles that the current rule wants."""
    missing = {(r >> 3, c >> 3) for r, c in want} - progress.done(z)
    require(not missing, f'Level {z} misses {len(missing)} packs')
    for row, col, _, _ in unasked(progress, z, want):
        raise Stop(f'{pack_name(z, row, col)} lacks tiles that it should have')


def finished(z):
    return encode(dict(levels=list(range(z + 1))))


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
        self.found = {}   # what the bucket held at the start

    def fetch(self, z, row, col, want):
        """Return {(service, tile): bytes or None} for one pack.

        Esri stores tiles in bundles of 128 x 128 and the ETag is that of the bundle. Services with
        the same ETag have the same tiles there, so one request answers for all of them.
        """
        tags = self.tags.setdefault((z, row >> 4, col >> 4), {})
        answers, asked = {}, {}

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
                key = tag, t
                asked[key] = s, t
                if answers.get(key) is None:
                    answers[key] = data   # a map wins from a 404
                else:
                    require(data in (None, answers[key]), 'Equal ETags with different tiles')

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
        # Esri sometimes answers 404 for a tile it has, so ask those again.
        ask([asked[key] for key, data in answers.items() if data is None])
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
            codes[t * len(SERVICES) + s] = code_for(data, images)
        name, info = pack_name(z, row, col), (0, None)
        if images:
            data = pack(codes, images)
            info = facts(data)
        # A pack from just before a stop can be there without a record. Phones may have read it.
        require(self.found.get(name, info) == info, f'{name} already exists with other content')
        if images and name not in self.found:
            with self.lock:
                require(self.stored + len(data) <= STORAGE, 'The next pack would exceed €6 per month')
                self.stored += len(data)
            self.bucket.put(name, data)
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
            self.bucket.put(COMPLETE, finished(z), **JSON)

    def run(self):
        stored = self.found = self.bucket.list()
        self.stored = sum(size for size, _ in stored.values())
        for name, info in self.progress.objects().items():
            require(stored.get(name) == info, f'{name} is missing or changed in the bucket')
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
        bucket.put(ROOT + 'sheets.json', encode(dict(credit='Kadaster', sheets=index)), **JSON)
    with ThreadPoolExecutor(PACKS) as pool:
        jobs = [pool.submit(bucket.put, name, data, **JSON, **{'Content-Encoding': 'gzip'})
                for name, data in squares(index).items() if stored.get(name) != facts(data)]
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


def repair(esri, bucket, progress, places):
    """Ask Esri again for tiles that a pack lacks, and replace the packs of those that exist.

    A place is [level, row, column, service], as --check writes them. Images keep their codes, new ones
    follow after them. A map that turns up can make tiles below it wanted, so go down level by level.
    """
    lacking, replaced, stored = {}, [], bucket.list()
    for z, row, col, service in places:
        tile = row % 8 * 8 + col % 8, SERVICES.index(service)
        lacking.setdefault(z, {}).setdefault((row >> 3, col >> 3), set()).add(tile)
    with ThreadPoolExecutor(CONNECTIONS) as pool:
        for z in LEVELS:
            packs = lacking.get(z, {})
            if lacking and z > min(lacking):   # also when an earlier run already replaced the pack above
                for row, col, t, s in unasked(progress, z, wanted(progress, z)):
                    packs.setdefault((row, col), set()).add((t, s))
            for (row, col), tiles in sorted(packs.items()):
                name, images = pack_name(z, row, col), {}
                old, count, *recorded = progress.codes(z, row, col)
                codes = array('H', old)
                require(not count or name in stored, f'{name} is missing from the bucket')
                if name in stored:
                    # After a stop between upload and record, the pack in the bucket is the newer one. Without
                    # what was added to it, it must still be the recorded pack, byte for byte.
                    data = bucket.call('GET', name)[1]
                    table, offsets = unpack(data)
                    codes = array('H', table)
                    images = {data[a:b]: IMAGE + i for i, (a, b) in enumerate(zip(offsets, offsets[1:]))}
                    require(stored[name] == facts(data)
                            and all(a == b or b in (ABSENT, SKIPPED) for a, b in zip(codes, old))
                            and (not count or facts(pack(old, list(images)[:count])) == tuple(recorded)),
                            f'{name} is not as recorded')
                tiles = [(t, s) for t, s in sorted(tiles) if codes[t * len(SERVICES) + s] in (ABSENT, SKIPPED)]
                answers = pool.map(lambda ts: esri.get(ts[1], z, row * 8 + ts[0] // 8, col * 8 + ts[0] % 8), tiles)
                for (t, s), (_, data) in zip(tiles, answers):
                    if is_map(data) or codes[t * len(SERVICES) + s] == SKIPPED:   # a blank tile is no map either
                        codes[t * len(SERVICES) + s] = code_for(data, images)
                if codes == old:
                    continue
                info = 0, None
                if images:
                    data = pack(codes, images)
                    info = facts(data)
                    if stored.get(name) != info:
                        size = sum(size for size, _ in {**stored, name: info}.values())
                        require(size <= STORAGE, 'This pack would exceed €6 per month')
                        stored[name] = bucket.put(name, data)
                    replaced.append(name)
                progress.add(z, row, col, codes, len(images), info)
                print(f'{name}: {len(images) - count} new images, {sum(a != b for a, b in zip(codes, old))} '
                      f'tiles changed', flush=True)
    print(f'{len(replaced)} packs replaced: {replaced}', flush=True)


def check(esri, bucket, progress, samples=1000):
    """Compare the whole archive with the lookup tables. Ask Esri for every missing tile and for samples."""
    everything, objects = bucket.list(), progress.objects()   # also checks every storage class
    stored = {name: info for name, info in everything.items() if name.startswith(ROOT)}
    index = read_index(bucket, stored[ROOT + 'sheets.json'][0])
    expected = {**objects, ROOT + 'sheets.json': stored[ROOT + 'sheets.json'], COMPLETE: facts(finished(LEVELS[-1])),
                **{name: facts(data) for name, data in squares(index).items()}}
    ignored = LEFTOVERS | {ROOT + 'manifest.json'}
    require({name: info for name, info in stored.items() if name not in ignored} == expected,
            'The bucket differs from the tables')
    print(f'{len(everything)} objects, {sum(size for size, _ in everything.values()) / GB:.2f} GB, all in one '
          f'data centre. Useless leftovers: {sorted(LEFTOVERS & stored.keys())}', flush=True)
    counts, copied, skipped, gaps, lost = [], [], [], [], []
    for z in LEVELS:
        want = wanted(progress, z)
        verify(progress, z, want)
        for _ in range(samples):   # anywhere from the North Sea to Germany
            s, row, col = random.randrange(len(SERVICES)), *(
                int(random.uniform(low, high) / SIZE0 * 2 ** z)
                for low, high in ((Y0 - 903402, Y0 - 62693), (-285402 - X0, 555306 - X0)))
            if not want.get((row, col), 0) >> s & 1:
                skipped.append((s, z, row, col))
        total, tables, absent = [Counter() for _ in SERVICES], {}, []
        for row, col, codes in progress.level(z):
            tables[row, col] = codes
            for i, code in enumerate(codes):
                total[i % len(SERVICES)][min(code, IMAGE)] += 1
                if code == ABSENT:
                    t, s = divmod(i, len(SERVICES))
                    absent.append((s, z, row * 8 + t // 8, col * 8 + t % 8))
            for i in random.sample(range(len(codes)), 40):
                t, s = divmod(i, len(SERVICES))
                place = s, z, row * 8 + t // 8, col * 8 + t % 8
                if codes[i] >= IMAGE:
                    copied.append((place, codes[i] - IMAGE))
                elif codes[i] == SKIPPED:
                    skipped.append(place)
        gaps += uncovered(index, z, tables)
        counts.append([[c[code] for code in range(IMAGE + 1)] for c in total])
        # A 404 during the copy can be a hiccup. It is a gap only when Esri says so again, now.
        with ThreadPoolExecutor(CONNECTIONS) as pool:
            for i in range(0, len(absent), 20000):
                part = absent[i:i + 20000]
                lost += [[z, row, col, SERVICES[s]] for (s, z, row, col), (_, data)
                         in zip(part, pool.map(lambda place: esri.get(*place), part)) if is_map(data)]
        print(f'Level {z}: {sum(c[IMAGE] for c in total)} addresses with an image. Asked Esri again for all '
              f'{len(absent)} missing tiles, {len(lost)} found up to this level', flush=True)

    def same(item):
        (s, z, row, col), image = item
        name = pack_name(z, row >> 3, col >> 3)
        _, offsets = unpack(bucket.read(name, 0, 2 ** 17))
        return bucket.read(name, offsets[image], offsets[image + 1] - 1) == esri.get(s, z, row, col)[1]

    def blank(place):
        return not is_map(esri.get(*place)[1])
    with ThreadPoolExecutor(16) as pool:
        good = list(pool.map(same, random.sample(copied, min(samples, len(copied)))))
        places = random.sample(skipped, min(10 * samples, len(skipped)))
        places += [(SERVICES.index(name), *place) for _, _, name, *place, code in gaps if code == SKIPPED]
        empty = list(pool.map(blank, places))
    print(f'{sum(good)} of {len(good)} sampled images equal Esri. '
          f'{sum(empty)} of {len(empty)} checked skipped tiles are blank.', flush=True)
    print(f'{len(gaps)} times a sheet has no image at its middle, most often '
          f'{Counter(gap[:2] for gap in gaps).most_common(20)}', flush=True)
    if lost:
        progress.path.with_name('missing.json').write_bytes(encode(lost))
        # First of all, because a missing tile can be the reason that maps below it were skipped.
        raise Stop(f'Esri has {len(lost)} maps that the archive lacks. They are in missing.json, for --repair')
    require(all(good), 'A stored image differs from Esri')
    require(all(empty), f'Skipped maps at {[p for p, ok in zip(places, empty) if not ok][:20]}')
    bucket.put(ROOT + 'manifest.json', encode(dict(
        services=SERVICES, counts=counts, packs=len(objects), gaps=gaps,
        count_order=['absent', 'skipped', 'transparent', 'white', 'image'])), **JSON)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='verify the finished copy')
    parser.add_argument('--repair', metavar='FILE', help='ask Esri again for the tiles in this file')
    args = parser.parse_args()
    os.umask(0o077)
    folder = HOME / 'tijdreis'
    folder.mkdir(exist_ok=True)
    with (folder / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        esri, bucket, progress = Esri(), Bucket(), Progress(folder / 'progress.db')
        if args.repair:
            repair(esri, bucket, progress, json.loads(open(args.repair).read()))
        elif args.check:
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
        print(e if isinstance(e, (Stop, sqlite3.Error)) else f'Copy stopped: {type(e).__name__}', file=sys.stderr)
        sys.exit(2)   # systemd must not restart this one
