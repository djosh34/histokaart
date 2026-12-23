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
  /** The year of the map in the middle of the screen. It stays behind while the selected one loads. */
  year: number
  /** Level and sheet of the selected year in the middle of the screen. The index does not know every sheet. */
  level: number
  sheet?: Sheet
  /** The year in which the index lists that sheet. */
  sheetYear: number
  /** Whether there is any map on screen. */
  visible: boolean
  /** How far the selected year is. */
  state: Found['state']
}

/** Five levels past the finest image. Those are blurry, not blocked. */
const MAX_ZOOM = 16
/** The part of the RD grid with the Netherlands in it. The middle of the screen stays inside. */
const AREA = { left: 13_000, right: 279_000, bottom: 306_000, top: 616_000 }
/** Height of the timeline and the label, which cover the map. */
const COVERED = 130
/** Tiles around the screen that are ready to draw, and those that only go to the phone. */
const EDGE = { ready: 1, later: 3 }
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
  const tiles = makeTiles(redraw)
  let width = 0
  let height = 0
  let density = 1
  let frame = 0
  let fetching = 0
  let fetchedYear = state.year
  /** What is on screen. Older tiles stay in it until the map is whole again. */
  let picture: Place[] = []

  function resize() {
    width = canvas.clientWidth
    height = canvas.clientHeight
    density = Math.min(3, devicePixelRatio || 1)
    canvas.width = Math.round(width * density)
    canvas.height = Math.round(height * density)
    draw()
    fetchSoon()
  }

  function pan(dx: number, dy: number) {
    const scale = metresPerPixel(state.zoom)
    move(state.x - dx * scale, state.y + dy * scale)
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

  /** The tiles on screen at a zoom, middle first, with an edge of so many tiles around them. */
  function cells(year: number, zoom = state.zoom, level = levelFor(zoom), edge = 0): Place[] {
    const column = columnAt(state.x, level)
    const row = rowAt(state.y, level)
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

  /** Where the archive has no copy at this level yet, the finest coarser level it does have stands in. */
  function bestLevel(place: Place): Place {
    let best = place
    while (best.level > 0 && tiles.lookup(best).state === 'absent') best = parent(best)
    return best
  }

  function progress(places: Place[]): Found['state'] {
    const states = new Set(places.map(place => tiles.find(bestLevel(place)).state))
    return (
      (['loading', 'failed', 'ready', 'gap', 'absent'] as const).find(state => states.has(state)) ?? 'loading'
    )
  }

  function fetchNow() {
    clearTimeout(fetching)
    fetching = 0
    fetchedYear = state.year
    const { year, zoom } = state
    const level = levelFor(zoom)
    // A few coarse tiles of the surroundings fill the screen when someone zooms out.
    const coarse = level > 3 ? cells(year, zoom - 2.5, Math.max(0, level - 4)) : []
    const edge = [...coarse, ...cells(year, zoom, level, EDGE.ready).flatMap(withFallbacks)]
    tiles.want(cells(year).flatMap(withFallbacks), edge, nextViews(), state.x, state.y)
  }

  /** Where the archive has no copy yet, or the bucket cannot be reached, a coarser map stands in. */
  function withFallbacks(place: Place): Place[] {
    const list = [place]
    const isMissing = (place: Place) => ['absent', 'failed'].includes(tiles.find(place).state)
    for (let last = place; last.level > 0 && isMissing(last); list.push(last)) last = parent(last)
    return list
  }

  /** Where someone can go from here: further along, in, out, or to another year. */
  function nextViews(): Place[] {
    const { year, zoom } = state
    const level = levelFor(zoom)
    const views = [cells(year, zoom, level, EDGE.later)]
    if (level < MAX_LEVEL) views.push(cells(year, zoom, level + 1))
    if (level > 0) views.push(cells(year, zoom - 1, level - 1, EDGE.ready))
    for (const step of NEARBY)
      if (year + step >= FIRST_YEAR && year + step <= LAST_YEAR) views.push(cells(year + step))
    return views.flat().map(bestLevel)
  }

  /** While the map moves this runs a few times a second, and not at all during a fast flick. */
  function fetchSoon() {
    if (fetching) return
    const from = { ...state }
    fetching = window.setTimeout(() => {
      fetching = 0
      const travelled = Math.hypot(state.x - from.x, state.y - from.y) / metresPerPixel(state.zoom)
      if (travelled > 240) fetchSoon()
      else fetchNow()
    }, 120)
  }

  /** The year or the view is final for now, so get what is missing. */
  function commit() {
    fetchNow()
    redraw()
  }

  function redraw() {
    frame ||= requestAnimationFrame(draw)
  }

  function draw() {
    cancelAnimationFrame(frame)
    frame = 0
    if (!width || !height) return
    const places = cells(state.year)
    const arriving = progress(places)
    const fresh = places.filter(isReady)
    // Until the map is whole, the tiles from before stay where nothing new has arrived.
    const taken = new Set(fresh.map(positionOf))
    const before = picture.filter(place => isOnScreen(place) && !taken.has(positionOf(place)))
    picture = arriving === 'loading' || arriving === 'failed' ? [...before, ...fresh] : places

    const missing = places.filter(place => !isGap(place) && tiles.find(place).state !== 'ready')
    const coarser = missing.map(coarserOf)
    // A picture that shrank to a stamp in the middle goes away when a coarser map already covers the screen.
    const isStamp = (place: Place) => place.level > places[0]!.level && coarser.every(Boolean)
    const under = [...coarser, ...before.filter(place => !isStamp(place)).map(bestLevel)].filter(
      place => !!place,
    )
    // Coarse to fine, because a coarse tile also covers the places of finer ones. Without a connection a coarse map of
    // the chosen year comes over a sharp one of another year.
    const rank = (place: Place) => (arriving === 'failed' && place.year !== state.year ? -1 : place.level)
    under.sort((a, b) => rank(a) - rank(b))
    drawGrid()
    drawInside(missing, under)
    for (const place of places) drawTile(place)

    // The label names what lies in the middle. For a year that is still on its way, that is the map that will.
    const middle = places[0]!
    const top = tiles.find(middle).state === 'ready' || isGap(middle) ? middle : under.findLast(isInMiddle)
    const year = top?.year ?? state.year
    const named = bestLevel(top && year === state.year ? top : middle)
    const visible = fresh.length > 0 || under.length > 0
    const { level } = named
    const sheetIn = (year: number) => sheetAt(tiles.sheets(state.x, state.y), year, level, state.x, state.y)
    const listed = indexYear(state.year, level, year => tiles.firstYear({ ...named, year }))
    // The index has holes, so it may know the sheet only from a later year on.
    const sheetYear = sheetIn(listed) ? listed : state.year
    const sheet = sheetIn(sheetYear)
    onShown({ year, level, sheet, sheetYear, visible, state: arriving })
    // What arrived or failed can call for images or coarser levels that were unknown at the last request.
    if (['loading', 'failed'].includes(arriving) && fetchedYear === state.year) fetchSoon()
  }

  const isReady = (place: Place) => tiles.find(bestLevel(place)).state === 'ready'
  const isGap = (place: Place) => tiles.find(bestLevel(place)).state === 'gap'

  /** The nearest coarser tile in memory, or the tile itself. A gap in the source has none: it stays a gap. */
  function coarserOf(place: Place): Place | undefined {
    let above = bestLevel(place)
    if (isGap(place)) return
    while (above.level > 0 && tiles.find(above).state !== 'ready') above = parent(above)
    return tiles.find(above).state === 'ready' ? above : undefined
  }

  function isOnScreen(place: Place): boolean {
    const [left, top, right, bottom] = edges(place)
    return isReady(place) && left < canvas.width && top < canvas.height && right > 0 && bottom > 0
  }

  function isInMiddle(place: Place): boolean {
    const [left, top, right, bottom] = edges(place)
    const [x, y] = [canvas.width / 2, canvas.height / 2]
    return left <= x && x < right && top <= y && y < bottom
  }

  /** Draws `under` only where `places` are. Coarse tiles are drawn whole, so no edges show inside them. */
  function drawInside(places: Place[], under: Place[]) {
    if (!places.length) return
    context.save()
    context.beginPath()
    for (const place of places) {
      const [left, top, right, bottom] = edges(place)
      context.rect(left, top, right - left, bottom - top)
    }
    context.clip()
    const drawn = new Set<string>()
    for (const place of under) {
      const key = `${place.year} ${positionOf(place)}`
      if (!drawn.has(key)) drawTile(place)
      drawn.add(key)
    }
    context.restore()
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

  const screenX = (column: number, level: number) =>
    Math.round((width / 2 + (column - columnAt(state.x, level)) * TILE * 2 ** (state.zoom - level)) * density)
  const screenY = (row: number, level: number) =>
    Math.round((height / 2 + (row - rowAt(state.y, level)) * TILE * 2 ** (state.zoom - level)) * density)

  /** The squares that show wherever there is no map. They follow the tile edges at every zoom. */
  function drawGrid() {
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
      context.globalAlpha = c % 4 ? 0.22 : 0.5
      context.fillRect(Math.round((c - first.column) * step * density), 0, line, canvas.height)
    }
    for (let r = Math.ceil(first.row); (r - first.row) * step < height; r++) {
      context.globalAlpha = r % 4 ? 0.22 : 0.5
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
  return { pan, zoom, commit, redraw, resume }
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const positionOf = ({ level, row, column }: Place) => `${level}/${row}/${column}`
const parent = ({ year, level, row, column }: Place): Place => ({
  year,
  level: level - 1,
  row: row >> 1,
  column: column >> 1,
})
