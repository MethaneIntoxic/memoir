// What the hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is allowed to touch, and how
// it is reached. The page may only open databases whose name is the scratch prefix or starts with it plus a
// dot. It is handed a guarded IndexedDB factory, so even a coding mistake cannot open `memoir.client` or
// `memoir.library`: the guard throws before the browser is asked.

import type { IDBFactoryLike } from './measure-core.mjs'

/** The one name every scratch database starts with. */
export const SCRATCH_PREFIX = 'memoir.storage-check'

/** The real databases. They are listed only so a test and the guard can say, by name, that they are off limits. */
export const PROTECTED_DATABASES: readonly string[] = ['memoir.client', 'memoir.library']

/** The address that opens the page. It is not linked from anywhere: you type it. */
export const STORAGE_CHECK_HASH = '#storage-check'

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

/** True for the address `#storage-check` (a trailing slash or other letter case is tolerated). */
export function isStorageCheckHash(hash: string): boolean {
  return hash.replace(/\/+$/, '').toLowerCase() === STORAGE_CHECK_HASH
}
