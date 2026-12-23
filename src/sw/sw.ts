/** Keeps the app itself on the phone, so it opens without a connection. The page stores the maps, see store.ts. */
declare const self: ServiceWorkerGlobalScope
/** The build fills these in. */
declare const __FILES__: string[]
declare const __VERSION__: string

// Other sites on the same host share this storage, so the name says whose it is.
const APPS = 'histokaart-app-'
const APP = APPS + __VERSION__

self.addEventListener('install', event => {
  // `reload` skips the HTTP cache, so a version is never a mix of old and new files.
  const files = __FILES__.map(file => new Request(file, { cache: 'reload' }))
  event.waitUntil(caches.open(APP).then(cache => cache.addAll(files)))
})

self.addEventListener('activate', event => {
  event.waitUntil(removeOldVersions().then(() => self.clients.claim()))
})

async function removeOldVersions() {
  for (const name of await caches.keys()) if (name.startsWith(APPS) && name !== APP) await caches.delete(name)
}

self.addEventListener('message', event => {
  if (event.data === 'activate') self.skipWaiting()
})

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method === 'GET' && request.url.startsWith(self.registration.scope))
    event.respondWith(answer(request))
})

async function answer(request: Request) {
  const cache = await caches.open(APP)
  return (await cache.match(request.mode === 'navigate' ? './' : request)) ?? fetch(request)
}
