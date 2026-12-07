// What the hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is allowed to touch.
// The page may only open databases whose name is the scratch prefix or starts with it plus a
// dot. It is handed a guarded IndexedDB factory, so even a coding mistake cannot open `memoir.client` or
// `memoir.library`: the guard throws before the browser is asked.

import { deleteDatabase, scratchDatabaseNames, type IDBFactoryLike } from './measure-core.mjs'

/** The one name every scratch database starts with. */
export const SCRATCH_PREFIX = 'memoir.storage-check'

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

/** An IndexedDB factory that only opens or deletes scratch databases. Anything else throws ScratchGuardError. */
export function guardScratchIndexedDB(real: IDBFactoryLike): IDBFactoryLike {
  return {
    open(name: string, version?: number): IDBOpenDBRequest {
      if (!isScratchDatabaseName(name)) throw new ScratchGuardError(name)
      return version === undefined ? real.open(name) : real.open(name, version)
    },
    deleteDatabase(name: string): IDBOpenDBRequest {
      if (!isScratchDatabaseName(name)) throw new ScratchGuardError(name)
      return real.deleteDatabase(name)
    },
  } as IDBFactoryLike
}

export type ScratchCleanup = { total: number; removed: number; pending: number; failed: number; line: string }

/**
 * Deletes every scratch database, whoever left it behind (a probe the phone killed, an older load of the page).
 * Takes the guarded factory, so it cannot touch anything else. A delete that stays blocked because another tab
 * holds the database is "pending", not a failure: the browser finishes it when that tab closes it.
 */
export async function cleanScratchDatabases(indexedDB: IDBFactoryLike, timeoutMs?: number): Promise<ScratchCleanup> {
  const names = scratchDatabaseNames(SCRATCH_PREFIX)
  const outcomes = await Promise.all(names.map((name) => deleteDatabase(indexedDB, name, timeoutMs)))
  const removed = outcomes.filter((o) => o === 'deleted').length
  const pending = outcomes.filter((o) => o === 'blocked' || o === 'timeout').length
  const failed = outcomes.length - removed - pending
  let line = `scratch databases removed: ${removed} of ${outcomes.length}`
  if (pending > 0) line += `, ${pending} still pending (another tab has them open; the browser deletes them when it closes)`
  if (failed > 0) line += `, ${failed} could not be removed`
  return { total: outcomes.length, removed, pending, failed, line }
}
