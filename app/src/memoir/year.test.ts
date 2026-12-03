import assert from 'node:assert/strict'
import test from 'node:test'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import {
  adjacentYears,
  buildYear,
  entriesOnThisDay,
  formatYearDay,
  formatYearHeading,
  LIBRARY_VIEW_STORAGE_KEY,
  readLibraryViewMode,
  resolveActiveYear,
  writeLibraryViewMode,
  yearOfDay,
  yearsWithEntries,
} from './year.ts'

const WEST = { zone: 'America/Los_Angeles', offsetMinutes: 420 }
const EAST = { zone: 'Pacific/Kiritimati', offsetMinutes: -840 }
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

function makeMemoir(id: string, createdAt: string, dayDate?: string): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Memoir ${id}`,
    createdAt,
    updatedAt: createdAt,
    ...(dayDate !== undefined ? { dayDate } : {}),
  }
}

test('entriesOnThisDay returns earlier-year entries on the same month and day, newest first', () => {
  const memoirs = [
    makeMemoir('same-year', '2026-06-14T12:00:00.000Z', '2026-06-14'),
    makeMemoir('future-year', '2027-06-14T12:00:00.000Z', '2027-06-14'),
    makeMemoir('y2022', '2022-06-14T12:00:00.000Z', '2022-06-14'),
    makeMemoir('y2025', '2025-06-14T09:00:00.000Z', '2025-06-14'),
    makeMemoir('y2024-early', '2024-06-14T08:00:00.000Z', '2024-06-14'),
    makeMemoir('y2024-late', '2024-06-14T21:00:00.000Z', '2024-06-14'),
    makeMemoir('other-day', '2024-06-15T12:00:00.000Z', '2024-06-15'),
    makeMemoir('other-month', '2024-07-14T12:00:00.000Z', '2024-07-14'),
    makeMemoir('undated', 'not a date'),
  ]
  const snapshot = memoirs.map((entry) => entry.id)

  const matches = entriesOnThisDay(memoirs, '2026-06-14')

  assert.deepEqual(
    matches.map((entry) => entry.id),
    ['y2025', 'y2024-late', 'y2024-early', 'y2022'],
  )
  assert.deepEqual(memoirs.map((entry) => entry.id), snapshot)
})

test('entriesOnThisDay matches 29 February only on 29 February', () => {
  const memoirs = [
    makeMemoir('feb28-2024', '2024-02-28T12:00:00.000Z', '2024-02-28'),
    makeMemoir('feb29-2024', '2024-02-29T12:00:00.000Z', '2024-02-29'),
    makeMemoir('feb29-2020', '2020-02-29T12:00:00.000Z', '2020-02-29'),
    makeMemoir('feb29-2016', '2016-02-29T12:00:00.000Z', '2016-02-29'),
    makeMemoir('mar01-2024', '2024-03-01T12:00:00.000Z', '2024-03-01'),
  ]

  assert.deepEqual(
    entriesOnThisDay(memoirs, '2024-02-29').map((entry) => entry.id),
    ['feb29-2020', 'feb29-2016'],
  )
  assert.deepEqual(
    entriesOnThisDay(memoirs, '2028-02-29').map((entry) => entry.id),
    ['feb29-2024', 'feb29-2020', 'feb29-2016'],
  )
  assert.deepEqual(
    entriesOnThisDay(memoirs, '2025-02-28').map((entry) => entry.id),
    ['feb28-2024'],
  )
  assert.deepEqual(
    entriesOnThisDay(memoirs, '2025-03-01').map((entry) => entry.id),
    ['mar01-2024'],
  )
  assert.deepEqual(entriesOnThisDay(memoirs, '2025-02-29'), [])
})

test('entriesOnThisDay prefers dayDate, falls back to createdAt, and rejects invalid today values', () => {
  const memoirs = [
    // Written in 2026, but about 14 June 2023.
    makeMemoir('backdated', '2026-01-10T12:00:00.000Z', '2023-06-14'),
    // No dayDate: falls back to local day of createdAt.
    makeMemoir('from-created', '2024-06-14T12:00:00'),
    // Invalid dayDate: falls back to local day of createdAt.
    makeMemoir('bad-day-date', '2022-06-14T12:00:00', '2022-02-31'),
  ]

  assert.deepEqual(
    entriesOnThisDay(memoirs, '2026-06-14').map((entry) => entry.id),
    ['from-created', 'backdated', 'bad-day-date'],
  )
  assert.deepEqual(entriesOnThisDay(memoirs, ''), [])
  assert.deepEqual(entriesOnThisDay(memoirs, 'not-a-date'), [])
  assert.deepEqual(entriesOnThisDay(memoirs, '2026-6-14'), [])
})

test('entriesOnThisDay stays stable across time zones west and east of UTC', () => {
  const memoirs = [
    makeMemoir('jan-first', '2024-01-01T23:30:00.000Z', '2024-01-01'),
    makeMemoir('dec-last', '2024-12-31T00:30:00.000Z', '2024-12-31'),
  ]

  for (const zone of [WEST, EAST]) {
    inZone(zone, () => {
      assert.deepEqual(entriesOnThisDay(memoirs, '2026-01-01').map((entry) => entry.id), ['jan-first'], zone.zone)
      assert.deepEqual(entriesOnThisDay(memoirs, '2026-12-31').map((entry) => entry.id), ['dec-last'], zone.zone)
    })
  }
})

test('yearsWithEntries returns distinct years newest first and skips undated memoirs', () => {
  const memoirs = [
    makeMemoir('a', '2022-05-01T12:00:00.000Z', '2022-05-01'),
    makeMemoir('b', '2026-02-10T12:00:00.000Z', '2024-11-20'),
    makeMemoir('c', '2024-01-02T12:00:00'),
    makeMemoir('d', '2026-03-03T12:00:00.000Z', '2026-03-03'),
    makeMemoir('undated', 'invalid'),
  ]

  assert.deepEqual(yearsWithEntries(memoirs), [2026, 2024, 2022])
  assert.deepEqual(yearsWithEntries([]), [])
  assert.deepEqual(yearsWithEntries([makeMemoir('only-undated', 'invalid')]), [])
})

test('buildYear builds all twelve months with exact day counts for common and leap years', () => {
  const common = buildYear([], 2025)
  assert.equal(common.length, 12)
  assert.deepEqual(
    common.map((month) => month.days.length),
    [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31],
  )
  assert.equal(common.reduce((sum, month) => sum + month.days.length, 0), 365)
  assert.equal(common[0]?.days[0]?.day, '2025-01-01')
  assert.equal(common[0]?.days[0]?.dayOfMonth, 1)
  assert.equal(common[11]?.days[30]?.day, '2025-12-31')
  assert.equal(common[11]?.days[30]?.dayOfMonth, 31)
  assert.ok(common.every((month) => month.name.length > 0))

  const leap = buildYear([], 2024)
  assert.equal(leap[1]?.days.length, 29)
  assert.equal(leap[1]?.days[28]?.day, '2024-02-29')
  assert.equal(leap.reduce((sum, month) => sum + month.days.length, 0), 366)

  // Century rules: 2000 is a leap year; 1900 and 2100 are not.
  assert.equal(buildYear([], 2000)[1]?.days.length, 29)
  assert.equal(buildYear([], 1900)[1]?.days.length, 28)
  assert.equal(buildYear([], 2100)[1]?.days.length, 28)

  // Invalid years yield no months.
  assert.deepEqual(buildYear([], 1899), [])
  assert.deepEqual(buildYear([], 10000), [])
  assert.deepEqual(buildYear([], 2025.5), [])
  assert.deepEqual(buildYear([], Number.NaN), [])
})

test('buildYear offsets day one according to the locale’s first weekday', () => {
  // January 1, 2025 was a Wednesday. June 1 was a Sunday.
  const monday = buildYear([], 2025, 'en-GB')
  assert.equal(monday[0]?.weekdayOffset, 2)
  assert.equal(monday[5]?.weekdayOffset, 6)

  const us = new Intl.Locale('en-US')
  const hasWeekInfo = 'getWeekInfo' in us || 'weekInfo' in us
  const sunday = buildYear([], 2025, 'en-US')
  assert.equal(sunday[0]?.weekdayOffset, hasWeekInfo ? 3 : 2)
  assert.equal(sunday[5]?.weekdayOffset, hasWeekInfo ? 0 : 6)
})

test('buildYear falls back to Monday when locale week data is unavailable', (t) => {
  const prototype = Intl.Locale.prototype
  if ('getWeekInfo' in prototype) t.mock.method(prototype, 'getWeekInfo', () => undefined)
  if ('weekInfo' in prototype) t.mock.getter(prototype, 'weekInfo', () => undefined)

  assert.equal(buildYear([], 2025, 'en-US')[5]?.weekdayOffset, 6)
})

test('buildYear keeps March aligned after Gregorian leap and common Februaries', () => {
  const leap = buildYear([], 2024, 'en-GB')
  const common = buildYear([], 2025, 'en-GB')

  assert.equal(leap[1]?.days.at(-1)?.day, '2024-02-29')
  assert.equal(leap[2]?.weekdayOffset, 4) // Friday
  assert.equal(common[1]?.days.at(-1)?.day, '2025-02-28')
  assert.equal(common[2]?.weekdayOffset, 5) // Saturday
})

test('year headings, month names and day labels use Gregorian dates in the requested language', () => {
  assert.equal(formatYearHeading(2025, 'fa-IR'), '۲۰۲۵')
  assert.equal(buildYear([], 2025, 'fa-IR')[0]?.name, 'ژانویه')
  assert.equal(formatYearDay('2025-01-01', 'fa-IR'), '۱ ژانویه ۲۰۲۵')
  assert.equal(buildYear([], 2024, 'fr-FR')[1]?.name, 'février')
  assert.equal(formatYearDay('2024-02-29', 'fr-FR'), '29 févr. 2024')
})

test('buildYear groups memoirs onto their day, sorts ties newest first, and leaves out other years and undated entries', () => {
  const memoirs = [
    makeMemoir('jun14-early', '2025-06-14T08:00:00.000Z', '2025-06-14'),
    makeMemoir('jun14-late', '2025-06-14T20:00:00.000Z', '2025-06-14'),
    makeMemoir('backdated-into-2025', '2026-02-01T12:00:00.000Z', '2025-01-03'),
    makeMemoir('from-created', '2025-12-25T12:00:00'),
    makeMemoir('other-year', '2024-06-14T12:00:00.000Z', '2024-06-14'),
    makeMemoir('undated', 'not a date'),
  ]

  const months = buildYear(memoirs, 2025)
  const allDays = months.flatMap((month) => month.days)
  const filled = allDays.filter((entry) => entry.memoirs.length > 0)

  assert.deepEqual(
    filled.map((entry) => [entry.day, entry.memoirs.map((memoir) => memoir.id)]),
    [
      ['2025-01-03', ['backdated-into-2025']],
      ['2025-06-14', ['jun14-late', 'jun14-early']],
      ['2025-12-25', ['from-created']],
    ],
  )
})

test('buildYear stays accurate in extreme time zones including a skipped calendar day', () => {
  const skipped = makeMemoir('apia-skipped', '2011-12-30T12:00:00.000Z', '2011-12-30')

  for (const zone of [WEST, EAST, APIA]) {
    inZone(zone, () => {
      const months = buildYear([skipped], 2011)
      assert.equal(months[11]?.days[29]?.day, '2011-12-30', zone.zone)
      assert.deepEqual(
        months[11]?.days[29]?.memoirs.map((entry) => entry.id),
        ['apia-skipped'],
        zone.zone,
      )
      assert.ok((months[11]?.name.length ?? 0) > 0, zone.zone)
    })
  }
})

test('resolveActiveYear and adjacentYears stay limited to years with entries', () => {
  const years = [2026, 2024, 2021]

  assert.equal(resolveActiveYear(years, null, '2026-06-14'), 2026)
  assert.equal(resolveActiveYear(years, 2024, '2026-06-14'), 2024)
  // A selected year that no longer has entries falls back to the newest year with entries.
  assert.equal(resolveActiveYear(years, 2025, '2026-06-14'), 2026)
  // When no memoirs have dates, fall back to today's year.
  assert.equal(resolveActiveYear([], null, '2026-06-14'), 2026)

  assert.deepEqual(adjacentYears(years, 2026), { previous: 2024, next: null })
  assert.deepEqual(adjacentYears(years, 2024), { previous: 2021, next: 2026 })
  assert.deepEqual(adjacentYears(years, 2021), { previous: null, next: 2024 })
  assert.deepEqual(adjacentYears([2025], 2025), { previous: null, next: null })
  assert.deepEqual(adjacentYears([], 2026), { previous: null, next: null })
})

test('yearOfDay extracts the year for real days and returns empty string otherwise', () => {
  assert.equal(yearOfDay('2024-02-29'), '2024')
  assert.equal(yearOfDay('2025-02-29'), '')
  assert.equal(yearOfDay(''), '')
  assert.equal(yearOfDay('bad'), '')
})

test('library view preference reads, writes, and ignores failing storage', () => {
  const backing = new Map<string, string>()
  const fakeStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backing.set(key, value)
    },
  }

  assert.equal(readLibraryViewMode(fakeStorage), 'list')

  writeLibraryViewMode('year', fakeStorage)
  assert.equal(backing.get(LIBRARY_VIEW_STORAGE_KEY), 'year')
  assert.equal(readLibraryViewMode(fakeStorage), 'year')

  writeLibraryViewMode('list', fakeStorage)
  assert.equal(readLibraryViewMode(fakeStorage), 'list')

  backing.set(LIBRARY_VIEW_STORAGE_KEY, 'unexpected')
  assert.equal(readLibraryViewMode(fakeStorage), 'list')

  const throwingStorage = {
    getItem: () => {
      throw new Error('storage blocked')
    },
    setItem: () => {
      throw new Error('storage blocked')
    },
  }
  assert.equal(readLibraryViewMode(throwingStorage), 'list')
  assert.doesNotThrow(() => writeLibraryViewMode('year', throwingStorage))
  assert.equal(readLibraryViewMode(null), 'list')
  assert.doesNotThrow(() => writeLibraryViewMode('year', null))
})
