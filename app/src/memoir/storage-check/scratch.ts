// What the hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is allowed to touch.
// The page may only open databases whose name is the scratch prefix or starts with it plus a
// dot. It is handed a guarded IndexedDB factory, so even a coding mistake cannot open `memoir.client` or
// `memoir.library`: the guard throws before the browser is asked.

import { deleteDatabase, scratchDatabaseNames, type IDBFactoryLike } from './measure-core.mjs'

/** The one name every scratch database starts with. */
export const SCRATCH_PREFIX = 'memoir.storage-check'

/** The scratch stand-ins for the two real databases, used by the library check (the old layout and the new one). */
export const SCRATCH_CLIENT = `${SCRATCH_PREFIX}.client`
export const SCRATCH_LIBRARY = `${SCRATCH_PREFIX}.library`

/** The real databases. They are listed only so a test and the guard can say, by name, that they are off limits. */
export const PROTECTED_DATABASES: readonly string[] = ['memoir.client', 'memoir.library']

export class ScratchGuardError extends Error {
  constructor(name: unknown) {
    super(`storage-check may only use databases named ${SCRATCH_PREFIX} or ${SCRATCH_PREFIX}.*, not ${JSON.stringify(name)}`)
    this.name = 'ScratchGuardError'
  }
}

export function isScratchDatabaseName(name: unknown): boolean {
  if (typeof name !== 'string') return false
  if (PROTECTED_DATABASES.includes(name)) return false
  if (name === SCRATCH_PREFIX) return true
  return name.startsWith(`${SCRATCH_PREFIX}.`) && /^[A-Za-z0-9.-]+$/.test(name.slice(SCRATCH_PREFIX.length + 1))
}

export type ScratchFactory = IDBFactoryLike & {
  /** Only the scratch databases of the listing, whatever else the origin holds. Missing where the engine has no `databases()`. */
  databases?: () => Promise<Array<{ name?: string; version?: number }>>
}

/** An IndexedDB factory that only opens or deletes scratch databases. Anything else throws ScratchGuardError. */
export function guardScratchIndexedDB(real: IDBFactoryLike & { databases?: IDBFactory['databases'] }): ScratchFactory {
  const guarded: ScratchFactory = {
    open(name: string, version?: number): IDBOpenDBRequest {
      if (!isScratchDatabaseName(name)) throw new ScratchGuardError(name)
      return version === undefined ? real.open(name) : real.open(name, version)
    },
    deleteDatabase(name: string): IDBOpenDBRequest {
      if (!isScratchDatabaseName(name)) throw new ScratchGuardError(name)
      return real.deleteDatabase(name)
    },
  } as ScratchFactory
  if (typeof real.databases === 'function') {
    guarded.databases = async () => {
      const listed = await real.databases!()
      return Array.isArray(listed) ? listed.filter((entry) => isScratchDatabaseName(entry?.name)) : []
    }
  }
  return guarded
}

export type ScratchCleanup = { total: number; found: number | null; removed: number; pending: number; failed: number; line: string }

/**
 * Deletes every scratch database, whoever left it behind (a probe the phone killed, an older load of the page): the known names, and
 * any other scratch name the engine lists. Takes the guarded factory, so it cannot touch anything else. A delete that stays blocked
 * because another tab holds the database is "pending", not a failure: the browser finishes it when that tab closes it.
 */
export async function cleanScratchDatabases(indexedDB: ScratchFactory, timeoutMs?: number): Promise<ScratchCleanup> {
  let listed: string[] | null = null
  if (typeof indexedDB.databases === 'function') {
    try {
      listed = (await indexedDB.databases()).flatMap((entry) => (typeof entry.name === 'string' ? [entry.name] : []))
    } catch {
      listed = null
    }
  }
  const names = [...new Set([...scratchDatabaseNames(SCRATCH_PREFIX), ...(listed ?? [])])]
  const outcomes = await Promise.all(names.map((name) => deleteDatabase(indexedDB, name, timeoutMs)))
  const removed = outcomes.filter((o) => o === 'deleted').length
  const pending = outcomes.filter((o) => o === 'blocked' || o === 'timeout').length
  const failed = outcomes.length - removed - pending
  const found = listed === null ? null : listed.length
  let line = found === null
    ? `scratch databases: this browser cannot list databases, so ${outcomes.length} known names were asked to be deleted`
    : `scratch databases left from an earlier load: ${found}${found > 0 ? ` (${listed!.join(', ')})` : ''}`
  if (pending > 0) line += `; ${pending} still pending (another tab has them open; the browser deletes them when it closes)`
  if (failed > 0) line += `; ${failed} could not be removed`
  return { total: outcomes.length, found, removed, pending, failed, line }
}
