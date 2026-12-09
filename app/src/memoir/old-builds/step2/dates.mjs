// VENDORED, DO NOT EDIT. The storage module of the step-2 build without P1a (master, 00d11b2), kept verbatim so
// the tests can drive the real old code against memoir.client. Only the import paths were changed.
// Days are plain "YYYY-MM-DD" strings with no time zone. Nothing here parses a day with
// `new Date(string)`, which reads a bare date as UTC and can show the wrong day.

const MIN_YEAR = 1900
const MAX_YEAR = 9999
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const DAY_MS = 24 * 60 * 60 * 1000

function pad(value, width) {
  return String(value).padStart(width, '0')
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function formatDayParts(year, month, day) {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`
}

function parseDayParts(value) {
  if (typeof value !== 'string') return null
  const match = DAY_PATTERN.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (year < MIN_YEAR || year > MAX_YEAR) return null
  if (month < 1 || month > 12) return null
  if (day < 1 || day > daysInMonth(year, month)) return null
  return { year, month, day }
}

function validNow(now) {
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date()
}

/** The value if it is a real calendar day written as YYYY-MM-DD, else null. */
function normalizeDay(value) {
  return parseDayParts(value) ? value : null
}

/** Today's day on this device's clock. */
function todayDay(now = new Date()) {
  const date = validNow(now)
  return formatDayParts(date.getFullYear(), date.getMonth() + 1, date.getDate())
}

/**
 * The latest day that counts as having happened: tomorrow in UTC. Every time zone is on today's
 * or tomorrow's UTC date, so this never drops a real day. It is the one rule for photo dates,
 * typed dates and saved files, so a day accepted in one place is accepted in all of them.
 */
function latestDay(now = new Date()) {
  return new Date(validNow(now).getTime() + DAY_MS).toISOString().slice(0, 10)
}

/** A real day that is not later than latestDay(), or null. */
function normalizeStoredDay(value, now = new Date()) {
  const day = normalizeDay(value)
  return day && day <= latestDay(now) ? day : null
}

/** The device-local day of an ISO timestamp, or '' when it is not a usable timestamp. */
function localDayOf(timestamp) {
  if (typeof timestamp !== 'string') return ''
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const day = formatDayParts(date.getFullYear(), date.getMonth() + 1, date.getDate())
  return normalizeDay(day) ?? ''
}

/** The day a memoir belongs to: its dayDate, else the local day it was created. '' when neither is usable. */
function memoirDay(memoir) {
  return normalizeDay(memoir?.dayDate) ?? localDayOf(memoir?.createdAt)
}

/**
 * A day formatted with Intl options. The calendar parts are taken from UTC, never from the
 * device's zone, so a day that a zone skipped (30 December 2011 in Samoa) or a zone far from UTC
 * cannot change what is shown. '' when the day is not a real day.
 */
function formatDay(day, locale, options) {
  const parts = parseDayParts(day)
  if (!parts) return ''
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, 12)).toLocaleDateString(locale, {
    ...options,
    timeZone: 'UTC',
  })
}

/** The day of the month (1 to 31), or null when the day is not a real day. */
function dayOfMonth(day) {
  return parseDayParts(day)?.day ?? null
}

/** "Sat 14 Jun", or '' when the day is not a real day. */
function formatDayHeading(day) {
  return formatDay(day, 'en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).replaceAll(',', '')
}

export {
  dayOfMonth,
  formatDay,
  formatDayHeading,
  latestDay,
  localDayOf,
  memoirDay,
  normalizeDay,
  normalizeStoredDay,
  todayDay,
}
