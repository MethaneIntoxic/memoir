import { formatDay, memoirDay, normalizeDay, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { compareMemoirsNewestFirst } from './day-date.ts'
import type { Memoir } from './types.ts'

const MIN_YEAR = 1900
const MAX_YEAR = 9999

export const LIBRARY_VIEW_STORAGE_KEY = 'memoir.pref.library-view'

export type LibraryViewMode = 'list' | 'year'

export type YearDay = {
  /** Calendar day as YYYY-MM-DD. */
  day: string
  /** Day of the month, 1 to 31. */
  dayOfMonth: number
  /** Memoirs belonging to this day, newest-written first. */
  memoirs: Memoir[]
}

export type YearMonth = {
  /** Month number, 1 (January) to 12 (December). */
  month: number
  /** Month key as YYYY-MM. */
  key: string
  /** Month display name, e.g. "January". */
  name: string
  /** Empty columns before the first day of the month. */
  weekdayOffset: number
  /** Every calendar day of this month, from 1 to 28/29/30/31. */
  days: YearDay[]
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

type WeekInfo = { firstDay: number }

function firstDayOfWeek(locale: string): number {
  if (typeof Intl.Locale !== 'function') return 1
  const regional = new Intl.Locale(locale) as Intl.Locale & {
    getWeekInfo?: () => WeekInfo
    weekInfo?: WeekInfo
  }
  return (regional.getWeekInfo?.() ?? regional.weekInfo)?.firstDay ?? 1
}

export function formatYearDay(day: string, locale?: string): string {
  return formatDay(day, locale, { calendar: 'gregory', year: 'numeric', month: 'short', day: 'numeric' })
}

export function formatYearHeading(year: number, locale?: string): string {
  return formatDay(`${year}-01-01`, locale, { calendar: 'gregory', year: 'numeric' })
}

/** Four-digit year of a YYYY-MM-DD calendar day, or '' when it is not a real day. */
export function yearOfDay(day: string): string {
  const normalized = normalizeDay(day)
  return normalized ? normalized.slice(0, 4) : ''
}

/**
 * Past memoirs that share today's month and day from earlier years, newest first.
 * 29 February matches only 29 February. Undated memoirs and invalid `today` values yield none.
 * Sealed memoirs are skipped: On this day must not reveal them.
 */
export function entriesOnThisDay(memoirs: ReadonlyArray<Memoir>, today: string = todayDay()): Memoir[] {
  const normalizedToday = normalizeDay(today)
  if (!normalizedToday) return []

  const todayYear = normalizedToday.slice(0, 4)
  const todayMonthDay = normalizedToday.slice(5)

  return memoirs
    .filter((memoir) => {
      if (isSealed(memoir, normalizedToday)) return false
      const day = memoirDay(memoir)
      return day !== '' && day.slice(5) === todayMonthDay && day.slice(0, 4) < todayYear
    })
    .sort(compareMemoirsNewestFirst)
}

/** Distinct calendar years that have at least one dated memoir, newest first. */
export function yearsWithEntries(memoirs: ReadonlyArray<Memoir>): number[] {
  const years = new Set<number>()
  for (const memoir of memoirs) {
    const day = memoirDay(memoir)
    if (!day) continue
    years.add(Number(day.slice(0, 4)))
  }
  return Array.from(years).sort((a, b) => b - a)
}

/**
 * Every day of `year` grouped into its 12 months, each carrying the dated memoirs of that day.
 * Undated memoirs and memoirs from other years are omitted.
 */
export function buildYear(
  memoirs: ReadonlyArray<Memoir>,
  year: number,
  locale: string = new Intl.DateTimeFormat().resolvedOptions().locale,
): YearMonth[] {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) return []

  const yearStr = String(year).padStart(4, '0')
  const yearPrefix = `${yearStr}-`
  const byDay = new Map<string, Memoir[]>()

  for (const memoir of memoirs) {
    const day = memoirDay(memoir)
    if (!day || !day.startsWith(yearPrefix)) continue
    const list = byDay.get(day)
    if (list) list.push(memoir)
    else byDay.set(day, [memoir])
  }

  for (const list of byDay.values()) {
    if (list.length > 1) list.sort(compareMemoirsNewestFirst)
  }

  const months: YearMonth[] = []
  const firstDay = firstDayOfWeek(locale)
  for (let month = 1; month <= 12; month += 1) {
    const monthStr = pad2(month)
    const key = `${yearStr}-${monthStr}`
    const count = new Date(Date.UTC(year, month, 0)).getUTCDate()
    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay()
    const days: YearDay[] = []
    for (let d = 1; d <= count; d += 1) {
      const day = `${key}-${pad2(d)}`
      days.push({
        day,
        dayOfMonth: d,
        memoirs: byDay.get(day) ?? [],
      })
    }
    months.push({
      month,
      key,
      name: formatDay(`${key}-01`, locale, { calendar: 'gregory', month: 'long' }),
      weekdayOffset: (firstWeekday - firstDay + 7) % 7,
      days,
    })
  }
  return months
}

/** Picks the year to display: the chosen year if it has entries, else the newest year with entries, else today's year. */
export function resolveActiveYear(
  years: ReadonlyArray<number>,
  selectedYear: number | null,
  today: string = todayDay(),
): number {
  if (selectedYear !== null && years.includes(selectedYear)) return selectedYear
  const latest = years[0]
  if (latest !== undefined) return latest
  const fallbackYear = yearOfDay(today)
  return fallbackYear ? Number(fallbackYear) : Number(todayDay().slice(0, 4))
}

/** Previous (earlier) and next (later) years from a newest-first list of years that have entries. */
export function adjacentYears(
  years: ReadonlyArray<number>,
  activeYear: number,
): { previous: number | null; next: number | null } {
  const index = years.indexOf(activeYear)
  if (index < 0) return { previous: null, next: null }
  return {
    previous: index + 1 < years.length ? (years[index + 1] ?? null) : null,
    next: index > 0 ? (years[index - 1] ?? null) : null,
  }
}

/** Reads the saved Library view mode ("list" or "year"), falling back to "list" on missing or blocked storage. */
export function readLibraryViewMode(storage?: Pick<Storage, 'getItem'> | null): LibraryViewMode {
  try {
    const target = storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.localStorage : null)
    return target?.getItem(LIBRARY_VIEW_STORAGE_KEY) === 'year' ? 'year' : 'list'
  } catch {
    return 'list'
  }
}

/** Persists the chosen Library view mode, ignoring storage failures. */
export function writeLibraryViewMode(
  mode: LibraryViewMode,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  try {
    const target = storage !== undefined
      ? storage
      : (typeof window !== 'undefined' ? window.localStorage : null)
    target?.setItem(LIBRARY_VIEW_STORAGE_KEY, mode)
  } catch {
    // Ignore storage errors (private mode, blocked cookies, or full quota).
  }
}
