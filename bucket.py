"""The private Scaleway bucket in Amsterdam. Every object is stored in one data centre, ONEZONE_IA."""

import hashlib
import hmac
import http.client
import json
import os
from pathlib import Path
import threading
import time
from urllib.parse import urlencode, urlsplit
import xml.etree.ElementTree as ET

from archive import Stop, require


CLASS = 'ONEZONE_IA'


class Retry(Stop):
    """A later run can succeed, so systemd may restart the copy. Any other stop is final."""


def facts(data):
    """Size and MD5, as a listing shows them."""
    return len(data), hashlib.md5(data).hexdigest()


def signed(key, method, path, query, headers, body_hash, now):
    """Add an AWS signature, version 4, to the headers."""
    date = time.strftime('%Y%m%dT%H%M%SZ', now)
    headers = {**headers, 'host': urlsplit(key['endpoint']).netloc,
               'x-amz-date': date, 'x-amz-content-sha256': body_hash}
    names = sorted(headers, key=str.lower)
    listed = ';'.join(name.lower() for name in names)
    canonical = '\n'.join([method, path, query, *(f'{n.lower()}:{headers[n]}' for n in names),
                           '', listed, body_hash])
    scope = f"{date[:8]}/{key['region']}/s3/aws4_request"
    text = '\n'.join(['AWS4-HMAC-SHA256', date, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    secret = ('AWS4' + key['applicationKey']).encode()
    for part in scope.split('/'):
        secret = hmac.new(secret, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(secret, text.encode(), hashlib.sha256).hexdigest()
    return {**headers, 'Authorization': f"AWS4-HMAC-SHA256 Credential={key['keyID']}/{scope}, "
                                        f'SignedHeaders={listed}, Signature={signature}'}


class Bucket:
    def __init__(self):
        path = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'histokaart-scaleway-upload'
        self.key = json.loads(path.read_bytes())
        self.host = urlsplit(self.key['endpoint']).netloc
        require(self.host == 's3.nl-ams.scw.cloud' and self.key['region'] == 'nl-ams',
                'Expected the bucket in Amsterdam')
        self.local = threading.local()

    def call(self, method, name='', body=b'', query=(), **headers):
        """Send one request, again if Scaleway does not answer. Return its headers and body."""
        path, query = f"/{self.key['bucket']}/{name}".rstrip('/'), urlencode(sorted(query))
        body_hash = hashlib.sha256(body).hexdigest()
        for attempt in range(9):
            try:
                # Scaleway drops a connection that is idle for about five seconds.
                if not getattr(self.local, 'conn', None) or time.monotonic() - self.local.used > 3:
                    self.local.conn = http.client.HTTPSConnection(self.host, timeout=120)
                self.local.conn.request(method, path + ('?' + query if query else ''), body,
                                        signed(self.key, method, path, query, headers, body_hash, time.gmtime()))
                response = self.local.conn.getresponse()
                data = response.read()
                self.local.used = time.monotonic()
                if response.status in (200, 206):
                    return response, data
                reason = f'HTTP {response.status}'
                # Too many requests and server errors pass. Anything else needs a person.
                require(response.status == 429 or response.status >= 500, f'Scaleway {reason}')
            except (OSError, http.client.HTTPException) as error:
                self.local.conn, reason = None, type(error).__name__
            print(f'Bucket retry after {reason}', flush=True)
            time.sleep(2 ** attempt)
        raise Retry('Scaleway does not answer')

    def list(self, prefix=''):
        """Name to size and MD5 of every object. All must be in one data centre."""
        found, query = {}, {'list-type': 2, 'prefix': prefix}
        while True:
            page = ET.fromstring(self.call('GET', query=query.items())[1])
            for item in page.findall('{*}Contents'):
                name = item.findtext('{*}Key')
                require(item.findtext('{*}StorageClass') == CLASS, f'{name} is not in class {CLASS}')
                found[name] = int(item.findtext('{*}Size')), item.findtext('{*}ETag').strip('"')
            if page.findtext('{*}IsTruncated') != 'true':
                return found
            query['continuation-token'] = page.findtext('{*}NextContinuationToken')

    def put(self, name, data, **headers):
        """Store an object. Scaleway stores a damaged upload too, so compare the MD5 it reports."""
        size, md5 = facts(data)
        for _ in range(5):
            response, _ = self.call('PUT', name, data, **{
                'x-amz-storage-class': CLASS, 'Content-Type': 'application/octet-stream', **headers})
            if response.getheader('ETag') == f'"{md5}"':
                return size, md5
            print(f'Bucket retry after damaged {name}', flush=True)
        raise Retry(f'{name} keeps arriving damaged')

    def read(self, name, first, last):
        return self.call('GET', name, Range=f'bytes={first}-{last}')[1]
