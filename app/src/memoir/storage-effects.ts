import {
  clearReminderSince,
  ensureReminderSince,
  isPersistenceDenied,
  planStorageUi,
  readReminderSince,
  readSpaceStatus,
  readStorageHealth,
  requestPersistentStorage,
  writeBackupSnoozedAt,
  writeLastBackupAttemptAt,
  writeSpaceSnooze,
  type KeyValueStorageLike,
  type SpaceSnooze,
  type SpaceStatus,
  type StorageManagerLike,
} from './storage-health.ts'

/*
 * What the app does with the quota warning and the backup reminder (docs/19, 3.12 and 3.13), as plain functions: the browser's storage, the
 * clock and the setters of the screen are handed in, so a test can use fakes and see each effect happen (or not). `App.tsx` only calls these;
 * `storage-health-wiring.test.ts` checks that it does, and this file's tests (`storage-effects.test.ts`) check what they do.
 *
 * Nothing here opens a database or takes a lock, and nothing here waits on a save: a save always tries the write and lets the browser decide.
 */

/** The id of the Library screen's heading: a place for the focus to go when a bar goes away (it is not a tab stop). */
export const LIBRARY_HEADING_ID = 'library-heading'

type Storage = KeyValueStorageLike | null | undefined
type Manager = StorageManagerLike | null | undefined

/** On launch: what the browser already says about keeping the library. `persisted() === false` is "not persisted", which counts as denied (see 3.12 in docs/19, As built (5c)). */
export async function readPersistenceOnLaunch(input: {
  manager?: Manager
  isCancelled?: () => boolean
  setDenied: (denied: boolean) => void
}): Promise<void> {
  const health = await readStorageHealth(input.manager)
  if (input.isCancelled?.()) return
  input.setDenied(isPersistenceDenied(null, health.persisted))
}

/** After a successful save: ask the browser to keep the library and keep its answer. Never throws; the save has already worked. */
export async function askBrowserToKeepLibrary(input: {
  manager?: Manager
  setDenied: (denied: boolean) => void
}): Promise<void> {
  const status = await requestPersistentStorage(input.manager)
  input.setDenied(isPersistenceDenied(status))
}

export type ReminderSinceChange = 'started' | 'cleared' | 'kept' | 'none'

/**
 * Keeps the time this device first saw a library with memoirs, which the reminder counts from when there is no backup. A library that is
 * loaded and has memoirs starts it (once). A library that is loaded and **empty** forgets it, whatever emptied it: an older build's
 * Delete all, a clear that finished at launch, or removing the memoirs one by one. While the empty list may not be the truth (the library
 * failed to load, its size is unknown, some records are damaged, a Delete all is pending or the library is read-only) nothing changes.
 */
export function syncReminderSince(input: {
  archiveReady: boolean
  memoirCount: number
  /** Why an empty list may not be the truth: any of these makes "empty" mean nothing. */
  archiveCountUnknown: boolean
  damagedCount: number
  loadFailed: boolean
  deleteAllPending: boolean
  readOnly: boolean
  storage?: Storage
  now?: Date | string | number
}): ReminderSinceChange {
  if (!input.archiveReady) return 'none'
  if (input.memoirCount > 0) {
    const had = readReminderSince(input.storage, input.now)
    return ensureReminderSince(input.now, input.storage) !== null && had === null ? 'started' : 'kept'
  }
  const emptyIsTrue = !input.archiveCountUnknown && input.damagedCount === 0 && !input.loadFailed && !input.deleteAllPending && !input.readOnly
  if (!emptyIsTrue) return 'none'
  clearReminderSince(input.storage)
  return 'cleared'
}

/** Delete all in this tab: the next library starts its own count. */
export function forgetReminderSinceAfterDeleteAll(storage?: Storage): void {
  clearReminderSince(storage)
}

/** What the backup flow calls when a backup is handed to a share sheet: the time is kept as an attempt, not as a backup. */
export function makeAttemptRecorder(storage?: Storage): (at: Date) => string | null {
  return (at) => writeLastBackupAttemptAt(at, storage)
}

export type BackupOutcomeTimes = { ok: boolean; recordedAt?: string | null; attemptedAt?: string | null }

/**
 * After a backup: the screen learns the time of a saved backup and of a share-sheet attempt, and a successful one (either kind) quiets the
 * backup bars for 7 days (a phone's share sheet cannot confirm a save, so it makes no backup time, but the bars still rest).
 */
export function applyBackupOutcome(
  outcome: BackupOutcomeTimes,
  set: {
    setLastBackupAt: (at: string) => void
    setLastAttemptAt: (at: string) => void
    setBackupSnoozedAt: (at: string) => void
  },
  options: { storage?: Storage; now?: Date } = {},
): void {
  if (!outcome.ok) return
  if (outcome.recordedAt) set.setLastBackupAt(outcome.recordedAt)
  if (outcome.attemptedAt) set.setLastAttemptAt(outcome.attemptedAt)
  const now = options.now ?? new Date()
  set.setBackupSnoozedAt(writeBackupSnoozedAt(now, options.storage) ?? now.toISOString())
}

export type DismissibleBar = 'space-amber' | 'space-red' | 'large' | 'reminder'

/** "Not now" on the Library's backup bar: a low-room line is kept away for 7 days at its level, the others as the nudge always was. */
export function dismissBar(
  bar: DismissibleBar,
  set: {
    setSpaceSnooze: (snooze: SpaceSnooze) => void
    setBackupSnoozedAt: (at: string) => void
  },
  options: { storage?: Storage; now?: Date } = {},
): void {
  const now = options.now ?? new Date()
  if (bar === 'space-amber' || bar === 'space-red') {
    const level = bar === 'space-red' ? 'red' : 'amber'
    // If the time can't be kept, hide it for this visit only.
    set.setSpaceSnooze(writeSpaceSnooze(level, now, options.storage) ?? { level, at: now.toISOString() })
    return
  }
  set.setBackupSnoozedAt(writeBackupSnoozedAt(now, options.storage) ?? now.toISOString())
}

/** Reads the room left and hands it to the screen, unless the screen has moved on (`isCancelled`). Never throws. */
export async function refreshSpaceStatus(input: {
  libraryBytes: number
  manager?: Manager
  isCancelled?: () => boolean
  setSpaceStatus: (status: SpaceStatus) => void
}): Promise<void> {
  const status = await readSpaceStatus(input.libraryBytes, input.manager)
  if (input.isCancelled?.()) return
  input.setSpaceStatus(status)
}

/**
 * `planStorageUi`, with the first-sight time read from `localStorage` here: it is the only thing the reminder counts from when there is no
 * backup, and nothing else (not the last backup) may stand in for it.
 */
export function planStorageUiFromStore(
  input: Omit<Parameters<typeof planStorageUi>[0], 'sinceAt'>,
  storage?: Storage,
): ReturnType<typeof planStorageUi> {
  return planStorageUi({ ...input, sinceAt: readReminderSince(storage, input.now) })
}

// ---------------------------------------------------------------------------------------------------
// Focus: a bar that goes away must not leave the keyboard on nothing.

/** The bits of a DOM element these functions use. */
export type FocusableLike = { focus: () => void }
export type ContainerLike = { contains(node: unknown): boolean }

/** Whether the element with focus is inside `container`. */
export function focusIsInside(container: ContainerLike | null | undefined, active: unknown): boolean {
  return container != null && active != null && container.contains(active)
}

/**
 * Before a bar is dismissed: if the focus is inside it, move the focus to `target` (the Library heading, which is not a tab stop), so it is not
 * lost when the bar goes. Focus anywhere else is left alone. Returns whether it moved.
 */
export function moveFocusOutOfBar(input: {
  container: ContainerLike | null | undefined
  active: unknown
  target: FocusableLike | null | undefined
}): boolean {
  if (!input.target || !focusIsInside(input.container, input.active)) return false
  input.target.focus()
  return true
}

/**
 * After a bar has cleared by itself (a backup ran from it): if the focus was in it when the person pressed a button there, and the focus is now
 * on nothing (`document.body` or none), move it to `target`. Focus that has gone somewhere else is never taken.
 */
export function restoreFocusAfterBarCleared(input: {
  hadFocus: boolean
  active: unknown
  body: unknown
  target: FocusableLike | null | undefined
}): boolean {
  if (!input.hadFocus || !input.target) return false
  if (input.active != null && input.active !== input.body) return false
  input.target.focus()
  return true
}
