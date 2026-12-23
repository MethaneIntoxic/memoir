import { useEffect, useEffectEvent, useSyncExternalStore } from 'react'

export const OFFLINE_WRITING_NOTE = "You're offline. Writing needs a connection."

function subscribe(change: () => void): () => void {
  window.addEventListener('online', change)
  window.addEventListener('offline', change)
  return () => {
    window.removeEventListener('online', change)
    window.removeEventListener('offline', change)
  }
}

export function useOnline(): boolean {
  return useSyncExternalStore(subscribe, () => navigator.onLine, () => true)
}

export type WritingSite = {
  platform: string
  packagedDesktop: boolean
  /** What the writing service last said it is, or '' when it has not answered. */
  runtime: string
  apiBase: string
}

/**
 * The note for the hosted site with no connection, or null. A writer on the person's own machine or phone
 * works offline. A page opened offline has had no answer from its service, so '' counts as hosted.
 */
export function offlineWritingNote(online: boolean, site: WritingSite): string | null {
  if (online || site.platform !== 'web' || site.packagedDesktop) return null
  if (!/^\/(?!\/)/.test(site.apiBase.trim())) return null
  return site.runtime === '' || site.runtime === 'cloudflare-workers-ai' ? OFFLINE_WRITING_NOTE : null
}

/** `onReconnect` asks the writing service again, so what was learned without a connection does not stay on screen. */
export function useOfflineWritingNote(site: WritingSite, onReconnect: () => void): string | null {
  const online = useOnline()
  const reconnected = useEffectEvent(onReconnect)
  useEffect(() => {
    const listener = () => reconnected()
    window.addEventListener('online', listener)
    return () => window.removeEventListener('online', listener)
  }, [])
  return offlineWritingNote(online, site)
}
