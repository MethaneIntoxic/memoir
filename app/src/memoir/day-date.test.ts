import assert from 'node:assert/strict'
import test from 'node:test'
import { formatDayDate } from './day-date.ts'
import { renderMemoirHtml } from './export.ts'
import { createSampleMemoir } from './test-fixtures.ts'

test('formatDayDate gives "SAT 14 JUN" with no comma', () => {
  assert.equal(formatDayDate('2025-06-14T12:00:00'), 'SAT 14 JUN')
})

test('formatDayDate returns an empty string for an invalid date', () => {
  assert.equal(formatDayDate('not a date'), '')
})

test('exported html omits the date line for an invalid date and keeps it for a valid one', () => {
  const memoir = createSampleMemoir()
  memoir.createdAt = 'not a date'
  const broken = renderMemoirHtml(memoir)
  assert.doesNotMatch(broken, /Invalid Date/i)
  assert.doesNotMatch(broken, /<p class="date">/)

  memoir.createdAt = '2025-06-14T12:00:00'
  const fine = renderMemoirHtml(memoir)
  assert.match(fine, /<p class="date"><time datetime="2025-06-14T12:00:00">Sat 14 Jun<\/time><\/p>/)
  assert.match(fine, /font-stretch: 80%;/)
})
