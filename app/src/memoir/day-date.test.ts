import assert from 'node:assert/strict'
import test from 'node:test'
import {
  compareMemoirsNewestFirst,
  describeDayProblem,
  formatDayDate,
  formatMonthYear,
  memoirDay,
  suggestDay,
} from './day-date.ts'
import { renderMemoirHtml } from './export.ts'
import { createSampleMemoir } from './test-fixtures.ts'

test('formatDayDate gives "SAT 14 JUN" with no comma', () => {
  assert.equal(formatDayDate('2025-06-14'), 'SAT 14 JUN')
})

test('formatDayDate returns an empty string for anything that is not a real day', () => {
  assert.equal(formatDayDate('not a date'), '')
  assert.equal(formatDayDate(''), '')
  assert.equal(formatDayDate('2025-02-31'), '')
  assert.equal(formatDayDate('2025-06-14T12:00:00'), '')
})

test('memoirDay prefers dayDate and falls back to the local day of createdAt', () => {
  const memoir = createSampleMemoir()
  memoir.createdAt = '2025-06-14T12:00:00'
  assert.equal(memoirDay(memoir), '2025-06-14')

  memoir.dayDate = '2024-12-31'
  assert.equal(memoirDay(memoir), '2024-12-31')

  memoir.dayDate = '2025-02-31'
  assert.equal(memoirDay(memoir), '2025-06-14')

  memoir.createdAt = 'not a date'
  assert.equal(memoirDay(memoir), '')
})

test('memoirs sort by their day, newest first, then by when they were written', () => {
  const base = createSampleMemoir()
  const written = (id: string, createdAt: string, dayDate?: string) => ({
    ...base,
    id,
    createdAt,
    ...(dayDate ? { dayDate } : {}),
  })
  const oldDayWrittenLast = written('old-day', '2026-03-01T12:00:00', '2025-01-05')
  const newDay = written('new-day', '2025-02-01T12:00:00', '2025-02-01')
  const sameDayEarly = written('same-early', '2025-01-05T09:00:00', '2025-01-05')
  const sameDayLate = written('same-late', '2025-01-05T20:00:00', '2025-01-05')
  const undated = written('undated', 'not a date')

  const sorted = [undated, sameDayEarly, oldDayWrittenLast, newDay, sameDayLate]
    .sort(compareMemoirsNewestFirst)
    .map((memoir) => memoir.id)

  assert.deepEqual(sorted, ['new-day', 'old-day', 'same-late', 'same-early', 'undated'])
})

test('suggestDay picks the earliest day most photos share, else today', () => {
  const photos = (...days: Array<string | undefined>) => days.map((takenAt) => ({ takenAt }))

  assert.equal(suggestDay(photos('2025-06-14', '2025-06-14', '2025-06-13'), '2026-01-01'), '2025-06-14')
  assert.equal(suggestDay(photos('2025-06-15', '2025-06-14'), '2026-01-01'), '2025-06-14')
  assert.equal(suggestDay(photos('2025-06-15', '2025-06-15', '2025-06-14', '2025-06-14', undefined), '2026-01-01'), '2025-06-14')
  assert.equal(suggestDay(photos(undefined, undefined), '2026-01-01'), '2026-01-01')
  assert.equal(suggestDay([], '2026-01-01'), '2026-01-01')
  assert.equal(suggestDay(photos('2025-02-30', 'garbage'), '2026-01-01'), '2026-01-01')
  // A camera set a day ahead is not the day that has happened.
  assert.equal(suggestDay(photos('2026-01-02', '2026-01-02', '2025-12-30'), '2026-01-01'), '2025-12-30')
})

test('describeDayProblem accepts real days up to today only', () => {
  assert.equal(describeDayProblem('2026-01-01', '2026-01-01'), null)
  assert.equal(describeDayProblem('2025-12-31', '2026-01-01'), null)
  assert.ok(describeDayProblem('2026-01-02', '2026-01-01'))
  assert.ok(describeDayProblem('2025-02-31', '2026-01-01'))
  assert.ok(describeDayProblem('', '2026-01-01'))
  assert.ok(describeDayProblem('0002-01-01', '2026-01-01'))
})

test('formatMonthYear is empty for an unusable day', () => {
  assert.equal(formatMonthYear(''), '')
  assert.match(formatMonthYear('2025-06-14'), /2025/)
})

test('exported html shows the memoir day and omits the date line when there is none', () => {
  const memoir = createSampleMemoir()
  memoir.createdAt = 'not a date'
  const broken = renderMemoirHtml(memoir)
  assert.doesNotMatch(broken, /Invalid Date/i)
  assert.doesNotMatch(broken, /<p class="date">/)

  memoir.createdAt = '2025-06-14T12:00:00'
  const fine = renderMemoirHtml(memoir)
  assert.match(fine, /<p class="date"><time datetime="2025-06-14">Sat 14 Jun<\/time><\/p>/)
  assert.match(fine, /font-stretch: 80%;/)

  memoir.dayDate = '2024-03-09'
  const dated = renderMemoirHtml(memoir)
  assert.match(dated, /<p class="date"><time datetime="2024-03-09">Sat 9 Mar<\/time><\/p>/)
})
