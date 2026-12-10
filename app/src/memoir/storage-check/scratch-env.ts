// The stand-ins the library check (docs/19-storage-that-grows.md, phase 5d) hands to the app's own library code, so that the real
// migration, lease and backup run over scratch databases and never over the person's library.
//
//  - a factory that answers to the two real database names but only ever opens the scratch databases behind them,
//  - a localStorage that lives in memory (the person's localStorage is never read or written),
//  - the Web Lock manager with every lock name moved under the scratch prefix, and a record of how long each lock was
//    queued and held (a lock of the same name as the app's would stall a real tab that is saving).

import { LIBRARY_DB_NAME } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { PAGE_LOCK_NAME } from './leftovers.ts'
import { SCRATCH_CLIENT, SCRATCH_LIBRARY, SCRATCH_PREFIX, ScratchGuardError, type ScratchFactory } from './scratch.ts'

/** The name the app's code asks for, and the scratch database that answers it. */
export const SCRATCH_NAME_FOR: Readonly<Record<string, string>> = {
  [OLD_LAYOUT.databaseName]: SCRATCH_CLIENT,
  [LIBRARY_DB_NAME]: SCRATCH_LIBRARY,
}

/**
 * An IndexedDB factory for the app's library code. `open('memoir.library')` opens the scratch library, `open('memoir.client')` the
 * scratch old layout, and any other name throws. It sits on top of the guarded factory, so even a wrong entry in the table above
 * could not reach a real database. `databases()` gives the scratch ones back under the names the app knows.
 */
export function createRenamingFactory(guarded: ScratchFactory): IDBFactory {
  const target = (name: string): string => {
    const scratch = SCRATCH_NAME_FOR[name]
    if (scratch === undefined) throw new ScratchGuardError(name)
    return scratch
  }
  const factory = {
    open(name: string, version?: number): IDBOpenDBRequest {
      return (version === undefined ? guarded.open(target(name)) : guarded.open(target(name), version)) as IDBOpenDBRequest
    },
    deleteDatabase(name: string): IDBOpenDBRequest {
      return guarded.deleteDatabase(target(name)) as IDBOpenDBRequest
    },
    cmp(a: unknown, b: unknown): number {
      return a === b ? 0 : (a as number) < (b as number) ? -1 : 1
    },
  } as unknown as IDBFactory & { databases?: IDBFactory['databases'] }
  if (typeof guarded.databases === 'function') {
    const list = guarded.databases.bind(guarded)
    factory.databases = async () => {
      const back = new Map(Object.entries(SCRATCH_NAME_FOR).map(([real, scratch]) => [scratch, real]))
      return (await list()).flatMap((entry) => {
        const real = typeof entry.name === 'string' ? back.get(entry.name) : undefined
        return real === undefined ? [] : [{ ...entry, name: real }]
      })
    }
  }
  return factory
}

/** A `Storage` in memory. The library check's markers and mirrors go here instead of the person's localStorage. */
export function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(String(key)) ?? null,
    setItem: (key: string, value: string) => {
      data.set(String(key), String(value))
    },
    removeItem: (key: string) => {
      data.delete(String(key))
    },
    clear: () => {
      data.clear()
    },
  } as Storage
}

export type LockManagerLike = {
  request: (name: string, ...rest: any[]) => Promise<any> // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** One request for a lock: when it was asked for, when it was granted and when it was let go (milliseconds on the caller's clock). */
export type LockEvent = { name: string; queuedAt: number; grantedAt: number | null; releasedAt: number | null }

export type TimedLocks = {
  /** What the app's modules take as `locks`. */
  locks: {
    request: {
      (name: string, options: { signal?: AbortSignal }, callback: () => unknown): Promise<unknown>
      (name: string, callback: () => unknown): Promise<unknown>
    }
  }
  events: LockEvent[]
}

/**
 * The page's Web Locks, with each name moved under the scratch prefix (`memoir.archive` becomes `memoir.storage-check.memoir.archive`)
 * and each request timed. Null where the browser has no Web Locks: the library code then takes its lease.
 */
export function createTimedLocks(manager: LockManagerLike | null | undefined, now: () => number): TimedLocks | null {
  if (!manager || typeof manager.request !== 'function') return null
  const events: LockEvent[] = []
  const request = (name: string, optionsOrCallback: { signal?: AbortSignal } | (() => unknown), maybeCallback?: () => unknown): Promise<unknown> => {
    // `locks.request(name, callback)` and `locks.request(name, options, callback)` are both legal, and the old layout uses the first.
    const options = typeof optionsOrCallback === 'function' ? {} : optionsOrCallback
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
    const event: LockEvent = { name, queuedAt: now(), grantedAt: null, releasedAt: null }
    events.push(event)
    return manager.request(`${SCRATCH_PREFIX}.${name}`, options, async () => {
      event.grantedAt = now()
      try {
        return await callback()
      } finally {
        event.releasedAt = now()
      }
    })
  }
  return { events, locks: { request: request as TimedLocks['locks']['request'] } }
}

/** The page globals the old layout reaches for by itself. In a browser: `window` and `navigator`. */
export type GlobalScope = { window: object; navigator: object }

/** What the page's globals are made to answer while the library check runs. `locks: undefined` leaves the page with no Web Locks. */
export type ShadowValues = { indexedDB: unknown; localStorage: unknown; locks: unknown }

/**
 * For as long as the library check runs, `window.indexedDB`, `window.localStorage` and `navigator.locks` answer with the scratch
 * stand-ins. The library facade, as the app uses it, falls back to the old layout (`storage.ts`) whenever it cannot see the
 * library, and `storage.ts` reads those three globals itself: without this, a failed look at the scratch library would send the
 * facade to the person's real `memoir.client`. With it, even that path lands in scratch, and a name that is not the app's two
 * is refused by the renaming factory. Returns the function that puts the page's own properties back (call it in a `finally`).
 */
export function shadowGlobals(scope: GlobalScope, values: ShadowValues): () => void {
  const targets: Array<[object, string, unknown]> = [
    [scope.window, 'indexedDB', values.indexedDB],
    [scope.window, 'localStorage', values.localStorage],
    [scope.navigator, 'locks', values.locks],
  ]
  const saved: Array<{ target: object; key: string; own: PropertyDescriptor | undefined }> = []
  for (const [target, key, value] of targets) {
    saved.push({ target, key, own: Object.getOwnPropertyDescriptor(target, key) })
    Object.defineProperty(target, key, { configurable: true, enumerable: true, get: () => value })
  }
  let restored = false
  return () => {
    if (restored) return
    restored = true
    for (const { target, key, own } of saved.reverse()) {
      if (own) Object.defineProperty(target, key, own)
      else delete (target as Record<string, unknown>)[key]
    }
  }
}

/**
 * An open storage-check page holds this lock for as long as it is open, so the app's cleanup of scratch leftovers (leftovers.ts), which
 * runs in any other tab, does not delete what a check is using. Returns the function that lets go. A browser with no Web Locks
 * holds nothing (the cleanup cannot ask there either).
 */
export function holdPageLock(manager: LockManagerLike | null | undefined): () => void {
  if (!manager || typeof manager.request !== 'function') return () => {}
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  try {
    void Promise.resolve(manager.request(PAGE_LOCK_NAME, {}, () => held)).catch(() => {})
  } catch {
    // No lock, no protection; the cleanup of another tab may then run beside this page.
  }
  return release
}
