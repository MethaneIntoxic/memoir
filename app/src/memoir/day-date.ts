import { dayToDate, formatDayHeading, memoirDay, normalizeDay, todayDay } from '../../../packages/memoir-core/index.mjs'
import type { Asset, Memoir } from './types.ts'

export { dayToDate, memoirDay, todayDay }

/** "SAT 14 JUN" for a day written as YYYY-MM-DD, or '' when it is not a real day. */
export function formatDayDate(day: string): string {
  return formatDayHeading(day).toUpperCase()
}

/** "June, Saturday" for a day, or '' when it is not a real day. */
export function formatMonthWeekday(day: string): string {
  const date = dayToDate(day)
  if (!date) return ''
  return `${date.toLocaleDateString(undefined, { month: 'long' })}, ${date.toLocaleDateString(undefined, { weekday: 'long' })}`
}

/** "Jun 14, 2025" for a day, or '' when it is not a real day. */
export function formatFullDay(day: string): string {
  const date = dayToDate(day)
  return date ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : ''
}

/** "June 2025" for the month a day falls in, or '' when it is not a real day. */
export function formatMonthYear(day: string): string {
  const date = dayToDate(day)
  return date ? date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : ''
}

/** Newest day first. Memoirs on the same day keep newest-created first; undated ones go last. */
export function compareMemoirsNewestFirst(a: Memoir, b: Memoir): number {
  const dayA = memoirDay(a)
  const dayB = memoirDay(b)
  if (dayA !== dayB) {
    if (!dayA) return 1
    if (!dayB) return -1
    return dayA < dayB ? 1 : -1
  }
  const timeA = Date.parse(a.createdAt)
  const timeB = Date.parse(b.createdAt)
  return (Number.isNaN(timeB) ? 0 : timeB) - (Number.isNaN(timeA) ? 0 : timeA)
}

/**
 * The day a new memoir starts on: the earliest day shared by the most photos, else today.
 * Only valid capture days that are not after today count.
 */
export function suggestDay(assets: ReadonlyArray<Pick<Asset, 'takenAt'>>, today: string = todayDay()): string {
  const counts = new Map<string, number>()
  for (const asset of assets) {
    const day = normalizeDay(asset.takenAt)
    if (day && day <= today) counts.set(day, (counts.get(day) ?? 0) + 1)
  }

  let best = ''
  let bestCount = 0
  for (const [day, count] of counts) {
    if (count > bestCount || (count === bestCount && day < best)) {
      best = day
      bestCount = count
    }
  }
  return best || today
}

/**
 * The date on the New memoir screen: what the person typed, else the day the photos suggest.
 * A typed date stays when photos are added or removed; only the suggestion follows the photos.
 */
export function resolveComposeDay(
  typed: string | null,
  assets: ReadonlyArray<Pick<Asset, 'takenAt'>>,
  today: string = todayDay(),
): { day: string; problem: string | null } {
  const day = typed ?? suggestDay(assets, today)
  return { day, problem: describeDayProblem(day, today) }
}

/** Why a day typed by hand cannot be used, or null when it can. */
export function describeDayProblem(value: string, today: string = todayDay()): string | null {
  if (!normalizeDay(value) || value > today) return "Enter a date that's no later than today."
  return null
}
