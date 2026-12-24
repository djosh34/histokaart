/** The year tape. It slides under a fixed red line. It shows a year and never fetches a map. */
import { FIRST_YEAR, LAST_YEAR } from './catalog.ts'

/** Width of a year on the tape. The style sheet uses the same number. */
export const YEAR_WIDTH = 8
const LANDING = 140

export function mountTimeline(
  band: HTMLElement,
  tape: HTMLElement,
  tab: HTMLElement,
  onYear: (year: number) => void,
) {
  const labels: { year: number; element: HTMLElement; hidden: boolean }[] = []
  for (let year = FIRST_YEAR; year <= LAST_YEAR; year++) {
    if (year % 10 && year !== FIRST_YEAR && year !== LAST_YEAR) continue
    const element = tape.appendChild(document.createElement('span'))
    element.textContent = String(year)
    element.style.left = `${(year - FIRST_YEAR) * YEAR_WIDTH}px`
    labels.push({ year, element, hidden: false })
  }

  let position = FIRST_YEAR
  let year = 0
  let landing = 0

  /** Puts the red line at a year, or between two while the tape moves. */
  function set(value: number) {
    position = Math.min(LAST_YEAR, Math.max(FIRST_YEAR, value))
    tape.style.transform = `translate3d(${(FIRST_YEAR - position) * YEAR_WIDTH}px,0,0)`
    arrangeLabels()
    if (Math.round(position) === year) return
    year = Math.round(position)
    tab.textContent = String(year)
    band.setAttribute('aria-valuenow', String(year))
    onYear(year)
  }

  /** A label shows completely or not at all: never cut off at the edge or crossed by the red line. */
  function arrangeLabels() {
    const half = band.clientWidth / 2 - 10 // where the tape starts to fade
    for (const label of labels) {
      const distance = Math.abs(label.year - position) * YEAR_WIDTH
      const hidden = distance + 15 > half || distance <= 19
      if (hidden === label.hidden) continue
      label.hidden = hidden
      label.element.classList.toggle('hidden', hidden)
    }
  }

  function scrub(dx: number) {
    cancelAnimationFrame(landing)
    landing = 0
    set(position - dx / YEAR_WIDTH)
  }

  /** Rolls to a year, or to the middle of the one it is on. */
  function land(to = year, duration = LANDING) {
    cancelAnimationFrame(landing)
    const from = position
    const start = performance.now()
    const step = (now: number) => {
      const part = Math.min(1, Math.max(0, (now - start) / duration))
      set(from + (to - from) * part * (2 - part))
      landing = part < 1 ? requestAnimationFrame(step) : 0
    }
    if (from !== to) step(start)
  }

  /** Ends a roll on the year it has reached. */
  function stop() {
    if (!landing) return
    cancelAnimationFrame(landing)
    landing = 0
    set(year)
  }

  /** The year that comes under the red line when the tape moves this far. */
  function yearAfter(dx: number): number {
    return Math.min(LAST_YEAR, Math.max(FIRST_YEAR, Math.round(position - dx / YEAR_WIDTH)))
  }

  /** Rolls to the year at a place on the screen, and returns it. */
  function pick(x: number): number {
    const { left, width } = band.getBoundingClientRect()
    const picked = yearAfter(left + width / 2 - x)
    land(picked, 2 * LANDING)
    return picked
  }

  new ResizeObserver(arrangeLabels).observe(band)
  return { set, scrub, land, pick, stop, yearAfter }
}
