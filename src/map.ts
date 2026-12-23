/** Draws the map for the current state on one canvas. Every frame follows from the state and the tiles in memory. */
import {
  columnAt,
  levelFor,
  metresPerPixel,
  rowAt,
  type Sheet,
  seriesFor,
  sheetAt,
  TILE,
  type View,
} from './catalog.ts'
import type { Found, Place, Tiles } from './tiles.ts'

export type Shown = {
  /** The year on screen. It stays behind while the selected one loads. */
  year: number
  /** Level and sheet of the selected year in the middle of the screen. The index does not know every sheet. */
  level: number
  sheet?: Sheet
  /** Whether that map has any image on screen. */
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
/** A slow tile may hold back a year change for this long. After that the tiles that did arrive show. */
const PATIENCE = 3000
const PAPER = '#cfd4c6'
const LINE = '#f8fffd'

type Cells = { level: number; places: Place[]; around: Place[] }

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
  let shownYear = state.year
  /** The map that was asked for, and since when. */
  let selected = { map: '', since: 0 }
  let frame = 0
  let fetching = 0
  let fetchedYear = state.year
  /** The tiles of the last picture without holes. */
  let complete: Place[] = []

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

  /** The tiles on screen, middle first, and the ring around them that makes panning start with a filled edge. */
  function cells(year: number, zoom = state.zoom, level = levelFor(zoom)): Cells {
    const column = columnAt(state.x, level)
    const row = rowAt(state.y, level)
    const size = TILE * 2 ** (zoom - level)
    const halfColumns = width / 2 / size
    const halfRows = height / 2 / size
    const ring = Math.min(1, 200 / size)
    const places: (Place & { distance: number; inside: boolean })[] = []
    for (let r = Math.floor(row - halfRows - ring); r < row + halfRows + ring; r++)
      for (let c = Math.floor(column - halfColumns - ring); c < column + halfColumns + ring; c++) {
        const [dr, dc] = [r + 0.5 - row, c + 0.5 - column]
        const inside = Math.abs(dr) < halfRows + 0.5 && Math.abs(dc) < halfColumns + 0.5
        places.push({ year, level, row: r, column: c, distance: Math.hypot(dr, dc), inside })
      }
    places.sort((a, b) => a.distance - b.distance)
    return { level, places: places.filter(p => p.inside), around: places.filter(p => !p.inside) }
  }

  /** Where the archive has no copy at this level yet, the finest coarser level it does have stands in. */
  function bestLevel(place: Place): Place {
    let best = place
    while (best.level > 0 && tiles.lookup(best).state === 'absent') best = parent(best)
    return best
  }

  function progress(places: Place[]): { state: Found['state']; ready: number } {
    const count = { loading: 0, failed: 0, gap: 0, absent: 0, ready: 0 }
    for (const place of places) count[tiles.find(bestLevel(place)).state]++
    const state = (['loading', 'failed', 'ready', 'gap', 'absent'] as const).find(s => count[s]) ?? 'loading'
    return { state, ready: count.ready }
  }

  function fetchNow() {
    clearTimeout(fetching)
    fetching = 0
    fetchedYear = state.year
    const { level, places, around } = cells(state.year)
    const wanted: Place[] = []
    const tables: Place[] = []
    for (const place of [...places, ...around]) {
      // Where the archive has no copy yet, or the bucket cannot be reached, a coarser map stands in. The tables of all
      // coarser levels come at once, because one level at a time would take a round trip each. The image comes only
      // from the finest level that has one.
      let best = place
      while (best.level > 0 && ['absent', 'failed'].includes(tiles.find(best).state)) {
        if (tiles.find(best).state === 'failed') wanted.push(best)
        best = parent(best)
      }
      wanted.push(best)
      if (best !== place) for (let above = place; above.level > 0; tables.push(above)) above = parent(above)
    }
    // A few coarse tiles of the surroundings, last. They fill the screen when someone zooms out.
    if (level > 3) wanted.push(...cells(state.year, state.zoom - 2.5, Math.max(0, level - 4)).places)
    tiles.want(wanted, tables, state.x, state.y)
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
    const next = cells(state.year)
    const arriving = progress(next.places)
    const map = `${state.year} ${seriesFor(state.year, next.level)}`
    if (selected.map !== map) {
      selected = { map, since: performance.now() }
      setTimeout(redraw, PATIENCE + 20)
    }
    const patient = performance.now() - selected.since < PATIENCE
    if (shownYear !== state.year) {
      const settled =
        arriving.state !== 'loading' && (arriving.state !== 'failed' || next.places.some(canDraw))
      const old = cells(shownYear).places
      if (settled || (arriving.ready && !patient) || !(old.some(canDraw) || complete.some(isOnScreen)))
        shownYear = state.year
    }

    const { places } = shownYear === state.year ? next : cells(shownYear)
    if (!['loading', 'failed'].includes(progress(places).state)) complete = places
    // Coarser images fill in until the tiles arrive, and the last complete picture where that is sharper. Not when it
    // shrank to a stamp in the middle of a map that already covers the screen.
    const covered = places.every(place => isGap(place) || coarserOf(place))
    const stamp = covered && (complete[0]?.level ?? 0) > next.level
    const under =
      complete !== places && complete[0]?.year === shownYear && !stamp ? complete.filter(isOnScreen) : []
    // Zooming can lead to another map series. The two would make a patchwork, so the new one waits until it is whole.
    const beneath = under[0] ?? coarserOf(places[0]!)
    const coming = bestLevel(places[0]!).level
    const isOther = beneath && seriesFor(shownYear, beneath.level) !== seriesFor(shownYear, coming)
    const waits = arriving.state === 'loading' && patient && isOther
    const missing = places.filter(place => !isGap(place) && (waits || tiles.find(place).state !== 'ready'))
    drawGrid()
    const coarser = missing.map(coarserOf).filter(place => place !== undefined)
    const picture = [...coarser, ...under].map(bestLevel)
    // Coarse to fine, because a coarse tile also covers the places of finer ones. While another series is on its way,
    // the old picture stays on top.
    if (!waits) picture.sort((a, b) => a.level - b.level)
    drawInside(missing, picture)
    if (!waits) for (const place of places) drawTile(place)

    const visible = places.some(canDraw) || under.length > 0
    const middle = places[0]!
    let level = bestLevel(next.places[0]!).level
    // The label names what lies in the middle. For a year that is still on its way, that is the map that will.
    if (shownYear === state.year && !isGap(middle)) {
      const top = waits || !isReady(middle) ? (under.find(isInMiddle) ?? coarserOf(middle)) : middle
      if (top) level = bestLevel(top).level
    }
    const sheet = sheetAt(tiles.sheets(state.x, state.y), state.year, level, state.x, state.y)
    onShown({ year: shownYear, level, sheet, visible, state: arriving.state })
    // What arrived or failed can call for images or coarser levels that were unknown at the last request.
    if (['loading', 'failed'].includes(arriving.state) && fetchedYear === state.year) fetchSoon()
  }

  const isReady = (place: Place) => tiles.find(bestLevel(place)).state === 'ready'
  const isGap = (place: Place) => tiles.find(bestLevel(place)).state === 'gap'
  const canDraw = (place: Place) => isReady(place) || coarserOf(place) !== undefined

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

  /** Draws `picture` only where `places` are. Coarse tiles are drawn whole, so no edges show inside them. */
  function drawInside(places: Place[], picture: Place[]) {
    if (!places.length) return
    context.save()
    context.beginPath()
    for (const place of places) {
      const [left, top, right, bottom] = edges(place)
      context.rect(left, top, right - left, bottom - top)
    }
    context.clip()
    const drawn = new Set<string>()
    for (const place of picture) {
      const key = `${place.level}/${place.row}/${place.column}`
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
const parent = ({ year, level, row, column }: Place): Place => ({
  year,
  level: level - 1,
  row: row >> 1,
  column: column >> 1,
})
