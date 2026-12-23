import { todayDay } from '../../../packages/memoir-core/index.mjs'
import { ARCHIVE_LOCK_NAME } from './archive-lock.ts'
import { memoirDay } from './day-date.ts'
import {
  hasSealedKey,
  readStoredRecord,
  SEAL_AWARE,
  sameValue,
  toStoredRecord,
  unwrapStoredRecord,
  wrapStoredBody,
} from './stored-records.ts'
import type { DerivedFrom } from './stored-records.ts'
import type { Memoir } from './types.ts'

/**
 * Phase 3a of docs/19 (storage that grows): the new `memoir.library` database, its record types, the
 * codec between a stored memoir body and the app's `Memoir`, the `format` gate and the connection
 * handling (3.1, 3.2, 3.7, 3.9, 3.10).
 *
 * The app reaches it only through the facade (`library-facade.ts`, 5a), and the migration switch is off.
 */

// ---------------------------------------------------------------------------------------------------
// Layout (3.1)

export const LIBRARY_DB_NAME = 'memoir.library'
/**
 * The IndexedDB version of the database. A later release that adds a store raises it.
 *
 * **Any release that raises `LIBRARY_FORMAT` must also raise this.** That is what makes every older open tab
 * receive `versionchange` and close, and what makes an older build that opens the database later fail with a
 * VersionError (`newer-version`). The gate that `handle.write` re-reads inside every write transaction is the
 * second line of defence, not the first.
 */
export const LIBRARY_DB_VERSION = 1
/** The layout version this build understands (`meta['library'].format`). */
export const LIBRARY_FORMAT = 1
/** The Web Lock every access to the library (and the old record) takes, so old and new builds exclude each other. */
export const LIBRARY_LOCK_NAME = ARCHIVE_LOCK_NAME
/** The key of the library's own record in `meta`. */
export const LIBRARY_META_KEY = 'library'
/** `meta['clear-intent']`: a Delete all that has begun and is not finished (3.11). While it is there nothing else writes. */
export const CLEAR_INTENT_KEY = 'clear-intent'
/** `meta['clear-receipt']`: the last Delete all that finished (3.11). */
export const CLEAR_RECEIPT_KEY = 'clear-receipt'
/** `meta['migration']`: the migration state machine (3.2). */
export const MIGRATION_KEY = 'migration'
/** localStorage: the v2 marker of a Delete all. A key no older build reads or removes; never write `v1:` into it. */
export const LIBRARY_PENDING_CLEAR_KEY = 'memoir.library.pending-clear'

const MARKER_V2 = /^v2:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/** True for a marker of the new layout (`v2:<uuid v4>`). */
export function isLibraryPendingClearMarker(value: unknown): value is string {
  return typeof value === 'string' && MARKER_V2.test(value)
}

/**
 * True when a memoir last changed at or before `meta.clearedAt`: the import rules of 4b (3.6 "Watermark") hold such
 * a snapshot instead of adding it back, and `save` refuses to bring back, from a stale tab's copy, a memoir that
 * Delete all removed. `false` when no Delete all has run. `merge` (a restore the person asked for) does not use this:
 * restoring after Delete all is the point.
 */
export function isOlderThanClear(meta: { clearedAt?: unknown } | null | undefined, updatedAt: string): boolean {
  const cleared = meta?.clearedAt
  if (typeof cleared !== 'string') return false
  const left = Date.parse(updatedAt)
  const right = Date.parse(cleared)
  return Number.isNaN(left) || Number.isNaN(right) ? updatedAt <= cleared : left <= right
}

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
  | {
      state: 'copying'; id: string; startedAt: string; attempts: number; source: SourceFingerprint; copied: number; total: number
      /** When the last attempt began (4a): the back-off of 3.5 counts from it. Absent in a record an earlier build wrote. */
      lastAttemptAt?: string
    }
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
  /**
   * Snapshots that were not imported and wait for an answer (the notice `old-held`). `inboxKey` is the key in
   * `memoir.client` (an inbox key, or `memoir.archive.pre-v4`). `older-than-clear`: they were saved by an older build
   * that still held a library Delete all had removed. `stale-source`: they were there before this library had a
   * sentinel (an older build's Delete all replay removed the live record, so the library started empty; 3.5 table).
   */
  held: Array<{ inboxKey: string; reason: 'older-than-clear' | 'stale-source'; count: number }>
  scrub: string[]
  /**
   * What the person answered Keep to in `old-removed` (4b), as `<id>@<updatedAt of the library's copy>`: that version is
   * not proposed again, a different one (the memoir was edited or restored since) is asked afresh. Absent until there is one.
   */
  declined?: string[]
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
/** meta['clear-receipt']: the marker of the Delete all that finished, and when. */
export type ClearMarker = { marker: string; at: string }
/**
 * meta['clear-intent']: a Delete all that has begun (3.11). `mode` is what the library was when it began:
 * `authoritative` writes a fresh sentinel to `memoir.client`, `not-authoritative` writes none.
 */
export type ClearIntent = ClearMarker & {
  mode: 'authoritative' | 'not-authoritative'
  /**
   * Set when the library's own part is done but `memoir.client` could not be cleared: the intent stays, so the
   * replay on the next open tries that step again, and writes stay refused until it has worked (3.11, as built).
   */
  clientPending?: true
}

/**
 * Replaces `dataUrl` inside body.assets[i], body.musicTrack and body.voiceNote (key `voice:<memoirId>#<hash>:<length>`). `key` is the key of the asset record: the
 * entry's own id for a photo, a content key `<id>#<hash>:<length>` when the memoir repeats an id with
 * different data, and always a content key `audio:<memoirId>#<hash>:<length>` for the audio (see
 * `dehydrateBody`). `hash` is the content hash of the data, so a save can tell that same-length data under
 * the same key changed. `key` is also what tells a reference from an object that was in the stored memoir
 * already, which is kept inside `{ literal }` instead.
 */
export type StoredAsset = { size: number; mime: string; key: string; hash: string }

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
  /**
   * Asset key for list cards: the first photo, taken from the body whatever the seal says. A screen that
   * lists memoirs must not show it for a memoir that is sealed today (`isSealed(memoir, today)`).
   */
  cover?: string
  /** Cached day colours (derived, safe to drop). */
  swatches?: string[]
  /**
   * What a later build kept around the memoir when it was a sealed envelope: keys of the envelope other
   * than the memoir's own (`outer`) and keys inside `sealed` other than `v` and `memoir` (`inner`). Put back
   * by `oldFormatRecord` when the memoir leaves the library for the old layout.
   */
  envelope?: { outer: Record<string, unknown>; inner: Record<string, unknown> }
  // Keys a later build added to the record itself are not typed here; every write of this build carries them.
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

/**
 * Resolves when the transaction commits, rejects when it aborts. A request error that is handled (with
 * `preventDefault()`) does not end the transaction, so only `complete` and `abort` settle this.
 */
export function idbTransactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new DOMException('The transaction was aborted.', 'AbortError'))
  })
}

// ---------------------------------------------------------------------------------------------------
// The format gate (3.2 `format`, 3.7)

/**
 * Whether this build may write. A library at a higher `format` than this build knows is read-only: "This
 * library was made by a newer Memoir. Update the app." The same gate disables retire, inbox imports and
 * migration, so an old build cannot disturb a newer layout. A meta record this build cannot interpret at
 * all (including a format-1 record without its `stats`) fails closed the same way. A library with no meta
 * record yet is not writable either: the record is created through `handle.ensureMeta`, which is the only
 * way in, so nothing is ever written into a library that no build has claimed.
 */
export type LibraryGate =
  | { writable: true }
  | { writable: false; reason: 'newer-format'; format: number }
  | { writable: false; reason: 'unreadable-meta' }
  | { writable: false; reason: 'no-meta' }

function hasMetaShape(meta: Record<string, unknown>): boolean {
  const stats = meta.stats
  return typeof meta.createdAt === 'string'
    && typeof meta.authoritative === 'boolean'
    && (meta.origin === 'fresh' || meta.origin === 'migrated')
    && isRecord(stats)
    && ['memoirs', 'photoBytes', 'audioBytes', 'textBytes'].every((key) => typeof stats[key] === 'number' && Number.isFinite(stats[key]))
}

export function libraryGate(meta: unknown): LibraryGate {
  if (meta === undefined || meta === null) return { writable: false, reason: 'no-meta' }
  if (!isRecord(meta) || typeof meta.format !== 'number' || !Number.isInteger(meta.format) || meta.format < 1) {
    return { writable: false, reason: 'unreadable-meta' }
  }
  // A higher format may have a different shape, so only the version is read from it.
  if (meta.format > LIBRARY_FORMAT) return { writable: false, reason: 'newer-format', format: meta.format }
  return hasMetaShape(meta) ? { writable: true } : { writable: false, reason: 'unreadable-meta' }
}

/** Thrown when something tries to write while the gate is closed. */
export class LibraryReadOnlyError extends Error {
  readonly gate: Extract<LibraryGate, { writable: false }>

  constructor(gate: Extract<LibraryGate, { writable: false }>) {
    super(gate.reason === 'newer-format'
      ? 'This library was made by a newer Memoir. Update the app.'
      : gate.reason === 'no-meta'
        ? 'The library has not been set up, so nothing is written to it.'
        : 'The library record could not be read, so nothing is written to it.')
    this.name = 'LibraryReadOnlyError'
    this.gate = gate
  }
}

/**
 * Thrown by a write while a Delete all is unfinished (`meta['clear-intent']` is there). Whatever the write
 * would add, the replay of that Delete all would remove it again, so nothing is written until it has finished.
 * The facade replays on open (`LibraryClear.open`) and again on this error, then retries.
 */
export class LibraryClearPendingError extends Error {
  constructor() {
    super('A Delete all has not finished yet, so nothing is written until it has.')
    this.name = 'LibraryClearPendingError'
  }
}

export type LibraryOpenFailure =
  /** There is no IndexedDB. */
  | 'unavailable'
  /**
   * The database is at a higher IndexedDB version than this build opens (VersionError): a newer layout.
   * The facade (5a) must map this to the read-only `newer-format` state ("Update the app"), never to "there
   * is no library": the library exists and is intact, and treating it as missing would invite a rebuild.
   */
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

/** One open connection, with what was last read from `meta['library']`. */
export class LibraryHandle {
  // Private on purpose: every transaction goes through `begin` (reads) or `write` (writes), which keep the
  // closed-connection error and the format gate in one place.
  private readonly db: IDBDatabase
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

  /** The gate as of the last time this handle looked at the meta record (at open, and in every write). */
  get gate(): LibraryGate {
    return libraryGate(this.metaRecord)
  }

  /** False once the connection was closed, whoever closed it. Ask the store for a new handle. */
  get isOpen(): boolean {
    return !this.closed
  }

  /** @internal Called by the store when the connection goes away. */
  markClosed(): void {
    this.closed = true
  }

  /** Throws `LibraryReadOnlyError` when the gate, as last read, is closed. */
  assertWritable(): void {
    const gate = this.gate
    if (!gate.writable) throw new LibraryReadOnlyError(gate)
  }

  private transaction(stores: readonly LibraryStoreName[], mode: IDBTransactionMode): IDBTransaction {
    if (this.closed) throw new LibraryOpenError('closed')
    try {
      return this.db.transaction([...stores], mode)
    } catch (error) {
      if (errorName(error) === 'InvalidStateError') throw new LibraryOpenError('closed', error)
      throw error
    }
  }

  /** A read-only transaction. */
  begin(stores: LibraryStoreName | readonly LibraryStoreName[]): IDBTransaction {
    return this.transaction(typeof stores === 'string' ? [stores] : stores, 'readonly')
  }

  /**
   * The only way to write. Opens a `readwrite` transaction over `stores` plus `meta`, reads
   * `meta['library']` first inside it, refreshes the handle's copy, and aborts with `LibraryReadOnlyError`
   * when the gate is closed (a newer format, a meta record this build cannot read, or none at all). The check
   * is made in the same transaction as the writes, so a newer build that raised `format` after this tab
   * opened cannot be written into by this tab. (Such a build must also raise `LIBRARY_DB_VERSION`, which makes
   * this tab close; this check is the second line of defence.)
   *
   * The same transaction reads `meta['clear-intent']` and refuses with `LibraryClearPendingError` while one is
   * there (3.11: a write made between the intent and its replay would be wiped by the replay). Only Delete all's
   * own steps pass `{ clearing: true }`.
   *
   * `run` gets the transaction and may await only IndexedDB requests of it. The result of `run` is returned
   * once the transaction has committed; if `run` throws, the transaction is aborted and nothing is written.
   */
  async write<T>(
    stores: LibraryStoreName | readonly LibraryStoreName[],
    run: (tx: IDBTransaction) => Promise<T> | T,
    { clearing = false }: { clearing?: boolean } = {},
  ): Promise<T> {
    const wanted = typeof stores === 'string' ? [stores] : stores
    const tx = this.transaction([...new Set<LibraryStoreName>([STORE_META, ...wanted])], 'readwrite')
    const done = idbTransactionDone(tx)
    done.catch(() => undefined) // a failure before it is awaited is reported by the await that threw
    try {
      const existing = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
      this.metaRecord = existing
      this.assertWritable()
      if (!clearing && (await idbRequest(tx.objectStore(STORE_META).get(CLEAR_INTENT_KEY))) !== undefined) {
        throw new LibraryClearPendingError()
      }
      const result = await run(tx)
      await done
      return result
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // The transaction has already finished.
      }
      await done.catch(() => undefined)
      throw error
    }
  }

  /**
   * Creates `meta['library']` when it does not exist yet, in one transaction, and returns the record that is
   * there afterwards. An existing record is never replaced, so two tabs racing cannot both decide the
   * library is theirs. This is the one write that does not need a meta record to exist; it is still refused
   * while the gate is closed by a record that is there.
   */
  async ensureMeta(make: () => LibraryMeta): Promise<LibraryMeta> {
    const tx = this.transaction([STORE_META], 'readwrite')
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    const store = tx.objectStore(STORE_META)
    const existing = await idbRequest(store.get(LIBRARY_META_KEY))
    this.metaRecord = existing
    if (existing !== undefined) {
      const gate = libraryGate(existing)
      tx.abort()
      await done.catch(() => undefined)
      if (!gate.writable) throw new LibraryReadOnlyError(gate)
      return existing as LibraryMeta
    }
    const record = make()
    if (!libraryGate(record).writable) {
      tx.abort()
      await done.catch(() => undefined)
      throw new LibraryCodecError('The library record to create is not a valid format 1 record.')
    }
    store.put(record, LIBRARY_META_KEY)
    await done
    this.metaRecord = record
    return record
  }

  /**
   * For Delete all only (3.11, as built): puts a fresh record over a `meta['library']` that this build cannot
   * interpret (`unreadable-meta`), which would otherwise make Delete all impossible. A record that can be read is
   * left alone and returned; a library at a newer format is never touched (`LibraryReadOnlyError`); a missing one is
   * created. The unreadable record held nothing this build could use.
   */
  async replaceUnreadableMeta(make: () => LibraryMeta): Promise<LibraryMeta> {
    const tx = this.transaction([STORE_META], 'readwrite')
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    const store = tx.objectStore(STORE_META)
    const existing = await idbRequest(store.get(LIBRARY_META_KEY))
    this.metaRecord = existing
    const gate = libraryGate(existing)
    if (gate.writable || (!gate.writable && gate.reason === 'newer-format')) {
      tx.abort()
      await done.catch(() => undefined)
      if (!gate.writable) throw new LibraryReadOnlyError(gate)
      return existing as LibraryMeta
    }
    const record = make()
    store.put(record, LIBRARY_META_KEY)
    await done
    this.metaRecord = record
    return record
  }
}

/**
 * What the old layout's writers (`storage.ts`) need to know before they write: whether a Delete all of the new
 * layout is unfinished. Opens `memoir.library` only if it exists (an open that would create it is aborted, so
 * looking never creates a database) and reads `meta['clear-intent']` and `meta['clear-receipt']`. `null` when the
 * database cannot be opened or has no `meta` store.
 */
export async function peekClearState(factory: IDBFactory | null): Promise<{ intent: boolean; receipt: boolean } | null> {
  if (!factory) return null
  let db: IDBDatabase
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest
      try {
        request = factory.open(LIBRARY_DB_NAME)
      } catch (error) {
        reject(error)
        return
      }
      request.onupgradeneeded = () => {
        // It did not exist. Looking must not create it.
        try {
          request.transaction?.abort()
        } catch {
          // Already finished.
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('open failed'))
      request.onblocked = () => reject(new Error('open blocked'))
    })
  } catch {
    return null
  }
  try {
    if (!db.objectStoreNames.contains(STORE_META)) return null
    const tx = db.transaction(STORE_META, 'readonly')
    const metas = tx.objectStore(STORE_META)
    const [intent, receipt] = await Promise.all([
      idbRequest(metas.get(CLEAR_INTENT_KEY)),
      idbRequest(metas.get(CLEAR_RECEIPT_KEY)),
    ])
    return { intent: intent !== undefined, receipt: receipt !== undefined }
  } catch {
    return null
  } finally {
    db.close()
  }
}

/**
 * What a read-only look at `memoir.library` found: it does not exist, it cannot be read, or these `meta` keys (each
 * `undefined` when missing). Never creates the database: the open that would create it is aborted.
 */
export type LibraryPeek =
  | { state: 'absent' }
  | { state: 'unreadable' }
  | { state: 'present'; values: Record<string, unknown> }

/**
 * For the facade (5a): which layout is the library in, without waking `memoir.library` up. Release A must not create the
 * database on a device that has never migrated (5.4 step 4: "no new database"), so the first question of every launch is
 * answered here, by looking. Reads the given `meta` keys in one read-only transaction.
 */
export async function peekLibraryMeta(
  factory: IDBFactory | null,
  keys: readonly string[],
  { trustListing = true }: { trustListing?: boolean } = {},
): Promise<LibraryPeek> {
  if (!factory) return { state: 'absent' }
  // Where the engine can list its databases, a library that is not listed is absent without opening anything: the cheap look.
  // A listing that fails, or an engine without `databases()`, falls through to the open that is aborted when it would create.
  // `trustListing: false` skips it (the caller has another sign that a library should exist: an engine may list incompletely).
  if (trustListing && typeof factory.databases === 'function') {
    try {
      const listed = await factory.databases()
      if (Array.isArray(listed) && !listed.some((entry) => entry?.name === LIBRARY_DB_NAME)) return { state: 'absent' }
    } catch {
      // Look by opening.
    }
  }
  let absent = false
  let db: IDBDatabase
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      let request: IDBOpenDBRequest
      try {
        request = factory.open(LIBRARY_DB_NAME)
      } catch (error) {
        reject(error)
        return
      }
      request.onupgradeneeded = () => {
        // It did not exist. Looking must not create it.
        absent = true
        try {
          request.transaction?.abort()
        } catch {
          // Already finished.
        }
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('open failed'))
      request.onblocked = () => reject(new Error('open blocked'))
    })
  } catch {
    return absent ? { state: 'absent' } : { state: 'unreadable' }
  }
  try {
    // No meta store: an upgrade that never finished (an engine that keeps the empty database after an aborted first open). The
    // real library creates its stores in one upgrade, so this is no library, and the Release A skip must not read it as one.
    if (!db.objectStoreNames.contains(STORE_META)) return { state: 'absent' }
    const metas = db.transaction(STORE_META, 'readonly').objectStore(STORE_META)
    const found = await Promise.all(keys.map((key) => idbRequest(metas.get(key))))
    return { state: 'present', values: Object.fromEntries(keys.map((key, index) => [key, found[index]])) }
  } catch {
    return { state: 'unreadable' }
  } finally {
    db.close()
  }
}

export type LibraryStore = {
  /** The cached connection, opened on first use and reopened after a `close` or a `versionchange`. */
  open(): Promise<LibraryHandle>
  /** Closes the connection (also one that is still opening). The next `open()` opens a new one. */
  close(): void
  /**
   * What names the database this store opens: the IndexedDB factory it uses (null when there is none). Stores over one factory
   * open one database, so the page's lease is kept per database, not per store object (`libraryLeaseFor`). A stand-in
   * without it is told apart by its own identity.
   */
  database?(): object | null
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

  // Known gap (docs/19, Release B risks): on an engine where an aborted open of an absent `memoir.library` leaves an empty v1 database,
  // `peekLibraryMeta` says "absent" (there is no `meta` record) but this open finds version 1, runs no upgrade, and the read of
  // `meta` below fails with a missing store. Not handled here: opening such a database again at a higher version would put it above
  // `LIBRARY_DB_VERSION`, and every later open at the constant version would fail with a VersionError.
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
    database() {
      return factory()
    },
  }
}

// ---------------------------------------------------------------------------------------------------
// The lock (3.1)

export type LockRequester = { request: (name: string, options: { signal?: AbortSignal }, callback: () => unknown) => Promise<unknown> }

/**
 * Runs `run` under the Web Lock `memoir.archive`, as `storage.ts` does for the old record, so new and old
 * builds exclude each other where the lock exists. Without Web Locks it just runs: the lease of 3.5
 * (`library-lease.ts`) is what a migration or an import run takes there, while ordinary saves, restores and
 * Delete all take neither (docs/19 "As built (4c)").
 *
 * NOT REENTRANT (for 4a and everything that copies between the two layouts): Web Locks are exclusive and a
 * request waits behind the holder even when the holder is the same page, so calling this from inside `run`,
 * or calling one of `storage.ts`'s helpers that takes the same lock (`readArchiveWithReport`,
 * `updateArchive`, ...) while holding it, deadlocks. A migration step that needs both layouts takes the lock
 * once and uses lock-free internals for the old record.
 *
 * TODO(4a, 5a): `storage.ts` has no lock-held variant of its old-record helpers yet; every one of them
 * (`readArchiveWithReport`, `updateArchive`, the clear, ...) takes this same lock itself. The migration and the
 * facade need such a variant (the helpers' bodies without `withArchiveLock`) before they call both layouts
 * under one lock, or they deadlock.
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
  constructor(message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'LibraryCodecError'
  }
}

/** The key of a memoir's audio asset record. */
export function audioAssetKey(memoirId: string): string {
  return `audio:${memoirId}`
}

/** The same for the voice note: its own slot, so a song and a recording never share a key. */
export function voiceAssetKey(memoirId: string): string {
  return `voice:${memoirId}`
}

/** "image/jpeg" for "data:image/jpeg;base64,...", else ''. The data itself is stored verbatim. */
function mimeOf(data: string): string {
  const match = /^data:([^;,]*)/i.exec(data)
  return match?.[1]?.trim() ?? ''
}

/**
 * A fast synchronous hash of a string: two independent 32-bit FNV-1a lanes, written as 16 hex digits. It
 * only has to tell different data apart inside one memoir (the key also carries the length), and it cannot
 * be `crypto.subtle`, which is asynchronous and may not be awaited while a transaction is open.
 */
export function contentHash(text: string): string {
  let a = 0x811c9dc5
  let b = 0xcbf29ce4
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    a = Math.imul(a ^ unit, 0x01000193)
    b = Math.imul(b ^ unit, 0x000001b3)
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

export function assetHash(kind: AssetRecord['kind'], data: string): string {
  return contentHash(`${kind}\0${data}`)
}

export function isStoredAsset(value: unknown): value is StoredAsset {
  return isRecord(value)
    && typeof value.size === 'number'
    && typeof value.mime === 'string'
    && typeof value.key === 'string'
    && typeof value.hash === 'string'
}

/** An object that was already in the stored memoir where a data string goes, kept as `{ literal: <it> }`. */
function isLiteral(value: unknown): value is { literal: unknown } {
  return isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'literal')
}

type Wanted = { want: string; kind: 'photo' | 'audio'; data: string }

/**
 * Where a caller already knows the content hash of a data string (`assetHash(kind, data)`), it can say so and
 * the codec does not hash that string again. Returns `undefined` for a string it does not know. It must return
 * exactly what `assetHash` would, for the same kind and data.
 */
export type HashOf = (kind: 'photo' | 'audio', data: string) => string | undefined

/**
 * Moves every photo's and the audio's data string out of a stored memoir body. Returns the body with each
 * `dataUrl` replaced by a `StoredAsset`, and the asset records, one per distinct data string. Everything else
 * in the body (unknown fields, `_w`, odd values) is carried over as it is. Used on records that read as a
 * memoir, so every asset entry has an id and a data string.
 *
 * **Keys.** A photo's record key is its entry id. The audio always has a content key,
 * `audio:<memoirId>#<hash>:<length>`: it is replaced in place (one slot per memoir), and a plain key would
 * hold different data from one save to the next. The schema also allows a memoir to repeat an id with
 * different data; one key cannot hold both. When an id has more than one distinct data string in this body,
 * *every* entry with it gets a content key `<id>#<hash of the data>:<length>` and none uses the plain id. A
 * content key means the same data in every save, whichever other photos are added or removed. Records that
 * this save no longer references are released by the caller. A photo under a plain id is expected never to
 * change; if one does (a restore, a hand-edited file), the stored `hash` shows it and the save rewrites it.
 *
 * An object that was already where a data string goes (it cannot be a photo, but a link soundtrack may carry
 * one) is kept inside `{ literal }`, so it can never be taken for a reference.
 *
 * `hashOf` lets a caller that already holds the hash of a data string (the very string it loaded) skip hashing it.
 */
export function dehydrateBody(
  raw: Record<string, unknown>,
  memoirId: string,
  hashOf?: HashOf,
): { body: Record<string, unknown>; assets: AssetRecord[] } {
  const photoOf = (entry: unknown): Wanted | null =>
    isRecord(entry) && typeof entry.dataUrl === 'string' && typeof entry.id === 'string'
      ? { want: entry.id, kind: 'photo', data: entry.dataUrl }
      : null
  const track = raw.musicTrack
  const audio: Wanted | null = isRecord(track) && typeof track.dataUrl === 'string'
    ? { want: audioAssetKey(memoirId), kind: 'audio', data: track.dataUrl }
    : null

  const variants = new Map<string, Set<string>>()
  const note = (wanted: Wanted | null) => {
    if (!wanted) return
    const set = variants.get(wanted.want) ?? new Set<string>()
    set.add(`${wanted.kind}\0${wanted.data}`)
    variants.set(wanted.want, set)
  }
  if (Array.isArray(raw.assets)) for (const entry of raw.assets) note(photoOf(entry))
  note(audio)
  const recording = raw.voiceNote
  const voice: Wanted | null = isRecord(recording) && typeof recording.dataUrl === 'string'
    ? { want: voiceAssetKey(memoirId), kind: 'audio', data: recording.dataUrl }
    : null
  note(voice)

  const records = new Map<string, AssetRecord>()
  function claim(wanted: Wanted): StoredAsset {
    const hash = hashOf?.(wanted.kind, wanted.data) ?? assetHash(wanted.kind, wanted.data)
    const key = wanted.kind === 'photo' && variants.get(wanted.want)?.size === 1
      ? wanted.want
      : `${wanted.want}#${hash}:${wanted.data.length}`
    const held = records.get(key)
    if (held && (held.data !== wanted.data || held.kind !== wanted.kind)) {
      throw new LibraryCodecError(`Two different assets of one memoir would share the key ${key}.`)
    }
    const mime = mimeOf(wanted.data)
    if (!held) {
      records.set(key, { memoirId, id: key, kind: wanted.kind, mime, encoding: 'data-url', data: wanted.data, size: wanted.data.length })
    }
    return { size: wanted.data.length, mime, key, hash }
  }

  const body: Record<string, unknown> = { ...raw }
  if (Array.isArray(raw.assets)) {
    body.assets = raw.assets.map((entry: unknown) => {
      const photo = photoOf(entry)
      if (photo) return { ...(entry as Record<string, unknown>), dataUrl: claim(photo) }
      if (isRecord(entry) && isRecord(entry.dataUrl)) return { ...entry, dataUrl: { literal: entry.dataUrl } }
      return entry
    })
  }
  if (isRecord(track)) {
    if (audio) body.musicTrack = { ...track, dataUrl: claim(audio) }
    else if (isRecord(track.dataUrl)) body.musicTrack = { ...track, dataUrl: { literal: track.dataUrl } }
  }
  if (isRecord(recording)) {
    if (voice) body.voiceNote = { ...recording, dataUrl: claim(voice) }
    else if (isRecord(recording.dataUrl)) body.voiceNote = { ...recording, dataUrl: { literal: recording.dataUrl } }
  }
  return { body, assets: [...records.values()] }
}

/**
 * The inverse of `dehydrateBody`: puts the data strings back from `lookup` (asset record key -> data) and
 * unwraps `{ literal }`. Only a reference that `dehydrateBody` wrote counts (`size`, `mime` and `key`); any
 * other object is left as it is. Returns the keys that could not be found when any is missing; the memoir is
 * then reported as damaged and left alone (3.2 "Nothing is deleted on inference").
 */
export function hydrateBody(
  body: Record<string, unknown>,
  lookup: (key: string, ref: StoredAsset, kind: 'photo' | 'audio') => string | undefined,
): { ok: true; raw: Record<string, unknown> } | { ok: false; missing: string[] } {
  const missing: string[] = []

  function restore(entry: Record<string, unknown>, kind: 'photo' | 'audio'): Record<string, unknown> {
    const ref = entry.dataUrl
    if (isLiteral(ref)) return { ...entry, dataUrl: ref.literal }
    if (!isStoredAsset(ref)) return entry
    const data = lookup(ref.key, ref, kind)
    if (data === undefined) {
      missing.push(ref.key)
      return entry
    }
    return { ...entry, dataUrl: data }
  }

  const raw: Record<string, unknown> = { ...body }
  if (Array.isArray(body.assets)) {
    raw.assets = body.assets.map((entry: unknown) => (isRecord(entry) ? restore(entry, 'photo') : entry))
  }
  if (isRecord(body.musicTrack)) raw.musicTrack = restore(body.musicTrack, 'audio')
  if (isRecord(body.voiceNote)) raw.voiceNote = restore(body.voiceNote, 'audio')
  return missing.length ? { ok: false, missing } : { ok: true, raw }
}

export type StoredRefs = Map<string, { size: number; mime: string; hash: string }>

/**
 * The asset keys a stored body (a `MemoirRecord.body`, with its references in place) refers to, with the
 * size, type and content hash it recorded for each. `recordFromEdit` measures what to write and release
 * against this; 3b passes the one of the record that is current at save time as `before`.
 */
export function storedRefs(body: unknown): StoredRefs {
  const refs: StoredRefs = new Map()
  if (!isRecord(body)) return refs
  const visit = (entry: unknown) => {
    if (isRecord(entry) && isStoredAsset(entry.dataUrl)) {
      refs.set(entry.dataUrl.key, { size: entry.dataUrl.size, mime: entry.dataUrl.mime, hash: entry.dataUrl.hash })
    }
  }
  if (Array.isArray(body.assets)) body.assets.forEach(visit)
  visit(body.musicTrack)
  visit(body.voiceNote)
  return refs
}

const RECORD_KEYS = new Set(['id', 'v', 'rev', 'updatedAt', 'dayKey', 'body', 'cover', 'swatches', 'envelope'])

/** A memoir read from the library, with the stored body (data strings restored) it was read from. */
export type LoadedMemoir = {
  memoir: Memoir
  /** The body with its data strings restored: the memoir as the old format stored it, unsealed. */
  raw: Record<string, unknown>
  /** What the stored body recorded for each asset key it refers to (3b compares new assets against this). */
  stored: ReadonlyMap<string, { size: number; mime: string; hash: string }>
  /** Keys a later build added to the record itself. */
  extra: Record<string, unknown>
  envelope?: MemoirRecord['envelope']
}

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
  const item = readStoredRecord(hydrated.raw, SEAL_AWARE)
  if (!item || item.memoir.id !== record.id) return { ok: false, reason: 'unreadable' }
  const extra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (!RECORD_KEYS.has(key)) extra[key] = value
  }
  return {
    ok: true,
    memoir: item.memoir,
    raw: hydrated.raw,
    stored: storedRefs(record.body),
    extra,
    ...(record.envelope ? { envelope: record.envelope } : {}),
  }
}

/** What building a record for a save produces. */
export type BuiltRecord = {
  record: MemoirRecord
  /** One record per data string in the body, whether or not it changed. */
  assets: AssetRecord[]
  /**
   * The asset records the writer must put: a key the stored body did not have, a key whose size, type or
   * content hash differs from what the stored body recorded, and, for a replacement or a first write, all of
   * them.
   */
  write: AssetRecord[]
  /** Keys the stored body referred to that the new body does not: the writer deletes these with the record. */
  release: string[]
  memoir: Memoir
}

/** The keys of an envelope other than the memoir's own, and the keys inside `sealed` other than `v` and `memoir`. */
function envelopeExtras(stored: unknown): MemoirRecord['envelope'] | undefined {
  if (!hasSealedKey(stored) || !isRecord(stored.sealed)) return undefined
  const outer: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(stored)) {
    if (!['id', 'createdAt', 'updatedAt', 'sealedUntil', 'sealed'].includes(key)) outer[key] = value
  }
  const inner: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(stored.sealed)) {
    if (key !== 'v' && key !== 'memoir') inner[key] = value
  }
  return Object.keys(outer).length || Object.keys(inner).length ? { outer, inner } : undefined
}

function buildRecord(
  body: Record<string, unknown>,
  memoir: Memoir,
  rev: number,
  carry: { extra?: Record<string, unknown>; envelope?: MemoirRecord['envelope']; before?: StoredRefs | ReadonlyMap<string, { size: number; mime: string; hash: string }>; all?: boolean; hashOf?: HashOf },
): BuiltRecord {
  const split = dehydrateBody(body, memoir.id, carry.hashOf)
  const first = Array.isArray(split.body.assets)
    ? split.body.assets.find((entry): entry is Record<string, unknown> & { dataUrl: StoredAsset } => isRecord(entry) && isStoredAsset(entry.dataUrl))
    : undefined
  const before = carry.before
  const now = storedRefs(split.body)
  const write = carry.all || !before
    ? split.assets
    : split.assets.filter((asset) => {
      const had = before.get(asset.id)
      return !had || had.size !== asset.size || had.mime !== asset.mime || had.hash !== now.get(asset.id)?.hash
    })
  return {
    record: {
      ...carry.extra,
      id: memoir.id,
      v: 1,
      rev,
      updatedAt: memoir.updatedAt,
      dayKey: memoirDay(memoir),
      body: split.body,
      ...(first ? { cover: first.dataUrl.key } : {}),
      ...(carry.envelope ? { envelope: carry.envelope } : {}),
    },
    assets: split.assets,
    write,
    release: before ? [...before.keys()].filter((key) => !now.has(key)) : [],
    memoir,
  }
}

/**
 * A record read from the old format (a migration or an import) as a library record: unwrapped from a sealed
 * envelope (a library keeps the plain body, 3.10, and what a later build kept around the envelope goes in
 * `record.envelope`) and with its data strings moved to asset records. The body is otherwise exactly what was
 * stored, `_w` and unknown fields included. `null` when the record cannot be read as a memoir, or its assets
 * cannot be given distinct keys (a hash collision, which needs a crafted file); callers keep it verbatim
 * (salvage). Every asset record is to be written.
 */
export function recordFromStored(raw: unknown, { rev = 1 }: { rev?: number } = {}): BuiltRecord | null {
  const item = readStoredRecord(raw, SEAL_AWARE)
  if (!item) return null
  const body = unwrapStoredRecord(raw)
  if (!isRecord(body)) return null
  try {
    return buildRecord(body, item.memoir, rev, { envelope: envelopeExtras(raw), all: true })
  } catch (error) {
    // Two different assets that would share a key: this one record goes to salvage, and cannot stop a batch.
    if (error instanceof LibraryCodecError) return null
    throw error
  }
}

/**
 * A memoir the app saved as a library record. Goes through the P1a pass-through (`toStoredRecord`, 3.9) so
 * unknown fields, rejected values and hidden names of the stored body survive an edit, the record is stamped
 * with `_w`, and the seal rules of 3.10 apply: a seal still ahead stays in the body, a seal whose day has
 * come is settled to `capsuleOpenedOn` by an edit (not by a replacement), and a cleared seal is gone.
 *
 * - `base` is what `memoirFromRecord` returned for the record this edit started from; `null` for a new memoir.
 * - `derivedFrom: 'replace'` writes the memoir as it is (a restore or an import), with no pass-through, and
 *   writes every asset record. A replacement that is the same memoir as `base` changes nothing: the stored
 *   body is carried as it is (as `toStoredRecords` does) and only `rev` moves.
 *
 * The result says which asset records to `write` and which keys to `release` (see `BuiltRecord`). They are
 * measured against `before`, the references of the record that is stored *at save time* (`storedRefs` of its
 * body), which defaults to what `base` was loaded with. A save must pass the current one when the record may
 * have changed since the draft was loaded (another tab added photo x: the merge drops x, and x is released).
 * The pass-through still runs against `base`.
 *
 * `edited` and `base` must hold real data strings. 3b's placeholder merge (4.2, `asset:<id>:<size>`) must
 * turn each placeholder back into the data it stands for before calling: the content hash is taken over the
 * data, so a placeholder would look like a changed photo, or hide a changed one.
 *
 * `hashOf` says which data strings already have a known content hash (the strings a load returned), so that
 * only new data is hashed.
 *
 * Throws `LibraryCodecError` when the memoir cannot be prepared (a save keeps the draft; nothing is lost).
 */
export function recordFromEdit(
  edited: Memoir,
  base: LoadedMemoir | null,
  { rev = 1, derivedFrom = 'edit', today = todayDay(), before, hashOf }: { rev?: number; derivedFrom?: DerivedFrom; today?: string; before?: StoredRefs; hashOf?: HashOf } = {},
): BuiltRecord {
  const edit = derivedFrom === 'edit'
  const carry = { extra: base?.extra, before: before ?? base?.stored, hashOf }
  if (!edit && base && sameValue(edited, base.memoir)) {
    return buildRecord(base.raw, base.memoir, rev, { ...carry, envelope: base.envelope, all: true })
  }
  let stored: Record<string, unknown>
  try {
    // The stored record is rebuilt as the old format held it (an envelope for a sealed memoir, with whatever
    // a later build kept around it), so the pass-through sees exactly what it would see in the old layout.
    const template = edit && base ? oldFormatRecord(base.raw, base.envelope) : undefined
    stored = edit && base
      ? toStoredRecord(edited, base.memoir, template, SEAL_AWARE, today)
      : toStoredRecord(edited, edited, undefined, SEAL_AWARE, edit ? today : '')
  } catch (error) {
    throw new LibraryCodecError('The memoir could not be prepared for storage.', error)
  }
  const body = unwrapStoredRecord(stored)
  const item = readStoredRecord(body, SEAL_AWARE)
  if (!isRecord(body) || !item) throw new LibraryCodecError('The memoir could not be prepared for storage.')
  return buildRecord(body, item.memoir, rev, { ...carry, envelope: envelopeExtras(stored), all: !edit })
}

/**
 * The record in the old format for a library body (data strings restored, as in `LoadedMemoir.raw`): a memoir
 * with a valid seal becomes a sealed envelope, anything else is returned as it is. `envelope` is
 * `MemoirRecord.envelope`: what a later build kept around the envelope comes back with it. For the sentinel,
 * backups and anything else that leaves the library for the old layout (3.10: "Where it applies").
 */
export function oldFormatRecord(raw: Record<string, unknown>, envelope?: MemoirRecord['envelope']): unknown {
  const template = envelope ? { ...envelope.outer, sealed: { ...envelope.inner } } : undefined
  return wrapStoredBody({ ...raw }, template) ?? raw
}
