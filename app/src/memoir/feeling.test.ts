import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPortableMemoirArchive,
  describeFeeling,
  parsePortableMemoirArchive,
} from '../../../packages/memoir-core/index.mjs'
import { updateMemoirFeeling, mergeDraftForSave } from './document.ts'
import { renderMemoirHtml } from './export.ts'
import {
  feelingLabel,
  feelingPhrase,
  feelings,
  filterByFeeling,
  filterBySearch,
  filterLibrary,
  hasAnyFeeling,
  sharedFeelingPhrase,
} from './feeling.ts'
import { createLibraryBackup, mergeLibrary, readLibraryBackup } from './library-backup.ts'
import { renderMonthBookDay } from './month-book.ts'
import { NEUTRAL_DAY } from './day-colour.ts'
import { createArchiveStore, parseArchiveMemoirs } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Feeling, Memoir } from './types.ts'
import { parseMemoir, parseMemoirList } from './validation.ts'
import { buildYear } from './year.ts'

function make(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id, title: `Memoir ${id}`, ...overrides }
}

/* ---------- schema and validation ---------- */

test('the five feelings are plain words, best first', () => {
  assert.deepEqual([...feelings], ['great', 'good', 'okay', 'low', 'rough'])
  assert.equal(feelingLabel('okay'), 'Okay')
})

test('parseMemoir keeps every valid feeling', () => {
  for (const feeling of feelings) {
    assert.equal(parseMemoir({ ...createSampleMemoir(), feeling })?.feeling, feeling)
  }
})

test('parseMemoir drops an invalid feeling and keeps the memoir', () => {
  const bad: unknown[] = ['Good', 'GOOD', ' good', 'happy', '', 5, null, true, {}, ['good'], '😀']
  for (const value of bad) {
    const parsed = parseMemoir({ ...createSampleMemoir(), feeling: value })
    assert.ok(parsed, `memoir dropped for ${JSON.stringify(value)}`)
    assert.equal('feeling' in parsed, false, JSON.stringify(value))
    assert.equal(parsed.assets.length, 3)
  }
})

test('a memoir without a feeling is unchanged by parsing', () => {
  const old = JSON.parse(JSON.stringify(createSampleMemoir())) as Memoir
  const parsed = parseMemoir(old)
  assert.ok(parsed)
  assert.equal('feeling' in parsed, false)
  assert.deepEqual(parsed, old)
})

test('describeFeeling gives the plain phrase, or nothing', () => {
  assert.equal(describeFeeling('good'), 'Felt good')
  assert.equal(describeFeeling('rough'), 'Felt rough')
  assert.equal(describeFeeling(undefined), '')
  assert.equal(describeFeeling('happy'), '')
  assert.equal(feelingPhrase('low'), 'felt low')
  assert.equal(feelingPhrase(undefined), '')
})

test('the feeling survives saving to and loading from the archive and a plain list', () => {
  const memoir = make('felt', { feeling: 'great' })
  const [loaded] = parseArchiveMemoirs(JSON.parse(JSON.stringify(createArchiveStore([memoir]))))
  assert.equal(loaded?.feeling, 'great')
  const [fromList] = parseMemoirList(JSON.parse(JSON.stringify([memoir])))
  assert.equal(fromList?.feeling, 'great')
})

/* ---------- setting it ---------- */

test('updateMemoirFeeling sets, changes and clears the feeling', () => {
  const base = createSampleMemoir()
  const good = updateMemoirFeeling(base, 'good')
  assert.equal(good.feeling, 'good')
  assert.notEqual(good, base)
  assert.equal('feeling' in base, false)
  assert.equal(updateMemoirFeeling(good, 'low').feeling, 'low')

  // Tapping the chosen word again clears it, and the key goes away entirely.
  const cleared = updateMemoirFeeling(good, 'good')
  assert.equal('feeling' in cleared, false)
  assert.equal('feeling' in updateMemoirFeeling(good, null), false)
  assert.ok(parseMemoir(cleared))
})

test('updateMemoirFeeling ignores a clear on a memoir with none, and an unknown word', () => {
  const base = createSampleMemoir()
  assert.equal(updateMemoirFeeling(base, null), base)
  assert.equal(updateMemoirFeeling(base, 'happy' as Feeling), base)
})

test('saving merges the feeling with another tab: it wins its own field and keeps theirs', () => {
  const base = createSampleMemoir()
  const draft = updateMemoirFeeling(base, 'great')
  const stored = structuredClone({ ...base, title: 'Renamed in another tab' })
  const saved = mergeDraftForSave(draft, base, stored)
  assert.equal(saved.feeling, 'great')
  assert.equal(saved.title, 'Renamed in another tab')
  assert.ok(parseMemoir(saved))

  // Clearing a feeling the other tab also kept still clears it, and the other tab's text stays.
  const withFeeling = { ...base, feeling: 'good' as const }
  const clearing = updateMemoirFeeling(withFeeling, null)
  const elsewhere = structuredClone({ ...withFeeling, summary: 'Changed in another tab' })
  const savedClear = mergeDraftForSave(clearing, withFeeling, elsewhere)
  assert.equal(savedClear.feeling, undefined)
  assert.equal('feeling' in savedClear, false)
  assert.equal(Object.values(savedClear as Record<string, unknown>).includes(undefined), false)
  assert.equal(savedClear.summary, 'Changed in another tab')
  assert.ok(parseMemoir(savedClear))

  // An edit to a different field leaves a feeling set elsewhere alone.
  const titleOnly = { ...base, title: 'My title' }
  const feltElsewhere = structuredClone({ ...base, feeling: 'low' as const })
  assert.equal(mergeDraftForSave(titleOnly, base, feltElsewhere).feeling, 'low')
})

/* ---------- portable file ---------- */

test('the feeling round-trips through a .memoir file', () => {
  for (const feeling of feelings) {
    const restored = parsePortableMemoirArchive(buildPortableMemoirArchive(make('p', { feeling }))).memoir
    assert.equal(restored.feeling, feeling)
  }
  const none = parsePortableMemoirArchive(buildPortableMemoirArchive(make('p'))).memoir
  assert.equal('feeling' in none, false)
})

/* ---------- backup, restore, merge ---------- */

const NOW = new Date('2026-06-01T12:00:00.000Z')

test('the feeling round-trips through a library backup', async () => {
  const felt = make('felt', { feeling: 'okay' })
  const plain = make('plain')
  const result = await createLibraryBackup([felt, plain], NOW)
  assert.deepEqual(result.skipped, [])
  const restored = await readLibraryBackup(result.blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [felt, plain])
    assert.equal(restored.memoirs[0]?.feeling, 'okay')
    assert.equal('feeling' in (restored.memoirs[1] ?? {}), false)
  }
})

test('merging a backup keeps the feeling, takes it from a newer copy, and drops an invalid value', () => {
  const existing = [make('a', { feeling: 'good', updatedAt: '2026-05-01T10:00:00.000Z' }), make('b')]
  const incoming = [
    make('a', { feeling: 'low', updatedAt: '2026-05-02T10:00:00.000Z' }),
    make('c', { feeling: 'great' }),
    { ...make('d'), feeling: 'ecstatic' } as unknown as Memoir,
  ]
  const merged = mergeLibrary(existing, incoming)
  assert.equal(merged.added, 2)
  assert.equal(merged.updated, 1)
  const byId = new Map(merged.memoirs.map((memoir) => [memoir.id, memoir]))
  assert.equal(byId.get('a')?.feeling, 'low')
  assert.equal(byId.get('b')?.feeling, undefined)
  assert.equal(byId.get('c')?.feeling, 'great')
  assert.equal('feeling' in (byId.get('d') ?? {}), false)

  // An older backup copy never replaces the feeling already in the library.
  const older = mergeLibrary(existing, [make('a', { feeling: 'rough', updatedAt: '2026-04-01T10:00:00.000Z' })])
  assert.equal(older.memoirs.find((memoir) => memoir.id === 'a')?.feeling, 'good')

  // A copy that differs only by its feeling is not "unchanged".
  const same = make('s', { updatedAt: '2026-05-01T10:00:00.000Z' })
  const differs = mergeLibrary([same], [{ ...same, feeling: 'good', updatedAt: '2026-05-03T10:00:00.000Z' }])
  assert.equal(differs.updated, 1)
  assert.equal(differs.memoirs[0]?.feeling, 'good')
})

/* ---------- Library filter and search ---------- */

test('hasAnyFeeling is true only when some memoir has a known feeling', () => {
  assert.equal(hasAnyFeeling([make('a'), make('b')]), false)
  assert.equal(hasAnyFeeling([make('a'), make('b', { feeling: 'low' })]), true)
  assert.equal(hasAnyFeeling([{ feeling: 'happy' as Feeling }]), false)
  assert.equal(hasAnyFeeling([]), false)
})

test('the feeling filter keeps matching memoirs and "All feelings" keeps everything', () => {
  const memoirs = [make('a', { feeling: 'good' }), make('b', { feeling: 'low' }), make('c'), make('d', { feeling: 'good' })]
  assert.deepEqual(filterByFeeling(memoirs, 'good').map((m) => m.id), ['a', 'd'])
  assert.deepEqual(filterByFeeling(memoirs, 'low').map((m) => m.id), ['b'])
  assert.deepEqual(filterByFeeling(memoirs, 'great'), [])
  assert.deepEqual(filterByFeeling(memoirs, '').map((m) => m.id), ['a', 'b', 'c', 'd'])
  assert.deepEqual(filterByFeeling(memoirs, 'nonsense').map((m) => m.id), ['a', 'b', 'c', 'd'])
})

test('search ignores case and looks in title, summary and note', () => {
  const memoirs = [
    make('a', { title: 'Beach walk' }),
    make('b', { summary: 'Rain on the BEACH' }),
    make('c', { notes: 'bring a beach towel' }),
    make('d', { title: 'Garden' }),
  ]
  assert.deepEqual(filterBySearch(memoirs, ' beach ').map((m) => m.id), ['a', 'b', 'c'])
  assert.deepEqual(filterBySearch(memoirs, '   ').map((m) => m.id), ['a', 'b', 'c', 'd'])
})

test('search and the feeling filter combine, and clearing both shows everything', () => {
  const memoirs = [
    make('a', { title: 'Beach walk', feeling: 'good' }),
    make('b', { title: 'Beach storm', feeling: 'low' }),
    make('c', { title: 'Garden', feeling: 'good' }),
    make('d', { title: 'Beach nap' }),
  ]
  assert.deepEqual(filterLibrary(memoirs, 'beach', 'good').map((m) => m.id), ['a'])
  assert.deepEqual(filterLibrary(memoirs, 'beach', 'low').map((m) => m.id), ['b'])
  assert.deepEqual(filterLibrary(memoirs, 'beach', '').map((m) => m.id), ['a', 'b', 'd'])
  assert.deepEqual(filterLibrary(memoirs, '', 'good').map((m) => m.id), ['a', 'c'])
  assert.deepEqual(filterLibrary(memoirs, 'garden', 'low'), [])
  assert.deepEqual(filterLibrary(memoirs, '', '').map((m) => m.id), ['a', 'b', 'c', 'd'])
  assert.equal(memoirs.length, 4)
})

/* ---------- Year view ---------- */

test('the Year view shows only matching days when a feeling is chosen; the others are empty', () => {
  const memoirs = [
    make('a', { dayDate: '2026-03-01', feeling: 'good' }),
    make('b', { dayDate: '2026-03-02', feeling: 'low' }),
    make('c', { dayDate: '2026-03-03' }),
    make('d', { dayDate: '2026-03-04', feeling: 'good' }),
  ]
  const march = (list: Memoir[]) => buildYear(list, 2026, 'en-GB')[2]!.days
  const filled = (list: Memoir[]) => march(list).filter((entry) => entry.memoirs.length > 0).map((entry) => entry.day)

  assert.deepEqual(filled(memoirs), ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'])
  assert.deepEqual(filled(filterByFeeling(memoirs, 'good')), ['2026-03-01', '2026-03-04'])
  assert.deepEqual(filled(filterByFeeling(memoirs, 'low')), ['2026-03-02'])
  assert.deepEqual(filled(filterByFeeling(memoirs, 'great')), [])
  // A day with two memoirs keeps only the ones that match.
  const two = [...memoirs, make('e', { dayDate: '2026-03-01', feeling: 'low' })]
  const day = march(filterByFeeling(two, 'good'))[0]!
  assert.deepEqual(day.memoirs.map((m) => m.id), ['a'])
  assert.equal(march(filterByFeeling(two, ''))[0]!.memoirs.length, 2)
})

test('a Year square with several memoirs names a feeling only when they all share it', () => {
  assert.equal(sharedFeelingPhrase([make('a', { feeling: 'good' })]), 'felt good')
  assert.equal(sharedFeelingPhrase([make('a', { feeling: 'good' }), make('b', { feeling: 'good' })]), 'felt good')
  assert.equal(sharedFeelingPhrase([make('a', { feeling: 'good' }), make('b', { feeling: 'low' })]), '')
  assert.equal(sharedFeelingPhrase([make('a', { feeling: 'good' }), make('b')]), '')
  assert.equal(sharedFeelingPhrase([make('a')]), '')
})

/* ---------- exports ---------- */

test('the HTML export says how the day felt, only when it is set', () => {
  const felt = renderMemoirHtml(make('h', { feeling: 'good' }))
  assert.match(felt, /<p class="meta">\d+ photos · \w+ · Felt good<\/p>/)
  const plain = renderMemoirHtml(make('h'))
  assert.equal(plain.includes('Felt '), false)
  assert.match(plain, /<p class="meta">\d+ photos · \w+<\/p>/)
})

test('an export with no feeling is byte-identical to one with an unknown feeling', () => {
  const plain = renderMemoirHtml(createSampleMemoir())
  const unknown = renderMemoirHtml({ ...createSampleMemoir(), feeling: 'happy' as Feeling })
  assert.equal(unknown, plain)
})

test('the Month book shows the feeling for a day only when it is set', () => {
  const felt = renderMonthBookDay(make('m', { dayDate: '2026-03-01', feeling: 'rough' }), NEUTRAL_DAY)
  assert.match(felt, /Felt rough/)
  const plain = renderMonthBookDay(make('m', { dayDate: '2026-03-01' }), NEUTRAL_DAY)
  assert.equal(plain.includes('Felt '), false)
})
