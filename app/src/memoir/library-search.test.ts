import assert from 'node:assert/strict'
import test from 'node:test'
import { filterBySearch } from './feeling.ts'
import { foldText, searchWords } from './library-search.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const TODAY = '2026-05-14'

function make(id: string, overrides: Partial<Memoir> = {}): Memoir {
  const sample = createSampleMemoir()
  return {
    ...sample, id, title: 'Plain', summary: '', quote: '', notes: '', dayDate: '2025-06-14',
    sections: sample.sections.map((section) => ({ ...section, caption: 'x', body: 'x' })), ...overrides,
  }
}
const find = (memoirs: Memoir[], query: string) => filterBySearch(memoirs, query, TODAY).map(({ id }) => id)

test('search looks in the quote and the chapters too', () => {
  const sections = make('x').sections
  const memoirs = [
    make('quote', { quote: 'Nobody checked the time' }),
    make('caption', { sections: [{ ...sections[0]!, caption: 'The lighthouse' }] }),
    make('body', { sections: [{ ...sections[0]!, body: 'We ate oranges.' }] }),
  ]
  assert.deepEqual(find(memoirs, 'nobody'), ['quote'])
  assert.deepEqual(find(memoirs, 'lighthouse'), ['caption'])
  assert.deepEqual(find(memoirs, 'oranges'), ['body'])
})

test('every word has to be there, in any order and any field', () => {
  const memoirs = [make('both', { title: 'Beach walk', people: ['Maya'] }), make('one', { title: 'Beach nap' })]
  assert.deepEqual(find(memoirs, 'maya  beach'), ['both'])
  assert.deepEqual(find(memoirs, 'beach'), ['both', 'one'])
  assert.deepEqual(find(memoirs, 'beach garden'), [])
  assert.deepEqual(searchWords('  a \n b '), ['a', 'b'])
})

test('accents and case do not matter, in either direction', () => {
  const memoirs = [make('cafe', { title: 'Café by İzmir' }), make('strasse', { places: ['Straße'] }), make('zoe', { people: ['Zoë'] })]
  assert.deepEqual(find(memoirs, 'CAFE'), ['cafe'])
  assert.deepEqual(find(memoirs, 'cafe\u0301'), ['cafe'])
  assert.deepEqual(find(memoirs, 'izmir'), ['cafe'])
  assert.deepEqual(find(memoirs, 'strasse'), ['strasse'])
  assert.deepEqual(find(memoirs, 'zoe'), ['zoe'])
  // A mark that makes another letter is kept: か is not が.
  assert.notEqual(foldText('が'), foldText('か'))
})

test('a date is found by year, month, weekday, day and ISO date', () => {
  // 14 June 2025 was a Saturday, 2 January 2024 a Tuesday.
  const memoirs = [make('june'), make('january', { dayDate: '2024-01-02' })]
  for (const query of ['2025', 'june 2025', 'Jun', 'saturday', '14 June', 'June 14, 2025', '14th june', '2025-06', '2025-06-14']) {
    assert.deepEqual(find(memoirs, query), ['june'], query)
  }
  assert.deepEqual(find(memoirs, '2'), ['january'], 'a number is the day, not a part of the year')
  assert.deepEqual(find(memoirs, 'june 2024'), [])
  assert.deepEqual(find(memoirs, 'ju'), [], 'two letters are too few for a month')
})

test('a memoir without its own day is found by the day it was made', () => {
  assert.deepEqual(find([make('a', { dayDate: undefined, createdAt: '2023-03-09T12:00:00.000Z' })], 'march 2023'), ['a'])
})

test('a sealed memoir is not found by its story or its date', () => {
  const sealed = make('s', { quote: 'Secret', sealedUntil: '2030-01-01' })
  assert.deepEqual(find([sealed], 'secret'), [])
  assert.deepEqual(find([sealed], '2025'), [])
  assert.deepEqual(filterBySearch([sealed], 'secret 2025', '2030-01-01').map(({ id }) => id), ['s'])
})
