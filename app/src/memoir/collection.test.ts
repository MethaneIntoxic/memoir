import assert from 'node:assert/strict'
import test from 'node:test'
import {
  collectionBook, collectionFigures, collectionSlides, collectionTitle, collectTrips, collectYears, describeCollection, selectCollection, tripUpdates,
} from './collection.ts'
import { updateMemoirTrip } from './document.ts'
import { matchesSearch, searchWords } from './library-search.ts'
import { renderMonthBookDay } from './month-book.ts'
import { NEUTRAL_DAY } from './day-colour.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir } from './validation.ts'

const TODAY = '2026-06-01'

function memoirOn(id: string, dayDate: string, extra: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id, dayDate, title: `Day ${id}`, ...extra }
}

const library = [
  memoirOn('d', '2026-05-03', { trip: 'japan 2026', people: ['Sam'], feeling: 'good' }),
  memoirOn('a', '2025-12-30', { people: ['Maya'], places: ['Kyoto'] }),
  memoirOn('b', '2026-05-01', { trip: 'Japan 2026', people: ['Maya', 'Sam'], places: ['Kyoto'], feeling: 'great' }),
  memoirOn('c', '2026-05-02', { trip: 'Japan 2026', people: ['Maya'], places: ['Osaka'], feeling: 'good', sealedUntil: '2027-01-01' }),
]
const ids = (memoirs: Memoir[]) => memoirs.map(({ id }) => id)

test('a trip name is one cleaned name; anything else is dropped', () => {
  assert.equal(parseMemoir(memoirOn('x', '2026-05-01', { trip: '  Japan \n 2026 ' }))?.trip, 'Japan 2026')
  for (const trip of ['', '   ', 5, ['Japan'], null]) assert.equal('trip' in parseMemoir({ ...memoirOn('x', '2026-05-01'), trip })!, false)
})

test('each kind of collection holds its days, oldest first, and never a sealed one', () => {
  assert.deepEqual(ids(selectCollection(library, { kind: 'trip', name: 'JAPAN 2026' }, TODAY)), ['b', 'd'])
  assert.deepEqual(ids(selectCollection(library, { kind: 'people', name: 'maya' }, TODAY)), ['a', 'b'])
  assert.deepEqual(ids(selectCollection(library, { kind: 'places', name: 'Osaka' }, TODAY)), [])
  assert.deepEqual(ids(selectCollection(library, { kind: 'year', name: '2026' }, TODAY)), ['b', 'd'])
  assert.deepEqual(selectCollection(library, { kind: 'trip', name: ' ' }, TODAY), [])
  assert.deepEqual(ids(selectCollection(library, { kind: 'trip', name: 'Japan 2026' }, '2027-01-01')), ['b', 'c', 'd'], 'once it opens it is there')
})

test('trips and years are counted without sealed days', () => {
  assert.deepEqual(collectTrips(library, TODAY), [{ name: 'japan 2026', days: 2 }])
  assert.deepEqual(collectYears(library, TODAY), [{ name: '2026', days: 2 }, { name: '2025', days: 1 }])
  assert.equal(collectionTitle(library, { kind: 'people', name: 'MAYA' }, TODAY), 'Maya')
})

test('the line and the figures describe the days', () => {
  const days = selectCollection(library, { kind: 'year', name: '2026' }, TODAY)
  assert.match(describeCollection(days), /^2 days · \d+ photos · .*1.* to .*3/)
  const figures = collectionFigures(days, { kind: 'people', name: 'Sam' }, TODAY)
  assert.deepEqual(figures.people, [{ name: 'Maya', days: 1 }], 'the person the page is about is not listed on it')
  assert.deepEqual(figures.feelings, ['Great, 1 day', 'Good, 1 day'])
  assert.equal(describeCollection([]), '0 days · 0 photos')
})

test('a trip plays every photo and says each day once; a year plays one photo a day', () => {
  const days = selectCollection(library, { kind: 'trip', name: 'Japan 2026' }, TODAY)
  const trip = collectionSlides(days, 'trip')
  assert.equal(trip.length, days[0]!.sections.length + days[1]!.sections.length)
  assert.equal(new Set(trip.map(({ id }) => id)).size, trip.length)
  assert.equal(trip.filter(({ rawCaption }) => rawCaption.includes('May')).length, 2)
  const year = collectionSlides(days, 'year')
  assert.deepEqual(year.map(({ rawCaption }) => rawCaption.split(' · ')[1]), ['Day b', 'Day d'])
})

test('a very long trip still ends', () => {
  const long = Array.from({ length: 60 }, (_, index) => memoirOn(`l${index}`, '2026-05-01', { trip: 'Long' }))
  assert.equal(collectionSlides(long, 'trip').length, 60)
})

test('a trip changes only the days it should', () => {
  const change = tripUpdates(library, { from: 'Japan 2026', name: 'Japan', memoirIds: new Set(['a', 'b']) }, TODAY)
  assert.deepEqual([...change], [['d', ''], ['a', 'Japan'], ['b', 'Japan'], ['c', 'Japan']], 'the sealed day follows the new name')
  const end = tripUpdates(library, { from: 'Japan 2026', name: null, memoirIds: new Set() }, TODAY)
  assert.deepEqual([...end], [['d', ''], ['b', '']], 'a sealed day is never changed behind its seal')
  const made = tripUpdates(library, { from: null, name: 'Winter', memoirIds: new Set(['a', 'c']) }, TODAY)
  assert.deepEqual([...made], [['a', 'Winter']])
  const memoir = library[1]!
  assert.equal(updateMemoirTrip(memoir, '  '), memoir)
  assert.equal('trip' in updateMemoirTrip(library[2]!, ''), false)
})

test('the trip can be searched for, and is in no shared page of a day', () => {
  assert.equal(matchesSearch(library[2]!, searchWords('japan'), TODAY), true)
  assert.doesNotMatch(renderMonthBookDay(library[2]!, NEUTRAL_DAY), /Japan 2026/)
})

test('the book is named after what it is about', () => {
  assert.equal(collectionBook('Japan 2026!', []).fileName, 'memoir-japan-2026.html')
  assert.equal(collectionBook('日本', []).fileName, 'memoir-日本.html')
  assert.equal(collectionBook('???', []).fileName, 'memoir-book.html')
})
