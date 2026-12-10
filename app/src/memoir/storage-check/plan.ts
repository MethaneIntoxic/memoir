// Room for the checks (docs/19-storage-that-grows.md, phase 5d, review round 1). The checks write scratch data to the person's own
// quota: the size probe up to 120 MiB (160 MiB if asked), the estimate check 32 MB, a migration about twice the old record. If the
// tab is killed those stay until the page is opened again (or the app's idle cleanup, leftovers.ts), and on a small quota they can
// push the person's real saves over it. So before a check writes, it works out the most it will write, prints it, and runs only if
// the room left is at least ROOM_FACTOR times that. A check that does not fit is made smaller; one that cannot be made to fit is not
// run. Where `estimate()` gives no answer there is no number to compare: the person is asked, and no answer is a no.

import { mb } from './measure-core.mjs'

/** The room left must be at least this many times what a check plans to write. */
export const ROOM_FACTOR = 3

/** What one photo of the generated memoirs weighs as a data URL, rounded up (they measure 100 to 107 KB). */
export const PHOTO_BYTES = 110_000

export type Room = { known: true; usage: number; quota: number; free: number } | { known: false; why: string }

/** `estimate()` as the checks use it: the answer, or why there is none. Never throws, never waits more than `timeoutMs`. */
export async function readRoom(storage: { estimate?: () => Promise<{ usage?: number; quota?: number }> } | null | undefined, timeoutMs = 2000): Promise<Room> {
  if (!storage || typeof storage.estimate !== 'function') return { known: false, why: 'this browser has no storage.estimate()' }
  try {
    const answer = await Promise.race([
      storage.estimate(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no answer in ${timeoutMs} ms`)), timeoutMs)),
    ])
    const usage = answer?.usage
    const quota = answer?.quota
    if (typeof quota !== 'number' || !Number.isFinite(quota) || quota <= 0) return { known: false, why: 'storage.estimate() gave no quota' }
    const used = typeof usage === 'number' && Number.isFinite(usage) && usage >= 0 ? usage : 0
    return { known: true, usage: used, quota, free: Math.max(0, quota - used) }
  } catch (error) {
    return { known: false, why: `storage.estimate() failed (${error instanceof Error ? error.message : String(error)})` }
  }
}

/** The most a migration check writes to scratch: the old record, and the new library beside it. */
export function plannedLibraryBytes(memoirs: number, photos: number): number {
  return 2 * memoirs * photos * PHOTO_BYTES
}

/** The most the size probe holds at once: its largest step (one value, in one database, at a time). */
export function plannedWallBytes(stepsMib: readonly number[]): number {
  return Math.max(0, ...stepsMib) * 1024 * 1024
}

export type Candidate<T> = { value: T; plannedBytes: number; what: string }

export type Choice<T> = {
  /** The first candidate that fits (the largest, as they come in order), or null when none does. */
  chosen: Candidate<T> | null
  /** True when the room is not known, so nothing could be compared: the person has to say yes. */
  needsConfirm: boolean
  /** True when the first candidate did not fit and a smaller one was taken. */
  shrunk: boolean
  lines: string[]
}

/**
 * Takes the candidates from the largest to the smallest and chooses the first whose plan fits ROOM_FACTOR times in the room left. The
 * lines say what was planned, what the room is and what was decided, in the words the report keeps.
 */
export function chooseWithinRoom<T>(room: Room, candidates: ReadonlyArray<Candidate<T>>, title: string): Choice<T> {
  const first = candidates[0]
  const lines: string[] = []
  if (!first) return { chosen: null, needsConfirm: false, shrunk: false, lines: [`${title}: nothing to run`] }
  lines.push(`${title}: plans to write at most ${mb(first.plannedBytes)} to scratch databases (${first.what}); they are deleted when it ends`)
  if (!room.known) {
    lines.push(`  room: unknown (${room.why}), so there is nothing to compare the plan with`)
    return { chosen: first, needsConfirm: true, shrunk: false, lines }
  }
  lines.push(`  room: quota ${mb(room.quota)}, in use ${mb(room.usage)}, left ${mb(room.free)}; the rule is ${ROOM_FACTOR} times the plan`)
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.plannedBytes * ROOM_FACTOR <= room.free) {
      if (index > 0) lines.push(`  too little room for the first plan (it needs ${mb(first.plannedBytes * ROOM_FACTOR)} left): made smaller, ${candidate.what}, at most ${mb(candidate.plannedBytes)}`)
      else lines.push(`  enough room (it needs ${mb(candidate.plannedBytes * ROOM_FACTOR)} left)`)
      return { chosen: candidate, needsConfirm: false, shrunk: index > 0, lines }
    }
  }
  const smallest = candidates[candidates.length - 1]
  lines.push(`  NOT RUN: even the smallest plan (${smallest.what}, at most ${mb(smallest.plannedBytes)}) needs ${mb(smallest.plannedBytes * ROOM_FACTOR)} left and there is ${mb(room.free)}`)
  return { chosen: null, needsConfirm: false, shrunk: false, lines }
}

/** The memoir counts to try, from the one asked for down: it, then the preset sizes below it. */
export function memoirCandidates(requested: number, photos: number): Array<Candidate<number>> {
  const counts = [requested, ...[100, 50, 25, 10, 5].filter((count) => count < requested)]
  return counts.map((count) => ({ value: count, plannedBytes: plannedLibraryBytes(count, photos), what: `${count} memoirs x ${photos} photos` }))
}

/** The step lists to try, from all of them down: each drops the largest step of the one before. Never fewer than the first step. */
export function wallCandidates(stepsMib: readonly number[]): Array<Candidate<number[]>> {
  const out: Array<Candidate<number[]>> = []
  for (let count = stepsMib.length; count >= 1; count -= 1) {
    const steps = stepsMib.slice(0, count)
    out.push({ value: steps, plannedBytes: plannedWallBytes(steps), what: `steps up to ${steps[steps.length - 1]} MiB` })
  }
  return out
}
