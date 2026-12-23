/** The map archive as the app sees it: packs, images and sheets, from the phone or from the bucket. */
import type { Bucket } from './bucket.ts'
import type { Sheet } from './catalog.ts'
import { type Pack, readPack } from './pack.ts'
import { kept } from './store.ts'

const ROOT = 'tiles/v1/'
/** Holds the tables of nearly every pack. */
const HEAD = 40 * 1024
const TIMEOUT = 15_000

export class Archive {
  private bucket: Bucket
  private complete?: Promise<number[]>

  constructor(bucket: Bucket) {
    this.bucket = bucket
  }

  /** The tables of a pack. `gap`: the source has no maps there. `absent`: they are not copied yet. */
  async pack(level: number, name: string, signal: AbortSignal): Promise<Pack | 'gap' | 'absent'> {
    const object = `${ROOT}${level}/${name}`
    const head = await kept(`${level}/${name}`, async () => {
      const start = await this.bucket.read(object, signal, 0, HEAD - 1)
      // A missing pack says nothing until its level is finished. After that it is a gap, and an empty file marks it.
      if (!start) return (await this.finished()).includes(level) ? new ArrayBuffer(0) : undefined
      const size = readPack(start)
      return typeof size === 'number' ? this.bucket.read(object, signal, 0, size - 1) : start
    })
    if (!head) return 'absent'
    if (!head.byteLength) return 'gap'
    const pack = readPack(head)
    if (typeof pack === 'number') throw new Error('Short pack')
    return pack
  }

  async image(
    level: number,
    name: string,
    { offsets }: Pack,
    number: number,
    signal: AbortSignal,
  ): Promise<ImageBitmap> {
    const file = await kept(`${level}/${name}/${number}`, () =>
      this.bucket.read(`${ROOT}${level}/${name}`, signal, offsets[number]!, offsets[number + 1]! - 1),
    )
    if (!file) throw new Error('The pack is gone')
    const type = new Uint8Array(file)[0] === 0x89 ? 'image/png' : 'image/jpeg'
    return createImageBitmap(new Blob([file], { type }))
  }

  /** The map sheets that touch a square of level 8 tiles. */
  async sheets(name: string, signal: AbortSignal): Promise<Sheet[]> {
    const file = await kept(`sheets/${name}`, () => this.bucket.read(`${ROOT}sheets/${name}.json`, signal))
    return file ? JSON.parse(new TextDecoder().decode(file)).sheets : []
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
      const file = await this.bucket.read(`${ROOT}complete.json`, AbortSignal.timeout(TIMEOUT))
      return file ? JSON.parse(new TextDecoder().decode(file)).levels : []
    } catch (error) {
      this.complete = undefined
      throw error
    }
  }
}
