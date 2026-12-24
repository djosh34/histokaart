/**
 * The one place that knows about fingers. Map and timeline share a single list of contacts, so a finger can
 * never be known to one and forgotten by the other. Motion after a release lives here too: a new touch stops it.
 */
export type Surface = 'map' | 'year'

type Actions = {
  /** A finger landed on the map or the timeline, or a wheel turned over it. */
  touch(): void
  pan(dx: number, dy: number): void
  zoom(factor: number, x: number, y: number): void
  scrub(dx: number): void
  /** The timeline was let go and will still roll this far. */
  roll(dx: number): void
  /** A tap on the timeline. */
  pick(x: number): void
  /** The finger let go and the motion after it, if any, is over. */
  settle(surface: Surface): void
}

type Contact = { x: number; y: number }
/** What the current fingers are doing. `year` starts moving the timeline after a few pixels. */
type Gesture = {
  kind: Surface | 'pinch'
  startX: number
  startY: number
  startTime: number
  moved: boolean
  canTap: boolean
}

const SLOP = 5
const DOUBLE_TAP = { time: 320, distance: 32 }
/** Speed in CSS pixels per millisecond below which a glide ends, and how long it takes to lose 63% of its speed. */
const GLIDE = { map: { end: 0.03, decay: 325 }, year: { end: 0.04, decay: 260 } }

export function mountInput(
  root: HTMLElement,
  surfaceAt: (target: Element) => Surface | undefined,
  on: Actions,
) {
  const contacts = new Map<number, Contact>()
  let gesture: Gesture | undefined
  let speed = { x: 0, y: 0, time: 0 }
  let lastTap = { x: 0, y: 0, time: Number.NEGATIVE_INFINITY }
  let motion: { frame: number; surface: Surface } | undefined

  /** Returns whether anything moved. */
  function stopMotion(): boolean {
    if (!motion) return false
    const { frame, surface } = motion
    motion = undefined
    cancelAnimationFrame(frame)
    on.settle(surface)
    return true
  }

  /** Runs `step` every frame until it returns false. */
  function move(surface: Surface, step: (elapsed: number) => boolean) {
    let before = performance.now()
    const tick = (now: number) => {
      const more = step(Math.max(0, now - before))
      before = now
      if (more && motion) motion.frame = requestAnimationFrame(tick)
      else stopMotion()
    }
    motion = { surface, frame: requestAnimationFrame(tick) }
  }

  function begin(kind: Gesture['kind'], contact: Contact, time: number) {
    gesture = { kind, startX: contact.x, startY: contact.y, startTime: time, moved: false, canTap: false }
    speed = { x: 0, y: 0, time }
  }

  /** Forget every finger. Whatever was moving stays where it is. */
  function release() {
    contacts.clear()
    const surface = gesture?.kind === 'year' ? 'year' : 'map'
    if (gesture) on.settle(surface)
    gesture = undefined
  }

  function down(event: PointerEvent) {
    const surface = surfaceAt(event.target as Element)
    // A primary contact is the only finger on the screen, so anything still listed was never reported as lifted.
    if (event.isPrimary) release()
    if (!surface || event.button) return
    // A tap that stops the tape should not also pick a year.
    const stopped = stopMotion()
    on.touch()
    // A finger that is already moving the timeline keeps doing so. Others join a pinch, wherever they land.
    if (contacts.size === 2 || (gesture?.kind === 'year' && gesture.moved)) return
    try {
      root.setPointerCapture(event.pointerId)
    } catch {
      // The finger is gone already. Its pointerup or the next primary contact cleans up.
    }
    const contact = { x: event.clientX, y: event.clientY }
    contacts.set(event.pointerId, contact)
    begin(contacts.size === 2 ? 'pinch' : surface, contact, event.timeStamp)
    gesture!.canTap = !stopped
  }

  function drag(event: PointerEvent) {
    const contact = contacts.get(event.pointerId)
    if (!contact || !gesture) return
    const before = middle()
    const { x, y } = contact
    contact.x = event.clientX
    contact.y = event.clientY
    if (gesture.kind === 'pinch') {
      const after = middle()
      if (before.spread > 0 && after.spread > 0) on.zoom(after.spread / before.spread, before.x, before.y)
      on.pan(after.x - before.x, after.y - before.y)
      return
    }
    const [dx, dy] = [contact.x - x, contact.y - y]
    if (!gesture.moved) {
      gesture.moved = Math.hypot(contact.x - gesture.startX, contact.y - gesture.startY) >= SLOP
      if (gesture.kind === 'year') {
        // The tape waits for a few pixels, so that a tap does not nudge it. Then it catches up with the finger.
        if (gesture.moved) on.scrub(contact.x - gesture.startX)
        return
      }
    }
    if (gesture.kind === 'year') on.scrub(dx)
    else on.pan(dx, dy)
    const elapsed = event.timeStamp - speed.time
    if (elapsed > 0)
      speed = {
        x: (0.7 * dx) / elapsed + 0.3 * speed.x,
        y: (0.7 * dy) / elapsed + 0.3 * speed.y,
        time: event.timeStamp,
      }
  }

  function middle() {
    const [a, b = a] = [...contacts.values()] as [Contact, Contact?]
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(a.x - b.x, a.y - b.y) }
  }

  function up(event: PointerEvent) {
    if (!contacts.delete(event.pointerId) || !gesture) return
    const [left] = contacts.values()
    if (left) {
      // One finger of a pinch remains. It pans from where it is, also when it started on the timeline.
      begin('map', left, event.timeStamp)
      gesture.moved = true
      return
    }
    const { kind, moved, startTime, canTap } = gesture
    gesture = undefined
    const surface = kind === 'year' ? 'year' : 'map'
    if (event.type !== 'pointerup') return on.settle(surface)
    const quick = !moved && event.timeStamp - startTime < 300
    if (quick && surface === 'map') return tap(event)
    if (quick && canTap) return on.pick(event.clientX)
    if (!moved || event.timeStamp - speed.time > 90) return on.settle(surface)
    glide(surface)
  }

  function glide(surface: Surface) {
    const { end, decay } = GLIDE[surface]
    const { x, y } = speed
    const fast = Math.hypot(x, surface === 'year' ? 0 : y)
    if (fast <= end) return on.settle(surface)
    // How long and how far it goes is known from the start, whatever the frame rate.
    const duration = decay * Math.log(fast / end)
    const distance = (time: number) => decay * (1 - Math.exp(-time / decay))
    if (surface === 'year') on.roll(x * distance(duration))
    let passed = 0
    move(surface, elapsed => {
      const before = distance(passed)
      passed = Math.min(duration, passed + elapsed)
      const step = distance(passed) - before
      if (surface === 'year') on.scrub(x * step)
      else on.pan(x * step, y * step)
      return passed < duration
    })
  }

  function tap({ clientX: x, clientY: y, timeStamp: time }: PointerEvent) {
    const again =
      time - lastTap.time < DOUBLE_TAP.time && Math.hypot(x - lastTap.x, y - lastTap.y) < DOUBLE_TAP.distance
    lastTap = { x, y, time: again ? Number.NEGATIVE_INFINITY : time }
    if (!again) return on.settle('map')
    let [passed, done] = [0, 0]
    move('map', elapsed => {
      passed = Math.min(1, passed + elapsed / 220)
      const eased = passed * (2 - passed)
      on.zoom(2 ** (eased - done), x, y)
      done = eased
      return passed < 1
    })
  }

  let wheelEnd = 0
  function wheel(event: WheelEvent) {
    const surface = surfaceAt(event.target as Element)
    if (!surface) return
    event.preventDefault()
    stopMotion()
    on.touch()
    if (surface === 'map')
      on.zoom(Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.002)), event.clientX, event.clientY)
    else on.scrub(-(Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) / 5)
    clearTimeout(wheelEnd)
    wheelEnd = window.setTimeout(on.settle, 120, surface)
  }

  root.addEventListener('pointerdown', down)
  root.addEventListener('pointermove', drag)
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const)
    root.addEventListener(type, up)
  root.addEventListener('wheel', wheel, { passive: false })
  // Touch events list the fingers that are really on the glass. None left means none left.
  for (const type of ['touchend', 'touchcancel'] as const)
    addEventListener(type, event => {
      if (!event.touches.length && contacts.size) release()
    })
  // Leaving the app can swallow the release.
  addEventListener('blur', release)
  addEventListener('pagehide', release)
  document.addEventListener('visibilitychange', () => {
    release()
    stopMotion()
  })
  // Safari would zoom the page itself.
  document.addEventListener('gesturestart', event => event.preventDefault())
  return { stop: stopMotion }
}
