import type { ChangeEvent } from 'react'
import type { HealthState } from './health.ts'
import { RefreshIcon } from './icons.tsx'

type SettingsScreenProps = {
  health: string
  healthState: HealthState
  isEdgeAi?: boolean
  memoirCount: number
  showDebugUi: boolean
  hasDraft: boolean
  onRefreshHealth: () => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
  onOpenSampleRoll: () => void
  onExportDiagnostics: () => void
  onRequestClearArchive: () => void
}

function ImportButton({ onImport }: { onImport: SettingsScreenProps['onImport'] }) {
  return (
    <label className="btn btn-secondary file-btn">
      <span>Import a .memoir file</span>
      <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
    </label>
  )
}

export function SettingsScreen({
  health,
  healthState,
  isEdgeAi = false,
  memoirCount,
  showDebugUi,
  hasDraft,
  onRefreshHealth,
  onImport,
  onOpenSampleRoll,
  onExportDiagnostics,
  onRequestClearArchive,
}: SettingsScreenProps) {
  return (
    <section className="screen is-read settings-screen">
      <h1 className="screen-title">Settings</h1>

      <section className="settings-section" aria-labelledby="settings-writing-title">
        <h2 id="settings-writing-title">How stories are written</h2>
        <div className="settings-health">
          <p role="status"><span className={`status-dot is-${healthState}`} aria-hidden="true" />{health}</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRefreshHealth}>
            <RefreshIcon aria-hidden="true" />
            <span>Check again</span>
          </button>
        </div>
        <p className="settings-privacy">{isEdgeAi
          ? "Photos are sent once to write the story and aren't stored. Your library stays in this browser."
          : 'Everything, including the writing, happens on this device.'}</p>
      </section>

      <section className="settings-section" aria-labelledby="settings-library-title">
        <h2 id="settings-library-title">Library</h2>
        <p className="settings-description">{memoirCount} {memoirCount === 1 ? 'memoir' : 'memoirs'} saved {isEdgeAi ? 'in this browser' : 'on this device'}</p>
        <div className="settings-actions">
          <ImportButton onImport={onImport} />
          <button type="button" className="btn btn-secondary" onClick={onOpenSampleRoll}>Open the example</button>
        </div>
        {showDebugUi ? (
          <button type="button" className="btn btn-secondary" onClick={onExportDiagnostics} disabled={!hasDraft}>Export diagnostics</button>
        ) : null}
      </section>

      <section className="settings-section settings-danger-zone" aria-labelledby="settings-delete-title">
        <h2 id="settings-delete-title">Delete everything</h2>
        <p className="settings-description">Removes every memoir from this browser/device. Files you&apos;ve exported aren&apos;t affected.</p>
        <button type="button" className="btn btn-danger" onClick={onRequestClearArchive} disabled={memoirCount === 0}>Delete all memoirs</button>
      </section>
    </section>
  )
}
