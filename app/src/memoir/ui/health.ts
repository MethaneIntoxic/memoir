export type HealthState = 'ready' | 'checking' | 'warning'

/** Classifies the plain-language runtime health sentence produced in App. */
export function readHealthState(health: string): HealthState {
  const normalized = health.toLowerCase()

  if (normalized.includes('checking') || normalized.includes('preparing')) {
    return 'checking'
  }

  if (normalized.includes('ready')) {
    return 'ready'
  }

  return 'warning'
}
