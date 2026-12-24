/** Draws the map for the current state on one canvas. Every frame follows from the state and the tiles in memory. */
import {
  columnAt,
  FIRST_YEAR,
  indexYear,
  LAST_YEAR,
  levelFor,
  MAX_LEVEL,
  metresPerPixel,
  rowAt,
  type Sheet,
  sheetAt,
  TILE,
  type View,
} from './catalog.ts'
import type { Found, Place, Tiles } from './tiles.ts'

export type Shown = {
  /** The year and level of the map on screen. It stays behind while another one loads. */
  year: number
  level: number
  /** The sheet in the middle of the screen. The index does not know every sheet. */
  sheet?: Sheet
  /** The year in the index that tells which edition of that sheet it is. */
  sheetYear: number
  /** Whether there is a map to name: one on screen, and no gap in the middle. */
  visible: boolean
  /** How far the chosen map is, or what is in the middle of the screen when it is there. */
  state: Found['state']
}

/** The map of one year at one level. There is never more than one on screen, apart from a fade between two. */
type Layer = { year: number; level: number }
type Point = { x: number; y: number }

/** Five levels past the finest image. Those are blurry, not blocked. */
const MAX_ZOOM = 16
/** The part of the RD grid with the Netherlands in it. The middle of the screen stays inside. */
const AREA = { left: 13_000, right: 279_000, bottom: 306_000, top: 616_000 }
/** Height of the timeline and the label, which cover the map. */
const COVERED = 130
/** Tiles around the screen that are ready to draw, and those that only go to the phone. */
const EDGE = { ready: 2, later: 4 }
/** Levels to zoom out that are ready to draw. */
const OUT = 3
/** How long one map takes to turn into the next, and a tile that arrives late to appear. In milliseconds. */
const FADE = 160
/** Another map comes on screen when the choice has not changed for this long. Passing by a map does not show it. */
const REST = 100
/** A map that would not cover the screen this many levels further out makes way for the next one already. */
const MARGIN = 0.4
/** While the map moves, the request is for where it will be after this long. */
const LEAD = 400
/** How long a fast movement counts for that. */
const MOMENTUM = 600
/** What loads within this time needs no words. */
const PATIENCE = 600
/** Years to preload around the chosen one, nearest first. Many of them share their images. */
const NEARBY = [1, -1, 2, -2, 3, -3, 5, -5, 10, -10, 20, -20]
const PAPER = '#cfd4c6'
const LINE = '#f8fffd'

export function mountMap(
  canvas: HTMLCanvasElement,
  state: View & { year: number },
  makeTiles: (changed: () => void) => Tiles,
  onShown: (s: Shown) => void,
) {
  const context = canvas.getContext('2d', { alpha: false })!
  /** One pixel, to look at what is in an image. */
  const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!
  const tiles = makeTiles(redraw)
  let width = 0
  let height = 0
  let density = 1
  let frame = 0
  let fetching = 0
  let fetchedAt = 0
  /** Metres per millisecond, and when that was. */
  let speed = { x: 0, y: 0, time: 0 }
  let timer = 0
  /** The map on screen. */
  let shown: Layer | undefined
  /** The map to show, and since when that is the choice. */
  let goal: Layer | undefined
  let goalSince = 0
  /** Whether the label names the map on screen already. */
  let isNamed = false
  /** What the last request was for. */
  let fetched: Layer | undefined
  /** The year that the tape is rolling to. The ones it passes are not fetched or shown. */
  let coming: number | undefined
  let waitingSince = 0
  /** Tiles that were missing or still appearing in the last frame, and since when they are there. */
  let late = new Map<string, number | undefined>()
  /** The map before, which fades away over the new one. */
  let old: { layer: Layer; since: number } | undefined

  function resize() {
    width = canvas.clientWidth
    height = canvas.clientHeight
    density = Math.min(3, devicePixelRatio || 1)
    canvas.width = Math.round(width * density)
    canvas.height = Math.round(height * density)
    old = undefined
    draw()
    fetchSoon()
  }

  function pan(dx: number, dy: number) {
    const scale = metresPerPixel(state.zoom)
    const time = performance.now()
    const elapsed = Math.max(4, time - speed.time)
    const [x, y] = [(-dx * scale) / elapsed, (dy * scale) / elapsed]
    // Someone who flicks goes on in that direction, so a slower moment in between does not count at once.
    const slower = Math.exp(-elapsed / MOMENTUM)
    const isFaster = elapsed < REST && Math.hypot(x, y) > slower * Math.hypot(speed.x, speed.y)
    speed = isFaster ? { x, y, time } : { x: speed.x * slower, y: speed.y * slower, time }
    move(state.x - dx * scale, state.y + dy * scale)
  }

  /** Where the middle of the screen will be in a moment. */
  function ahead(): Point {
    const still = performance.now() - speed.time
    const lead = still < MOMENTUM ? LEAD * Math.exp(-still / MOMENTUM) : 0
    return { x: state.x + speed.x * lead, y: state.y + speed.y * lead }
  }

  /** Keeps the place under (x, y) where it is. */
  function zoom(factor: number, x: number, y: number) {
    const before = metresPerPixel(state.zoom)
    state.zoom = clamp(state.zoom + Math.log2(factor), lowestZoom(), MAX_ZOOM)
    const change = before - metresPerPixel(state.zoom)
    move(state.x + (x - width / 2) * change, state.y - (y - height / 2) * change)
  }

  /** Zoomed out as far as it goes, the whole country fits between the label and the timeline. */
  function lowestZoom(): number {
    const [wide, high] = [AREA.right - AREA.left, AREA.top - AREA.bottom]
    const scale = Math.max(wide / width, high / Math.max(100, height - COVERED))
    return Math.max(0, Math.log2(metresPerPixel(0) / scale))
  }

  function move(x: number, y: number) {
    state.x = clamp(x, AREA.left, AREA.right)
    state.y = clamp(y, AREA.bottom, AREA.top)
    redraw()
    fetchSoon()
  }

  /** The tiles on screen at a zoom, middle first, with an edge of so many tiles around them. `at` is the middle. */
  function cells(year: number, zoom: number, level: number, edge = 0, at: Point = state): Place[] {
    const column = columnAt(at.x, level)
    const row = rowAt(at.y, level)
    const size = TILE * 2 ** (zoom - level)
    const ring = edge * Math.min(1, TILE / size)
    const [wide, high] = [width / 2 / size + ring, height / 2 / size + ring]
    const places: Place[] = []
    for (let r = Math.floor(row - high); r < row + high; r++)
      for (let c = Math.floor(column - wide); c < column + wide; c++)
        places.push({ year, level, row: r, column: c })
    const distance = (place: Place) => Math.hypot(place.row + 0.5 - row, place.column + 0.5 - column)
    return places.sort((a, b) => distance(a) - distance(b))
  }

  /**
   * The levels to ask for in a year, finest first, and the map to show with how far its tiles are. A coarser level takes
   * over as a whole where the archive has no copy yet, or where most images cannot be fetched. When that is so at every
   * level, `isLost` is true and the map is the finest one with any image.
   */
  function choose(year: number) {
    const tried: { map: Layer; states: Found['state'][] }[] = []
    for (let level = levelFor(state.zoom); level >= 0; level--) {
      const map = { year, level }
      const states = cells(year, state.zoom, level).map(place => tiles.find(place).state)
      tried.push({ map, states })
      if (!isUnusable(states)) break
    }
    const last = tried.at(-1)!
    const isLost = isUnusable(last.states)
    const chosen = (isLost && tried.find(({ states }) => states.includes('ready'))) || last
    return {
      ...chosen,
      isLost,
      levels: tried.map(({ map }) => map.level),
      hasFailed: tried.some(({ states }) => states.includes('failed')),
    }
  }

  function isUnusable(states: Found['state'][]): boolean {
    if (states.includes('absent')) return true
    if (states.includes('loading')) return false
    const failed = states.filter(state => state === 'failed').length
    // Without a connection a few pieces from the phone are not a map.
    return failed > states.length / 2 || (failed > 0 && !states.includes('ready'))
  }

  function fetchNow() {
    clearTimeout(fetching)
    fetching = 0
    fetchedAt = performance.now()
    const { zoom } = state
    const year = coming ?? state.year
    const { levels, map } = choose(year)
    const { level } = map
    fetched = map
    const next = ahead()
    const between = { x: (state.x + next.x) / 2, y: (state.y + next.y) / 2 }
    const out = Array.from({ length: Math.min(OUT, level) }, (_, i) =>
      cells(year, zoom - i - 1, level - i - 1, 1, next),
    )
    const around = (edge: number) => cells(year, zoom, level, edge, next)
    const onScreen = (at: Point) => levels.flatMap(level => cells(year, zoom, level, 0, at))
    tiles.want(
      onScreen(state),
      // This goes first. What is on screen now may be gone when it arrives.
      [...onScreen(between), ...onScreen(next)],
      // On a wide screen the last of these do not fit in memory.
      [around(1), out[0] ?? [], around(EDGE.ready), ...out.slice(1)].flat(),
      nextViews(year, level),
      next.x,
      next.y,
    )
    // Look again until this is about the place itself.
    if (next.x !== state.x || next.y !== state.y) fetchSoon()
  }

  /** Where someone can go from here: further along, in, out, or to another year. */
  function nextViews(year: number, level: number): Place[] {
    const { zoom } = state
    const views = [cells(year, zoom, level, EDGE.later)]
    if (level < MAX_LEVEL) views.push(cells(year, zoom, level + 1))
    if (level > 0) views.push(cells(year, zoom - 1, level - 1, EDGE.ready))
    for (const step of NEARBY)
      if (year + step >= FIRST_YEAR && year + step <= LAST_YEAR) views.push(cells(year + step, zoom, level))
    return views.flat()
  }

  /** While the map moves this runs some ten times a second. */
  function fetchSoon() {
    fetching ||= window.setTimeout(fetchNow, fetchedAt + REST - performance.now())
  }

  /** The year or the view is final for now, so get what is missing. */
  function commit() {
    if (coming === state.year) coming = undefined
    // The tape is still rolling, and that year was asked for already.
    if (coming !== undefined) return
    fetchNow()
    redraw()
  }

  /** The tape rolls to this year, so get it already. */
  function expect(year: number | undefined) {
    coming = year
    if (year !== undefined) fetchNow()
  }

  function redraw() {
    frame ||= requestAnimationFrame(draw)
  }

  function draw() {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    frame = 0
    if (!width || !height) return
    const now = performance.now()
    const { map: wanted, states, isLost, hasFailed } = choose(state.year)
    if (!isSame(wanted, goal)) {
      goal = wanted
      goalSince = now
    }
    const isLoading = states.includes('loading')
    const isPassing = coming !== undefined && coming !== state.year
    if (!isSame(wanted, shown)) {
      const kept = shown && !tooFine(shown) ? coverage(shown) : 0
      // Soon the map on screen may no longer cover it. The fade has to be over by then.
      const isShort = kept < 1 || coverage(shown!, state.zoom - MARGIN) < 1
      const rested = now - goalSince
      // The next map waits until it is whole and the choice rests. It takes over sooner from a map that left most of the
      // screen empty on a slow line. Without a connection, the one that covers more is the one to show.
      const isBetter = () => coverage(wanted) > kept
      const isReady = isLost
        ? rested >= REST && isBetter()
        : isLoading
          ? rested >= PATIENCE && kept < 0.5 && isBetter()
          : rested >= REST || isShort
      // Nothing changes while the tape is still rolling to another year.
      const isFree = !isPassing || !shown
      if (isFree && !kept) show(wanted)
      else if (isFree && isReady && !old) show(wanted, now)
    }

    drawGrid()
    const isMoving = drawLayer(now)
    if (old) drawOld(now)
    if (isMoving || old) redraw()

    const isWaiting = isLoading || !isSame(wanted, shown)
    if (!isWaiting || isLost) waitingSince = 0
    else waitingSince ||= now
    const isLong = isWaiting && now - Math.max(waitingSince, goalSince) >= PATIENCE
    if ((isWaiting && !isLost) || now - goalSince < REST)
      timer = window.setTimeout(redraw, isLong ? PATIENCE : REST)
    name(hasFailed, isLong)
    // What arrived or failed can call for images or coarser levels that were unknown at the last request.
    if ((isLoading || isLost || !isSame(wanted, fetched)) && now - goalSince >= REST && !isPassing)
      fetchSoon()
  }

  /** Brings a map on screen, with a fade when `since` says when it starts. */
  function show(layer: Layer, since?: number) {
    old = shown && since !== undefined ? { layer: shown, since } : undefined
    shown = layer
    late = new Map()
    isNamed = false
  }

  /** The part of the screen that a map covers, or 0 without a single image. A gap in the source counts as covered. */
  function coverage({ year, level }: Layer, zoom = state.zoom): number {
    const size = TILE * 2 ** (zoom - level)
    const left = columnAt(state.x, level) - width / 2 / size
    const top = rowAt(state.y, level) - height / 2 / size
    const overlap = (from: number, length: number) => Math.min(from + length, 1) - Math.max(from, 0)
    let covered = 0
    let hasImage = false
    for (const place of cells(year, zoom, level)) {
      const { state } = tiles.find(place)
      hasImage ||= state === 'ready'
      if (state === 'ready' || state === 'gap')
        covered +=
          overlap(((place.column - left) * size) / width, size / width) *
          overlap(((place.row - top) * size) / height, size / height)
    }
    // Adding parts up is not exact.
    return hasImage ? Math.round(covered * 1000) / 1000 : 0
  }

  /** Zoomed out this far, the map on screen would be a stamp of a great many tiles. */
  const tooFine = ({ level }: Layer) => level - levelFor(state.zoom) > OUT

  /** Draws the map on screen, and the grid where it has no tiles. Returns whether a tile is still appearing. */
  function drawLayer(now: number): boolean {
    const next: typeof late = new Map()
    for (const place of cells(shown!.year, state.zoom, shown!.level)) {
      const key = `${place.row}/${place.column}`
      const { state } = tiles.find(place)
      if (state !== 'ready') {
        if (state !== 'gap') next.set(key, undefined)
        continue
      }
      const since = late.has(key) ? (late.get(key) ?? now) : Number.NEGATIVE_INFINITY
      if (now - since < FADE) next.set(key, since)
      context.globalAlpha = Math.min(1, (now - since) / FADE)
      drawTile(place)
    }
    context.globalAlpha = 1
    late = next
    return [...late.values()].some(since => since !== undefined)
  }

  /** The map before, fainter in every frame. Where it has no tiles it was the grid that showed. */
  function drawOld(now: number) {
    const { layer, since } = old!
    const part = (now - since) / FADE
    if (part >= 1 || tooFine(layer)) {
      old = undefined
      return
    }
    context.save()
    context.beginPath()
    for (const place of cells(layer.year, state.zoom, layer.level)) {
      if (tiles.find(place).state === 'ready') {
        context.globalAlpha = 1 - part
        drawTile(place)
      } else {
        const [left, top, right, bottom] = edges(place)
        context.rect(left, top, right - left, bottom - top)
      }
    }
    context.clip()
    drawGrid(1 - part)
    context.restore()
  }

  /** Tells which map is in the middle of the screen, and when the wait for it or for another one gets long. */
  function name(hasFailed: boolean, isLong: boolean) {
    const { year, level } = shown!
    const places = cells(year, state.zoom, level)
    const middle = tiles.find(places[0]!).state
    // A strip behind the timeline is not a map on screen.
    const bottom = (height - COVERED) * density
    const isShown = (place: Place) => edges(place)[1] < bottom && tiles.find(place).state === 'ready'
    const visible = middle === 'ready' || places.some(isShown)
    const sheets = tiles.sheets(state.x, state.y)
    const sheetIn = (when: number) => sheetAt(sheets ?? [], when, level, state.x, state.y)
    const sheetYear = indexYear(year, level, when => tiles.firstYear({ ...places[0]!, year: when }))
    // The index has holes, so it may know the sheet only from a later year on.
    const sheet = sheetIn(sheetYear) ?? sheetIn(year)
    const isGap = !sheet && (middle === 'gap' || isClear(places[0]!))
    // While the middle is on its way, or lies between the tiles of the map around it, the label keeps what it says.
    const isBetween = isGap && middle === 'gap'
    const isUnclear = middle === 'loading' || (visible && (!sheets || (isBetween && isNamed)))
    const isUrgent = hasFailed || (isLong && !isGap)
    if (isUnclear && !isUrgent) return
    const isLoading = isLong && (middle === 'loading' || !isSame(shown!, goal))
    // Words about loading or the connection do not stay.
    isNamed = !hasFailed && !isLoading
    const progress = hasFailed ? 'failed' : isLoading ? 'loading' : isGap ? 'gap' : middle
    onShown({ year, level, sheet, sheetYear, visible: visible && !isGap, state: progress })
  }

  /** Whether a tile is transparent in the middle of the screen. The images along the edge of a map are, beyond that edge. */
  function isClear({ year, level, row, column }: Place): boolean {
    const found = tiles.find({ year, level, row, column })
    if (found.state !== 'ready') return false
    const { image } = found
    // On the edge between two tiles this can be the one before, so stay inside it.
    const x = clamp(Math.floor((columnAt(state.x, level) - column) * image.width), 0, image.width - 1)
    const y = clamp(Math.floor((rowAt(state.y, level) - row) * image.height), 0, image.height - 1)
    pixel.clearRect(0, 0, 1, 1)
    pixel.drawImage(image, -x, -y)
    return pixel.getImageData(0, 0, 1, 1).data[3]! < 128
  }

  function drawTile(place: Place) {
    const found = tiles.find(place)
    if (found.state !== 'ready') return
    const { image } = found
    const [left, top, right, bottom] = edges(place)
    const [scaleX, scaleY] = [(right - left) / image.width, (bottom - top) / image.height]
    // Only the pixels on screen: far past its own level an image is many times larger than the canvas.
    const x = Math.max(0, Math.floor(-left / scaleX) - 1)
    const y = Math.max(0, Math.floor(-top / scaleY) - 1)
    const w = Math.min(image.width, Math.ceil((canvas.width - left) / scaleX) + 1) - x
    const h = Math.min(image.height, Math.ceil((canvas.height - top) / scaleY) + 1) - y
    if (w <= 0 || h <= 0) return
    context.drawImage(image, x, y, w, h, left + x * scaleX, top + y * scaleY, w * scaleX, h * scaleY)
  }

  /** Where a tile lies, in whole device pixels. Neighbours share an edge, so no seam shows between them. */
  const edges = ({
    level,
    row,
    column,
  }: Place): [left: number, top: number, right: number, bottom: number] => [
    screenX(column, level),
    screenY(row, level),
    screenX(column + 1, level),
    screenY(row + 1, level),
  ]

  // Rounded apart from the position of the screen, so that a tile keeps its size while the map moves.
  const screenX = (column: number, level: number) => {
    const size = TILE * 2 ** (state.zoom - level) * density
    return Math.round(column * size) - Math.round(columnAt(state.x, level) * size - canvas.width / 2)
  }
  const screenY = (row: number, level: number) => {
    const size = TILE * 2 ** (state.zoom - level) * density
    return Math.round(row * size) - Math.round(rowAt(state.y, level) * size - canvas.height / 2)
  }

  /** The squares that show wherever there is no map. They follow the tile edges at every zoom. */
  function drawGrid(alpha = 1) {
    context.globalAlpha = alpha
    context.fillStyle = PAPER
    context.fillRect(0, 0, canvas.width, canvas.height)
    const level = Math.round(state.zoom + 0.3) + 3
    const step = TILE * 2 ** (state.zoom - level)
    const line = Math.max(1, Math.round(density / 1.5))
    context.fillStyle = LINE
    const first = {
      column: columnAt(state.x, level) - width / 2 / step,
      row: rowAt(state.y, level) - height / 2 / step,
    }
    for (let c = Math.ceil(first.column); (c - first.column) * step < width; c++) {
      context.globalAlpha = alpha * (c % 4 ? 0.22 : 0.5)
      context.fillRect(Math.round((c - first.column) * step * density), 0, line, canvas.height)
    }
    for (let r = Math.ceil(first.row); (r - first.row) * step < height; r++) {
      context.globalAlpha = alpha * (r % 4 ? 0.22 : 0.5)
      context.fillRect(0, Math.round((r - first.row) * step * density), canvas.width, line)
    }
    context.globalAlpha = 1
  }

  /** Back online or back in the foreground. The system may have cleared the canvas in the meantime. */
  function resume() {
    tiles.retryNow()
    commit()
  }

  new ResizeObserver(resize).observe(canvas)
  resize()
  commit()
  return { pan, zoom, commit, expect, redraw, resume }
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const isSame = (a: Layer, b?: Layer) => a.year === b?.year && a.level === b.level
