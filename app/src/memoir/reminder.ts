/*
 * The evening reminder.
 *
 * A reminder is one local notification a day at a time the person picks. It exists only in the phone
 * apps and only on the device: no account, no server, no push service. This file is the logic, with the
 * phone's side (`ReminderBridge`) and the place the choice is kept (`ReminderStorage`) passed in, so it can
 * be tested without a phone.
 */

export type ReminderTime = { hour: number; minute: number }

export type ReminderPrefs = { enabled: boolean; time: ReminderTime }

/** What the native side offers. Every call is local. */
export type ReminderBridge = {
  /** Whether Memoir may show notifications right now. Asks nothing. */
  checkPermission(): Promise<{ granted: boolean }>
  /** Shows the system's question when it can still be asked. */
  requestPermission(): Promise<{ granted: boolean }>
  /** Sets the one daily reminder, replacing any earlier one. */
  schedule(time: ReminderTime): Promise<unknown>
  /** Removes the daily reminder. */
  cancel(): Promise<unknown>
}

export type ReminderStorage = Pick<Storage, 'getItem' | 'setItem'>

export type ReminderResult =
  | { ok: true; prefs: ReminderPrefs }
  /** `prefs` is what is saved after the attempt, so the screen can show the truth. */
  | { ok: false; reason: 'permission-denied' | 'failed'; prefs: ReminderPrefs }

export const REMINDER_PREF_KEY = 'memoir.pref.reminder'
export const DEFAULT_REMINDER_TIME: ReminderTime = { hour: 21, minute: 0 }

export const REMINDER_DENIED_MESSAGE = 'Allow notifications for Memoir in your phone’s settings.'
export const REMINDER_FAILED_MESSAGE = 'The reminder could not be set. Try again.'

export function isReminderTime(value: unknown): value is ReminderTime {
  if (typeof value !== 'object' || value === null) return false
  const { hour, minute } = value as Record<string, unknown>
  return Number.isInteger(hour) && (hour as number) >= 0 && (hour as number) <= 23
    && Number.isInteger(minute) && (minute as number) >= 0 && (minute as number) <= 59
}

/** "21:00", the value of a time input. Anything else is null. */
export function parseTimeInput(value: string): ReminderTime | null {
  const match = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(value.trim())
  if (!match) return null
  const time = { hour: Number(match[1]), minute: Number(match[2]) }
  return isReminderTime(time) ? time : null
}

export function formatTimeInput(time: ReminderTime): string {
  return `${String(time.hour).padStart(2, '0')}:${String(time.minute).padStart(2, '0')}`
}

export function sameTime(a: ReminderTime, b: ReminderTime): boolean {
  return a.hour === b.hour && a.minute === b.minute
}

function defaultPrefs(): ReminderPrefs {
  return { enabled: false, time: { ...DEFAULT_REMINDER_TIME } }
}

/** What was saved. Missing or damaged values give "off at 21:00". */
export function readReminderPrefs(storage: ReminderStorage | null): ReminderPrefs {
  if (!storage) return defaultPrefs()
  try {
    const raw = storage.getItem(REMINDER_PREF_KEY)
    if (!raw) return defaultPrefs()
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return defaultPrefs()
    const record = parsed as Record<string, unknown>
    const time = isReminderTime(record.time)
      ? { hour: record.time.hour, minute: record.time.minute }
      : { ...DEFAULT_REMINDER_TIME }
    return { enabled: record.enabled === true, time }
  } catch {
    return defaultPrefs()
  }
}

/** Returns false when nothing could be saved. */
export function writeReminderPrefs(storage: ReminderStorage | null, prefs: ReminderPrefs): boolean {
  if (!storage) return false
  try {
    storage.setItem(REMINDER_PREF_KEY, JSON.stringify({
      enabled: prefs.enabled,
      time: { hour: prefs.time.hour, minute: prefs.time.minute },
    }))
    return true
  } catch {
    return false
  }
}

let reminderQueue: Promise<unknown> = Promise.resolve()

/**
 * Runs reminder work one piece at a time, in the order it was asked for. The start-up check and the Settings
 * switch share this one queue, so two of them never overlap and a late answer never undoes a later choice.
 */
export function runReminderOperation<T>(operation: () => Promise<T>): Promise<T> {
  const run = reminderQueue.then(operation, operation)
  reminderQueue = run.catch(() => {})
  return run
}

async function quietly(operation: () => Promise<unknown>): Promise<boolean> {
  try {
    await operation()
    return true
  } catch {
    return false
  }
}

/**
 * Switch on: asks for permission now, then sets the reminder. When permission is refused the switch
 * stays off and nothing is scheduled.
 */
export async function enableReminder(
  bridge: ReminderBridge,
  storage: ReminderStorage | null,
  time: ReminderTime,
): Promise<ReminderResult> {
  const off: ReminderPrefs = { enabled: false, time }
  let granted: boolean
  try {
    granted = (await bridge.requestPermission()).granted === true
  } catch {
    writeReminderPrefs(storage, off)
    return { ok: false, reason: 'failed', prefs: off }
  }
  if (!granted) {
    await quietly(() => bridge.cancel())
    writeReminderPrefs(storage, off)
    return { ok: false, reason: 'permission-denied', prefs: off }
  }
  if (!(await quietly(() => bridge.schedule(time)))) {
    await quietly(() => bridge.cancel())
    writeReminderPrefs(storage, off)
    return { ok: false, reason: 'failed', prefs: off }
  }
  const on: ReminderPrefs = { enabled: true, time }
  writeReminderPrefs(storage, on)
  return { ok: true, prefs: on }
}

/** Switch off: removes the reminder. If it cannot be removed the switch stays as it was. */
export async function disableReminder(bridge: ReminderBridge, storage: ReminderStorage | null): Promise<ReminderResult> {
  const before = readReminderPrefs(storage)
  if (!(await quietly(() => bridge.cancel()))) {
    return { ok: false, reason: 'failed', prefs: before }
  }
  const off: ReminderPrefs = { enabled: false, time: before.time }
  writeReminderPrefs(storage, off)
  return { ok: true, prefs: off }
}

/** A new time. While the reminder is on it replaces the scheduled one; while off it is only remembered. */
export async function changeReminderTime(
  bridge: ReminderBridge,
  storage: ReminderStorage | null,
  time: ReminderTime,
): Promise<ReminderResult> {
  const before = readReminderPrefs(storage)
  if (before.enabled && !(await quietly(() => bridge.schedule(time)))) {
    return { ok: false, reason: 'failed', prefs: before }
  }
  const next: ReminderPrefs = { enabled: before.enabled, time }
  writeReminderPrefs(storage, next)
  return { ok: true, prefs: next }
}

/**
 * Makes the phone agree with what was saved, such as when the app opens. A reminder that is on is set
 * again at its saved time. If the person has since turned notifications off in the system settings, the
 * switch goes off instead of staying on for a reminder that cannot appear. A reminder that is off is removed.
 */
export async function reconcileReminder(bridge: ReminderBridge, storage: ReminderStorage | null): Promise<ReminderPrefs> {
  const saved = readReminderPrefs(storage)
  if (!saved.enabled) {
    await quietly(() => bridge.cancel())
    return saved
  }
  let granted: boolean
  try {
    granted = (await bridge.checkPermission()).granted === true
  } catch {
    // The phone could not say. The saved choice stays, and the next opening tries again.
    return saved
  }
  if (!granted) {
    await quietly(() => bridge.cancel())
    const off: ReminderPrefs = { enabled: false, time: saved.time }
    writeReminderPrefs(storage, off)
    return off
  }
  await quietly(() => bridge.schedule(saved.time))
  return saved
}
