import type { ChangeEvent, ReactNode } from 'react'
import type { HealthState } from './health.ts'
import {
  ArrowRightIcon,
  BookOpenIcon,
  CpuIcon,
  DownloadSimpleIcon,
  ShieldCheckIcon,
  SparkleIcon,
} from './icons.tsx'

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

function SettingRow({
  icon,
  label,
  value,
  onClick,
  disabled = false,
  danger = false,
}: {
  icon: ReactNode
  label: string
  value?: string
  onClick?: () => void
  disabled?: boolean
  danger?: boolean
}) {
  const content = (
    <>
      <span className="settings-row-icon">{icon}</span>
      <span className="settings-row-label">{label}</span>
      {value ? <span className="settings-row-value">{value}</span> : onClick ? <ArrowRightIcon aria-hidden="true" /> : null}
    </>
  )

  if (!onClick) {
    return <div className={danger ? 'settings-row is-danger' : 'settings-row'}>{content}</div>
  }

  return (
    <button
      type="button"
      className={danger ? 'settings-row is-danger' : 'settings-row'}
      onClick={onClick}
      disabled={disabled}
    >
      {content}
    </button>
  )
}

export function SettingsScreen({
  health,
  isEdgeAi = false,
  memoirCount,
  showDebugUi,
  hasDraft,
  onRefreshHealth,
  onOpenSampleRoll,
  onExportDiagnostics,
  onRequestClearArchive,
}: SettingsScreenProps) {
  return (
    <section className="screen is-read settings-screen">
      <h1 className="screen-title">Settings</h1>
      <SettingRow icon={<CpuIcon aria-hidden="true" />} label="Local AI status" value="Check again" onClick={onRefreshHealth} />
      <p role="status">{health}</p>
      <SettingRow icon={<ShieldCheckIcon aria-hidden="true" />} label="Privacy" value={isEdgeAi ? 'Not stored' : 'This device only'} />
      <SettingRow icon={<BookOpenIcon aria-hidden="true" />} label="Saved memoirs" value={String(memoirCount)} />
      <SettingRow icon={<SparkleIcon aria-hidden="true" />} label="Open the example" onClick={onOpenSampleRoll} />
      {showDebugUi ? (
        <SettingRow icon={<DownloadSimpleIcon aria-hidden="true" />} label="Export diagnostics" onClick={onExportDiagnostics} disabled={!hasDraft} />
      ) : null}
      <button type="button" className="btn btn-danger" onClick={onRequestClearArchive} disabled={memoirCount === 0}>
        Delete all memoirs
      </button>
    </section>
  )
}
