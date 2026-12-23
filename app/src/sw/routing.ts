// Every decision the service worker makes, as plain functions, so it can be tested without a browser.
// The build strips the types and the `export` words and puts this text in front of worker.ts in sw.js, so
// this file must not import anything.

export const CACHE_PREFIX = 'memoir-shell-'

/** How long a page load waits for the network before the saved copy is shown. */
export const PAGE_TIMEOUT_MS = 3000

/**
 * `page`: a load of the app (network first). `asset`: a file named by its content (saved copy first).
 * `shell`: an icon or the manifest (network first). `bypass`: the worker does not touch it at all.
 */
export type Route = 'page' | 'asset' | 'shell' | 'bypass'

export function routeRequest(
  request: { method: string; url: string; mode: string },
  scope: string,
  precached: readonly string[],
): Route {
  if (request.method !== 'GET') return 'bypass'
  const url = new URL(request.url)
  const base = new URL(scope)
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return 'bypass'
  const path = url.pathname.slice(base.pathname.length)
  // The writing service is never answered from here, whatever is saved.
  if (path === 'api' || path.startsWith('api/') || path === 'sw.js') return 'bypass'
  if (request.mode === 'navigate') {
    // Opening a file (a picture, say) is not opening the app.
    return path === '' || path === 'index.html' || !path.split('/').pop()?.includes('.') ? 'page' : 'bypass'
  }
  if (path.startsWith('assets/')) return 'asset'
  return precached.includes(path) ? 'shell' : 'bypass'
}

/**
 * Whether a response may be saved under `path` ('./' is the page). The site answers a missing file with the
 * page itself and status 200, so HTML under any other name is an error too.
 */
export function mayStore(path: string, response: { status: number; type: string }, contentType: string | null): boolean {
  if (response.status !== 200 || response.type === 'opaque' || response.type === 'opaqueredirect') return false
  const isHtml = /^text\/html/i.test(contentType ?? '')
  return path === './' ? isHtml : !isHtml
}

/**
 * Whether the site has stopped having a service worker, judged from asking for sw.js: not found, or the
 * page served in its place. Anything else (a server error, say) is not proof.
 */
export function workerIsGone(status: number, contentType: string | null): boolean {
  if (status === 404 || status === 410) return true
  return status === 200 && /^text\/html/i.test(contentType ?? '')
}

export type SavedCache = { name: string; savedAt: number | null }

/** The cache whose page is shown when the network cannot give one: the last one that was saved completely. */
export function newestCache(caches: readonly SavedCache[]): string | null {
  let newest: SavedCache | null = null
  for (const cache of caches) {
    if (cache.savedAt !== null && (newest?.savedAt ?? -1) < cache.savedAt) newest = cache
  }
  return newest?.name ?? null
}

/**
 * The caches to remove when the worker `current` takes over. A tab still open on an older build asks for
 * that build's files by name, so while any window is open the build before this one is kept; the next
 * takeover removes it. A newer build's cache is never removed, and an unfinished one only when nothing is
 * still filling it.
 */
export function cachesToDelete(
  caches: readonly SavedCache[],
  current: string,
  state: { windowsOpen: boolean; installing: boolean },
): string[] {
  const own = caches.filter(({ name }) => name.startsWith(CACHE_PREFIX) && name !== current)
  const currentSavedAt = caches.find(({ name }) => name === current)?.savedAt ?? 0
  const older = own.filter(({ savedAt }) => savedAt !== null && savedAt <= currentSavedAt)
  const previous = state.windowsOpen ? newestCache(older) : null
  return own
    .filter((cache) => (cache.savedAt === null ? !state.installing : older.includes(cache) && cache.name !== previous))
    .map(({ name }) => name)
}
