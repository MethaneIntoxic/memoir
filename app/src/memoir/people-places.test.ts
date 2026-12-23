import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import {
  MAX_NAME_COUNT,
  MAX_NAME_LENGTH,
  buildPortableMemoirArchive,
  parsePortableMemoirArchive,
} from '../../../packages/memoir-core/index.mjs'
import { addMemoirName, mergeDraftForSave, removeMemoirName } from './document.ts'
import { createHistory, recordEdit, redoEdit, undoEdit } from './edit-history.ts'
import { renderMemoirHtml } from './export.ts'
import { filterBySearch, filterLibrary } from './feeling.ts'
import { createLibraryBackup, mergeLibrary, readLibraryBackup } from './library-backup.ts'
import { renderMonthBookDay } from './month-book.ts'
import { NEUTRAL_DAY } from './day-colour.ts'
import {
  addName,
  collectNames,
  companyLine,
  filterByName,
  hasAnyNames,
  mergeNameLists,
  nameFilterValue,
  namesOf,
  parseNameFilterValue,
  parseNames,
  removeName,
  suggestNames,
} from './people-places.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir, parseMemoirList } from './validation.ts'
import { buildYear } from './year.ts'

const { ReaderScreen } = await import('./ui/ReaderScreen.tsx')
const { EditorScreen } = await import('./ui/EditorScreen.tsx')
const { ArchiveScreen } = await import('./ui/ArchiveScreen.tsx')

const TODAY = '2026-12-07'
const SEALED = '2999-01-01'

function make(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id, title: `Memoir ${id}`, ...overrides }
}

/* ---------- normalising ---------- */

test('names are trimmed, their inner spaces collapsed, and empty ones dropped', () => {
  assert.deepEqual(parseNames(['  Mum ', 'Aunt   May', '\tSam\n', '', '   ']), ['Mum', 'Aunt May', 'Sam'])
  assert.equal(parseNames(['', '  ']), null)
  assert.equal(parseNames([]), null)
})

test('a repeated name (ignoring case) keeps its first spelling', () => {
  assert.deepEqual(parseNames(['Mum', 'mum', 'MUM ', 'Sam', 'sam']), ['Mum', 'Sam'])
  assert.deepEqual(parseNames(['TOKYO', 'Tokyo']), ['TOKYO'])
})

test('a name is cut to the length limit and the list to the count limit', () => {
  const long = 'x'.repeat(MAX_NAME_LENGTH + 40)
  assert.equal(parseNames([long])?.[0]?.length, MAX_NAME_LENGTH)
  const many = Array.from({ length: MAX_NAME_COUNT + 15 }, (_, index) => `Person ${index}`)
  const kept = parseNames(many)
  assert.equal(kept?.length, MAX_NAME_COUNT)
  assert.equal(kept?.[0], 'Person 0')
  assert.equal(kept?.at(-1), `Person ${MAX_NAME_COUNT - 1}`)
})

test('entries that are not text are dropped, and a value that is not a list is no names', () => {
  assert.deepEqual(parseNames(['Mum', 5, null, {}, ['Sam'], true, undefined, 'Sam']), ['Mum', 'Sam'])
  for (const value of [undefined, null, 'Mum', 5, {}, true, { 0: 'Mum', length: 1 }]) {
    assert.equal(parseNames(value), null, JSON.stringify(value))
  }
})

test('parseMemoir cleans the names and keeps the memoir', () => {
  const parsed = parseMemoir({ ...createSampleMemoir(), people: [' Mum ', 'mum', 'Sam', 3], places: ['Tokyo', ''] })
  assert.ok(parsed)
  assert.deepEqual(parsed.people, ['Mum', 'Sam'])
  assert.deepEqual(parsed.places, ['Tokyo'])
})

test('invalid shapes are dropped without rejecting the memoir; empty or absent stays absent', () => {
  const bad: unknown[] = ['Mum', 5, {}, null, true, [], [''], [' ', 3], [[]]]
  for (const value of bad) {
    const parsed = parseMemoir({ ...createSampleMemoir(), people: value, places: value })
    assert.ok(parsed, `memoir dropped for ${JSON.stringify(value)}`)
    assert.equal('people' in parsed, false, JSON.stringify(value))
    assert.equal('places' in parsed, false, JSON.stringify(value))
    assert.equal(parsed.assets.length, 3)
  }
  const plain = parseMemoir(JSON.parse(JSON.stringify(createSampleMemoir())))
  assert.ok(plain)
  assert.equal('people' in plain, false)
  assert.equal('places' in plain, false)
  assert.equal(parseMemoirList([{ ...createSampleMemoir(), people: 'x' }]).length, 1)
})

test('names are plain text: markup and links stay as typed', () => {
  const parsed = parseMemoir({ ...createSampleMemoir(), people: ['<b>Mum</b>', 'https://example.com'] })
  assert.deepEqual(parsed?.people, ['<b>Mum</b>', 'https://example.com'])
})

/* ---------- editing ---------- */

test('adding a name cleans it, skips a repeat and keeps the field out when nothing is left', () => {
  const base = make('a')
  assert.equal('people' in base, false)
  const one = addMemoirName(base, 'people', '  Mum ')
  assert.deepEqual(one.people, ['Mum'])
  assert.notEqual(one.updatedAt, undefined)
  assert.equal(addMemoirName(one, 'people', 'mum'), one, 'a repeat is not an edit')
  assert.equal(addMemoirName(one, 'people', '   '), one, 'a blank is not an edit')
  assert.deepEqual(addMemoirName(one, 'people', 'Sam').people, ['Mum', 'Sam'])
  assert.deepEqual(addMemoirName(one, 'places', 'Tokyo').places, ['Tokyo'])

  const removed = removeMemoirName(one, 'people', 'MUM')
  assert.equal('people' in removed, false, 'the last name removed takes the field away')
  assert.equal(Object.values(removed as Record<string, unknown>).includes(undefined), false)
  assert.equal(removeMemoirName(base, 'people', 'Mum'), base)
  assert.equal(removeMemoirName(one, 'people', 'Sam'), one)
})

test('a full list takes no more names', () => {
  let memoir = make('a')
  for (let index = 0; index < MAX_NAME_COUNT + 3; index += 1) memoir = addMemoirName(memoir, 'places', `Place ${index}`)
  assert.equal(memoir.places?.length, MAX_NAME_COUNT)
  assert.equal(memoir.places?.includes(`Place ${MAX_NAME_COUNT}`), false)
  assert.deepEqual(addName(['a'], 'b'), ['a', 'b'])
  assert.deepEqual(removeName(['a', 'B'], 'b'), ['a'])
})

test('editing names goes through the history: undo and redo give back the same snapshots', () => {
  const opened = make('a')
  const withMum = addMemoirName(opened, 'people', 'Mum')
  const withTokyo = addMemoirName(withMum, 'places', 'Tokyo')
  const withoutMum = removeMemoirName(withTokyo, 'people', 'Mum')

  let history = createHistory(opened)
  history = recordEdit(history, withMum, 0)
  history = recordEdit(history, withTokyo, 10)
  history = recordEdit(history, withoutMum, 20)
  assert.equal(history.past.length, 3, 'each name edit is its own step')

  history = undoEdit(history)
  assert.equal(history.present, withTokyo)
  assert.deepEqual(history.present.people, ['Mum'])
  history = undoEdit(history)
  assert.equal(history.present, withMum)
  assert.equal('places' in history.present, false)
  history = undoEdit(history)
  assert.equal(history.present, opened)
  assert.equal('people' in history.present, false)
  history = redoEdit(redoEdit(history))
  assert.equal(history.present, withTokyo)
})

test('saving merges names with another tab: it wins its own field and keeps theirs', () => {
  const base = make('a')
  const draft = addMemoirName(base, 'people', 'Mum')
  const stored = structuredClone({ ...base, title: 'Renamed in another tab', places: ['Tokyo'] })
  const saved = mergeDraftForSave(draft, base, stored)
  assert.deepEqual(saved.people, ['Mum'])
  assert.deepEqual(saved.places, ['Tokyo'])
  assert.equal(saved.title, 'Renamed in another tab')
  assert.ok(parseMemoir(saved))

  // Removing the last name still removes the field, and the other tab's text stays.
  const withMum = { ...base, people: ['Mum'] }
  const cleared = removeMemoirName(withMum, 'people', 'Mum')
  const elsewhere = structuredClone({ ...withMum, summary: 'Changed in another tab' })
  const savedClear = mergeDraftForSave(cleared, withMum, elsewhere)
  assert.equal('people' in savedClear, false)
  assert.equal(Object.values(savedClear as Record<string, unknown>).includes(undefined), false)
  assert.equal(savedClear.summary, 'Changed in another tab')

  // An edit to another field leaves names set elsewhere alone.
  const titleOnly = { ...base, title: 'My title' }
  const namedElsewhere = structuredClone({ ...base, people: ['Sam'] })
  assert.deepEqual(mergeDraftForSave(titleOnly, base, namedElsewhere).people, ['Sam'])
})

test('a name is cut by what a person sees, never through the middle of an emoji', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  const cut = parseNames(['a'.repeat(MAX_NAME_LENGTH - 1) + family])?.[0] ?? ''
  assert.equal(cut, 'a'.repeat(MAX_NAME_LENGTH - 1) + family, 'the joined family is one character and fits')
  const over = parseNames(['a'.repeat(MAX_NAME_LENGTH) + family])?.[0] ?? ''
  assert.equal(over, 'a'.repeat(MAX_NAME_LENGTH))
  const flags = parseNames(['\u{1F1EF}\u{1F1F5}'.repeat(MAX_NAME_LENGTH + 5)])?.[0] ?? ''
  assert.equal(flags, '\u{1F1EF}\u{1F1F5}'.repeat(MAX_NAME_LENGTH))
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(flags), false, 'no half a surrogate pair')
})

test('search finds a Turkish dotted İ however the query is cased', () => {
  const places = [make('t', { places: ['\u0130zmir'] }), make('o', { places: ['Oslo'] })]
  for (const query of ['\u0130zmir', 'izmir', 'IZMIR', ' \u0130ZM ']) {
    assert.deepEqual(filterLibrary(places, query, '', TODAY).map((m) => m.id), ['t'], query)
  }
})

test('merging name lists keeps a name this tab re-cased, and still merges other tabs\' names', () => {
  assert.deepEqual(mergeNameLists(['mum'], ['Mum'], ['mum', 'Sam']), ['Mum', 'Sam'])
  // The other tab re-cased it too: its spelling stays.
  assert.deepEqual(mergeNameLists(['mum'], ['Mum'], ['MUM']), ['MUM'])
  // An untouched name keeps the stored spelling.
  assert.deepEqual(mergeNameLists(['mum', 'sam'], ['Mum', 'sam'], ['mum', 'SAM']), ['Mum', 'SAM'])
  const base = make('a', { people: ['mum'] })
  const draft = { ...base, people: ['Mum'] }
  const stored = { ...base, people: ['mum', 'Sam'], title: 'Other tab' }
  assert.deepEqual(mergeDraftForSave(draft, base, stored).people, ['Mum', 'Sam'])
})

test('names that only differ by accent composition, ß or the Turkish dotted I are one name', () => {
  assert.deepEqual(parseNames(['Jos\u00e9', 'Jose\u0301', 'JOS\u00c9']), ['Jos\u00e9'])
  assert.deepEqual(parseNames(['Stra\u00dfe', 'STRASSE']), ['Stra\u00dfe'])
  assert.deepEqual(parseNames(['\u0130zmir', 'izmir', 'IZMIR']), ['\u0130zmir'])
  assert.deepEqual(parseNames(['Jose\u0301'])?.[0]?.normalize('NFC'), 'Jos\u00e9')
  const nfd = make('n', { people: ['Jose\u0301'] })
  assert.deepEqual(filterByName([nfd], { kind: 'people', name: 'Jos\u00e9' }, TODAY).map((m) => m.id), ['n'])
  assert.deepEqual(filterBySearch([make('s', { places: ['Stra\u00dfe'] })], 'strasse', TODAY).map((m) => m.id), ['s'])
  assert.deepEqual(addName(['Jos\u00e9'], 'Jose\u0301'), ['Jos\u00e9'])
  assert.deepEqual(removeName(['Jos\u00e9'], 'Jose\u0301'), [])
  assert.deepEqual(collectNames([make('x', { people: ['Jos\u00e9'] }), make('y', { dayDate: '2026-03-09', people: ['Jose\u0301'] })], TODAY).people.map((e) => e.days), [2])
})

test('saving merges name lists across tabs: an add in each tab keeps both', () => {
  const base = make('a', { people: ['Mum'] })
  const stored = addMemoirName(structuredClone(base), 'people', 'Sam')
  const draft = addMemoirName(base, 'people', 'Dad')
  assert.deepEqual(mergeDraftForSave(draft, base, stored).people, ['Mum', 'Sam', 'Dad'])
  // The same name added in both tabs appears once.
  const both = mergeDraftForSave(addMemoirName(base, 'people', 'SAM'), base, stored)
  assert.deepEqual(both.people, ['Mum', 'Sam'])
})

test('saving merges name lists across tabs: removing one name keeps the other tab\'s new one', () => {
  const base = make('a', { people: ['Mum'], places: ['Tokyo'] })
  const stored = addMemoirName(structuredClone(base), 'people', 'Sam')
  const removing = removeMemoirName(base, 'people', 'Mum')
  const saved = mergeDraftForSave(removing, base, stored)
  assert.deepEqual(saved.people, ['Sam'])
  assert.deepEqual(saved.places, ['Tokyo'])
  assert.ok(parseMemoir(saved))
})

test('saving merges name lists across tabs: both tabs removing the same name leaves no field', () => {
  const base = make('a', { people: ['Mum'] })
  const stored = removeMemoirName(structuredClone(base), 'people', 'Mum')
  const draft = removeMemoirName(base, 'people', 'Mum')
  const saved = mergeDraftForSave(draft, base, { ...stored, title: 'Other tab' })
  assert.equal('people' in saved, false)
  assert.equal(saved.title, 'Other tab')
  // One tab removes Mum, the other keeps her and adds Sam: removal wins for Mum, Sam stays.
  const kept = mergeDraftForSave(removeMemoirName(base, 'people', 'Mum'), base, addMemoirName(structuredClone(base), 'people', 'Sam'))
  assert.deepEqual(kept.people, ['Sam'])
  // Places merge on their own.
  const placeBase = make('p', { places: ['Tokyo'] })
  const placeMerged = mergeDraftForSave(addMemoirName(placeBase, 'places', 'Oslo'), placeBase, addMemoirName(structuredClone(placeBase), 'places', 'Rome'))
  assert.deepEqual(placeMerged.places, ['Tokyo', 'Rome', 'Oslo'])
})

/* ---------- portable file, backup, merge ---------- */

test('names round-trip through a .memoir file, and stay absent when unset', () => {
  const named = make('p', { people: ['Mum', 'Sam'], places: ['Tokyo'] })
  const restored = parsePortableMemoirArchive(buildPortableMemoirArchive(named)).memoir
  assert.deepEqual(restored.people, ['Mum', 'Sam'])
  assert.deepEqual(restored.places, ['Tokyo'])
  const none = parsePortableMemoirArchive(buildPortableMemoirArchive(make('p'))).memoir
  assert.equal('people' in none, false)
  assert.equal('places' in none, false)
})

const NOW = new Date('2026-06-01T12:00:00.000Z')

test('names round-trip through a library backup', async () => {
  const named = make('named', { people: ['Mum'], places: ['Tokyo', 'Kyoto'] })
  const plain = make('plain')
  const result = await createLibraryBackup([named, plain], NOW)
  assert.deepEqual(result.skipped, [])
  const restored = await readLibraryBackup(result.blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [named, plain])
    assert.equal('people' in (restored.memoirs[1] ?? {}), false)
  }
})

test('merging a backup keeps names, takes them from a newer copy and cleans a bad value', () => {
  const existing = [make('a', { people: ['Mum'], updatedAt: '2026-05-01T10:00:00.000Z' }), make('b')]
  const incoming = [
    make('a', { people: ['Sam'], places: ['Tokyo'], updatedAt: '2026-05-02T10:00:00.000Z' }),
    make('c', { places: ['Oslo'] }),
    { ...make('d'), people: 'Mum', places: [' Rome ', 'rome'] } as unknown as Memoir,
  ]
  const merged = mergeLibrary(existing, incoming)
  assert.equal(merged.added, 2)
  assert.equal(merged.updated, 1)
  const byId = new Map(merged.memoirs.map((memoir) => [memoir.id, memoir]))
  assert.deepEqual(byId.get('a')?.people, ['Sam'])
  assert.deepEqual(byId.get('a')?.places, ['Tokyo'])
  assert.equal('people' in (byId.get('b') ?? {}), false)
  assert.deepEqual(byId.get('c')?.places, ['Oslo'])
  assert.equal('people' in (byId.get('d') ?? {}), false)
  assert.deepEqual(byId.get('d')?.places, ['Rome'])

  const older = mergeLibrary(existing, [make('a', { people: ['Dad'], updatedAt: '2026-04-01T10:00:00.000Z' })])
  assert.deepEqual(older.memoirs.find((memoir) => memoir.id === 'a')?.people, ['Mum'])

  const same = make('s', { updatedAt: '2026-05-01T10:00:00.000Z' })
  const differs = mergeLibrary([same], [{ ...same, people: ['Mum'], updatedAt: '2026-05-03T10:00:00.000Z' }])
  assert.equal(differs.updated, 1)
  assert.deepEqual(differs.memoirs[0]?.people, ['Mum'])
})

/* ---------- reading names ---------- */

const library = [
  make('a', { dayDate: '2026-03-01', title: 'Beach walk', people: ['Mum', 'Sam'], places: ['Tokyo'], feeling: 'good' }),
  make('b', { dayDate: '2026-03-02', title: 'Beach storm', people: ['mum'], feeling: 'low' }),
  make('c', { dayDate: '2026-03-03', title: 'Garden', places: ['TOKYO', 'Oslo'], feeling: 'good' }),
  make('d', { dayDate: '2026-03-03', title: 'Garden again', people: ['Mum'] }),
  make('e', { dayDate: '2026-03-04', title: 'Plain day' }),
]
const sealedMemoir = make('s', {
  dayDate: '2026-03-05',
  title: 'Sealed one',
  people: ['Secret Sam'],
  places: ['Secret Rome'],
  feeling: 'good',
  sealedUntil: SEALED,
})
const everything = [...library, sealedMemoir]

test('the company line reads "With … · In …" and is empty when nothing is set', () => {
  assert.equal(companyLine(make('x', { people: ['Mum', 'Sam'], places: ['Tokyo'] }), TODAY), 'With Mum, Sam · In Tokyo')
  assert.equal(companyLine(make('x', { people: ['Mum'] }), TODAY), 'With Mum')
  assert.equal(companyLine(make('x', { places: ['Tokyo', 'Kyoto'] }), TODAY), 'In Tokyo, Kyoto')
  assert.equal(companyLine(make('x'), TODAY), '')
})

test('every name is counted by days, people and places apart, same names merged ignoring case', () => {
  const names = collectNames(library, TODAY)
  // Mum is on 3 different days (a, b, d). Sam on 1.
  assert.deepEqual(names.people, [{ name: 'Mum', days: 3 }, { name: 'Sam', days: 1 }])
  // Tokyo on 2 days (a and c, case ignored); Oslo on 1.
  assert.deepEqual(names.places, [{ name: 'Tokyo', days: 2 }, { name: 'Oslo', days: 1 }])
  // Two memoirs on one day count that day once.
  const sameDay = collectNames([make('x', { dayDate: '2026-03-01', people: ['Mum'] }), make('y', { dayDate: '2026-03-01', people: ['Mum'] })], TODAY)
  assert.deepEqual(sameDay.people, [{ name: 'Mum', days: 1 }])
})

test('the filter keeps the memoirs with that person or place, ignoring case', () => {
  assert.deepEqual(filterByName(library, { kind: 'people', name: 'Mum' }, TODAY).map((m) => m.id), ['a', 'b', 'd'])
  assert.deepEqual(filterByName(library, { kind: 'people', name: 'MUM ' }, TODAY).map((m) => m.id), ['a', 'b', 'd'])
  assert.deepEqual(filterByName(library, { kind: 'places', name: 'tokyo' }, TODAY).map((m) => m.id), ['a', 'c'])
  // A person is not a place of the same word.
  assert.deepEqual(filterByName(library, { kind: 'places', name: 'Mum' }, TODAY), [])
  assert.deepEqual(filterByName(library, null, TODAY).map((m) => m.id), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(filterByName(library, { kind: 'people', name: '  ' }, TODAY).map((m) => m.id), ['a', 'b', 'c', 'd', 'e'])
})

test('a filter value survives a select and back', () => {
  const filter = { kind: 'people', name: 'Anne: the 2nd' } as const
  assert.deepEqual(parseNameFilterValue(nameFilterValue(filter)), filter)
  assert.equal(nameFilterValue(null), '')
  assert.equal(parseNameFilterValue(''), null)
  assert.equal(parseNameFilterValue('things:Mum'), null)
  assert.equal(parseNameFilterValue('people:'), null)
})

test('search also finds names; the name filter combines with search and the feeling filter', () => {
  assert.deepEqual(filterBySearch(library, 'tok', TODAY).map((m) => m.id), ['a', 'c'])
  assert.deepEqual(filterBySearch(library, ' SAM ', TODAY).map((m) => m.id), ['a'])
  const mum = { kind: 'people', name: 'Mum' } as const
  assert.deepEqual(filterLibrary(library, '', '', TODAY, mum).map((m) => m.id), ['a', 'b', 'd'])
  assert.deepEqual(filterLibrary(library, 'beach', '', TODAY, mum).map((m) => m.id), ['a', 'b'])
  assert.deepEqual(filterLibrary(library, 'beach', 'low', TODAY, mum).map((m) => m.id), ['b'])
  assert.deepEqual(filterLibrary(library, '', 'good', TODAY, mum).map((m) => m.id), ['a'])
  assert.deepEqual(filterLibrary(library, 'garden', 'good', TODAY, mum), [])
  // Clearing the name filter leaves search and feeling as they were.
  assert.deepEqual(filterLibrary(library, 'beach', 'low', TODAY, null).map((m) => m.id), ['b'])
  assert.deepEqual(filterLibrary(library, '', '', TODAY).map((m) => m.id), ['a', 'b', 'c', 'd', 'e'])
})

test('the Year view dims the days without the name, like the feeling filter', () => {
  const march = (list: Memoir[]) => buildYear(list, 2026, 'en-GB')[2]!.days
  const filled = (list: Memoir[]) => march(list).filter((entry) => entry.memoirs.length > 0).map((entry) => entry.day)
  assert.deepEqual(filled(library), ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'])
  assert.deepEqual(filled(filterByName(library, { kind: 'people', name: 'Mum' }, TODAY)), ['2026-03-01', '2026-03-02', '2026-03-03'])
  assert.deepEqual(filled(filterByName(library, { kind: 'places', name: 'Oslo' }, TODAY)), ['2026-03-03'])
  assert.deepEqual(filled(filterByName(library, { kind: 'places', name: 'Nowhere' }, TODAY)), [])
  // A day with two memoirs keeps only the one that matches.
  const day = march(filterByName(library, { kind: 'people', name: 'Mum' }, TODAY))[2]!
  assert.deepEqual(day.memoirs.map((m) => m.id), ['d'])
})

/* ---------- suggestions ---------- */

test('suggestions are the names already used, alphabetical, without what the day already has', () => {
  assert.deepEqual(suggestNames(library, 'people', [], TODAY), ['Mum', 'Sam'])
  assert.deepEqual(suggestNames(library, 'people', ['mum'], TODAY), ['Sam'])
  assert.deepEqual(suggestNames(library, 'places', [], TODAY), ['Oslo', 'Tokyo'])
  assert.deepEqual(suggestNames([], 'places', [], TODAY), [])
})

/* ---------- time capsule ---------- */

test('a sealed memoir has no names: not in lists, counts, filters, search or suggestions', () => {
  assert.deepEqual(namesOf(sealedMemoir, 'people', TODAY), [])
  assert.deepEqual(namesOf(sealedMemoir, 'places', TODAY), [])
  assert.equal(companyLine(sealedMemoir, TODAY), '')
  assert.equal(hasAnyNames([sealedMemoir], TODAY), false)
  assert.equal(hasAnyNames(everything, TODAY), true)

  assert.deepEqual(collectNames(everything, TODAY), collectNames(library, TODAY))
  assert.deepEqual(suggestNames(everything, 'people', [], TODAY), suggestNames(library, 'people', [], TODAY))
  assert.deepEqual(suggestNames(everything, 'places', [], TODAY), suggestNames(library, 'places', [], TODAY))
  assert.deepEqual(filterByName(everything, { kind: 'people', name: 'Secret Sam' }, TODAY), [])
  assert.deepEqual(filterBySearch(everything, 'secret', TODAY), [])
  assert.deepEqual(filterLibrary(everything, 'rome', '', TODAY), [])

  // The day it opens, the names are back.
  assert.deepEqual(namesOf(sealedMemoir, 'people', SEALED), ['Secret Sam'])
  assert.equal(companyLine(sealedMemoir, SEALED), 'With Secret Sam · In Secret Rome')
  assert.deepEqual(filterByName(everything, { kind: 'people', name: 'Secret Sam' }, SEALED).map((m) => m.id), ['s'])
  assert.deepEqual(collectNames(everything, SEALED).people.map((entry) => entry.name), ['Mum', 'Sam', 'Secret Sam'])
})

test('the Year view never lights a day for a name on a sealed memoir', () => {
  const days = buildYear(filterByName(everything, { kind: 'people', name: 'Secret Sam' }, TODAY), 2026, 'en-GB')[2]!.days
  assert.equal(days.some((entry) => entry.memoirs.length > 0), false)
})

/* ---------- exports ---------- */

test('the HTML export shows the company line only when set, escaped', () => {
  const named = renderMemoirHtml(make('h', { people: ['Mum', 'Sam'], places: ['Tokyo'] }))
  assert.match(named, /<p class="meta">With Mum, Sam · In Tokyo<\/p>/)
  const hostile = renderMemoirHtml(make('h', { people: ['<script>alert(1)</script>', 'A & B'] }))
  assert.equal(hostile.includes('<script>alert(1)</script>'), false)
  assert.match(hostile, /With &lt;script&gt;alert\(1\)&lt;\/script&gt;, A &amp; B/)
  const plain = renderMemoirHtml(make('h'))
  assert.equal(plain.includes('With '), false)
  assert.equal(plain.includes(' · In '), false)
})

test('an export with no names is byte-identical to one with empty or invalid names', () => {
  const plain = renderMemoirHtml(createSampleMemoir())
  assert.equal(renderMemoirHtml({ ...createSampleMemoir(), people: [], places: [''] } as Memoir), plain)
  assert.equal(renderMemoirHtml({ ...createSampleMemoir(), people: 'Mum' } as unknown as Memoir), plain)
  const day = renderMonthBookDay(make('m', { dayDate: '2026-03-01' }), NEUTRAL_DAY)
  assert.equal(renderMonthBookDay(make('m', { dayDate: '2026-03-01', people: [' '] }), NEUTRAL_DAY), day)
})

test('the Month book shows the company line for a day only when it is set', () => {
  const named = renderMonthBookDay(make('m', { dayDate: '2026-03-01', people: ['Mum'], places: ['Tokyo'] }), NEUTRAL_DAY)
  assert.match(named, /With Mum · In Tokyo/)
  const plain = renderMonthBookDay(make('m', { dayDate: '2026-03-01' }), NEUTRAL_DAY)
  assert.equal(plain.includes('With '), false)
})

/* ---------- screens ---------- */

const noop = () => {}

function renderReader(draft: Memoir, today: string, browsable = { people: ['Mum', 'Sam'] as string[], places: ['Tokyo'] as string[] }) {
  return renderToStaticMarkup(createElement(ReaderScreen, {
    draft, today, isSaved: true, cinemaOpen: false, onOpenCinema: noop, onCloseCinema: noop, onBack: noop, onEdit: noop, onAddOwnWords: noop,
    onSave: noop, onShare: noop, onSelectChromaAccent: noop, onFeelingChange: noop, onBrowseName: noop, browsableNames: browsable, onSeal: noop, onUnseal: noop,
  }))
}

test('the Reader shows "With … · In …" with each name as a text button, and nothing when unset', () => {
  const markup = renderReader(make('r', { people: ['Mum', 'Sam'], places: ['Tokyo'] }), TODAY).replaceAll('<!-- -->', '')
  assert.match(markup, /With <button[^>]*type="button"[^>]*aria-label="Show days with Mum"[^>]*>Mum<\/button>, <button[^>]*aria-label="Show days with Sam"[^>]*>Sam<\/button> · In <button[^>]*aria-label="Show days in Tokyo"[^>]*>Tokyo<\/button>/)
  assert.equal(renderReader(make('r'), TODAY).includes('With '), false)
  assert.equal(renderReader(make('r'), TODAY).includes('reader-company'), false)
})

test('a name that is only in an unsaved edit is plain text, not a link', () => {
  const markup = renderReader(make('r', { people: ['Mum', 'Dad'], places: ['Tokyo'] }), TODAY, { people: ['mum'], places: [] })
    .replaceAll('<!-- -->', '')
  assert.match(markup, /With <button[^>]*>Mum<\/button>, Dad · In Tokyo<\/p>/)
  assert.equal(markup.includes('Show days with Dad'), false)
  assert.equal(markup.includes('Show days in Tokyo'), false)
})

test('the Reader of a sealed memoir shows no names', () => {
  const markup = renderReader(sealedMemoir, TODAY)
  for (const hidden of ['Secret Sam', 'Secret Rome', 'With ', 'In ']) assert.equal(markup.includes(hidden), false, hidden)
})

function renderEditor(draft: Memoir, suggestions = { people: ['Mum', 'Dad'] as string[], places: [] as string[] }) {
  return renderToStaticMarkup(createElement(EditorScreen, {
    draft,
    currentAssetMap: new Map(draft.assets.map((asset) => [asset.id, asset])),
    busyRewrite: null,
    hasUnsavedChanges: false,
    showDebugUi: false,
    history: { canUndo: false, canRedo: false, canRestoreFirst: false },
    onUndo: noop, onRedo: noop, onRestoreFirstDraft: noop, onDone: noop, onDayChange: noop, onFeelingChange: noop,
    nameSuggestions: suggestions, onAddName: noop, onRemoveName: noop, tripSuggestions: [], onTripChange: noop,
    onTitleChange: noop, onSummaryChange: noop, onQuoteChange: noop, onNotesChange: noop, onOwnWordsChange: noop, onVoiceNoteChange: noop, onMusicCueChange: noop,
    onMusicTrackChange: noop, onSectionChange: noop, onRewriteSection: noop, onMoveSection: noop, onDeleteSection: noop, onChangePhoto: noop, onAddPhotos: noop, onSave: noop, onDiagnostics: noop,
  }))
}

test('the Editor has People and Places fields with Add, a Remove button per name and suggestions', () => {
  const markup = renderEditor(make('e', { people: ['Mum'], places: ['Tokyo'] }))
  assert.match(markup, /<label[^>]*>People<\/label>/)
  assert.match(markup, /<label[^>]*>Places<\/label>/)
  assert.equal((markup.match(/>Add<\/button>/g) ?? []).length, 2)
  assert.match(markup, /aria-label="Remove Mum"/)
  assert.match(markup, /aria-label="Remove Tokyo"/)
  // Dad is offered; Mum is already on the day, so is not.
  assert.match(markup, /<datalist[^>]*><option value="Dad"><\/option><\/datalist>/)
  assert.equal(markup.includes('<option value="Mum"'), false)
  const empty = renderEditor(make('e'), { people: [], places: [] })
  assert.match(markup, /aria-label="People on this day"/)
  assert.match(markup, /aria-label="Places on this day"/)
  assert.equal(empty.includes('Remove '), false)
  assert.equal(empty.includes('<datalist'), false)
})

test('a full People field keeps its input enabled and says so in one plain line', () => {
  const full = Array.from({ length: MAX_NAME_COUNT }, (_, index) => `Person ${index}`)
  const markup = renderEditor(make('e', { people: full }))
  assert.match(markup, /That&#x27;s the most for one day\./)
  assert.equal((markup.match(/names-add"><input[^>]*disabled/g) ?? []).length, 0)
  assert.equal(renderEditor(make('e', { people: ['Mum'] })).includes('most for one day'), false)
})

function renderLibrary(memoirs: Memoir[], initialNameFilter = null as null | { kind: 'people' | 'places'; name: string }) {
  return renderToStaticMarkup(createElement(ArchiveScreen, {
    archiveReady: true,
    privacyNote: '',
    memoirs,
    onCreate: noop,
    onOpen: noop,
    onPlayCinema: noop,
    onOpenSampleRoll: noop,
    onDeleteMemoir: noop,
    onImport: noop, onLookBack: noop, onAddMany: noop, onOpenCollection: noop,
    initialNameFilter,
  }))
}

test('the Library lists people and places with day counts only when a name exists, never sealed ones', () => {
  const none = renderLibrary([make('a'), make('b')])
  assert.equal(none.includes('Filter by person or place'), false)
  const onlySealed = renderLibrary([make('a'), sealedMemoir])
  assert.equal(onlySealed.includes('Filter by person or place'), false)
  assert.equal(onlySealed.includes('Secret'), false)

  const markup = renderLibrary([...everything])
  assert.match(markup, /aria-label="Filter by person or place"/)
  assert.match(markup, /<optgroup label="People">/)
  assert.match(markup, /<optgroup label="Places">/)
  assert.match(markup, /Mum \(3 days\)/)
  assert.match(markup, /Sam \(1 day\)/)
  assert.match(markup, /Tokyo \(2 days\)/)
  assert.equal(markup.includes('Secret'), false)
})

test('opening the Library from a name filters it to that name', () => {
  const markup = renderLibrary([...everything], { kind: 'places', name: 'Oslo' })
  assert.match(markup, /<option value="places:Oslo" selected="">/)
  assert.match(markup, /Garden/)
  assert.equal(markup.includes('Beach walk'), false)
  assert.equal(markup.includes('Plain day'), false)
  // A name nobody has any more filters nothing.
  const gone = renderLibrary([...everything], { kind: 'places', name: 'Atlantis' })
  assert.match(gone, /Beach walk/)
})
