import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  columnAt,
  dateOf,
  indexYear,
  levelFor,
  rowAt,
  type Sheet,
  seriesFor,
  sheetAt,
} from '../src/catalog.ts'

const AMSTERDAM = [121_700, 487_400] as const
const HAARLEM = [103_650, 488_350] as const

test('a place falls in the tile the source uses for it', () => {
  // Amsterdam at level 11 is row 75356, column 75386, 169 pixels right and 163 down in that tile.
  assert.equal(Math.floor(rowAt(AMSTERDAM[1], 11)), 75356)
  assert.equal(Math.floor(columnAt(AMSTERDAM[0], 11)), 75386)
  assert.equal(Math.floor((columnAt(AMSTERDAM[0], 11) % 1) * 256), 169)
  assert.equal(Math.floor((rowAt(AMSTERDAM[1], 11) % 1) * 256), 163)
  assert.equal(Math.floor(rowAt(HAARLEM[1], 9)), 18838)
  assert.equal(Math.floor(columnAt(HAARLEM[0], 9)), 18835)
})

test('the label dates the sheet, not the selected year', () => {
  const ring: Sheet['rings'][number] = [
    [120_676, 483_926],
    [120_719, 490_179],
    [130_719, 490_112],
    [130_676, 483_859],
  ]
  const bonne: Sheet = {
    series: 'Bonnebladen',
    editions: [1894, 1902, 1908],
    zoom: [9, 11],
    from: 1882,
    through: 1936,
    rings: [ring],
  }
  const drawing: Sheet = { ...bonne, editions: [], period: 'tussen 1836 en 1859', from: 1836, through: 1849 }
  const at = (year: number, level: number, place: readonly [number, number]) =>
    sheetAt([drawing, bonne], year, level, ...place)
  assert.equal(at(1900, 11, AMSTERDAM), bonne)
  assert.equal(dateOf(bonne, 1900), 'kaart uit 1894')
  assert.equal(dateOf(bonne, 1902), 'kaart uit 1902')
  assert.equal(dateOf(bonne, 1890), '', 'before the first known edition')
  assert.equal(at(1840, 11, AMSTERDAM), drawing)
  assert.equal(dateOf(drawing, 1840), 'kaart uit 1836–1859')
  assert.equal(at(1900, 8, AMSTERDAM), undefined, 'another series at this level')
  assert.equal(at(1900, 11, HAARLEM), undefined, 'the neighbouring sheet')

  const hole: Sheet['rings'][number] = [
    [121_600, 487_300],
    [121_600, 487_500],
    [121_800, 487_500],
    [121_800, 487_300],
  ]
  assert.equal(
    sheetAt([{ ...bonne, rings: [ring, hole] }], 1900, 11, ...AMSTERDAM),
    undefined,
    'a hole in the sheet',
  )
})

test('a map is as old as the first year that shows it, with two exceptions', () => {
  const since = (first: number) => () => first
  assert.equal(indexYear(1992, 11, since(1986)), 1986)
  assert.equal(indexYear(1995, 11, since(1993)), 1994, 'the finest maps of 1993 have the sheets of 1994')
  assert.equal(
    indexYear(2003, 8, year => (year === 2004 ? 1995 : year)),
    1995,
    '2003 in other colours',
  )
  assert.equal(
    indexYear(2003, 8, year => year),
    2003,
    'a new map in 2003',
  )
})

test('zooming past the finest image keeps the finest level', () => {
  assert.equal(levelFor(16), 11)
  assert.equal(levelFor(2.5), 3)
})

test('the series follows year and zoom', () => {
  assert.equal(seriesFor(1815, 3), 'Postroutekaart')
  assert.equal(seriesFor(1900, 9), 'Topografische Militaire Kaart & Bonnebladen')
  assert.equal(seriesFor(2026, 11), 'Topografische kaart 1:25.000')
})
