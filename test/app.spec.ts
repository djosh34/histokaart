import type { Page } from '@playwright/test'
import { columnAt, metresPerPixel, rowAt } from '../src/catalog.ts'
import { App, expect, type Site, test } from './app.ts'
import { colourOf, EDITIONS, edges, GAPS, SHEET, stripes } from './fake.ts'

/** Metres that one screen pixel covers at the zoom the app starts with. */
const SCALE = metresPerPixel(9)
const YEAR_BAND = 800

test.describe('opening', () => {
  test('works on the oldest Safari that the build is for', async ({ page, site }) => {
    // These came with Safari 17.4.
    await page.addInitScript(() => {
      Reflect.deleteProperty(AbortSignal, 'any')
      Reflect.deleteProperty(Promise, 'withResolvers')
    })
    await page.goto(site.url)
    await new App(page).shows(1900, 9)
  })

  test('starts in Amsterdam in 1900 and names the sheet that is on show', async ({ app }) => {
    await expect(app.page.locator('#tab')).toHaveText('1900')
    await expect(app.page.locator('#series')).toHaveText('Bonnebladen')
    await expect(app.page.locator('#note')).toHaveText('kaart uit 1894')
  })

  test('dates the map by its image when the index is ahead or has a hole', async ({ page, site }) => {
    // The images change in 1902, 1937 and 1961. The index has another edition in 1920, and no sheet from 1925 to 1929 and
    // from 1951 to 1964.
    const early = { ...SHEET, editions: [1894, 1902, 1920], through: 1924 }
    const late = { ...early, editions: [1931], from: 1930, through: 1950 }
    site.bucket.sheets = [early, late, { ...late, editions: [1958, 1975], from: 1965, through: 2000 }]
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    const note = page.locator('#note')
    for (const [year, date] of [
      [1910, 1902],
      [1922, 1902],
      [1927, 1902],
      [1934, 1902],
      [1940, 1931],
      [1970, 1958],
      [1980, 1958],
    ] as const) {
      await app.chooseYear(year)
      await expect(note, String(year)).toHaveText(`kaart uit ${date}`)
      await expect(page.locator('#series')).toHaveText('Bonnebladen')
    }
  })

  test('a second visit shows the same map without fetching an image again', async ({
    app,
    site,
    context,
  }) => {
    await app.drag([200, 300], [120, 400])
    await app.chooseYear(1905)
    await app.shows(1905, 9)
    const before = await app.saved()
    await app.idle(site.bucket)
    await app.page.close()

    site.bucket.log = []
    const second = new App(await context.newPage())
    await second.page.goto(site.url)
    await second.shows(1905, 9)
    expect(await second.saved()).toEqual(before)
    expect(site.bucket.log).toEqual([])
  })

  test('fetches a pack again that was replaced in the archive, and not the others', async ({
    page,
    site,
  }) => {
    // Before the app starts, the phone has two packs that say that there is no map.
    const other = `11/${Math.floor(rowAt(455_413, 11) / 8)}-${Math.floor(columnAt(223_580, 11) / 8) + 1}`
    await page.addInitScript(
      ([other]) => {
        localStorage.setItem('histokaart', '{"year":1932,"x":223580,"y":455413,"zoom":11}')
        const match = Cache.prototype.match
        Cache.prototype.match = function (...request) {
          if (request[0] === 'maps/11/9429-9454' || request[0] === `maps/${other}`)
            return Promise.resolve(new Response(new ArrayBuffer(0)))
          return match.apply(this, request)
        }
      },
      [other],
    )
    await page.goto(site.url)
    const app = new App(page)
    await expect.poll(() => app.colourAt(195, 422)).toEqual(colourOf(1932, 11))
    await app.idle(site.bucket)
    expect(site.bucket.log).toContain('11/9429-9454 tables')
    expect(site.bucket.log).not.toContain(`${other} tables`)
  })

  test('opens without the host after one visit', async ({ app, site, context }) => {
    await app.idle(site.bucket)
    await app.page.close()
    await site.stop()
    const offline = new App(await context.newPage())
    await offline.page.goto(site.url)
    await offline.shows(1900, 9)
    await expect(offline.page.locator('#note')).toHaveText('kaart uit 1894')
    await site.start()
  })
})

test.describe('fingers', () => {
  test('a pinch keeps the place under a finger that stays put', async ({ app }) => {
    const before = await app.saved()
    await app.finger(1, 'down', 95, 422)
    await app.finger(2, 'down', 195, 422)
    await app.finger(2, 'move', 295, 422)
    await app.finger(1, 'up', 95, 422)
    await app.page.waitForTimeout(120)
    await app.finger(2, 'up', 295, 422)
    const after = await app.saved()
    expect(after.zoom).toBeCloseTo(10, 5)
    // Finger 1 is 100 pixels left of the middle, before and after.
    expect(after.x - 100 * metresPerPixel(10)).toBeCloseTo(before.x - 100 * SCALE, 3)
  })

  test('one finger pans the distance it moves', async ({ app }) => {
    const before = await app.saved()
    await app.drag([200, 300], [280, 260])
    const after = await app.saved()
    expect(after.x).toBeCloseTo(before.x - 80 * SCALE, 3)
    expect(after.y).toBeCloseTo(before.y - 40 * SCALE, 3)
    expect(after).toMatchObject({ zoom: 9, year: 1900 })
  })

  test('a finger that was never reported as lifted does not turn the next pan into a zoom', async ({
    app,
  }) => {
    await app.finger(1, 'down', 100, 300)
    await app.finger(2, 'down', 250, 500)
    await app.finger(2, 'move', 260, 520)
    const before = await app.saved()
    // Both releases are lost. The next touch is a new primary finger.
    await app.finger(3, 'down', 200, 300, true)
    await app.finger(3, 'move', 280, 300, true)
    const after = await app.saved()
    expect(after.zoom).toBe(before.zoom)
    expect(after.x).toBeCloseTo(before.x - 80 * metresPerPixel(before.zoom), 3)
  })

  test('leaving the app during a pinch or a year drag leaves nothing behind', async ({ app }) => {
    for (const start of [300, YEAR_BAND]) {
      await app.finger(1, 'down', 200, start)
      await app.finger(1, 'move', 215, start)
      await app.finger(2, 'down', 300, 500)
      await app.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
      await app.page.waitForTimeout(300)
      const before = await app.saved()
      await app.drag([200, 300], [260, 300])
      const after = await app.saved()
      expect(after).toMatchObject({ zoom: before.zoom, year: before.year })
      expect(after.x).toBeCloseTo(before.x - 60 * metresPerPixel(before.zoom), 3)
    }
  })

  for (const [name, first, second] of [
    ['map first', 500, YEAR_BAND],
    ['timeline first', YEAR_BAND, 500],
  ] as const)
    test(`a pinch across map and timeline zooms and keeps the year, ${name}`, async ({ app }) => {
      await app.finger(1, 'down', 200, first)
      await app.finger(2, 'down', 200, second)
      const away = Math.sign(second - first)
      for (let i = 1; i <= 5; i++) {
        await app.finger(1, 'move', 200, first - away * i * 6)
        await app.finger(2, 'move', 200, second + away * i * 6)
      }
      await app.finger(1, 'up', 200, first)
      // The finger that stays pans on.
      const middle = await app.saved()
      expect(middle.zoom).toBeCloseTo(9 + Math.log2(360 / 300), 5)
      await app.finger(2, 'move', 230, second + away * 30)
      await app.page.waitForTimeout(120)
      await app.finger(2, 'up', 230, second + away * 30)
      const after = await app.saved()
      expect(after.x).toBeCloseTo(middle.x - 30 * metresPerPixel(middle.zoom), 3)
      expect(after).toMatchObject({ year: 1900, zoom: middle.zoom })
    })

  test('dragging the tape changes the year and lands on a whole one', async ({ app }) => {
    const before = await app.saved()
    await app.drag([200, YEAR_BAND], [120, YEAR_BAND])
    await expect(app.page.locator('#tab')).toHaveText('1910')
    await app.shows(1910, 9)
    const offset = () =>
      app.page.evaluate(() => new DOMMatrix(getComputedStyle(document.getElementById('tape')!).transform).e)
    await expect.poll(offset).toBe(-(1910 - 1815) * 8)
    expect(await app.saved()).toEqual({ ...before, year: 1910 })
  })

  test('a drag of the width of one year moves one year', async ({ app }) => {
    await app.drag([200, YEAR_BAND], [192, YEAR_BAND])
    await expect(app.page.locator('#tab')).toHaveText('1901')
  })

  test('a tap on the tape rolls to that year', async ({ app }) => {
    await app.finger(1, 'down', 195 + 12 * 8, YEAR_BAND)
    await app.finger(1, 'up', 195 + 12 * 8, YEAR_BAND)
    await expect(app.page.locator('#tab')).toHaveText('1912')
    await app.shows(1912, 9)
  })

  test('a wheel over the tape and then over the map ends the roll after a tap', async ({ app }) => {
    const year = await app.page.evaluate(async () => {
      const wait = (time: number) => new Promise(done => setTimeout(done, time))
      const wheel = (id: string, y: number, deltaY: number) => {
        const init = { deltaY, clientX: 195, clientY: y, bubbles: true, cancelable: true }
        document.getElementById(id)!.dispatchEvent(new WheelEvent('wheel', init))
      }
      const finger = { pointerId: 1, isPrimary: true, bubbles: true, clientX: 195 + 20 * 8, clientY: 800 }
      document.getElementById('band')!.dispatchEvent(new PointerEvent('pointerdown', finger))
      document.getElementById('stage')!.dispatchEvent(new PointerEvent('pointerup', finger))
      await wait(80)
      wheel('band', 800, 5)
      await wait(40)
      wheel('map', 300, 1)
      await wait(400)
      return Number(document.getElementById('tab')!.textContent)
    })
    expect(year).toBeLessThan(1920)
    await app.shows(year, 9)
  })

  for (const interrupt of ['a touch on the map', 'leaving the app'])
    test(`${interrupt} ends the roll after a tap on the tape`, async ({ app }) => {
      await app.finger(1, 'down', 195 + 20 * 8, YEAR_BAND)
      // One call into the page, so that the roll of 0.3 seconds is still going on.
      const year = await app.page.evaluate(async leave => {
        const stage = document.getElementById('stage')!
        const finger = { pointerId: 1, isPrimary: true, bubbles: true }
        stage.dispatchEvent(new PointerEvent('pointerup', { ...finger, clientX: 195 + 20 * 8, clientY: 800 }))
        await new Promise(done => setTimeout(done, 80))
        if (leave) document.dispatchEvent(new Event('visibilitychange'))
        else {
          const map = document.getElementById('map')!
          map.dispatchEvent(new PointerEvent('pointerdown', { ...finger, clientX: 200, clientY: 300 }))
          stage.dispatchEvent(new PointerEvent('pointerup', { ...finger, clientX: 200, clientY: 300 }))
        }
        return document.getElementById('tab')!.textContent
      }, interrupt === 'leaving the app')
      expect(Number(year)).toBeLessThan(1920)
      await app.drag([200, 300], [260, 300])
      await app.page.waitForTimeout(400)
      await expect(app.page.locator('#tab')).toHaveText(year!)
    })

  test('a flick glides on and a touch stops it', async ({ app }) => {
    const before = await app.saved()
    await app.flick([200, 300], [275, 300])
    // Frames, not milliseconds: a busy machine draws few of them.
    await app.page.evaluate(async () => {
      for (let i = 0; i < 9; i++) await new Promise(requestAnimationFrame)
    })
    await app.finger(1, 'down', 200, 300)
    const stopped = await app.saved()
    expect(stopped.x).toBeLessThan(before.x - 85 * SCALE)
    expect((await app.saved()).x).toBe(stopped.x)
  })

  test('zooms far past the finest image without asking for more levels', async ({ app, site }) => {
    for (let i = 0; i < 3; i++) {
      await app.finger(1, 'down', 195, 380)
      await app.finger(2, 'down', 195, 420)
      await app.finger(1, 'move', 195, 200)
      await app.finger(2, 'move', 195, 600)
      await app.finger(1, 'up', 195, 200)
      await app.finger(2, 'up', 195, 600)
    }
    await app.shows(1900, 11)
    expect((await app.saved()).zoom).toBe(16)
    expect(site.bucket.images().filter(line => Number(line.split('/')[0]) > 11)).toEqual([])
  })
})

test.describe('images', () => {
  test('never shows two maps next to each other, whatever someone does and however slow it is', async ({
    app,
    site,
  }) => {
    test.slow()
    let seed = 7
    site.bucket.onImage = () => {
      seed = (seed * 16_807) % 2_147_483_647
      return new Promise(done => setTimeout(done, seed % 300))
    }
    // Looks at 45 places on the screen in every frame, and keeps what differs from the frame before.
    await app.page.evaluate(() => {
      const canvas = document.querySelector('canvas')!
      const small = Object.assign(document.createElement('canvas'), { width: 5, height: 9 })
      const context = small.getContext('2d', { willReadFrequently: true })!
      context.imageSmoothingEnabled = false
      const frames: string[] = []
      Object.assign(window, { frames })
      const look = () => {
        context.drawImage(canvas, 0, 0, 5, 9)
        const { data } = context.getImageData(0, 0, 5, 9)
        const colours = Array.from({ length: 45 }, (_, i) => data.slice(4 * i, 4 * i + 3).join())
        const frame = [...new Set(colours)].join(' ')
        if (frame !== frames.at(-1)) frames.push(frame)
        requestAnimationFrame(look)
      }
      look()
    })
    for (let round = 0; round < 2; round++) {
      await app.flick([350, 300], [60, 500])
      await app.pinch(200, 60)
      await app.page.waitForTimeout(1200)
      await app.pinch(200, 60)
      await app.flick([200, 200], [200, 600])
      await app.chooseYear(1940)
      await app.page.waitForTimeout(150)
      await app.chooseYear(1970)
      await app.pinch(60, 200)
      await app.pinch(60, 200)
      await app.page.waitForTimeout(1500)
      await app.pinch(200, 60)
      await app.page.waitForTimeout(1500)
      await app.chooseYear(1900)
      await app.page.waitForTimeout(1500)
      await app.pinch(60, 200)
    }
    await app.shows(1900, 9)
    const frames = await app.page.evaluate(() => (window as unknown as { frames: string[] }).frames)
    const maps = new Set(
      EDITIONS.flatMap(year => Array.from({ length: 12 }, (_, level) => colourOf(year, level).join())),
    )
    const shown = frames.map(frame => frame.split(' ').filter(colour => maps.has(colour)))
    expect(new Set(shown.flat()).size, 'different maps came by').toBeGreaterThan(2)
    expect(shown.filter(colours => colours.length > 1)).toEqual([])
  })

  test('a zoom out keeps the map until the next one is there', async ({ page, site }) => {
    let isStuck = true
    site.bucket.onImage = async ({ level }) => {
      while (isStuck && level === 7) await new Promise(done => setTimeout(done, 50))
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await app.pinch(200, 50)
    await expect(page.locator('#note')).toHaveText('kaart uit 1894, laadt…')
    expect(await app.colourAt(195, 422)).toEqual(colourOf(1900, 9))
    isStuck = false
    await app.shows(1900, 7)
  })

  test('on a slow line a mostly empty screen gives way to a map that covers more', async ({ page, site }) => {
    const below = Math.floor(rowAt(487_400, 6)) + 1
    site.bucket.onImage = ({ level, row }) => {
      if (level === 7 || level === 8 || (level === 6 && row === below)) return new Promise(() => {})
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await app.pinch(200, 50)
    await app.pinch(100, 50)
    await expect.poll(() => app.colourAt(195, 422)).toEqual(colourOf(1900, 6))
    await expect.poll(() => app.colourAt(3, 3)).toEqual(colourOf(1900, 6))
  })

  test('once the screen is done, the next steps come to the phone: along, in, out and other years', async ({
    app,
    site,
  }) => {
    await app.idle(site.bucket)
    await site.stop()
    await app.drag([350, 300], [10, 300])
    await app.shows(1900, 9)
    await app.drag([10, 300], [350, 300])
    await app.pinch(100, 200)
    await app.shows(1900, 10)
    await app.pinch(200, 50)
    await app.shows(1900, 8)
    await app.pinch(100, 200)
    for (const year of [1902, 1910, 1890]) {
      await app.chooseYear(year)
      await app.shows(year, 9)
      await app.chooseYear(1900)
    }
    await site.start()
  })

  test('neighbouring images come together, in a few requests', async ({ site, page }) => {
    // The first screen. Preloading waits for the one image that does not come.
    site.bucket.onImage = ({ level }) => {
      if (level === 8) return new Promise(() => {})
    }
    await page.goto(site.url)
    await new App(page).shows(1900, 9)
    expect(site.bucket.images().length).toBeGreaterThanOrEqual(3 * site.bucket.requests)
  })

  test('a new screen does not wait for what lies outside it', async ({ page, site }) => {
    // The images right of the screen lie in other packs, one request per row. They and other levels never arrive.
    const right = Math.ceil(columnAt(121_700, 9) / 8) * 8
    site.bucket.onImage = ({ level, column }) => {
      if (level !== 9 || column >= right) return new Promise(() => {})
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await page.waitForTimeout(500)
    await app.chooseYear(1940)
    await expect.poll(() => app.colourAt(195, 422), { timeout: 3000 }).toEqual(colourOf(1940, 9))
  })

  test('requests for earlier years that hang do not hold back the next one', async ({ app, site }) => {
    await app.idle(site.bucket)
    site.bucket.onImage = ({ edition }) => {
      if (edition >= 1961) return new Promise(() => {})
    }
    for (const year of [1970, 2010]) {
      await app.chooseYear(year)
      await app.page.waitForTimeout(500)
    }
    await app.chooseYear(1940)
    await expect.poll(() => app.colourAt(195, 422), { timeout: 4000 }).toEqual(colourOf(1940, 9))
  })

  test('on a slow connection a new screen stops the preloading', async ({ page, site }) => {
    let preloading = 0
    site.bucket.onImage = ({ edition }) => {
      if (edition === 1894 || edition === 1937) return
      preloading++
      return new Promise(() => {})
    }
    let stopped = 0
    page.on('requestfailed', () => stopped++)
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await expect.poll(() => preloading).toBeGreaterThan(0)
    await page.waitForTimeout(1200)
    await app.chooseYear(1940)
    await app.shows(1940, 9)
    expect(stopped).toBeGreaterThan(0)
  })

  test('a preload that hangs does not keep its images from the screen', async ({ page, site }) => {
    let hangs = true
    site.bucket.onImage = ({ edition }) => {
      if (edition === 1902 && hangs) return new Promise(() => {})
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await expect.poll(() => site.bucket.images().length).toBeGreaterThan(60)
    await page.waitForTimeout(1500)
    hangs = false
    await app.chooseYear(1910)
    await expect.poll(() => app.colourAt(195, 422), { timeout: 5000 }).toEqual(colourOf(1910, 9))
  })

  test('without a connection the app becomes quiet', async ({ app, site }) => {
    await app.idle(site.bucket)
    await site.stop()
    await app.chooseYear(1950)
    let requests = 0
    app.page.on('request', () => requests++)
    // Failed images wait longer after every try. Preloading does not try at all.
    await app.page.waitForTimeout(8000)
    requests = 0
    await app.page.waitForTimeout(6000)
    expect(requests).toBeLessThan(30)
    await site.start()
  })

  test('after preloading failed, the screen can still ask for the same images at once', async ({
    page,
    site,
  }) => {
    site.bucket.onImage = ({ edition }) => {
      if (edition === 1902) throw new Error('refused by the test')
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await app.idle(site.bucket)
    site.bucket.onImage = () => {}
    await app.chooseYear(1902)
    await expect.poll(() => app.colourAt(195, 422), { timeout: 1500 }).toEqual(colourOf(1902, 9))
  })

  test('a storage that hangs does not keep the map away', async ({ page, site }) => {
    await page.addInitScript(() => {
      Cache.prototype.match = () => new Promise(() => {})
    })
    await page.goto(site.url)
    await new App(page).shows(1900, 9)
  })

  test('one damaged image does not keep its neighbours away', async ({ page, site }) => {
    // Each request for several images loses its first one.
    site.bucket.onBytes = bytes =>
      bytes.length > 20_000 && bytes[0] === 0x89 ? bytes.fill(0, 0, 100) : bytes
    await page.goto(site.url)
    const app = new App(page)
    const colours = async () =>
      (await Promise.all([80, 195, 310].map(x => app.colourAt(x, 422)))).map(colour => colour.join())
    await expect.poll(colours).toContain(colourOf(1900, 9).join())
    site.bucket.onBytes = bytes => bytes
    await app.shows(1900, 9)
  })

  for (const from of ['the phone', 'the bucket'])
    test(`an image from ${from} that never finishes decoding is tried again`, async ({ page, site }) => {
      const app = new App(page)
      if (from === 'the phone') {
        await page.goto(site.url)
        await app.shows(1900, 9)
        await app.idle(site.bucket)
      }
      await page.addInitScript(() => {
        const decode = window.createImageBitmap
        let count = 0
        window.createImageBitmap = ((file: Blob) =>
          count++ ? decode(file) : new Promise(() => {})) as typeof createImageBitmap
      })
      await page.goto(site.url)
      await app.shows(1900, 9)
    })

  test('on a large screen the app comes to rest too', async ({ page, site }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.addInitScript(() => {
      const decode = window.createImageBitmap
      Object.assign(window, { decoded: 0 })
      window.createImageBitmap = ((file: Blob) => {
        ;(window as unknown as { decoded: number }).decoded++
        return decode(file)
      }) as typeof createImageBitmap
      // The smallest tiles, so the largest number of them.
      localStorage.setItem('histokaart', '{"year":1900,"x":121700,"y":487400,"zoom":9.25}')
    })
    await page.goto(site.url)
    await new App(page).idle(site.bucket)
    const decoded = () => page.evaluate(() => (window as unknown as { decoded: number }).decoded)
    const before = await decoded()
    await page.waitForTimeout(1000)
    expect(await decoded()).toBe(before)
  })

  test('on a large screen one level out is ready in memory', async ({ page, site }) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    await page.addInitScript(() => {
      localStorage.setItem('histokaart', '{"year":1900,"x":121700,"y":487400,"zoom":9.25}')
    })
    await page.goto(site.url)
    const app = new App(page)
    await app.idle(site.bucket)
    // From here on neither the phone nor the bucket gives anything.
    await page.evaluate(() => {
      Cache.prototype.match = () => new Promise(() => {})
      window.fetch = () => new Promise(() => {})
    })
    await app.finger(1, 'down', 960, 340)
    await app.finger(2, 'down', 960, 740)
    await app.finger(1, 'move', 960, 440)
    await app.finger(2, 'move', 960, 640)
    for (const [x, y] of [
      [960, 540],
      [3, 3],
      [1915, 3],
      [3, 1075],
      [1915, 1075],
    ] as const)
      await expect.poll(() => app.colourAt(x, y), `colour at ${x},${y}`).toEqual(colourOf(1900, 9))
  })

  test('a storage that was slow once still shows its maps without a connection', async ({
    app,
    site,
    context,
  }) => {
    await app.idle(site.bucket)
    await app.page.close()
    await site.stop()
    const offline = new App(await context.newPage())
    await offline.page.addInitScript(() => {
      const match = Cache.prototype.match
      const start = performance.now()
      Cache.prototype.match = async function (...request) {
        const isImage = /maps\/\d+\/\d+-\d+\/\d+$/.test(String(request[0]))
        if (isImage && performance.now() - start < 2000) await new Promise(done => setTimeout(done, 2500))
        return match.apply(this, request)
      }
    })
    await offline.page.goto(site.url)
    await offline.shows(1900, 9)
    await site.start()
  })

  test('damaged tables on the phone are fetched again', async ({ app, site }) => {
    await app.idle(site.bucket)
    await app.page.evaluate(async () => {
      for (const name of (await caches.keys()).filter(name => name.startsWith('histokaart-maps-'))) {
        const cache = await caches.open(name)
        for (const request of await cache.keys())
          if (/maps\/9\/\d+-\d+$/.test(request.url))
            await cache.put(request, new Response(new Uint8Array(512)))
      }
    })
    await app.page.reload()
    await app.shows(1900, 9)
  })

  test('in a half-copied level the nearby years come at the sharpest level there is', async ({
    page,
    site,
  }) => {
    site.bucket.onPack = (level, pack) => (level > 8 ? undefined : pack)
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 8)
    await app.idle(site.bucket)
    await site.stop()
    await app.chooseYear(1902)
    await app.shows(1902, 8)
    await site.start()
  })

  test('returning to a place again and again always shows the map', async ({ app, site }) => {
    const away = async (direction: number) => {
      for (let i = 0; i < 4; i++) await app.drag([195 - 150 * direction, 300], [195 + 150 * direction, 300])
      await app.shows(1900, 9)
    }
    for (const direction of [1, -1]) {
      await away(direction)
      await app.idle(site.bucket)
    }
    // Without the bucket: everything has to come from the phone.
    await site.stop()
    for (let trip = 0; trip < 3; trip++) {
      await away(1)
      await away(-1)
    }
    await site.start()
  })

  test('a gap in the source shows the grid, also when zoomed in deep', async ({ app, site }) => {
    site.bucket.onPack = () => GAPS
    await app.page.evaluate(() =>
      localStorage.setItem('histokaart', '{"year":1900,"x":20000,"y":600000,"zoom":13.4}'),
    )
    // `pagehide` would save the current view over it, so open a fresh page.
    const page = await app.page.context().newPage()
    await page.goto(site.url)
    await expect(page.locator('#series')).toHaveText('Geen kaart op deze plek')
    const colours = await page.evaluate(() => {
      const canvas = document.querySelector('canvas')!
      const rows = [100, canvas.height - 400].map(
        y => canvas.getContext('2d')!.getImageData(0, y, canvas.width, 1).data,
      )
      return rows.map(data => {
        let lines = 0
        for (let i = 4; i < data.length; i += 4) if (data[i] !== data[i - 4]) lines++
        return lines
      })
    })
    for (const lines of colours) expect(lines).toBeGreaterThan(8)
  })

  test('a gap in the next map shows the grid, once that map is there', async ({ page, site }) => {
    let isLate = true
    site.bucket.onPack = (level, pack) => (level === 10 ? stripes(level) : pack)
    site.bucket.onImage = async ({ level }) => {
      while (isLate && level === 10) await new Promise(done => setTimeout(done, 50))
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await app.pinch(50, 100)
    // Tiles are 256 pixels high now, so one of these two is in a gap.
    const at = async (level: number) => {
      const colours = [await app.colourAt(195, 330), await app.colourAt(195, 586)]
      return colours.filter(colour => colour.join() === colourOf(1900, level).join()).length
    }
    await page.waitForTimeout(500)
    expect(await at(9), 'the map before stays').toBe(2)
    isLate = false
    await expect.poll(() => at(10)).toBe(1)
    expect(await at(9)).toBe(0)
  })

  test('a damaged image is fetched again, not kept', async ({ page, site }) => {
    site.bucket.damaged = true
    await page.goto(site.url)
    await expect(page.locator('#series')).toHaveText('Geen verbinding')
    site.bucket.damaged = false
    await page.reload()
    await new App(page).shows(1900, 9)
  })

  test('a missing pack in a finished level is a gap, also offline', async ({ page, site, context }) => {
    site.bucket.onPack = () => undefined
    site.bucket.complete = [9]
    await page.goto(site.url)
    await expect(page.locator('#series')).toHaveText('Geen kaart op deze plek')
    await page.waitForTimeout(500)
    await page.close()
    await site.stop()
    const offline = await context.newPage()
    await offline.goto(site.url)
    await expect(offline.locator('#series')).toHaveText('Geen kaart op deze plek')
    await site.start()
  })

  test('a place that was not copied yet shows the finest coarser map there is', async ({ page, site }) => {
    site.bucket.onPack = (level, pack) => (level > 6 ? undefined : pack)
    await page.goto(site.url)
    await new App(page).shows(1900, 6)
    await expect(page.locator('#series')).toHaveText('Topografische kaart 1:200.000')
    const images = () => new Set(site.bucket.images().map(line => Number(line.split('/')[0])))
    await expect.poll(images, 'the finest map, and those for zooming out').toEqual(new Set([6, 5, 4, 3]))
  })

  test('at the edge of a half-copied level the whole screen shows the sharpest lower level', async ({
    page,
    site,
  }) => {
    // The middle of the screen lies on the edge of two packs. At level 9 only the right one is there.
    const [left, right] = ['-2355', '-2356']
    const x = 121_700 + (2356 * 8 - columnAt(121_700, 9)) * 256 * SCALE
    await page.addInitScript(x => {
      localStorage.setItem('histokaart', JSON.stringify({ year: 1900, x, y: 487_400, zoom: 9 }))
    }, x)
    site.bucket.complete = [0, 1, 2, 3, 4, 5, 6, 7]
    site.bucket.onPack = (level, pack, name) =>
      (level === 9 && !name.endsWith(right)) || level === 8 ? undefined : pack
    await page.goto(site.url)
    const app = new App(page)
    // One map at a time: the level that covers the whole screen.
    await app.shows(1900, 7)

    // The missing half is copied while the app is closed.
    await page.close()
    expect(site.bucket.log.filter(line => line.includes(left))).not.toEqual([])
    site.bucket.onPack = (_level, pack) => pack
    const later = new App(await page.context().newPage())
    await later.page.addInitScript(x => {
      localStorage.setItem('histokaart', JSON.stringify({ year: 1900, x, y: 487_400, zoom: 9 }))
    }, x)
    await later.page.goto(site.url)
    await later.shows(1900, 9)
  })

  test('a map that mostly fails gives way to a coarser one, or else to the one before', async ({
    app,
    site,
  }) => {
    await app.idle(site.bucket)
    const middle = Math.floor(rowAt(487_400, 9))
    // Of 1970 only level 9 fails, and of 2010 everything, apart from one row of images.
    site.bucket.onImage = ({ edition, level, row }) => {
      const fails = edition === 2000 || (edition === 1961 && level === 9)
      if (fails && !(level === 9 && row === middle)) throw new Error('refused by the test')
    }
    await app.chooseYear(1970)
    await app.shows(1970, 8)
    await app.chooseYear(1900)
    await app.shows(1900, 9)
    await app.chooseYear(2010)
    await expect(app.page.locator('#note')).toHaveText('kaart uit 1894, geen verbinding')
    await app.page.waitForTimeout(1000)
    await app.shows(1900, 9)
    site.bucket.onImage = () => {}
    await app.shows(2010, 9)
  })

  test('an image that fails leaves a gap in the new map, not a piece of the old one', async ({
    app,
    site,
  }) => {
    await app.idle(site.bucket)
    const middle = Math.floor(rowAt(487_400, 9))
    site.bucket.onImage = ({ edition, row }) => {
      if (edition === 1961 && row === middle) throw new Error('refused by the test')
    }
    await app.chooseYear(1970)
    await expect.poll(() => app.colourAt(3, 3)).toEqual(colourOf(1970, 9))
    const colour = await app.colourAt(195, 422)
    expect(colour).not.toEqual(colourOf(1900, 9))
    expect(colour).not.toEqual(colourOf(1970, 9))
    site.bucket.onImage = () => {}
    await app.shows(1970, 9)
  })

  test.describe('a gap in the middle of the screen', () => {
    /** Maps from this row of packs on, and gaps above it. The index knows no sheet there. */
    const first = Math.ceil(rowAt(487_400, 9) / 8)
    /** The pack on the right starts 100 pixels from the middle. Its images do not come, so the app keeps loading. */
    const right = Math.ceil(columnAt(121_700, 9) / 8)
    /** Opens the app with the edge of the map so many pixels below the middle. */
    async function open(page: Page, site: Site, below: number) {
      site.bucket.onPack = (_level, pack, name) =>
        Number(name.split(/[/-]/)[1]) < first && name.startsWith('9/') ? GAPS : pack
      site.bucket.sheets = []
      site.bucket.onImage = ({ level, column }) => {
        if (level === 9 && column >= right * 8) return new Promise(() => {})
      }
      const x = 121_700 + (right * 8 - columnAt(121_700, 9)) * 256 * SCALE - 100 * SCALE
      const y = 487_400 + (rowAt(487_400, 9) - first * 8) * 256 * SCALE + below * SCALE
      const view = JSON.stringify({ year: 1900, x, y, zoom: 9 })
      await page.addInitScript(view => localStorage.setItem('histokaart', view), view)
      await page.goto(site.url)
      await expect.poll(() => new App(page).colourAt(195, 422 + below + 40)).toEqual(colourOf(1900, 9))
    }
    const series = (page: Page) => expect(page.locator('#series'))

    for (const below of [150, 370])
      test(`gets no name from a map that starts ${below} pixels below it`, async ({ page, site }) => {
        await open(page, site, below)
        await series(page).toHaveText('Geen kaart op deze plek')
        await page.waitForTimeout(1500)
        await series(page).toHaveText('Geen kaart op deze plek')
      })

    test('loses the name of a map of which only a strip behind the timeline is left', async ({
      page,
      site,
    }) => {
      await open(page, site, -100)
      await series(page).toHaveText('Topografische Militaire Kaart & Bonnebladen')
      const app = new App(page)
      await app.drag([195, 200], [195, 400])
      await series(page).toHaveText('Topografische Militaire Kaart & Bonnebladen')
      await app.drag([195, 200], [195, 470])
      await series(page).toHaveText('Geen kaart op deze plek')
    })

    test('is also where the image is transparent', async ({ page, site }) => {
      site.bucket.onPack = level => edges(level)
      site.bucket.sheets = []
      // The middle of the screen lies 40 pixels above the map in its tile.
      const y = 487_400 + ((rowAt(487_400, 9) % 1) * 256 - 88) * SCALE
      const view = JSON.stringify({ year: 1900, x: 121_700, y, zoom: 9 })
      await page.addInitScript(view => localStorage.setItem('histokaart', view), view)
      await page.goto(site.url)
      const app = new App(page)
      await expect.poll(() => app.colourAt(195, 472)).toEqual(colourOf(1900, 9))
      await series(page).toHaveText('Geen kaart op deze plek')
      await app.drag([195, 400], [195, 350])
      await series(page).toHaveText('Topografische Militaire Kaart & Bonnebladen')
      await app.drag([195, 350], [195, 400])
      await series(page).toHaveText('Geen kaart op deze plek')
    })

    for (const [images, text] of [
      ['a map', 'Topografische Militaire Kaart & Bonnebladen'],
      ['nothing', 'Geen kaart op deze plek'],
    ] as const)
      test(`on the edge between two tiles, ${images} at the start of the lower one counts`, async ({
        page,
        site,
      }) => {
        if (images === 'nothing') site.bucket.onPack = level => edges(level)
        site.bucket.sheets = []
        // The middle is exactly where one row of tiles ends and the next one starts.
        const y = 31_112_400 - Math.floor(rowAt(487_400, 9)) * 256 * SCALE
        expect(rowAt(y, 9) % 1).toBe(0)
        const view = JSON.stringify({ year: 1900, x: 121_700, y, zoom: 9 })
        await page.addInitScript(view => localStorage.setItem('histokaart', view), view)
        await page.goto(site.url)
        await expect.poll(() => new App(page).colourAt(195, 412)).toEqual(colourOf(1900, 9))
        await series(page).toHaveText(text)
      })

    test('loses the words about loading', async ({ page, site }) => {
      let release = () => {}
      const late = new Promise<void>(done => {
        release = done
      })
      await page.route(new RegExp(`/9/${first - 1}-${right - 1}[?]`), async route => {
        await late
        await route.continue()
      })
      await open(page, site, 150)
      await expect(page.locator('#note')).toHaveText('laadt…')
      release()
      await series(page).toHaveText('Geen kaart op deze plek')
    })
  })

  test('the label keeps its name where nothing has arrived yet', async ({ app, site }) => {
    await app.idle(site.bucket)
    site.bucket.onImage = () => new Promise(() => {})
    // To a pack of which nothing was asked for yet, on the same sheet.
    for (let i = 0; i < 7; i++) await app.drag([380, 300], [10, 300])
    await expect(app.page.locator('#note')).toHaveText('kaart uit 1894, laadt…')
    await expect(app.page.locator('#series')).toHaveText('Bonnebladen')
    for (const x of [3, 195, 385]) expect(await app.colourAt(x, 300)).not.toEqual(colourOf(1900, 9))
  })

  test('while a year loads, the label names the map on screen and says what is coming', async ({
    page,
    site,
  }) => {
    site.bucket.onPack = (level, pack) => (level === 9 ? undefined : pack)
    site.bucket.onImage = ({ edition }) => {
      if (edition !== 1894) return new Promise(() => {})
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 8)
    const series = await page.locator('#series').textContent()
    await app.chooseYear(1910)
    await expect(page.locator('#note')).toHaveText('1910 laadt…')
    await expect(page.locator('#series')).toHaveText(series!)
  })

  test('a place that is copied later appears when the app comes back to the front', async ({
    page,
    site,
  }) => {
    site.bucket.onPack = (level, pack) => (level > 8 ? undefined : pack)
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 8)
    site.bucket.onPack = (_level, pack) => pack
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await app.shows(1900, 9)
  })

  test('offline, a level that was never fetched shows the coarser map from the phone', async ({
    app,
    site,
    context,
  }) => {
    await app.idle(site.bucket)
    await app.page.close()
    await site.stop()
    const offline = new App(await context.newPage())
    await offline.page.addInitScript(() => {
      localStorage.setItem('histokaart', '{"year":1900,"x":121700,"y":487400,"zoom":11}')
    })
    await offline.page.goto(site.url)
    await offline.shows(1900, 10)
    await expect(offline.page.locator('#note')).toHaveText('kaart uit 1894, geen verbinding')
    await site.start()
  })

  test('a new year waits until it covers the screen', async ({ app, site }) => {
    // The top and the bottom of the screen lie in two packs. The bottom comes late.
    let isLate = true
    const edge = Math.ceil(rowAt(487_400, 9) / 8)
    site.bucket.onImage = async ({ edition, row }) => {
      while (isLate && edition === 1937 && row >> 3 === edge) await new Promise(done => setTimeout(done, 50))
    }
    await app.chooseYear(1940)
    await expect(app.page.locator('#note')).toHaveText('kaart uit 1894, 1940 laadt…')
    await app.shows(1900, 9)
    isLate = false
    await app.shows(1940, 9)
  })

  test('a slow year never swaps the map for an empty grid, however long the app was idle', async ({
    app,
    site,
  }) => {
    await app.page.waitForTimeout(3500)
    site.bucket.onImage = ({ number }) => {
      if (number % 2) return new Promise(done => setTimeout(done, 1500))
    }
    await app.chooseYear(1903)
    for (let i = 0; i < 8; i++) {
      expect(await app.colourAt(195, 300)).not.toEqual([207, 212, 198])
      await app.page.waitForTimeout(150)
    }
    await app.shows(1903, 9)
  })

  test('without a connection a coarser map of the chosen year comes before a sharp one of another', async ({
    app,
    site,
  }) => {
    await app.pinch(200, 50)
    await app.chooseYear(1940)
    await app.shows(1940, 7)
    await app.idle(site.bucket)
    await app.chooseYear(1900)
    await app.pinch(50, 200)
    await app.shows(1900, 9)
    await site.stop()
    await app.chooseYear(1940)
    await app.shows(1940, 8)
    await expect(app.page.locator('#note')).toContainText('geen verbinding')
    await site.start()
  })

  test('50 km from the last map and without a connection, the label does not name a map', async ({
    app,
    site,
  }) => {
    await site.stop()
    for (let i = 0; i < 14; i++) await app.drag([195, 700], [195, 100])
    await expect(app.page.locator('#series')).toHaveText('Geen verbinding')
    await site.start()
  })

  test('without a connection the old map stays, is named as such, and the new one comes by itself', async ({
    page,
    site,
  }) => {
    // Nothing of other years, so that 1900 is all there is.
    site.bucket.onImage = ({ edition }) => {
      if (edition !== 1894) return new Promise(() => {})
    }
    await page.goto(site.url)
    const app = new App(page)
    await app.shows(1900, 9)
    await site.stop()
    site.bucket.onImage = () => {}
    await app.chooseYear(1940)
    await expect(app.page.locator('#note')).toHaveText('kaart uit 1894, geen verbinding')
    await app.shows(1900, 9)
    await site.start()
    await app.page.evaluate(() => dispatchEvent(new Event('online')))
    await app.shows(1940, 9)
    await expect(app.page.locator('#note')).toHaveText('')
  })
})

test.describe('updates', () => {
  test('offers a new version when it is complete, and keeps the view', async ({ app, site }) => {
    const notice = app.page.locator('#update')
    await app.page.evaluate(() => navigator.serviceWorker.ready)
    await expect.poll(() => app.page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
    await expect(notice).toBeHidden()
    await app.drag([200, 300], [280, 260])
    const before = await app.saved()

    const toFront = () => app.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    site.change('sw.js', code => code.replace('icon-180.png', 'missing.png'))
    await toFront()
    await app.page.waitForTimeout(700)
    await expect(notice, 'an incomplete version is not offered').toBeHidden()

    site.change('sw.js', code => code.replace('missing.png', 'icon-180.png').replace(/[0-9a-f]{12}/, '$&2'))
    site.change('index.html', html => html.replace('<title>', '<title>2 '))
    await toFront()
    await expect(notice).toBeVisible()
    await app.page.locator('#update-later').click()
    await expect(notice).toBeHidden()
    await toFront()
    await app.page.waitForTimeout(500)
    await expect(notice, 'later means later').toBeHidden()

    await app.page.reload()
    await expect(app.page).toHaveTitle('Histokaart')
    await app.page.locator('#update-now').click()
    await expect(app.page).toHaveTitle('2 Histokaart')
    await app.shows(1900, 9)
    expect(await app.saved()).toEqual(before)
    await expect(notice).toBeHidden()
  })

  test('keeps the maps on the phone when they move to another bucket', async ({ app, site, context }) => {
    await expect.poll(() => app.page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true)
    await app.idle(site.bucket)
    site.bucket.log = []
    Object.assign(site.bucket.access, { bucket: 'maps-elsewhere', keyID: 'SCWfake', applicationKey: 'new' })
    site.install()
    site.change('sw.js', code => code.replace(/[0-9a-f]{12}/, '$&2'))
    await app.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await app.page.locator('#update-now').click()
    const access = app.page.locator('#access')
    await expect.poll(() => access.textContent().catch(() => '')).toContain('maps-elsewhere')
    await app.shows(1900, 9)
    await app.idle(site.bucket)
    await app.page.close()

    const later = new App(await context.newPage())
    await later.page.goto(site.url)
    await later.shows(1900, 9)
    await later.idle(site.bucket)
    expect(site.bucket.log, 'nothing is fetched again').toEqual([])
    // What is not on the phone yet comes from the new bucket.
    await later.chooseYear(1970)
    await later.shows(1970, 9)
    expect(site.bucket.images().length).toBeGreaterThan(0)
  })
})

test('credits open over the update notice and end above the timeline', async ({ app }) => {
  await app.page.evaluate(() => {
    document.getElementById('update')!.hidden = false
  })
  for (const size of [
    { width: 320, height: 568 },
    { width: 390, height: 844 },
    { width: 700, height: 320 },
  ]) {
    await app.page.setViewportSize(size)
    await app.page.locator('summary').click()
    await expect(app.page.locator('#update')).toBeHidden()
    const panel = (await app.page.locator('#credits div').boundingBox())!
    const time = (await app.page.locator('#time').boundingBox())!
    expect(panel.x).toBeGreaterThanOrEqual(0)
    expect(panel.y + panel.height).toBeLessThanOrEqual(time.y)
    await app.page.locator('summary').click()
    await expect(app.page.locator('#update')).toBeVisible()
  }
})
