export const LAST_BACKUP_STORAGE_KEY = 'memoir.last-backup.v1'
/** "off" when the person switched "Remind me to back up" off in Settings. */
export const BACKUP_REMINDERS_STORAGE_KEY = 'memoir.backup-reminders.v1'
/** When the person last dismissed a backup reminder. Shared by every backup reminder. */
export const BACKUP_SNOOZE_STORAGE_KEY = 'memoir.backup-snooze.v1'
/** When a backup was last handed to a phone's share sheet, which cannot say whether it was saved (docs/19, 3.13). */
export const LAST_BACKUP_ATTEMPT_STORAGE_KEY = 'memoir.last-backup-attempt.v1'
/** When this device first saw a library with memoirs in it: where the backup reminder counts from when there is no backup (3.13). */
export const REMINDER_SINCE_STORAGE_KEY = 'memoir.reminder-since.v1'
/** `<level>@<time>`: when the person last dismissed the low-room line on the Library screen, and which level it was (3.12). */
export const SPACE_SNOOZE_STORAGE_KEY = 'memoir.space-snooze.v1'

export type StorageManagerLike = {
  persist?: () => Promise<boolean>
  persisted?: () => Promise<boolean>
  estimate?: () => Promise<{ usage?: number; quota?: number }>
}

export type KeyValueStorageLike = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export type PersistentStorageStatus = 'granted' | 'denied' | 'unsupported'

export type StorageHealth = {
  supported: boolean
  persisted: boolean | null
  usageBytes: number | null
  quotaBytes: number | null
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
/** How far ahead of this device's clock a stored time may be before it is treated as unknown. */
const CLOCK_SKEW_MS = 5 * MINUTE_MS
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function getStorageManager(): StorageManagerLike | null {
  try {
    if (typeof navigator === 'undefined') {
      return null
    }
    return navigator.storage ?? null
  } catch {
    return null
  }
}

function getLocalStorage(): KeyValueStorageLike | null {
  try {
    if (typeof window === 'undefined') {
      return null
    }
    return window.localStorage ?? null
  } catch {
    return null
  }
}

function toValidDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Accepts only the exact text Date.toISOString() writes. Returns the time in ms, or null. */
function parseStoredIso(value: string): number | null {
  if (!ISO_TIMESTAMP.test(value)) {
    return null
  }
  const ms = Date.parse(value)
  return Number.isNaN(ms) || new Date(ms).toISOString() !== value ? null : ms
}

function readFiniteNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

export async function requestPersistentStorage(
  storage?: StorageManagerLike | null,
): Promise<PersistentStorageStatus> {
  const manager = storage !== undefined ? storage : getStorageManager()
  if (!manager) {
    return 'unsupported'
  }

  if (typeof manager.persisted === 'function') {
    try {
      if (await manager.persisted()) {
        return 'granted'
      }
    } catch {
      // Fall through to persist() if persisted() is unavailable or fails.
    }
  }

  if (typeof manager.persist !== 'function') {
    return 'unsupported'
  }

  try {
    return (await manager.persist()) ? 'granted' : 'denied'
  } catch {
    return 'denied'
  }
}

/**
 * The answer of `ask`, or null if it throws (also when it throws before it returns a promise) or has not answered within `timeoutMs`. Whatever
 * the browser does, the caller is not held longer than that.
 */
async function answerWithin<T>(ask: () => Promise<T> | T, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (async () => ask())(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs)
      }),
    ])
  } catch {
    return null
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

/** What the browser says about keeping and sizing the library. Each question waits at most `timeoutMs` (2 s), and both are asked at once, so this never takes longer. */
export async function readStorageHealth(
  storage?: StorageManagerLike | null,
  timeoutMs: number = ESTIMATE_TIMEOUT_MS,
): Promise<StorageHealth> {
  const manager = storage !== undefined ? storage : getStorageManager()
  if (!manager) {
    return {
      supported: false,
      persisted: null,
      usageBytes: null,
      quotaBytes: null,
    }
  }

  const hasPersisted = typeof manager.persisted === 'function'
  const hasEstimate = typeof manager.estimate === 'function'
  const hasPersist = typeof manager.persist === 'function'
  const supported = hasPersisted || hasEstimate || hasPersist

  const [persistedAnswer, estimate] = await Promise.all([
    typeof manager.persisted === 'function' ? answerWithin(() => manager.persisted!(), timeoutMs) : null,
    typeof manager.estimate === 'function' ? answerWithin(() => manager.estimate!(), timeoutMs) : null,
  ])
  const persisted = typeof persistedAnswer === 'boolean' ? persistedAnswer : null
  const usageBytes = readFiniteNonNegativeNumber(estimate?.usage)
  const quotaBytes = readFiniteNonNegativeNumber(estimate?.quota)

  return {
    supported,
    persisted,
    usageBytes,
    quotaBytes,
  }
}

export function readLastBackupAt(
  storage?: KeyValueStorageLike | null,
  now: Date | string | number = new Date(),
): string | null {
  return readStoredTime(LAST_BACKUP_STORAGE_KEY, storage, now)
}

export function writeLastBackupAt(
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  return writeStoredTime(LAST_BACKUP_STORAGE_KEY, at, storage)
}

/** A time kept under `key`, or null if absent, not exactly what `toISOString` writes, or more than a few minutes ahead of `now`. */
function readStoredTime(key: string, storage: KeyValueStorageLike | null | undefined, now: Date | string | number): string | null {
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return null
  }

  try {
    const raw = store.getItem(key)
    if (!raw) {
      return null
    }
    const ms = parseStoredIso(raw)
    const nowMs = (toValidDate(now) ?? new Date()).getTime()
    return ms === null || ms > nowMs + CLOCK_SKEW_MS ? null : raw
  } catch {
    return null
  }
}

function writeStoredTime(key: string, at: Date | string | number, storage: KeyValueStorageLike | null | undefined): string | null {
  const date = toValidDate(at)
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!date || !store) {
    return null
  }

  const iso = date.toISOString()
  try {
    store.setItem(key, iso)
    return iso
  } catch {
    return null
  }
}

/** When a backup reminder was last dismissed, or null if never or unreadable. */
export function readBackupSnoozedAt(
  storage?: KeyValueStorageLike | null,
  now: Date | string | number = new Date(),
): string | null {
  return readStoredTime(BACKUP_SNOOZE_STORAGE_KEY, storage, now)
}

export function writeBackupSnoozedAt(
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  return writeStoredTime(BACKUP_SNOOZE_STORAGE_KEY, at, storage)
}

/** Whether the person switched the backup reminders off in Settings. On unless it says "off", so storage that cannot be read reminds. */
export function readBackupRemindersOff(storage?: KeyValueStorageLike | null): boolean {
  const store = storage !== undefined ? storage : getLocalStorage()
  try {
    return store?.getItem(BACKUP_REMINDERS_STORAGE_KEY) === 'off'
  } catch {
    return false
  }
}

/** Keeps the choice. Returns false when it could not be kept (it then holds for this visit only). */
export function writeBackupRemindersOff(off: boolean, storage?: KeyValueStorageLike | null): boolean {
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) return false
  try {
    if (off) store.setItem(BACKUP_REMINDERS_STORAGE_KEY, 'off')
    else store.removeItem(BACKUP_REMINDERS_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

/** When a backup was last handed to a share sheet (which cannot confirm a save), or null. */
export function readLastBackupAttemptAt(
  storage?: KeyValueStorageLike | null,
  now: Date | string | number = new Date(),
): string | null {
  return readStoredTime(LAST_BACKUP_ATTEMPT_STORAGE_KEY, storage, now)
}

export function writeLastBackupAttemptAt(
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  return writeStoredTime(LAST_BACKUP_ATTEMPT_STORAGE_KEY, at, storage)
}

/** When this device first saw a library with memoirs, or null if it has not (or the time cannot be read). */
export function readReminderSince(
  storage?: KeyValueStorageLike | null,
  now: Date | string | number = new Date(),
): string | null {
  return readStoredTime(REMINDER_SINCE_STORAGE_KEY, storage, now)
}

/**
 * Keeps the time of the first sight of a library with memoirs, once, and returns it. A time that is already kept (and readable) is left alone;
 * an unreadable one is replaced. Returns null when nothing can be kept (no localStorage, or it refuses): the reminder then has nothing to count
 * from and stays quiet rather than guessing.
 */
export function ensureReminderSince(
  now: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  return readReminderSince(storage, now) ?? writeStoredTime(REMINDER_SINCE_STORAGE_KEY, now, storage)
}

/** Forgets the first sight, so the next library with memoirs starts its own count (after Delete all). */
export function clearReminderSince(storage?: KeyValueStorageLike | null): boolean {
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return false
  }

  try {
    store.removeItem(REMINDER_SINCE_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

export function clearLastBackupAt(storage?: KeyValueStorageLike | null): boolean {
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return false
  }

  try {
    store.removeItem(LAST_BACKUP_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

/**
 * How long ago `at` was, in words ("just now", "12 days ago", "2 months ago"), or null when the time is unreadable or more than a few
 * minutes ahead of `now` (a wrong clock). The one place these phrases are made, so the lines that use them agree.
 */
export function agoPhrase(
  at: string | Date | number | null | undefined,
  now: Date | string | number = new Date(),
): string | null {
  if (at === null || at === undefined || at === '') {
    return null
  }

  const ms = typeof at === 'string' ? parseStoredIso(at) : (toValidDate(at)?.getTime() ?? null)
  if (ms === null) {
    return null
  }

  const nowDate = toValidDate(now) ?? new Date()
  const diffMs = nowDate.getTime() - ms
  if (diffMs < -CLOCK_SKEW_MS) {
    return null
  }

  if (diffMs < MINUTE_MS) {
    return 'just now'
  }

  if (diffMs < HOUR_MS) {
    const minutes = Math.floor(diffMs / MINUTE_MS)
    return minutes === 1 ? '1 minute ago' : `${minutes} minutes ago`
  }

  if (diffMs < DAY_MS) {
    const hours = Math.floor(diffMs / HOUR_MS)
    return hours === 1 ? '1 hour ago' : `${hours} hours ago`
  }

  const days = Math.floor(diffMs / DAY_MS)
  if (days < 30) {
    return days === 1 ? '1 day ago' : `${days} days ago`
  }

  if (days < 365) {
    const months = Math.min(11, Math.floor(days / 30))
    return months === 1 ? '1 month ago' : `${months} months ago`
  }

  const years = Math.floor(days / 365)
  return years === 1 ? '1 year ago' : `${years} years ago`
}

export function formatLastBackup(
  lastBackupAt: string | Date | number | null | undefined,
  now: Date | string | number = new Date(),
): string {
  const ago = agoPhrase(lastBackupAt, now)
  return ago === null ? 'Not backed up' : `Last backed up ${ago}`
}

/** "You last shared a backup 12 days ago": what a phone knows when a backup went to the share sheet, which cannot confirm a save. */
export function formatLastShared(
  sharedAt: string | Date | number | null | undefined,
  now: Date | string | number = new Date(),
): string | null {
  const ago = agoPhrase(sharedAt, now)
  return ago === null ? null : `You last shared a backup ${ago}`
}

/**
 * The second line in Settings, under "Last backed up ...": "You last shared a backup 12 days ago", only when a backup went to a share sheet
 * after the last saved one (or there is no saved one). It is a line of its own so that the time of the last real backup always stays in view:
 * a phone cannot say whether a shared file was kept, so it is never allowed to stand in for a backup. Null when there is nothing to add.
 */
export function describeSharedStatus(
  lastBackupAt: string | null,
  lastAttemptAt: string | null,
  now: Date | string | number = new Date(),
): string | null {
  const backupMs = lastBackupAt ? parseStoredIso(lastBackupAt) : null
  const attemptMs = lastAttemptAt ? parseStoredIso(lastAttemptAt) : null
  if (attemptMs === null || (backupMs !== null && attemptMs <= backupMs)) {
    return null
  }
  return formatLastShared(lastAttemptAt, now)
}

// ---------------------------------------------------------------------------------------------------
// Room on the device (docs/19, 3.12)

const MIB = 1024 * 1024

/** Amber at 70% of the quota, or less than 200 MB free. Red at 90%, or less than 50 MB free (3.12). A MB here is 1024 x 1024 bytes. */
export const SPACE_AMBER_RATIO = 0.7
export const SPACE_RED_RATIO = 0.9
export const SPACE_AMBER_FREE_BYTES = 200 * MIB
export const SPACE_RED_FREE_BYTES = 50 * MIB
/** What a save is judged to cost, as a multiple of its new photos and recordings (3.12). Used by `checkRoomForSave`, which no save waits on. */
export const SAVE_COST_FACTOR = 1.3
/** An `estimate()` that has not answered by now is taken as "cannot tell". */
export const ESTIMATE_TIMEOUT_MS = 2000

export type SpaceLevel = 'ok' | 'amber' | 'red' | 'unknown'

export type SpaceStatus = {
  level: SpaceLevel
  /** The larger of what the browser says it uses and what the library counts for itself. */
  usedBytes: number | null
  /** Room left: the quota less `usedBytes`. Below zero when over. Null when the quota is unknown. */
  freeBytes: number | null
  quotaBytes: number | null
}

/**
 * How full the device is. The browser's estimate is approximate or missing, and the library counts its own size too, so the larger of the
 * two sizes is used (3.12 and the risk table: warnings use the larger of the two ratios). Without a quota there is nothing to compare
 * with: `unknown`.
 */
export function judgeSpace(input: {
  usageBytes: number | null
  quotaBytes: number | null
  /** The library's own count (photos, recordings and text), where it has one. */
  libraryBytes?: number | null
}): SpaceStatus {
  const sizes = [input.usageBytes, input.libraryBytes ?? null].filter((size): size is number => size !== null && Number.isFinite(size) && size >= 0)
  const usedBytes = sizes.length > 0 ? Math.max(...sizes) : null
  const quota = input.quotaBytes
  if (quota === null || !Number.isFinite(quota) || quota <= 0 || usedBytes === null) {
    return { level: 'unknown', usedBytes, freeBytes: null, quotaBytes: null }
  }

  const freeBytes = quota - usedBytes
  const ratio = usedBytes / quota
  const level: SpaceLevel =
    ratio >= SPACE_RED_RATIO || freeBytes < SPACE_RED_FREE_BYTES
      ? 'red'
      : ratio >= SPACE_AMBER_RATIO || freeBytes < SPACE_AMBER_FREE_BYTES
        ? 'amber'
        : 'ok'
  return { level, usedBytes, freeBytes, quotaBytes: quota }
}

/** Reads the estimate and judges it. `libraryBytes` is the library's own count. Never throws, and waits at most `timeoutMs` (2 s). */
export async function readSpaceStatus(
  libraryBytes: number | null,
  storage?: StorageManagerLike | null,
  timeoutMs: number = ESTIMATE_TIMEOUT_MS,
): Promise<SpaceStatus> {
  const health = await readStorageHealth(storage, timeoutMs)
  return judgeSpace({ usageBytes: health.usageBytes, quotaBytes: health.quotaBytes, libraryBytes })
}

export type RoomCheck =
  | { ok: true }
  | { ok: false; needBytes: number; freeBytes: number }

/**
 * Whether a save with `newAssetBytes` of new photos and recordings would fit (3.12): the room left must be at least those bytes times 1.3.
 * **Advisory only (5c review, M1): no save calls this or waits on it.** A save always tries the write and lets the browser decide, because
 * the old layout writes in one all-or-nothing transaction and a real `QuotaExceededError` already keeps the draft and says so. The hard
 * refusal before writing that 3.12 describes is deferred until the device pass (5d) shows `estimate()` can be trusted on each engine, and
 * then only for the library layout. A save with nothing new to store is never short of room here. Anything that cannot be known (no
 * `navigator.storage`, no `estimate()`, one that throws, hangs or leaves out a number) says yes, and leaves a real `QuotaExceededError` to be
 * told as it always was. Reads only the estimate: no database is opened.
 */
export async function checkRoomForSave(
  newAssetBytes: number,
  storage?: StorageManagerLike | null,
  timeoutMs: number = ESTIMATE_TIMEOUT_MS,
): Promise<RoomCheck> {
  if (!Number.isFinite(newAssetBytes) || newAssetBytes <= 0) {
    return { ok: true }
  }

  const manager = storage !== undefined ? storage : getStorageManager()
  if (!manager || typeof manager.estimate !== 'function') {
    return { ok: true }
  }

  const ask = manager.estimate
  const estimate = await answerWithin(() => ask.call(manager), timeoutMs)
  const usage = readFiniteNonNegativeNumber(estimate?.usage)
  const quota = readFiniteNonNegativeNumber(estimate?.quota)
  if (usage === null || quota === null || quota === 0) {
    return { ok: true }
  }
  const needBytes = Math.ceil(newAssetBytes * SAVE_COST_FACTOR)
  const freeBytes = quota - usage
  return freeBytes < needBytes ? { ok: false, needBytes, freeBytes } : { ok: true }
}

/**
 * Whether the browser refused to keep the library. `status` is the answer to the last `requestPersistentStorage()` in this page (null if
 * none yet); `persisted` is what `persisted()` says now (null if it cannot say). `denied` is the only answer that brings the reminder
 * earlier: a browser with no way to ask is not a refusal.
 */
export function isPersistenceDenied(status: PersistentStorageStatus | null, persisted: boolean | null = null): boolean {
  if (status !== null) {
    return status === 'denied'
  }
  return persisted === false
}

// ---------------------------------------------------------------------------------------------------
// Dismissing

/** How long "Not now" keeps a line away (3.13: 7 days; the low-room line follows the reminder). */
export const SNOOZE_DAYS = 7

export type SpaceSnooze = { level: 'amber' | 'red'; at: string }

/** `<level>@<time>` kept under `SPACE_SNOOZE_STORAGE_KEY`, or null if absent or unreadable. */
export function readSpaceSnooze(
  storage?: KeyValueStorageLike | null,
  now: Date | string | number = new Date(),
): SpaceSnooze | null {
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return null
  }

  try {
    const raw = store.getItem(SPACE_SNOOZE_STORAGE_KEY)
    const match = raw ? /^(amber|red)@(.+)$/.exec(raw) : null
    if (!match) {
      return null
    }
    const ms = parseStoredIso(match[2])
    const nowMs = (toValidDate(now) ?? new Date()).getTime()
    return ms === null || ms > nowMs + CLOCK_SKEW_MS ? null : { level: match[1] as 'amber' | 'red', at: match[2] }
  } catch {
    return null
  }
}

export function writeSpaceSnooze(
  level: 'amber' | 'red',
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): SpaceSnooze | null {
  const date = toValidDate(at)
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!date || !store) {
    return null
  }

  const iso = date.toISOString()
  try {
    store.setItem(SPACE_SNOOZE_STORAGE_KEY, `${level}@${iso}`)
    return { level, at: iso }
  } catch {
    return null
  }
}

/** Whether `at` is within the last `SNOOZE_DAYS` days. A time ahead of `now` is a wrong clock and counts as long ago. */
export function isWithinSnooze(at: string | null, now: Date | string | number = new Date()): boolean {
  if (!at) {
    return false
  }
  const ms = parseStoredIso(at)
  if (ms === null) {
    return false
  }
  const age = ((toValidDate(now) ?? new Date()).getTime() - ms) / DAY_MS
  return age >= 0 && age < SNOOZE_DAYS
}

/**
 * The low-room line is hidden while a dismissal of the same or a more serious level is under 7 days old. Getting worse (amber dismissed,
 * now red) brings it back at once.
 */
export function isSpaceSnoozed(
  level: SpaceLevel,
  snooze: SpaceSnooze | null,
  now: Date | string | number = new Date(),
): boolean {
  if (!snooze || (level !== 'amber' && level !== 'red')) {
    return false
  }
  const rank = { amber: 1, red: 2 } as const
  return rank[snooze.level] >= rank[level] && isWithinSnooze(snooze.at, now)
}

// ---------------------------------------------------------------------------------------------------
// The backup reminder (docs/19, 3.13)

/** A calm reminder after this many days without a backup, and after 14 when the browser would not keep the library (3.13). */
export const REMINDER_DAYS = 30
export const REMINDER_DAYS_NOT_PERSISTED = 14
/** A backup handed to a share sheet holds the reminder off for this long, not 30 days: the person may have cancelled it there, and the phone cannot say. */
export const REMINDER_DAYS_AFTER_SHARE = 14

export type BackupReminderInput = {
  now?: Date | string | number
  memoirCount: number
  /** The latest `updatedAt` of any memoir: when the library last changed. Null when there is none. */
  changedAt: string | null
  lastBackupAt: string | null
  lastAttemptAt: string | null
  /** When this device first saw a library with memoirs (`ensureReminderSince`). */
  sinceAt: string | null
  persistenceDenied: boolean
}

export type BackupReminder =
  | { due: false }
  | {
      due: true
      /** What the last backup was: saved (`backup`), handed to a share sheet (`share`), or none (`never`). */
      basis: 'backup' | 'share' | 'never'
      /** The time of that backup, for "12 days ago". Null for `never`. */
      lastAt: string | null
    }

/** The latest of some ISO times, in ms, ignoring any that are missing or unreadable. */
function latestMs(times: Array<string | null>): number | null {
  const all = times.flatMap((time) => {
    const ms = time ? parseStoredIso(time) : null
    return ms === null ? [] : [ms]
  })
  return all.length > 0 ? Math.max(...all) : null
}

/**
 * Whether to remind the person to back up: the library has changed since the last backup, and it has been 30 days (14 when the browser
 * would not keep it) since the latest of the last backup, the last backup handed to a share sheet, and the first time this device saw a
 * library with memoirs. With none of those times there is nothing to count from, and the answer is no. The Library screen's chip also
 * honours a dismissal (`isWithinSnooze`); Settings does not, because it is a line and not a prompt.
 */
export function evaluateBackupReminder(input: BackupReminderInput): BackupReminder {
  if (input.memoirCount <= 0) {
    return { due: false }
  }

  const nowMs = (toValidDate(input.now ?? new Date()) ?? new Date()).getTime()
  const backedUpMs = latestMs([input.lastBackupAt])
  const attemptMs = latestMs([input.lastAttemptAt])
  const doneMs = latestMs([input.lastBackupAt, input.lastAttemptAt])
  const sinceMs = latestMs([input.sinceAt])
  if (backedUpMs === null && attemptMs === null && sinceMs === null) {
    return { due: false }
  }

  // "Changed since" is measured from the last saved backup only. A share-sheet attempt does not move it (it may have been cancelled), and a
  // library with no saved backup always counts as changed: a share alone must never silence the reminder for good.
  const changedMs = latestMs([input.changedAt])
  const changedSinceMs = backedUpMs
  if (changedMs === null || (changedSinceMs !== null && changedMs <= changedSinceMs)) {
    return { due: false }
  }

  // Each moment holds the reminder off for its own time; the reminder is due once all of them have passed.
  const days = input.persistenceDenied ? REMINDER_DAYS_NOT_PERSISTED : REMINDER_DAYS
  const shareDays = Math.min(days, REMINDER_DAYS_AFTER_SHARE)
  const quietUntil = Math.max(
    backedUpMs === null ? Number.NEGATIVE_INFINITY : backedUpMs + days * DAY_MS,
    attemptMs === null ? Number.NEGATIVE_INFINITY : attemptMs + shareDays * DAY_MS,
    sinceMs === null ? Number.NEGATIVE_INFINITY : sinceMs + days * DAY_MS,
  )
  if (nowMs < quietUntil) {
    return { due: false }
  }

  if (doneMs === null) {
    return { due: true, basis: 'never', lastAt: null }
  }
  return attemptMs !== null && (backedUpMs === null || attemptMs > backedUpMs)
    ? { due: true, basis: 'share', lastAt: input.lastAttemptAt }
    : { due: true, basis: 'backup', lastAt: input.lastBackupAt }
}

/**
 * The latest `updatedAt` of the memoirs, or null for none. A time later than `now` plus the clock skew (a memoir written on a device whose
 * clock was ahead, or restored from one) counts as `now`: otherwise it would stay "newer than the last backup" for good.
 */
export function latestChange(
  memoirs: ReadonlyArray<{ updatedAt: string }>,
  now: Date | string | number = new Date(),
): string | null {
  const nowMs = (toValidDate(now) ?? new Date()).getTime()
  let latest: string | null = null
  let latestAt = Number.NEGATIVE_INFINITY
  for (const { updatedAt } of memoirs) {
    const parsed = Date.parse(updatedAt)
    const ms = parsed > nowMs + CLOCK_SKEW_MS ? nowMs : parsed
    if (!Number.isNaN(ms) && ms > latestAt) {
      latestAt = ms
      latest = new Date(ms).toISOString()
    }
  }
  return latest
}

// ---------------------------------------------------------------------------------------------------
// Which bar the Library screen shows

export type LibraryBar = 'space-red' | 'space-amber' | 'large' | 'reminder'

/**
 * At most one backup bar at a time on the Library screen, so they never pile up: low room first (it carries the same Back up button), then
 * the large-library nudge (P1b), then the reminder. Each input already includes its own dismissal. No bar for an empty library. With the
 * reminders switched off only low room is left: it says that saving may stop working, which is not a reminder.
 */
export function pickLibraryBar(input: {
  memoirCount: number
  space: SpaceLevel
  spaceSnoozed: boolean
  largeLibrary: boolean
  reminderDue: boolean
  reminderSnoozed: boolean
  remindersOff?: boolean
}): LibraryBar | null {
  if (input.memoirCount <= 0) {
    return null
  }
  if ((input.space === 'red' || input.space === 'amber') && !input.spaceSnoozed) {
    return input.space === 'red' ? 'space-red' : 'space-amber'
  }
  if (input.remindersOff) {
    return null
  }
  if (input.largeLibrary) {
    return 'large'
  }
  if (input.reminderDue && !input.reminderSnoozed) {
    return 'reminder'
  }
  return null
}

/**
 * Everything the Library bar and the Settings lines need, decided in one place so a screen only draws it: the bar of the Library (only on the
 * Library, never while a save problem is showing, never before the library is ready), the reminder (whatever was dismissed, for Settings), and
 * the low-room level for Settings (shown while it applies, dismissed or not: it is a status there).
 */
export function planStorageUi(input: {
  view: string
  archiveReady: boolean
  /** A failed save is on screen: it is the one bar. */
  saveProblem: boolean
  memoirCount: number
  changedAt: string | null
  lastBackupAt: string | null
  lastAttemptAt: string | null
  sinceAt: string | null
  persistenceDenied: boolean
  space: SpaceLevel
  spaceSnooze: SpaceSnooze | null
  /** When "Not now" was last pressed on a backup bar (shared by the reminder and the large-library nudge). */
  backupSnoozedAt: string | null
  /** `shouldNudgeBackup`'s answer, which already includes its own quiet period. */
  largeLibrary: boolean
  /** The switch in Settings. It stops the bars, not the line in Settings (a status, like the low-room one). */
  remindersOff?: boolean
  now?: Date | string | number
}): { bar: LibraryBar | null; reminder: BackupReminder; spaceLevel: 'amber' | 'red' | null } {
  const now = input.now ?? new Date()
  const reminder = evaluateBackupReminder({
    now,
    memoirCount: input.memoirCount,
    changedAt: input.changedAt,
    lastBackupAt: input.lastBackupAt,
    lastAttemptAt: input.lastAttemptAt,
    sinceAt: input.sinceAt,
    persistenceDenied: input.persistenceDenied,
  })
  const bar = input.view === 'archive' && input.archiveReady && !input.saveProblem
    ? pickLibraryBar({
        memoirCount: input.memoirCount,
        space: input.space,
        spaceSnoozed: isSpaceSnoozed(input.space, input.spaceSnooze, now),
        largeLibrary: input.largeLibrary,
        reminderDue: reminder.due,
        reminderSnoozed: isWithinSnooze(input.backupSnoozedAt, now),
        remindersOff: input.remindersOff,
      })
    : null
  const spaceLevel = input.memoirCount > 0 && (input.space === 'amber' || input.space === 'red') ? input.space : null
  return { bar, reminder, spaceLevel }
}
