export const LAST_BACKUP_STORAGE_KEY = 'memoir.last-backup.v1'
/** When the person last dismissed a backup reminder. Shared by every backup reminder. */
export const BACKUP_SNOOZE_STORAGE_KEY = 'memoir.backup-snooze.v1'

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

export async function readStorageHealth(
  storage?: StorageManagerLike | null,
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

  let persisted: boolean | null = null
  if (typeof manager.persisted === 'function') {
    try {
      const value = await manager.persisted()
      if (typeof value === 'boolean') {
        persisted = value
      }
    } catch {
      persisted = null
    }
  }

  let usageBytes: number | null = null
  let quotaBytes: number | null = null
  if (typeof manager.estimate === 'function') {
    try {
      const estimate = await manager.estimate()
      usageBytes = readFiniteNonNegativeNumber(estimate?.usage)
      quotaBytes = readFiniteNonNegativeNumber(estimate?.quota)
    } catch {
      usageBytes = null
      quotaBytes = null
    }
  }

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
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return null
  }

  try {
    const raw = store.getItem(LAST_BACKUP_STORAGE_KEY)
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

export function writeLastBackupAt(
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  const date = toValidDate(at)
  if (!date) {
    return null
  }

  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return null
  }

  const iso = date.toISOString()
  try {
    store.setItem(LAST_BACKUP_STORAGE_KEY, iso)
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
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!store) {
    return null
  }

  try {
    const raw = store.getItem(BACKUP_SNOOZE_STORAGE_KEY)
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

export function writeBackupSnoozedAt(
  at: Date | string | number = new Date(),
  storage?: KeyValueStorageLike | null,
): string | null {
  const date = toValidDate(at)
  const store = storage !== undefined ? storage : getLocalStorage()
  if (!date || !store) {
    return null
  }

  const iso = date.toISOString()
  try {
    store.setItem(BACKUP_SNOOZE_STORAGE_KEY, iso)
    return iso
  } catch {
    return null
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

export function formatLastBackup(
  lastBackupAt: string | Date | number | null | undefined,
  now: Date | string | number = new Date(),
): string {
  if (lastBackupAt === null || lastBackupAt === undefined || lastBackupAt === '') {
    return 'Not backed up'
  }

  const backupMs =
    typeof lastBackupAt === 'string' ? parseStoredIso(lastBackupAt) : (toValidDate(lastBackupAt)?.getTime() ?? null)
  if (backupMs === null) {
    return 'Not backed up'
  }

  const nowDate = toValidDate(now) ?? new Date()
  const diffMs = nowDate.getTime() - backupMs
  if (diffMs < -CLOCK_SKEW_MS) {
    return 'Not backed up'
  }

  if (diffMs < MINUTE_MS) {
    return 'Last backed up just now'
  }

  if (diffMs < HOUR_MS) {
    const minutes = Math.floor(diffMs / MINUTE_MS)
    return minutes === 1 ? 'Last backed up 1 minute ago' : `Last backed up ${minutes} minutes ago`
  }

  if (diffMs < DAY_MS) {
    const hours = Math.floor(diffMs / HOUR_MS)
    return hours === 1 ? 'Last backed up 1 hour ago' : `Last backed up ${hours} hours ago`
  }

  const days = Math.floor(diffMs / DAY_MS)
  if (days < 30) {
    return days === 1 ? 'Last backed up 1 day ago' : `Last backed up ${days} days ago`
  }

  if (days < 365) {
    const months = Math.min(11, Math.floor(days / 30))
    return months === 1 ? 'Last backed up 1 month ago' : `Last backed up ${months} months ago`
  }

  const years = Math.floor(days / 365)
  return years === 1 ? 'Last backed up 1 year ago' : `Last backed up ${years} years ago`
}
