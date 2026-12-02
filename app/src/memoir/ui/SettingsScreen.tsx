import type { ChangeEvent, ReactNode } from 'react'
import type { HealthState } from './health.ts'

export type SettingsScreenProps = {
  health: string
  healthState: HealthState
  isEdgeAi?: boolean
  privacyNote: string
  memoirCount: number
  showDebugUi: boolean
  hasDraft: boolean
  onRefreshHealth: () => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
  onOpenSampleRoll: () => void
  onExportDiagnostics: () => void
  onRequestClearArchive: () => void
  usageSlot?: ReactNode
  lastBackupLabel?: string
  isBackingUp?: boolean
  isRestoringBackup?: boolean
  onBackupLibrary?: () => void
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
}: {
  onRestoreBackup?: SettingsScreenProps['onRestoreBackup']
  disabled: boolean
  isRestoring: boolean
}) {
  return (
    <label
      className={disabled ? 'btn btn-secondary file-btn is-disabled' : 'btn btn-secondary file-btn'}
      aria-disabled={disabled || undefined}
    >
      <span>{isRestoring ? 'Restoring…' : 'Restore backup'}</span>
      <input
        type="file"
        accept=".zip,.memoir-library,application/zip,application/vnd.memoir-library+zip"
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
  showDebugUi,
  hasDraft,
  onRefreshHealth,
  onImport,
  onOpenSampleRoll,
  onExportDiagnostics,
  onRequestClearArchive,
  usageSlot,
  lastBackupLabel = 'Not backed up',
  isBackingUp = false,
  isRestoringBackup = false,
  onBackupLibrary,
  onRestoreBackup,
}: SettingsScreenProps) {
  const backupStatus = lastBackupLabel.trim() || 'Not backed up'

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
        </div>
        <div className="settings-actions">
          <button
            type="button"
            className="btn btn-secondary"
            onClick={onBackupLibrary}
            disabled={memoirCount === 0 || isBackingUp || !onBackupLibrary}
          >
            {isBackingUp ? 'Backing up…' : 'Back up library'}
          </button>
          <RestoreBackupButton
            onRestoreBackup={onRestoreBackup}
            disabled={isRestoringBackup || !onRestoreBackup}
            isRestoring={isRestoringBackup}
          />
          <ImportButton onImport={onImport} />
          <button type="button" className="btn btn-secondary" onClick={onOpenSampleRoll}>Open the example</button>
        </div>
        {showDebugUi ? (
          <button type="button" className="btn btn-secondary" onClick={onExportDiagnostics} disabled={!hasDraft}>Export diagnostics</button>
        ) : null}
      </section>

      <section className="settings-section settings-danger-zone" aria-labelledby="settings-delete-title">
        <h2 id="settings-delete-title">Delete everything</h2>
        <button type="button" className="btn btn-danger" onClick={onRequestClearArchive} disabled={memoirCount === 0}>Delete all memoirs</button>
      </section>
    </section>
  )
}
