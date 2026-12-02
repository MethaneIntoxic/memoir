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

/** True when the day is after today on this device's clock. */
function isFutureDay(day, now = new Date()) {
  return normalizeDay(day) !== null && day > todayDay(now)
}

/**
 * A day read from a saved file or archive. Real days only, and nothing later than tomorrow in
 * UTC (every time zone is on today or tomorrow's date there, so this never drops a real day).
 */
function normalizeStoredDay(value, now = new Date()) {
  const day = normalizeDay(value)
  if (!day) return null
  const latest = new Date(validNow(now).getTime() + DAY_MS).toISOString().slice(0, 10)
  return day <= latest ? day : null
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

/** A local Date at noon on the day (noon never slips across a day edge), or null. */
function dayToDate(day) {
  const parts = parseDayParts(day)
  return parts ? new Date(parts.year, parts.month - 1, parts.day, 12) : null
}

/** "Sat 14 Jun", or '' when the day is not a real day. */
function formatDayHeading(day) {
  const date = dayToDate(day)
  if (!date) return ''
  return date
    .toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
    .replaceAll(',', '')
}

export {
  formatDayHeading,
  dayToDate,
  isFutureDay,
  localDayOf,
  memoirDay,
  normalizeDay,
  normalizeStoredDay,
  todayDay,
}
