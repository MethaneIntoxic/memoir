// The small cleanup the app does for the storage-check page (docs/19-storage-that-grows.md, phase 5d, review round 1).
//
// A check that the phone killed can leave scratch databases behind (up to 120 MiB from the size probe, about twice the old record from a
// migration). They count against the person's quota until the page is opened again, which may be never. So after a launch, when the
// app is idle, the app asks `indexedDB.databases()` for the databases named `memoir.storage-check*` and deletes those.
//
// It is kept tiny and apart from the measurement code on purpose: `main.tsx` imports this file, and it imports only scratch-names.ts.
//  - It never opens a database and never guesses a name: where the browser has no `databases()` it does nothing at all.
//  - It reaches the browser only through the guard, which refuses every name but the scratch ones (`memoir.client` and
//    `memoir.library` throw before the browser is asked).
//  - It does nothing while a storage-check page is open in another tab: that page holds the Web Lock below for as long as it is open.
//  - It never throws.

import { guardScratchIndexedDB, SCRATCH_PREFIX } from './scratch-names.ts'

/** Held by an open storage-check page. The cleanup of the app leaves the scratch databases alone while somebody holds it. */
export const PAGE_LOCK_NAME = `${SCRATCH_PREFIX}.page-open`

type LockManagerLike = { request: (name: string, options: { ifAvailable: boolean }, callback: (lock: unknown) => unknown) => Promise<unknown> }

export type LeftoversEnv = {
  indexedDB?: (IDBFactory & { databases?: IDBFactory['databases'] }) | null
  locks?: LockManagerLike | null
}

function deleteOne(factory: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const request = factory.deleteDatabase(name)
      // A blocked delete is finished by the browser once the other tab lets go; there is nothing to wait for.
      request.onsuccess = () => resolve()
      request.onerror = () => resolve()
      request.onblocked = () => resolve()
    } catch {
      resolve()
    }
  })
}

/** Deletes every listed scratch database. Returns how many it asked to delete. Never throws. */
export async function removeScratchLeftovers(env: LeftoversEnv): Promise<number> {
  try {
    const factory = env.indexedDB
    if (!factory || typeof factory.databases !== 'function') return 0
    const guarded = guardScratchIndexedDB(factory)
    const listed = await guarded.databases!()
    const names = [...new Set(listed.flatMap((entry) => (typeof entry.name === 'string' ? [entry.name] : [])))]
    if (names.length === 0) return 0
    const removeAll = async () => {
      await Promise.all(names.map((name) => deleteOne(guarded as unknown as IDBFactory, name)))
      return names.length
    }
    const locks = env.locks
    if (!locks || typeof locks.request !== 'function') return await removeAll()
    // No lock: a storage-check page in another tab is running on these right now. With it, it is held until the deletes are done, so a
    // page that opens meanwhile does not get it in between.
    return (await locks.request(PAGE_LOCK_NAME, { ifAvailable: true }, (lock) => (lock === null ? 0 : removeAll()))) as number
  } catch {
    return 0
  }
}

type PageLike = {
  indexedDB?: LeftoversEnv['indexedDB']
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => unknown
  setTimeout: (callback: () => void, ms: number) => unknown
}

/**
 * After a launch, once the app is idle (some seconds on, in an idle callback where the browser has one), removes what an earlier
 * storage-check left. Reads the page's globals only when it runs, inside a try, so a browser that refuses them costs nothing.
 */
export function scheduleScratchLeftovers(page: PageLike, nav: { locks?: LeftoversEnv['locks'] }, delayMs = 8000): void {
  page.setTimeout(() => {
    const run = () => {
      let env: LeftoversEnv
      try {
        env = { indexedDB: page.indexedDB ?? null, locks: nav.locks ?? null }
      } catch {
        return
      }
      void removeScratchLeftovers(env)
    }
    if (typeof page.requestIdleCallback === 'function') page.requestIdleCallback(run, { timeout: 10000 })
    else run()
  }, delayMs)
}
