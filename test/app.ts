/** Serves the built app and a stand-in bucket for each test, and drives the app the way fingers do. */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { test as base, expect, type Page } from '@playwright/test'
import { type Colour, colourOf, FakeBucket } from './fake.ts'

export { expect }

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

/** Plain static files, like the real site, and the bucket at another address. */
export class Site {
  bucket = new FakeBucket()
  folder = mkdtempSync(join(tmpdir(), 'histokaart-'))
  url = ''
  private files = createServer((request, response) => {
    const name = request.url === '/' ? 'index.html' : request.url!.slice(1)
    try {
      const file = readFileSync(join(this.folder, name))
      response
        .writeHead(200, { 'content-type': TYPES[extname(name)] ?? '', 'cache-control': 'no-store' })
        .end(file)
    } catch {
      response.writeHead(404).end()
    }
  })

  async start() {
    this.url = await listen(this.files, this.url)
    const { access, server } = this.bucket
    access.endpoint = (await listen(server, access.endpoint)).slice(0, -1)
  }
  /** Copies the build and fills in the key, as a deploy does. */
  install() {
    cpSync('dist', this.folder, { recursive: true })
    this.change('index.html', html => html.replace('>{}<', () => `>${JSON.stringify(this.bucket.access)}<`))
  }
  change(name: string, edit: (text: string) => string) {
    const path = join(this.folder, name)
    writeFileSync(path, edit(readFileSync(path, 'utf8')))
  }
  async stop() {
    for (const server of [this.files, this.bucket.server]) {
      server.closeAllConnections()
      await new Promise(done => server.close(done))
    }
  }
}

/** Starts a server on the port it had before, or on any free one. */
async function listen(server: Server, before: string): Promise<string> {
  await new Promise<void>(done => server.listen(before ? Number(new URL(before).port) : 0, '127.0.0.1', done))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
}

export const test = base.extend<{ site: Site; app: App }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names from this pattern.
  site: async ({}, use) => {
    const site = new Site()
    await site.start()
    site.install()
    await use(site)
    await site.stop()
    rmSync(site.folder, { recursive: true })
  },
  app: async ({ page, site }, use) => {
    const app = new App(page)
    await page.goto(site.url)
    await app.shows(1900, 9)
    await use(app)
  },
})

export class App {
  page: Page
  constructor(page: Page) {
    this.page = page
  }

  /** What the phone would come back to. Waits for the app to write it, and touches nothing. */
  async saved(): Promise<{ year: number; x: number; y: number; zoom: number }> {
    await this.page.waitForTimeout(400)
    return this.page.evaluate(() => JSON.parse(localStorage.getItem('histokaart')!))
  }

  /** Waits until the app has nothing left to fetch, also not for later. */
  async idle(bucket: FakeBucket) {
    for (let before = -1; before !== bucket.log.length; await this.page.waitForTimeout(800))
      before = bucket.log.length
  }

  /** Spreads or closes two fingers around the middle of the screen. */
  async pinch(from: number, to: number) {
    await this.finger(1, 'down', 195, 422 - from)
    await this.finger(2, 'down', 195, 422 + from)
    await this.finger(1, 'move', 195, 422 - to)
    await this.finger(2, 'move', 195, 422 + to)
    await this.finger(1, 'up', 195, 422 - to)
    await this.finger(2, 'up', 195, 422 + to)
  }

  colourAt(x: number, y: number): Promise<Colour> {
    return this.page.evaluate(
      ([x, y]) => {
        const canvas = document.querySelector('canvas')!
        const density = canvas.width / canvas.clientWidth
        const { data } = canvas.getContext('2d')!.getImageData(x * density + 2, y * density + 2, 1, 1)
        return [data[0]!, data[1]!, data[2]!] as Colour
      },
      [x, y] as const,
    )
  }

  /** The map of this year and level covers the screen, corners included. */
  async shows(year: number, level: number) {
    for (const [x, y] of [
      [195, 422],
      [3, 3],
      [385, 3],
      [3, 838],
      [385, 838],
    ] as const)
      await expect.poll(() => this.colourAt(x, y), `colour at ${x},${y}`).toEqual(colourOf(year, level))
  }

  /** Sends what a browser sends for a finger. WebKit in Playwright has no real multi-touch. */
  async finger(
    id: number,
    type: 'down' | 'move' | 'up' | 'cancel',
    x: number,
    y: number,
    isPrimary = id === 1,
  ) {
    await this.page.evaluate(
      ({ id, type, x, y, isPrimary }) => {
        const target = type === 'down' ? document.elementFromPoint(x, y)! : document.getElementById('stage')!
        const init = { pointerId: id, isPrimary, clientX: x, clientY: y, bubbles: true, pointerType: 'touch' }
        target.dispatchEvent(new PointerEvent(`pointer${type}`, init))
      },
      { id, type, x, y, isPrimary },
    )
  }

  /** Drags one finger and holds it still before letting go, so no motion follows. */
  async drag(from: [number, number], to: [number, number], id = 1) {
    await this.finger(id, 'down', ...from)
    for (let step = 1; step <= 8; step++)
      await this.finger(
        id,
        'move',
        from[0] + ((to[0] - from[0]) * step) / 8,
        from[1] + ((to[1] - from[1]) * step) / 8,
      )
    await this.page.waitForTimeout(120)
    await this.finger(id, 'up', ...to)
  }

  /** A fast drag that ends while moving. It runs inside the page, so a slow test runner does not slow the finger. */
  async flick(from: [number, number], to: [number, number]) {
    await this.page.evaluate(
      async ([[x, y], [toX, toY]]) => {
        const send = (type: string, part: number) =>
          document.elementFromPoint(x, y)!.dispatchEvent(
            new PointerEvent(`pointer${type}`, {
              pointerId: 1,
              isPrimary: true,
              clientX: x + (toX - x) * part,
              clientY: y + (toY - y) * part,
              bubbles: true,
            }),
          )
        send('down', 0)
        for (let step = 1; step <= 5; step++) {
          await new Promise(done => setTimeout(done, 10))
          send('move', step / 5)
        }
        send('up', 1)
      },
      [from, to] as const,
    )
  }

  async chooseYear(year: number) {
    const { page } = this
    const now = Number(await page.locator('#tab').textContent())
    await page.locator('#band').focus()
    for (let i = 0; i < Math.floor(Math.abs(year - now) / 10); i++)
      await page.keyboard.press(year > now ? 'PageUp' : 'PageDown')
    for (let i = 0; i < Math.abs(year - now) % 10; i++)
      await page.keyboard.press(year > now ? 'ArrowRight' : 'ArrowLeft')
    await expect(page.locator('#tab')).toHaveText(String(year))
  }
}
