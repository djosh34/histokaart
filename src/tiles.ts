/** Finds, fetches and keeps tile images. The map asks what is there and says what it wants. */
import { BLOCK, type Sheet } from './catalog.ts'

/**
 * A lookup as the host sends it. `tiles` holds the images of 8 by 8 tiles, row by row, each from a year on:
 * `[[1815, 0], [1836, -1]]` is image 0 through 1835 and no map in the source after that.
 * It is null while the archive has no copy of this block. `sheets` are the map sheets that touch the block. They are
 * missing while the archive has no sheet index.
 */
export type Block = { tiles: [year: number, image: number][][] | null; sheets?: Sheet[] }

/** `gap`: the source has no map here. `absent`: not in the archive yet. `failed`: could not be fetched, will retry. */
type Missing = { state: 'loading' | 'failed' | 'gap' | 'absent' }
export type Found = Missing | { state: 'ready'; image: ImageBitmap }
export type Place = { year: number; level: number; row: number; column: number }

type Entry<T> = { value?: T; abort?: AbortController; failures: number; retryAt: number }

const PARALLEL = 12
const TIMEOUT = 15_000
/** Decoded images take 256 kB each. A phone screen needs about 40. */
const KEEP_IMAGES = 300
const KEEP_BLOCKS = 400

export class Tiles {
  private blocks = new Map<string, Entry<Block>>()
  private images = new Map<string, Entry<ImageBitmap>>()
  private wanted: Place[] = []
  private active = 0
  private retry = 0
  private changed: () => void

  constructor(changed: () => void) {
    this.changed = changed
  }

  /** Which image belongs to a place, or why there is none. Never starts a request. */
  lookup({ year, level, row, column }: Place): Missing | { state: 'known'; id: string } {
    const key = blockKey(level, row, column)
    const entry = this.blocks.get(key)
    if (!entry?.value) return { state: entry?.failures ? 'failed' : 'loading' }
    const image = entry.value.tiles?.[(row % BLOCK) * BLOCK + (column % BLOCK)]?.findLast(
      ([from]) => from <= year,
    )?.[1]
    if (image === undefined) return { state: 'absent' }
    return image < 0 ? { state: 'gap' } : { state: 'known', id: `${key}/${image}` }
  }

  sheets({ level, row, column }: Place): Sheet[] {
    return this.blocks.get(blockKey(level, row, column))?.value?.sheets ?? []
  }

  find(place: Place): Found {
    const known = this.lookup(place)
    if (known.state !== 'known') return known
    const { id } = known
    const entry = this.images.get(id)
    if (!entry?.value) return { state: entry?.failures ? 'failed' : 'loading' }
    // The oldest entries are dropped first, so move this one to the end.
    this.images.delete(id)
    this.images.set(id, entry)
    return { state: 'ready', image: entry.value }
  }

  /** Replaces the list of wanted tiles, most important first. Requests nobody wants any more are stopped. */
  want(places: Place[]) {
    this.wanted = places
    const keep = new Set<string>()
    for (const place of places) {
      keep.add(blockKey(place.level, place.row, place.column))
      const known = this.lookup(place)
      if (known.state === 'known') keep.add(known.id)
    }
    for (const cache of [this.blocks, this.images])
      for (const [key, entry] of cache) if (entry.abort && !keep.has(key)) entry.abort.abort()
    this.pump()
  }

  /** Try failures again now, and ask again for blocks that were not in the archive yet. */
  retryNow() {
    for (const [key, entry] of this.blocks) if (entry.value?.tiles === null) this.blocks.delete(key)
    for (const cache of [this.blocks, this.images]) for (const entry of cache.values()) entry.retryAt = 0
    this.pump()
  }

  private pump() {
    clearTimeout(this.retry)
    let next = Number.POSITIVE_INFINITY
    for (const place of this.wanted) {
      if (this.active >= PARALLEL) return
      const known = this.lookup(place)
      if (known.state === 'loading' || known.state === 'failed') {
        const key = blockKey(place.level, place.row, place.column)
        next = Math.min(
          next,
          this.load(this.blocks, key, `k/${key}`, response => response.json()),
        )
      } else if (known.state === 'known') {
        const read = async (response: Response) => createImageBitmap(await response.blob())
        next = Math.min(next, this.load(this.images, known.id, `i/${known.id}`, read))
      }
    }
    if (next < Number.POSITIVE_INFINITY) this.retry = window.setTimeout(() => this.pump(), next - Date.now())
  }

  /** Starts a request unless it is done, running or waiting for its retry. Returns when to look again. */
  private load<T>(
    cache: Map<string, Entry<T>>,
    key: string,
    url: string,
    read: (r: Response) => Promise<T>,
  ): number {
    const entry = cache.get(key) ?? { failures: 0, retryAt: 0 }
    if (entry.value || entry.abort) return Number.POSITIVE_INFINITY
    if (entry.retryAt > Date.now()) return entry.retryAt
    const abort = new AbortController()
    entry.abort = abort
    cache.set(key, entry)
    this.active++
    let late = false
    const timer = setTimeout(() => {
      late = true
      abort.abort()
    }, TIMEOUT)
    fetch(url, { signal: abort.signal })
      .then(response => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return read(response)
      })
      .then(
        value => {
          entry.value = value
          entry.failures = 0
        },
        () => {
          // Stopping a request on purpose is not a failure.
          if (abort.signal.aborted && !late) return
          entry.failures++
          entry.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** entry.failures)
        },
      )
      .finally(() => {
        clearTimeout(timer)
        entry.abort = undefined
        this.active--
        this.trim()
        this.changed()
        this.pump()
      })
    return Number.POSITIVE_INFINITY
  }

  private trim() {
    for (const [id, entry] of this.images) {
      if (this.images.size <= KEEP_IMAGES) break
      if (entry.abort) continue
      entry.value?.close()
      this.images.delete(id)
    }
    for (const [key, entry] of this.blocks) {
      if (this.blocks.size <= KEEP_BLOCKS) break
      if (!entry.abort) this.blocks.delete(key)
    }
  }
}

const blockKey = (level: number, row: number, column: number) =>
  `${level}/${Math.floor(row / BLOCK)}/${Math.floor(column / BLOCK)}`
