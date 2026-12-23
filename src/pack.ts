/** The format of the packs in the archive. Issue #47 describes it. One pack holds 8 by 8 tiles for all years. */
import { BLOCK, LAST_YEAR } from './catalog.ts'

export type Pack = {
  /** Per tile and service: an image number plus `FIRST_IMAGE`, or a reason why there is none. */
  codes: Uint16Array
  /** Where each image starts in the object. One extra entry marks the end of the last. */
  offsets: Uint32Array
}

/** The first year of each service in the archive. Four services cover several years. */
const SERVICE_YEARS = [1815, 1816, 1820, 1821, 1822, 1823, 1830, 1836]
for (let year = 1850; year <= LAST_YEAR; year++) SERVICE_YEARS.push(year)

const HEADER = 12
const CODES = BLOCK * BLOCK * SERVICE_YEARS.length
/** Codes below this one all say that the source has no map here. */
const FIRST_IMAGE = 4

/** Reads the tables at the start of a pack. When `head` is too short, returns how many bytes they take. */
export function readPack(head: ArrayBuffer): Pack | number {
  const view = new DataView(head)
  if (view.getUint32(0) !== 0x484b5431) throw new Error('This is not an HKT1 pack')
  if (view.getUint32(4, true) !== SERVICE_YEARS.length) throw new Error('This pack has other years')
  const table = HEADER + 2 * CODES
  const images = view.getUint32(8, true)
  const size = table + 4 * (images + 1)
  if (head.byteLength < size) return size
  return {
    codes: Uint16Array.from({ length: CODES }, (_, i) => view.getUint16(HEADER + 2 * i, true)),
    offsets: Uint32Array.from({ length: images + 1 }, (_, i) => view.getUint32(table + 4 * i, true)),
  }
}

/** The number of the image that a tile shows in a year. Undefined where the source has no map. */
export function imageIn({ codes }: Pack, row: number, column: number, year: number): number | undefined {
  const service = SERVICE_YEARS.findLastIndex(first => first <= year)
  const tile = (row % BLOCK) * BLOCK + (column % BLOCK)
  const code = codes[tile * SERVICE_YEARS.length + service]!
  return code < FIRST_IMAGE ? undefined : code - FIRST_IMAGE
}
