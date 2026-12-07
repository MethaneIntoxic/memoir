import { registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { reconcileReminder, runReminderOperation, type ReminderBridge, type ReminderStorage } from '../memoir/reminder.ts'
import { isNativeRuntimePlatform } from './runtime-adapter.ts'

type NativeReminderPlugin = ReminderBridge & {
  addListener(eventName: 'reminderOpened', listener: () => void): Promise<PluginListenerHandle>
}

const MemoirReminder = registerPlugin<NativeReminderPlugin>('MemoirReminder')

/** The reminder exists only in the Android and iOS apps. Everywhere else this is false and nothing here runs. */
export function isReminderAvailable(): boolean {
  return isNativeRuntimePlatform()
}

export function getReminderBridge(): ReminderBridge | null {
  return isReminderAvailable() ? MemoirReminder : null
}

export function getReminderStorage(): ReminderStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

/**
 * Starts the reminder's part of the app: sets the saved reminder again, and calls `onOpen` when the person
 * opens the app by tapping it. Returns a function that stops listening. Does nothing outside the phone apps.
 */
export function startReminderService(onOpen: () => void): () => void {
  const bridge = getReminderBridge()
  if (!bridge) return () => {}

  let stopped = false
  let handle: PluginListenerHandle | null = null
  void runReminderOperation(() => reconcileReminder(bridge, getReminderStorage())).catch(() => {})
  MemoirReminder.addListener('reminderOpened', () => {
    if (!stopped) onOpen()
  }).then((added) => {
    if (stopped) void added.remove()
    else handle = added
  }).catch(() => {})

  return () => {
    stopped = true
    void handle?.remove()
  }
}
