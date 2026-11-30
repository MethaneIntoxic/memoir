type StatusLineProps = {
  health: string
  stage: string
  isHostedWeb?: boolean
}

function readHealthState(health: string): 'ready' | 'warning' | 'checking' {
  const normalized = health.toLowerCase()

  if (normalized.includes('ready') || normalized.includes('running')) {
    return 'ready'
  }

  if (normalized.includes('checking') || normalized.includes('preparing')) {
    return 'checking'
  }

  return 'warning'
}

export function StatusLine({ health, stage, isHostedWeb = false }: StatusLineProps) {
  const healthState = readHealthState(health)
  const statusLabel = `On-device AI: ${health}. Current activity: ${stage}`
  const compactHealth = healthState === 'ready'
    ? 'Ready'
    : healthState === 'checking'
      ? health.toLowerCase().includes('preparing') ? 'Preparing' : 'Checking'
      : 'Unavailable'

  const isQuietHosted = isHostedWeb && healthState !== 'warning' && (stage === 'Idle' || !stage.trim())

  return (
    <section
      className={`status-line is-${healthState}${isQuietHosted ? ' is-quiet' : ''}`}
      aria-live="polite"
      aria-label={statusLabel}
    >
      <span className={`status-dot is-${healthState}`} aria-hidden="true" />
      <span className="status-copy">
        {isHostedWeb ? (
          <span title={health}>{healthState === 'warning' ? compactHealth : 'Press'}</span>
        ) : (
          <>
            <strong>On-device AI</strong>
            <span title={health}>{compactHealth}</span>
          </>
        )}
      </span>
      <span className="stage-copy">{stage}</span>
    </section>
  )
}
