import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LIBRARY_HEADING_ID,
  applyBackupOutcome,
  askBrowserToKeepLibrary,
  dismissBar,
  focusIsInside,
  forgetReminderSinceAfterDeleteAll,
  makeAttemptRecorder,
  moveFocusOutOfBar,
  planStorageUiFromStore,
  readPersistenceOnLaunch,
  refreshSpaceStatus,
  restoreFocusAfterBarCleared,
  syncReminderSince,
} from './storage-effects.ts'
import {
  BACKUP_SNOOZE_STORAGE_KEY,
  LAST_BACKUP_ATTEMPT_STORAGE_KEY,
  REMINDER_SINCE_STORAGE_KEY,
  SPACE_SNOOZE_STORAGE_KEY,
  type KeyValueStorageLike,
  type SpaceSnooze,
  type SpaceStatus,
  type StorageManagerLike,
} from './storage-health.ts'

/*
 * The effects of 5c as `App.tsx` uses them: storage, clock and setters are fakes, so each effect is seen to happen, or not to happen.
 * (5c review, M2: these replace string matches on the source, which a harmless rename broke and a behaviour change did not.)
 */

const DAY = 24 * 60 * 60 * 1000
const MIB = 1024 * 1024
const NOW = new Date('2026-09-01T12:00:00.000Z')
const daysBefore = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString()

function memoryStorage(options: { refuse?: boolean } = {}): KeyValueStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>()
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      if (options.refuse) throw new DOMException('Full', 'QuotaExceededError')
      data.set(key, value)
    },
    removeItem: (key) => {
      data.delete(key)
    },
  }
}

const CLEAN = { archiveCountUnknown: false, damagedCount: 0, loadFailed: false, deleteAllPending: false, readOnly: false }

function recorder<T>() {
  const calls: T[] = []
  return { calls, set: (value: T) => { calls.push(value) } }
}

test('on launch, a browser that says "not persisted" is taken as not keeping the library, and "persisted" and "cannot say" are not', async () => {
  for (const [manager, expected] of [
    [{ persisted: async () => false }, true],
    [{ persisted: async () => true }, false],
    [{ persisted: async () => { throw new Error('no') } }, false],
    [{}, false],
    [null, false],
  ] as Array<[StorageManagerLike | null, boolean]>) {
    const seen = recorder<boolean>()
    await readPersistenceOnLaunch({ manager, setDenied: seen.set })
    assert.deepEqual(seen.calls, [expected])
  }
})

test('an answer that comes after the screen moved on is dropped', async () => {
  const seen = recorder<boolean>()
  await readPersistenceOnLaunch({ manager: { persisted: async () => false }, isCancelled: () => true, setDenied: seen.set })
  assert.deepEqual(seen.calls, [])
})

test('asking the browser to keep the library: no is kept as denied, yes and "cannot ask" are not', async () => {
  const denied = recorder<boolean>()
  await askBrowserToKeepLibrary({ manager: { persisted: async () => false, persist: async () => false }, setDenied: denied.set })
  assert.deepEqual(denied.calls, [true])
  const granted = recorder<boolean>()
  await askBrowserToKeepLibrary({ manager: { persisted: async () => false, persist: async () => true }, setDenied: granted.set })
  assert.deepEqual(granted.calls, [false])
  const unsupported = recorder<boolean>()
  await askBrowserToKeepLibrary({ manager: null, setDenied: unsupported.set })
  assert.deepEqual(unsupported.calls, [false])
})

test('the first sight of a library with one memoir is kept, once, and not moved by later looks', () => {
  const storage = memoryStorage()
  assert.equal(syncReminderSince({ archiveReady: false, memoirCount: 3, ...CLEAN, storage, now: NOW }), 'none', 'nothing before the library is loaded')
  assert.equal(storage.data.size, 0)

  assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 1, ...CLEAN, storage, now: NOW }), 'started', 'one memoir is enough')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString())

  const later = new Date(NOW.getTime() + 9 * DAY)
  assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 40, ...CLEAN, storage, now: later }), 'kept')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString(), 'the first time stands')
})

test('a library seen empty forgets the first sight, so the next library counts from its own start (older build Delete all, last memoir removed)', () => {
  const storage = memoryStorage()
  syncReminderSince({ archiveReady: true, memoirCount: 5, ...CLEAN, storage, now: new Date(daysBefore(60)) })
  assert.ok(storage.data.has(REMINDER_SINCE_STORAGE_KEY))

  assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 0, ...CLEAN, storage, now: NOW }), 'cleared')
  assert.equal(storage.data.has(REMINDER_SINCE_STORAGE_KEY), false)

  // A memoir is made afterwards: the count starts now, not 60 days ago.
  assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 1, ...CLEAN, storage, now: NOW }), 'started')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString())
})

test('an empty list that may not be the truth forgets nothing: load failed, size unknown, damaged records, Delete all pending, read-only', () => {
  for (const doubt of [
    { archiveCountUnknown: true },
    { damagedCount: 2 },
    { loadFailed: true },
    { deleteAllPending: true },
    { readOnly: true },
  ]) {
    const storage = memoryStorage()
    syncReminderSince({ archiveReady: true, memoirCount: 5, ...CLEAN, storage, now: new Date(daysBefore(60)) })
    const kept = storage.data.get(REMINDER_SINCE_STORAGE_KEY)
    assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 0, ...CLEAN, ...doubt, storage, now: NOW }), 'none', JSON.stringify(doubt))
    assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), kept, JSON.stringify(doubt))
    // With the doubt gone, the same empty list does forget it.
    assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 0, ...CLEAN, storage, now: NOW }), 'cleared')
  }
  // And before the library is ready, an empty list says nothing at all.
  const storage = memoryStorage()
  syncReminderSince({ archiveReady: true, memoirCount: 5, ...CLEAN, storage, now: new Date(daysBefore(60)) })
  assert.equal(syncReminderSince({ archiveReady: false, memoirCount: 0, ...CLEAN, storage, now: NOW }), 'none')
  assert.ok(storage.data.has(REMINDER_SINCE_STORAGE_KEY))
  // Memoirs with a doubt about the count still count as a library seen.
  assert.equal(syncReminderSince({ archiveReady: true, memoirCount: 2, ...CLEAN, damagedCount: 1, storage, now: NOW }), 'kept')
})

test('Delete all in this tab forgets the first sight', () => {
  const storage = memoryStorage()
  syncReminderSince({ archiveReady: true, memoirCount: 2, ...CLEAN, storage, now: NOW })
  forgetReminderSinceAfterDeleteAll(storage)
  assert.equal(storage.data.has(REMINDER_SINCE_STORAGE_KEY), false)
})

test('a share-sheet backup is kept as an attempt time under its own key, and the backup time is not touched', () => {
  const storage = memoryStorage()
  const record = makeAttemptRecorder(storage)
  assert.equal(record(NOW), NOW.toISOString())
  assert.equal(storage.data.get(LAST_BACKUP_ATTEMPT_STORAGE_KEY), NOW.toISOString())
  assert.deepEqual([...storage.data.keys()], [LAST_BACKUP_ATTEMPT_STORAGE_KEY])
})

test('after a backup the screen takes the times that were kept, and the backup bars rest for 7 days', () => {
  function run(outcome: Parameters<typeof applyBackupOutcome>[0], storage = memoryStorage()) {
    const backup = recorder<string>()
    const attempt = recorder<string>()
    const snooze = recorder<string>()
    applyBackupOutcome(outcome, { setLastBackupAt: backup.set, setLastAttemptAt: attempt.set, setBackupSnoozedAt: snooze.set }, { storage, now: NOW })
    return { backup: backup.calls, attempt: attempt.calls, snooze: snooze.calls, storage }
  }

  const shared = run({ ok: true, recordedAt: null, attemptedAt: daysBefore(0) })
  assert.deepEqual(shared.backup, [], 'a share sheet makes no backup time')
  assert.deepEqual(shared.attempt, [daysBefore(0)])
  assert.deepEqual(shared.snooze, [NOW.toISOString()])
  assert.equal(shared.storage.data.get(BACKUP_SNOOZE_STORAGE_KEY), NOW.toISOString())

  const saved = run({ ok: true, recordedAt: NOW.toISOString() })
  assert.deepEqual(saved.backup, [NOW.toISOString()])
  assert.deepEqual(saved.attempt, [], 'a download is not an attempt')
  assert.equal(saved.snooze.length, 1)

  const failed = run({ ok: false, recordedAt: NOW.toISOString(), attemptedAt: NOW.toISOString() })
  assert.deepEqual([failed.backup, failed.attempt, failed.snooze], [[], [], []], 'a backup that failed changes nothing')
  assert.equal(failed.storage.data.size, 0)

  // Storage that refuses the snooze: the bars still rest for this visit.
  const refused = run({ ok: true, recordedAt: NOW.toISOString() }, memoryStorage({ refuse: true }))
  assert.deepEqual(refused.snooze, [NOW.toISOString()])
})

test('"Not now" on low room keeps its level for 7 days, and on the other bars uses the shared dismissal', () => {
  function run(bar: Parameters<typeof dismissBar>[0], storage = memoryStorage()) {
    const space = recorder<SpaceSnooze>()
    const backup = recorder<string>()
    dismissBar(bar, { setSpaceSnooze: space.set, setBackupSnoozedAt: backup.set }, { storage, now: NOW })
    return { space: space.calls, backup: backup.calls, storage }
  }
  const amber = run('space-amber')
  assert.deepEqual(amber.space, [{ level: 'amber', at: NOW.toISOString() }])
  assert.deepEqual(amber.backup, [])
  assert.equal(amber.storage.data.get(SPACE_SNOOZE_STORAGE_KEY), `amber@${NOW.toISOString()}`)
  assert.equal(amber.storage.data.has(BACKUP_SNOOZE_STORAGE_KEY), false, 'low room does not silence the reminder')

  const red = run('space-red')
  assert.deepEqual(red.space, [{ level: 'red', at: NOW.toISOString() }])
  assert.equal(red.storage.data.get(SPACE_SNOOZE_STORAGE_KEY), `red@${NOW.toISOString()}`)

  for (const bar of ['large', 'reminder'] as const) {
    const other = run(bar)
    assert.deepEqual(other.space, [])
    assert.deepEqual(other.backup, [NOW.toISOString()])
    assert.equal(other.storage.data.get(BACKUP_SNOOZE_STORAGE_KEY), NOW.toISOString())
    assert.equal(other.storage.data.has(SPACE_SNOOZE_STORAGE_KEY), false)
  }

  // Storage that refuses: hidden for this visit, at the same level.
  const refused = run('space-red', memoryStorage({ refuse: true }))
  assert.deepEqual(refused.space, [{ level: 'red', at: NOW.toISOString() }])
})

test('the room left is read and handed to the screen; an answer that came late, or a browser that cannot say, is handled', async () => {
  const full: StorageManagerLike = { estimate: async () => ({ usage: 960 * MIB, quota: 1000 * MIB }) }
  const seen = recorder<SpaceStatus>()
  await refreshSpaceStatus({ libraryBytes: 10 * MIB, manager: full, setSpaceStatus: seen.set })
  assert.equal(seen.calls.length, 1)
  assert.equal(seen.calls[0].level, 'red')

  const late = recorder<SpaceStatus>()
  await refreshSpaceStatus({ libraryBytes: 10 * MIB, manager: full, isCancelled: () => true, setSpaceStatus: late.set })
  assert.deepEqual(late.calls, [])

  const broken = recorder<SpaceStatus>()
  await refreshSpaceStatus({ libraryBytes: 10 * MIB, manager: { estimate: async () => { throw new Error('no') } }, setSpaceStatus: broken.set })
  assert.equal(broken.calls[0].level, 'unknown')
  const missing = recorder<SpaceStatus>()
  await refreshSpaceStatus({ libraryBytes: 10 * MIB, manager: null, setSpaceStatus: missing.set })
  assert.equal(missing.calls[0].level, 'unknown')
})

const PLAN_BASE = {
  view: 'archive',
  archiveReady: true,
  saveProblem: false,
  memoirCount: 4,
  changedAt: daysBefore(1),
  lastBackupAt: null,
  lastAttemptAt: null,
  persistenceDenied: false,
  space: 'ok' as const,
  spaceSnooze: null,
  backupSnoozedAt: null,
  largeLibrary: false,
  now: NOW,
}

test('the reminder counts from the first sight kept in the store, and from nothing else: no first sight and no backup is no reminder', () => {
  const none = memoryStorage()
  assert.equal(planStorageUiFromStore(PLAN_BASE, none).reminder.due, false)
  assert.equal(planStorageUiFromStore(PLAN_BASE, none).bar, null)

  const long = memoryStorage()
  long.setItem(REMINDER_SINCE_STORAGE_KEY, daysBefore(40))
  const plan = planStorageUiFromStore(PLAN_BASE, long)
  assert.equal(plan.reminder.due, true)
  assert.equal(plan.bar, 'reminder')

  const recent = memoryStorage()
  recent.setItem(REMINDER_SINCE_STORAGE_KEY, daysBefore(10))
  assert.equal(planStorageUiFromStore(PLAN_BASE, recent).reminder.due, false)

  // A backup 10 days ago holds it off even though the first sight is 40 days back.
  assert.equal(planStorageUiFromStore({ ...PLAN_BASE, lastBackupAt: daysBefore(10) }, long).reminder.due, false)
})

test('a library that has no change since its backup is not reminded, whatever the first sight', () => {
  const long = memoryStorage()
  long.setItem(REMINDER_SINCE_STORAGE_KEY, daysBefore(90))
  assert.equal(planStorageUiFromStore({ ...PLAN_BASE, changedAt: daysBefore(50), lastBackupAt: daysBefore(40) }, long).reminder.due, false)
})

test('a focus inside the bar moves to the Library heading when the bar is dismissed, and focus anywhere else is left alone', () => {
  const inside = {}
  const outside = {}
  const bar = { contains: (node: unknown) => node === inside }
  const focused: string[] = []
  const heading = { focus: () => { focused.push('heading') } }

  assert.equal(moveFocusOutOfBar({ container: bar, active: inside, target: heading }), true)
  assert.deepEqual(focused, ['heading'])
  assert.equal(moveFocusOutOfBar({ container: bar, active: outside, target: heading }), false)
  assert.equal(moveFocusOutOfBar({ container: bar, active: null, target: heading }), false)
  assert.equal(moveFocusOutOfBar({ container: null, active: inside, target: heading }), false)
  assert.equal(moveFocusOutOfBar({ container: bar, active: inside, target: null }), false, 'no heading to go to: nothing to do')
  assert.deepEqual(focused, ['heading'], 'moved exactly once')
  assert.equal(focusIsInside(bar, inside), true)
  assert.equal(focusIsInside(bar, outside), false)
  assert.equal(LIBRARY_HEADING_ID, 'library-heading')
})

test('after a backup clears the bar, the focus it held goes to the heading only if it is on nothing now', () => {
  const body = {}
  const elsewhere = {}
  const focused: string[] = []
  const heading = { focus: () => { focused.push('heading') } }
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: body, body, target: heading }), true)
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: null, body, target: heading }), true)
  assert.deepEqual(focused, ['heading', 'heading'])
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: elsewhere, body, target: heading }), false, 'focus that went somewhere else is never taken')
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: false, active: body, body, target: heading }), false, 'the bar did not have the focus')
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: body, body, target: null }), false)
  assert.equal(focused.length, 2)
})
