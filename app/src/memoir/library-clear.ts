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
  LIBRARY_META_KEY,
  libraryGate,
  LibraryOpenError,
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
 * The storage layer only. Nothing in the app calls this yet: the facade (5a) wires it, runs `open()` before the
 * first read or write, and shows the notice. Every operation here takes the Web Lock `memoir.archive` once and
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
 * write to the library is accepted (`LibraryClearPendingError` from `handle.write`).
 */

// ---------------------------------------------------------------------------------------------------
// Names

/** localStorage: the v2 marker. A key no older build reads or removes; never write `v1:` into it. */
export const LIBRARY_PENDING_CLEAR_KEY = 'memoir.library.pending-clear'
/** localStorage mirrors of the migration state (3.5, 4a). A not-authoritative Delete all resets them with the state. */
export const MIGRATION_ATTEMPTS_KEY = 'memoir.migration.attempts.v1'
export const MIGRATION_BLOCKED_KEY = 'memoir.migration.blocked.v1'

const MARKER_V2 = /^v2:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** True for a marker of the new layout (`v2:<uuid>`). */
export function isLibraryPendingClearMarker(value: unknown): value is string {
  return typeof value === 'string' && MARKER_V2.test(value)
}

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
export function buildSentinel({ at, migrationId }: { at: string; migrationId: string }) {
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
    v4: { migrationId, at },
  }
}

// ---------------------------------------------------------------------------------------------------
// The watermark (3.6)

/**
 * True when a memoir last changed at or before `meta.clearedAt`: the import rules of 4b (3.6 "Watermark") hold such
 * a snapshot instead of adding it back, so a stale tab cannot bring a deleted diary back. `false` when no Delete
 * all has run. `merge` (a restore the person asked for) does not use this: restoring after Delete all is the point.
 */
export function isOlderThanClear(meta: Pick<LibraryMeta, 'clearedAt'> | null | undefined, updatedAt: string): boolean {
  const cleared = meta?.clearedAt
  if (typeof cleared !== 'string') return false
  const left = Date.parse(updatedAt)
  const right = Date.parse(cleared)
  return Number.isNaN(left) || Number.isNaN(right) ? updatedAt <= cleared : left <= right
}

// ---------------------------------------------------------------------------------------------------
// Public types

export type LibraryClearOptions = {
  store: LibraryStore
  /** `navigator.locks` or a stand-in; `null` runs without a lock. Default: the global one, when there is one. */
  locks?: LockRequester | null
  /** Where `memoir.client` is. Default: the global `indexedDB`, when there is one. */
  indexedDB?: IDBFactory | null
  /** The localStorage with the marker and the fallback keys; `null` for none. Default: `window.localStorage`, when it can be reached. */
  localStorage?: Storage | null
  now?: () => Date
  createId?: () => string
}

export type DeleteAllMode = ClearIntent['mode']

export type DeleteAllResult = {
  marker: string
  mode: DeleteAllMode
  /** True when this call found a Delete all that was already begun and finished that one. */
  resumed: boolean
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
  /** Delete all (3.11). Rejects with `PartialArchiveClearError` when part of it was done and it stopped; the replay finishes it. */
  deleteAll(): Promise<DeleteAllResult>
  /**
   * Run on every open, before the first read or write: completes a pending Delete all, then looks for an older
   * build's Delete all (the live record of `memoir.client` missing) and raises `old-delete-all` in
   * `meta['notices']`, which `list()` reports. Rejects if a pending Delete all could not be finished; the person's
   * library is then still closed to writes, and calling it again retries.
   */
  open(): Promise<LibraryClearOpenResult>
  /** The notice's Keep: remove the v1 marker, put the sentinel back (when nothing else is in the old record), mark the notice `kept`. */
  keepAfterOldDeleteAll(): Promise<void>
  /** The notice's Remove all: the new Delete all, which also removes the v1 marker and every notice. */
  removeAfterOldDeleteAll(): Promise<DeleteAllResult>
}

// ---------------------------------------------------------------------------------------------------
// Helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ZERO_STATS: LibraryMeta['stats'] = { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }

type Progress = { changed: boolean }

type ClientOpen = { db: IDBDatabase; created: boolean }

function openClient(factory: IDBFactory): Promise<ClientOpen> {
  return new Promise((resolve, reject) => {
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
      if (blocked) request.result.close()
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
async function withClient<T>(
  factory: IDBFactory,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore, created: boolean) => Promise<T> | T,
): Promise<T> {
  const { db, created } = await openClient(factory)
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
   * Step 1. Puts the intent, in one transaction, and then the v2 marker. A Delete all that is already begun is
   * not begun again: its intent is returned and finished. `meta['library']` is created (not authoritative) when
   * nobody has claimed the library yet, because the intent needs a meta record to be written under.
   */
  async function begin(handle: LibraryHandle): Promise<{ intent: ClearIntent; resumed: boolean }> {
    if (handle.gate.writable === false && handle.gate.reason === 'no-meta') {
      await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: false, now: now().toISOString() }))
    }
    const { intent, resumed } = await handle.write([STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const pending: unknown = await idbRequest(metas.get(CLEAR_INTENT_KEY))
      const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      const mode: DeleteAllMode = meta.authoritative ? 'authoritative' : 'not-authoritative'
      if (pending !== undefined) {
        return { intent: intentFrom(pending, mode, now().toISOString(), () => `v2:${newId()}`), resumed: true }
      }
      const fresh: ClearIntent = { marker: `v2:${newId()}`, at: now().toISOString(), mode }
      metas.put(fresh, CLEAR_INTENT_KEY)
      return { intent: fresh, resumed: false }
    }, { clearing: true })
    // The intent in the database is what counts. The marker covers a database that cannot be opened when the
    // replay runs, and a localStorage that is full or missing does not stop the Delete all.
    try {
      storage()?.setItem(LIBRARY_PENDING_CLEAR_KEY, intent.marker)
    } catch {
      // The intent is enough.
    }
    return { intent, resumed }
  }

  /** Step 2. */
  function removeLocalKeys(mode: DeleteAllMode, progress: Progress): void {
    const local = storage()
    if (!local) return
    const keys: string[] = [...OLD_LAYOUT.localStorageKeys, OLD_LAYOUT.pendingClearKey]
    if (mode === 'not-authoritative') keys.push(MIGRATION_ATTEMPTS_KEY, MIGRATION_BLOCKED_KEY)
    for (const key of keys) {
      const existed = local.getItem(key) !== null
      local.removeItem(key)
      progress.changed ||= existed
    }
  }

  /** Step 3. Without a sentinel in the not-authoritative mode: a sentinel would tell every build the library has moved. */
  async function clearClient(mode: DeleteAllMode, migrationId: string, at: string, progress: Progress): Promise<void> {
    const idb = factory()
    if (!idb) throw new LibraryOpenError('unavailable')
    await withClient(idb, 'readwrite', (records) => {
      records.clear()
      if (mode === 'authoritative') records.put(buildSentinel({ at, migrationId }), OLD_LAYOUT.recordKey)
    })
    progress.changed = true
  }

  /** Step 4. */
  async function clearLibrary(handle: LibraryHandle, intent: ClearIntent, mode: DeleteAllMode): Promise<void> {
    const at = now().toISOString()
    await handle.write([STORE_META, ...CLEARED_STORES], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      for (const name of CLEARED_STORES) tx.objectStore(name).clear()
      for (const key of CLEARED_META_KEYS) metas.delete(key)
      const { sentinelAt, ...rest } = meta
      void sentinelAt
      // The fresh sentinel is part of this Delete all, so its time is this one's: a receipt newer than `sentinelAt`
      // is how a later run knows a sentinel is missing for a reason other than an older build's Delete all (3.11).
      metas.put({
        ...rest,
        ...(mode === 'authoritative' ? { sentinelAt: at } : {}),
        clearedAt: at,
        stats: { ...ZERO_STATS },
      } satisfies LibraryMeta, LIBRARY_META_KEY)
      if (mode === 'not-authoritative') metas.put({ state: 'idle' }, MIGRATION_KEY)
      metas.put({ marker: intent.marker, at } satisfies ClearMarker, CLEAR_RECEIPT_KEY)
      metas.delete(CLEAR_INTENT_KEY)
    }, { clearing: true })
  }

  /** Step 5. */
  function removeMarker(value: string): void {
    try {
      const local = storage()
      if (local && local.getItem(LIBRARY_PENDING_CLEAR_KEY) === value) local.removeItem(LIBRARY_PENDING_CLEAR_KEY)
    } catch {
      // The receipt makes a finished clear safe to find again; the next run removes it.
    }
  }

  /** Steps 2 to 5 from the intent, in the mode the library is in. Every step can be repeated. */
  async function finish(handle: LibraryHandle, intent: ClearIntent): Promise<void> {
    const progress: Progress = { changed: false }
    try {
      const meta = await readMetaKey(handle, LIBRARY_META_KEY)
      // The recorded mode is what the library was when the Delete all began. A library that says otherwise now
      // (one that was recreated, or a migration that committed in between) is cleared as what it is: a sentinel is
      // only ever written into an authoritative library.
      const mode: DeleteAllMode = isRecord(meta)
        ? (meta.authoritative === true ? 'authoritative' : 'not-authoritative')
        : intent.mode
      const migrationId = isRecord(meta) && typeof meta.migrationId === 'string' ? meta.migrationId : 'fresh'
      removeLocalKeys(mode, progress)
      await clearClient(mode, migrationId, now().toISOString(), progress)
      await clearLibrary(handle, intent, mode)
      removeMarker(intent.marker)
    } catch (error) {
      // One part cleared and the other not. The intent is still in the database (or the receipt is), so the replay
      // on the next open finishes it.
      if (progress.changed && !(error instanceof PartialArchiveClearError)) throw new PartialArchiveClearError(error)
      throw error
    }
  }

  /** The mode of a library that nobody told us a mode for: what its meta says. Creates the record when there is none. */
  async function modeOf(handle: LibraryHandle): Promise<DeleteAllMode> {
    if (handle.gate.writable === false && handle.gate.reason === 'no-meta') {
      await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: false, now: now().toISOString() }))
    }
    const meta = await readMetaKey(handle, LIBRARY_META_KEY)
    return isRecord(meta) && meta.authoritative === true ? 'authoritative' : 'not-authoritative'
  }

  /** Completes what a crash or a failure left. Returns whether there was anything to complete. */
  async function replay(handle: LibraryHandle): Promise<boolean> {
    const pending: unknown = await readMetaKey(handle, CLEAR_INTENT_KEY)
    const local = marker()
    if (pending !== undefined) {
      const mode = await modeOf(handle)
      await finish(handle, intentFrom(pending, mode, now().toISOString(), () => (local ?? `v2:${newId()}`)))
      return true
    }
    if (local === null) return false
    const receipt: unknown = await readMetaKey(handle, CLEAR_RECEIPT_KEY)
    if (isRecord(receipt) && receipt.marker === local) {
      // Finished, and only the last step is missing.
      removeMarker(local)
      return false
    }
    // A v2 marker no receipt answers, and no intent: the Delete all was asked for, so it is finished, in the mode
    // the library is in.
    const mode = await modeOf(handle)
    await finish(handle, { marker: local, at: now().toISOString(), mode })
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
      const seen = await withClient(idb, 'readwrite', async (records, wasCreated) => {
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
        await finish(handle, intent)
        return { marker: intent.marker, mode: intent.mode, resumed }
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
        if ((await readMetaKey(handle, CLEAR_INTENT_KEY)) !== undefined) {
          throw new Error('A Delete all has not finished yet; finish it with open() first.')
        }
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
          wroteSentinel = await withClient(idb, 'readwrite', async (records) => {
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
