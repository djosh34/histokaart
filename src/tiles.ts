/** Fetches tables and images, and keeps in memory what the screen needs. The map says what it wants, now and later. */
import { type Archive, decode, TIMEOUT } from './archive.ts'
import { BLOCK, columnAt, metresPerPixel, rowAt, type Sheet, TILE } from './catalog.ts'
import { firstYearOf, imageIn, type Pack } from './pack.ts'
import { inTime, isStored } from './store.ts'

/** `gap`: the source has no map here. `absent`: not in the archive yet. `failed`: could not be fetched, will retry. */
type Missing = { state: 'loading' | 'failed' | 'gap' | 'absent' }
export type Found = Missing | { state: 'ready'; image: ImageBitmap }
export type Place = { year: number; level: number; row: number; column: number }

type Task = { busy: boolean; failures: number; retryAt: number }
type Entry<T> = Task & { value?: T }
/** A pack with what is known about its images, by number. */
type PackEntry = Entry<Pack | 'gap' | 'absent'> & { pictures?: Map<number, Picture> }
/** A request, and what it is for. */
type Run = { tasks: Task[]; isLater: boolean; since: number; abort: AbortController }
/** An image in a pack. `on` says where it is, once that is known. */
type Picture = Task & { key: string; name: string; pack: Pack; number: number; on?: 'phone' | 'bucket' }

/** Browsers open six connections to a host. */
const PARALLEL = 6
/** What is only for later leaves connections free, so that a new screen never waits for one. */
const PARALLEL_LATER = 3
/** A normal request ends within this time. An older one makes room for the screen. */
const STALE = 1000
/** Preloading starts when nothing new was asked for during this time. */
const CALM = 250
/** After a preload failed, the next one waits this long. */
const REST = 10_000
/**
 * Images at most `gap` bytes apart come with one request of at most `size` bytes. Most of a request is waiting, so
 * together is faster. Smaller requests show something sooner, larger ones get more to the phone.
 */
const TOGETHER = { now: { gap: 100_000, size: 250_000 }, later: { gap: 300_000, size: 600_000 } }
/** After a request that took longer than `slow`, the next ones are half as large. After a quick one they grow again. */
const PACE = { quick: 300, slow: 700, least: 1 / 8 }
/**
 * How many decoded images stay in memory, at 256 kB each: this many screens, but at least and at most so many images. That
 * holds the screen, the map before it, the edge and one level to zoom out. On a phone all three levels fit. A 4K window
 * always gets three screens. That can be more than the most, and does not always hold the whole level to zoom out.
 */
const KEEP_IMAGES = { screens: 6, least: 400, most: 800 }
/** Tables take about 40 kB each. */
const KEEP_PACKS = 300
/** The sheets are stored by squares of 8 by 8 tiles at this level. */
const SHEET_LEVEL = 8

export class Tiles {
  private archive: Archive
  private packs = new Map<string, PackEntry>()
  private squares = new Map<string, Entry<Sheet[]>>()
  private images = new Map<string, ImageBitmap>()
  /** How many images stay in memory. More than usual on a very large screen. */
  private room = KEEP_IMAGES.least
  private screen: Place[] = []
  private edge: Place[] = []
  private later: Place[] = []
  /** Where to get the sheets: around the middle of the screen, and then the squares next to it. */
  private areas: string[] = []
  private calmAt = 0
  private running = new Set<Run>()
  private timer = 0
  /** The part of the normal size that requests have on this connection. */
  private pace = 1
  private changed: () => void

  constructor(archive: Archive, changed: () => void) {
    this.archive = archive
    this.changed = changed
  }

  /** Which image belongs to a place, or why there is none. Never starts a request. */
  private lookup(place: Place): Missing | { state: 'known'; picture: Picture } {
    const name = nameOf(place)
    const entry = this.packs.get(name)
    const pack = entry?.value
    if (!pack) return { state: entry?.failures ? 'failed' : 'loading' }
    if (typeof pack === 'string') return { state: pack }
    const number = imageIn(pack, place.row, place.column, place.year)
    if (number === undefined) return { state: 'gap' }
    return { state: 'known', picture: this.pictureOf(entry!, name, pack, number) }
  }

  private pictureOf(entry: PackEntry, name: string, pack: Pack, number: number): Picture {
    entry.pictures ??= new Map()
    let picture = entry.pictures.get(number)
    if (!picture) {
      picture = {
        ...task(),
        key: `${name}/${number}`,
        name,
        pack,
        number,
        on: pack.isNew ? 'bucket' : undefined,
      }
      entry.pictures.set(number, picture)
    }
    return picture
  }

  find(place: Place): Found {
    const known = this.lookup(place)
    if (known.state !== 'known') return known
    const { key, failures } = known.picture
    const image = this.images.get(key)
    if (!image) return { state: failures ? 'failed' : 'loading' }
    // The oldest images are dropped first, so move this one to the end.
    this.images.delete(key)
    this.images.set(key, image)
    return { state: 'ready', image }
  }

  /** The first year that shows the same image at a place, as far as that is known. */
  firstYear({ year, level, row, column }: Place): number {
    const pack = this.packs.get(nameOf({ year, level, row, column }))?.value
    if (!pack || typeof pack === 'string' || imageIn(pack, row, column, year) === undefined) return year
    return firstYearOf(pack, row, column, year)
  }

  /** The sheets around a place. Undefined until they are here. */
  sheets(x: number, y: number): Sheet[] | undefined {
    const square = this.squares.get(squareAt(x, y))
    return square?.value ?? (square?.failures ? [] : undefined)
  }

  /**
   * Replaces what the map needs, in stages and each with the most important place first: what comes on screen in a moment
   * and what is there now, what lies around it and should be ready to draw, and what only goes to the phone for later.
   */
  want(screen: Place[], ahead: Place[], edge: Place[], later: Place[], x: number, y: number) {
    // What does not fit in memory next to the screen, and the map before it, would push the rest out again and again.
    const { screens, least, most } = KEEP_IMAGES
    const known = new Set(screen.map(keyOf))
    const size = known.size
    this.room = Math.max(3 * size, Math.min(most, Math.max(least, screens * size)))
    let free = this.room - 2 * size
    const fit = (places: Place[]) =>
      places.filter(place => {
        const key = keyOf(place)
        if (known.has(key) || free <= 0) return false
        known.add(key)
        free--
        return true
      })
    fit(ahead)
    // What is on screen now and stays there keeps its place in the order.
    this.screen = [...ahead, ...screen].filter(place => known.has(keyOf(place)))
    this.edge = fit(edge)
    this.later = later
    this.areas = squaresAround(x, y)
    this.calmAt = Math.max(this.calmAt, Date.now() + CALM)
    this.dropPacks()
    this.pump()
  }

  /** Try failures again now, and look again for places that were not in the archive yet. */
  retryNow() {
    this.archive.forgetProgress()
    for (const [name, entry] of this.packs) if (entry.value === 'absent') this.packs.delete(name)
    for (const [name, entry] of this.squares) if (!entry.value?.length) this.squares.delete(name)
    const pictures = Array.from(this.packs.values(), ({ pictures }) => [...(pictures?.values() ?? [])]).flat()
    for (const task of [...this.packs.values(), ...this.squares.values(), ...pictures]) task.retryAt = 0
    this.pump()
  }

  /** Starts what can start now, in stages. Runs again after every request, and when something is due. */
  private pump() {
    clearTimeout(this.timer)
    const now = Date.now()
    const due: number[] = []
    if (this.isLoading(this.screen)) this.cancelStale(due)
    if (this.show(this.screen, PARALLEL, due)) this.loadSheets(this.areas.slice(0, 1), PARALLEL, due)
    // The rest starts when the screen is there. On a slow connection it would only take bandwidth away.
    if (!this.isLoading(this.screen)) {
      this.loadSheets(this.areas, PARALLEL_LATER, due)
      // On a quick line these take no time, and someone may zoom out at once.
      this.show(this.edge, this.pace === 1 ? PARALLEL : PARALLEL_LATER, due)
      // Without a connection there is nothing to preload.
      if (this.isDone([...this.screen, ...this.edge])) {
        due.push(this.calmAt)
        if (this.calmAt <= Date.now()) this.preload(due)
      }
    }
    const next = Math.min(...due.filter(time => time > now))
    if (next < Number.POSITIVE_INFINITY) this.timer = window.setTimeout(() => this.pump(), next - Date.now())
  }

  /** Gets places ready to draw. Returns whether every request for them has left, so that others can follow. */
  private show(places: Place[], limit: number, due: number[]): boolean {
    due.push(...this.loadPacks(places, limit))
    const pictures = this.picturesOf(places).filter(({ key }) => !this.images.has(key))
    this.look(pictures, async picture => {
      const image = await this.archive.image(picture.name, picture.number)
      if (image) this.keep(picture, image)
      return Boolean(image)
    })
    due.push(...this.fetch(pictures, limit, true))
    const hasLeft = ({ on, busy, failures }: Picture) => on && (busy || failures > 0)
    return !places.some(place => this.lookup(place).state === 'loading') && pictures.every(hasLeft)
  }

  /** Stops what the screen does not need. Not at once, because that closes a connection and a new one takes long to open. */
  private cancelStale(due: number[]) {
    const packs = this.screen.map(place => this.packs.get(nameOf(place)))
    const needed = new Set<Task | undefined>([...packs, ...this.picturesOf(this.screen)])
    for (const { tasks, isLater, since, abort } of this.running) {
      // A preload that hangs makes room even when the screen needs its images: the screen asks again itself.
      if (!isLater && tasks.some(task => needed.has(task))) continue
      if (Date.now() - since > STALE) abort.abort()
      else due.push(since + STALE + 1)
    }
  }

  private loadSheets(areas: string[], limit: number, due: number[]) {
    for (const area of areas)
      due.push(this.load(this.squares, area, limit, signal => this.archive.sheets(area, signal)))
  }

  private preload(due: number[]) {
    due.push(...this.loadPacks(this.later, PARALLEL_LATER, true))
    const pictures = this.picturesOf(this.later).filter(({ on }) => on !== 'phone')
    this.look(pictures, ({ key }) => isStored(key))
    due.push(...this.fetch(pictures, PARALLEL_LATER, false))
  }

  /** Drops the oldest tables, but none that the map needs now. */
  private dropPacks() {
    const needed = new Set([...this.screen, ...this.edge, ...this.later].map(nameOf))
    for (const [name, { busy }] of this.packs) {
      if (this.packs.size <= KEEP_PACKS) return
      if (!busy && !needed.has(name)) this.packs.delete(name)
    }
  }

  private isDone(places: Place[]): boolean {
    return !places.some(place => ['loading', 'failed'].includes(this.find(place).state))
  }

  private isLoading(places: Place[]): boolean {
    return places.some(place => this.find(place).state === 'loading')
  }

  private picturesOf(places: Place[]): Picture[] {
    const found = new Set<Picture>()
    for (const place of places) {
      const known = this.lookup(place)
      if (known.state === 'known') found.add(known.picture)
    }
    return [...found]
  }

  private loadPacks(places: Place[], limit: number, isLater = false): number[] {
    const names = new Set(places.map(nameOf))
    return Array.from(names, name =>
      this.load(this.packs, name, limit, signal => this.archive.pack(name, signal), isLater),
    )
  }

  /** Loads something unless it is there, on its way or waiting for its retry. Returns when to look again. */
  private load<T>(
    entries: Map<string, Entry<T>>,
    name: string,
    limit: number,
    read: (signal: AbortSignal) => Promise<T>,
    isLater = false,
  ): number {
    const entry: Entry<T> = entries.get(name) ?? task()
    if (entry.value !== undefined || entry.busy || this.running.size >= limit) return Number.POSITIVE_INFINITY
    if (entry.retryAt > Date.now()) return entry.retryAt
    entries.set(name, entry)
    const work = async (signal: AbortSignal) => {
      entry.value = await read(signal)
    }
    this.run([entry], work, isLater)
    return Number.POSITIVE_INFINITY
  }

  /** Finds out which images are on the phone. All at once, so that the others can be fetched together. */
  private look(pictures: Picture[], isThere: (picture: Picture) => Promise<boolean>) {
    const unknown = pictures.filter(({ busy, on }) => !busy && on !== 'bucket')
    if (!unknown.length) return
    const looks = unknown.map(async picture => {
      picture.busy = true
      picture.on = (await isThere(picture).catch(() => false)) ? 'phone' : 'bucket'
      picture.busy = false
      this.changed()
    })
    Promise.all(looks).then(() => this.pump())
  }

  /** Fetches images from the bucket, neighbours together. Returns when to try failed ones again. */
  private fetch(pictures: Picture[], limit: number, show: boolean): number[] {
    if (pictures.some(({ on }) => !on)) return []
    const idle = pictures.filter(({ busy, on }) => !busy && on === 'bucket')
    const ready = idle.filter(({ retryAt }) => retryAt <= Date.now())
    for (const range of rangesOf(ready, show ? TOGETHER.now : TOGETHER.later, this.pace)) {
      if (this.running.size >= limit) break
      const { name, pack, number: first } = range[0]!
      const last = range.at(-1)!.number
      const work = async (signal: AbortSignal) => {
        const since = Date.now()
        const files = await this.archive
          .fetch(name, pack, first, last, signal)
          .catch(error => {
            // Look on the phone again before the next try: its storage may only have been slow.
            for (const picture of range) picture.on = undefined
            throw error
          })
          .finally(() => show && this.adapt(Date.now() - since))
        // What lies in between came along. It belongs to a place or a year nearby.
        const entry = this.packs.get(name)
        if (entry) for (const number of files.keys()) this.pictureOf(entry, name, pack, number).on = 'phone'
        await Promise.all(
          range.map(async picture => {
            const file = files.get(picture.number)
            if (!file) throw new Error('Not an image')
            const image = show && (await inTime(decode(file)))
            if (image) this.keep(picture, image)
            else if (show) throw new Error('Not decoded')
          }),
        )
      }
      this.run(range, work, !show)
    }
    return idle.map(({ retryAt }) => retryAt)
  }

  /** Sets the size of the next requests by how long the last one for the screen or its edge took. */
  private adapt(took: number) {
    if (took > PACE.slow) this.pace = Math.max(PACE.least, this.pace / 2)
    else if (took < PACE.quick) this.pace = Math.min(1, this.pace * 2)
  }

  private keep({ key }: Picture, image: ImageBitmap) {
    this.images.set(key, image)
    for (const [oldest, image] of this.images) {
      if (this.images.size <= this.room) break
      image.close()
      this.images.delete(oldest)
    }
    this.changed()
  }

  private run(tasks: Task[], work: (signal: AbortSignal) => Promise<void>, isLater: boolean) {
    const run = { tasks, isLater, since: Date.now(), abort: new AbortController() }
    this.running.add(run)
    let isLate = false
    const timer = setTimeout(
      () => {
        isLate = true
        run.abort.abort()
      },
      isLater ? 4 * TIMEOUT : TIMEOUT,
    )
    for (const task of tasks) task.busy = true
    work(run.abort.signal)
      .then(
        () => {
          for (const task of tasks) task.failures = 0
        },
        () => {
          // Making room for another request is not a failure.
          if (run.abort.signal.aborted && !isLate) return
          // The screen may want the same images. It should not wait because preloading failed.
          if (isLater) {
            this.calmAt = Date.now() + REST
            return
          }
          for (const task of tasks) {
            task.failures++
            task.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** task.failures)
          }
        },
      )
      .finally(() => {
        clearTimeout(timer)
        this.running.delete(run)
        for (const task of tasks) task.busy = false
        this.changed()
        this.pump()
      })
  }
}

/** Puts images of a pack that lie close together in one list. The most important list comes first. */
function rangesOf(
  pictures: Picture[],
  { gap, size }: { gap: number; size: number },
  pace: number,
): Picture[][] {
  const order = new Map(pictures.map((picture, i) => [picture, i]))
  const sorted = pictures.toSorted((a, b) =>
    a.name === b.name ? a.number - b.number : a.name < b.name ? -1 : 1,
  )
  const ranges: Picture[][] = []
  for (const picture of sorted) {
    const range = ranges.at(-1)
    const { name, number, pack } = picture
    const [first, last] = [range?.[0], range?.at(-1)]
    // An image that failed comes alone the next time. On a slow connection a large request can take too long.
    const isNear =
      first?.name === name &&
      !first.failures &&
      !picture.failures &&
      pack.offsets[number]! - pack.offsets[last!.number + 1]! <= gap * pace &&
      pack.offsets[number + 1]! - pack.offsets[first.number]! <= size * pace
    if (isNear) range!.push(picture)
    else ranges.push([picture])
  }
  const rank = (range: Picture[]) => Math.min(...range.map(picture => order.get(picture)!))
  return ranges.sort((a, b) => rank(a) - rank(b))
}

const keyOf = ({ year, level, row, column }: Place) => `${year}/${level}/${row}/${column}`
const task = (): Task => ({ busy: false, failures: 0, retryAt: 0 })
const blockAt = (row: number, column: number) => `${Math.floor(row / BLOCK)}-${Math.floor(column / BLOCK)}`
const nameOf = ({ level, row, column }: Place) => `${level}/${blockAt(row, column)}`
const squareAt = (x: number, y: number) => blockAt(rowAt(y, SHEET_LEVEL), columnAt(x, SHEET_LEVEL))
/** The square at a place and those that are at most half a square away. */
const squaresAround = (x: number, y: number) => {
  const half = (BLOCK * TILE * metresPerPixel(SHEET_LEVEL)) / 2
  const steps = [0, -half, half]
  return [...new Set(steps.flatMap(dy => steps.map(dx => squareAt(x + dx, y + dy))))]
}
