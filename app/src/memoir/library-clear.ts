import { createId } from './ids.ts'
import {
  IMPORTS_KEY,
  NOTICES_KEY,
  RESTORED_COPIES_KEY,
  SALVAGE_INDEX_KEY,
  SCRUB_KEY,
} from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  idbRequest,
  idbTransactionDone,
  isLibraryPendingClearMarker,
  isOlderThanClear,
  LIBRARY_META_KEY,
  LIBRARY_PENDING_CLEAR_KEY,
  libraryGate,
  LibraryOpenError,
  LibraryClearPendingError,
  LibraryReadOnlyError,
  MIGRATION_KEY,
  newLibraryMeta,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
  withLibraryLock,
} from './library-store.ts'
import type {
  ClearIntent,
  ImportsState,
  ClearMarker,
  LibraryHandle,
  LibraryMeta,
  LibraryStore,
  LockRequester,
  Notice,
} from './library-store.ts'
import { isOldPendingClearMarker, OLD_LAYOUT, PartialArchiveClearError } from './storage.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'

/**
 * Phase D of docs/19 (storage that grows), 3.11: Delete all and the pending-clear marker, the replay of one that
 * did not finish, the detection of an older build's Delete all, and the two answers its notice will call.
 *
 * The storage layer only. The facade (`library-facade.ts`, 5a) wires it, runs `open()` before the
 * first read or write, and the app shows the notice. Every operation here takes the Web Lock `memoir.archive` once and
 * uses lock-free steps inside (Web Locks are not reentrant), so it is the one place that touches `memoir.client`
 * and `memoir.library` under one lock.
 *
 * The order of a Delete all (the library is authoritative; the not-authoritative variant differs where noted):
 *
 *   1. one transaction in `memoir.library` puts `meta['clear-intent'] = { marker: 'v2:<uuid>', at, mode }`; then
 *      localStorage `memoir.library.pending-clear` gets the marker when there is a localStorage. If step 1 fails
 *      nothing has changed.
 *   2. remove the localStorage archive keys (`memoir.archive.v2`, `.v1`, `.corrupt`) and the old v1 marker.
 *   3. one transaction in `memoir.client`: `clear()` the whole store and put a fresh sentinel (no sentinel in the
 *      not-authoritative mode).
 *   4. one transaction in `memoir.library`: clear the stores, delete the small records that hold titles or ids,
 *      reset the statistics, set `clearedAt`, write `meta['clear-receipt']`, delete `meta['clear-intent']`.
 *   5. remove the v2 marker.
 *
 * Every step can be repeated, so a crash anywhere is finished by `open()` (the replay). Until it has finished, no
 * write to either layout is accepted (`LibraryClearPendingError` from `handle.write`, and from `storage.ts`'s
 * writers), and `list()` reports `clearPending` with nothing in it.
 *
 * Nothing may keep the library's own copy alive: a step 2 key that cannot be removed is reported, not waited on;
 * a `memoir.client` that cannot be cleared is deleted instead (`deleteDatabase`); and if that fails too, step 4 still
 * clears `memoir.library` but leaves the intent in place (`clientPending`), so the replay tries step 3 again and
 * the old layout stays closed to writes until it has worked.
 */

// ---------------------------------------------------------------------------------------------------
// Names

export { isLibraryPendingClearMarker, isOlderThanClear, LIBRARY_PENDING_CLEAR_KEY }
/** localStorage mirrors of the migration state (3.5, 4a). A not-authoritative Delete all resets them with the state. */
export const MIGRATION_ATTEMPTS_KEY = 'memoir.migration.attempts.v1'
export const MIGRATION_BLOCKED_KEY = 'memoir.migration.blocked.v1'

/** The meta records a Delete all deletes by name (the stores are cleared whole). */
const CLEARED_META_KEYS = [IMPORTS_KEY, NOTICES_KEY, SCRUB_KEY, SALVAGE_INDEX_KEY, RESTORED_COPIES_KEY] as const
const CLEARED_STORES = [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES] as const

// ---------------------------------------------------------------------------------------------------
// The sentinel (3.6, 3.7)

export const NOTICE_MEMOIR_TITLE = 'Update Memoir to see your library'
/** A 1 by 1 transparent PNG. The notice memoir needs one photo to pass every shipped `parseMemoir`. */
const PLACEHOLDER_PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/**
 * The record an older build finds in `memoir.client` once the library has moved: one valid memoir that says the
 * library is safe and an update is needed (3.7), under the reserved id, with no seal and no text of the person's.
 * `v4` is what tells a later run that this is a sentinel. Delete all and 4b both write it, so it lives here once.
 */
export function buildSentinel({ at, migrationId, fallbackRevision }: { at: string; migrationId: string; fallbackRevision?: string }) {
  return {
    version: 3 as const,
    updatedAt: at,
    memoirs: [{
      id: NOTICE_MEMOIR_ID,
      createdAt: at,
      updatedAt: at,
      title: NOTICE_MEMOIR_TITLE,
      summary: 'Your library is safe on this device. This version of Memoir is too old to open it.',
      quote: 'Update Memoir to see your library.',
      tone: 'diary' as const,
      theme: 'soft-archive' as const,
      notes: 'Nothing was lost. Update Memoir and your memoirs will be here.',
      musicCue: '',
      assets: [{ id: 'notice-photo', name: 'notice.png', dataUrl: PLACEHOLDER_PHOTO, width: 1, height: 1 }],
      sections: [{
        id: 'notice-section',
        assetId: 'notice-photo',
        caption: 'Update Memoir',
        body: 'Your library is safe on this device. Update Memoir to see it again.',
      }],
      diagnostics: { backend: 'local-prototype', model: 'unknown', reason: 'Update notice' },
    }],
    // The revision of the localStorage fallback the old record had applied: an older build compares it with the key it
    // finds in localStorage, and must not prefer a stale fallback over the sentinel (3.6 step 4, 3.4).
    ...(fallbackRevision === undefined ? {} : { fallbackRevision }),
    v4: { migrationId, at },
  }
}

/**
 * Whether an old-layout live record is a sentinel: version 3, `v4.migrationId`, and the notice memoir as its only
 * memoir (3.6, "Peek at the live record"). An older build that saves over a sentinel drops `v4` (its `parseMemoir`
 * path rewrites the envelope), so what it leaves is not one: that is a snapshot for 4b to collect. The migration (4a)
 * and the retire step (4b) both ask, so it lives next to `buildSentinel`.
 */
export function isSentinel(value: unknown): boolean {
  if (!isRecord(value) || value.version !== 3 || !isRecord(value.v4) || typeof value.v4.migrationId !== 'string') return false
  const memoirs = value.memoirs
  return Array.isArray(memoirs) && memoirs.length === 1 && isRecord(memoirs[0]) && memoirs[0].id === NOTICE_MEMOIR_ID
}

// ---------------------------------------------------------------------------------------------------
// Public types

export type LibraryClearOptions = {
  store: LibraryStore
  /**
   * `navigator.locks` or a stand-in; `null` runs without a lock. Default: the global one, when there is one. Without Web Locks Delete
   * all takes no lease either (4c): its intent is what stops a migration or an import run that is in the middle of its work.
   */
  locks?: LockRequester | null
  /** Where `memoir.client` is. Default: the global `indexedDB`, when there is one. */
  indexedDB?: IDBFactory | null
  /** The localStorage with the marker and the fallback keys; `null` for none. Default: `window.localStorage`, when it can be reached. */
  localStorage?: Storage | null
  now?: () => Date
  createId?: () => string
  /**
   * How long to wait for an open or a delete of `memoir.client` before giving that step up for now (default
   * `CLIENT_TIMEOUT_MS`). The Web Lock is held meanwhile, so this is how long a tab can be frozen by another one.
   */
  clientTimeoutMs?: number
}

export type DeleteAllMode = ClearIntent['mode']

export type DeleteAllResult = {
  marker: string
  /** The mode it ran in: the library's own, which is the recorded one unless the library changed in between. */
  mode: DeleteAllMode
  /** True when this call found a Delete all that was already begun and finished that one. */
  resumed: boolean
  /**
   * localStorage keys that could not be removed (step 2). The Delete all is finished anyway: a localStorage that
   * throws cannot be read for the library either, and waiting for it would keep the library closed forever.
   */
  localKeysLeft: string[]
}

/**
 * Delete all has begun (the intent is in the database) and could not finish, and nothing had been cleared when it
 * stopped. It is not "nothing changed": the replay on the next open finishes it, as the person asked, and until
 * then writes are refused. `cause` is what stopped it. (When something was already cleared the error is
 * `PartialArchiveClearError` instead, with the same promise.)
 */
export class LibraryClearIncompleteError extends Error {
  constructor(cause: unknown) {
    super('Delete all has begun but could not finish. It will finish the next time Memoir opens.', { cause })
    this.name = 'LibraryClearIncompleteError'
  }
}

export type LibraryClearOpenResult = {
  /** A Delete all that was pending (an intent, or a v2 marker without its receipt) was completed. */
  replayed: boolean
  /**
   * Whether the old record was looked at. False when the library is not authoritative (there is no sentinel to
   * keep), is closed to this build, or `memoir.client` could not be opened.
   */
  checked: boolean
  /** `memoir.client` did not exist before this run, so a sentinel was written without a word (3.11). */
  sentinelWritten: boolean
  /** The notice `old-delete-all` was raised by this run (it may also be open from an earlier one). */
  raised: boolean
  /** Every notice in `meta['notices']` after this run. */
  notices: Notice[]
}

export type LibraryClear = {
  /**
   * Delete all (3.11). Once its intent is written it never fails with "nothing changed": it rejects with
   * `PartialArchiveClearError` when something was cleared and it stopped, or `LibraryClearIncompleteError` when not,
   * and either way the replay (`open()`) finishes it. An error before the intent is written is the plain error and
   * nothing has changed. Rejects with `LibraryReadOnlyError` for a library at a newer format. A library whose record
   * this build cannot read is cleared as a fresh not-authoritative one.
   */
  deleteAll(): Promise<DeleteAllResult>
  /**
   * Run on every open, before the first read or write: completes a pending Delete all, then looks for an older
   * build's Delete all (the live record of `memoir.client` missing) and raises `old-delete-all` in
   * `meta['notices']`, which `list()` reports. Rejects if a pending Delete all could not be finished; the person's
   * library is then still closed to writes, and calling it again retries.
   */
  open(): Promise<LibraryClearOpenResult>
  /**
   * The notice's Keep: remove the v1 marker, put the sentinel back (when nothing else is in the old record), mark the notice `kept`.
   * Rejects with `LibraryClearPendingError`, touching nothing, while a Delete all of this layout is unfinished: that Delete all removes
   * everything, so "keep" would be a false answer. `open()` finishes it.
   */
  keepAfterOldDeleteAll(): Promise<void>
  /**
   * The notice's Remove all: the new Delete all, which also removes the v1 marker and every notice. With a Delete all already unfinished
   * it does not refuse: it finishes that one, which is what the answer asks for.
   */
  removeAfterOldDeleteAll(): Promise<DeleteAllResult>
}

// ---------------------------------------------------------------------------------------------------
// Helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ZERO_STATS: LibraryMeta['stats'] = { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }

/** What `meta['imports']` says after Delete all in an authoritative library: no `pre-v4`, nothing collected, nothing held. */
const EMPTY_IMPORTS = (): ImportsState => ({ preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })

type Progress = { changed: boolean }

type ClientOpen = { db: IDBDatabase; created: boolean }

/** How long an open or a delete of `memoir.client` is waited for, by default. */
export const CLIENT_TIMEOUT_MS = 5000

/** An open or a delete of `memoir.client` that did not answer in time (another connection never lets go). */
export class ClientTimeoutError extends Error {
  constructor(what: 'open' | 'delete') {
    super(`memoir.client did not ${what} in time. Another tab may be holding it.`)
    this.name = 'ClientTimeoutError'
  }
}

/**
 * A request that is given up on after `ms`. IndexedDB queues an open behind a delete that another connection is
 * blocking, and the queue does not move until that connection closes, so waiting for it would hold the Web Lock
 * (and so the tab) for as long as the other tab does. The request is not cancelled: `onLate` gets what it
 * produces if it does come through, so a connection that opens late is closed again.
 */
function withTimeout<T>(
  ms: number,
  what: 'open' | 'delete',
  start: (settle: { resolve: (value: T) => void; reject: (error: unknown) => void; late: () => boolean }) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let over = false
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      over = true
      reject(new ClientTimeoutError(what))
    }, ms)
    start({
      resolve: (value) => {
        if (over) return
        done = true
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        if (over) return
        done = true
        clearTimeout(timer)
        reject(error)
      },
      late: () => over,
    })
  })
}

function openClient(factory: IDBFactory, timeoutMs: number): Promise<ClientOpen> {
  return withTimeout<ClientOpen>(timeoutMs, 'open', ({ resolve, reject, late }) => {
    let request: IDBOpenDBRequest
    try {
      request = factory.open(OLD_LAYOUT.databaseName, OLD_LAYOUT.databaseVersion)
    } catch (error) {
      reject(error)
      return
    }
    let created = false
    let blocked = false
    request.onupgradeneeded = (event) => {
      created = event.oldVersion === 0
      const database = request.result
      if (!database.objectStoreNames.contains(OLD_LAYOUT.storeName)) database.createObjectStore(OLD_LAYOUT.storeName)
    }
    request.onsuccess = () => {
      // Given up on already (or blocked): a connection that comes through late is closed again.
      if (blocked || late()) request.result.close()
      else resolve({ db: request.result, created })
    }
    request.onerror = () => reject(request.error ?? new Error('Archive database open failed'))
    request.onblocked = () => {
      blocked = true
      reject(new Error('Archive database open blocked'))
    }
  })
}

/** One `memoir.client` transaction. `run` may await only requests of it. */
export async function withClient<T>(
  factory: IDBFactory,
  timeoutMs: number,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, created: boolean) => Promise<T> | T,
): Promise<T> {
  const { db, created } = await openClient(factory, timeoutMs)
  try {
    const tx = db.transaction(OLD_LAYOUT.storeName, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined)
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    try {
      const result = await run(tx.objectStore(OLD_LAYOUT.storeName), created)
      await done
      return result
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // Already finished.
      }
      await done.catch(() => undefined)
      throw error
    }
  } finally {
    db.close()
  }
}

/** The meta record of one kind, read in its own transaction. */
async function readMetaKey(handle: LibraryHandle, key: string): Promise<unknown> {
  const tx = handle.begin(STORE_META)
  const done = idbTransactionDone(tx)
  done.catch(() => undefined)
  const value: unknown = await idbRequest(tx.objectStore(STORE_META).get(key))
  await done
  return value
}

function noticeList(value: unknown): Notice[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is Notice => isRecord(entry) && typeof entry.kind === 'string')
    : []
}

function intentFrom(value: unknown, fallbackMode: DeleteAllMode, now: string, newMarker: () => string): ClearIntent {
  const record = isRecord(value) ? value : {}
  return {
    marker: isLibraryPendingClearMarker(record.marker) ? record.marker : newMarker(),
    at: typeof record.at === 'string' ? record.at : now,
    mode: record.mode === 'authoritative' || record.mode === 'not-authoritative' ? record.mode : fallbackMode,
  }
}

// ---------------------------------------------------------------------------------------------------
// The operations

export function createLibraryClear(options: LibraryClearOptions): LibraryClear {
  const { store } = options
  const now = options.now ?? (() => new Date())
  const newId = options.createId ?? createId
  const clientTimeout = options.clientTimeoutMs ?? CLIENT_TIMEOUT_MS

  function storage(): Storage | null {
    if (options.localStorage !== undefined) return options.localStorage
    try {
      return typeof window === 'undefined' ? null : window.localStorage
    } catch {
      return null
    }
  }

  function factory(): IDBFactory | null {
    if (options.indexedDB !== undefined) return options.indexedDB
    return typeof indexedDB === 'undefined' ? null : indexedDB
  }

  function oldMarkerPresent(): boolean {
    try {
      return isOldPendingClearMarker(storage()?.getItem(OLD_LAYOUT.pendingClearKey) ?? null)
    } catch {
      return false
    }
  }

  function marker(): string | null {
    try {
      const value = storage()?.getItem(LIBRARY_PENDING_CLEAR_KEY) ?? null
      return isLibraryPendingClearMarker(value) ? value : null
    } catch {
      return null
    }
  }

  /** Runs `run` under the library lock with an open handle; a handle that was closed before it began is replaced once. */
  function locked<T>(run: (handle: LibraryHandle) => Promise<T>): Promise<T> {
    return withLibraryLock(async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          return await run(await store.open())
        } catch (error) {
          if (attempt === 0 && error instanceof LibraryOpenError && error.reason === 'closed') {
            store.close()
            continue
          }
          throw error
        }
      }
    }, options.locks !== undefined ? { locks: options.locks } : {})
  }

  // --- the five steps

  /**
   * The library's own record, made fit to hold an intent: created (not authoritative) when nobody has claimed the
   * library yet, replaced by a fresh not-authoritative one when this build cannot read it (it held nothing this
   * build could use, and Delete all must not be impossible), refused for a newer format.
   */
  async function claim(handle: LibraryHandle): Promise<LibraryMeta> {
    const meta = await readMetaKey(handle, LIBRARY_META_KEY)
    const gate = libraryGate(meta)
    if (gate.writable) return meta as LibraryMeta
    if (gate.reason === 'newer-format') throw new LibraryReadOnlyError(gate)
    return handle.replaceUnreadableMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: false, now: now().toISOString() }))
  }

  function modeOf(meta: LibraryMeta): DeleteAllMode {
    return meta.authoritative === true ? 'authoritative' : 'not-authoritative'
  }

  /** Step 1. Puts the intent, in one transaction, and then the v2 marker. A Delete all that is already begun is not begun again: its intent is returned and finished. */
  async function begin(handle: LibraryHandle): Promise<{ intent: ClearIntent; resumed: boolean }> {
    await claim(handle)
    const { intent, resumed } = await handle.write([STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const pending: unknown = await idbRequest(metas.get(CLEAR_INTENT_KEY))
      const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      const mode = modeOf(meta)
      if (pending !== undefined) {
        return { intent: intentFrom(pending, mode, now().toISOString(), () => `v2:${newId()}`), resumed: true }
      }
      const fresh: ClearIntent = { marker: `v2:${newId()}`, at: now().toISOString(), mode }
      metas.put(fresh, CLEAR_INTENT_KEY)
      return { intent: fresh, resumed: false }
    }, { clearing: true })
    // The intent in the database is what counts. The marker covers a database that cannot be opened when the
    // replay runs, and a localStorage that is full or missing does not stop the Delete all. When the marker cannot
    // be written, an older marker is removed: it would no longer be this Delete all's.
    try {
      storage()?.setItem(LIBRARY_PENDING_CLEAR_KEY, intent.marker)
    } catch {
      try {
        storage()?.removeItem(LIBRARY_PENDING_CLEAR_KEY)
      } catch {
        // The receipt says which marker is stale.
      }
    }
    return { intent, resumed }
  }

  /** Step 2. A key that cannot be removed is reported, not waited on: nothing here may keep the library closed for ever. */
  function removeLocalKeys(mode: DeleteAllMode, progress: Progress): string[] {
    const local = storage()
    if (!local) return []
    const keys: string[] = [...OLD_LAYOUT.localStorageKeys, OLD_LAYOUT.pendingClearKey]
    if (mode === 'not-authoritative') keys.push(MIGRATION_ATTEMPTS_KEY, MIGRATION_BLOCKED_KEY)
    const left: string[] = []
    for (const key of keys) {
      let existed = false
      try {
        existed = local.getItem(key) !== null
      } catch {
        // Unknown; remove it anyway.
      }
      try {
        local.removeItem(key)
        progress.changed ||= existed
      } catch {
        left.push(key)
      }
    }
    return left
  }

  /** `memoir.client` deleted whole, for a database that cannot be opened or cleared. */
  function deleteClient(idb: IDBFactory): Promise<void> {
    return withTimeout<void>(clientTimeout, 'delete', ({ resolve, reject }) => {
      let request: IDBOpenDBRequest
      try {
        request = idb.deleteDatabase(OLD_LAYOUT.databaseName)
      } catch (error) {
        reject(error)
        return
      }
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error ?? new Error('Archive database delete failed'))
      request.onblocked = () => reject(new Error('Archive database delete blocked'))
    })
  }

  /**
   * Step 3. Without a sentinel in the not-authoritative mode: a sentinel would tell every build the library has moved.
   * If the database cannot be opened or cleared it is deleted and, for the authoritative mode, made again with its
   * sentinel. Rejects only when neither worked.
   */
  async function clearClient(mode: DeleteAllMode, migrationId: string, progress: Progress): Promise<void> {
    const idb = factory()
    if (!idb) throw new LibraryOpenError('unavailable')
    const clearAndSeal = () => withClient(idb, clientTimeout, 'readwrite', (records) => {
      records.clear()
      if (mode === 'authoritative') records.put(buildSentinel({ at: now().toISOString(), migrationId }), OLD_LAYOUT.recordKey)
    })
    try {
      await clearAndSeal()
      progress.changed = true
      return
    } catch (first) {
      try {
        await deleteClient(idb)
      } catch {
        throw first
      }
      progress.changed = true
      if (mode === 'authoritative') await clearAndSeal()
    }
  }

  /**
   * Step 4. With `complete` false (step 3 did not work) it clears everything of the library's own and leaves the
   * intent, marked `clientPending`, with no receipt and no `sentinelAt`: the replay does step 3 again.
   */
  async function clearLibrary(handle: LibraryHandle, intent: ClearIntent, mode: DeleteAllMode, complete: boolean): Promise<void> {
    const at = now().toISOString()
    await handle.write([STORE_META, ...CLEARED_STORES], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      for (const name of CLEARED_STORES) tx.objectStore(name).clear()
      for (const key of CLEARED_META_KEYS) metas.delete(key)
      // Authoritative: an explicit empty `imports`, so 4b has nothing to special-case (no `pre-v4`, no inbox, nothing
      // held). Not authoritative: none, because 4a writes `imports.source` once at migration and an existing record
      // would look like that.
      if (mode === 'authoritative') metas.put(EMPTY_IMPORTS(), IMPORTS_KEY)
      const next: LibraryMeta = { ...meta, clearedAt: at, stats: { ...ZERO_STATS } }
      if (complete) {
        delete next.sentinelAt
        // The fresh sentinel is part of this Delete all, so its time is this one's: a receipt newer than `sentinelAt`
        // is how a later run knows a sentinel is missing for a reason other than an older build's Delete all (3.11).
        if (mode === 'authoritative') next.sentinelAt = at
      }
      metas.put(next, LIBRARY_META_KEY)
      if (mode === 'not-authoritative') metas.put({ state: 'idle' }, MIGRATION_KEY)
      if (complete) {
        metas.put({ marker: intent.marker, at } satisfies ClearMarker, CLEAR_RECEIPT_KEY)
        metas.delete(CLEAR_INTENT_KEY)
      } else {
        metas.put({ ...intent, clientPending: true } satisfies ClearIntent, CLEAR_INTENT_KEY)
      }
    }, { clearing: true })
  }

  /** Step 5. Whatever the key holds: this Delete all is the last one, so no marker is still waiting for anything. */
  function removeMarker(): void {
    try {
      storage()?.removeItem(LIBRARY_PENDING_CLEAR_KEY)
    } catch {
      // The receipt makes a finished clear safe to find again; the next run removes it.
    }
  }

  /** Steps 2 to 5 from the intent, in the mode the library is in. Every step can be repeated. */
  async function finish(handle: LibraryHandle, intent: ClearIntent): Promise<{ mode: DeleteAllMode; localKeysLeft: string[] }> {
    const progress: Progress = { changed: false }
    const wrap = (error: unknown) => (error instanceof PartialArchiveClearError || error instanceof LibraryClearIncompleteError
      ? error
      : progress.changed ? new PartialArchiveClearError(error) : new LibraryClearIncompleteError(error))
    // The recorded mode is what the library was when the Delete all began. A library that says otherwise now
    // (one that was recreated, or a migration that committed in between) is cleared as what it is: a sentinel is
    // only ever written into an authoritative library.
    let mode: DeleteAllMode
    let localKeysLeft: string[]
    let clientError: unknown = null
    try {
      const meta = await claim(handle)
      mode = modeOf(meta)
      const migrationId = typeof meta.migrationId === 'string' ? meta.migrationId : 'fresh'
      localKeysLeft = removeLocalKeys(mode, progress)
      try {
        await clearClient(mode, migrationId, progress)
      } catch (error) {
        clientError = error
      }
      await clearLibrary(handle, intent, mode, clientError === null)
      progress.changed = true
    } catch (error) {
      // The intent is still in the database, so the replay on the next open finishes it.
      throw wrap(error)
    }
    // One part cleared and the other not: the intent stays, and so does the refusal to write.
    if (clientError !== null) throw wrap(clientError)
    removeMarker()
    return { mode, localKeysLeft }
  }

  /** Completes what a crash or a failure left. Returns whether there was anything to complete. */
  async function replay(handle: LibraryHandle): Promise<boolean> {
    const pending: unknown = await readMetaKey(handle, CLEAR_INTENT_KEY)
    const local = marker()
    if (pending !== undefined) {
      const meta = await claim(handle)
      await finish(handle, intentFrom(pending, modeOf(meta), now().toISOString(), () => local ?? `v2:${newId()}`))
      return true
    }
    if (local === null) return false
    const receipt: unknown = await readMetaKey(handle, CLEAR_RECEIPT_KEY)
    if (receipt !== undefined) {
      // A receipt and no intent: a Delete all has finished, so a marker beside it is its own leftover or an older
      // one's (a stale marker must never wipe what was saved since). Nothing is replayed.
      removeMarker()
      return false
    }
    // A v2 marker with no intent and no receipt: the Delete all was asked for, so it is finished, in the mode the
    // library is in.
    const meta = await claim(handle)
    await finish(handle, { marker: local, at: now().toISOString(), mode: modeOf(meta) })
    return true
  }

  // --- the older build's Delete all (3.11)

  async function raiseNotice(handle: LibraryHandle): Promise<boolean> {
    return handle.write([STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const current = noticeList(await idbRequest(metas.get(NOTICES_KEY)))
      if (current.some((notice) => notice.kind === 'old-delete-all' && notice.state === 'open')) return false
      const next: Notice[] = [
        ...current.filter((notice) => notice.kind !== 'old-delete-all'),
        { kind: 'old-delete-all', at: now().toISOString(), state: 'open' },
      ]
      metas.put(next, NOTICES_KEY)
      return true
    })
  }

  async function detect(handle: LibraryHandle): Promise<Pick<LibraryClearOpenResult, 'checked' | 'sentinelWritten' | 'raised'>> {
    const skipped = { checked: false, sentinelWritten: false, raised: false }
    const meta = await readMetaKey(handle, LIBRARY_META_KEY)
    if (!libraryGate(meta).writable || !isRecord(meta) || meta.authoritative !== true) return skipped
    const idb = factory()
    if (!idb) return skipped
    const sentinelAt = typeof meta.sentinelAt === 'string' ? meta.sentinelAt : null
    const receipt: unknown = await readMetaKey(handle, CLEAR_RECEIPT_KEY)

    let live: unknown
    let created: boolean
    try {
      // Opening is the only way to know whether `memoir.client` existed: an upgrade that starts from version 0
      // created it. Nothing else in the page may open it first (5a).
      const migrationId = typeof meta.migrationId === 'string' ? meta.migrationId : 'fresh'
      const at = now().toISOString()
      const seen = await withClient(idb, clientTimeout, 'readwrite', async (records, wasCreated) => {
        const value: unknown = await idbRequest(records.get(OLD_LAYOUT.recordKey))
        if (wasCreated && value === undefined) records.put(buildSentinel({ at, migrationId }), OLD_LAYOUT.recordKey)
        return { value, wasCreated }
      })
      live = seen.value
      created = seen.wasCreated
    } catch {
      return skipped
    }

    let sentinelWritten = false
    if (created) {
      // The database was removed wholesale (or never existed), which is not an older build's Delete all.
      await handle.write([STORE_META], async (tx) => {
        const metas = tx.objectStore(STORE_META)
        const current = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
        metas.put({ ...current, sentinelAt: now().toISOString() }, LIBRARY_META_KEY)
      })
      sentinelWritten = true
    }

    const v1 = oldMarkerPresent()
    const receiptNewer = isRecord(receipt) && typeof receipt.at === 'string' && sentinelAt !== null
      && Date.parse(receipt.at) > Date.parse(sentinelAt)
    const recordGone = !created && live === undefined && sentinelAt !== null && !receiptNewer
    const raised = recordGone || v1 ? await raiseNotice(handle) : false
    return { checked: true, sentinelWritten, raised }
  }

  // --- the API

  const clear: LibraryClear = {
    deleteAll() {
      return locked(async (handle) => {
        const { intent, resumed } = await begin(handle)
        const { mode, localKeysLeft } = await finish(handle, intent)
        return { marker: intent.marker, mode, resumed, localKeysLeft }
      })
    },

    open() {
      return locked(async (handle) => {
        const replayed = await replay(handle)
        const found = await detect(handle)
        const notices = noticeList(await readMetaKey(handle, NOTICES_KEY))
        return { replayed, ...found, notices }
      })
    },

    keepAfterOldDeleteAll() {
      return locked(async (handle) => {
        // A Delete all that has begun will remove everything, the notice with it, so "Keep" cannot be answered until it has finished
        // (`open()` replays it). Typed, so the facade can say so; nothing is touched.
        if ((await readMetaKey(handle, CLEAR_INTENT_KEY)) !== undefined) throw new LibraryClearPendingError()
        // The v1 marker first: until it is gone an older build that is started again would replay it. Each step can
        // be repeated, and the notice stays open until the last one has been done.
        try {
          storage()?.removeItem(OLD_LAYOUT.pendingClearKey)
        } catch {
          throw new Error('The old Delete all marker could not be removed.')
        }
        const meta = await readMetaKey(handle, LIBRARY_META_KEY)
        let wroteSentinel = false
        const idb = factory()
        if (idb && isRecord(meta) && meta.authoritative === true) {
          const at = now().toISOString()
          const migrationId = typeof meta.migrationId === 'string' ? meta.migrationId : 'fresh'
          // Only into an old record that is missing: whatever an older build has saved there since is a snapshot for
          // the imports (4b) to collect, and a sentinel over it would destroy it.
          wroteSentinel = await withClient(idb, clientTimeout, 'readwrite', async (records) => {
            if ((await idbRequest(records.get(OLD_LAYOUT.recordKey))) !== undefined) return false
            records.put(buildSentinel({ at, migrationId }), OLD_LAYOUT.recordKey)
            return true
          })
        }
        await handle.write([STORE_META], async (tx) => {
          const metas = tx.objectStore(STORE_META)
          const current = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
          if (wroteSentinel) metas.put({ ...current, sentinelAt: now().toISOString() }, LIBRARY_META_KEY)
          const notices = noticeList(await idbRequest(metas.get(NOTICES_KEY)))
          metas.put(notices.map((notice) => (notice.kind === 'old-delete-all' ? { ...notice, state: 'kept' as const } : notice)), NOTICES_KEY)
        })
      })
    },

    removeAfterOldDeleteAll() {
      return clear.deleteAll()
    },
  }
  return clear
}
