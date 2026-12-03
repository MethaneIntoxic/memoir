import { msUntilNextLocalDay } from './day-date.ts'

const DAY_MS = 24 * 60 * 60 * 1000

/** Milliseconds until the next UTC midnight (at least one second). That is when the latest allowed day moves on. */
export function msUntilNextUtcDay(now: Date = new Date()): number {
  const next = DAY_MS - (now.getTime() % DAY_MS)
  return Math.max(1000, next)
}

/**
 * Milliseconds until something about the date on New memoir can change: the device's own midnight
 * (today, and the suggested date) or UTC midnight (the latest date that is accepted). Whichever comes first.
 */
export function msUntilNextDayBoundary(now: Date = new Date()): number {
  return Math.min(msUntilNextLocalDay(now), msUntilNextUtcDay(now))
}
