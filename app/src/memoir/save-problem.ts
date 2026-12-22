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

/**
 * A bare `UnknownError` is only taken for the size wall when the library plus the new copy is this big.
 * A little under the wall, to allow for the text and structure the estimate leaves out.
 */
export const UNKNOWN_ERROR_TOO_LARGE_BYTES = 115 * MIB

/** Text and structure that is not a photo or a track. A rough allowance per memoir. */
const MEMOIR_OVERHEAD_BYTES = 4096

type ErrorLike = { name?: unknown; message?: unknown; code?: unknown }

function readError(error: unknown): ErrorLike {
  return typeof error === 'object' && error !== null ? (error as ErrorLike) : {}
}

/**
 * Sorts a storage error into "too large for one record", "out of space" or anything else.
 * `libraryBytes` (from `estimateArchiveBytes`, counting the stored library plus the new copy) settles a
 * bare `UnknownError`, which Chrome also raises for other disk trouble: it only counts as the size wall
 * when the library is near the wall. A lost connection is never the size wall.
 */
export function classifySaveError(error: unknown, context: { libraryBytes?: number } = {}): SaveProblemKind {
  const { name, message, code } = readError(error)
  if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || code === 22) return 'quota'
  if (typeof message === 'string' && /connection|lost/i.test(message)) return 'other'
  if (typeof message === 'string' && /too large/i.test(message)) return 'too-large'
  // The record key is a constant, so a key problem cannot be the cause; the value is.
  if (name === 'DataError') return 'too-large'
  if (name === 'UnknownError' && (context.libraryBytes ?? 0) >= UNKNOWN_ERROR_TOO_LARGE_BYTES) return 'too-large'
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
    bytes += dataUrlLength(memoir.voiceNote?.dataUrl)
  }
  return bytes
}

/**
 * The bytes of photos and audio that saving `memoir` adds to what is stored: the assets that neither the stored copy (`stored`, what the
 * library holds now) nor the copy the editing session started from (`base`) has, and a recording neither holds. Both are looked at because
 * `base` can be null for a memoir that is already stored (a session opened another way), and then a typo fix on a memoir with 80 MB of photos
 * would count them all as new. Text is not counted (a few KB), so an edit with nothing new is 0. With neither copy (a new memoir) everything
 * is new. It feeds the advisory room check (docs/19, 3.12); no save waits on it.
 */
export function estimateNewAssetBytes(
  memoir: Memoir,
  base: Memoir | null | undefined,
  stored?: Memoir | null,
): number {
  const known = new Set([...(base?.assets ?? []), ...(stored?.assets ?? [])].map((asset) => asset.id))
  let bytes = 0
  for (const asset of memoir.assets ?? []) {
    if (!known.has(asset.id)) bytes += dataUrlLength((asset as { dataUrl?: unknown }).dataUrl)
  }
  const track = memoir.musicTrack as { dataUrl?: unknown } | null | undefined
  const heldTracks = [base, stored].flatMap((copy) => {
    const held = copy?.musicTrack as { dataUrl?: unknown } | null | undefined
    return held ? [held.dataUrl] : []
  })
  if (track && !heldTracks.includes(track.dataUrl)) bytes += dataUrlLength(track.dataUrl)
  const voice = memoir.voiceNote?.dataUrl
  if (voice && base?.voiceNote?.dataUrl !== voice && stored?.voiceNote?.dataUrl !== voice) bytes += dataUrlLength(voice)
  return bytes
}

/** The library with `memoir` in it (replacing its stored copy), for judging how big a save would be. */
export function estimateArchiveBytesWith(memoirs: readonly Memoir[], memoir: Memoir): number {
  return estimateArchiveBytes([memoir, ...memoirs.filter(({ id }) => id !== memoir.id)])
}

/** A memoir that could not be saved, kept so a file can still hold it. */
export type FailedSave = {
  kind: Exclude<SaveProblemKind, 'other'>
  /** The copy that was being saved. */
  memoir: Memoir
  /** The stored copy the editing session started from, for merging (see `mergeDraftForSave`). */
  base: Memoir | null
  /**
   * True when the memoir on screen is what the person is working on, so edits made after the failure
   * belong in the file. False for sealing and opening early, where the screen keeps the old copy until
   * the save works and `memoir` is the change that was asked for.
   */
  followsDraft: boolean
  /** For a failed seal or open-early: the draft that was on screen then. A different one means the person moved on. */
  screenDraft?: Memoir | null
}

/**
 * A failed seal keeps pointing at the sealed copy only while the person leaves the draft alone. Once the
 * draft on screen is a different object (they edited it), they have moved on from the seal attempt, so
 * the file should hold the live draft instead.
 */
export function followDraftAfterEdit(failed: FailedSave, live: Memoir | null): FailedSave {
  if (failed.followsDraft || !failed.screenDraft || !live || live.id !== failed.memoir.id || live === failed.screenDraft) return failed
  return { ...failed, followsDraft: true, screenDraft: null }
}

/** A failure only matters while its memoir is the one open; a discarded memoir must not ride along. */
export function isFailureForOpenDraft(failed: FailedSave, live: Memoir | null): boolean {
  return live !== null && live.id === failed.memoir.id
}

/**
 * What to remember once the notice is dismissed or one file has been made. A failed edit stays, because
 * the draft is still unsaved. A failed seal or open-early that the person left alone is done with:
 * it is one attempt, not something to carry into later backups.
 */
export function keepAfterNotice(failed: FailedSave, live: Memoir | null): FailedSave | null {
  const current = followDraftAfterEdit(failed, live)
  return current.followsDraft ? current : null
}

/**
 * Picks what goes into the file: the live draft as it is now when it is the same memoir (so a later edit
 * is not left out), otherwise the copy that failed to save. `prepare` is the same cleaning a save applies.
 */
export function chooseMemoirToKeep(
  failed: FailedSave,
  live: Memoir | null,
  liveBase: Memoir | null,
  prepare: (memoir: Memoir) => Memoir,
): { memoir: Memoir; base: Memoir | null } {
  const current = followDraftAfterEdit(failed, live)
  if (current.followsDraft && live && live.id === current.memoir.id) return { memoir: prepare(live), base: liveBase }
  return { memoir: current.memoir, base: current.base }
}

/** What a failed save says. Short and calm. */
export type SaveProblemCopy = { title: string; body: string }

export function describeSaveProblem(kind: Exclude<SaveProblemKind, 'other'>): SaveProblemCopy {
  return kind === 'too-large'
    ? {
        title: 'Your library is too large to save here.',
        body: "This hasn't been saved yet, but it's still on screen. Save your library to a file so nothing is lost.",
      }
    : {
        title: "There isn't enough room on this device.",
        body: "This hasn't been saved yet, but it's still on screen. Save your library to a file, or free up some space and try again.",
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
