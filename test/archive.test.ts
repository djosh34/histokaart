import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Bucket } from '../src/bucket.ts'
import { firstYearOf, imageIn, type Pack, readPack } from '../src/pack.ts'
import { FakeBucket, isSigned, makePack } from './fake.ts'

const ACCESS = {
  endpoint: 'https://s3.nl-ams.scw.cloud',
  region: 'nl-ams',
  bucket: 'maps',
  keyID: '003id',
  applicationKey: 'K003secret',
}
const buffer = (pack: Buffer) => new Uint8Array(pack).buffer

test("the check on signatures accepts Amazon's own example", () => {
  // From "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)" in the S3 documentation.
  const url = new URL('https://examplebucket.s3.amazonaws.com/test.txt')
  url.search = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': 'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request',
    'X-Amz-Date': '20130524T000000Z',
    'X-Amz-Expires': '86400',
    'X-Amz-SignedHeaders': 'host',
    'X-Amz-Signature': 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
  }).toString()
  const access = { endpoint: '', region: 'us-east-1', bucket: 'test', keyID: 'AKIAIOSFODNN7EXAMPLE' }
  assert.ok(isSigned(url, { ...access, applicationKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }))
  assert.ok(!isSigned(url, { ...access, applicationKey: 'another key' }))
})

test('the app signs so that the same check accepts it, also on the next day', async () => {
  const bucket = new Bucket(ACCESS)
  for (const day of ['2026-12-23T23:59:59Z', '2026-12-24T00:00:01Z']) {
    const url = new URL(await bucket.sign('tiles/v1/9/2354-2355', new Date(day)))
    assert.ok(isSigned(url, ACCESS))
    url.pathname = '/maps/another-object'
    assert.ok(!isSigned(url, ACCESS), 'the signature holds for one object')
  }
})

test('the key itself is never in the address', async () => {
  const url = await new Bucket(ACCESS).sign('tiles/v1/9/2354-2355', new Date())
  assert.ok(!url.includes(ACCESS.applicationKey))
})

test('a pack says which image a tile shows in every year', () => {
  // Tile 9 is row 1, column 1. Service 7 is 1836 to 1849 and service 8 is 1850.
  const file = makePack([Buffer.from('first'), Buffer.from('second')], (tile, service) => {
    if (tile !== 9) return service % 4
    return service < 7 ? 2 : service === 7 ? 4 : 5
  })
  const pack = readPack(buffer(file)) as Pack
  const inYear = (year: number) => imageIn(pack, 8 * 2354 + 1, 8 * 2355 + 1, year)
  assert.deepEqual([1815, 1835, 1836, 1849, 1850, 2026].map(inYear), [undefined, undefined, 0, 0, 1, 1])
  assert.equal(String(file.subarray(pack.offsets[1], pack.offsets[2])), 'second')
  for (const year of [1815, 1816, 1820, 1821])
    assert.equal(imageIn(pack, 0, 0, year), undefined, 'codes 0 to 3')
})

test('a pack says since when a tile shows an image, also when another one came in between', () => {
  // Service 8 is 1850 and one per year follows. 1852 looks different, and 1853 shows the first image again.
  const pack = readPack(
    buffer(makePack([Buffer.from('a'), Buffer.from('b')], (_, s) => (s === 10 ? 5 : 4))),
  ) as Pack
  const since = (year: number) => firstYearOf(pack, 0, 0, year)
  assert.deepEqual([1815, 1852, 1853, 2026].map(since), [1815, 1852, 1815, 1815])
})

test('a pack with long tables says how much to read', () => {
  const file = makePack(Array(6000).fill(Buffer.from('x')), () => 4)
  const size = readPack(buffer(file.subarray(0, 40_960)))
  assert.equal(size, 12 + 64 * SERVICE_BYTES + 4 * 6001)
  assert.equal(typeof readPack(buffer(file.subarray(0, size as number))), 'object')
})

test('refuses a file that is not such a pack', () => {
  assert.throws(() => readPack(buffer(Buffer.alloc(24_000))), /HKT1/)
})

const SERVICE_BYTES = 185 * 2

test('a deploy takes a key that can only read, and refuses one that can write or delete', async t => {
  const fake = new FakeBucket()
  await new Promise<void>(done => fake.server.listen(0, '127.0.0.1', done))
  t.after(() => fake.server.close())
  fake.access.endpoint = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`
  const folder = mkdtempSync(join(tmpdir(), 'histokaart-'))
  const file = join(folder, 'access.json')
  const check = (key: object) =>
    new Promise<number | null>(done => {
      const run = spawn(process.execPath, ['deploy/access.ts', file], { stdio: ['pipe', 'ignore', 'ignore'] })
      run.on('exit', done)
      run.stdin.end(JSON.stringify(key))
    })
  assert.equal(await check({ ...fake.access, applicationKey: 'another key' }), 1)
  for (const method of ['POST', 'DELETE']) {
    fake.allowed = [method]
    assert.equal(await check(fake.access), 1, method)
  }
  assert.throws(() => readFileSync(file), 'nothing to build with after a refusal')
  fake.allowed = []
  assert.equal(await check(fake.access), 0)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), fake.access)
  rmSync(folder, { recursive: true })
})
