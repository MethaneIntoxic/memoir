import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import * as health from './storage-health.ts'
import {
  ESTIMATE_TIMEOUT_MS,
  LAST_BACKUP_ATTEMPT_STORAGE_KEY,
  LAST_BACKUP_STORAGE_KEY,
  REMINDER_DAYS,
  REMINDER_DAYS_NOT_PERSISTED,
  REMINDER_SINCE_STORAGE_KEY,
  SAVE_COST_FACTOR,
  SNOOZE_DAYS,
  SPACE_AMBER_FREE_BYTES,
  SPACE_RED_FREE_BYTES,
  SPACE_SNOOZE_STORAGE_KEY,
  agoPhrase,
  checkRoomForSave,
  clearLastBackupAt,
  clearReminderSince,
  describeSharedStatus,
  ensureReminderSince,
  evaluateBackupReminder,
  formatLastBackup,
  formatLastShared,
  isPersistenceDenied,
  isSpaceSnoozed,
  isWithinSnooze,
  judgeSpace,
  latestChange,
  pickLibraryBar,
  planStorageUi,
  readLastBackupAt,
  readLastBackupAttemptAt,
  readReminderSince,
  readSpaceSnooze,
  readSpaceStatus,
  readStorageHealth,
  requestPersistentStorage,
  writeLastBackupAt,
  writeLastBackupAttemptAt,
  writeSpaceSnooze,
  type KeyValueStorageLike,
  type StorageManagerLike,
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

// ---------------------------------------------------------------------------------------------------
// Room on the device (docs/19, 3.12)

const MIB = 1024 * 1024
const GIB = 1024 * MIB

test('the thresholds of 3.12: amber at 70% or under 200 MB free, red at 90% or under 50 MB free, at the edge and either side of it', () => {
  const quota = 10 * GIB
  const level = (usageBytes: number, q = quota) => judgeSpace({ usageBytes, quotaBytes: q }).level
  // The ratio.
  assert.equal(level(0.69 * quota), 'ok')
  assert.equal(level(0.7 * quota), 'amber', 'at 70% is amber')
  assert.equal(level(0.89 * quota), 'amber')
  assert.equal(level(0.9 * quota), 'red', 'at 90% is red')
  assert.equal(level(quota), 'red')
  assert.equal(level(2 * quota), 'red', 'over the quota is red, not an error')
  // The room left. It only decides on a small quota (over 667 MB, 200 MB free is already past 70%), so the edges use 300 MB.
  const small = 300 * MIB
  assert.equal(level(small - SPACE_AMBER_FREE_BYTES, small), 'ok', 'exactly 200 MB free is not "less than"')
  assert.equal(level(small - SPACE_AMBER_FREE_BYTES + 1, small), 'amber')
  assert.equal(level(small - SPACE_RED_FREE_BYTES, small), 'amber', 'exactly 50 MB free is not "less than"')
  assert.equal(level(small - SPACE_RED_FREE_BYTES + 1, small), 'red')
  // A small quota is amber however empty it is: 150 MB of room is under 200 MB.
  assert.equal(level(0, 150 * MIB), 'amber')
  assert.equal(level(0, 40 * MIB), 'red')
  assert.equal(SPACE_AMBER_FREE_BYTES, 200 * MIB)
  assert.equal(SPACE_RED_FREE_BYTES, 50 * MIB)
})

test("the room left is the quota less the larger of the browser's usage and the library's own count", () => {
  const quota = 1000 * MIB
  // The browser says 100 MB used, the library counts 800 MB itself (a coarse or lagging estimate): the larger one decides.
  const status = judgeSpace({ usageBytes: 100 * MIB, quotaBytes: quota, libraryBytes: 800 * MIB })
  assert.equal(status.level, 'amber')
  assert.equal(status.usedBytes, 800 * MIB)
  assert.equal(status.freeBytes, 200 * MIB)
  // The other way round: the browser's number wins when it is the larger.
  assert.equal(judgeSpace({ usageBytes: 950 * MIB, quotaBytes: quota, libraryBytes: 10 * MIB }).level, 'red')
  // No estimate at all but a count of its own: used is known, the room is not.
  const own = judgeSpace({ usageBytes: null, quotaBytes: null, libraryBytes: 41 * MIB })
  assert.deepEqual(own, { level: 'unknown', usedBytes: 41 * MIB, freeBytes: null, quotaBytes: null })
})

test('an estimate that is missing, zero, odd or not a number says nothing, never a warning', () => {
  assert.equal(judgeSpace({ usageBytes: null, quotaBytes: null }).level, 'unknown')
  assert.equal(judgeSpace({ usageBytes: 5 * GIB, quotaBytes: null }).level, 'unknown')
  assert.equal(judgeSpace({ usageBytes: 5 * GIB, quotaBytes: 0 }).level, 'unknown', 'a quota of 0 is a browser that does not say')
  assert.equal(judgeSpace({ usageBytes: null, quotaBytes: 5 * GIB }).level, 'unknown')
  assert.equal(judgeSpace({ usageBytes: Number.NaN, quotaBytes: 5 * GIB }).level, 'unknown')
  assert.equal(judgeSpace({ usageBytes: -1, quotaBytes: 5 * GIB }).level, 'unknown')
  assert.equal(judgeSpace({ usageBytes: 1, quotaBytes: Number.POSITIVE_INFINITY }).level, 'unknown')
})

test('readSpaceStatus: no navigator.storage, no estimate(), an estimate that throws or is partial: never a throw, never a false warning', async () => {
  assert.equal((await readSpaceStatus(10 * MIB, null)).level, 'unknown')
  assert.equal((await readSpaceStatus(10 * MIB, {})).level, 'unknown')
  assert.equal((await readSpaceStatus(null, { persist: async () => true })).level, 'unknown')
  const throwing = await readSpaceStatus(10 * MIB, { estimate: async () => { throw new DOMException('no', 'UnknownError') } })
  assert.deepEqual(throwing, { level: 'unknown', usedBytes: 10 * MIB, freeBytes: null, quotaBytes: null })
  // Half an answer (a quota with no usage) still uses the library's own count.
  const partial = await readSpaceStatus(900 * MIB, { estimate: async () => ({ quota: 1000 * MIB }) })
  assert.equal(partial.level, 'red')
  const none = await readSpaceStatus(null, { estimate: async () => ({}) })
  assert.equal(none.level, 'unknown')
})

test("the fake browser's estimate drives the status: its usage against its quota", async () => {
  const browser = createFakeBrowser()
  const storage = browser.navigator.storage as StorageManagerLike
  const parts = browser.navigator.parts.storage
  parts.quota = 1000 * MIB
  parts.usageOffset = 100 * MIB
  assert.equal((await readSpaceStatus(0, storage)).level, 'ok')
  parts.usageOffset = 760 * MIB
  assert.equal((await readSpaceStatus(0, storage)).level, 'amber')
  parts.usageOffset = 950 * MIB
  assert.equal((await readSpaceStatus(0, storage)).level, 'red')
  parts.failing = true
  assert.equal((await readSpaceStatus(0, storage)).level, 'unknown', 'a failing estimate is unknown')
})

test('a save would be judged short only when the room left is under its new bytes times 1.3 (advisory: nothing refuses on it)', async () => {
  const roomLeft = (free: number): StorageManagerLike => ({ estimate: async () => ({ usage: 1000 * MIB - free, quota: 1000 * MIB }) })
  const newBytes = 10 * MIB
  const need = Math.ceil(newBytes * SAVE_COST_FACTOR)
  assert.equal(SAVE_COST_FACTOR, 1.3)
  assert.deepEqual(await checkRoomForSave(newBytes, roomLeft(need)), { ok: true }, 'exactly enough is enough')
  assert.deepEqual(await checkRoomForSave(newBytes, roomLeft(need - 1)), { ok: false, needBytes: need, freeBytes: need - 1 })
  // 10 MB of new photos does not fit in 11 MB (it would if the factor were 1), but does in 14.
  assert.equal((await checkRoomForSave(newBytes, roomLeft(11 * MIB))).ok, false)
  assert.equal((await checkRoomForSave(newBytes, roomLeft(14 * MIB))).ok, true)
  // Usage above the quota is no room at all.
  assert.equal((await checkRoomForSave(1, { estimate: async () => ({ usage: 2000, quota: 1000 }) })).ok, false)
})

test('a save with nothing new to store is never refused, and does not even ask the browser', async () => {
  let asked = 0
  const storage: StorageManagerLike = { estimate: async () => { asked += 1; return { usage: 2000, quota: 1000 } } }
  for (const bytes of [0, -5, Number.NaN]) assert.deepEqual(await checkRoomForSave(bytes, storage), { ok: true })
  assert.equal(asked, 0)
})

test('a save is never refused for what cannot be known: no storage, no estimate(), one that throws, or leaves out a number', async () => {
  assert.deepEqual(await checkRoomForSave(MIB, null), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, {}), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, { persist: async () => true }), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => { throw new Error('boom') } }), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: () => { throw new Error('sync boom') } }), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => ({ quota: 1 }) }), { ok: true }, 'no usage')
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => ({ usage: 1 }) }), { ok: true }, 'no quota')
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => ({ usage: 1, quota: 0 }) }), { ok: true }, 'a quota of 0')
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => ({ usage: Number.NaN, quota: 5 }) }), { ok: true })
  assert.deepEqual(await checkRoomForSave(MIB, { estimate: async () => undefined as never }), { ok: true })
})

test('an estimate that never answers does not hold a save: it is let through after the timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hang: StorageManagerLike = { estimate: () => new Promise(() => {}) }
  const pending = checkRoomForSave(MIB, hang)
  let settled = false
  void pending.then(() => { settled = true })
  t.mock.timers.tick(ESTIMATE_TIMEOUT_MS - 1)
  await Promise.resolve()
  assert.equal(settled, false, 'still waiting just before the timeout')
  t.mock.timers.tick(1)
  assert.deepEqual(await pending, { ok: true })
})

test('nothing in storage-health refuses a save: the room check is advisory and the browser decides (5c review, M1)', () => {
  assert.equal('assertRoomForSave' in health, false)
  assert.equal(Object.keys(health).some((name) => /^assert/.test(name)), false)
})

test("the browser's answer to persist(): only \"denied\" brings the reminder forward", async () => {
  assert.equal(isPersistenceDenied('denied'), true)
  assert.equal(isPersistenceDenied('granted'), false)
  assert.equal(isPersistenceDenied('unsupported'), false, 'a browser with no way to ask is not a refusal')
  // Before any answer in this page, persisted() says: false is a refusal from an earlier visit, null is "cannot say".
  assert.equal(isPersistenceDenied(null, false), true)
  assert.equal(isPersistenceDenied(null, true), false)
  assert.equal(isPersistenceDenied(null, null), false)
  assert.equal(isPersistenceDenied(null), false)
  // An answer in this page wins over an older persisted().
  assert.equal(isPersistenceDenied('granted', false), false)
  // And the real functions give those answers.
  assert.equal(isPersistenceDenied(await requestPersistentStorage({ persisted: async () => false, persist: async () => false })), true)
  assert.equal(isPersistenceDenied(await requestPersistentStorage({ persist: async () => { throw new Error('SecurityError') } })), true)
  assert.equal(isPersistenceDenied(await requestPersistentStorage({ persisted: async () => true })), false)
  const browser = createFakeBrowser()
  const storage = browser.navigator.storage as StorageManagerLike
  assert.equal(isPersistenceDenied(await requestPersistentStorage(storage)), true, 'the fake browser refuses by default')
  browser.navigator.parts.storage.persistGranted = true
  assert.equal(isPersistenceDenied(await requestPersistentStorage(storage)), false)
})

// ---------------------------------------------------------------------------------------------------
// Dismissing

test('a dismissal lasts 7 days: hidden at 6 days 23 hours, back at 7 days', () => {
  const now = new Date('2026-06-14T12:00:00.000Z')
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
  const DAY = 86_400_000
  assert.equal(SNOOZE_DAYS, 7)
  assert.equal(isWithinSnooze(ago(0), now), true)
  assert.equal(isWithinSnooze(ago(7 * DAY - 60_000), now), true)
  assert.equal(isWithinSnooze(ago(7 * DAY), now), false)
  assert.equal(isWithinSnooze(null, now), false)
  assert.equal(isWithinSnooze('nonsense', now), false)
  // A time ahead of this device's clock is a wrong clock: it must not hide the line for good.
  assert.equal(isWithinSnooze(new Date(now.getTime() + DAY).toISOString(), now), false)
})

test('the low-room dismissal is kept per level: the same level stays quiet, a worse one comes back at once', () => {
  const now = new Date('2026-06-14T12:00:00.000Z')
  const storage = createMemoryStorage()
  assert.equal(readSpaceSnooze(storage, now), null)
  assert.deepEqual(writeSpaceSnooze('amber', now, storage), { level: 'amber', at: now.toISOString() })
  assert.equal(storage.data.get(SPACE_SNOOZE_STORAGE_KEY), `amber@${now.toISOString()}`)
  const amber = readSpaceSnooze(storage, now)
  assert.equal(isSpaceSnoozed('amber', amber, now), true)
  assert.equal(isSpaceSnoozed('red', amber, now), false, 'amber dismissed, now red: shown again')
  writeSpaceSnooze('red', now, storage)
  const red = readSpaceSnooze(storage, now)
  assert.equal(isSpaceSnoozed('red', red, now), true)
  assert.equal(isSpaceSnoozed('amber', red, now), true, 'red dismissed covers a drop to amber')
  assert.equal(isSpaceSnoozed('ok', red, now), false)
  assert.equal(isSpaceSnoozed('unknown', red, now), false)
  assert.equal(isSpaceSnoozed('amber', null, now), false)
  const later = new Date(now.getTime() + 7 * 86_400_000)
  assert.equal(isSpaceSnoozed('red', red, later), false, 'after 7 days it asks again')
  // Damaged or hostile values read as no dismissal, and throwing storage never throws.
  for (const bad of ['amber', 'amber@', 'blue@2026-06-14T12:00:00.000Z', 'red@yesterday', `red@${new Date(now.getTime() + 86_400_000).toISOString()}`, '']) {
    storage.data.set(SPACE_SNOOZE_STORAGE_KEY, bad)
    assert.equal(readSpaceSnooze(storage, now), null, JSON.stringify(bad))
  }
  const broken: KeyValueStorageLike = { getItem() { throw new Error('x') }, setItem() { throw new Error('x') }, removeItem() { throw new Error('x') } }
  assert.equal(readSpaceSnooze(broken, now), null)
  assert.equal(writeSpaceSnooze('red', now, broken), null)
  assert.equal(writeSpaceSnooze('red', now, null), null)
  assert.equal(writeSpaceSnooze('red', 'nonsense', storage), null)
})

// ---------------------------------------------------------------------------------------------------
// The backup reminder (docs/19, 3.13)

const NOW = new Date('2026-09-01T12:00:00.000Z')
const DAY_MS = 86_400_000
const daysBefore = (days: number, from: Date = NOW) => new Date(from.getTime() - days * DAY_MS).toISOString()

test('the reminder comes after 30 days, not 29, once the library has changed since the last backup', () => {
  assert.equal(REMINDER_DAYS, 30)
  const base = {
    now: NOW,
    memoirCount: 3,
    changedAt: daysBefore(1),
    lastBackupAt: daysBefore(29.9),
    lastAttemptAt: null,
    sinceAt: daysBefore(200),
    persistenceDenied: false,
  }
  assert.deepEqual(evaluateBackupReminder(base), { due: false })
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(30) }), { due: true, basis: 'backup', lastAt: daysBefore(30) })
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(31) }), { due: true, basis: 'backup', lastAt: daysBefore(31) })
})

test('the reminder comes after 14 days when the browser would not keep the library', () => {
  assert.equal(REMINDER_DAYS_NOT_PERSISTED, 14)
  const base = {
    now: NOW,
    memoirCount: 3,
    changedAt: daysBefore(1),
    lastBackupAt: daysBefore(13.9),
    lastAttemptAt: null,
    sinceAt: daysBefore(200),
    persistenceDenied: true,
  }
  assert.deepEqual(evaluateBackupReminder(base), { due: false })
  assert.equal(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(14) }).due, true)
  // Kept (not denied): the same 14 days is far too soon.
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(14), persistenceDenied: false }), { due: false })
})

test('no reminder when nothing changed since the last backup, even after a year', () => {
  const base = { now: NOW, memoirCount: 3, lastAttemptAt: null, sinceAt: daysBefore(400), persistenceDenied: false }
  const backedUp = daysBefore(365)
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: backedUp, changedAt: daysBefore(366) }), { due: false })
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: backedUp, changedAt: backedUp }), { due: false }, 'changed at the very moment of the backup is not changed since')
  assert.equal(evaluateBackupReminder({ ...base, lastBackupAt: backedUp, changedAt: new Date(Date.parse(backedUp) + 1).toISOString() }).due, true)
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: backedUp, changedAt: null }), { due: false })
})

test("a backup handed to a phone's share sheet counts: it restarts the clock and is worded as shared", () => {
  const base = { now: NOW, memoirCount: 3, changedAt: daysBefore(1), sinceAt: daysBefore(400), persistenceDenied: false }
  // Shared 12 days ago, never saved: not yet.
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: null, lastAttemptAt: daysBefore(12) }), { due: false })
  // Shared 31 days ago: due, and it is the share that is named.
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: null, lastAttemptAt: daysBefore(31) }), { due: true, basis: 'share', lastAt: daysBefore(31) })
  // A saved backup 40 days ago and a share 31 days ago: the share is the later one.
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(40), lastAttemptAt: daysBefore(31) }), { due: true, basis: 'share', lastAt: daysBefore(31) })
  // The other way round, the saved backup is the later one.
  assert.deepEqual(evaluateBackupReminder({ ...base, lastBackupAt: daysBefore(31), lastAttemptAt: daysBefore(40) }), { due: true, basis: 'backup', lastAt: daysBefore(31) })
  // A share is not a backup (the person may have cancelled it), so an edit that came before the share still counts as "changed since":
  // with no saved backup the library always counts as changed, and the share does not hide it.
  assert.deepEqual(
    evaluateBackupReminder({ ...base, changedAt: daysBefore(50), lastBackupAt: null, lastAttemptAt: daysBefore(31) }),
    { due: true, basis: 'share', lastAt: daysBefore(31) },
  )
  // Even a library untouched since long before its first sight is reminded: nothing was ever saved as a backup.
  assert.deepEqual(
    evaluateBackupReminder({ ...base, changedAt: daysBefore(500), lastBackupAt: null, lastAttemptAt: daysBefore(31) }),
    { due: true, basis: 'share', lastAt: daysBefore(31) },
  )
  // With a saved backup, the change is measured from that backup, not from the later share: edited after the backup, shared, never edited again.
  assert.deepEqual(
    evaluateBackupReminder({ ...base, changedAt: daysBefore(35), lastBackupAt: daysBefore(40), lastAttemptAt: daysBefore(31) }),
    { due: true, basis: 'share', lastAt: daysBefore(31) },
  )
  // Not edited since the saved backup: quiet, whatever the share.
  assert.deepEqual(evaluateBackupReminder({ ...base, changedAt: daysBefore(45), lastBackupAt: daysBefore(40), lastAttemptAt: daysBefore(31) }), { due: false })
})

test('a share that was cancelled does not silence a library that has never been backed up and is not edited again', () => {
  // First seen 60 days ago, last edited 50 days ago, shared 20 days ago (and the person cancelled it in the sheet). Nothing was saved.
  const base = { memoirCount: 2, changedAt: daysBefore(50), sinceAt: daysBefore(60), lastBackupAt: null, lastAttemptAt: daysBefore(20), persistenceDenied: false }
  assert.equal(evaluateBackupReminder({ ...base, now: NOW }).due, true, 'asks again 14 days after the share')
  assert.equal(evaluateBackupReminder({ ...base, now: new Date(NOW.getTime() - 7 * DAY_MS) }).due, false, 'but not before those 14 days')
})

test('with no backup at all the clock starts when this device first saw a library with memoirs, never before', () => {
  const base = { now: NOW, memoirCount: 3, changedAt: daysBefore(1), lastBackupAt: null, lastAttemptAt: null, persistenceDenied: false }
  // Nothing to count from: no reminder rather than a guess (a library of a day must not be told it is overdue).
  assert.deepEqual(evaluateBackupReminder({ ...base, sinceAt: null }), { due: false })
  assert.deepEqual(evaluateBackupReminder({ ...base, sinceAt: daysBefore(29) }), { due: false })
  assert.deepEqual(evaluateBackupReminder({ ...base, sinceAt: daysBefore(30) }), { due: true, basis: 'never', lastAt: null })
  // An unreadable time is no time.
  assert.deepEqual(evaluateBackupReminder({ ...base, sinceAt: 'yesterday' }), { due: false })
  // The count is from the latest of the three: an old first sight does not hurry a recent backup.
  assert.deepEqual(evaluateBackupReminder({ ...base, sinceAt: daysBefore(400), lastBackupAt: daysBefore(2), changedAt: daysBefore(1) }), { due: false })
})

test('no reminder for an empty library', () => {
  const base = { now: NOW, changedAt: daysBefore(1), lastBackupAt: daysBefore(100), lastAttemptAt: null, sinceAt: daysBefore(200), persistenceDenied: false }
  assert.deepEqual(evaluateBackupReminder({ ...base, memoirCount: 0 }), { due: false })
  assert.equal(evaluateBackupReminder({ ...base, memoirCount: 1 }).due, true)
})

test('the stored times are read back only when they are real, and a wrong clock reads as none', () => {
  const storage = createMemoryStorage()
  assert.equal(readLastBackupAttemptAt(storage, NOW), null)
  assert.equal(writeLastBackupAttemptAt(daysBefore(2), storage), daysBefore(2))
  assert.equal(storage.data.get(LAST_BACKUP_ATTEMPT_STORAGE_KEY), daysBefore(2))
  assert.equal(readLastBackupAttemptAt(storage, NOW), daysBefore(2))
  storage.data.set(LAST_BACKUP_ATTEMPT_STORAGE_KEY, new Date(NOW.getTime() + 30 * DAY_MS).toISOString())
  assert.equal(readLastBackupAttemptAt(storage, NOW), null, 'a time a month ahead is not trusted')
  storage.data.set(LAST_BACKUP_ATTEMPT_STORAGE_KEY, 'soon')
  assert.equal(readLastBackupAttemptAt(storage, NOW), null)
  assert.equal(writeLastBackupAttemptAt('nonsense', storage), null)
  assert.equal(readLastBackupAttemptAt(null, NOW), null)
  assert.equal(writeLastBackupAttemptAt(NOW, null), null)
  // The attempt does not touch the backup time, and the other way round.
  const other = createMemoryStorage()
  writeLastBackupAttemptAt(NOW, other)
  assert.equal(readLastBackupAt(other, NOW), null)
  writeLastBackupAt(NOW, other)
  assert.deepEqual([...other.data.keys()].sort(), [LAST_BACKUP_ATTEMPT_STORAGE_KEY, LAST_BACKUP_STORAGE_KEY].sort())
})

test('the first sight of a library is kept once, read back, replaced when unreadable, and forgotten by Delete all', () => {
  const storage = createMemoryStorage()
  assert.equal(readReminderSince(storage, NOW), null)
  assert.equal(ensureReminderSince(daysBefore(40), storage), daysBefore(40))
  // A second call, later, does not move it.
  assert.equal(ensureReminderSince(NOW, storage), daysBefore(40))
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), daysBefore(40))
  assert.equal(readReminderSince(storage, NOW), daysBefore(40))
  // Unreadable: replaced.
  storage.data.set(REMINDER_SINCE_STORAGE_KEY, 'garbage')
  assert.equal(ensureReminderSince(NOW, storage), NOW.toISOString())
  // Forgotten, so the next library counts from its own first sight.
  assert.equal(clearReminderSince(storage), true)
  assert.equal(readReminderSince(storage, NOW), null)
  assert.equal(ensureReminderSince(daysBefore(1), storage), daysBefore(1))
  // No localStorage: nothing is kept and nothing throws, so the reminder has no time to count from.
  assert.equal(ensureReminderSince(NOW, null), null)
  assert.equal(clearReminderSince(null), false)
  const refusing: KeyValueStorageLike = { getItem: () => null, setItem() { throw new DOMException('full', 'QuotaExceededError') }, removeItem() {} }
  assert.equal(ensureReminderSince(NOW, refusing), null)
})

test('when the library last changed is the latest memoir edit, whatever order they come in', () => {
  assert.equal(latestChange([]), null)
  assert.equal(latestChange([{ updatedAt: '2026-05-01T10:00:00.000Z' }, { updatedAt: '2026-07-01T10:00:00.000Z' }, { updatedAt: '2026-06-01T10:00:00.000Z' }]), '2026-07-01T10:00:00.000Z')
  assert.equal(latestChange([{ updatedAt: 'not a date' }, { updatedAt: '2026-06-01T10:00:00.000Z' }]), '2026-06-01T10:00:00.000Z')
  assert.equal(latestChange([{ updatedAt: 'nonsense' }]), null)
})

test('a fake clock moves the reminder from quiet to due to snoozed to due again, and a backup ends it', () => {
  // The whole life of the reminder on one library, one day at a time. Nothing here reads the real clock.
  const start = new Date('2026-01-01T09:00:00.000Z')
  const at = (day: number) => new Date(start.getTime() + day * DAY_MS)
  const storage = createMemoryStorage()
  const memoirs = [{ updatedAt: at(3).toISOString() }]
  let snoozedAt: string | null = null
  const state = (day: number) => {
    const now = at(day)
    const reminder = evaluateBackupReminder({
      now,
      memoirCount: memoirs.length,
      changedAt: latestChange(memoirs),
      lastBackupAt: readLastBackupAt(storage, now),
      lastAttemptAt: readLastBackupAttemptAt(storage, now),
      sinceAt: readReminderSince(storage, now),
      persistenceDenied: false,
    })
    return { due: reminder.due, shown: reminder.due && !isWithinSnooze(snoozedAt, now) }
  }
  ensureReminderSince(at(0), storage)
  assert.deepEqual(state(10), { due: false, shown: false })
  assert.deepEqual(state(29), { due: false, shown: false })
  assert.deepEqual(state(30), { due: true, shown: true }, 'day 30 after the first sight')
  snoozedAt = at(30).toISOString() // Not now
  assert.deepEqual(state(30), { due: true, shown: false })
  assert.deepEqual(state(36), { due: true, shown: false }, 'six days later it is still quiet')
  assert.deepEqual(state(37), { due: true, shown: true }, 'seven days later it asks once more')
  // A phone shares a backup on day 37: the clock restarts and the chip goes.
  writeLastBackupAttemptAt(at(37), storage)
  snoozedAt = at(37).toISOString()
  assert.deepEqual(state(40), { due: false, shown: false })
  // The share holds the reminder off for 14 days (it may have been cancelled in the sheet). Nothing was edited after it, but the library was
  // never saved as a backup, so it asks again on day 51 rather than never.
  assert.equal(state(50).due, false)
  assert.deepEqual(state(51), { due: true, shown: true })
  // A saved backup on day 70 ends it again.
  writeLastBackupAt(at(70), storage)
  assert.deepEqual(state(71), { due: false, shown: false })
})

test('the default clock is the real one: a mocked Date moves the reminder without passing now', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-01T00:00:00.000Z') })
  const input = { memoirCount: 1, changedAt: '2026-02-20T00:00:00.000Z', lastBackupAt: '2026-02-01T00:00:00.000Z', lastAttemptAt: null, sinceAt: null, persistenceDenied: false }
  assert.equal(evaluateBackupReminder(input).due, false, '28 days')
  t.mock.timers.tick(3 * DAY_MS)
  assert.equal(evaluateBackupReminder(input).due, true, '31 days')
})

test('which bar the Library shows: low room, then a large library, then the reminder, never two, never for an empty library', () => {
  const quiet = { memoirCount: 5, space: 'ok' as const, spaceSnoozed: false, largeLibrary: false, reminderDue: false, reminderSnoozed: false }
  assert.equal(pickLibraryBar(quiet), null)
  assert.equal(pickLibraryBar({ ...quiet, reminderDue: true }), 'reminder')
  assert.equal(pickLibraryBar({ ...quiet, reminderDue: true, reminderSnoozed: true }), null)
  assert.equal(pickLibraryBar({ ...quiet, largeLibrary: true, reminderDue: true }), 'large')
  assert.equal(pickLibraryBar({ ...quiet, space: 'amber', largeLibrary: true, reminderDue: true }), 'space-amber')
  assert.equal(pickLibraryBar({ ...quiet, space: 'red', largeLibrary: true, reminderDue: true }), 'space-red')
  // A dismissed low-room line lets the next one through, rather than silence.
  assert.equal(pickLibraryBar({ ...quiet, space: 'red', spaceSnoozed: true, reminderDue: true }), 'reminder')
  assert.equal(pickLibraryBar({ ...quiet, space: 'red', spaceSnoozed: true }), null)
  assert.equal(pickLibraryBar({ ...quiet, space: 'unknown', reminderDue: false }), null)
  // Switched off in Settings: no reminder and no suggestion, but low room still says that saving may stop working.
  assert.equal(pickLibraryBar({ ...quiet, remindersOff: true, largeLibrary: true, reminderDue: true }), null)
  assert.equal(pickLibraryBar({ ...quiet, remindersOff: true, space: 'red', reminderDue: true }), 'space-red')
  // Nothing to back up: nothing is shown, however full the device.
  assert.equal(pickLibraryBar({ ...quiet, memoirCount: 0, space: 'red', largeLibrary: true, reminderDue: true }), null)
})

test('the shared line stands beside "Last backed up", never in place of it, and only when the share is the later one', () => {
  const now = NOW
  assert.equal(describeSharedStatus(null, null, now), null)
  assert.equal(describeSharedStatus(daysBefore(3), null, now), null)
  assert.equal(describeSharedStatus(null, daysBefore(12), now), 'You last shared a backup 12 days ago')
  assert.equal(describeSharedStatus(daysBefore(3), daysBefore(12), now), null, 'an older share adds nothing')
  assert.equal(describeSharedStatus(daysBefore(12), daysBefore(3), now), 'You last shared a backup 3 days ago')
  assert.equal(describeSharedStatus(null, 'garbage', now), null)
  assert.equal(formatLastBackup(daysBefore(12), now), 'Last backed up 12 days ago', 'the real backup time is always the first line')
  assert.equal(formatLastShared(daysBefore(12), now), 'You last shared a backup 12 days ago')
  assert.equal(formatLastShared(null, now), null)
  // One phrase for all of them.
  assert.equal(agoPhrase(daysBefore(95), now), '3 months ago')
  assert.equal(formatLastBackup(daysBefore(95), now), `Last backed up ${agoPhrase(daysBefore(95), now)}`)
  assert.equal(agoPhrase('nonsense', now), null)
})

// ---------------------------------------------------------------------------------------------------
// What the screens are told

const QUIET = {
  view: 'archive',
  archiveReady: true,
  saveProblem: false,
  memoirCount: 3,
  changedAt: daysBefore(1),
  lastBackupAt: daysBefore(40),
  lastAttemptAt: null,
  sinceAt: daysBefore(300),
  persistenceDenied: false,
  space: 'ok' as const,
  spaceSnooze: null,
  backupSnoozedAt: null,
  largeLibrary: false,
  now: NOW,
}

test('the Library shows the reminder only on the Library, once it is ready, and not over a failed save', () => {
  assert.equal(planStorageUi(QUIET).bar, 'reminder')
  assert.equal(planStorageUi({ ...QUIET, view: 'settings' }).bar, null)
  assert.equal(planStorageUi({ ...QUIET, view: 'reader' }).bar, null)
  assert.equal(planStorageUi({ ...QUIET, view: 'editor' }).bar, null)
  assert.equal(planStorageUi({ ...QUIET, archiveReady: false }).bar, null)
  assert.equal(planStorageUi({ ...QUIET, saveProblem: true }).bar, null, 'a failed save is the one bar')
  assert.equal(planStorageUi({ ...QUIET, memoirCount: 0 }).bar, null)
})

test('a dismissal on the Library hides the bar for 7 days, and Settings keeps its line all the same', () => {
  const dismissed = { ...QUIET, backupSnoozedAt: daysBefore(2) }
  const plan = planStorageUi(dismissed)
  assert.equal(plan.bar, null)
  assert.equal(plan.reminder.due, true, 'it is still due: Settings says so, being a status and not a prompt')
  assert.equal(planStorageUi({ ...QUIET, backupSnoozedAt: daysBefore(7) }).bar, 'reminder', 'seven days on it asks once more')
  // A dismissal that is in the future is a wrong clock: it hides nothing.
  assert.equal(planStorageUi({ ...QUIET, backupSnoozedAt: new Date(NOW.getTime() + 5 * DAY_MS).toISOString() }).bar, 'reminder')
})

test('low room beats the reminder, a dismissed amber stays quiet but red breaks through, and Settings always has the level', () => {
  assert.deepEqual(
    (({ bar, spaceLevel }) => ({ bar, spaceLevel }))(planStorageUi({ ...QUIET, space: 'amber' })),
    { bar: 'space-amber', spaceLevel: 'amber' },
  )
  const amberDismissed = { ...QUIET, space: 'amber' as const, spaceSnooze: { level: 'amber' as const, at: daysBefore(1) } }
  const quietAmber = planStorageUi(amberDismissed)
  assert.equal(quietAmber.bar, 'reminder', 'the dismissed low-room line makes way for the reminder, not for a second bar')
  assert.equal(quietAmber.spaceLevel, 'amber', 'Settings still says it')
  assert.equal(planStorageUi({ ...amberDismissed, space: 'red' }).bar, 'space-red')
  assert.equal(planStorageUi({ ...QUIET, space: 'unknown' }).spaceLevel, null)
  assert.equal(planStorageUi({ ...QUIET, space: 'ok' }).spaceLevel, null)
  assert.equal(planStorageUi({ ...QUIET, space: 'red', memoirCount: 0 }).spaceLevel, null, 'an empty library has nothing to protect')
})

test('refusing to persist brings the reminder to Settings and the Library after 14 days, not 30', () => {
  const at20 = { ...QUIET, lastBackupAt: daysBefore(20), sinceAt: daysBefore(300) }
  assert.equal(planStorageUi(at20).bar, null)
  assert.equal(planStorageUi({ ...at20, persistenceDenied: true }).bar, 'reminder')
  assert.equal(planStorageUi({ ...at20, persistenceDenied: true }).reminder.due, true)
})

test('a backup handed to a share sheet holds the reminder off for 14 days, not 30; a saved backup for 30 (14 when not persisted)', () => {
  const base: { memoirCount: number; changedAt: string; sinceAt: string; persistenceDenied: boolean; lastBackupAt: string | null; lastAttemptAt: string | null } = { memoirCount: 3, changedAt: daysBefore(1), sinceAt: daysBefore(200), persistenceDenied: false, lastBackupAt: null, lastAttemptAt: null }
  const due = (input: Partial<typeof base>, days: number) => evaluateBackupReminder({ ...base, ...input, now: new Date(NOW.getTime() + days * DAY_MS) }).due
  const sharedAt = NOW.toISOString()
  const changed = { changedAt: new Date(NOW.getTime() + 1000).toISOString() }
  assert.equal(due({ lastAttemptAt: sharedAt, ...changed }, 13), false)
  assert.equal(due({ lastAttemptAt: sharedAt, ...changed }, 14), true, 'a share counts 14 days')
  assert.equal(due({ lastBackupAt: sharedAt, ...changed }, 29), false)
  assert.equal(due({ lastBackupAt: sharedAt, ...changed }, 30), true, 'a saved backup counts 30 days')
  // When the browser does not keep the library both are 14.
  assert.equal(due({ lastAttemptAt: sharedAt, persistenceDenied: true, ...changed }, 13), false)
  assert.equal(due({ lastAttemptAt: sharedAt, persistenceDenied: true, ...changed }, 14), true)
  assert.equal(due({ lastBackupAt: sharedAt, persistenceDenied: true, ...changed }, 14), true)
  // A saved backup of 20 days ago and a share of 2 days ago: the later quiet time stands (the share's 14 days end on day 12, the backup's 30 on day 10).
  const mixed = { lastBackupAt: daysBefore(20), lastAttemptAt: daysBefore(2), changedAt: new Date(NOW.getTime() - 1000).toISOString() }
  assert.equal(due(mixed, 0), false)
  assert.equal(due(mixed, 11), false)
  assert.equal(due(mixed, 12), true)
  // The basis is still "share", so the line says so.
  const reminder = evaluateBackupReminder({ ...base, ...changed, lastAttemptAt: sharedAt, now: new Date(NOW.getTime() + 14 * DAY_MS) })
  assert.equal(reminder.due && reminder.basis, 'share')
})

test('a memoir with a time in the future is a change of now, not of that day, and does not stay newer than every backup', () => {
  const now = new Date('2026-06-01T12:00:00.000Z')
  const future = '2030-01-01T00:00:00.000Z'
  assert.equal(latestChange([{ updatedAt: '2026-05-01T00:00:00.000Z' }, { updatedAt: future }], now), now.toISOString())
  assert.equal(latestChange([{ updatedAt: future }], now), now.toISOString())
  // A few minutes ahead is only skew and is kept as written.
  const skew = '2026-06-01T12:03:00.000Z'
  assert.equal(latestChange([{ updatedAt: skew }], now), skew)
  assert.equal(latestChange([{ updatedAt: '2026-05-01T00:00:00.000Z' }], now), '2026-05-01T00:00:00.000Z')
  assert.equal(latestChange([], now), null)
  // So a backup made after that moment ends the reminder: the future date does not hold it open for ever.
  const changedAt = latestChange([{ updatedAt: future }], now)
  const later = new Date(now.getTime() + 40 * DAY_MS)
  const backupAt = new Date(now.getTime() + 1000).toISOString()
  const due = (lastBackupAt: string | null) => evaluateBackupReminder({ now: later, memoirCount: 1, changedAt, lastBackupAt, lastAttemptAt: null, sinceAt: now.toISOString(), persistenceDenied: false }).due
  assert.equal(due(null), true)
  assert.equal(due(backupAt), false)
})

test('the read of persistence and room waits at most 2 s on each question, both asked at once, and never throws', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const never = () => new Promise<never>(() => {})
  const hung: StorageManagerLike = { persisted: never, estimate: never }
  let settled = false
  const health = readStorageHealth(hung)
  void health.then(() => { settled = true })
  t.mock.timers.tick(ESTIMATE_TIMEOUT_MS - 1)
  await Promise.resolve()
  assert.equal(settled, false, 'still waiting just before the timeout')
  t.mock.timers.tick(1)
  assert.deepEqual(await health, { supported: true, persisted: null, usageBytes: null, quotaBytes: null }, 'one 2 s wait for both questions, not two')

  // The room read on a browser that hangs says "unknown", after the same wait.
  const status = readSpaceStatus(10 * MIB, hung)
  t.mock.timers.tick(ESTIMATE_TIMEOUT_MS)
  assert.equal((await status).level, 'unknown')

  // Only one of the two hangs: the other answer is kept.
  const half = readStorageHealth({ persisted: async () => false, estimate: never })
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(ESTIMATE_TIMEOUT_MS)
  assert.deepEqual(await half, { supported: true, persisted: false, usageBytes: null, quotaBytes: null })

  // A different wait can be asked for.
  const short = readStorageHealth(hung, 50)
  t.mock.timers.tick(49)
  await Promise.resolve()
  t.mock.timers.tick(1)
  assert.equal((await short).persisted, null)
  const shortStatus = readSpaceStatus(10 * MIB, hung, 50)
  t.mock.timers.tick(50)
  assert.equal((await shortStatus).level, 'unknown', 'the room read passes its wait on')
})

test('a browser that answers at once is not waited for, and one that throws, even before it returns a promise, is "cannot tell"', async () => {
  const quick = await readStorageHealth({ persisted: async () => true, estimate: async () => ({ usage: 5, quota: 10 }) })
  assert.deepEqual(quick, { supported: true, persisted: true, usageBytes: 5, quotaBytes: 10 })
  const throws = await readStorageHealth({
    persisted: () => { throw new Error('sync boom') },
    estimate: () => { throw new Error('sync boom') },
  })
  assert.deepEqual(throws, { supported: true, persisted: null, usageBytes: null, quotaBytes: null })
  assert.equal((await readSpaceStatus(1, { estimate: () => { throw new Error('boom') } })).level, 'unknown')
  assert.deepEqual(await readStorageHealth(null), { supported: false, persisted: null, usageBytes: null, quotaBytes: null })
  // A value that is not a boolean is not an answer.
  assert.equal((await readStorageHealth({ persisted: (async () => 'yes') as never })).persisted, null)
})

test('a never-backed-up library that is untouched since its first sight, shares once, is reminded 14 days later and not before', () => {
  const sharedAt = new Date('2026-03-01T10:00:00.000Z')
  const at = (days: number) => new Date(sharedAt.getTime() + days * DAY_MS)
  // First seen and last edited 40 days before the share; nothing saved as a backup, one share (cancelled or not: the app cannot tell).
  const library = {
    memoirCount: 3,
    changedAt: new Date(sharedAt.getTime() - 40 * DAY_MS).toISOString(),
    sinceAt: new Date(sharedAt.getTime() - 40 * DAY_MS).toISOString(),
    lastBackupAt: null,
    lastAttemptAt: sharedAt.toISOString(),
    persistenceDenied: false,
  }
  for (const days of [0, 1, 7, 13]) assert.equal(evaluateBackupReminder({ ...library, now: at(days) }).due, false, `day ${days}: not yet`)
  assert.deepEqual(evaluateBackupReminder({ ...library, now: at(14) }), { due: true, basis: 'share', lastAt: sharedAt.toISOString() })
  assert.equal(evaluateBackupReminder({ ...library, now: at(200) }).due, true, 'and it does not go away on its own')
  // Once a backup is saved, changes are measured from it: untouched since, the reminder is over.
  assert.equal(evaluateBackupReminder({ ...library, lastBackupAt: at(15).toISOString(), now: at(60) }).due, false)
})
