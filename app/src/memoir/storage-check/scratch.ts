// What the hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is allowed to touch.
// The page may only open databases whose name is the scratch prefix or starts with it plus a
// dot. It is handed a guarded IndexedDB factory, so even a coding mistake cannot open `memoir.client` or
// `memoir.library`: the guard throws before the browser is asked. The names and the guard are in scratch-names.ts.

import { deleteDatabase, scratchDatabaseNames } from './measure-core.mjs'
import { SCRATCH_PREFIX, type ScratchFactory } from './scratch-names.ts'

export * from './scratch-names.ts'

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
