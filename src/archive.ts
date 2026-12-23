/** The map archive as the app sees it: packs, images and sheets, from the phone or from the bucket. */
import type { Bucket } from './bucket.ts'
import type { Sheet } from './catalog.ts'
import { type Pack, readPack } from './pack.ts'
import { store, stored } from './store.ts'

const ROOT = 'tiles/v1/'
/** Holds the tables of nearly every pack. */
const HEAD = 40 * 1024
/** A request that takes longer than this has failed. */
const TIMEOUT = 15_000

export class Archive {
  private bucket: Bucket
  private complete?: Promise<number[]>

  constructor(bucket: Bucket) {
    this.bucket = bucket
  }

  /** The tables of a pack. `gap`: the source has no maps there. `absent`: they are not copied yet. */
  async pack(name: string, signal: AbortSignal): Promise<Pack | 'gap' | 'absent'> {
    const kept = await stored(name)
    if (kept && !kept.byteLength) return 'gap'
    const tables = kept && tablesOf(kept)
    if (tables) return tables
    let head = await this.read(name, signal, 0, HEAD - 1)
    if (!head) {
      // A missing pack says nothing until its level is finished. After that it is a gap, and an empty file marks it.
      if (!(await this.finished()).includes(Number(name.split('/')[0]))) return 'absent'
      store(name, new ArrayBuffer(0))
      return 'gap'
    }
    const size = readPack(head)
    if (typeof size === 'number') head = await this.read(name, signal, 0, size - 1)
    const pack = head && tablesOf(head)
    if (!pack) throw new Error('Short pack')
    store(name, head!)
    return pack
  }

  /** An image that is on the phone. Undefined when it is not, or when it is damaged. */
  async image(name: string, number: number): Promise<ImageBitmap | undefined> {
    const file = await stored(`${name}/${number}`)
    return file && decode(file).catch(() => undefined)
  }

  /** Fetches the images `first` through `last` of a pack with one request, and stores them on the phone. Skips damaged ones. */
  async fetch(
    name: string,
    { offsets }: Pack,
    first: number,
    last: number,
    signal: AbortSignal,
  ): Promise<Map<number, ArrayBuffer>> {
    const start = offsets[first]!
    const bytes = await this.read(name, signal, start, offsets[last + 1]! - 1)
    if (!bytes) throw new Error('The pack is gone')
    const files = new Map<number, ArrayBuffer>()
    for (let number = first; number <= last; number++) {
      const file = bytes.slice(offsets[number]! - start, offsets[number + 1]! - start)
      if (!typeOf(file)) continue
      files.set(number, file)
      store(`${name}/${number}`, file)
    }
    return files
  }

  /** The map sheets that touch a square of level 8 tiles. */
  async sheets(name: string, signal: AbortSignal): Promise<Sheet[]> {
    const kept = await stored(`sheets/${name}`)
    const file = kept ?? (await this.read(`sheets/${name}.json`, signal))
    if (!file) return []
    const { sheets } = JSON.parse(new TextDecoder().decode(file))
    if (!kept) store(`sheets/${name}`, file)
    return sheets
  }

  /** The copy may have finished more levels since the last look. */
  forgetProgress() {
    this.complete = undefined
  }

  /** The levels that are completely copied. */
  private finished(): Promise<number[]> {
    this.complete ??= this.readComplete()
    return this.complete
  }

  private async readComplete(): Promise<number[]> {
    try {
      const file = await this.read('complete.json')
      return file ? JSON.parse(new TextDecoder().decode(file)).levels : []
    } catch (error) {
      this.complete = undefined
      throw error
    }
  }

  private read(name: string, signal?: AbortSignal, first?: number, last?: number) {
    const late = AbortSignal.timeout(TIMEOUT)
    return this.bucket.read(ROOT + name, signal ? AbortSignal.any([signal, late]) : late, first, last)
  }
}

/** Undefined when a file is too short or not a pack. */
function tablesOf(file: ArrayBuffer): Pack | undefined {
  try {
    const pack = readPack(file)
    return typeof pack === 'number' ? undefined : pack
  } catch {
    return undefined
  }
}

function typeOf(file: ArrayBuffer): string | undefined {
  const [first] = new Uint8Array(file)
  return first === 0x89 ? 'image/png' : first === 0xff ? 'image/jpeg' : undefined
}

export const decode = (file: ArrayBuffer) => createImageBitmap(new Blob([file], { type: typeOf(file) }))
