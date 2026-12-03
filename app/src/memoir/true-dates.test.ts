import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPortableMemoirArchive,
  normalizeStoredDay,
  parsePortableMemoirArchive,
} from '../../../packages/memoir-core/index.mjs'
import { createMemoirDraft, hasUnsavedComposeWork, isDraftUnsaved, updateMemoirDay } from './document.ts'
import {
  compareMemoirsNewestFirst,
  dayOfMonth,
  formatDayDate,
  formatFullDay,
  formatMonthWeekday,
  memoirDay,
  resolveComposeDay,
  todayDay,
} from './day-date.ts'
import { msUntilNextDayBoundary, msUntilNextUtcDay } from './day-clock.ts'
import { msUntilNextLocalDay } from './day-date.ts'
import { renderMemoirHtml } from './export.ts'
import { createArchiveStore, parseArchiveMemoirs } from './storage.ts'
import { createSampleAssets, createSampleGeneratePayload, createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir, parseMemoirList } from './validation.ts'

// A zone far west of UTC, and two far east of it (one of them 14 hours ahead).
const WEST = { zone: 'America/Los_Angeles', offsetMinutes: 420 }
const EAST = { zone: 'Pacific/Kiritimati', offsetMinutes: -840 }
const EAST_NZ = { zone: 'Pacific/Auckland', offsetMinutes: -720 }
// Samoa skipped 30 December 2011 entirely: the zone jumped from 29 December to 31 December.
const APIA = { zone: 'Pacific/Apia', offsetMinutes: -780 }

function inZone<T>(zone: { zone: string; offsetMinutes: number }, run: () => T): T {
  const original = process.env.TZ
  process.env.TZ = zone.zone
  try {
    assert.equal(new Date(2025, 5, 14, 12).getTimezoneOffset(), zone.offsetMinutes, `time zone ${zone.zone} did not apply`)
    return run()
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
}

function datedMemoir(): Memoir {
  const memoir = createSampleMemoir()
  memoir.dayDate = '2025-06-14'
  memoir.assets = memoir.assets.map((asset, index) => (index === 0 ? { ...asset, takenAt: '2025-06-13' } : asset))
  return memoir
}

test('parseMemoir keeps a valid dayDate and takenAt', () => {
  const parsed = parseMemoir(datedMemoir())
  assert.equal(parsed?.dayDate, '2025-06-14')
  assert.equal(parsed?.assets[0]?.takenAt, '2025-06-13')
  assert.equal('takenAt' in (parsed?.assets[1] ?? {}), false)
})

test('parseMemoir drops values that are not real days and keeps the memoir', () => {
  const bad: unknown[] = [
    '2025-02-31',
    '2025-13-01',
    '2025-00-10',
    '0000-01-01',
    '1899-12-31',
    '2999-01-01',
    '2025-06-14T10:00:00.000Z',
    '2025-6-4',
    '20250614',
    ' 2025-06-14',
    '2025-06-14\n',
    '',
    20250614,
    null,
    {},
    ['2025-06-14'],
  ]
  for (const value of bad) {
    const source = createSampleMemoir()
    ;(source as unknown as Record<string, unknown>).dayDate = value
    ;(source.assets[0] as unknown as Record<string, unknown>).takenAt = value
    const parsed = parseMemoir(source)
    assert.ok(parsed, `memoir dropped for ${JSON.stringify(value)}`)
    assert.equal('dayDate' in parsed, false, JSON.stringify(value))
    assert.equal('takenAt' in parsed.assets[0], false, JSON.stringify(value))
    assert.equal(parsed.assets.length, 3)
  }
})

test('a memoir with no dayDate keeps working and falls back to the local day it was created', () => {
  const old = createSampleMemoir()
  old.createdAt = '2025-06-15T05:30:00.000Z'
  const parsed = parseMemoir(JSON.parse(JSON.stringify(old)))
  assert.ok(parsed)
  assert.equal('dayDate' in parsed, false)

  assert.equal(inZone(WEST, () => memoirDay(parsed)), '2025-06-14')
  assert.equal(inZone(EAST, () => memoirDay(parsed)), '2025-06-15')
})

test('dayDate and takenAt survive saving to and loading from the archive', () => {
  const stored = JSON.parse(JSON.stringify(createArchiveStore([datedMemoir()]))) as unknown
  const [loaded] = parseArchiveMemoirs(stored)
  assert.equal(loaded?.dayDate, '2025-06-14')
  assert.equal(loaded?.assets[0]?.takenAt, '2025-06-13')

  const [fromList] = parseMemoirList(JSON.parse(JSON.stringify([datedMemoir()])))
  assert.equal(fromList?.dayDate, '2025-06-14')
})

test('dayDate and takenAt survive a .memoir export and import', () => {
  const imported = parsePortableMemoirArchive(buildPortableMemoirArchive(datedMemoir())).memoir
  assert.equal(imported.dayDate, '2025-06-14')
  assert.equal(imported.assets[0]?.takenAt, '2025-06-13')
  assert.equal('takenAt' in (imported.assets[1] ?? {}), false)
  assert.equal(memoirDay(imported), '2025-06-14')

  // A memoir without the new fields still exports and imports, and gains none.
  const plain = parsePortableMemoirArchive(buildPortableMemoirArchive(createSampleMemoir())).memoir
  assert.equal('dayDate' in plain, false)
  assert.equal(plain.assets.some((asset) => 'takenAt' in asset), false)
})

test('the exported web page carries the memoir day, not the day it was written', () => {
  const memoir = datedMemoir()
  memoir.createdAt = '2026-03-01T12:00:00.000Z'
  const html = renderMemoirHtml(memoir)
  assert.match(html, /<time datetime="2025-06-14">Sat 14 Jun<\/time>/)
  assert.doesNotMatch(html, /2026-03-01/)
})

test('a new memoir stores a real day and drops anything else', () => {
  const input = {
    assets: createSampleAssets(),
    tone: 'diary' as const,
    theme: 'soft-archive' as const,
    notes: '',
    musicCue: '',
    payload: createSampleGeneratePayload(),
  }
  assert.equal(createMemoirDraft({ ...input, dayDate: '2025-06-14' }).dayDate, '2025-06-14')
  assert.equal('dayDate' in createMemoirDraft({ ...input, dayDate: '2025-02-31' }), false)
  assert.equal('dayDate' in createMemoirDraft(input), false)
})

test('changing the day in the editor is an unsaved edit, and a bad or repeated day is not', () => {
  const saved = datedMemoir()
  const archive = [saved]
  // Noon UTC on 1 January 2026; the latest day that counts is 2 January.
  const today = new Date(Date.UTC(2026, 0, 1, 12))

  assert.equal(isDraftUnsaved(saved, archive), false)
  const moved = updateMemoirDay(saved, '2025-06-20', today)
  assert.equal(moved.dayDate, '2025-06-20')
  assert.equal(isDraftUnsaved(moved, archive), true)
  assert.equal(memoirDay(moved), '2025-06-20')

  assert.equal(updateMemoirDay(saved, '2025-06-14', today), saved)
  assert.equal(updateMemoirDay(saved, '2025-02-31', today), saved)
  assert.equal(updateMemoirDay(saved, '', today), saved)
  assert.equal(updateMemoirDay(saved, '2026-01-03', today), saved)
  assert.equal(updateMemoirDay(saved, '2026-01-02', today).dayDate, '2026-01-02')
})

test('a date typed by hand alone counts as unsaved work on New memoir', () => {
  const empty = { draft: null, assets: [], notes: '  ', musicCue: '', musicTrack: null, typedDay: null }
  assert.equal(hasUnsavedComposeWork(empty), false)
  assert.equal(hasUnsavedComposeWork({ ...empty, typedDay: '2025-06-14' }), true)
  // An empty field the person has not left yet is still typed work.
  assert.equal(hasUnsavedComposeWork({ ...empty, typedDay: '' }), true)
  assert.equal(hasUnsavedComposeWork({ ...empty, assets: createSampleAssets() }), true)
  // Once a story is written, the draft is what counts.
  assert.equal(hasUnsavedComposeWork({ ...empty, draft: createSampleMemoir(), typedDay: '2025-06-14' }), false)
})

test('a date typed by hand is not overwritten when photos are added', () => {
  const today = new Date(Date.UTC(2026, 0, 1, 12))
  const photos = (...days: string[]) => days.map((takenAt) => ({ takenAt }))

  // Nothing typed: the date follows the photos.
  assert.deepEqual(resolveComposeDay(null, [], today), { day: todayDay(today), problem: null })
  assert.equal(resolveComposeDay(null, photos('2025-06-14'), today).day, '2025-06-14')
  assert.equal(resolveComposeDay(null, photos('2025-06-14', '2025-06-14', '2025-05-01'), today).day, '2025-06-14')

  // Typed: more photos, or different photos, change nothing.
  assert.equal(resolveComposeDay('2024-12-25', photos('2025-06-14'), today).day, '2024-12-25')
  assert.equal(resolveComposeDay('2024-12-25', photos('2025-06-14', '2025-06-14', '2025-06-14'), today).day, '2024-12-25')
  assert.equal(resolveComposeDay('2024-12-25', [], today).day, '2024-12-25')

  // A typed date that cannot be used is reported, not replaced.
  assert.equal(resolveComposeDay('', photos('2025-06-14'), today).day, '')
  assert.ok(resolveComposeDay('', photos('2025-06-14'), today).problem)
  assert.ok(resolveComposeDay('2026-02-01', [], today).problem)
  assert.equal(resolveComposeDay('2026-01-02', [], today).problem, null)
  assert.equal(resolveComposeDay('2025-06-14', [], today).problem, null)
})

test('a day never shifts with the time zone, east or west of UTC', () => {
  const memoir = datedMemoir()
  memoir.createdAt = '2025-06-14T23:30:00.000Z'

  for (const zone of [WEST, EAST, EAST_NZ]) {
    inZone(zone, () => {
      assert.equal(memoirDay(memoir), '2025-06-14', zone.zone)
      assert.equal(formatDayDate(memoirDay(memoir)), 'SAT 14 JUN', zone.zone)
      assert.equal(dayOfMonth('2025-06-14'), 14, zone.zone)
      assert.equal(dayOfMonth('2025-12-31'), 31, zone.zone)
      assert.match(formatFullDay('2025-01-01'), /2025/, zone.zone)
      assert.match(renderMemoirHtml(memoir), /<time datetime="2025-06-14">Sat 14 Jun<\/time>/, zone.zone)
      assert.equal(parsePortableMemoirArchive(buildPortableMemoirArchive(memoir)).memoir.dayDate, '2025-06-14', zone.zone)
      assert.equal(parseMemoir(JSON.parse(JSON.stringify(memoir)))?.dayDate, '2025-06-14', zone.zone)
    })
  }
})

test('a day that a time zone skipped still shows as itself', () => {
  const memoir = createSampleMemoir()
  memoir.dayDate = '2011-12-30'

  inZone(APIA, () => {
    assert.equal(formatDayDate('2011-12-30'), 'FRI 30 DEC')
    assert.equal(formatDayDate('2011-12-31'), 'SAT 31 DEC')
    assert.equal(dayOfMonth('2011-12-30'), 30)
    // Compared with the host language's own words for 30 December 2011, so the test holds in any locale.
    const noonUtc = new Date(Date.UTC(2011, 11, 30, 12))
    const inUtc = (options: Intl.DateTimeFormatOptions) => noonUtc.toLocaleDateString(undefined, { ...options, timeZone: 'UTC' })
    assert.equal(
      formatMonthWeekday('2011-12-30'),
      `${inUtc({ month: 'long' })}, ${inUtc({ weekday: 'long' })}`,
    )
    assert.equal(formatFullDay('2011-12-30'), inUtc({ month: 'short', day: 'numeric', year: 'numeric' }))
    assert.notEqual(formatFullDay('2011-12-30'), formatFullDay('2011-12-31'))
    assert.match(renderMemoirHtml(memoir), /<time datetime="2011-12-30">Fri 30 Dec<\/time>/)
  })
})

test('one rule for how late a day can be: not later than tomorrow in UTC', () => {
  // 20:00 on 14 June in Los Angeles is 03:00 UTC on 15 June.
  const now = new Date(Date.UTC(2026, 5, 15, 3))
  const photos = [{ takenAt: '2026-06-15' }, { takenAt: '2026-06-15' }, { takenAt: '2026-06-13' }]

  inZone(WEST, () => {
    assert.equal(todayDay(now), '2026-06-14')
    // A photo from 15 June taken in Kiritimati is a real day, and is suggested.
    assert.deepEqual(resolveComposeDay(null, photos, now), { day: '2026-06-15', problem: null })
    // The same day typed by hand is accepted too.
    assert.equal(resolveComposeDay('2026-06-15', [], now).problem, null)
    assert.equal(resolveComposeDay('2026-06-16', [], now).problem, null)
    assert.ok(resolveComposeDay('2026-06-17', [], now).problem)

    const saved = datedMemoir()
    assert.equal(updateMemoirDay(saved, '2026-06-15', now).dayDate, '2026-06-15')
    assert.equal(updateMemoirDay(saved, '2026-06-17', now), saved)
    // What a saved file may hold follows the same rule.
    assert.equal(normalizeStoredDay('2026-06-16', now), '2026-06-16')
    assert.equal(normalizeStoredDay('2026-06-17', now), null)
  })
})

test('a missing dayDate follows the local day, so late and early hours land on the right side', () => {
  const lateEvening = createSampleMemoir()
  lateEvening.createdAt = '2025-06-14T06:59:00.000Z'
  const justAfterMidnight = createSampleMemoir()
  justAfterMidnight.createdAt = '2025-06-14T07:01:00.000Z'

  inZone(WEST, () => {
    // 23:59 on the 13th and 00:01 on the 14th, in Los Angeles.
    assert.equal(memoirDay(lateEvening), '2025-06-13')
    assert.equal(memoirDay(justAfterMidnight), '2025-06-14')
    assert.equal(todayDay(new Date(2025, 5, 14, 0, 1)), '2025-06-14')
    assert.equal(todayDay(new Date(2025, 5, 14, 23, 59)), '2025-06-14')
  })
  inZone(EAST, () => {
    // 20:59 and 21:01 on the 14th, in Kiritimati (UTC+14).
    assert.equal(memoirDay(lateEvening), '2025-06-14')
    assert.equal(memoirDay(justAfterMidnight), '2025-06-14')

    const eastLate = createSampleMemoir()
    eastLate.createdAt = '2025-06-14T09:59:00.000Z'
    const eastEarly = createSampleMemoir()
    eastEarly.createdAt = '2025-06-14T10:01:00.000Z'
    assert.equal(memoirDay(eastLate), '2025-06-14')
    assert.equal(memoirDay(eastEarly), '2025-06-15')
  })
})

test('sorting uses the memoir day in any time zone', () => {
  const day = (id: string, createdAt: string, dayDate?: string): Memoir => ({
    ...createSampleMemoir(),
    id,
    createdAt,
    ...(dayDate ? { dayDate } : {}),
  })
  // Written long after the day it is about: it still sorts by that day.
  const entries = [
    day('wrote-late', '2026-02-01T12:00:00.000Z', '2025-06-14'),
    day('recent-day', '2025-06-16T12:00:00.000Z', '2025-06-16'),
    day('no-day-date', '2025-06-15T12:00:00.000Z'),
  ]
  for (const zone of [WEST, EAST]) {
    inZone(zone, () => {
      assert.deepEqual(
        [...entries].sort(compareMemoirsNewestFirst).map((entry) => entry.id),
        ['recent-day', 'no-day-date', 'wrote-late'],
        zone.zone,
      )
    })
  }
})

test('where the device midnight and UTC midnight differ, the form refreshes at both', () => {
  // Singapore is UTC+8: its midnight is 16:00 UTC, and UTC midnight is 08:00 there.
  const SINGAPORE = { zone: 'Asia/Singapore', offsetMinutes: -480 }
  inZone(SINGAPORE, () => {
    // 18:00 on the 14th in Singapore (10:00 UTC): the device midnight comes first, in six hours.
    const evening = new Date(Date.UTC(2026, 5, 14, 10))
    assert.equal(msUntilNextLocalDay(evening), 6 * 3_600_000)
    assert.equal(msUntilNextUtcDay(evening), 14 * 3_600_000)
    assert.equal(msUntilNextDayBoundary(evening), 6 * 3_600_000)

    // 00:00:01 on the 15th in Singapore (16:00:01 UTC): the device midnight is a day away, but UTC midnight is
    // eight hours away, and that is when the latest accepted date moves on. A timer for the device midnight alone
    // would leave the form wrong from 08:00 until midnight.
    const justAfterMidnight = new Date(Date.UTC(2026, 5, 14, 16, 0, 1))
    assert.equal(msUntilNextLocalDay(justAfterMidnight), 24 * 3_600_000 - 1000)
    assert.equal(msUntilNextUtcDay(justAfterMidnight), 8 * 3_600_000 - 1000)
    assert.equal(msUntilNextDayBoundary(justAfterMidnight), 8 * 3_600_000 - 1000)

    // The date that is refused before that boundary is accepted after it.
    assert.ok(resolveComposeDay('2026-06-16', [], justAfterMidnight).problem)
    const afterUtcMidnight = new Date(justAfterMidnight.getTime() + msUntilNextDayBoundary(justAfterMidnight))
    assert.equal(resolveComposeDay('2026-06-16', [], afterUtcMidnight).problem, null)
  })
})

test('Edit follows UTC midnight on its own', () => {
  const now = new Date(Date.UTC(2026, 5, 14, 23, 59, 30))
  assert.equal(msUntilNextUtcDay(now), 30_000)
  // Never less than a second, so a timer cannot spin at the boundary.
  assert.equal(msUntilNextUtcDay(new Date(Date.UTC(2026, 5, 14, 23, 59, 59, 999))), 1000)
  assert.equal(msUntilNextUtcDay(new Date(Date.UTC(2026, 5, 15, 0, 0, 0))), 24 * 3_600_000)
})
