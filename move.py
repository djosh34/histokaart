"""Bring everything in the US bucket to Amsterdam. Run once, or again to continue."""

import base64
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, as_completed
import fcntl
import hashlib
import http.client
import json
import os
from pathlib import Path
import random
import sqlite3
import sys
import threading
import time

from archive import GB, HOME, Stop, as_json, encode, request, require
from bucket import CLASS, Bucket, signed


COMPLETE = 'tiles/v1/complete.json'
WORKERS = 32
PIECE = 2 ** 20


class Source:
    """The US bucket, with the read-only key."""

    def __init__(self):
        key = json.loads((Path(os.environ['CREDENTIALS_DIRECTORY']) / 'histokaart-read').read_bytes())
        basic = base64.b64encode((key['keyID'] + ':' + key['applicationKey']).encode()).decode()
        auth = as_json(request('https://api.backblazeb2.com/b2api/v3/b2_authorize_account',
                               headers={'Authorization': 'Basic ' + basic}))
        api = auth['apiInfo']['storageApi']
        self.headers = {'Authorization': auth['authorizationToken']}
        self.api, self.bucket = api['apiUrl'] + '/b2api/v3/', api['bucketId']
        self.files = api['downloadUrl'] + '/file/' + key['bucket'] + '/'

    def list(self):
        """The newest version of every object."""
        found, start = OrderedDict(), {}
        while True:
            page = as_json(request(self.api + 'b2_list_file_versions', encode(dict(
                bucketId=self.bucket, maxFileCount=1000, **start)), self.headers))
            for f in page['files']:
                require(f['action'] == 'upload', 'Unexpected version in the US bucket')
                found.setdefault(f['fileName'], f)
            if not page['nextFileName']:
                return found
            start = dict(startFileName=page['nextFileName'], startFileId=page['nextFileId'])


def transfer(source, target, f):
    """Pass one object on in small pieces, so the memory use stays low. Return its size and MD5."""
    headers = {'Content-Type': f['contentType'], 'x-amz-storage-class': CLASS,
               'Content-Length': str(f['contentLength'])}
    if 'b2-content-encoding' in f['fileInfo']:
        headers['Content-Encoding'] = f['fileInfo']['b2-content-encoding']
    path = f"/{target.key['bucket']}/{f['fileName']}"
    for attempt in range(8):
        sha1, md5 = hashlib.sha1(), hashlib.md5()

        def pieces(response):
            while piece := response.read(PIECE):
                sha1.update(piece)
                md5.update(piece)
                yield piece
        conn = http.client.HTTPSConnection(target.host, timeout=120)
        try:
            with request(source.files + f['fileName'], headers=source.headers) as response:
                conn.request('PUT', path, pieces(response), signed(
                    target.key, 'PUT', path, '', headers, 'UNSIGNED-PAYLOAD', time.gmtime()))
                reply = conn.getresponse()
                reply.read()
            require(reply.status == 200, f'Scaleway HTTP {reply.status}')
            require(sha1.hexdigest() == f['contentSha1'], 'wrong SHA-1 from the US')
            require(reply.getheader('ETag') == f'"{md5.hexdigest()}"', 'wrong MD5 in Amsterdam')
            return f['contentLength'], md5.hexdigest()
        except (Stop, OSError, http.client.HTTPException) as error:
            print(f'Move retry after {error if isinstance(error, Stop) else type(error).__name__}', flush=True)
            time.sleep(2 ** attempt)   # the next attempt replaces whatever arrived
        finally:
            conn.close()
    raise Stop(f"Cannot move {f['fileName']}")


def main():
    folder = HOME / 'tijdreis'
    with (folder / 'lock').open('a') as lock:   # never next to the tile copier
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        db = sqlite3.connect(folder / 'progress.db', check_same_thread=False)
        db.execute('CREATE TABLE IF NOT EXISTS moved (name PRIMARY KEY, sha1, size, md5)')
        source, target, guard = Source(), Bucket(), threading.Lock()
        files = source.list()
        done = {(name, sha1) for name, sha1 in db.execute('SELECT name, sha1 FROM moved')}

        def move(f):
            size, md5 = transfer(source, target, f)
            with guard, db:
                db.execute('REPLACE INTO moved VALUES (?,?,?,?)', (f['fileName'], f['contentSha1'], size, md5))
            return size

        todo = [f for name, f in files.items() if name != COMPLETE and (name, f['contentSha1']) not in done]
        random.shuffle(todo)   # mix large and small objects, to spread the memory use
        total, start, shown = 0, time.monotonic(), 0
        print(f"{len(todo)} of {len(files)} objects to move, "
              f"{sum(f['contentLength'] for f in todo) / GB:.1f} GB", flush=True)
        with ThreadPoolExecutor(WORKERS) as pool:
            jobs = [pool.submit(move, f) for f in todo]
            try:
                for n, job in enumerate(as_completed(jobs), 1):
                    total += job.result()
                    took = time.monotonic() - start
                    if took - shown > 20 or n == len(todo):
                        shown = took
                        print(f'{n}/{len(todo)} objects, {total / GB:.1f} GB, {total / took / 1e6:.0f} MB/s', flush=True)
            except BaseException:
                for job in jobs:
                    job.cancel()
                raise

        def compare(names):
            stored = target.list()   # also checks the storage class of every object
            moved = {name: (size, md5) for name, size, md5 in db.execute('SELECT name, size, md5 FROM moved')}
            for name in names:
                require(moved[name][0] == files[name]['contentLength'] and stored.get(name) == moved[name],
                        f'{name} differs in Amsterdam')
            return stored
        compare(files.keys() - {COMPLETE})
        move(files[COMPLETE])   # last, so a reader never sees a level that is not there yet
        stored = compare(files)
        if 'sha1' in [column[1] for column in db.execute('PRAGMA table_info(packs)')]:
            with db:   # from here on the tile copier compares its packs by MD5
                db.execute("UPDATE packs SET sha1 = (SELECT md5 FROM moved WHERE name = "
                           "'tiles/v1/' || z || '/' || row || '-' || col) WHERE images > 0")
                db.execute('ALTER TABLE packs RENAME COLUMN sha1 TO md5')
        print(f'All {len(files)} objects of the US bucket are in Amsterdam, {sum(s for s, _ in stored.values()) / GB:.2f} GB. '
              f'Not from the US bucket: {sorted(stored.keys() - files.keys())}', flush=True)


if __name__ == '__main__':
    try:
        main()
    except Stop as e:
        sys.exit(str(e))
    except Exception as e:
        # Other exception texts can include private URLs, headers or input data.
        sys.exit(f'Move stopped: {type(e).__name__}')
