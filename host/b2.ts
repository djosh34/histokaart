/** Reads the map archive in the private B2 bucket. Issue #47 describes the packs. */
import { BLOCK, columnAt, FIRST_YEAR, LAST_YEAR, rowAt, type Sheet } from '../src/catalog.ts'
import type { Block } from '../src/tiles.ts'
import type { Archive } from './host.ts'

export type Key = { bucket: string; keyID: string; applicationKey: string }
type Pack = { codes: Uint16Array; offsets: Uint32Array }
/** The map sheets of the whole country and the levels that are completely copied. */
type Index = { sheets?: Sheet[]; complete: number[] }

const LOGIN = 'https://api.backblazeb2.com/b2api/v3/b2_authorize_account'
const ROOT = 'tiles/v1/'
const TILES = BLOCK * BLOCK
/** Covers the tables of nearly every pack in one request. */
const HEAD = 65_536
/** Codes below this one all say that the source has no map here. */
const FIRST_IMAGE = 4
/** Tables take about 40 kB each. */
const KEEP_PACKS = 1000
const TIMEOUT = 12_000
const REFRESH = 5 * 60_000

/** The first year of each service in the archive. Four services cover several years. */
const SERVICE_YEARS = [1815, 1816, 1820, 1821, 1822, 1823, 1830, 1836]
for (let year = 1850; year <= LAST_YEAR; year++) SERVICE_YEARS.push(year)

export class B2Archive implements Archive {
  private key: Key
  private fetch: typeof fetch
  private session?: Promise<{ url: string; token: string }>
  private packs = new Map<string, Promise<Pack | undefined>>()
  private index?: Promise<Index>
  private indexReadAt = 0

  constructor(key: Key, fetcher: typeof fetch = fetch) {
    this.key = key
    this.fetch = fetcher
  }

  async block(level: number, row: number, column: number): Promise<Block> {
    const [pack, { sheets, complete }] = await Promise.all([
      this.pack(`${level}/${row}-${column}`),
      this.readIndex(),
    ])
    const nothing = complete.includes(level)
      ? Array.from({ length: TILES }, () => [[FIRST_YEAR, -1] as [number, number]])
      : null
    return {
      tiles: pack ? runs(pack) : nothing,
      sheets: sheets?.filter(sheet => touches(sheet, level, row, column)),
    }
  }

  async image(level: number, row: number, column: number, index: number): Promise<Buffer | undefined> {
    const name = `${level}/${row}-${column}`
    const pack = await this.pack(name)
    const [start, end] = [pack?.offsets[index], pack?.offsets[index + 1]]
    if (start === undefined || end === undefined) return
    return this.read(name, start, end - 1)
  }

  /** The tables of a pack, or undefined when B2 has no such object. Only finds are remembered. */
  private pack(name: string): Promise<Pack | undefined> {
    const known = this.packs.get(name)
    if (known) {
      this.packs.delete(name)
      this.packs.set(name, known)
      return known
    }
    const reading = this.readPack(name)
    this.packs.set(name, reading)
    const forget = () => this.packs.delete(name)
    reading.then(pack => pack || forget(), forget)
    if (this.packs.size > KEEP_PACKS) this.packs.delete(this.packs.keys().next().value!)
    return reading
  }

  private async readPack(name: string): Promise<Pack | undefined> {
    let head = await this.read(name, 0, HEAD - 1)
    if (!head) return
    if (head.toString('latin1', 0, 4) !== 'HKT1') throw new Error('unknown pack format')
    const [services, images] = [head.readUInt32LE(4), head.readUInt32LE(8)]
    if (services !== SERVICE_YEARS.length) throw new Error('unexpected number of services in pack')
    const table = 12 + TILES * services * 2
    const end = table + 4 * (images + 1)
    if (end > head.length) head = await this.read(name, 0, end - 1)
    if (!head || head.length < end) throw new Error('short pack')
    const bytes = head
    return {
      codes: Uint16Array.from({ length: TILES * services }, (_, i) => bytes.readUInt16LE(12 + i * 2)),
      offsets: Uint32Array.from({ length: images + 1 }, (_, i) => bytes.readUInt32LE(table + i * 4)),
    }
  }

  /** What applies to all packs. The copy may change it, so it is read again now and then, in the background. */
  private readIndex(): Promise<Index> {
    if (this.index && Date.now() - this.indexReadAt < REFRESH) return this.index
    this.indexReadAt = Date.now()
    const reading = this.loadIndex()
    if (this.index) {
      reading.then(
        () => {
          this.index = reading
        },
        () => {}, // Keep the one we have and try again after the next pause.
      )
      return this.index
    }
    this.index = reading
    reading.catch(() => {
      this.index = undefined
    })
    return reading
  }

  private async loadIndex(): Promise<Index> {
    const [sheets, complete] = await Promise.all([this.read('sheets.json'), this.read('complete.json')])
    return {
      sheets: sheets && JSON.parse(sheets.toString()).sheets,
      complete: complete ? JSON.parse(complete.toString()).levels : [],
    }
  }

  /** Bytes `first` through `last` of an object, or all of it. Undefined when it does not exist. */
  private async read(name: string, first?: number, last?: number): Promise<Buffer | undefined> {
    for (let attempt = 1; ; attempt++) {
      this.session ??= this.login()
      const session = this.session
      const { url, token } = await session.catch(error => {
        this.session = undefined
        throw error
      })
      const headers: Record<string, string> = { authorization: token }
      if (first !== undefined) headers.range = `bytes=${first}-${last}`
      const response = await this.fetch(url + name, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT),
      })
      if (response.ok) return Buffer.from(await response.arrayBuffer())
      await response.body?.cancel()
      if (response.status === 404) return
      // The session lasts a day. Log in again once, unless another request already did.
      if (response.status !== 401 || attempt === 2) throw new Error(`B2 answered ${response.status}`)
      if (this.session === session) this.session = undefined
    }
  }

  private async login() {
    const { bucket, keyID, applicationKey } = this.key
    const authorization = `Basic ${Buffer.from(`${keyID}:${applicationKey}`).toString('base64')}`
    const response = await this.fetch(LOGIN, {
      headers: { authorization },
      signal: AbortSignal.timeout(TIMEOUT),
    })
    if (!response.ok) throw new Error(`B2 login answered ${response.status}`)
    const { authorizationToken, apiInfo } = (await response.json()) as {
      authorizationToken: string
      apiInfo: { storageApi: { downloadUrl: string; capabilities: string[] } }
    }
    if (apiInfo.storageApi.capabilities.includes('writeFiles'))
      throw new Error('This key can write. Use a read-only key.')
    return { url: `${apiInfo.storageApi.downloadUrl}/file/${bucket}/${ROOT}`, token: authorizationToken }
  }
}

/** One entry per change instead of one per service: most years repeat the image of the year before. */
function runs({ codes }: Pack): [number, number][][] {
  return Array.from({ length: TILES }, (_, tile) => {
    const changes: [year: number, image: number][] = []
    SERVICE_YEARS.forEach((year, service) => {
      const image = Math.max(-1, codes[tile * SERVICE_YEARS.length + service]! - FIRST_IMAGE)
      if (changes.at(-1)?.[1] !== image) changes.push([year, image])
    })
    return changes
  })
}

/** Whether a sheet can be on show somewhere in a block. Compares the box around the sheet. */
function touches({ zoom, rings }: Sheet, level: number, row: number, column: number): boolean {
  if (level < zoom[0] || level > zoom[1]) return false
  const ring = rings.flat()
  const columns = ring.map(([x]) => columnAt(x, level) / BLOCK)
  const rows = ring.map(([, y]) => rowAt(y, level) / BLOCK)
  return (
    Math.min(...columns) < column + 1 &&
    Math.max(...columns) > column &&
    Math.min(...rows) < row + 1 &&
    Math.max(...rows) > row
  )
}
