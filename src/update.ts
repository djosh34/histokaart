/** Registers the service worker and offers a new version once it is completely downloaded. */
export function watchForUpdates(notice: HTMLElement, now: HTMLElement, later: HTMLElement, save: () => void) {
  if (!('serviceWorker' in navigator)) return
  const workers = navigator.serviceWorker

  // On the first visit the page has no controller yet. The first one to arrive is no update.
  let controlled = Boolean(workers.controller)
  workers.addEventListener('controllerchange', () => {
    if (controlled) {
      save()
      location.reload()
    }
    controlled = true
  })

  // Blocked or unreachable: the app works without it and tries again next time.
  workers.register('sw.js').then(offerUpdates, () => {})

  function offerUpdates(registration: ServiceWorkerRegistration) {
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
