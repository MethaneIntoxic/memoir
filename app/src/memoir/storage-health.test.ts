import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LAST_BACKUP_STORAGE_KEY,
  clearLastBackupAt,
  formatLastBackup,
  readLastBackupAt,
  readStorageHealth,
  requestPersistentStorage,
  writeLastBackupAt,
  type KeyValueStorageLike,
} from './storage-health.ts'

function createMemoryStorage(): KeyValueStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null
    },
    setItem(key, value) {
      data.set(key, value)
    },
    removeItem(key) {
      data.delete(key)
    },
  }
}

test('requestPersistentStorage returns unsupported safely when the StorageManager API is absent', async () => {
  assert.equal(await requestPersistentStorage(null), 'unsupported')
  assert.equal(await requestPersistentStorage({}), 'unsupported')
  assert.equal(await requestPersistentStorage(), 'unsupported')
})

test('requestPersistentStorage returns granted immediately when already persisted without re-prompting', async () => {
  let persistCalled = false
  const status = await requestPersistentStorage({
    async persisted() {
      return true
    },
    async persist() {
      persistCalled = true
      return true
    },
  })

  assert.equal(status, 'granted')
  assert.equal(persistCalled, false)
})

test('requestPersistentStorage calls persist and handles granted, denied, and rejected responses', async () => {
  assert.equal(
    await requestPersistentStorage({
      async persisted() {
        return false
      },
      async persist() {
        return true
      },
    }),
    'granted',
  )

  assert.equal(
    await requestPersistentStorage({
      async persist() {
        return false
      },
    }),
    'denied',
  )

  assert.equal(
    await requestPersistentStorage({
      async persisted() {
        throw new Error('blocked')
      },
      async persist() {
        throw new Error('SecurityError')
      },
    }),
    'denied',
  )
})

test('readStorageHealth handles missing APIs, valid estimates, and partial failures safely', async () => {
  assert.deepEqual(await readStorageHealth(null), {
    supported: false,
    persisted: null,
    usageBytes: null,
    quotaBytes: null,
  })
  assert.deepEqual(await readStorageHealth(), {
    supported: false,
    persisted: null,
    usageBytes: null,
    quotaBytes: null,
  })

  assert.deepEqual(
    await readStorageHealth({
      async persisted() {
        return true
      },
      async estimate() {
        return { usage: 4096, quota: 1024 * 1024 }
      },
    }),
    {
      supported: true,
      persisted: true,
      usageBytes: 4096,
      quotaBytes: 1024 * 1024,
    },
  )

  // A failure in persisted() still lets estimate() succeed, and non-finite numbers become null.
  assert.deepEqual(
    await readStorageHealth({
      async persisted() {
        throw new Error('unavailable')
      },
      async estimate() {
        return { usage: Number.NaN, quota: 50_000 }
      },
    }),
    {
      supported: true,
      persisted: null,
      usageBytes: null,
      quotaBytes: 50_000,
    },
  )
})

test('last-backup time reads, writes, clears, and ignores corrupt or throwing storage', () => {
  const storage = createMemoryStorage()
  assert.equal(readLastBackupAt(storage), null)

  const written = writeLastBackupAt(new Date('2026-06-14T09:30:00.000Z'), storage)
  assert.equal(written, '2026-06-14T09:30:00.000Z')
  assert.equal(storage.data.get(LAST_BACKUP_STORAGE_KEY), '2026-06-14T09:30:00.000Z')
  assert.equal(readLastBackupAt(storage), '2026-06-14T09:30:00.000Z')

  // Writing an invalid date leaves the previous value intact.
  assert.equal(writeLastBackupAt('not-a-date', storage), null)
  assert.equal(readLastBackupAt(storage), '2026-06-14T09:30:00.000Z')

  // Corrupt values read back as null.
  storage.data.set(LAST_BACKUP_STORAGE_KEY, 'corrupt-date')
  assert.equal(readLastBackupAt(storage), null)

  assert.equal(clearLastBackupAt(storage), true)
  assert.equal(storage.data.has(LAST_BACKUP_STORAGE_KEY), false)

  // Unavailable or throwing storage never throws.
  assert.equal(readLastBackupAt(null), null)
  assert.equal(writeLastBackupAt('2026-06-14T09:30:00.000Z', null), null)
  assert.equal(clearLastBackupAt(null), false)

  const brokenStorage: KeyValueStorageLike = {
    getItem() {
      throw new Error('SecurityError')
    },
    setItem() {
      throw new Error('QuotaExceededError')
    },
    removeItem() {
      throw new Error('SecurityError')
    },
  }
  assert.equal(readLastBackupAt(brokenStorage), null)
  assert.equal(writeLastBackupAt('2026-06-14T09:30:00.000Z', brokenStorage), null)
  assert.equal(clearLastBackupAt(brokenStorage), false)
})

test('a damaged stored backup time is unknown, not a date', () => {
  const now = new Date('2026-06-14T12:00:00.000Z')
  const storage = createMemoryStorage()
  for (const bad of [
    '0',
    '12',
    '2026',
    'June 14 2026',
    '2026-06-14',
    '2026-06-14T09:30:00Z',
    '2026-06-14T09:30:00.000+02:00',
    '2026-02-30T09:30:00.000Z',
    ' 2026-06-14T09:30:00.000Z',
    '2026-06-14T09:30:00.000Z ',
    '1e12',
    '-1',
  ]) {
    storage.data.set(LAST_BACKUP_STORAGE_KEY, bad)
    assert.equal(readLastBackupAt(storage, now), null, `should reject ${JSON.stringify(bad)}`)
  }

  storage.data.set(LAST_BACKUP_STORAGE_KEY, '2026-06-14T09:30:00.000Z')
  assert.equal(readLastBackupAt(storage, now), '2026-06-14T09:30:00.000Z')
})

test('a stored backup time far in the future is unknown, a few minutes of clock skew is fine', () => {
  const now = new Date('2026-06-14T12:00:00.000Z')
  const storage = createMemoryStorage()

  storage.data.set(LAST_BACKUP_STORAGE_KEY, '2031-06-14T12:00:00.000Z')
  assert.equal(readLastBackupAt(storage, now), null)
  assert.equal(formatLastBackup('2031-06-14T12:00:00.000Z', now), 'Not backed up')
  assert.equal(formatLastBackup(new Date('2031-06-14T12:00:00.000Z'), now), 'Not backed up')

  storage.data.set(LAST_BACKUP_STORAGE_KEY, '2026-06-14T12:03:00.000Z')
  assert.equal(readLastBackupAt(storage, now), '2026-06-14T12:03:00.000Z')

  storage.data.set(LAST_BACKUP_STORAGE_KEY, '2026-06-14T12:30:00.000Z')
  assert.equal(readLastBackupAt(storage, now), null)

  // Without a clock argument it compares with the real clock.
  storage.data.set(LAST_BACKUP_STORAGE_KEY, new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString())
  assert.equal(readLastBackupAt(storage), null)
})

test('formatLastBackup turns backup timestamps into plain words relative to now', () => {
  const now = new Date('2026-06-14T12:00:00.000Z')
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString()
  const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 60 * 60_000).toISOString()
  const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString()

  assert.equal(formatLastBackup(null, now), 'Not backed up')
  assert.equal(formatLastBackup(undefined, now), 'Not backed up')
  assert.equal(formatLastBackup('', now), 'Not backed up')
  assert.equal(formatLastBackup('not-a-date', now), 'Not backed up')

  assert.equal(formatLastBackup(new Date(now.getTime() + 5_000), now), 'Last backed up just now')
  assert.equal(formatLastBackup(new Date(now.getTime() + 4 * 60_000), now), 'Last backed up just now')
  assert.equal(formatLastBackup(now, now), 'Last backed up just now')
  assert.equal(formatLastBackup(new Date(now.getTime() - 45_000), now), 'Last backed up just now')

  assert.equal(formatLastBackup(minutesAgo(1), now), 'Last backed up 1 minute ago')
  assert.equal(formatLastBackup(minutesAgo(15), now), 'Last backed up 15 minutes ago')

  assert.equal(formatLastBackup(hoursAgo(1), now), 'Last backed up 1 hour ago')
  assert.equal(formatLastBackup(hoursAgo(6), now), 'Last backed up 6 hours ago')

  assert.equal(formatLastBackup(daysAgo(1), now), 'Last backed up 1 day ago')
  assert.equal(formatLastBackup(daysAgo(3), now), 'Last backed up 3 days ago')
  assert.equal(formatLastBackup(daysAgo(29), now), 'Last backed up 29 days ago')

  assert.equal(formatLastBackup(daysAgo(30), now), 'Last backed up 1 month ago')
  assert.equal(formatLastBackup(daysAgo(95), now), 'Last backed up 3 months ago')
  assert.equal(formatLastBackup(daysAgo(360), now), 'Last backed up 11 months ago')

  assert.equal(formatLastBackup(daysAgo(365), now), 'Last backed up 1 year ago')
  assert.equal(formatLastBackup(daysAgo(800), now), 'Last backed up 2 years ago')
})
