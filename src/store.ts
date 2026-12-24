/** Keeps what came from the archive on the phone. Nothing there changes under its name, so it is fetched once. */

/** Raise the number when stored files are out of date, for example after a correction of the sheet index. */
const ALL = 'histokaart-maps-'
const NAME = `${ALL}1-`
/** There are two caches. When the newer one is full, the older one goes. That drops what was not seen lately. */
const PER_CACHE = 10_000

type Shelves = { number: number; size: number; newer: Cache; older: Cache }
let shelves: Promise<Shelves | undefined> | undefined

/** Files that are being written. */
const writing = new Map<string, ArrayBuffer>()

/** The storage of the phone answers within milliseconds. When it hangs, the bucket is faster. */
const PATIENCE = 2000

/** A file that was stored before. */
export async function stored(name: string): Promise<ArrayBuffer | undefined> {
  return writing.get(name) ?? inTime(find(name).then(response => response?.arrayBuffer()))
}

export async function isStored(name: string): Promise<boolean> {
  return writing.has(name) || Boolean(await inTime(find(name)))
}

async function find(name: string): Promise<Response | undefined> {
  const now = await opened()
  const newer = await now?.newer.match(address(name))
  if (newer) return newer
  const older = await now?.older.match(address(name))
  // Seen again, so it moves to the newer cache.
  older
    ?.clone()
    .arrayBuffer()
    .then(file => store(name, file))
  return older
}

/** What the phone answers, or undefined when that fails or takes too long. */
export function inTime<T>(reading: Promise<T>): Promise<T | undefined> {
  const late = new Promise<undefined>(done => setTimeout(done, PATIENCE, undefined))
  return Promise.race([reading, late]).catch(() => undefined)
}

/** Storing may fail when the phone is full. The map works without it. */
export function store(name: string, file: ArrayBuffer) {
  writing.set(name, file)
  opened()
    .then(now => now && put(now, address(name), file))
    .catch(() => {})
    .finally(() => writing.delete(name))
}

/** Packs that were replaced in the archive. What a phone has of the old ones is never used again. */
const REPLACED = ['11/9429-9454']
const address = (name: string) =>
  REPLACED.some(pack => name === pack || name.startsWith(`${pack}/`)) ? `maps/2/${name}` : `maps/${name}`
const opened = () => {
  shelves ??= open().catch(() => undefined)
  return shelves
}

async function open(): Promise<Shelves> {
  const names = await caches.keys()
  for (const name of names) if (name.startsWith(ALL) && !name.startsWith(NAME)) caches.delete(name)
  const numbers = names.filter(name => name.startsWith(NAME)).map(name => Number(name.slice(NAME.length)))
  const number = Math.max(1, ...numbers)
  const [newer, older] = await Promise.all([caches.open(NAME + number), caches.open(NAME + (number - 1))])
  const now = { number, size: 0, newer, older }
  // Counting thousands of files takes a while, and the first map should not wait for it.
  newer.keys().then(keys => {
    if (now.newer === newer) now.size += keys.length
  })
  return now
}

async function put(now: Shelves, address: string, file: ArrayBuffer) {
  if (now.size >= PER_CACHE) {
    now.size = 0
    now.number++
    const next = await caches.open(NAME + now.number)
    now.older = now.newer
    now.newer = next
    await caches.delete(NAME + (now.number - 2))
  }
  now.size++
  await now.newer.put(address, new Response(file))
}
