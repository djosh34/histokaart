/**
 * Serves the app and the map images from the phone. The build fills in the file list and the version.
 * Map images never change under their name, so a stored image is never requested again.
 */
declare const self: ServiceWorkerGlobalScope
declare const __FILES__: string[]
declare const __VERSION__: string

// Other sites on the same host share this storage, so every name says whose it is.
const APPS = 'histokaart-app-'
const APP = APPS + __VERSION__
/** Images live in two caches. When the newer one is full, the older one goes. That drops what was not seen lately. */
const IMAGES = 'histokaart-images-'
const IMAGES_PER_CACHE = 3000
/** Raise the number when stored lookups are out of date, for example after a correction of the sheet index. */
const ALL_LOOKUPS = 'histokaart-lookups-'
const LOOKUPS = `${ALL_LOOKUPS}1`

self.addEventListener('install', event => {
  // `reload` skips the HTTP cache, so a version is never a mix of old and new files.
  event.waitUntil(
    caches
      .open(APP)
      .then(cache => cache.addAll(__FILES__.map(file => new Request(file, { cache: 'reload' })))),
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(removeOldVersions().then(() => self.clients.claim()))
})

async function removeOldVersions() {
  for (const name of await caches.keys()) {
    const ours = name.startsWith(APPS) || name.startsWith(ALL_LOOKUPS)
    if (ours && name !== APP && name !== LOOKUPS) await caches.delete(name)
  }
}

self.addEventListener('message', event => {
  if (event.data === 'activate') self.skipWaiting()
})

self.addEventListener('fetch', event => {
  const { request } = event
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return
  const path = new URL(request.url).pathname.slice(new URL(self.registration.scope).pathname.length)
  if (path.startsWith('i/')) event.respondWith(image(request, event))
  else if (path.startsWith('k/')) event.respondWith(lookup(request, event))
  else event.respondWith(app(request))
})

async function app(request: Request) {
  const cache = await caches.open(APP)
  const name = request.mode === 'navigate' ? './' : request
  return (await cache.match(name)) ?? fetch(request)
}

type Generation = { number: number; size: number }
let generation: Promise<Generation> | undefined

async function readGeneration(): Promise<Generation> {
  const numbers = (await caches.keys())
    .filter(name => name.startsWith(IMAGES))
    .map(name => Number(name.slice(IMAGES.length)))
  const number = Math.max(0, ...numbers)
  return { number, size: (await (await caches.open(IMAGES + number)).keys()).length }
}

async function image(request: Request, event: FetchEvent) {
  generation ??= readGeneration()
  const current = await generation
  const newer = await (await caches.open(IMAGES + current.number)).match(request)
  if (newer) return newer
  const older = await caches.match(request, { cacheName: IMAGES + (current.number - 1) })
  const response = older ?? (await fetch(request))
  if (response.ok) event.waitUntil(keep(request, response.clone(), current))
  return response
}

async function keep(request: Request, response: Response, current: Generation) {
  if (current.size >= IMAGES_PER_CACHE) {
    current.number++
    current.size = 0
    await caches.delete(IMAGES + (current.number - 2))
  }
  current.size++
  await (await caches.open(IMAGES + current.number)).put(request, response)
}

/** How long the host may take before an incomplete lookup comes from the phone. */
const PATIENCE = 3000

/** A complete lookup is as good from the phone. An incomplete one may have grown, so ask the host first. */
async function lookup(request: Request, event: FetchEvent) {
  const cache = await caches.open(LOOKUPS)
  const stored = await cache.match(request)
  if (stored?.headers.get('x-complete')) return stored
  try {
    const response = await fetch(request, stored && { signal: AbortSignal.timeout(PATIENCE) })
    if (response.ok) event.waitUntil(cache.put(request, response.clone()))
    else if (stored) return stored
    return response
  } catch (error) {
    if (stored) return stored
    throw error
  }
}
