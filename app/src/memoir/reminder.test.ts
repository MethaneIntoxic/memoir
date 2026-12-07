import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_REMINDER_TIME,
  REMINDER_PREF_KEY,
  changeReminderTime,
  disableReminder,
  enableReminder,
  formatTimeInput,
  parseTimeInput,
  readReminderPrefs,
  reconcileReminder,
  runReminderOperation,
  writeReminderPrefs,
  type ReminderBridge,
  type ReminderStorage,
  type ReminderTime,
} from './reminder.ts'
import { getReminderBridge, isReminderAvailable, startReminderService } from '../platform/reminder-adapter.ts'

function memoryStorage(initial?: string): ReminderStorage & { value: string | null } {
  const store = {
    value: initial ?? null,
    getItem: (key: string) => (key === REMINDER_PREF_KEY ? store.value : null),
    setItem: (key: string, value: string) => {
      if (key === REMINDER_PREF_KEY) store.value = value
    },
  }
  return store
}

type Call = { name: string; time?: ReminderTime }

function fakeBridge(options: {
  granted?: boolean
  checkGranted?: boolean
  failSchedule?: boolean
  failCancel?: boolean
  failRequest?: boolean
  failCheck?: boolean
} = {}): ReminderBridge & { calls: Call[] } {
  const calls: Call[] = []
  return {
    calls,
    async checkPermission() {
      calls.push({ name: 'check' })
      if (options.failCheck) throw new Error('native-reminder-failed')
      return { granted: options.checkGranted ?? options.granted ?? true }
    },
    async requestPermission() {
      calls.push({ name: 'request' })
      if (options.failRequest) throw new Error('native-reminder-failed')
      return { granted: options.granted ?? true }
    },
    async schedule(time) {
      calls.push({ name: 'schedule', time })
      if (options.failSchedule) throw new Error('native-reminder-failed')
      return {}
    },
    async cancel() {
      calls.push({ name: 'cancel' })
      if (options.failCancel) throw new Error('native-reminder-failed')
      return {}
    },
  }
}

const names = (bridge: { calls: Call[] }) => bridge.calls.map((call) => call.name)

test('a reminder starts off at 21:00', () => {
  assert.deepEqual(readReminderPrefs(memoryStorage()), { enabled: false, time: { hour: 21, minute: 0 } })
  assert.deepEqual(readReminderPrefs(null), { enabled: false, time: DEFAULT_REMINDER_TIME })
})

test('saved choices survive a round trip and damaged ones fall back', () => {
  const storage = memoryStorage()
  assert.equal(writeReminderPrefs(storage, { enabled: true, time: { hour: 7, minute: 5 } }), true)
  assert.deepEqual(readReminderPrefs(storage), { enabled: true, time: { hour: 7, minute: 5 } })

  for (const damaged of ['nope', '[]', 'null', '{"enabled":"yes","time":{"hour":25,"minute":0}}', '{"enabled":true,"time":{"hour":9.5,"minute":0}}']) {
    const prefs = readReminderPrefs(memoryStorage(damaged))
    assert.equal(prefs.enabled, damaged.includes('"enabled":true'))
    assert.deepEqual(prefs.time, DEFAULT_REMINDER_TIME)
  }

  const refusing: ReminderStorage = {
    getItem: () => {
      throw new Error('blocked')
    },
    setItem: () => {
      throw new Error('blocked')
    },
  }
  assert.deepEqual(readReminderPrefs(refusing), { enabled: false, time: DEFAULT_REMINDER_TIME })
  assert.equal(writeReminderPrefs(refusing, { enabled: true, time: DEFAULT_REMINDER_TIME }), false)
})

test('time input values are read and written as HH:MM', () => {
  assert.deepEqual(parseTimeInput('21:00'), { hour: 21, minute: 0 })
  assert.deepEqual(parseTimeInput('07:05'), { hour: 7, minute: 5 })
  assert.deepEqual(parseTimeInput('23:59:30'), { hour: 23, minute: 59 })
  for (const bad of ['', '24:00', '12:60', '9:00', 'ab:cd', '12']) assert.equal(parseTimeInput(bad), null)
  assert.equal(formatTimeInput({ hour: 7, minute: 5 }), '07:05')
  assert.equal(formatTimeInput({ hour: 21, minute: 0 }), '21:00')
})

test('switching on asks for permission, then schedules one reminder at the chosen time', async () => {
  const bridge = fakeBridge()
  const storage = memoryStorage()
  const result = await enableReminder(bridge, storage, { hour: 21, minute: 0 })

  assert.equal(result.ok, true)
  assert.deepEqual(names(bridge), ['request', 'schedule'])
  assert.deepEqual(bridge.calls[1].time, { hour: 21, minute: 0 })
  assert.deepEqual(readReminderPrefs(storage), { enabled: true, time: { hour: 21, minute: 0 } })
})

test('refused permission turns the switch back off and schedules nothing', async () => {
  const bridge = fakeBridge({ granted: false })
  const storage = memoryStorage()
  const result = await enableReminder(bridge, storage, { hour: 20, minute: 30 })

  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.reason, 'permission-denied')
  assert.equal(result.prefs.enabled, false)
  assert.equal(names(bridge).includes('schedule'), false)
  assert.deepEqual(readReminderPrefs(storage), { enabled: false, time: { hour: 20, minute: 30 } })
})

test('a phone that cannot schedule leaves the switch off and nothing behind', async () => {
  const bridge = fakeBridge({ failSchedule: true })
  const storage = memoryStorage()
  const result = await enableReminder(bridge, storage, DEFAULT_REMINDER_TIME)

  assert.equal(result.ok === false && result.reason, 'failed')
  assert.deepEqual(names(bridge), ['request', 'schedule', 'cancel'])
  assert.equal(readReminderPrefs(storage).enabled, false)

  const broken = fakeBridge({ failRequest: true })
  const second = await enableReminder(broken, memoryStorage(), DEFAULT_REMINDER_TIME)
  assert.equal(second.ok === false && second.reason, 'failed')
  assert.equal(second.prefs.enabled, false)
})

test('switching off cancels the reminder and keeps the chosen time', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 22, minute: 15 } })
  const bridge = fakeBridge()
  const result = await disableReminder(bridge, storage)

  assert.equal(result.ok, true)
  assert.deepEqual(names(bridge), ['cancel'])
  assert.deepEqual(readReminderPrefs(storage), { enabled: false, time: { hour: 22, minute: 15 } })
})

test('a reminder that cannot be cancelled stays on in the saved choice', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 22, minute: 15 } })
  const result = await disableReminder(fakeBridge({ failCancel: true }), storage)

  assert.equal(result.ok, false)
  assert.equal(result.prefs.enabled, true)
  assert.equal(readReminderPrefs(storage).enabled, true)
})

test('a new time replaces the scheduled reminder while on, and is only remembered while off', async () => {
  const on = memoryStorage()
  writeReminderPrefs(on, { enabled: true, time: { hour: 21, minute: 0 } })
  const onBridge = fakeBridge()
  const changed = await changeReminderTime(onBridge, on, { hour: 19, minute: 45 })
  assert.equal(changed.ok, true)
  assert.deepEqual(onBridge.calls, [{ name: 'schedule', time: { hour: 19, minute: 45 } }])
  assert.deepEqual(readReminderPrefs(on), { enabled: true, time: { hour: 19, minute: 45 } })

  const off = memoryStorage()
  const offBridge = fakeBridge()
  await changeReminderTime(offBridge, off, { hour: 6, minute: 0 })
  assert.deepEqual(offBridge.calls, [])
  assert.deepEqual(readReminderPrefs(off), { enabled: false, time: { hour: 6, minute: 0 } })
})

test('a time the phone refuses is not saved', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 21, minute: 0 } })
  const result = await changeReminderTime(fakeBridge({ failSchedule: true }), storage, { hour: 8, minute: 0 })

  assert.equal(result.ok, false)
  assert.deepEqual(readReminderPrefs(storage), { enabled: true, time: { hour: 21, minute: 0 } })
})

test('opening the app sets a reminder that is on again at its saved time', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 20, minute: 10 } })
  const bridge = fakeBridge()
  const prefs = await reconcileReminder(bridge, storage)

  assert.deepEqual(prefs, { enabled: true, time: { hour: 20, minute: 10 } })
  assert.deepEqual(bridge.calls, [{ name: 'check' }, { name: 'schedule', time: { hour: 20, minute: 10 } }])
})

test('notifications turned off in system settings switch the reminder off', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 20, minute: 10 } })
  const bridge = fakeBridge({ checkGranted: false })
  const prefs = await reconcileReminder(bridge, storage)

  assert.deepEqual(prefs, { enabled: false, time: { hour: 20, minute: 10 } })
  assert.deepEqual(names(bridge), ['check', 'cancel'])
  assert.equal(readReminderPrefs(storage).enabled, false)
})

test('a phone that cannot answer leaves the saved choice alone', async () => {
  const storage = memoryStorage()
  writeReminderPrefs(storage, { enabled: true, time: { hour: 20, minute: 10 } })
  const prefs = await reconcileReminder(fakeBridge({ failCheck: true }), storage)

  assert.equal(prefs.enabled, true)
  assert.equal(readReminderPrefs(storage).enabled, true)
})

test('a reminder that is off is removed when the app opens', async () => {
  const bridge = fakeBridge()
  const prefs = await reconcileReminder(bridge, memoryStorage())

  assert.equal(prefs.enabled, false)
  assert.deepEqual(names(bridge), ['cancel'])
})

test('on the web and in the desktop app the reminder is absent and no plugin code runs', () => {
  assert.equal(isReminderAvailable(), false)
  assert.equal(getReminderBridge(), null)
  let opened = 0
  const stop = startReminderService(() => {
    opened += 1
  })
  stop()
  assert.equal(opened, 0)
})

test('reminder operations never overlap and run in the order asked', async () => {
  const log: string[] = []
  const slow = runReminderOperation(async () => {
    log.push('a start')
    await new Promise((resolve) => setTimeout(resolve, 20))
    log.push('a end')
  })
  const failing = runReminderOperation(async () => {
    log.push('b start')
    throw new Error('native-reminder-failed')
  })
  const last = runReminderOperation(async () => {
    log.push('c start')
    return 'done'
  })

  await assert.rejects(failing)
  assert.equal(await last, 'done')
  await slow
  assert.deepEqual(log, ['a start', 'a end', 'b start', 'c start'])
})
