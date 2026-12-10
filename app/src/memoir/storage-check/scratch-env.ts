// The stand-ins the library check (docs/19-storage-that-grows.md, phase 5d) hands to the app's own library code, so that the real
// migration, lease and backup run over scratch databases and never over the person's library.
//
//  - a factory that answers to the two real database names but only ever opens the scratch databases behind them,
//  - a localStorage that lives in memory (the person's localStorage is never read or written),
//  - the Web Lock manager with every lock name moved under the scratch prefix, and a record of how long each lock was
//    queued and held (a lock of the same name as the app's would stall a real tab that is saving).

import { LIBRARY_DB_NAME } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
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
  locks: { request: (name: string, options: { signal?: AbortSignal }, callback: () => unknown) => Promise<unknown> }
  events: LockEvent[]
}

/**
 * The page's Web Locks, with each name moved under the scratch prefix (`memoir.archive` becomes `memoir.storage-check.memoir.archive`)
 * and each request timed. Null where the browser has no Web Locks: the library code then takes its lease.
 */
export function createTimedLocks(manager: LockManagerLike | null | undefined, now: () => number): TimedLocks | null {
  if (!manager || typeof manager.request !== 'function') return null
  const events: LockEvent[] = []
  return {
    events,
    locks: {
      request(name, options, callback) {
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
      },
    },
  }
}
