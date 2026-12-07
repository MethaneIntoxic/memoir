import type { Memoir } from './types.ts'

/*
 * Why a save to the library failed, in words a person can act on.
 *
 * The whole library is one IndexedDB value today. Chrome (and so Electron and the Android WebView)
 * refuses a value above about 127 MiB, and says so with `UnknownError` or `DataError`, not with
 * `QuotaExceededError`. Those are different problems with different ways out: "free space" does not
 * help when the library itself is too big for one record. See docs/19-storage-that-grows.md, 3.12.
 */

export type SaveProblemKind = 'too-large' | 'quota' | 'other'

const MIB = 1024 * 1024

/** The value size Chrome refuses, for sizing a guess. Not a promise: other engines differ. */
export const VALUE_WALL_BYTES = 127 * MIB

/** From here the library is quietly offered a backup (3.8, P1b). */
export const LARGE_LIBRARY_NUDGE_BYTES = 100 * MIB

/** Text and structure that is not a photo or a track. A rough allowance per memoir. */
const MEMOIR_OVERHEAD_BYTES = 4096

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown }

function readError(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error as ErrorLike) : {}
}

/**
 * Sorts a storage error into "too large for one record", "out of space" or anything else.
 * `libraryBytes` (from `estimateArchiveBytes`) settles a bare `UnknownError`, which Chrome also raises
 * for other disk trouble: it only counts as the size wall when the library is near the wall.
 */
export function classifySaveError(error: unknown, context: { libraryBytes?: number } = {}): SaveProblemKind {
  const { name, message, code } = readError(error)
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22) return 'quota'
  if (typeof message === 'string' && /too large/i.test(message)) return 'too-large'
  // The record key is a constant, so a key problem cannot be the cause; the value is.
  if (name === 'DataError') return 'too-large'
  if (name === 'UnknownError' && (context.libraryBytes ?? 0) >= LARGE_LIBRARY_NUDGE_BYTES) return 'too-large'
  return 'other'
}

function dataUrlLength(value: unknown): number {
  return typeof value === 'string' ? value.length : 0
}

/**
 * Approximate size of the stored library: the photo and audio data URLs, which are one byte a
 * character once stored, plus a flat allowance for each memoir's text. Cheap enough to run on every
 * change. It is a guide for a nudge, not a measurement.
 */
export function estimateArchiveBytes(memoirs: readonly Memoir[]): number {
  let bytes = 0
  for (const memoir of memoirs) {
    bytes += MEMOIR_OVERHEAD_BYTES
    for (const asset of memoir.assets ?? []) bytes += dataUrlLength((asset as { dataUrl?: unknown }).dataUrl)
    const track = memoir.musicTrack as { dataUrl?: unknown } | null | undefined
    if (track) bytes += dataUrlLength(track.dataUrl)
  }
  return bytes
}

/** What a failed save of one memoir says. Short and calm. */
export type SaveProblemCopy = { title: string; body: string }

export function describeSaveProblem(kind: Exclude<SaveProblemKind, 'other'>): SaveProblemCopy {
  return kind === 'too-large'
    ? {
        title: 'Your library is too large to save here.',
        body: "This edit isn't saved yet, but it's still on screen. Save your library to a file so nothing is lost.",
      }
    : {
        title: "There isn't enough room on this device.",
        body: "This edit isn't saved yet, but it's still on screen. Save your library to a file, or free up some space and try again.",
      }
}

/** One line for flows that have no notice of their own (restore, import). */
export function describeSaveFailureLine(kind: SaveProblemKind, otherwise: string): string {
  if (kind === 'too-large') return 'Your library is too large to save here.'
  if (kind === 'quota') return "There isn't enough room on this device."
  return otherwise
}

export const BACKUP_NUDGE_MESSAGE = 'Your library is getting large. A backup file keeps it safe.'

const DAY_MS = 24 * 60 * 60 * 1000
/** A backup this recent is enough; the nudge stays away. Also how long a dismissal lasts. */
export const BACKUP_NUDGE_QUIET_DAYS = 7

export type BackupNudgeInput = {
  libraryBytes: number
  lastBackupAt: string | null
  /** When the person last dismissed a backup reminder, if ever. */
  snoozedAt: string | null
  now?: Date
}

function isRecent(at: string | null, now: Date): boolean {
  if (!at) return false
  const ms = Date.parse(at)
  if (Number.isNaN(ms)) return false
  // A time in the future is a wrong clock; treat it as unknown rather than quiet forever.
  const age = (now.getTime() - ms) / DAY_MS
  return age >= 0 && age < BACKUP_NUDGE_QUIET_DAYS
}

/** True when the library is past about 100 MiB and has neither a recent backup nor a recent dismissal. */
export function shouldNudgeBackup({ libraryBytes, lastBackupAt, snoozedAt, now = new Date() }: BackupNudgeInput): boolean {
  if (libraryBytes < LARGE_LIBRARY_NUDGE_BYTES) return false
  return !isRecent(lastBackupAt, now) && !isRecent(snoozedAt, now)
}
