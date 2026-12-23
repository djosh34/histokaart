/** What the archive is made of: the RD tile grid, the map series per year and zoom, and the sheets. */

export const FIRST_YEAR = 1815
export const LAST_YEAR = 2026

/** Dutch RD metres (EPSG:28992). `zoom` is a fractional tile level at one image pixel per CSS pixel. */
export type View = { x: number; y: number; zoom: number }

const ORIGIN_X = -30515500
const ORIGIN_Y = 31112400
const METRES_PER_PIXEL_0 = 3251.206502413005
export const TILE = 256
export const MAX_LEVEL = 11
/** Lookups cover blocks of 8 by 8 tiles. */
export const BLOCK = 8

export const metresPerPixel = (zoom: number) => METRES_PER_PIXEL_0 / 2 ** zoom
/** Columns and rows are fractional: the whole part is the tile, the rest the position inside it. */
export const columnAt = (x: number, level: number) => (x - ORIGIN_X) / (TILE * metresPerPixel(level))
export const rowAt = (y: number, level: number) => (ORIGIN_Y - y) / (TILE * metresPerPixel(level))
export const levelFor = (zoom: number) => Math.min(MAX_LEVEL, Math.max(0, Math.round(zoom + 0.3)))

/** Each row holds from its first year on: national overview, regional, 1:50.000 and finest maps. */
const SERIES: [number, string, string, string, string][] = [
  [1815, 'Postroutekaart', 'Postroutekaart', 'Krayenhoffkaart', 'Krayenhoffkaart & Tranchotkaart'],
  [
    1816,
    'Algemene Kaart Nederland',
    'Algemene Kaart Nederland',
    'Krayenhoffkaart',
    'Krayenhoffkaart & Tranchotkaart',
  ],
  [
    1836,
    'Algemene Kaart Nederland',
    'Algemene Kaart Nederland',
    'Nettekeningen',
    'Nettekeningen & Tranchotkaart',
  ],
  [
    1850,
    'Algemene Kaart Nederland',
    'Algemene Kaart Nederland',
    'Topografische Militaire Kaart',
    'Topografische Militaire Kaart',
  ],
  [
    1864,
    'Algemene Kaart Nederland',
    'Algemene Kaart Nederland',
    'Topografische Militaire Kaart',
    'Topografische Militaire Kaart & Bonnebladen',
  ],
  [
    1867,
    'Algemene Kaart Nederland',
    'Topografische Militaire Kaart & Topografische kaart 1:200.000',
    'Topografische Militaire Kaart',
    'Topografische Militaire Kaart & Bonnebladen',
  ],
  [
    1868,
    'Algemene Kaart Nederland',
    'Topografische kaart 1:200.000',
    'Topografische Militaire Kaart',
    'Topografische Militaire Kaart & Bonnebladen',
  ],
  [
    1889,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:200.000',
    'Topografische Militaire Kaart',
    'Topografische Militaire Kaart & Bonnebladen',
  ],
  [
    1903,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:200.000',
    'Topografische Militaire Kaart & Topografische kaart 1:50.000',
    'Topografische Militaire Kaart & Bonnebladen',
  ],
  [
    1935,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:200.000',
    'Topografische Militaire Kaart & Topografische kaart 1:50.000',
    'Topografische Militaire Kaart, Bonnebladen & Topografische kaart 1:25.000',
  ],
  [
    1936,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:200.000',
    'Topografische kaart 1:50.000',
    'Bonnebladen & Topografische kaart 1:25.000',
  ],
  [
    1950,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:200.000',
    'Topografische kaart 1:50.000',
    'Topografische kaart 1:25.000',
  ],
  [
    1960,
    'Gemeentekaart van Nederland',
    'ESSO Autokaart Nederland',
    'Topografische kaart 1:50.000',
    'Topografische kaart 1:25.000',
  ],
  [
    1996,
    'Gemeentekaart van Nederland',
    'Wegenkaart Nederland',
    'Topografische kaart 1:50.000',
    'Topografische kaart 1:25.000',
  ],
  [
    2015,
    'Gemeentekaart van Nederland',
    'Topografische kaart 1:250.000',
    'Topografische kaart 1:50.000',
    'Topografische kaart 1:25.000',
  ],
]

export function seriesFor(year: number, level: number): string {
  const row = SERIES.findLast(([from]) => from <= year) ?? SERIES[0]!
  return row[level <= 4 ? 1 : level <= 6 ? 2 : level <= 8 ? 3 : 4]
}

/** A map sheet from Kadaster's index: when and where it is on show, and the years it was published. */
export type Sheet = {
  series: string
  editions: number[]
  /** For sheets without a year. */
  period?: string
  zoom: [first: number, last: number]
  from: number
  through: number
  /** A place is on the sheet when it is inside an odd number of these. */
  rings: [x: number, y: number][][]
}

/** The sheet on show at a place. The index lists the sheet on top first. */
export function sheetAt(
  sheets: Sheet[],
  year: number,
  level: number,
  x: number,
  y: number,
): Sheet | undefined {
  return sheets.find(
    ({ zoom, from, through, rings }) =>
      level >= zoom[0] && level <= zoom[1] && year >= from && year <= through && inside(rings, x, y),
  )
}

/**
 * The year to look up in the index for the map that a year shows. Esri does not always follow the index: from 1990 to
 * 1992, for example, it still shows the maps of 1989. An image is no newer than the first year that shows it.
 */
export function indexYear(year: number, level: number, firstYearOf: (year: number) => number): number {
  // Where 2004 has an older image again, the map of 2003 is that same one in brighter colours.
  const first = firstYearOf(year === 2003 && firstYearOf(2004) < 2003 ? 2004 : year)
  // The finest maps of 1993 already have the sheets of 1994.
  return first === 1993 && level > 8 ? 1994 : first
}

export function seriesOf({ series }: Sheet): string {
  return series.startsWith('TMK 1850') ? 'Topografische Militaire Kaart 1850' : series
}

/** The likely edition of a sheet in a year, in words. Empty when the index does not say. */
export function dateOf({ editions, period }: Sheet, year: number): string {
  // The index writes a period as "tussen 1836 en 1859".
  const date =
    editions.findLast(edition => edition <= year) ?? period?.replace(/^tussen (\d+) en (\d+)$/, '$1–$2')
  return date ? `kaart uit ${date}` : ''
}

function inside(rings: Sheet['rings'], x: number, y: number): boolean {
  let within = false
  for (const ring of rings) {
    let [bx, by] = ring.at(-1)!
    for (const [ax, ay] of ring) {
      if (ay > y !== by > y && x < ax + ((y - ay) / (by - ay)) * (bx - ax)) within = !within
      ;[bx, by] = [ax, ay]
    }
  }
  return within
}
