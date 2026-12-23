/** The map archive as the app sees it: packs, images and sheets, from the phone or from the bucket. */
import type { Bucket } from './bucket.ts'
import type { Sheet } from './catalog.ts'
import { type Pack, readPack } from './pack.ts'
import { kept } from './store.ts'

const ROOT = 'tiles/v1/'
/** Holds the tables of nearly every pack. */
const HEAD = 40 * 1024
/** A request that takes longer than this has failed. */
export const TIMEOUT = 15_000

export class Archive {
  private bucket: Bucket
  private complete?: Promise<number[]>

  constructor(bucket: Bucket) {
    this.bucket = bucket
  }

  /** The tables of a pack. `gap`: the source has no maps there. `absent`: they are not copied yet. */
  async pack(level: number, name: string, signal: AbortSignal): Promise<Pack | 'gap' | 'absent'> {
    const object = `${ROOT}${level}/${name}`
    const read = async () => {
      const start = await this.bucket.read(object, signal, 0, HEAD - 1)
      // A missing pack says nothing until its level is finished. After that it is a gap, and an empty file marks it.
      if (!start) return (await this.finished()).includes(level) ? new ArrayBuffer(0) : undefined
      const size = readPack(start)
      return typeof size === 'number' ? this.bucket.read(object, signal, 0, size - 1) : start
    }
    const pack = await kept(`${level}/${name}`, read, head => {
      const tables = head.byteLength ? readPack(head) : 'gap'
      if (typeof tables === 'number') throw new Error('Short pack')
      return tables
    })
    return pack ?? 'absent'
  }

  async image(
    level: number,
    name: string,
    { offsets }: Pack,
    number: number,
    signal: AbortSignal,
  ): Promise<ImageBitmap> {
    const read = () =>
      this.bucket.read(`${ROOT}${level}/${name}`, signal, offsets[number]!, offsets[number + 1]! - 1)
    const image = await kept(`${level}/${name}/${number}`, read, file => {
      const type = new Uint8Array(file)[0] === 0x89 ? 'image/png' : 'image/jpeg'
      return createImageBitmap(new Blob([file], { type }))
    })
    if (!image) throw new Error('The pack is gone')
    return image
  }

  /** The map sheets that touch a square of level 8 tiles. */
  async sheets(name: string, signal: AbortSignal): Promise<Sheet[]> {
    const read = () => this.bucket.read(`${ROOT}sheets/${name}.json`, signal)
    const sheets = await kept(
      `sheets/${name}`,
      read,
      file => JSON.parse(new TextDecoder().decode(file)).sheets as Sheet[],
    )
    return sheets ?? []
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
