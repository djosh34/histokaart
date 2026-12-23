import assert from 'node:assert/strict'
import { test } from 'node:test'
import { B2Archive } from '../host/b2.ts'

const KEY = { bucket: 'maps', keyID: 'id', applicationKey: 'secret' }
const SERVICES = 185
/** Services count in year order: 1815 is 0, 1850 is 8, and one per year after that. */
const serviceOf = (year: number) => year - 1842

/** A pack in the format of issue #47. `code` says what a tile shows in a service. */
function pack(images: string[], code: (tile: number, service: number) => number): Buffer {
  const table = 12 + 64 * SERVICES * 2
  const head = Buffer.alloc(table + 4 * (images.length + 1))
  head.write('HKT1')
  head.writeUInt32LE(SERVICES, 4)
  head.writeUInt32LE(images.length, 8)
  for (let tile = 0; tile < 64; tile++)
    for (let service = 0; service < SERVICES; service++)
      head.writeUInt16LE(code(tile, service), 12 + (tile * SERVICES + service) * 2)
  let offset = head.length
  images.forEach((image, i) => {
    head.writeUInt32LE(offset, table + 4 * i)
    offset += image.length
  })
  head.writeUInt32LE(offset, table + 4 * images.length)
  return Buffer.concat([head, Buffer.from(images.join(''))])
}

/** A stand-in for B2 that serves `objects` and forgets its first session after `expireAfter` reads. */
function bucket(
  objects: Record<string, Buffer>,
  { capabilities = ['readFiles'], expireAfter = Number.POSITIVE_INFINITY } = {},
) {
  const log: string[] = []
  let session = 0
  let reads = 0
  const fetcher = async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    const headers = init?.headers as Record<string, string>
    if (url.includes('b2_authorize_account')) {
      session++
      log.push('login')
      const storageApi = { downloadUrl: 'https://b2.test', capabilities }
      return Response.json({ authorizationToken: `token-${session}`, apiInfo: { storageApi } })
    }
    const name = url.replace('https://b2.test/file/maps/tiles/v1/', '')
    if (++reads > expireAfter && headers.authorization === 'token-1')
      return new Response(null, { status: 401 })
    log.push(name)
    const object = objects[name]
    if (!object) return new Response(null, { status: 404 })
    const [, first, last] = headers.range?.match(/bytes=(\d+)-(\d+)/) ?? []
    return new Response(new Uint8Array(first ? object.subarray(Number(first), Number(last) + 1) : object))
  }
  return { log, archive: new B2Archive(KEY, fetcher as typeof fetch) }
}

const PACK = pack(['first', 'second'], (tile, service) => {
  if (tile !== 9) return service % 4
  return service < serviceOf(1894) ? 2 : service < serviceOf(1902) ? 4 : 5
})

test('a pack becomes one list of changes per tile, and its images can be read', async () => {
  const { archive, log } = bucket({ '9/2354-2355': PACK })
  const { tiles } = await archive.block(9, 2354, 2355)
  assert.deepEqual(tiles?.[9], [
    [1815, -1],
    [1894, 0],
    [1902, 1],
  ])
  assert.deepEqual(tiles?.[0], [[1815, -1]], 'all four codes without an image are a gap')
  assert.equal(String(await archive.image(9, 2354, 2355, 0)), 'first')
  assert.equal(String(await archive.image(9, 2354, 2355, 1)), 'second')
  assert.equal(await archive.image(9, 2354, 2355, 2), undefined)
  assert.equal(log.filter(name => name === '9/2354-2355').length, 3, 'one read for the tables, one per image')
})

test('a pack with more images than fit the first read is read again', async () => {
  const images = Array.from({ length: 12_000 }, (_, i) => String(i))
  const { archive } = bucket({ '0/1-1': pack(images, (_, service) => 4 + service) })
  assert.equal(String(await archive.image(0, 1, 1, 11_999)), '11999')
})

test('a missing pack is only a gap once its level is complete', async () => {
  const { archive } = bucket({ 'complete.json': Buffer.from('{"levels":[3]}') })
  assert.equal((await archive.block(4, 0, 0)).tiles, null)
  assert.deepEqual((await archive.block(3, 0, 0)).tiles?.[0], [[1815, -1]])
})

test('a lookup brings only the sheets that touch its block', async () => {
  const sheet = (series: string, x: number) => ({
    series,
    editions: [],
    zoom: [9, 11],
    from: 1815,
    through: 2026,
    rings: [
      [
        [x, 480_000],
        [x, 490_000],
        [x + 10_000, 490_000],
        [x + 10_000, 480_000],
      ],
    ],
  })
  const sheets = Buffer.from(
    JSON.stringify({ sheets: [sheet('Amsterdam', 120_000), sheet('Groningen', 230_000)] }),
  )
  const { archive } = bucket({ 'sheets.json': sheets })
  assert.deepEqual(
    (await archive.block(9, 2354, 2355)).sheets?.map(({ series }) => series),
    ['Amsterdam'],
  )
  assert.deepEqual((await archive.block(8, 1177, 1177)).sheets, [])
})

test('logs in again when the session has expired', async () => {
  const { archive, log } = bucket({ '9/2354-2355': PACK }, { expireAfter: 3 })
  await archive.block(9, 2354, 2355)
  assert.equal(String(await archive.image(9, 2354, 2355, 1)), 'second')
  assert.equal(log.filter(name => name === 'login').length, 2)
})

test('refuses a key that can write', async () => {
  const { archive } = bucket({}, { capabilities: ['readFiles', 'writeFiles'] })
  await assert.rejects(archive.block(9, 0, 0), /read-only/)
})
