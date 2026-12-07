import { formatDay, normalizeDay, todayDay } from '../../../packages/memoir-core/index.mjs'
import type { Memoir } from './types.ts'

/**
 * Time capsule. A memoir with `sealedUntil` is sealed while today's local day is before that day.
 * On the day itself it opens by itself; the field can stay and then hides nothing. This is a soft
 * lock for the person's own diary, not security: nothing is encrypted.
 */

/** The seal day when the memoir holds a real one, else ''. */
export function sealDay(memoir: Pick<Memoir, 'sealedUntil'> | null | undefined): string {
  return normalizeDay(memoir?.sealedUntil) ?? ''
}

/**
 * True while the memoir is sealed. `today` is the device's local day (YYYY-MM-DD). Days are compared
 * as text, which is correct for four-digit years; an unreal `today` falls back to the device's day.
 */
export function isSealed(memoir: Pick<Memoir, 'sealedUntil'> | null | undefined, today: string = todayDay()): boolean {
  const until = sealDay(memoir)
  if (!until) return false
  return (normalizeDay(today) ?? todayDay()) < until
}

/**
 * The day this memoir's time capsule opened, or '' when it never was one or is still sealed. A memoir whose seal
 * day has come is stored with `capsuleOpenedOn` instead of `sealedUntil`, until then it still has `sealedUntil`,
 * so anything that shows a past capsule reads both.
 */
export function openedCapsuleDay(
  memoir: Pick<Memoir, 'sealedUntil' | 'capsuleOpenedOn'> | null | undefined,
  today: string = todayDay(),
): string {
  if (!memoir) return ''
  if (memoir.sealedUntil !== undefined && !isSealed(memoir, today)) return sealDay(memoir)
  return memoir.sealedUntil === undefined ? normalizeDay(memoir.capsuleOpenedOn) ?? '' : ''
}

/** The day after `today`: the earliest day a memoir can be sealed until. */
export function tomorrowDay(today: string = todayDay()): string {
  const day = normalizeDay(today) ?? todayDay()
  const [year, month, date] = day.split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10)
}

/** Why a day cannot be a seal day, or null when it can: it must be a real day (four-digit year) after today. */
export function describeSealProblem(value: string, today: string = todayDay()): string | null {
  const day = normalizeDay(value)
  if (!day) return 'Choose a real date.'
  if (day < tomorrowDay(today)) return 'Choose a date after today.'
  return null
}

/** "14 June 2027" in the device's language, or '' when the day is not a real day. */
export function formatSealDate(day: string, locale?: string): string {
  return formatDay(day, locale, { day: 'numeric', month: 'long', year: 'numeric' })
}

/** "Sealed until 14 June 2027", or '' when the memoir has no seal day. */
export function describeSeal(memoir: Pick<Memoir, 'sealedUntil'>, locale?: string): string {
  const until = formatSealDate(sealDay(memoir), locale)
  return until ? `Sealed until ${until}` : ''
}

/** "Sealed until 14 June 2027" while the memoir is sealed, else ''. For messages that would otherwise name it by title. */
export function sealedLine(
  memoir: Pick<Memoir, 'sealedUntil'>,
  today: string = todayDay(),
  locale?: string,
): string {
  return isSealed(memoir, today) ? describeSeal(memoir, locale) : ''
}

/** What names a memoir to people and screen readers: its title, or the seal line while it is sealed. */
export function memoirName(
  memoir: Pick<Memoir, 'title' | 'sealedUntil'>,
  today: string = todayDay(),
  locale?: string,
): string {
  return isSealed(memoir, today) ? describeSeal(memoir, locale) : memoir.title
}

/** The memoirs that are open now. Sealed ones are left out. */
export function openMemoirs<T extends Pick<Memoir, 'sealedUntil'>>(
  memoirs: ReadonlyArray<T>,
  today: string = todayDay(),
): T[] {
  return memoirs.filter((memoir) => !isSealed(memoir, today))
}
