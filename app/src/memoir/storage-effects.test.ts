import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LIBRARY_HEADING_ID,
  focusIsInBar,
  readReminderMarks,
  recordBackupOutcome,
  releaseFocusFromBar,
  returnFocusToLibrary,
  type LibrarySeen,
  type ReminderMarks,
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
  switchReminders,
  syncReminderSince,
} from './storage-effects.ts'
import {
  BACKUP_REMINDERS_STORAGE_KEY,
  BACKUP_SNOOZE_STORAGE_KEY,
  LAST_BACKUP_ATTEMPT_STORAGE_KEY,
  LAST_BACKUP_STORAGE_KEY,
  REMINDER_SINCE_STORAGE_KEY,
  SPACE_SNOOZE_STORAGE_KEY,
  type KeyValueStorageLike,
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

/** What App.tsx hands over about the library: a loaded list of `count` memoirs, with nothing in doubt unless `extra` says so. */
function seen(count: number, extra: Partial<LibrarySeen> = {}): LibrarySeen {
  return {
    archiveReady: true,
    memoirs: Array.from({ length: count }, () => ({})),
    archiveCountUnknown: false,
    damagedCount: 0,
    loadFailedRef: { current: false },
    libraryState: { clear: null, readOnly: null },
    ...extra,
  }
}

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
  assert.equal(syncReminderSince(seen(3, { archiveReady: false }), { storage, now: NOW }), 'none', 'nothing before the library is loaded')
  assert.equal(storage.data.size, 0)

  assert.equal(syncReminderSince(seen(1), { storage, now: NOW }), 'started', 'one memoir is enough')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString())

  const later = new Date(NOW.getTime() + 9 * DAY)
  assert.equal(syncReminderSince(seen(40), { storage, now: later }), 'kept')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString(), 'the first time stands')
})

test('a library seen empty forgets the first sight, so the next library counts from its own start (older build Delete all, last memoir removed)', () => {
  const storage = memoryStorage()
  syncReminderSince(seen(5), { storage, now: new Date(daysBefore(60)) })
  assert.ok(storage.data.has(REMINDER_SINCE_STORAGE_KEY))

  assert.equal(syncReminderSince(seen(0), { storage, now: NOW }), 'cleared')
  assert.equal(storage.data.has(REMINDER_SINCE_STORAGE_KEY), false)

  // A memoir is made afterwards: the count starts now, not 60 days ago.
  assert.equal(syncReminderSince(seen(1), { storage, now: NOW }), 'started')
  assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), NOW.toISOString())
})

test('an empty list that may not be the truth forgets nothing: load failed, size unknown, damaged records, Delete all pending, read-only', () => {
  for (const doubt of [
    { archiveCountUnknown: true },
    { damagedCount: 2 },
    { loadFailedRef: { current: true } },
    { libraryState: { clear: { startedAt: 'x' }, readOnly: null } },
    { libraryState: { clear: null, readOnly: { reason: 'newer' } } },
  ] as Array<Partial<LibrarySeen>>) {
    const storage = memoryStorage()
    syncReminderSince(seen(5), { storage, now: new Date(daysBefore(60)) })
    const kept = storage.data.get(REMINDER_SINCE_STORAGE_KEY)
    assert.equal(syncReminderSince(seen(0, doubt), { storage, now: NOW }), 'none', JSON.stringify(doubt))
    assert.equal(storage.data.get(REMINDER_SINCE_STORAGE_KEY), kept, JSON.stringify(doubt))
    // With the doubt gone, the same empty list does forget it.
    assert.equal(syncReminderSince(seen(0), { storage, now: NOW }), 'cleared')
  }
  // The load-failed flag is read from the ref as it is now, not as it was.
  const storage = memoryStorage()
  syncReminderSince(seen(5), { storage, now: new Date(daysBefore(60)) })
  const ref = { current: true }
  const empty = seen(0, { loadFailedRef: ref })
  assert.equal(syncReminderSince(empty, { storage, now: NOW }), 'none')
  ref.current = false
  assert.equal(syncReminderSince(empty, { storage, now: NOW }), 'cleared')
  // And before the library is ready, an empty list says nothing at all.
  syncReminderSince(seen(5), { storage, now: new Date(daysBefore(60)) })
  assert.equal(syncReminderSince(seen(0, { archiveReady: false }), { storage, now: NOW }), 'none')
  assert.ok(storage.data.has(REMINDER_SINCE_STORAGE_KEY))
  // Memoirs with a doubt about the count still count as a library seen.
  assert.equal(syncReminderSince(seen(2, { damagedCount: 1 }), { storage, now: NOW }), 'kept')
  assert.equal(syncReminderSince(seen(2, { loadFailedRef: { current: true } }), { storage, now: NOW }), 'kept')
})

test('Delete all in this tab forgets the first sight', () => {
  const storage = memoryStorage()
  syncReminderSince(seen(2), { storage, now: NOW })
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

const MARKS: ReminderMarks = {
  lastBackupAt: daysBefore(40),
  lastAttemptAt: daysBefore(30),
  backupSnoozedAt: null,
  spaceSnooze: null,
  remindersOff: false,
}

test('the marks are read from the store, each from its own key', () => {
  const storage = memoryStorage()
  assert.deepEqual(readReminderMarks(storage, NOW), { lastBackupAt: null, lastAttemptAt: null, backupSnoozedAt: null, spaceSnooze: null, remindersOff: false })
  storage.setItem(LAST_BACKUP_STORAGE_KEY, daysBefore(5))
  storage.setItem(LAST_BACKUP_ATTEMPT_STORAGE_KEY, daysBefore(4))
  storage.setItem(BACKUP_SNOOZE_STORAGE_KEY, daysBefore(3))
  storage.setItem(SPACE_SNOOZE_STORAGE_KEY, `red@${daysBefore(2)}`)
  assert.deepEqual(readReminderMarks(storage, NOW), {
    lastBackupAt: daysBefore(5),
    lastAttemptAt: daysBefore(4),
    backupSnoozedAt: daysBefore(3),
    spaceSnooze: { level: 'red', at: daysBefore(2) },
    remindersOff: false,
  })
})

test('after a backup the marks take the times that were kept, each in its own place, and the backup bars rest for 7 days', () => {
  const storage = memoryStorage()
  const update = recordBackupOutcome({ ok: true, recordedAt: null, attemptedAt: daysBefore(0) }, { storage, now: NOW })
  assert.ok(update)
  assert.deepEqual(update(MARKS), { ...MARKS, lastAttemptAt: daysBefore(0), backupSnoozedAt: NOW.toISOString() }, 'a share sheet makes an attempt and no backup time')
  assert.equal(storage.data.get(BACKUP_SNOOZE_STORAGE_KEY), NOW.toISOString())
  assert.deepEqual(update(update(MARKS)), update(MARKS), 'applying it twice changes nothing more: it is safe as a state update')

  const saved = recordBackupOutcome({ ok: true, recordedAt: NOW.toISOString() }, { storage: memoryStorage(), now: NOW })
  assert.ok(saved)
  assert.deepEqual(saved(MARKS), { ...MARKS, lastBackupAt: NOW.toISOString(), backupSnoozedAt: NOW.toISOString() }, 'a download is a backup, not an attempt')

  const failedStorage = memoryStorage()
  assert.equal(recordBackupOutcome({ ok: false, recordedAt: NOW.toISOString(), attemptedAt: NOW.toISOString() }, { storage: failedStorage, now: NOW }), null, 'a backup that failed changes nothing')
  assert.equal(failedStorage.data.size, 0)

  // Storage that refuses the snooze: the bars still rest for this visit.
  const refused = recordBackupOutcome({ ok: true, recordedAt: NOW.toISOString() }, { storage: memoryStorage({ refuse: true }), now: NOW })
  assert.ok(refused)
  assert.equal(refused(MARKS).backupSnoozedAt, NOW.toISOString())
})

test('"Not now" dismisses the bar the plan chose: low storage keeps its level for 7 days, the others use the shared dismissal', () => {
  function run(bar: Parameters<typeof dismissBar>[0]['bar'], storage = memoryStorage()) {
    const update = dismissBar({ bar }, { storage, now: NOW })
    return { next: update ? update(MARKS) : null, storage }
  }
  const amber = run('space-amber')
  assert.deepEqual(amber.next, { ...MARKS, spaceSnooze: { level: 'amber', at: NOW.toISOString() } })
  assert.equal(amber.storage.data.get(SPACE_SNOOZE_STORAGE_KEY), `amber@${NOW.toISOString()}`)
  assert.equal(amber.storage.data.has(BACKUP_SNOOZE_STORAGE_KEY), false, 'low storage does not silence the reminder')

  const red = run('space-red')
  assert.deepEqual(red.next, { ...MARKS, spaceSnooze: { level: 'red', at: NOW.toISOString() } })
  assert.equal(red.storage.data.get(SPACE_SNOOZE_STORAGE_KEY), `red@${NOW.toISOString()}`)

  for (const bar of ['large', 'reminder'] as const) {
    const other = run(bar)
    assert.deepEqual(other.next, { ...MARKS, backupSnoozedAt: NOW.toISOString() })
    assert.equal(other.storage.data.get(BACKUP_SNOOZE_STORAGE_KEY), NOW.toISOString())
    assert.equal(other.storage.data.has(SPACE_SNOOZE_STORAGE_KEY), false)
  }

  // No bar on screen: nothing to dismiss, nothing written.
  const none = run(null)
  assert.equal(none.next, null)
  assert.equal(none.storage.data.size, 0)

  // Storage that refuses: hidden for this visit, at the same level.
  const refused = run('space-red', memoryStorage({ refuse: true }))
  assert.deepEqual(refused.next?.spaceSnooze, { level: 'red', at: NOW.toISOString() })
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
  const heading = { focus: (options?: { preventScroll?: boolean }) => { focused.push(options?.preventScroll === true ? 'heading' : 'heading, scrolls') } }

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
  const heading = { focus: (options?: { preventScroll?: boolean }) => { focused.push(options?.preventScroll === true ? 'heading' : 'heading, scrolls') } }
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: body, body, target: heading }), true)
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: null, body, target: heading }), true)
  assert.deepEqual(focused, ['heading', 'heading'])
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: elsewhere, body, target: heading }), false, 'focus that went somewhere else is never taken')
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: false, active: body, body, target: heading }), false, 'the bar did not have the focus')
  assert.equal(restoreFocusAfterBarCleared({ hadFocus: true, active: body, body, target: null }), false)
  assert.equal(focused.length, 2)
})

test('with the page handed over, the heading is found by its id, and focus goes to it without scrolling the page', () => {
  const inside = {}
  const bar = { contains: (node: unknown) => node === inside }
  const calls: Array<{ id: string; options?: { preventScroll?: boolean } }> = []
  const page = (active: unknown, body: unknown = {}) => ({
    activeElement: active,
    body,
    getElementById: (id: string) => ({ focus: (options?: { preventScroll?: boolean }) => { calls.push({ id, options }) } }),
  })

  assert.equal(focusIsInBar(bar, page(inside)), true)
  assert.equal(focusIsInBar(bar, page({})), false)
  assert.equal(releaseFocusFromBar(bar, page(inside)), true)
  assert.deepEqual(calls, [{ id: 'library-heading', options: { preventScroll: true } }])
  assert.equal(releaseFocusFromBar(bar, page({})), false)
  const body = {}
  assert.equal(returnFocusToLibrary(true, page(body, body)), true)
  assert.deepEqual(calls[1], { id: 'library-heading', options: { preventScroll: true } })
  assert.equal(returnFocusToLibrary(true, page({}, body)), false)
  assert.equal(returnFocusToLibrary(false, page(body, body)), false)
  assert.equal(calls.length, 2)
  // A page with no heading (another screen): nothing happens and nothing throws.
  assert.equal(releaseFocusFromBar(bar, { activeElement: inside, body: {}, getElementById: () => null }), false)
})

test('the reminder switch is kept, comes back on a later visit, and holds for this visit when it cannot be kept', () => {
  const storage = memoryStorage()
  assert.equal(switchReminders(false, storage)(MARKS).remindersOff, true)
  assert.equal(storage.data.get(BACKUP_REMINDERS_STORAGE_KEY), 'off')
  assert.equal(readReminderMarks(storage, NOW).remindersOff, true)
  assert.equal(switchReminders(true, storage)(MARKS).remindersOff, false)
  assert.equal(readReminderMarks(storage, NOW).remindersOff, false)
  assert.equal(switchReminders(false, memoryStorage({ refuse: true }))(MARKS).remindersOff, true)
  assert.equal(readReminderMarks(null, NOW).remindersOff, false, 'storage that cannot be read reminds')
})
