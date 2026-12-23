/** Keeps what came from the archive on the phone. Nothing there changes under its name, so it is fetched once. */

/** Raise the number when stored files are out of date, for example after a correction of the sheet index. */
const ALL = 'histokaart-maps-'
const NAME = `${ALL}1-`
/** There are two caches. When the newer one is full, the older one goes. That drops what was not seen lately. */
const PER_CACHE = 3000

type Shelves = { number: number; size: number; newer: Cache; older: Cache }
let shelves: Promise<Shelves | undefined> | undefined

/** A file from the phone, or from `read` when it is not there yet. */
export async function kept(
  name: string,
  read: () => Promise<ArrayBuffer | undefined>,
): Promise<ArrayBuffer | undefined> {
  shelves ??= open().catch(() => undefined)
  const now = await shelves
  if (!now) return read()
  const address = `maps/${name}`
  const newer = await now.newer.match(address)
  if (newer) return newer.arrayBuffer()
  const older = await now.older.match(address)
  const file = older ? await older.arrayBuffer() : await read()
  // Storing may fail when the phone is full. The map works without it.
  if (file) store(now, address, file).catch(() => {})
  return file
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

async function store(now: Shelves, address: string, file: ArrayBuffer) {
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
