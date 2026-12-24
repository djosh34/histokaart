/**
 * A stand-in for the private bucket. It checks signatures, answers ranges and lets the site read it, as the real one does.
 * Every image has one colour, so a pixel on screen tells which image it came from.
 */
import { createHash, createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { crc32, deflateSync } from 'node:zlib'
import type { Access } from '../src/bucket.ts'
import type { Sheet } from '../src/catalog.ts'

export type Colour = [red: number, green: number, blue: number]

/** The first years with a new map. All levels and places share them, as neighbouring sheets often do. */
export const EDITIONS = [1815, 1850, 1894, 1902, 1937, 1961, 2000]
export const SERVICES = 185
/** Services count in year order: 1815 is 0, 1836 is 7, 1850 is 8, and one per year after that. */
const yearOf = (service: number) => (service < 8 ? 1815 : service + 1842)

export const editionOf = (year: number) => EDITIONS.findLast(edition => edition <= year)!
export const colourOf = (year: number, level: number): Colour => [
  40 + EDITIONS.indexOf(editionOf(year)) * 30,
  level * 20,
  120,
]

/** In the shape of issue #47. */
export const SHEET: Sheet = {
  series: 'Bonnebladen',
  editions: EDITIONS.filter(year => year > 1850 && year < 1937),
  period: '',
  zoom: [9, 11],
  from: 1864,
  through: 1936,
  rings: [
    [
      [90_000, 470_000],
      [90_000, 500_000],
      [140_000, 500_000],
      [140_000, 470_000],
    ],
  ],
}

/** Builds a pack. `code` says what a tile shows in a service. */
export function makePack(images: Buffer[], code: (tile: number, service: number) => number): Buffer {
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
  return Buffer.concat([head, ...images])
}

/** The real images are about this large. It decides which ones the app fetches together. */
const IMAGE_SIZE = 20_000
/** As in the real packs, the images of one edition lie together. Image `edition * 64 + tile` is a tile in an edition. */
const imageCode = (tile: number, service: number) =>
  4 + EDITIONS.indexOf(editionOf(yearOf(service))) * 64 + tile
const imagesAt = (level: number) =>
  EDITIONS.flatMap(year => Array<Buffer>(64).fill(Buffer.concat([png(colourOf(year, level))], IMAGE_SIZE)))
const packFor = remember((level: number) => makePack(imagesAt(level), imageCode))
/** Every other row of tiles has no map. */
export const stripes = (level: number) =>
  makePack(imagesAt(level), (tile, service) => ((tile >> 3) % 2 ? 0 : imageCode(tile, service)))
export const GAPS = makePack([], () => 0)
/** The images along the edge of a map are transparent beyond it. These are in their upper half. */
export const edges = (level: number) =>
  makePack(
    EDITIONS.flatMap(year => Array<Buffer>(64).fill(png(colourOf(year, level), 128))),
    imageCode,
  )

export class FakeBucket {
  /** Reads since the last reset, in order: `9/2354-2355 tables` or `9/2354-2355 image 12`. */
  log: string[] = []
  /** Requests for images. One can bring many. */
  requests = 0
  /** Lets a test change the pack at a level. Undefined means that it is not in the bucket. */
  onPack: (level: number, pack: Buffer, name: string) => Buffer | undefined = (_level, pack) => pack
  /** The levels that the archive says are completely copied. */
  complete: number[] = []
  /** The sheets in the index. */
  sheets = [SHEET]
  /** What the key may do besides reading: `POST` finishes an upload, `DELETE` deletes. */
  allowed: string[] = []
  /** Sends something else than an image. */
  damaged = false
  /** Lets a test change what arrives. */
  onBytes: (bytes: Buffer) => Buffer = bytes => bytes
  /** Lets a test hold back an image. */
  onImage: (image: {
    level: number
    edition: number
    row: number
    column: number
    number: number
  }) => void | Promise<void> = () => {}
  access: Access = {
    endpoint: '',
    region: 'nl-ams',
    bucket: 'maps',
    keyID: '003fake',
    applicationKey: 'K003fake',
  }

  server = createServer((request, response) => {
    this.answer(request, response).catch(error => {
      response.writeHead(500, { 'access-control-allow-origin': '*' }).end()
      if (!String(error).includes('by the test')) console.error(error)
    })
  })

  images() {
    return this.log.filter(line => line.includes('image'))
  }

  private async answer(request: IncomingMessage, response: ServerResponse) {
    // Other sites may read, and may send the header `range`.
    response.setHeader('access-control-allow-origin', '*')
    if (request.method === 'OPTIONS')
      return response.writeHead(200, { 'access-control-allow-headers': 'range' }).end()
    const url = new URL(request.url!, `http://${request.headers.host}`)
    if (!isSigned(url, this.access, request.method)) return response.writeHead(403).end()
    if (request.method !== 'GET') {
      const [status, code] = this.allowed.includes(request.method!)
        ? [404, 'NoSuchUpload']
        : [403, 'AccessDenied']
      return response.writeHead(status).end(`<Error><Code>${code}</Code></Error>`)
    }
    const name = url.pathname.replace(/^\/[\w-]+\/tiles\/v1\//, '')
    const [first, last] = request.headers.range?.match(/\d+/g)?.map(Number) ?? []
    const object = await this.object(name, first, last)
    if (!object) return response.writeHead(404).end()
    if (first === undefined) return response.writeHead(200).end(object)
    if (first && this.damaged) return response.writeHead(206).end('not an image')
    response.writeHead(206).end(this.onBytes(Buffer.from(object.subarray(first, last! + 1))))
  }

  private async object(name: string, first?: number, last?: number): Promise<Buffer | undefined> {
    const level = Number(name.split('/')[0])
    if (Number.isNaN(level)) {
      this.log.push(name)
      return Buffer.from(
        JSON.stringify(name === 'complete.json' ? { levels: this.complete } : { sheets: this.sheets }),
      )
    }
    const pack = this.onPack(level, packFor(level), name)
    if (!first) this.log.push(`${name} tables`)
    else if (pack) {
      this.requests++
      const table = 12 + 64 * SERVICES * 2
      const [packRow, packColumn] = name.split(/[/-]/).slice(1).map(Number)
      const holds: unknown[] = []
      for (let number = 0; number < pack.readUInt32LE(8); number++) {
        if (pack.readUInt32LE(table + 4 * number) < first || pack.readUInt32LE(table + 4 * number) > last!)
          continue
        this.log.push(`${name} image ${number}`)
        const tile = number % 64
        const [row, column] = [packRow! * 8 + (tile >> 3), packColumn! * 8 + (tile & 7)]
        holds.push(this.onImage({ level, edition: EDITIONS[number >> 6]!, row, column, number }))
      }
      await Promise.all(holds)
    }
    return pack
  }
}

/** Works out the signature on its own, from Amazon's description of version 4, to compare with the app's. */
export function isSigned(url: URL, access: Access, method = 'GET'): boolean {
  const { region, bucket, keyID, applicationKey } = access
  const query = url.searchParams
  const time = query.get('X-Amz-Date') ?? ''
  const [id, day, ...rest] = (query.get('X-Amz-Credential') ?? '').split('/')
  if (id !== keyID || day !== time.slice(0, 8) || rest.join('/') !== `${region}/s3/aws4_request`) return false
  if (!url.pathname.startsWith(`/${bucket}`)) return false
  const signed = [...query]
    .filter(([name]) => name !== 'X-Amz-Signature')
    .sort(([a], [b]) => (a < b ? -1 : 1))
  const canonical = signed.map(pair => pair.map(encodeURIComponent).join('=')).join('&')
  const request = `${method}\n${url.pathname}\n${canonical}\nhost:${url.host}\n\nhost\nUNSIGNED-PAYLOAD`
  const text = `AWS4-HMAC-SHA256\n${time}\n${day}/${rest.join('/')}\n${createHash('sha256').update(request).digest('hex')}`
  let key: string | Buffer = `AWS4${applicationKey}`
  for (const part of [day, ...rest, text]) key = createHmac('sha256', key).update(part!).digest()
  return key.toString('hex') === query.get('X-Amz-Signature')
}

function remember<K, V>(make: (key: K) => V): (key: K) => V {
  const made = new Map<K, V>()
  return key => {
    if (!made.has(key)) made.set(key, make(key))
    return made.get(key)!
  }
}

function png(colour: Colour, clearRows = 0): Buffer {
  const size = 256
  const row = (alpha: number) =>
    Buffer.concat([Buffer.of(0), Buffer.concat(Array(size).fill(Buffer.from([...colour, alpha])))])
  const rows = Array.from({ length: size }, (_, i) => row(i < clearRows ? 0 : 255))
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 6, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data])
  const ends = Buffer.alloc(8)
  ends.writeUInt32BE(data.length, 0)
  ends.writeUInt32BE(crc32(body), 4)
  return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)])
}
