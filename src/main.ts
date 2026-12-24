/** Holds the one record of what the user is looking at and connects the parts. */
import './style.css'
import { Archive } from './archive.ts'
import { Bucket } from './bucket.ts'
import { dateOf, FIRST_YEAR, LAST_YEAR, seriesFor, seriesOf } from './catalog.ts'
import { mountInput } from './input.ts'
import { mountMap, type Shown } from './map.ts'
import { Tiles } from './tiles.ts'
import { mountTimeline } from './timeline.ts'
import { watchForUpdates } from './update.ts'

const SAVED = 'histokaart'
/** A tape that rests this long on a year has chosen it. */
const PAUSE = 80

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const band = element('band')
const credits = element<HTMLDetailsElement>('credits')
const canvas = element<HTMLCanvasElement>('map')

/** Where people start: Amsterdam in 1900. After that, wherever they were last. */
const state = { year: 1900, x: 121_700, y: 487_400, zoom: 9 }
try {
  const saved = JSON.parse(localStorage.getItem(SAVED) ?? '{}')
  for (const key of ['year', 'x', 'y', 'zoom'] as const)
    if (Number.isFinite(saved[key])) state[key] = saved[key]
} catch {
  // Unreadable or blocked storage: start at the default.
}
state.year = Math.min(LAST_YEAR, Math.max(FIRST_YEAR, Math.round(state.year)))

function save() {
  clearTimeout(saving)
  try {
    localStorage.setItem(SAVED, JSON.stringify(state))
  } catch {
    // Private windows can refuse storage. The map works without it.
  }
}
let saving = 0
function saveSoon() {
  clearTimeout(saving)
  saving = window.setTimeout(save, 300)
}

/** What the label says when no map is on screen. */
const NOTHING: Record<Shown['state'], string> = {
  ready: '',
  loading: 'Kaart laadt…',
  failed: 'Geen verbinding',
  gap: 'Geen kaart op deze plek',
  absent: 'Nog niet in het archief',
}

/** Names the map on screen. A short addition says when the chosen one is not there yet. */
function describe({ year, level, sheet, sheetYear, visible, state: progress }: Shown) {
  // A map that is still on its way has its name already when the index knows the sheet.
  const isNamed = visible || (progress === 'loading' && sheet)
  setText('series', isNamed ? (sheet ? seriesOf(sheet) : seriesFor(year, level)) : NOTHING[progress])
  const coming = year === state.year ? 'laadt…' : `${state.year} laadt…`
  const addition = { loading: coming, failed: 'geen verbinding' }[progress as string]
  const note = [sheet && dateOf(sheet, sheetYear), addition].filter(Boolean).join(', ')
  setText('note', isNamed ? note : '')
}
function setText(id: string, text: string) {
  const target = element(id)
  if (target.textContent !== text) target.textContent = text
}

/** The build puts the address of the bucket and the read-only key in the page. */
const archive = new Archive(new Bucket(JSON.parse(element('access').textContent)))
const map = mountMap(canvas, state, changed => new Tiles(archive, changed), describe)

let pausing = 0
const timeline = mountTimeline(band, element('tape'), element('tab'), year => {
  state.year = year
  map.redraw()
  clearTimeout(pausing)
  pausing = window.setTimeout(chooseYear, PAUSE)
})
function chooseYear() {
  save()
  map.commit()
}
timeline.set(state.year)
function stopTape() {
  timeline.stop()
  map.expect(undefined)
}

const input = mountInput(element('stage'), surfaceAt, {
  touch: () => {
    credits.open = false
    stopTape()
  },
  pan: (dx, dy) => {
    map.pan(dx, dy)
    saveSoon()
  },
  zoom: (factor, x, y) => {
    map.zoom(factor, x, y)
    saveSoon()
  },
  scrub: timeline.scrub,
  roll: dx => map.expect(timeline.yearAfter(dx)),
  pick: x => map.expect(timeline.pick(x)),
  settle: surface => {
    if (surface === 'year') {
      timeline.land()
      map.expect(undefined)
    }
    map.commit()
  },
})
function surfaceAt(target: Element) {
  if (target === canvas) return 'map'
  if (target.closest('#band, #tab')) return 'year'
}

const KEYS: Record<string, number> = {
  ArrowLeft: -1,
  ArrowDown: -1,
  ArrowRight: 1,
  ArrowUp: 1,
  PageDown: -10,
  PageUp: 10,
  Home: -999,
  End: 999,
}
band.addEventListener('keydown', event => {
  const step = KEYS[event.key]
  if (!step) return
  event.preventDefault()
  input.stop()
  stopTape()
  timeline.set(state.year + step)
})

addEventListener('online', map.resume)
addEventListener('pagehide', save)
document.addEventListener('visibilitychange', () => {
  stopTape()
  if (document.hidden) save()
  else map.resume()
})
watchForUpdates(element('update'), element('update-now'), element('update-later'), save)
