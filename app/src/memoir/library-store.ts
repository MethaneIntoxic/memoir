import { todayDay } from '../../../packages/memoir-core/index.mjs'
import { memoirDay } from './day-date.ts'
import {
  carryStoredItems,
  readStoredRecord,
  toStoredRecord,
  unwrapStoredRecord,
} from './stored-records.ts'
import type { DerivedFrom } from './stored-records.ts'
import type { Memoir } from './types.ts'

/**
 * Phase 3a of docs/19 (storage that grows): the new `memoir.library` database, its record types, the
 * codec between a stored memoir body and the app's `Memoir`, the `format` gate and the connection
 * handling (3.1, 3.2, 3.7, 3.9, 3.10).
 *
 * Nothing in the app uses this yet. `storage.ts` and `App.tsx` are untouched and the migration switch is
 * off; later phases (3b list, load, save, remove; 3c merge and each; 4a migration; 5a facade) build on it.
 */

// ---------------------------------------------------------------------------------------------------
// Layout (3.1)

export const LIBRARY_DB_NAME = 'memoir.library'
/** The IndexedDB version of the database. A later release that adds a store raises it. */
export const LIBRARY_DB_VERSION = 1
/** The layout version this build understands (`meta['library'].format`). */
export const LIBRARY_FORMAT = 1
/** The Web Lock every access to the library (and the old record) takes, so old and new builds exclude each other. */
export const LIBRARY_LOCK_NAME = 'memoir.archive'
/** The key of the library's own record in `meta`. */
export const LIBRARY_META_KEY = 'library'

export const STORE_META = 'meta'
export const STORE_MEMOIRS = 'memoirs'
export const STORE_ASSETS = 'assets'
export const STORE_SALVAGE = 'salvage'
export const STORE_TOMBSTONES = 'tombstones'

export type LibraryStoreName =
  | typeof STORE_META
  | typeof STORE_MEMOIRS
  | typeof STORE_ASSETS
  | typeof STORE_SALVAGE
  | typeof STORE_TOMBSTONES

type StoreLayout = {
  name: LibraryStoreName
  keyPath: string | string[] | null
  indexes?: ReadonlyArray<{ name: string; keyPath: string }>
}

/**
 * The stores of 3.1. `byUpdatedAt` serves imports and "changed since the last backup", `byDay` serves
 * Year view and "On this day". Neither is needed by the first release; a later `createIndex` needs a version
 * bump, so both exist from the start. `assets` is keyed by `[memoirId, id]` because asset ids are only unique
 * inside a memoir; all of one memoir's assets are the key range `[memoirId, ''] .. [memoirId, '￿']`.
 */
export const LIBRARY_LAYOUT: readonly StoreLayout[] = [
  { name: STORE_META, keyPath: null },
  {
    name: STORE_MEMOIRS,
    keyPath: 'id',
    indexes: [{ name: 'byDay', keyPath: 'dayKey' }, { name: 'byUpdatedAt', keyPath: 'updatedAt' }],
  },
  { name: STORE_ASSETS, keyPath: ['memoirId', 'id'] },
  { name: STORE_SALVAGE, keyPath: 'key' },
  { name: STORE_TOMBSTONES, keyPath: 'id' },
]

// ---------------------------------------------------------------------------------------------------
// Record types (3.2)

/** meta['library'] */
export type LibraryMeta = {
  /** Layout version. A build that only knows 1 refuses to write 2 or higher. */
  format: 1
  createdAt: string
  /** True only after a verified migration, or on a fresh install in a B build. */
  authoritative: boolean
  origin: 'fresh' | 'migrated'
  migrationId?: string
  /** Set when this library first wrote its sentinel to memoir.client. */
  sentinelAt?: string
  /** Set by Delete all: nothing older than this is imported. */
  clearedAt?: string
  lastWrite?: { at: string; build: string }
  /** Kept in the same transaction as each save. Used by Settings, the quota check and the backup reminder. */
  stats: { memoirs: number; photoBytes: number; audioBytes: number; textBytes: number }
}

export type SourceFingerprint = { updatedAt: string; count: number; unreadable: number; ids: string }

/** meta['migration'] */
export type MigrationState =
  | { state: 'idle' }
  | { state: 'copying'; id: string; startedAt: string; attempts: number; source: SourceFingerprint; copied: number; total: number }
  | { state: 'blocked'; id: string; reason: 'quota' | 'memory' | 'verify-failed' | 'error'; at: string; attempts: number; retryAfter?: string; detail?: string }
  | { state: 'committed'; id: string; at: string; source: SourceFingerprint }

/** meta['imports']: what the retire and inbox step (3.6) has done and still owes. */
export type ImportsState = {
  preV4: 'none' | 'pending' | 'done' | 'ignored'
  preV4Fingerprint?: SourceFingerprint
  /** id -> updatedAt of the migration source. Written once at migration, never replaced. */
  source: Record<string, string>
  /** id -> top-level field names the last old-side version of that record had. */
  seen: Record<string, string[]>
  lastFallbackRevision?: string
  renamed: Array<{ oldId: string; newId: string | null; updatedAt: string; key: string }>
  held: Array<{ inboxKey: string; reason: 'older-than-clear'; count: number }>
  scrub: string[]
}

/** meta['notices']: things Settings and the Library screen must ask the person, one record per kind. */
export type Notice =
  | { kind: 'old-delete-all'; at: string; state: 'open' | 'kept' | 'removed' }
  | { kind: 'old-removed'; at: string; ids: string[]; state: 'open' | 'kept' | 'removed' }
  | { kind: 'old-held'; at: string; count: number; state: 'open' | 'added' | 'removed' }
  | { kind: 'library-rebuilt'; at: string; from: string }
  | { kind: 'library-not-found'; at: string }
  | { kind: 'quota'; at: string; level: 'amber' | 'red' }

/** meta['lease'], only when navigator.locks is missing. */
export type LibraryLease = { holder: string; token: number; until: number }
/** meta['clear-intent'] and meta['clear-receipt'] */
export type ClearMarker = { marker: string; at: string }

/** Replaces `dataUrl` inside body.assets[i] and body.musicTrack. */
export type StoredAsset = {
  size: number
  mime: string
  /**
   * The key of the asset record, only when it is not the entry's own id. A memoir that repeats an asset id
   * with different data (the schema allows it) cannot put both under one key without losing one.
   */
  assetId?: string
}

/** memoirs */
export type MemoirRecord = {
  id: string
  /** Record schema version. */
  v: 1
  /** +1 on every write of this record. */
  rev: number
  /** Copy of body.updatedAt (index key). */
  updatedAt: string
  /** memoirDay(body) when written, YYYY-MM-DD (index key). Only a hint; the screens keep using memoirDay(memoir). */
  dayKey: string
  /**
   * The memoir exactly as the old format stored it (unknown fields, odd values, the writer stamp `_w` and all),
   * unwrapped from a sealed envelope, with every photo's and the audio's data string moved to `assets` and
   * replaced by a `StoredAsset`.
   */
  body: Record<string, unknown>
  /** Asset id for list cards. */
  cover?: string
  /** Cached day colours (derived, safe to drop). */
  swatches?: string[]
}

/** assets */
export type AssetRecord = {
  memoirId: string
  /** Audio uses `audio:<memoirId>`; a thumbnail is `<id>#thumb`. */
  id: string
  kind: 'photo' | 'audio' | 'thumb'
  mime: string
  /** First layout. Later: 'bytes', no migration needed. */
  encoding: 'data-url'
  /** The exact original data string. */
  data: string
  /** data.length */
  size: number
}

/** salvage: the "spare copy" */
export type SalvageRecord = {
  /** `${kind}:${sha256(raw)}` */
  key: string
  at: string
  kind: 'unreadable-memoir' | 'unparsed-archive' | 'duplicate-id'
  source: 'idb:memoir.archive' | 'idb:memoir.archive.corrupt' | 'ls:memoir.archive.v2' | 'ls:memoir.archive.v1' | 'ls:memoir.archive.corrupt' | 'pre-v4' | 'inbox'
  reason: string
  /** What could be seen, same as UnreadableArchiveRecord. */
  id: string | null
  /** Never the title of a sealed memoir. */
  title: string | null
  /** Verbatim. */
  raw: unknown
}

/** tombstones: a delete that must outlive a stale old tab. */
export type Tombstone = { id: string; updatedAt: string; deletedAt: string }

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
}

/** Turns one IndexedDB request into a promise. Await only requests of the transaction you are in. */
export function idbRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

/** Resolves when the transaction commits, rejects when it aborts. */
export function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new DOMException('The transaction was aborted.', 'AbortError'))
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
  })
}

// ---------------------------------------------------------------------------------------------------
// The format gate (3.2 `format`, 3.7)

/**
 * Whether this build may write. A library at a higher `format` than this build knows is read-only: "This
 * library was made by a newer Memoir. Update the app." The same gate disables retire, inbox imports and
 * migration, so an old build cannot disturb a newer layout. A meta record this build cannot interpret at
 * all fails closed the same way. No meta record yet (a database that was just created) is writable.
 */
export type LibraryGate =
  | { writable: true }
  | { writable: false; reason: 'newer-format'; format: number }
  | { writable: false; reason: 'unreadable-meta' }

export function libraryGate(meta: unknown): LibraryGate {
  if (meta === undefined || meta === null) return { writable: true }
  if (!isRecord(meta) || typeof meta.format !== 'number' || !Number.isInteger(meta.format) || meta.format < 1) {
    return { writable: false, reason: 'unreadable-meta' }
  }
  if (meta.format > LIBRARY_FORMAT) return { writable: false, reason: 'newer-format', format: meta.format }
  return { writable: true }
}

/** Thrown when something tries to write while the gate is closed. */
export class LibraryReadOnlyError extends Error {
  readonly gate: Extract<LibraryGate, { writable: false }>

  constructor(gate: Extract<LibraryGate, { writable: false }>) {
    super(gate.reason === 'newer-format'
      ? 'This library was made by a newer Memoir. Update the app.'
      : 'The library record could not be read, so nothing is written to it.')
    this.name = 'LibraryReadOnlyError'
    this.gate = gate
  }
}

export type LibraryOpenFailure =
  /** There is no IndexedDB. */
  | 'unavailable'
  /** The database is at a higher IndexedDB version than this build opens (VersionError): a newer layout. */
  | 'newer-version'
  /** The connection was closed (by `close()`, `versionchange` or the browser) while this was in use. */
  | 'closed'
  | 'failed'

export class LibraryOpenError extends Error {
  readonly reason: LibraryOpenFailure

  constructor(reason: LibraryOpenFailure, cause?: unknown) {
    super(
      reason === 'unavailable' ? 'IndexedDB is not available.'
        : reason === 'newer-version' ? 'This library was made by a newer Memoir. Update the app.'
          : reason === 'closed' ? 'The library connection was closed.'
            : 'The library could not be opened.',
      cause === undefined ? undefined : { cause },
    )
    this.name = 'LibraryOpenError'
    this.reason = reason
  }
}

/** A library meta record for a library that has none yet. `authoritative` is the caller's decision (4a, 5a). */
export function newLibraryMeta(init: {
  origin: LibraryMeta['origin']
  authoritative: boolean
  now?: string
  migrationId?: string
}): LibraryMeta {
  return {
    format: LIBRARY_FORMAT,
    createdAt: init.now ?? new Date().toISOString(),
    authoritative: init.authoritative,
    origin: init.origin,
    ...(init.migrationId ? { migrationId: init.migrationId } : {}),
    stats: { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 },
  }
}

// ---------------------------------------------------------------------------------------------------
// Open, upgrade, connection handling (3.1)

/**
 * Creates every store and index that is missing and leaves what exists alone, so any later version that
 * adds a store can call it again (the upgrade of a library that already holds data keeps every record).
 */
export function upgradeLibraryDatabase(db: IDBDatabase, tx: IDBTransaction): void {
  for (const layout of LIBRARY_LAYOUT) {
    const store = db.objectStoreNames.contains(layout.name)
      ? tx.objectStore(layout.name)
      : db.createObjectStore(layout.name, layout.keyPath === null ? undefined : { keyPath: layout.keyPath })
    for (const index of layout.indexes ?? []) {
      if (!store.indexNames.contains(index.name)) store.createIndex(index.name, index.keyPath)
    }
  }
}

export type LibraryStoreOptions = {
  /** Where to find IndexedDB. Default: `globalThis.indexedDB`. */
  indexedDB?: IDBFactory | null
  /** The IndexedDB version to open. Default `LIBRARY_DB_VERSION`; a test stands in for a later release with a higher one. */
  version?: number
  /** Another connection (an older tab) still holds the database while this one wants to upgrade it. The open waits. */
  onBlocked?: () => void
  /** Another tab wants to upgrade. The connection has been closed; the next `open()` opens a new one. */
  onVersionChange?: () => void
  /** The browser closed the connection (Safari does after the page was in the background). The next `open()` reopens. */
  onClose?: () => void
}

/** One open connection, with what was read from `meta['library']` when it opened. */
export class LibraryHandle {
  readonly db: IDBDatabase
  /** True when this open created the database (the `upgradeneeded` signal with `oldVersion` 0). */
  readonly created: boolean
  private metaRecord: unknown
  private closed = false

  constructor(db: IDBDatabase, created: boolean, metaRecord: unknown) {
    this.db = db
    this.created = created
    this.metaRecord = metaRecord
  }

  /** What `meta['library']` held when this handle last looked, or null when it holds nothing this build can read. */
  get meta(): LibraryMeta | null {
    return isRecord(this.metaRecord) && typeof this.metaRecord.format === 'number' ? (this.metaRecord as LibraryMeta) : null
  }

  get gate(): LibraryGate {
    return libraryGate(this.metaRecord)
  }

  /** False once the connection was closed, whoever closed it. Ask the store for a new handle. */
  get isOpen(): boolean {
    return !this.closed
  }

  /** @internal */
  markClosed(): void {
    this.closed = true
  }

  /** @internal */
  setMeta(record: unknown): void {
    this.metaRecord = record
  }

  /** Throws `LibraryReadOnlyError` when the gate is closed. */
  assertWritable(): void {
    const gate = this.gate
    if (!gate.writable) throw new LibraryReadOnlyError(gate)
  }

  /** A transaction. A `readwrite` one is refused while the gate is closed. */
  begin(stores: LibraryStoreName | readonly LibraryStoreName[], mode: IDBTransactionMode = 'readonly'): IDBTransaction {
    if (this.closed) throw new LibraryOpenError('closed')
    if (mode !== 'readonly') this.assertWritable()
    try {
      return this.db.transaction(typeof stores === 'string' ? stores : [...stores], mode)
    } catch (error) {
      if (errorName(error) === 'InvalidStateError') throw new LibraryOpenError('closed', error)
      throw error
    }
  }

  /**
   * Creates `meta['library']` when it does not exist yet, in one transaction, and returns the record that is
   * there afterwards. An existing record is never replaced, so two tabs racing cannot both decide the
   * library is theirs. Refused while the gate is closed.
   */
  async ensureMeta(make: () => LibraryMeta): Promise<LibraryMeta> {
    const tx = this.begin(STORE_META, 'readwrite')
    const done = idbTransactionDone(tx)
    done.catch(() => undefined) // a failure before it is awaited is reported by the await that threw
    const store = tx.objectStore(STORE_META)
    const existing = await idbRequest(store.get(LIBRARY_META_KEY))
    const gate = libraryGate(existing)
    if (!gate.writable) {
      tx.abort()
      await done.catch(() => undefined)
      this.setMeta(existing)
      throw new LibraryReadOnlyError(gate)
    }
    let record: unknown = existing
    if (existing === undefined) {
      record = make()
      store.put(record, LIBRARY_META_KEY)
    }
    await done
    this.setMeta(record)
    return record as LibraryMeta
  }
}

export type LibraryStore = {
  /** The cached connection, opened on first use and reopened after a `close` or a `versionchange`. */
  open(): Promise<LibraryHandle>
  /** Closes the connection (also one that is still opening). The next `open()` opens a new one. */
  close(): void
}

/**
 * The one cached connection to `memoir.library` (3.1). It closes itself on `versionchange`, so a later
 * release can add a store without waiting for old tabs, and it is reopened after the browser's `close` event.
 * `open()` always returns a usable handle or rejects with a `LibraryOpenError`; a library at a newer
 * `format` opens fine and reports itself through `handle.gate`.
 */
export function createLibraryStore(options: LibraryStoreOptions = {}): LibraryStore {
  type Slot = { dead: boolean; db: IDBDatabase | null; handle: LibraryHandle | null; promise: Promise<LibraryHandle> }
  let slot: Slot | null = null

  function factory(): IDBFactory | null {
    if (options.indexedDB !== undefined) return options.indexedDB
    return typeof indexedDB === 'undefined' ? null : indexedDB
  }

  function retire(mine: Slot, db: IDBDatabase | null): void {
    mine.dead = true
    mine.handle?.markClosed()
    if (slot === mine) slot = null
    try {
      db?.close()
    } catch {
      // Already closed.
    }
  }

  async function connect(mine: Slot): Promise<LibraryHandle> {
    const idb = factory()
    if (!idb) throw new LibraryOpenError('unavailable')
    let created = false
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest
      try {
        request = idb.open(LIBRARY_DB_NAME, options.version ?? LIBRARY_DB_VERSION)
      } catch (error) {
        reject(new LibraryOpenError('failed', error))
        return
      }
      request.onblocked = () => options.onBlocked?.()
      request.onupgradeneeded = (event) => {
        created = event.oldVersion === 0
        try {
          upgradeLibraryDatabase(request.result, request.transaction as IDBTransaction)
        } catch (error) {
          try {
            request.transaction?.abort()
          } catch {
            // Already finished.
          }
          reject(new LibraryOpenError('failed', error))
        }
      }
      request.onsuccess = () => {
        const opened = request.result
        // Attached in the same turn as the open, so no event can slip past.
        opened.onversionchange = () => {
          retire(mine, opened)
          options.onVersionChange?.()
        }
        opened.onclose = () => {
          retire(mine, opened)
          options.onClose?.()
        }
        resolve(opened)
      }
      request.onerror = () => {
        reject(new LibraryOpenError(errorName(request.error) === 'VersionError' ? 'newer-version' : 'failed', request.error))
      }
    })
    mine.db = db
    if (mine.dead) {
      db.close()
      throw new LibraryOpenError('closed')
    }
    let metaRecord: unknown
    try {
      metaRecord = await idbRequest(db.transaction(STORE_META, 'readonly').objectStore(STORE_META).get(LIBRARY_META_KEY))
    } catch (error) {
      retire(mine, db)
      throw new LibraryOpenError(errorName(error) === 'InvalidStateError' ? 'closed' : 'failed', error)
    }
    if (mine.dead) throw new LibraryOpenError('closed')
    const handle = new LibraryHandle(db, created, metaRecord)
    mine.handle = handle
    return handle
  }

  return {
    open() {
      if (slot) return slot.promise
      const mine: Slot = { dead: false, db: null, handle: null, promise: Promise.resolve(null as never) }
      mine.promise = connect(mine).catch((error: unknown) => {
        if (slot === mine) slot = null
        mine.dead = true
        throw error instanceof LibraryOpenError ? error : new LibraryOpenError('failed', error)
      })
      slot = mine
      return mine.promise
    },
    close() {
      const mine = slot
      if (!mine) return
      retire(mine, mine.db)
    },
  }
}

// ---------------------------------------------------------------------------------------------------
// The lock (3.1)

type LockRequester = { request: (name: string, options: { signal?: AbortSignal }, callback: () => unknown) => Promise<unknown> }

/**
 * Runs `run` under the Web Lock `memoir.archive`, as `storage.ts` does for the old record, so new and old
 * builds exclude each other where the lock exists. Without Web Locks it just runs (the lease of 3.5 is a
 * later phase).
 */
export function withLibraryLock<T>(
  run: () => Promise<T> | T,
  { signal, locks }: { signal?: AbortSignal; locks?: LockRequester | null } = {},
): Promise<T> {
  const manager = locks === undefined ? (typeof navigator === 'undefined' ? undefined : navigator.locks) : locks
  if (!manager) return Promise.resolve().then(run)
  return manager.request(LIBRARY_LOCK_NAME, { signal }, run) as Promise<T>
}

// ---------------------------------------------------------------------------------------------------
// The codec (3.2 "body", 3.9, 3.10)

export class LibraryCodecError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LibraryCodecError'
  }
}

/** The key of a memoir's audio asset record. */
export function audioAssetKey(memoirId: string): string {
  return `audio:${memoirId}`
}

/** "image/jpeg" for "data:image/jpeg;base64,...", else ''. The data itself is stored verbatim. */
function mimeOf(data: string): string {
  const match = /^data:([^;,]*)/i.exec(data)
  return match?.[1]?.trim() ?? ''
}

function isStoredAsset(value: unknown): value is StoredAsset {
  return isRecord(value)
    && typeof value.size === 'number'
    && typeof value.mime === 'string'
    && (value.assetId === undefined || typeof value.assetId === 'string')
}

/**
 * Moves every photo's and the audio's data string out of a stored memoir body. Returns the body with each
 * `dataUrl` replaced by a `StoredAsset`, and the asset records, one per distinct data string. Everything else
 * in the body (unknown fields, `_w`, odd values) is carried over as it is. Used on records that read as a
 * memoir, so every asset entry has an id and a data string.
 */
export function dehydrateBody(
  raw: Record<string, unknown>,
  memoirId: string,
): { body: Record<string, unknown>; assets: AssetRecord[] } {
  const records = new Map<string, AssetRecord>()

  function claim(want: string, kind: AssetRecord['kind'], data: string): StoredAsset {
    let key = want
    for (let attempt = 1; ; attempt += 1) {
      const held = records.get(key)
      if (!held) {
        records.set(key, { memoirId, id: key, kind, mime: mimeOf(data), encoding: 'data-url', data, size: data.length })
        break
      }
      // The same data under the same id is one asset. A different one needs its own key, or one would be lost.
      if (held.data === data && held.kind === kind) break
      key = `${want}#dup${attempt}`
    }
    return { size: data.length, mime: mimeOf(data), ...(key === want ? {} : { assetId: key }) }
  }

  const body: Record<string, unknown> = { ...raw }
  if (Array.isArray(raw.assets)) {
    body.assets = raw.assets.map((entry: unknown) => {
      if (!isRecord(entry) || typeof entry.dataUrl !== 'string' || typeof entry.id !== 'string') return entry
      return { ...entry, dataUrl: claim(entry.id, 'photo', entry.dataUrl) }
    })
  }
  const track = raw.musicTrack
  if (isRecord(track) && typeof track.dataUrl === 'string') {
    body.musicTrack = { ...track, dataUrl: claim(audioAssetKey(memoirId), 'audio', track.dataUrl) }
  }
  return { body, assets: [...records.values()] }
}

/**
 * The inverse of `dehydrateBody`: puts the data strings back from `lookup` (asset record key -> data).
 * Returns the keys that could not be found when any is missing; the memoir is then reported as damaged and
 * left alone (3.2 "Nothing is deleted on inference").
 */
export function hydrateBody(
  body: Record<string, unknown>,
  lookup: (key: string) => string | undefined,
): { ok: true; raw: Record<string, unknown> } | { ok: false; missing: string[] } {
  const missing: string[] = []

  function restore(entry: Record<string, unknown>, ownKey: string): Record<string, unknown> {
    const ref = entry.dataUrl
    if (!isStoredAsset(ref)) return entry
    const key = ref.assetId ?? ownKey
    const data = lookup(key)
    if (data === undefined) {
      missing.push(key)
      return entry
    }
    return { ...entry, dataUrl: data }
  }

  const raw: Record<string, unknown> = { ...body }
  if (Array.isArray(body.assets)) {
    raw.assets = body.assets.map((entry: unknown) =>
      isRecord(entry) && typeof entry.id === 'string' ? restore(entry, entry.id) : entry)
  }
  if (isRecord(body.musicTrack)) {
    raw.musicTrack = restore(body.musicTrack, audioAssetKey(typeof body.id === 'string' ? body.id : ''))
  }
  return missing.length ? { ok: false, missing } : { ok: true, raw }
}

/** A memoir read from the library, with the stored body (data strings restored) it was read from. */
export type LoadedMemoir = { memoir: Memoir; raw: Record<string, unknown> }

export type MemoirLoadResult =
  | ({ ok: true } & LoadedMemoir)
  | { ok: false; reason: 'missing-assets'; missing: string[] }
  | { ok: false; reason: 'unreadable' }

/**
 * The app's `Memoir` for a stored record. The body goes through the same reader as every other stored
 * record (`readStoredRecord`, 3.9), so the readable set is exactly the old format's: a record that no longer
 * validates, or whose seal this build cannot interpret, is `unreadable` and stays in the store untouched.
 * `assets` are the records of this memoir.
 */
export function memoirFromRecord(record: MemoirRecord, assets: Iterable<AssetRecord>): MemoirLoadResult {
  const data = new Map<string, string>()
  for (const asset of assets) {
    if (asset.memoirId === record.id) data.set(asset.id, asset.data)
  }
  if (!isRecord(record.body)) return { ok: false, reason: 'unreadable' }
  const hydrated = hydrateBody(record.body, (key) => data.get(key))
  if (!hydrated.ok) return { ok: false, reason: 'missing-assets', missing: hydrated.missing }
  const item = readStoredRecord(hydrated.raw)
  if (!item || item.memoir.id !== record.id) return { ok: false, reason: 'unreadable' }
  return { ok: true, memoir: item.memoir, raw: hydrated.raw }
}

function buildRecord(
  body: Record<string, unknown>,
  memoir: Memoir,
  rev: number,
): { record: MemoirRecord; assets: AssetRecord[] } {
  const split = dehydrateBody(body, memoir.id)
  const first = Array.isArray(split.body.assets)
    ? split.body.assets.find((entry): entry is Record<string, unknown> & { dataUrl: StoredAsset } =>
      isRecord(entry) && isStoredAsset(entry.dataUrl) && typeof entry.id === 'string')
    : undefined
  const cover = first ? first.dataUrl.assetId ?? (first.id as string) : undefined
  return {
    record: {
      id: memoir.id,
      v: 1,
      rev,
      updatedAt: memoir.updatedAt,
      dayKey: memoirDay(memoir),
      body: split.body,
      ...(cover === undefined ? {} : { cover }),
    },
    assets: split.assets,
  }
}

/**
 * A record read from the old format (a migration or an import) as a library record: unwrapped from a sealed
 * envelope (a library keeps the plain body, 3.10) and with its data strings moved to asset records. The
 * body is otherwise exactly what was stored, `_w` and unknown fields included. `null` when the record
 * cannot be read as a memoir; callers keep it verbatim (salvage).
 */
export function recordFromStored(
  raw: unknown,
  { rev = 1 }: { rev?: number } = {},
): { record: MemoirRecord; assets: AssetRecord[]; memoir: Memoir } | null {
  const item = readStoredRecord(raw)
  if (!item) return null
  const body = unwrapStoredRecord(raw)
  if (!isRecord(body)) return null
  return { ...buildRecord(body, item.memoir, rev), memoir: item.memoir }
}

/**
 * A memoir the app saved as a library record. Goes through the P1a pass-through (`toStoredRecord`, 3.9) so
 * unknown fields, rejected values and hidden names of the stored body survive an edit, the record is stamped
 * with `_w`, and the seal rules of 3.10 apply: a seal still ahead stays in the body, a seal whose day has
 * come is settled to `capsuleOpenedOn` by an edit (not by a replacement), and a cleared seal is gone.
 *
 * - `base` is what `memoirFromRecord` returned for the record this edit started from; `null` for a new memoir.
 * - `derivedFrom: 'replace'` writes the memoir as it is (a restore or an import), with no pass-through.
 *
 * The result's `assets` hold one record per data string in the body, whether or not it changed; the caller
 * (3b) writes only the ones that do not exist yet.
 */
export function recordFromEdit(
  edited: Memoir,
  base: LoadedMemoir | null,
  { rev = 1, derivedFrom = 'edit', today = todayDay() }: { rev?: number; derivedFrom?: DerivedFrom; today?: string } = {},
): { record: MemoirRecord; assets: AssetRecord[]; memoir: Memoir } {
  const edit = derivedFrom === 'edit'
  const stored = edit && base
    ? toStoredRecord(edited, base.memoir, base.raw, true, today)
    : toStoredRecord(edited, edited, undefined, true, edit ? today : '')
  const body = unwrapStoredRecord(stored)
  const item = readStoredRecord(body)
  if (!isRecord(body) || !item) throw new LibraryCodecError('The memoir could not be prepared for storage.')
  return { ...buildRecord(body, item.memoir, rev), memoir: item.memoir }
}

/**
 * The record in the old format for a library body (data strings restored, as in `LoadedMemoir.raw`): a memoir
 * with a valid seal becomes a sealed envelope, anything else is returned as it is. For the sentinel, backups
 * and anything else that leaves the library for the old layout (3.10: "Where it applies").
 */
export function oldFormatRecord(raw: Record<string, unknown>): unknown {
  const item = readStoredRecord(raw)
  return item ? carryStoredItems([raw], [item])[0] : raw
}
