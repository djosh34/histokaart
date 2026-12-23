/** Fetches tables and images and keeps them in memory. The map asks what is there and says what it wants. */
import type { Archive } from './archive.ts'
import { BLOCK, columnAt, rowAt, type Sheet } from './catalog.ts'
import { imageIn, type Pack } from './pack.ts'

/** `gap`: the source has no map here. `absent`: not in the archive yet. `failed`: could not be fetched, will retry. */
type Missing = { state: 'loading' | 'failed' | 'gap' | 'absent' }
export type Found = Missing | { state: 'ready'; image: ImageBitmap }
export type Place = { year: number; level: number; row: number; column: number }

type Entry<T> = { value?: T; abort?: AbortController; failures: number; retryAt: number }

const PARALLEL = 12
const TIMEOUT = 15_000
/** Decoded images take 256 kB each. A phone screen needs about 40. */
const KEEP_IMAGES = 300
/** Tables take about 40 kB each. */
const KEEP_PACKS = 200
/** The sheets are stored by squares of 8 by 8 tiles at this level. */
const SHEET_LEVEL = 8

export class Tiles {
  private archive: Archive
  private packs = new Map<string, Entry<Pack | 'gap' | 'absent'>>()
  private images = new Map<string, Entry<ImageBitmap>>()
  private squares = new Map<string, Entry<Sheet[]>>()
  private wanted: Place[] = []
  private square = ''
  private active = 0
  private retry = 0
  private changed: () => void

  constructor(archive: Archive, changed: () => void) {
    this.archive = archive
    this.changed = changed
  }

  /** Which image belongs to a place, or why there is none. Never starts a request. */
  lookup({ year, level, row, column }: Place): Missing | { state: 'known'; pack: Pack; number: number } {
    const entry = this.packs.get(`${level}/${packAt(row, column)}`)
    if (!entry?.value) return { state: entry?.failures ? 'failed' : 'loading' }
    if (typeof entry.value === 'string') return { state: entry.value }
    const number = imageIn(entry.value, row, column, year)
    return number === undefined ? { state: 'gap' } : { state: 'known', pack: entry.value, number }
  }

  find(place: Place): Found {
    const known = this.lookup(place)
    if (known.state !== 'known') return known
    const key = imageKey(place, known.number)
    const entry = this.images.get(key)
    if (!entry?.value) return { state: entry?.failures ? 'failed' : 'loading' }
    // The oldest entries are dropped first, so move this one to the end.
    this.images.delete(key)
    this.images.set(key, entry)
    return { state: 'ready', image: entry.value }
  }

  /** The sheets around a place, as far as they are known. */
  sheets(x: number, y: number): Sheet[] {
    return this.squares.get(squareAt(x, y))?.value ?? []
  }

  /** Replaces the list of wanted tiles, most important first. Requests nobody wants any more are stopped. */
  want(places: Place[], x: number, y: number) {
    this.wanted = places
    this.square = squareAt(x, y)
    const keep = new Set<string>()
    for (const place of places) {
      keep.add(`${place.level}/${packAt(place.row, place.column)}`)
      const known = this.lookup(place)
      if (known.state === 'known') keep.add(imageKey(place, known.number))
    }
    for (const cache of [this.packs, this.images])
      for (const [key, entry] of cache) if (entry.abort && !keep.has(key)) entry.abort.abort()
    this.pump()
  }

  /** Try failures again now, and look again for places that were not in the archive yet. */
  retryNow() {
    this.archive.forgetProgress()
    for (const [key, entry] of this.packs) if (entry.value === 'absent') this.packs.delete(key)
    for (const [key, entry] of this.squares) if (!entry.value?.length) this.squares.delete(key)
    for (const cache of [this.packs, this.images, this.squares])
      for (const entry of cache.values()) entry.retryAt = 0
    this.pump()
  }

  private pump() {
    clearTimeout(this.retry)
    let next = Number.POSITIVE_INFINITY
    const { archive, square } = this
    if (square) next = this.load(this.squares, square, signal => archive.sheets(square, signal))
    for (const place of this.wanted) {
      if (this.active >= PARALLEL) return
      const { level } = place
      const name = packAt(place.row, place.column)
      const known = this.lookup(place)
      if (known.state === 'loading' || known.state === 'failed')
        next = Math.min(
          next,
          this.load(this.packs, `${level}/${name}`, signal => archive.pack(level, name, signal)),
        )
      else if (known.state === 'known') {
        const { pack, number } = known
        const read = (signal: AbortSignal) => archive.image(level, name, pack, number, signal)
        next = Math.min(next, this.load(this.images, imageKey(place, number), read))
      }
    }
    if (next < Number.POSITIVE_INFINITY) this.retry = window.setTimeout(() => this.pump(), next - Date.now())
  }

  /** Starts a request unless it is done, running or waiting for its retry. Returns when to look again. */
  private load<T>(
    cache: Map<string, Entry<T>>,
    key: string,
    read: (signal: AbortSignal) => Promise<T>,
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
    // Whatever the read is waiting for, stopping it ends it here.
    const stopped = new Promise<never>((_, reject) => abort.signal.addEventListener('abort', reject))
    Promise.race([read(abort.signal), stopped])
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
        trim(this.images, KEEP_IMAGES, image => image.close())
        trim(this.packs, KEEP_PACKS)
        this.changed()
        this.pump()
      })
    return Number.POSITIVE_INFINITY
  }
}

function trim<T>(cache: Map<string, Entry<T>>, limit: number, drop?: (value: T) => void) {
  for (const [key, entry] of cache) {
    if (cache.size <= limit) return
    if (entry.abort) continue
    if (entry.value) drop?.(entry.value)
    cache.delete(key)
  }
}

const packAt = (row: number, column: number) => `${Math.floor(row / BLOCK)}-${Math.floor(column / BLOCK)}`
const imageKey = ({ level, row, column }: Place, number: number) =>
  `${level}/${packAt(row, column)}/${number}`
const squareAt = (x: number, y: number) => packAt(rowAt(y, SHEET_LEVEL), columnAt(x, SHEET_LEVEL))
