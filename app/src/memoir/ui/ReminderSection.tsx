import { useEffect, useRef, useState } from 'react'
import {
  REMINDER_DENIED_MESSAGE,
  REMINDER_FAILED_MESSAGE,
  changeReminderTime,
  disableReminder,
  enableReminder,
  formatTimeInput,
  parseTimeInput,
  readReminderPrefs,
  reconcileReminder,
  type ReminderBridge,
  type ReminderPrefs,
  type ReminderResult,
  type ReminderStorage,
} from '../reminder.ts'

type ReminderSectionProps = {
  bridge: ReminderBridge
  storage: ReminderStorage | null
}

/** Settings for the evening reminder. Only rendered in the Android and iOS apps. */
export function ReminderSection({ bridge, storage }: ReminderSectionProps) {
  const [prefs, setPrefs] = useState<ReminderPrefs>(() => readReminderPrefs(storage))
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  // Changes run one after another, so a quick second change never overtakes the first.
  const queueRef = useRef<Promise<unknown>>(Promise.resolve())

  useEffect(() => {
    let cancelled = false
    const run = queueRef.current.then(() => reconcileReminder(bridge, storage)).then((reconciled) => {
      if (!cancelled) setPrefs(reconciled)
    }).catch(() => {})
    queueRef.current = run
    return () => {
      cancelled = true
    }
  }, [bridge, storage])

  function apply(operation: () => Promise<ReminderResult>, showBusy: boolean) {
    if (showBusy) setBusy(true)
    setNotice('')
    const run = queueRef.current.then(operation).then((result) => {
      setPrefs(result.prefs)
      if (!result.ok) setNotice(result.reason === 'permission-denied' ? REMINDER_DENIED_MESSAGE : REMINDER_FAILED_MESSAGE)
    }).catch(() => {
      setNotice(REMINDER_FAILED_MESSAGE)
    }).finally(() => {
      if (showBusy) setBusy(false)
    })
    queueRef.current = run
  }

  function toggle(next: boolean) {
    // Shown at once; the answer from the phone puts it right if the person said no.
    setPrefs((current) => ({ ...current, enabled: next }))
    apply(() => (next ? enableReminder(bridge, storage, prefs.time) : disableReminder(bridge, storage)), true)
  }

  function pickTime(value: string) {
    const time = parseTimeInput(value)
    if (!time) return
    setPrefs((current) => ({ ...current, time }))
    apply(() => changeReminderTime(bridge, storage, time), false)
  }

  return (
    <section className="settings-section" aria-labelledby="settings-reminder-title">
      <h2 id="settings-reminder-title">Reminder</h2>
      <label className="settings-protect">
        <input
          type="checkbox"
          role="switch"
          checked={prefs.enabled}
          disabled={busy}
          onChange={(event) => toggle(event.target.checked)}
        />
        <span>Remind me to write</span>
      </label>
      <label className="field settings-time">
        <span className="field-label">Time</span>
        <input
          className="input"
          type="time"
          step={60}
          value={formatTimeInput(prefs.time)}
          onChange={(event) => pickTime(event.target.value)}
        />
      </label>
      {notice ? <p className="field-error" role="alert">{notice}</p> : null}
    </section>
  )
}
