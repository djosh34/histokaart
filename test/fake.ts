/** A made-up archive for tests. Every image has one colour, so a pixel on screen tells which image it came from. */
import { crc32, deflateSync } from 'node:zlib'
import type { Archive } from '../host/host.ts'
import type { Sheet } from '../src/catalog.ts'
import type { Block } from '../src/tiles.ts'

export type Colour = [red: number, green: number, blue: number]

/** The first years with a new map. All levels and places share them, as neighbouring sheets often do. */
export const EDITIONS = [1815, 1850, 1894, 1902, 1937, 1961, 2000]

export const editionOf = (year: number) => EDITIONS.findLast(edition => edition <= year)!
export const colourOf = (year: number, level: number): Colour => [
  40 + EDITIONS.indexOf(editionOf(year)) * 30,
  level * 20,
  120,
]

const SHEET: Sheet = {
  series: 'Bonnebladen',
  editions: EDITIONS.filter(year => year > 1850 && year < 1937),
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

export class FakeArchive implements Archive {
  /** Requests since the last reset, in order. */
  log: string[] = []
  /** Lets a test change what the archive says, or hold back an image. */
  onBlock: (block: Block, level: number) => Block = block => block
  onImage: (index: number, column: number) => void | Promise<void> = () => {}

  /** The number of an image in its block is the tile times 10 plus the edition. */
  async block(level: number, row: number, column: number) {
    this.log.push(`k/${level}/${row}/${column}`)
    const tiles = Array.from({ length: 64 }, (_, tile) =>
      EDITIONS.map((year, edition) => [year, tile * 10 + edition] as [number, number]),
    )
    return this.onBlock({ tiles, sheets: [SHEET] }, level)
  }

  async image(level: number, row: number, column: number, index: number) {
    this.log.push(`i/${level}/${row}/${column}/${index}`)
    await this.onImage(index, column * 8 + (Math.floor(index / 10) % 8))
    return png(colourOf(EDITIONS[index % 10]!, level))
  }

  images() {
    return this.log.filter(line => line.startsWith('i/'))
  }
}

const images = new Map<string, Buffer>()
function png(colour: Colour): Buffer {
  const known = images.get(colour.join())
  if (known) return known
  const size = 256
  const row = Buffer.concat([Buffer.of(0), Buffer.concat(Array(size).fill(Buffer.from(colour)))])
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header.set([8, 2, 0, 0, 0], 8)
  const made = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array(size).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ])
  images.set(colour.join(), made)
  return made
}

function chunk(type: string, data: Buffer) {
  const body = Buffer.concat([Buffer.from(type), data])
  const ends = Buffer.alloc(8)
  ends.writeUInt32BE(data.length, 0)
  ends.writeUInt32BE(crc32(body), 4)
  return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)])
}
