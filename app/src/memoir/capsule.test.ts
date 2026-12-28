import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import {
  buildPortableMemoirArchive,
  parsePortableMemoirArchive,
  todayDay,
} from '../../../packages/memoir-core/index.mjs'
import {
  describeSeal,
  describeSealProblem,
  formatSealDate,
  isSealed,
  memoirName,
  openMemoirs,
  sealDay,
  tomorrowDay,
} from './capsule.ts'
import { NEUTRAL_DAY } from './day-colour.ts'
import { mergeDraftForSave, updateMemoirSealedUntil } from './document.ts'
import { exportMemoirHtml, exportPortableMemoir, MEMOIR_SEALED, openMemoirPrintPreview } from './export.ts'
import { filterByFeeling, filterBySearch, filterLibrary, hasAnyFeeling, sharedFeelingPhrase } from './feeling.ts'
import { createLibraryBackup, mergeLibrary, readLibraryBackup } from './library-backup.ts'
import { buildMonthBook, selectMonthMemoirs } from './month-book.ts'
import { createArchiveStore, parseArchiveMemoirs, parseArchiveReport } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir, parseMemoirList } from './validation.ts'
import { buildYear, entriesOnThisDay } from './year.ts'

const { ReaderScreen } = await import('./ui/ReaderScreen.tsx')
const { ArchiveScreen } = await import('./ui/ArchiveScreen.tsx')
const { YearView } = await import('./ui/YearView.tsx')
const { SealDialog } = await import('./ui/SealDialog.tsx')

function make(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id, title: `Memoir ${id}`, ...overrides }
}

const NOW = new Date('2026-06-01T12:00:00.000Z')
const SECRET = { title: 'Secret harbour trip', summary: 'We rowed to the lighthouse.', notes: 'lighthouse picnic' }

function inZone<T>(zone: string, run: () => T): T {
  const original = process.env.TZ
  process.env.TZ = zone
  try {
    return run()
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
}

/* ---------- schema ---------- */

test('parseMemoir keeps a real sealedUntil day, including one far in the future', () => {
  for (const day of ['2027-06-14', '2026-12-08', '2999-01-01', '2024-02-29', '1999-12-31']) {
    assert.equal(parseMemoir({ ...createSampleMemoir(), sealedUntil: day })?.sealedUntil, day)
  }
})

test('parseMemoir drops an invalid sealedUntil and keeps the memoir', () => {
  const bad: unknown[] = ['2027-02-30', '2027-13-01', '2027-6-14', '14/06/2027', '2027-06-14T10:00:00Z', ' 2027-06-14', '', 20270614, null, true, {}, ['2027-06-14'], '0099-01-01']
  for (const value of bad) {
    const parsed = parseMemoir({ ...createSampleMemoir(), sealedUntil: value })
    assert.ok(parsed, `memoir dropped for ${JSON.stringify(value)}`)
    assert.equal('sealedUntil' in parsed, false, JSON.stringify(value))
    assert.equal(parsed.assets.length, 3)
  }
})

test('a memoir without sealedUntil is unchanged by parsing', () => {
  const old = JSON.parse(JSON.stringify(createSampleMemoir())) as Memoir
  const parsed = parseMemoir(old)
  assert.ok(parsed)
  assert.equal('sealedUntil' in parsed, false)
  assert.deepEqual(parsed, old)
})

/* ---------- isSealed ---------- */

test('a memoir is sealed until its day and opens by itself on it', () => {
  const sealed = { sealedUntil: '2027-06-14' }
  assert.equal(isSealed(sealed, '2027-06-12'), true)
  assert.equal(isSealed(sealed, '2027-06-13'), true, 'the day before')
  assert.equal(isSealed(sealed, '2027-06-14'), false, 'the day itself')
  assert.equal(isSealed(sealed, '2027-06-15'), false)
  assert.equal(isSealed(sealed, '2028-01-01'), false)
  assert.equal(isSealed(sealed, '2026-12-31'), true, 'across a year end')
})

test('a memoir with no seal, or an unusable one, is never sealed', () => {
  assert.equal(isSealed({}, '2027-01-01'), false)
  assert.equal(isSealed(null, '2027-01-01'), false)
  assert.equal(isSealed(undefined, '2027-01-01'), false)
  assert.equal(isSealed({ sealedUntil: 'soon' }, '2027-01-01'), false)
  assert.equal(isSealed({ sealedUntil: '2027-02-30' }, '2027-01-01'), false)
  assert.equal(sealDay({ sealedUntil: 'soon' }), '')
})

test('isSealed follows the device day: midnight in each time zone is when it opens', () => {
  const sealed = { sealedUntil: '2027-06-14' }
  // 23:30 on 13 June local time, then 00:30 on 14 June, in a zone far west and a zone far east.
  for (const zone of ['America/Los_Angeles', 'Pacific/Kiritimati', 'UTC', 'Asia/Kolkata']) {
    inZone(zone, () => {
      const before = new Date(2027, 5, 13, 23, 30)
      const after = new Date(2027, 5, 14, 0, 30)
      assert.equal(isSealed(sealed, todayDay(before)), true, `${zone} before midnight`)
      assert.equal(isSealed(sealed, todayDay(after)), false, `${zone} after midnight`)
    })
  }
  // The same instant is the 13th in Los Angeles and the 14th in Kiritimati.
  const instant = new Date('2027-06-14T02:00:00Z')
  assert.equal(inZone('America/Los_Angeles', () => isSealed(sealed, todayDay(instant))), true)
  assert.equal(inZone('Pacific/Kiritimati', () => isSealed(sealed, todayDay(instant))), false)
})

test('with no day given, isSealed uses the device day', () => {
  const tomorrow = tomorrowDay()
  assert.equal(isSealed({ sealedUntil: tomorrow }), true)
  assert.equal(isSealed({ sealedUntil: todayDay() }), false)
})

test('tomorrowDay and describeSealProblem', () => {
  assert.equal(tomorrowDay('2026-12-07'), '2026-12-08')
  assert.equal(tomorrowDay('2026-12-31'), '2027-01-01')
  assert.equal(tomorrowDay('2028-02-28'), '2028-02-29')
  assert.equal(tomorrowDay('2027-02-28'), '2027-03-01')
  assert.equal(describeSealProblem('2026-12-08', '2026-12-07'), null)
  assert.equal(describeSealProblem('2030-01-01', '2026-12-07'), null)
  assert.ok(describeSealProblem('2026-12-07', '2026-12-07'), 'today is not enough')
  assert.ok(describeSealProblem('2026-12-06', '2026-12-07'))
  assert.ok(describeSealProblem('', '2026-12-07'))
  assert.ok(describeSealProblem('2027-02-30', '2026-12-07'))
})

test('the seal line uses the person\'s date format and names no title', () => {
  assert.equal(formatSealDate('2027-06-14', 'en-GB'), '14 June 2027')
  assert.equal(formatSealDate('2027-06-14', 'en-US'), 'June 14, 2027')
  assert.equal(formatSealDate('nope', 'en-GB'), '')
  assert.equal(describeSeal({ sealedUntil: '2027-06-14' }, 'en-GB'), 'Sealed until 14 June 2027')
  assert.equal(describeSeal({}, 'en-GB'), '')
  const memoir = make('n', { ...SECRET, sealedUntil: '2999-01-01' })
  assert.equal(memoirName(memoir, '2026-12-07', 'en-GB'), 'Sealed until 1 January 2999')
  assert.equal(memoirName(memoir, '2999-01-01', 'en-GB'), SECRET.title)
  assert.deepEqual(openMemoirs([memoir, make('o')], '2026-12-07').map((m) => m.id), ['o'])
})

/* ---------- setting and clearing ---------- */

test('updateMemoirSealedUntil seals, re-seals and opens', () => {
  const base = createSampleMemoir()
  const sealed = updateMemoirSealedUntil(base, '2027-06-14', new Date(2026, 11, 7))
  assert.equal(sealed.sealedUntil, '2027-06-14')
  assert.notEqual(sealed, base)
  assert.equal('sealedUntil' in base, false)
  assert.ok(parseMemoir(sealed))

  assert.equal(updateMemoirSealedUntil(sealed, '2027-06-14', new Date(2026, 11, 7)), sealed, 'same day is no edit')
  assert.equal(updateMemoirSealedUntil(sealed, '2028-01-01', new Date(2026, 11, 7)).sealedUntil, '2028-01-01')

  const opened = updateMemoirSealedUntil(sealed, null)
  assert.equal('sealedUntil' in opened, false)
  assert.equal(updateMemoirSealedUntil(base, null), base, 'opening an open memoir is no edit')
})

test('updateMemoirSealedUntil refuses today, the past and nonsense', () => {
  const base = createSampleMemoir()
  const now = new Date(2026, 11, 7, 15)
  for (const day of ['2026-12-07', '2026-12-06', '2020-01-01', '2027-02-30', '', 'soon']) {
    assert.equal(updateMemoirSealedUntil(base, day, now), base, day)
  }
})

test('saving merges the seal with another tab: it wins its own field and keeps theirs', () => {
  const base = createSampleMemoir()
  const draft = updateMemoirSealedUntil(base, '2999-01-01')
  const stored = structuredClone({ ...base, title: 'Renamed in another tab' })
  const saved = mergeDraftForSave(draft, base, stored)
  assert.equal(saved.sealedUntil, '2999-01-01')
  assert.equal(saved.title, 'Renamed in another tab')
  assert.ok(parseMemoir(saved))

  // Opening early clears the seal even though the other tab also kept it, and keeps their text.
  const sealedBase = { ...base, sealedUntil: '2999-01-01' }
  const opening = updateMemoirSealedUntil(sealedBase, null)
  const elsewhere = structuredClone({ ...sealedBase, summary: 'Changed in another tab' })
  const savedOpen = mergeDraftForSave(opening, sealedBase, elsewhere)
  assert.equal(savedOpen.sealedUntil, undefined)
  assert.equal(savedOpen.summary, 'Changed in another tab')
  assert.equal('sealedUntil' in (parseMemoir(savedOpen) ?? {}), false)

  // An edit to a different field leaves a seal made elsewhere alone.
  const titleOnly = { ...base, title: 'My title' }
  const sealedElsewhere = structuredClone({ ...base, sealedUntil: '2999-01-01' })
  assert.equal(mergeDraftForSave(titleOnly, base, sealedElsewhere).sealedUntil, '2999-01-01')
})

/* ---------- portable file, backup, restore, merge ---------- */

test('the seal round-trips through a .memoir file, the archive and a plain list', () => {
  const memoir = make('p', { sealedUntil: '2027-06-14' })
  assert.equal(parsePortableMemoirArchive(buildPortableMemoirArchive(memoir)).memoir.sealedUntil, '2027-06-14')
  const none = parsePortableMemoirArchive(buildPortableMemoirArchive(make('p'))).memoir
  assert.equal('sealedUntil' in none, false)
  const [loaded] = parseArchiveMemoirs(JSON.parse(JSON.stringify(createArchiveStore([memoir]))))
  assert.equal(loaded?.sealedUntil, '2027-06-14')
  const [fromList] = parseMemoirList(JSON.parse(JSON.stringify([memoir])))
  assert.equal(fromList?.sealedUntil, '2027-06-14')
})

test('a library backup keeps a sealed memoir, seal and all', async () => {
  const sealed = make('sealed', { ...SECRET, sealedUntil: '2999-01-01' })
  const plain = make('plain')
  const result = await createLibraryBackup([sealed, plain], NOW)
  assert.deepEqual(result.skipped, [])
  const restored = await readLibraryBackup(result.blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [sealed, plain])
    assert.equal(restored.memoirs[0]?.sealedUntil, '2999-01-01')
    assert.equal('sealedUntil' in (restored.memoirs[1] ?? {}), false)
  }
})

test('merging a backup keeps the seal, takes it from a newer copy, and drops an invalid value', () => {
  const existing = [make('a', { sealedUntil: '2999-01-01', updatedAt: '2026-05-01T10:00:00.000Z' }), make('b')]
  const incoming = [
    make('a', { sealedUntil: '2999-06-01', updatedAt: '2026-05-02T10:00:00.000Z' }),
    make('c', { sealedUntil: '2999-02-02' }),
    { ...make('d'), sealedUntil: 'soon' } as unknown as Memoir,
  ]
  const merged = mergeLibrary(existing, incoming)
  assert.equal(merged.added, 2)
  assert.equal(merged.updated, 1)
  const byId = new Map(merged.memoirs.map((memoir) => [memoir.id, memoir]))
  assert.equal(byId.get('a')?.sealedUntil, '2999-06-01')
  assert.equal(byId.get('b')?.sealedUntil, undefined)
  assert.equal(byId.get('c')?.sealedUntil, '2999-02-02')
  assert.equal('sealedUntil' in (byId.get('d') ?? {}), false)

  const older = mergeLibrary(existing, [make('a', { updatedAt: '2026-04-01T10:00:00.000Z' })])
  assert.equal(older.memoirs.find((memoir) => memoir.id === 'a')?.sealedUntil, '2999-01-01')

  const same = make('s', { updatedAt: '2026-05-01T10:00:00.000Z' })
  const differs = mergeLibrary([same], [{ ...same, sealedUntil: '2999-01-01', updatedAt: '2026-05-03T10:00:00.000Z' }])
  assert.equal(differs.updated, 1)
  assert.equal(differs.memoirs[0]?.sealedUntil, '2999-01-01')
})

/* ---------- single-memoir exports ---------- */

test('every single-memoir export refuses a sealed memoir', async () => {
  const sealed = make('x', { ...SECRET, sealedUntil: '2999-01-01' })
  for (const run of [
    () => exportMemoirHtml(sealed),
    () => exportPortableMemoir(sealed),
    () => openMemoirPrintPreview(sealed),
  ]) {
    await assert.rejects(run(), (error: unknown) => error instanceof Error && error.message === MEMOIR_SEALED)
  }
})

/* ---------- Library search, feeling filter, On this day ---------- */

test('search never matches the text of a sealed memoir, and does once it opens', () => {
  const memoirs = [
    make('open', { title: 'Lighthouse day' }),
    make('sealed', { ...SECRET, sealedUntil: '2999-01-01' }),
  ]
  assert.deepEqual(filterBySearch(memoirs, 'lighthouse', '2026-12-07').map((m) => m.id), ['open'])
  assert.deepEqual(filterBySearch(memoirs, 'harbour', '2026-12-07'), [])
  assert.deepEqual(filterBySearch(memoirs, 'picnic', '2026-12-07'), [])
  assert.deepEqual(filterBySearch(memoirs, 'sealed', '2026-12-07'), [])
  assert.deepEqual(filterBySearch(memoirs, '', '2026-12-07').map((m) => m.id), ['open', 'sealed'])
  assert.deepEqual(filterBySearch(memoirs, 'harbour', '2999-01-01').map((m) => m.id), ['sealed'])
})

test('a sealed memoir has no feeling while it is sealed, and gets it back when it opens', () => {
  const memoirs = [
    make('a', { feeling: 'good' }),
    make('b', { feeling: 'good', sealedUntil: '2999-01-01' }),
    make('c', { feeling: 'low', sealedUntil: '2999-01-01' }),
  ]
  assert.deepEqual(filterByFeeling(memoirs, 'good', '2026-12-07').map((m) => m.id), ['a'])
  assert.deepEqual(filterByFeeling(memoirs, 'low', '2026-12-07'), [])
  assert.deepEqual(filterByFeeling(memoirs, 'good', '2999-01-01').map((m) => m.id), ['a', 'b'])
  assert.deepEqual(filterLibrary(memoirs, '', 'good', '2026-12-07').map((m) => m.id), ['a'])
  assert.equal(hasAnyFeeling([memoirs[1]!, memoirs[2]!], '2026-12-07'), false)
  assert.equal(hasAnyFeeling([memoirs[1]!, memoirs[2]!], '2999-01-01'), true)
  assert.equal(hasAnyFeeling(memoirs, '2026-12-07'), true)
})

test('On this day skips a sealed memoir, and shows it once it has opened', () => {
  const memoirs = [
    make('open', { dayDate: '2024-12-07' }),
    make('sealed', { dayDate: '2025-12-07', sealedUntil: '2027-01-01' }),
  ]
  assert.deepEqual(entriesOnThisDay(memoirs, '2026-12-07').map((m) => m.id), ['open'])
  assert.deepEqual(entriesOnThisDay(memoirs, '2027-12-07').map((m) => m.id), ['sealed', 'open'])
})

/* ---------- Year view ---------- */

test('the Year view still has a square for a sealed day, in the same place', () => {
  const memoirs = [make('a', { dayDate: '2026-03-01', sealedUntil: '2999-01-01' }), make('b', { dayDate: '2026-03-02' })]
  const march = buildYear(memoirs, 2026, 'en-GB')[2]!.days
  assert.deepEqual(march.filter((entry) => entry.memoirs.length > 0).map((entry) => entry.day), ['2026-03-01', '2026-03-02'])
})

function renderYear(memoirs: Memoir[], today: string, feelingFilter: '' | 'good' = '') {
  const noop = () => {}
  return renderToStaticMarkup(createElement(YearView, {
    memoirs,
    today,
    initialYear: 2026,
    rememberYear: noop,
    takeReturnDay: () => null,
    feelingFilter,
    onOpen: noop,
    onShowList: noop,
  }))
}

test('the Year view names a sealed day as sealed, never by its title, and offers no book for it', () => {
  const sealed = make('s', { ...SECRET, dayDate: '2026-03-01', sealedUntil: '2999-01-01', feeling: 'good' })
  const markup = renderYear([sealed], '2026-12-07')
  assert.match(markup, /data-day="2026-03-01"/)
  assert.match(markup, /aria-label="Sealed until [^"]*2999[^"]*, /)
  assert.equal(markup.includes('Secret harbour'), false)
  assert.equal(markup.includes('felt good'), false)
  assert.equal(markup.includes('Make month book'), false, 'a month with only sealed days has no book')

  const open = renderYear([{ ...sealed, sealedUntil: '2026-06-01' }], '2026-12-07')
  assert.match(open, /aria-label="Secret harbour trip, /)
  assert.match(open, /felt good/)
  assert.match(open, /Make month book/)
})

test('the Year view feeling filter treats a sealed memoir as having no feeling', () => {
  const sealed = make('s', { dayDate: '2026-03-01', sealedUntil: '2999-01-01', feeling: 'good' })
  const markup = renderYear([sealed, make('o', { dayDate: '2026-03-02', feeling: 'good' })], '2026-12-07', 'good')
  assert.equal(markup.includes('data-day="2026-03-01"'), false)
  assert.match(markup, /data-day="2026-03-02"/)
})

/* ---------- Month book ---------- */

test('the Month book leaves sealed memoirs out and counts only the days it includes', () => {
  const memoirs = [
    make('a', { dayDate: '2026-03-01' }),
    make('b', { ...SECRET, dayDate: '2026-03-02', sealedUntil: '2999-01-01' }),
    make('c', { dayDate: '2026-03-03' }),
  ]
  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-03', '2026-12-07').map((m) => m.id), ['a', 'c'])
  const book = buildMonthBook({ memoirs, month: '2026-03', dayColour: () => NEUTRAL_DAY })
  assert.equal(book.dayCount, 2)
  assert.equal(book.memoirCount, 2)
  assert.equal(book.html.includes('Secret harbour'), false)
  assert.equal(book.html.includes('lighthouse'), false)
  assert.equal(book.html.includes('Sealed'), false)
  assert.equal(book.html.includes('2026-03-02'), false)

  // It joins the book on the day it opens.
  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-03', '2999-01-01').map((m) => m.id), ['a', 'b', 'c'])
  // A month with only sealed memoirs has no book.
  assert.throws(() => buildMonthBook({ memoirs: [memoirs[1]!], month: '2026-03', dayColour: () => NEUTRAL_DAY }))
})

/* ---------- screens ---------- */

function renderReader(draft: Memoir, today: string) {
  const noop = () => {}
  return renderToStaticMarkup(createElement(ReaderScreen, {
    draft,
    today,
    isSaved: true,
    cinemaOpen: false,
    onOpenCinema: noop,
    onCloseCinema: noop,
    onBack: noop,
    onEdit: noop,
    onAddOwnWords: noop,
    onSave: noop,
    onShare: noop,
    onSelectChromaAccent: noop,
    onFeelingChange: noop,
    onBrowseName: noop,
    browsableNames: { people: [], places: [] },
    onSeal: noop,
    onUnseal: noop,
  }))
}

test('the Reader of a sealed memoir shows only the date, its seal and the way to open it', () => {
  const draft = make('r', { ...SECRET, quote: 'A line of the quote', dayDate: '2026-03-01', sealedUntil: '2999-01-01', feeling: 'great' })
  const markup = renderReader(draft, '2026-12-07')
  assert.match(markup, /SAT 1 MAR|SUN 1 MAR|MON 1 MAR|TUE 1 MAR|WED 1 MAR|THU 1 MAR|FRI 1 MAR/i)
  assert.match(markup, /Sealed until/)
  assert.match(markup, />Open it now</)
  assert.match(markup, />Library</)
  for (const hidden of ['Secret harbour', 'lighthouse', 'A line of the quote', '<img', 'Play', 'Edit', 'Share', 'Save', 'Seal until a date', 'felt', 'Felt', 'How did this day feel']) {
    assert.equal(markup.includes(hidden), false, `shows "${hidden}"`)
  }
})

test('the Reader opens by itself on the day, with everything back and the way to seal again', () => {
  const draft = make('r', { ...SECRET, sealedUntil: '2999-01-01' })
  const markup = renderReader(draft, '2999-01-01')
  assert.match(markup, /Secret harbour trip/)
  assert.match(markup, /<img/)
  assert.match(markup, />Seal until a date</)
  assert.equal(markup.includes('Open it now'), false)
  assert.equal(markup.includes('Sealed until'), false)
})

test('an open memoir offers "Seal until a date" and nothing about a seal', () => {
  const markup = renderReader(make('r', SECRET), '2026-12-07')
  assert.match(markup, />Seal until a date</)
  assert.equal(markup.includes('Sealed'), false)
})

test('the seal dialog asks for a date from tomorrow, warns once, and has Seal and Cancel', () => {
  const noop = () => {}
  const markup = renderToStaticMarkup(createElement(SealDialog, { today: '2026-12-07', onSeal: noop, onCancel: noop }))
  assert.match(markup, /type="date"/)
  assert.match(markup, /min="2026-12-08"/)
  assert.match(markup, /You won&#x27;t be able to read it until then\./)
  assert.match(markup, /<button type="submit" class="btn btn-primary" disabled="">Seal<\/button>/)
  assert.match(markup, />Cancel</)
})

function renderLibrary(memoirs: Memoir[]) {
  const noop = () => {}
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
  }))
}

test('a sealed Library row keeps its date and colour block and shows only the seal', () => {
  const sealed = make('s', { ...SECRET, dayDate: '2026-03-14', sealedUntil: '2999-01-01', feeling: 'good' })
  const open = make('o', { title: 'Open one', dayDate: '2026-03-15' })
  const markup = renderLibrary([sealed, open])
  assert.match(markup, /<span class="diary-day">14<\/span>/)
  assert.match(markup, /Sealed until/)
  // The open button is named by what it shows (the date, with its year, and the seal line): its name points at those two spans.
  const sealedButton = /<button type="button" class="diary-open" aria-labelledby="([^"]+) ([^"]+)"><span class="diary-title" id="\2">Sealed until/.exec(markup)
  assert.match(markup, /<div class="diary-card">/)
  assert.ok(sealedButton, 'the open button is named by two pieces of what it shows')
  assert.match(markup, new RegExp(`id="${sealedButton[1]}" aria-hidden="true"><span class="diary-day">\\d+</span><span class="diary-date-meta"><span class="diary-month-day">[^<]*</span><span class="sr-only"> 2026</span>`))
  assert.match(markup, new RegExp(`id="${sealedButton[2]}">Sealed until`))
  assert.match(markup, /<span class="sr-only"> 2026<\/span>/)
  assert.match(markup, /aria-label="Delete sealed memoir, /)
  for (const hidden of ['Secret harbour', 'lighthouse', 'Play Memoir s', 'Open Memoir s', 'Memoir s']) {
    assert.equal(markup.includes(hidden), false, `shows "${hidden}"`)
  }
  assert.match(markup, /Open one/)
  assert.match(markup, /Play Open one/)
  // Only the open memoir's photos are drawn.
  assert.equal((markup.match(/<img/g) ?? []).length, open.assets.length)
})

test('the Library row opens normally once the day has come', () => {
  const memoir = make('s', { ...SECRET, dayDate: '2026-03-14', sealedUntil: '2020-01-01' })
  const markup = renderLibrary([memoir])
  assert.match(markup, /Secret harbour trip/)
  assert.equal(markup.includes('Sealed until'), false)
})

test('a day square says a shared feeling only from open memoirs', () => {
  const sealed = make('s', { feeling: 'good', sealedUntil: '2999-01-01' })
  const open = make('o', { feeling: 'good' })
  assert.equal(sharedFeelingPhrase([sealed], '2026-12-07'), '')
  assert.equal(sharedFeelingPhrase([sealed, open], '2026-12-07'), '')
  assert.equal(sharedFeelingPhrase([open], '2026-12-07'), 'felt good')
  assert.equal(sharedFeelingPhrase([sealed, open], '2999-01-01'), 'felt good')
})

test('an invalid seal day says "real date"; a past or present day says "after today"', () => {
  assert.equal(describeSealProblem('275760-09-13', '2026-12-07'), 'Choose a real date.')
  assert.equal(describeSealProblem('12345-01-01', '2026-12-07'), 'Choose a real date.')
  assert.equal(describeSealProblem('2027-02-30', '2026-12-07'), 'Choose a real date.')
  assert.equal(describeSealProblem('', '2026-12-07'), 'Choose a real date.')
  assert.equal(describeSealProblem('2026-12-07', '2026-12-07'), 'Choose a date after today.')
})

test('the seal dialog warns that unsaved changes are saved too, still as one line', () => {
  const noop = () => {}
  const plain = renderToStaticMarkup(createElement(SealDialog, { today: '2026-12-07', onSeal: noop, onCancel: noop }))
  const unsaved = renderToStaticMarkup(createElement(SealDialog, { today: '2026-12-07', hasUnsavedChanges: true, onSeal: noop, onCancel: noop }))
  assert.match(plain, /You won&#x27;t be able to read it until then\./)
  assert.match(unsaved, /Your changes will be saved, and you won&#x27;t be able to read it until then\./)
  assert.match(unsaved, /^<dialog /, 'a native dialog, so focus stays inside')
})

test('backup messages name a sealed memoir by its seal, never by its title', async () => {
  const bad = { ...make('bad', { ...SECRET, sealedUntil: '2999-01-01' }), musicTrack: { kind: 'link', name: 'x', url: 'ftp://nope' } }
  const result = await createLibraryBackup([bad as unknown as Memoir, make('fine')], NOW)
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0]!.title, /^Sealed until .*2999/)
  assert.equal(JSON.stringify(result.skipped).includes('Secret harbour'), false)

  // Once the day has come it is named normally.
  const open = { ...bad, sealedUntil: '2000-01-01' }
  const openResult = await createLibraryBackup([open as unknown as Memoir, make('fine')], NOW)
  assert.equal(openResult.skipped[0]?.title, SECRET.title)

  // Two different memoirs sharing an id: the one added under a new id is named by its seal.
  const first = make('twin', { title: 'First' })
  const second = make('twin', { ...SECRET, sealedUntil: '2999-01-01', createdAt: '2020-01-01T00:00:00.000Z' })
  const merged = mergeLibrary([], [first, second])
  assert.equal(merged.renamed.length, 1)
  assert.match(merged.renamed[0]!.title, /^Sealed until /)
})

test('a damaged stored record that is sealed is reported by its seal, not its title', () => {
  const damaged = { id: 'broken', title: 'Secret harbour trip', sealedUntil: '2999-01-01', assets: 'nope' }
  const open = { id: 'broken2', title: 'Plain title', assets: 'nope' }
  const { unreadable } = parseArchiveReport(createArchiveStore([damaged as unknown as Memoir, open as unknown as Memoir]))
  assert.equal(unreadable.length, 2)
  assert.match(unreadable[0]!.title ?? '', /^Sealed until /)
  assert.equal(unreadable[1]!.title, 'Plain title')
})
