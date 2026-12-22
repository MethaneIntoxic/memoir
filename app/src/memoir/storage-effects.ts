import {
  clearReminderSince,
  ensureReminderSince,
  isPersistenceDenied,
  planStorageUi,
  readBackupRemindersOff,
  readBackupSnoozedAt,
  readLastBackupAt,
  readLastBackupAttemptAt,
  readReminderSince,
  readSpaceSnooze,
  readSpaceStatus,
  readStorageHealth,
  requestPersistentStorage,
  writeBackupRemindersOff,
  writeBackupSnoozedAt,
  writeLastBackupAttemptAt,
  writeSpaceSnooze,
  type KeyValueStorageLike,
  type LibraryBar,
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

/** What `App.tsx` knows about the library, handed over as it is: the functions here decide what it means. */
export type LibrarySeen = {
  archiveReady: boolean
  /** The list on screen. */
  memoirs: ReadonlyArray<unknown>
  archiveCountUnknown: boolean
  damagedCount: number
  /** The ref that says the library failed to load (read here, so a caller cannot hand over a stale value). */
  loadFailedRef: { current: boolean }
  /** `libraryState.clear` and `libraryState.readOnly` of the facade: anything but null is a Delete all pending / a library this build cannot write. */
  libraryState: { clear: unknown; readOnly: unknown }
}

/**
 * Keeps the time this device first saw a library with memoirs, which the reminder counts from when there is no backup. A library that is
 * loaded and has memoirs starts it (once). A library that is loaded and **empty** forgets it, whatever emptied it: an older build's
 * Delete all, a clear that finished at launch, or removing the memoirs one by one. While the empty list may not be the truth (the library
 * failed to load, its size is unknown, some records are damaged, a Delete all is pending or the library is read-only) nothing changes.
 */
export function syncReminderSince(
  seen: LibrarySeen,
  options: { storage?: Storage; now?: Date | string | number } = {},
): ReminderSinceChange {
  if (!seen.archiveReady) return 'none'
  const { storage, now } = options
  if (seen.memoirs.length > 0) {
    const had = readReminderSince(storage, now)
    return ensureReminderSince(now, storage) !== null && had === null ? 'started' : 'kept'
  }
  const emptyIsTrue = !seen.archiveCountUnknown
    && seen.damagedCount === 0
    && !seen.loadFailedRef.current
    && seen.libraryState.clear === null
    && seen.libraryState.readOnly === null
  if (!emptyIsTrue) return 'none'
  clearReminderSince(storage)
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

/** The times and dismissals the screen shows the reminder and the bars from, kept as one value so each change is made, and tested, in one place. */
export type ReminderMarks = {
  lastBackupAt: string | null
  lastAttemptAt: string | null
  backupSnoozedAt: string | null
  spaceSnooze: SpaceSnooze | null
  /** "Remind me to back up" is switched off in Settings. */
  remindersOff: boolean
}

export function readReminderMarks(storage?: Storage, now?: Date | string | number): ReminderMarks {
  return {
    lastBackupAt: readLastBackupAt(storage, now),
    lastAttemptAt: readLastBackupAttemptAt(storage, now),
    backupSnoozedAt: readBackupSnoozedAt(storage, now),
    spaceSnooze: readSpaceSnooze(storage, now),
    remindersOff: readBackupRemindersOff(storage),
  }
}

/** The switch in Settings. A choice that cannot be kept still holds for this visit. The returned function is pure. */
export function switchReminders(on: boolean, storage?: Storage): (marks: ReminderMarks) => ReminderMarks {
  writeBackupRemindersOff(!on, storage)
  return (marks) => ({ ...marks, remindersOff: !on })
}

export type BackupOutcomeTimes = { ok: boolean; recordedAt?: string | null; attemptedAt?: string | null }

/**
 * After a backup: a successful one (either kind) quiets the backup bars for 7 days (kept in storage here), and the marks take the time of a saved
 * backup and of a share-sheet attempt (a phone's share sheet cannot confirm a save, so it makes no backup time). Returns what to do to the marks,
 * or null when the backup failed and nothing changes. The returned function is pure, so it is safe as a state update.
 */
export function recordBackupOutcome(
  outcome: BackupOutcomeTimes,
  options: { storage?: Storage; now?: Date } = {},
): ((marks: ReminderMarks) => ReminderMarks) | null {
  if (!outcome.ok) return null
  const now = options.now ?? new Date()
  const snoozedAt = writeBackupSnoozedAt(now, options.storage) ?? now.toISOString()
  return (marks) => ({
    ...marks,
    lastBackupAt: outcome.recordedAt ? outcome.recordedAt : marks.lastBackupAt,
    lastAttemptAt: outcome.attemptedAt ? outcome.attemptedAt : marks.lastAttemptAt,
    backupSnoozedAt: snoozedAt,
  })
}

/**
 * "Not now" on the bar the Library shows (`plan.bar`, as the plan chose it, so the dismissal is always of the bar that was on screen): a
 * low-storage line is kept away for 7 days at its level, the others as the nudge always was. Null when no bar is showing.
 */
export function dismissBar(
  plan: { bar: LibraryBar | null },
  options: { storage?: Storage; now?: Date } = {},
): ((marks: ReminderMarks) => ReminderMarks) | null {
  const bar = plan.bar
  if (bar === null) return null
  const now = options.now ?? new Date()
  if (bar === 'space-amber' || bar === 'space-red') {
    const level = bar === 'space-red' ? 'red' : 'amber'
    // If the time can't be kept, hide it for this visit only.
    const spaceSnooze = writeSpaceSnooze(level, now, options.storage) ?? { level, at: now.toISOString() }
    return (marks) => ({ ...marks, spaceSnooze })
  }
  const backupSnoozedAt = writeBackupSnoozedAt(now, options.storage) ?? now.toISOString()
  return (marks) => ({ ...marks, backupSnoozedAt })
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
export type FocusableLike = { focus: (options?: { preventScroll?: boolean }) => void }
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
  input.target.focus({ preventScroll: true })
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
  input.target.focus({ preventScroll: true })
  return true
}

/** The page, as far as these functions look at it (`document` fits). */
export type PageLike = {
  activeElement: unknown
  body: unknown
  getElementById(id: string): FocusableLike | null
}

/** Whether the focus is in the bar right now (asked when a button in it is pressed). */
export function focusIsInBar(container: ContainerLike | null | undefined, page: PageLike): boolean {
  return focusIsInside(container, page.activeElement)
}

/** "Not now": the focus goes from the bar to the Library heading before the bar goes. */
export function releaseFocusFromBar(container: ContainerLike | null | undefined, page: PageLike): boolean {
  return moveFocusOutOfBar({ container, active: page.activeElement, target: page.getElementById(LIBRARY_HEADING_ID) })
}

/** A bar that cleared after a backup: the focus it held goes to the Library heading if it is on nothing now. */
export function returnFocusToLibrary(hadFocus: boolean, page: PageLike): boolean {
  return restoreFocusAfterBarCleared({ hadFocus, active: page.activeElement, body: page.body, target: page.getElementById(LIBRARY_HEADING_ID) })
}
