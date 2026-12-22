import type { LibraryFacade } from './library-facade.ts'

/*
 * When the facade looks again (docs/19 3.6 "Every run": at app start, on window focus, and from an idle callback,
 * coalesced; the scrub "at the next idle moment while the app is open, then daily"). The launch itself already did the
 * run of 3.6 (`LibraryFacade.start`); this is the recurring part.
 */

const DAY_MS = 24 * 60 * 60 * 1000

export type MaintenanceEnv = {
  /** Where `focus` and `visibilitychange` are heard. Default `window`. */
  target?: { addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void } | null
  /** True while the tab is in the background. Default `document.hidden`. */
  hidden?: () => boolean
  now?: () => number
  setTimeout?: (run: () => void, ms: number) => unknown
  clearTimeout?: (id: unknown) => void
  /** The next idle moment, or a short wait where there is no `requestIdleCallback`. */
  idle?: (run: () => void) => unknown
  /** Looking again on a focus is not done more often than this. Default one minute. */
  minGapMs?: number
  /** The scrub runs once at the first idle moment, then this often while the app stays open. Default one day. */
  tidyEveryMs?: number
}

/**
 * `maintain()` when the tab comes back (at most once a minute, never twice at once), and `tidy()` (the scrub of deleted
 * memoirs) at the first idle moment and then daily. Returns the function that stops it. Nothing here throws: the facade
 * keeps its own state for what went wrong.
 */
export function scheduleLibraryMaintenance(facade: LibraryFacade, env: MaintenanceEnv = {}): () => void {
  const target = env.target !== undefined ? env.target : typeof window === 'undefined' ? null : window
  const hidden = env.hidden ?? (() => typeof document !== 'undefined' && document.hidden)
  const clock = env.now ?? (() => Date.now())
  const later = env.setTimeout ?? ((run, ms) => setTimeout(run, ms))
  const cancel = env.clearTimeout ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const idle = env.idle ?? ((run) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(run) : setTimeout(run, 5000)))
  const minGap = env.minGapMs ?? 60_000
  const every = env.tidyEveryMs ?? DAY_MS
  let stopped = false
  let lastLook = Number.NEGATIVE_INFINITY
  let looking = false
  let tidyTimer: unknown = null

  const look = () => {
    if (stopped || looking || hidden() || clock() - lastLook < minGap) return
    looking = true
    lastLook = clock()
    facade.maintain().catch(() => undefined).finally(() => {
      looking = false
    })
  }

  const tidy = () => {
    if (stopped) return
    facade.tidy().catch(() => undefined).finally(() => {
      if (!stopped) tidyTimer = later(tidy, every)
    })
  }

  target?.addEventListener('focus', look)
  target?.addEventListener('visibilitychange', look)
  void facade.start().then(() => {
    if (!stopped) idle(tidy)
  }, () => undefined)
  return () => {
    stopped = true
    target?.removeEventListener('focus', look)
    target?.removeEventListener('visibilitychange', look)
    if (tidyTimer !== null) cancel(tidyTimer)
  }
}
