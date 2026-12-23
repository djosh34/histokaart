"""Copy the national PDOK TOPRaster releases into the private source archive."""

import argparse
import base64
from contextlib import contextmanager
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET
import zipfile


GB = 10**9
BLOCK = 128 * 1024**2
ROOT = 'https://service.pdok.nl/kadaster/brt-topraster/atom/'
SCALES = (1000, 500, 250, 100, 50, 25)
YEARS = (2023, 2024, 2025, 2026)
PRIOR = 'sources/manifests/nl-overviews-v1.json'
PRIOR_HASH = 'f9f0672a5eb034e8e40c7a37aafe4acb2318a6e9d0e9a9f7f537c653c8f21945'
PREFIX = 'sources/sha256/'
HOME = Path.home() / '.local/share/histokaart'


class Stop(Exception):
    """Only fixed diagnostics and public counters may reach the console."""


def require(ok, message):
    if not ok:
        raise Stop(message)


@contextmanager
def request(url, data=None, headers=None, *, service='B2'):
    target = urlsplit(url)
    host = target.hostname or ''
    allowed = host.endswith('.backblazeb2.com')
    if service == 'upload':
        allowed |= host.endswith('.backblaze.com')
    if service == 'PDOK':
        allowed = host == 'service.pdok.nl'
    if service == 'Esri':
        allowed = host == 'services.arcgis.com'
    require(allowed and target.scheme == 'https' and target.netloc == host,
            'Unexpected HTTPS endpoint')
    # Never follow a redirect with credentials or print a remote error body.
    conn = http.client.HTTPSConnection(host, timeout=120)
    try:
        path = target.path + ('?' + target.query if target.query else '')
        conn.request('GET' if data is None else 'POST', path, data, headers or {})
        response = conn.getresponse()
        require(response.status in (200, 206), f'{service} HTTP {response.status}')
        yield response
    finally:
        conn.close()


def as_json(response):
    with response as r:
        return json.loads(r.read(8 * 1024**2))


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()


class B2:
    def __init__(self):
        path = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'histokaart-upload'
        key = json.loads(path.read_bytes())
        basic = base64.b64encode((key['keyID'] + ':' + key['applicationKey']).encode())
        auth = as_json(request('https://api.backblazeb2.com/b2api/v3/b2_authorize_account',
                               headers={'Authorization': 'Basic ' + basic.decode()}))
        api = auth['apiInfo']['storageApi']
        require(api['bucketName'] == key['bucket'] and api['bucketId']
                and not api['namePrefix'] and {'listFiles', 'readFiles', 'writeFiles'}
                <= set(api['capabilities']), 'Expected a single bucket upload key')
        self.bucket = api['bucketId']
        self.api = api['apiUrl'] + '/b2api/v3/'
        self.download = api['downloadUrl'] + '/file/' + key['bucket'] + '/'
        self.headers = {'Authorization': auth['authorizationToken']}
        buckets = self.call('b2_list_buckets', accountId=auth['accountId'])['buckets']
        require(len(buckets) == 1 and buckets[0]['bucketId'] == self.bucket
                and buckets[0]['bucketType'] == 'allPrivate', 'Expected a private bucket')
        self.login = time.monotonic()

    def call(self, operation, **args):
        return as_json(request(self.api + operation, encode(dict(bucketId=self.bucket, **args)),
                               {**self.headers, 'Content-Type': 'application/json'}))

    def inventory(self):
        # Single-part uploads only. Stop on any unaccounted versions or parts.
        require(not self.call('b2_list_unfinished_large_files')['files'], 'Unfinished B2 uploads')
        listing = self.call('b2_list_file_versions', maxFileCount=1000, prefix='sources/')
        files = listing['files']
        objects = {f['fileName']: (f['contentLength'], f['contentSha1']) for f in files}
        require(not listing['nextFileName'] and len(objects) == len(files)
                and all(f['action'] == 'upload' for f in files), 'Unexpected B2 versions')
        total = sum(size for size, _ in objects.values())
        print(f'B2: {len(objects)} versions, {total} bytes', flush=True)
        require(total <= 100 * GB, 'Storage limit')
        return objects

    def get(self, name, size):
        with request(self.download + name, headers=self.headers) as r:
            data = r.read(size + 1)
            require(len(data) == size, 'B2 read length mismatch')
            return data

    def put(self, name, data, sha1, **headers):
        dest = self.call('b2_get_upload_url')
        uploaded = as_json(request(dest['uploadUrl'], data, {
            'Authorization': dest['authorizationToken'], 'X-Bz-File-Name': name,
            'X-Bz-Content-Sha1': sha1, 'Content-Type': 'application/octet-stream', **headers,
        }, service='upload'))
        require(uploaded['fileName'] == name and uploaded['contentSha1'] == sha1
                and uploaded['contentLength'] == len(data), 'B2 upload mismatch')


def releases(scale, xml):
    links = ET.fromstring(xml).findall('.//{*}link[@type="application/zip"]')
    rows = []
    for link in links:
        stamp = link.attrib['time']
        year = int(stamp[:4])
        suffix = '' if year == max(YEARS) else f'-{year}'
        url = ROOT + f'downloads/top{scale}raster-geotiff-landsdekkend{suffix}.zip'
        size = int(link.attrib['length'])
        require(link.attrib['href'] == url and 0 < size <= 6 * GB, 'Unexpected PDOK package')
        rows.append(dict(scale=scale, year=year, published=stamp, url=url, size=size))
    require(sorted(r['year'] for r in rows) == list(YEARS), 'PDOK releases changed')
    return sorted(rows, key=lambda row: row['year'])


def catalog():
    rows = []
    for scale in SCALES:
        time.sleep(1)
        with request(ROOT + f'top{scale}raster.xml', service='PDOK') as r:
            rows.extend(releases(scale, r.read(4 * 1024**2)))
    size = sum(row['size'] for row in rows if row['scale'] != 250)
    require(size <= 60 * GB, 'PDOK batch exceeds 60 GB')
    print(f'PDOK: {len(rows)} packages, {size} bytes excluding TOP250', flush=True)
    return rows


def digest(stream):
    sha = hashlib.sha256()
    for block in iter(lambda: stream.read(1024**2), b''):
        sha.update(block)
    return sha.hexdigest()


def index(path):
    """Read ZIP members without extracting them. ZipFile also checks their CRCs."""
    sheets = []
    with zipfile.ZipFile(path) as z:
        require(sum(m.file_size for m in z.infolist()) <= 80 * GB, 'ZIP expansion limit')
        for member in z.infolist():
            with z.open(member) as f:
                sha = digest(f)
            # Product information can include a TIFF legend shared by several releases.
            name = member.filename.lower()
            if name.endswith(('.tif', '.tiff')) and '_produktinformatie/' not in name:
                sheets.append(dict(member=member.filename, sha256=sha, size=member.file_size,
                                   offset=member.header_offset))
    require(sheets, 'No GeoTIFFs in package')
    return sheets


class Archive:
    def __init__(self, folder, b2):
        self.folder = folder
        self.file = folder / 'progress.json'
        self.b2 = b2
        self.objects = b2.inventory()
        if self.file.exists():
            self.state = json.loads(self.file.read_bytes())
        else:
            require(len(self.objects) == 7, 'Missing progress for existing B2 copy')
            self.state = dict(pdok=0, read=0, verified={}, packages=[])
        for name, info in self.state['verified'].items():
            require(self.objects.get(name) == tuple(info), 'Verified B2 object changed')

    def save(self):
        temp = self.file.with_suffix('.tmp')
        with temp.open('wb') as f:
            f.write(encode(self.state))
            f.flush()
            os.fsync(f.fileno())
        temp.replace(self.file)

    def reserve(self, kind, size):
        # Reserve even failed requests. Never reset on process or month boundaries.
        cap = {'pdok': 60, 'read': 100}[kind] * GB
        require(0 < size <= cap - self.state[kind], f'{kind} traffic limit')
        self.state[kind] += size
        self.save()

    def verify(self, name, sha):
        info = self.objects[name]
        if name != PRIOR and name in self.state['verified']:
            return
        self.reserve('read', info[0])
        data = self.b2.get(name, info[0])
        require(hashlib.sha256(data).hexdigest() == sha, 'B2 SHA-256 mismatch')
        self.state['verified'][name] = info
        self.save()
        return data

    def baseline(self, rows):
        saved = HOME / 'topotijdreis/sources/pdok-top250.xml'
        require(releases(250, saved.read_bytes()) == [r for r in rows if r['scale'] == 250],
                'TOP250 feed changed since the initial copy')
        require(self.objects[PRIOR][0] == 23652, 'Unexpected initial manifest')
        prior = json.loads(self.verify(PRIOR, PRIOR_HASH))
        for item in prior['maps']:
            name = PREFIX + item['sha256']
            require(self.objects[name][0] == int(item['bytes']), 'Initial source mismatch')
            self.verify(name, item['sha256'])
        self.sheets = {s['sha256'] for s in prior['sheets']}
        for row in rows:
            if row['scale'] == 250:
                path = HOME / 'topotijdreis/pdok' / f"{row['year']}-TOP250-Nederland.zip"
                with path.open('rb') as f:
                    sha = digest(f)
                require(path.stat().st_size == row['size'] and PREFIX + sha in self.state['verified'],
                        'TOP250 inventory mismatch')
                row.update(sha256=sha, parts=[sha])
        print('Verified prior manifest and six sources', flush=True)

    def store(self, data, name=None):
        sha = hashlib.sha256(data).hexdigest()
        name = name or PREFIX + sha
        info = (len(data), hashlib.sha1(data).hexdigest())
        if name not in self.objects:
            require(sum(n for n, _ in self.objects.values()) + len(data) <= 100 * GB,
                    'Storage limit')
            require(self.state['read'] + len(data) <= 100 * GB, 'Read-back limit')
            self.b2.put(name, data, info[1])
            self.objects[name] = info
        require(self.objects[name] == info, 'B2 object conflict')
        self.verify(name, sha)
        return sha

    def stage(self, row, path):
        size = row['size']
        partial = self.folder / 'incomplete'
        pending = self.state.get('pending')
        if pending:
            require(pending['source'] == row, 'Staged package no longer matches feed')
            if 'sha256' in pending:
                if not path.exists():
                    partial.rename(path)
                with path.open('rb') as f:
                    require(digest(f) == pending['sha256'], 'Staged ZIP changed')
                return pending['sha256']
        else:
            require(not path.exists() and not partial.exists(), 'Untracked scratch file')
            self.state['pending'] = dict(source=row)
        self.reserve('pdok', size)
        time.sleep(1)
        sha = hashlib.sha256()
        with request(row['url'], service='PDOK') as r, partial.open('wb') as f:
            require(int(r.getheader('Content-Length')) == size, 'PDOK length mismatch')
            while f.tell() < size:
                data = r.read(min(1024**2, size - f.tell()))
                require(data, 'Short PDOK download')
                f.write(data)
                sha.update(data)
            f.flush()
            os.fsync(f.fileno())
        self.state['pending']['sha256'] = sha.hexdigest()
        self.save()
        partial.rename(path)
        return sha.hexdigest()

    def copy(self, row):
        label = f"TOP{row['scale']} {row['year']}"
        path = self.folder / (label + '.zip')
        done = self.state['packages']
        for package in done:
            if package['url'] == row['url']:
                require(row.items() <= package.items(), 'PDOK catalog changed')
                self.sheets.update(s['sha256'] for s in package['sheets'])
                if path.exists():
                    with path.open('rb') as f:
                        require(digest(f) == package['sha256'], 'Unexpected staged file')
                    path.unlink()
                return
        print(f"Staging {label}: {row['size']} bytes", flush=True)
        expected = self.stage(row, path)
        sheets = index(path)
        hashes = {s['sha256'] for s in sheets}
        require(len(hashes) == len(sheets) and hashes.isdisjoint(self.sheets),
                'Repeated sheet: check before storing this ZIP')
        self.sheets.update(hashes)
        parts = []
        sha = hashlib.sha256()
        with path.open('rb') as f:
            for block in iter(lambda: f.read(BLOCK), b''):
                if time.monotonic() - self.b2.login > 12 * 3600:
                    self.b2 = B2()
                sha.update(block)
                parts.append(self.store(block))
                print(f'{label}: verified {f.tell()} bytes', flush=True)
        require(sha.hexdigest() == expected, 'Staged ZIP changed during upload')
        package = dict(row, sha256=expected, parts=parts, sheets=sheets)
        done.append(package)
        del self.state['pending']
        self.save()
        path.unlink()
        print(f'{label}: {len(sheets)} sheets, scratch removed', flush=True)

    def run(self, rows, check):
        self.baseline(rows)
        todo = [row for row in rows if row['scale'] != 250]
        done = self.state['packages']
        require(len(done) <= len(todo) and all(row.items() <= package.items()
                for row, package in zip(todo, done)), 'PDOK catalog changed')
        size = sum(row['size'] for row in todo[len(done):])
        pending = self.state.get('pending', {})
        staged = pending['source']['size'] if 'sha256' in pending else 0
        require(self.state['pdok'] + size - staged <= 60 * GB, 'PDOK reservation limit')
        require(self.state['read'] + size + 10**7 <= 100 * GB, 'B2 traffic reservation limit')
        require(sum(n for n, _ in self.objects.values()) + size + 10**7 <= 100 * GB,
                'B2 storage reservation limit')
        if check:
            return
        for row in todo:
            self.copy(row)
        packages = self.state['packages'] + [r for r in rows if r['scale'] == 250]
        manifest = encode(dict(packages=packages, prior=PRIOR, prior_sha256=PRIOR_HASH,
                               credit='CC-BY Kadaster, year of each package',
                               license='https://creativecommons.org/licenses/by/4.0/',
                               crs='EPSG:28992', part_prefix=PREFIX, part_bytes=BLOCK))
        sha = self.store(manifest, 'sources/manifests/nl-topraster-2023-2026-v1.json')
        require(B2().inventory() == self.objects and self.objects.keys() == self.state['verified'].keys(),
                'Final B2 inventory mismatch')
        print(f"Manifest SHA-256 {sha}; reserved PDOK {self.state['pdok']}, B2 {self.state['read']}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--copy', action='store_true', help='transfer after preflight')
    args = parser.parse_args()
    os.umask(0o077)
    folder = HOME / 'pdok-2023-2026'
    folder.mkdir(exist_ok=True)
    with (folder / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        rows = catalog()
        Archive(folder, B2()).run(rows, not args.copy)


if __name__ == '__main__':
    try:
        main()
    except Stop as e:
        sys.exit(str(e))
    except Exception as e:
        # Even exception text can include private URLs, headers or input data.
        sys.exit(f'Archive stopped: {type(e).__name__}')
