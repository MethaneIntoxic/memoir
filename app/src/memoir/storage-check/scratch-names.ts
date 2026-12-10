// The names the storage-check page may use and the guard that enforces them (docs/19-storage-that-grows.md, phase 5d). This file is
// small on purpose and imports nothing at run time: `main.tsx` reaches it through `leftovers.ts` (the cleanup the app does after a launch),
// and the measurement code must not come with it.

import type { IDBFactoryLike } from './measure-core.mjs'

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

