from contextlib import nullcontext
import hashlib
from io import BytesIO
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import bucket as b
import move


class Reply:
    def __init__(self, status=200, data=b'', **headers):
        self.status, self.data, self.headers = status, data, headers

    def read(self):
        return self.data

    def getheader(self, name):
        return self.headers.get(name)


def listing(*items, more=''):
    rows = ''.join(f'<Contents><Key>{k}</Key><Size>3</Size><ETag>"{k}5"</ETag><StorageClass>{c}</StorageClass>'
                   '</Contents>' for k, c in items)
    token = f'<IsTruncated>true</IsTruncated><NextContinuationToken>{more}</NextContinuationToken>' if more else ''
    return Reply(data=f'<R xmlns="http://s3.amazonaws.com/doc/2006-03-01/">{rows}{token}</R>'.encode())


class Amsterdam(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        key = dict(bucket='maps', endpoint='https://s3.nl-ams.scw.cloud', region='nl-ams',
                   keyID='id', applicationKey='secret')
        (Path(temp.name) / 'histokaart-scaleway-upload').write_text(json.dumps(key))
        for change in (patch.dict(b.os.environ, CREDENTIALS_DIRECTORY=temp.name),
                       patch.object(b.time, 'sleep'), patch.object(b.http.client, 'HTTPSConnection')):
            self.connection = change.start()
            self.addCleanup(change.stop)
        self.bucket = b.Bucket()

    def replies(self, *replies):
        self.connection.return_value.getresponse.side_effect = replies

    def test_signature_of_the_example_in_the_aws_documentation(self):
        key = dict(endpoint='https://examplebucket.s3.amazonaws.com', region='us-east-1',
                   keyID='AKIAIOSFODNN7EXAMPLE', applicationKey='wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')
        headers = b.signed(key, 'GET', '/test.txt', '', {'Range': 'bytes=0-9'}, hashlib.sha256().hexdigest(),
                           time.strptime('20130524', '%Y%m%d'))
        self.assertTrue(headers['Authorization'].endswith(
            'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'))

    def test_upload_names_the_class_and_compares_the_md5(self):
        md5 = hashlib.md5(b'map').hexdigest()
        self.replies(Reply(ETag=f'"{md5}"'), Reply(ETag='"other"'))
        self.assertEqual(self.bucket.put('tile', b'map'), (3, md5))
        method, path, body, headers = self.connection.return_value.request.call_args[0]
        self.assertEqual((method, path, body), ('PUT', '/maps/tile', b'map'))
        self.assertEqual(headers['x-amz-storage-class'], 'ONEZONE_IA')
        with self.assertRaisesRegex(b.Stop, 'damaged'):
            self.bucket.put('tile', b'map')

    def test_list_reads_all_pages_and_refuses_another_class(self):
        self.replies(listing(('a', b.CLASS), more='next'), listing(('b', b.CLASS)))
        self.assertEqual(self.bucket.list(), {'a': (3, 'a5'), 'b': (3, 'b5')})
        self.replies(listing(('a', b.CLASS), ('b', 'STANDARD')))
        with self.assertRaisesRegex(b.Stop, 'b is not in class'):
            self.bucket.list()

    def test_only_a_missing_answer_may_be_retried(self):
        self.replies(OSError(), Reply(503), Reply(206, b'tile'))
        self.assertEqual(self.bucket.read('pack', 0, 3), b'tile')
        self.replies(*[Reply(503)] * 9)
        with self.assertRaises(b.Retry):
            self.bucket.read('pack', 0, 3)
        self.replies(Reply(403))
        with self.assertRaisesRegex(b.Stop, '403') as refusal:
            self.bucket.read('pack', 0, 3)
        self.assertNotIsInstance(refusal.exception, b.Retry)

    def test_move_checks_both_sides_and_sends_the_object_again(self):
        good, sent = b'map' * 9, []
        self.connection.return_value.request.side_effect = lambda m, p, body, h: sent.append(b''.join(body))
        f = dict(fileName='tile', contentLength=27, contentSha1=hashlib.sha1(good).hexdigest(),
                 contentType='application/json', fileInfo={'b2-content-encoding': 'gzip'})
        md5 = hashlib.md5(good).hexdigest()
        self.replies(Reply(ETag=f'"{hashlib.md5(b"bad").hexdigest()}"'), Reply(ETag='"other"'), Reply(ETag=f'"{md5}"'))
        source = type('Source', (), dict(files='', headers={}))
        with patch.object(move, 'request', side_effect=[nullcontext(BytesIO(x)) for x in (b'bad', good, good)]):
            self.assertEqual(move.transfer(source, self.bucket, f), (27, md5))
        self.assertEqual(sent, [b'bad', good, good])
        headers = self.connection.return_value.request.call_args[0][3]
        self.assertEqual((headers['x-amz-storage-class'], headers['Content-Encoding']), ('ONEZONE_IA', 'gzip'))


if __name__ == '__main__':
    unittest.main()
