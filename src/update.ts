/** The map does not wait longer than this for a service worker that hangs on a first visit. */
const START = 5000

/**
 * Registers the service worker and offers a new version once it is completely downloaded. The promise is done when
 * the worker is there to store images. Without that, the second visit would fetch those of the first again.
 */
export function watchForUpdates(notice: HTMLElement, now: HTMLElement, later: HTMLElement, save: () => void) {
  if (!('serviceWorker' in navigator)) return Promise.resolve()
  const workers = navigator.serviceWorker
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, START)

  // On the first visit the page has no controller yet. The first one to arrive is no update.
  let controlled = Boolean(workers.controller)
  if (controlled) resolve()
  workers.addEventListener('controllerchange', () => {
    if (controlled) {
      save()
      location.reload()
    }
    controlled = true
    resolve()
  })

  // Blocked or unreachable: the app works without it and tries again next time.
  workers.register('sw.js').then(offerUpdates, () => resolve())
  return promise

  function offerUpdates(registration: ServiceWorkerRegistration) {
    // A forced reload goes around the worker. It will not take over this page, so do not wait for it.
    if (registration.active?.state === 'activated') resolve()
    let dismissed: ServiceWorker | null = null
    const offer = () => {
      const { waiting } = registration
      notice.hidden = !waiting || !workers.controller || waiting === dismissed
    }
    registration.addEventListener('updatefound', () => {
      registration.installing?.addEventListener('statechange', offer)
    })
    offer()
    now.addEventListener('click', () => {
      save()
      registration.waiting?.postMessage('activate')
    })
    later.addEventListener('click', () => {
      dismissed = registration.waiting
      offer()
    })
    // An installed app has no refresh button, so look again each time it comes to the front.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) registration.update().catch(() => {})
    })
  }
}
