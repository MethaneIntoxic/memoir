import { BACKUP_NUDGE_MESSAGE } from '../save-problem.ts'
import { describeSpaceWarning, REMINDER_LABEL, SPACE_WARNING_LABEL } from '../storage-health-copy.ts'
import type { LibraryBar } from '../storage-health.ts'
import { NoticeBar } from './NoticeBar.tsx'

/*
 * The one backup bar of the Library screen (docs/19, 3.12 and 3.13): low room, a large library, or the reminder, whichever
 * `pickLibraryBar` chose. Calm and never a modal. Three rules, pinned by `library-backup-bar-ui.test.ts`:
 *  - It never takes the focus (no `focusOnce`, no `autoFocus`, no ref that focuses): it appears after the screen is in use, and a person who is
 *    typing or reading must not be moved.
 *  - It is a region, never an alert: it comes back each time the Library is opened, and an alert would be read out each time.
 *  - Low room in the error colour (`danger`) is the only difference between amber and red: docs 16 allows no other colour.
 */

type Props = {
  bar: LibraryBar
  /** The sentence of the reminder, made by `describeBackupReminder`. */
  reminderText: string
  /** A backup or a restore is running: Back up waits. */
  busy: boolean
  onBackUp: () => void
  onNotNow: () => void
}

export function LibraryBackupBar({ bar, reminderText, busy, onBackUp, onNotNow }: Props) {
  const actions = (
    <>
      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onBackUp}>
        Back up
      </button>
      <button type="button" className="btn btn-quiet btn-sm" onClick={onNotNow}>
        Not now
      </button>
    </>
  )
  if (bar === 'space-amber' || bar === 'space-red') {
    const { title, body } = describeSpaceWarning(bar === 'space-red' ? 'red' : 'amber')
    return (
      <NoticeBar label={SPACE_WARNING_LABEL} danger={bar === 'space-red'} title={title} actions={actions}>
        {body}
      </NoticeBar>
    )
  }
  if (bar === 'large') {
    return (
      <NoticeBar label="Backup suggestion" actions={actions}>
        {BACKUP_NUDGE_MESSAGE}
      </NoticeBar>
    )
  }
  return (
    <NoticeBar label={REMINDER_LABEL} actions={actions}>
      {reminderText}
    </NoticeBar>
  )
}
