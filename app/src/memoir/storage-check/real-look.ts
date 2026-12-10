// The one place the storage-check page looks at the person's real databases (docs/19-storage-that-grows.md, 5.4 step 4 and the "For
// 5d" notes of 5a and 5b): `indexedDB.databases()` printed beside what a plain open finds, to show whether the listing is complete.
//
// It only reads. It never deletes, never starts a transaction of its own and never writes: a plain `open(name)` with no version, and
// where that would create the database (`upgradeneeded`) the open is aborted, which is what the library facade does at every launch
// (`peekLibraryMeta`). It reads nothing of the person's memoirs: names, versions, store names and the layout flag of `meta['library']`.

import { LIBRARY_DB_NAME, LIBRARY_META_KEY, peekLibraryMeta, type LibraryPeek } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { describeError } from './measure-core.mjs'

/** The real databases the look is allowed to open. Nothing else is ever asked for by this file. */
export const LOOKED_AT: readonly string[] = [OLD_LAYOUT.databaseName, LIBRARY_DB_NAME]

export type PlainOpen =
  | { state: 'present'; version: number; stores: string[] }
  | { state: 'absent' }
  | { state: 'error'; error: string }
  | { state: 'timeout' }

export type Listing =
  | { available: false }
  | { available: true; entries: Array<{ name: string; version: number | null }> }
  | { available: true; error: string; entries: [] }

export type RealLook = {
  listing: Listing
  /** The listing again after the looks: it must not have changed, or the look created something. */
  listingAfter: Listing
  opens: Array<{ name: string; open: PlainOpen }>
  library: LibraryPeek | null
}

const OPEN_TIMEOUT_MS = 5000

/** One open of `name` that cannot create it: no version is given, and an `upgradeneeded` (it did not exist) is aborted. */
export function plainOpen(factory: IDBFactory, name: string, timeoutMs: number = OPEN_TIMEOUT_MS): Promise<PlainOpen> {
  return new Promise((resolve) => {
    let done = false
    let absent = false
    const timer = setTimeout(() => finish({ state: 'timeout' }), timeoutMs)
    function finish(result: PlainOpen): void {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    let request: IDBOpenDBRequest
    try {
      request = factory.open(name)
    } catch (error) {
      finish({ state: 'error', error: describeError(error) })
      return
    }
    request.onupgradeneeded = () => {
      absent = true
      try {
        request.transaction?.abort()
      } catch {
        // Already finished.
      }
    }
    request.onsuccess = () => {
      const db = request.result
      const result: PlainOpen = { state: 'present', version: db.version, stores: Array.from(db.objectStoreNames) }
      db.close()
      finish(result)
    }
    request.onerror = () => finish(absent ? { state: 'absent' } : { state: 'error', error: describeError(request.error) })
    request.onblocked = () => finish({ state: 'error', error: 'blocked' })
  })
}

async function readListing(factory: IDBFactory): Promise<Listing> {
  if (typeof factory.databases !== 'function') return { available: false }
  try {
    const listed = await Promise.race([
      factory.databases(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out after 5 s')), OPEN_TIMEOUT_MS)),
    ])
    return {
      available: true,
      entries: (Array.isArray(listed) ? listed : []).map((entry) => ({ name: String(entry?.name), version: typeof entry?.version === 'number' ? entry.version : null })),
    }
  } catch (error) {
    return { available: true, error: describeError(error), entries: [] }
  }
}

/** Reads the listing, then does a plain open of each real name, then the facade's own look at `meta['library']`. */
export async function lookAtRealDatabases(factory: IDBFactory | null | undefined): Promise<RealLook | null> {
  if (!factory) return null
  const listing = await readListing(factory)
  const opens: RealLook['opens'] = []
  for (const name of LOOKED_AT) opens.push({ name, open: await plainOpen(factory, name) })
  const library: LibraryPeek = await peekLibraryMeta(factory, [LIBRARY_META_KEY], { trustListing: false }).catch((): LibraryPeek => ({ state: 'unreadable' }))
  return { listing, listingAfter: await readListing(factory), opens, library }
}

/** What the real library's meta record says about the layout, or why it cannot. */
function describeLibrary(peek: LibraryPeek | null): string {
  if (peek === null) return 'not looked at'
  if (peek.state !== 'present') return peek.state
  const meta = peek.values[LIBRARY_META_KEY]
  if (typeof meta !== 'object' || meta === null) return 'present, with no meta record'
  const { format, authoritative, origin, stats } = meta as { format?: unknown; authoritative?: unknown; origin?: unknown; stats?: { memoirs?: unknown } }
  return `present, format ${String(format)}, ${authoritative === true ? 'authoritative' : 'not authoritative'}, origin ${String(origin)}${typeof stats?.memoirs === 'number' ? `, ${stats.memoirs} memoirs` : ''}`
}

/**
 * Lines for the report: the listing, then each real name as the listing and a plain open see it, and a verdict on whether the listing
 * is complete for them. A name the open finds that the listing does not list is the case 5.4 step 4 is looking for.
 */
export function formatRealLook(look: RealLook | null): string[] {
  if (look === null) return ['indexedDB: not available in this page']
  const lines: string[] = []
  const { listing } = look
  const listed = new Map(listing.available ? listing.entries.map((entry) => [entry.name, entry.version]) : [])
  if (!listing.available) lines.push('indexedDB.databases(): not available on this engine (the facade falls back to an aborted open)')
  else if ('error' in listing) lines.push(`indexedDB.databases(): failed (${listing.error})`)
  else lines.push(`indexedDB.databases(): ${listing.entries.length === 0 ? 'empty' : listing.entries.map((entry) => `${entry.name} v${entry.version ?? '?'}`).join(', ')}`)
  let incomplete = 0
  let stale = 0
  for (const { name, open } of look.opens) {
    const inListing = listing.available && !('error' in listing) ? listed.has(name) : null
    const opened = open.state === 'present'
      ? `exists (v${open.version}, stores: ${open.stores.join(', ') || 'none'})`
      : open.state === 'absent' ? 'does not exist' : open.state === 'timeout' ? 'did not answer in 5 s' : `could not be opened (${open.error})`
    lines.push(`plain open of ${name}: ${opened}; listing: ${inListing === null ? 'n/a' : inListing ? 'lists it' : 'does not list it'}`)
    if (inListing === false && open.state === 'present') incomplete += 1
    if (inListing === true && open.state === 'absent') stale += 1
  }
  lines.push(`the facade's look at meta['library']: ${describeLibrary(look.library)}`)
  const names = (value: Listing): string => (value.available ? value.entries.map((entry) => `${entry.name}@${entry.version}`).sort().join(',') : '-')
  if (names(look.listingAfter) !== names(listing)) lines.push(`WARNING: the look changed the listing (now ${names(look.listingAfter) || 'empty'}): an aborted open left a database behind on this engine`)
  if (!listing.available || 'error' in listing) lines.push('listing check: cannot say (no usable listing)')
  else if (incomplete > 0) lines.push(`listing check: INCOMPLETE (${incomplete} database${incomplete === 1 ? '' : 's'} exist but are not listed)`)
  else if (stale > 0) lines.push(`listing check: STALE (${stale} listed database${stale === 1 ? '' : 's'} could not be opened)`)
  else lines.push('listing check: complete for the real databases (every one found by a plain open is listed, and none is listed that is missing)')
  return lines
}
