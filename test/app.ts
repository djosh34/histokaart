/** Starts a host with the made-up archive for each test and drives the app the way fingers do. */
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as base, expect, type Page } from '@playwright/test'
import { createHost } from '../host/host.ts'
import { type Colour, colourOf, FakeArchive } from './fake.ts'

export { expect }

class Host {
  archive = new FakeArchive()
  folder = mkdtempSync(join(tmpdir(), 'histokaart-'))
  port = 0
  private server?: Server

  constructor() {
    cpSync('dist', this.folder, { recursive: true })
  }
  async start() {
    const server = createHost(this.archive, this.folder)
    this.server = server
    await new Promise<void>(done => server.listen(this.port, '127.0.0.1', done))
    this.port = (server.address() as AddressInfo).port
  }
  async stop() {
    this.server?.closeAllConnections()
    await new Promise(done => this.server?.close(done))
  }
  get url() {
    return `http://127.0.0.1:${this.port}/`
  }
}

export const test = base.extend<{ host: Host; app: App }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright reads the names from this pattern.
  host: async ({}, use) => {
    const host = new Host()
    await host.start()
    await use(host)
    await host.stop()
    rmSync(host.folder, { recursive: true })
  },
  app: async ({ page, host }, use) => {
    const app = new App(page)
    await page.goto(host.url)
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
