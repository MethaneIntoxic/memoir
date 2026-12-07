import { useEffect, useState } from 'react'
import { msUntilNextLocalDay, todayDay } from '../day-date.ts'

/** The device's local day, kept current: it changes at local midnight and when the page becomes visible again. */
export function useToday(): string {
  const [today, setToday] = useState(todayDay)

  useEffect(() => {
    const syncToday = () => {
      const current = todayDay()
      setToday((previous) => (previous === current ? previous : current))
    }
    let timer = 0
    const arm = () => {
      timer = window.setTimeout(() => {
        syncToday()
        arm()
      }, msUntilNextLocalDay())
    }
    arm()
    const onVisible = () => {
      if (document.visibilityState === 'visible') syncToday()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  return today
}
