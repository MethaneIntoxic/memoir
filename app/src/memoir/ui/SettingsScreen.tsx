import { useRef, useState, type ChangeEvent, type ReactNode, type RefObject } from 'react'
import { getReminderBridge, getReminderStorage } from '../../platform/reminder-adapter.ts'
import type { HealthState } from './health.ts'
import { describeSpaceWarning } from '../storage-health-copy.ts'
import { useFocusBackWhenDone } from './modal-focus.ts'
import { ReminderSection } from './ReminderSection.tsx'

/** What the last backup or restore did. It stays on screen until the next one, so the counts can be read. */
export type BackupNotice = {
  message: string
  isError: boolean
  /** Lists of titles that belong with the message, such as memoirs left out of a backup. */
  details?: Array<{ text: string; items: string[] }>
}

export type SettingsScreenProps = {
  health: string
  healthState: HealthState
  isEdgeAi?: boolean
  privacyNote: string
  memoirCount: number
  canClearArchive: boolean
  showDebugUi: boolean
  hasDraft: boolean
  onRefreshHealth: () => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
  onOpenSampleRoll: () => void
  onExportDiagnostics: () => void
  onRequestClearArchive: () => void
  usageSlot?: ReactNode
  /** Recently deleted, or nothing. */
  deletedSlot?: ReactNode
  lastBackupLabel?: string
  /** "You last shared a backup 12 days ago", on its own line under "Last backed up ..." (which always stays). Only when a share sheet was used after the last backup. */
  sharedBackupLine?: string | null
  /** "About 41 MB used. About 2.1 GB of space left." Nothing when the size is not known (docs/19, 3.12). */
  storageLine?: string | null
  /** Low room: the line under the size, in the error colour for `red`. Always shown while it applies; it is a status, not a prompt. */
  spaceLevel?: 'amber' | 'red' | null
  /** Under "Last backed up ...": the library changed since, and a backup keeps it safe. Shown while the reminder is due, whatever was dismissed (3.13). */
  reminderLine?: string | null
  /** "Remind me to back up". The switch is left out without `onRemindersChange`. */
  remindersOn?: boolean
  onRemindersChange?: (on: boolean) => void
  isBackingUp?: boolean
  isRestoringBackup?: boolean
  backupNotice?: BackupNotice | null
  /** Called with the password when the person protected the backup with one. */
  /** Returns false when the backup did not start, so what was typed is kept. */
  onBackupLibrary?: (password?: string) => boolean
  onRestoreBackup?: (event: ChangeEvent<HTMLInputElement>) => void
}

function ImportButton({ onImport }: { onImport: SettingsScreenProps['onImport'] }) {
  return (
    <label className="btn btn-secondary file-btn">
      <span>Import a .memoir file</span>
      <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
    </label>
  )
}

function RestoreBackupButton({
  onRestoreBackup,
  disabled,
  isRestoring,
  inputRef,
}: {
  onRestoreBackup?: SettingsScreenProps['onRestoreBackup']
  disabled: boolean
  isRestoring: boolean
  inputRef: RefObject<HTMLInputElement | null>
}) {
  return (
    <label
      className={disabled ? 'btn btn-secondary file-btn is-disabled' : 'btn btn-secondary file-btn'}
      aria-disabled={disabled || undefined}
    >
      <span>{isRestoring ? 'Restoring…' : 'Restore backup'}</span>
      <input
        ref={inputRef}
        type="file"
        accept=".zip,.memoir-library,.memoir-locked,application/zip,application/vnd.memoir-library+zip,application/vnd.memoir+zip"
        onChange={onRestoreBackup}
        disabled={disabled}
      />
    </label>
  )
}

export function SettingsScreen({
  health,
  healthState,
  isEdgeAi = false,
  privacyNote,
  memoirCount,
  canClearArchive,
  showDebugUi,
  hasDraft,
  onRefreshHealth,
  onImport,
  onOpenSampleRoll,
  onExportDiagnostics,
  onRequestClearArchive,
  usageSlot,
  deletedSlot,
  lastBackupLabel = 'Not backed up',
  sharedBackupLine = null,
  storageLine = null,
  spaceLevel = null,
  reminderLine = null,
  remindersOn = true,
  onRemindersChange,
  isBackingUp = false,
  isRestoringBackup = false,
  backupNotice = null,
  onBackupLibrary,
  onRestoreBackup,
}: SettingsScreenProps) {
  const backupStatus = lastBackupLabel.trim() || 'Not backed up'
  // The Restore backup button switches itself off while a restore runs, which takes focus off it; when the restore ends focus goes back.
  const restoreInput = useRef<HTMLInputElement>(null)
  useFocusBackWhenDone(restoreInput, isRestoringBackup)
  // The reminder is for the Android and iOS apps only; elsewhere there is no bridge and nothing is shown.
  const reminderBridge = getReminderBridge()
  // The password is only held here while the fields are on screen, and is emptied as soon as it is used.
  const [protect, setProtect] = useState(false)
  const [password, setPassword] = useState('')
  const [repeat, setRepeat] = useState('')
  const [repeatLeft, setRepeatLeft] = useState(false)
  const mismatch = protect && repeatLeft && repeat !== '' && password !== repeat
  const passwordReady = !protect || (password !== '' && password === repeat)

  function clearPassword() {
    setPassword('')
    setRepeat('')
    setRepeatLeft(false)
  }

  function backUp() {
    if (!passwordReady || !onBackupLibrary) return
    // The fields are only emptied once the backup has really started.
    if (onBackupLibrary(protect ? password : undefined)) clearPassword()
  }

  return (
    <section className="screen is-read settings-screen">
      <h1 className="screen-title">Settings</h1>

      <section className="settings-section" aria-labelledby="settings-writing-title">
        <h2 id="settings-writing-title">How stories are written</h2>
        <div className="settings-health">
          <p className={healthState === 'warning' ? 'is-warning' : undefined} role="status">{health}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefreshHealth}>
            Check again
          </button>
        </div>
        {usageSlot ? <div className="settings-usage">{usageSlot}</div> : null}
        <p className="settings-privacy">{privacyNote}</p>
      </section>

      <section className="settings-section" aria-labelledby="settings-library-title">
        <h2 id="settings-library-title">Library</h2>
        <div className="settings-meta">
          <p className="settings-description">{memoirCount} {memoirCount === 1 ? 'memoir' : 'memoirs'} saved {isEdgeAi ? 'in this browser' : 'on this device'}</p>
          <p className="settings-backup-status">{backupStatus}</p>
          {sharedBackupLine ? <p className="settings-backup-status settings-shared">{sharedBackupLine}</p> : null}
          {reminderLine ? <p className="settings-backup-status settings-reminder">{reminderLine}</p> : null}
          {storageLine ? <p className="settings-backup-status settings-storage">{storageLine}</p> : null}
          {spaceLevel ? (
            <p className={spaceLevel === 'red' ? 'settings-space is-warning' : 'settings-space'}>
              <strong>{describeSpaceWarning(spaceLevel).title}</strong> {describeSpaceWarning(spaceLevel).body}
            </p>
          ) : null}
        </div>
        {onRemindersChange ? (
          <label className="settings-protect">
            <input type="checkbox" checked={remindersOn} onChange={(event) => onRemindersChange(event.target.checked)} />
            <span>Remind me to back up</span>
          </label>
        ) : null}
        <label className="settings-protect">
          <input
            type="checkbox"
            checked={protect}
            onChange={(event) => {
              setProtect(event.target.checked)
              clearPassword()
            }}
          />
          <span>Protect backup with a password</span>
        </label>
        {protect ? (
          <div className="settings-password">
            <label className="field">
              <span className="field-label">Password</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">Password again</span>
              <input
                className="input"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={repeat}
                onChange={(event) => setRepeat(event.target.value)}
                onBlur={() => setRepeatLeft(true)}
                aria-invalid={mismatch || undefined}
                aria-describedby={mismatch ? 'settings-password-mismatch' : undefined}
              />
            </label>
            {mismatch ? <p id="settings-password-mismatch" className="field-error" role="alert">The passwords don&apos;t match.</p> : null}
            <p className="settings-privacy">If you forget this password, the backup can&apos;t be opened.</p>
          </div>
        ) : null}
        <div className="settings-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={backUp}
            disabled={memoirCount === 0 || isBackingUp || isRestoringBackup || !onBackupLibrary || !passwordReady}
          >
            {isBackingUp ? 'Backing up…' : 'Back up library'}
          </button>
          <RestoreBackupButton
            onRestoreBackup={onRestoreBackup}
            disabled={isRestoringBackup || !onRestoreBackup}
            isRestoring={isRestoringBackup}
            inputRef={restoreInput}
          />
          <ImportButton onImport={onImport} />
          <button type="button" className="btn btn-secondary" onClick={onOpenSampleRoll}>Open the example</button>
        </div>
        {backupNotice ? (
          <div className={backupNotice.isError ? 'settings-backup-notice is-error' : 'settings-backup-notice'} role={backupNotice.isError ? 'alert' : 'status'}>
            <p>{backupNotice.message}</p>
            {backupNotice.details?.map((detail, groupIndex) => (
              <div key={`${detail.text}-${groupIndex}`}>
                <p>{detail.text}</p>
                {detail.items.length ? (
                  <ul>
                    {detail.items.map((item, index) => <li key={`${item}-${index}`}>{item}</li>)}
                  </ul>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
        {showDebugUi ? (
          <button type="button" className="btn btn-secondary" onClick={onExportDiagnostics} disabled={!hasDraft}>Export diagnostics</button>
        ) : null}
      </section>

      {reminderBridge ? <ReminderSection bridge={reminderBridge} storage={getReminderStorage()} /> : null}

      {deletedSlot}

      <section className="settings-section settings-danger-zone" aria-labelledby="settings-delete-title">
        <h2 id="settings-delete-title">Delete everything</h2>
        <button type="button" className="btn btn-danger" onClick={onRequestClearArchive} disabled={!canClearArchive}>Delete all memoirs</button>
      </section>
    </section>
  )
}
