import { isSealed } from './capsule.ts'
import { todayDay } from './day-date.ts'
import {
  createLibraryClear,
  isSentinel,
  LibraryClearIncompleteError,
  type LibraryClear,
} from './library-clear.ts'
import { createLibraryImports, ImportsAnswerSkippedError, type ImportsOutcome, type ImportsSkipReason, type LibraryImports } from './library-imports.ts'
import { createLibraryMigration, type LibraryMigration, type MigrationOutcome } from './library-migrate.ts'
import { createLibrary, mergeProgressOf, type Library, type LibraryReport, type MergeOutcome } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  createLibraryStore,
  isLibraryPendingClearMarker,
  LIBRARY_META_KEY,
  LIBRARY_PENDING_CLEAR_KEY,
  libraryGate,
  LibraryClearPendingError,
  LibraryOpenError,
  LibraryReadOnlyError,
  peekLibraryMeta,
  withLibraryLock,
  type LibraryGate,
  type LibraryPeek,
  type LibraryStore,
  type LockRequester,
  type Notice,
} from './library-store.ts'
import {
  clearArchiveStorageLockHeld,
  OLD_LAYOUT,
  PartialArchiveClearError,
  readArchiveWithReportLockHeld,
  updateArchiveLockHeld,
  type ArchiveContext,
  type ArchiveReport,
  type ArchiveTransform,
  type UnreadableArchiveRecord,
} from './storage.ts'
import type { DerivedFrom } from './stored-records.ts'
import type { Memoir } from './types.ts'

/*
 * Phase 5a of docs/19 (storage that grows): the facade. It is the one place the app asks to read, save, delete, restore
 * or clear the library, and it chooses the layout: the old record in `memoir.client` (`storage.ts`, untouched) or
 * `memoir.library` (the 3x and 4x modules), per `meta['library']`, per operation.
 *
 * Where it lives. The spec says "`storage.ts` chooses". `storage.ts` is imported by the new layout's own modules (clear,
 * imports, migrate), so the chooser cannot live in it without a cycle; `storage.ts` stays the old layout and this file is
 * above both. The names the app used (`readArchiveWithReport`, `updateArchive`, `clearArchiveStorage`) are exported
 * here with the same signatures, so a caller changes one import line.
 *
 * What it decides, in order, on every launch (`start`):
 *  1. Look, without creating anything, whether `memoir.library` exists (`peekLibraryMeta`). With the switch off
 *     (`MIGRATE`, Release A) and no library and no pending-clear marker the old layout is used as it always was: no
 *     `clear.open()`, no new database (5.4 step 4: "no new database"), nothing different from the build before it.
 *  2. Otherwise `clear.open()` first (the replay of a Delete all, and the look for an older build's Delete all; nothing may
 *     open `memoir.client` before it), then the mode: authoritative library is `v4`, anything else is `legacy`.
 *  3. A pending Delete all, or a v2 marker with a library that cannot be opened, is a state of its own (`clear`). Nothing
 *     else is read: the person is told "Delete all not finished" and can retry.
 *  4. `v4`: `imports.run()` before the first list. `legacy` with the switch on: the migration, in the background, after the
 *     per-device gate. Saves, restore and merge stay on the old layout until it commits.
 */

/** Release A: the migration never starts. Release B flips this one line (3.8). */
export const MIGRATE = false

/** The per-device gate of 3.8: a write to the old record without the P1a build tag in this many days holds the migration back. */
export const GATE_DAYS = 14

const DAY_MS = 24 * 60 * 60 * 1000

/** `memoir.notices-dismissed.v1`: `kind@at` of the information notices this device was told about and closed. */
export const DISMISSED_NOTICES_KEY = 'memoir.notices-dismissed.v1'

// ---------------------------------------------------------------------------------------------------
// Public types

export type StorageMode = 'legacy' | 'v4' | 'localStorage'

/** A Delete all that has begun and is not finished: `unfinished`, or the marker is there and the library cannot be opened. */
export type ClearState = { kind: 'unfinished' | 'cannot-open' }

export type ReadOnlyState = 'newer-format' | 'unreadable-meta' | 'unavailable'

export type MigrationView =
  /** Not migrating: the switch is off, the library is authoritative, or there is nothing to do. */
  | { state: 'none' }
  | { state: 'running'; phase: 'reading' | 'copying' | 'verifying' | 'committing'; copied: number; total: number }
  /** Back-off after unfinished attempts (3.5). */
  | { state: 'waiting'; retryAfter: string }
  | { state: 'blocked'; reason: 'quota' | 'memory' | 'verify-failed' | 'error' }
  /** The per-device gate (3.8): an older build wrote to this device recently. Shown to nobody; retried on later runs. */
  | { state: 'held-back'; since: string }

export type StorageNotice =
  | { kind: 'old-delete-all'; at: string }
  | { kind: 'old-removed'; at: string; entries: Array<{ id: string; title: string | null; sealed: boolean; known: boolean }> }
  | { kind: 'old-held'; at: string; count: number; held: 'older-than-clear' | 'stale-source' | 'mixed' }
  | { kind: 'library-rebuilt'; at: string; from: string }
  | { kind: 'library-not-found'; at: string }

export type LibraryState = {
  phase: 'starting' | 'ready'
  mode: StorageMode
  clear: ClearState | null
  readOnly: ReadOnlyState | null
  notices: StorageNotice[]
  migration: MigrationView
  /** From the last Delete all that finished: localStorage keys that could not be removed (3.11). Empty when none, or once dismissed. */
  localKeysLeft: string[]
  indexedDbUnavailable: boolean
  /** Goes up whenever the library changed under the app (an import, the migration's commit): the app lists again. */
  revision: number
}

/** What a read or a write gives back: the old `ArchiveReport`, plus what the facade knows about the layout. */
export type ArchiveView = ArchiveReport & {
  mode: StorageMode
  /** A Delete all is unfinished: no memoirs are given (3.11). */
  clearPending?: ClearState
  readOnly?: ReadOnlyState
}

/**
 * What a backup reads (5b, docs/19 4.2). On `memoir.library` `memoirs` is a stream: one memoir at a time with its photos, so a
 * library of any size is never held whole. On the old layout it is the list the old read gave, as before.
 */
export type BackupRead = {
  memoirs: readonly Memoir[] | AsyncIterable<Memoir>
  /** One stored memoir whole, or null (it is not there or cannot be read). For an unsaved edit that has to meet its stored copy. */
  find(id: string): Promise<Memoir | null>
  /**
   * Whether the stream gave this memoir without a photo or recording whose data is not on this device (`each()`'s
   * `missing-assets-partial`, said just before the memoir is given). An unsaved edit is not merged into such a copy: the edit may hold
   * the data the copy lacks.
   */
  isPartial?(id: string): boolean
  /**
   * Read after `memoirs` has been given out. `unreadable`: stored records that are not in the backup (their titles when they may be
   * shown). `incomplete`: memoirs that are in it without a photo or a recording whose data is not on this device. `editCopy`: the title
   * of an unsaved edit that went into the file as a separate copy (`backupSourceWithUnsavedMemoir`).
   */
  finish(): { unreadable: UnreadableArchiveRecord[]; incomplete: number; editCopy?: string }
}

/**
 * What a restore did (5b). `legacy`: the transform ran on the old layout, as it always did. `v4`: the copies were merged one
 * memoir at a time into `memoir.library` (`Library.merge`, 3c); `view` is the library read again afterwards, or null when that
 * read failed (the write is done and the app lists again: the revision went up).
 */
export type RestoreRun =
  | { layout: 'legacy'; view: ArchiveView }
  | { layout: 'v4'; outcome: MergeOutcome; view: ArchiveView | null }

export type FacadeOptions = {
  /** Default `MIGRATE`. A test turns it on. */
  migrate?: boolean
  /** Default `window.indexedDB`; `null` for none. */
  indexedDB?: IDBFactory | null
  IDBKeyRange?: typeof IDBKeyRange
  /** Default `window.localStorage`, when it can be reached; `null` for none. */
  localStorage?: Storage | null
  /** Default `navigator.locks` (without it the lease of 4c takes over inside the modules). */
  locks?: LockRequester | null
  estimate?: (() => Promise<{ usage?: number; quota?: number }>) | null
  now?: () => Date
  today?: () => string
  build?: string
  createId?: () => string
  /** Passed to the migration and the imports: about 25 memoirs a transaction. A test makes it small. */
  batchMemoirs?: number
  /** A test can stand in for the whole new layout (`store`) or watch the migration's steps. */
  store?: LibraryStore
  clientTimeoutMs?: number
  /**
   * For tests: told each step that matters for the order of a launch, as it starts. `clear.open` and `clear.opened` bracket the
   * replay of a Delete all; `old-read` is a read of the old layout, `migrate` and `imports.run` are the two runs that follow it.
   */
  trace?: (step: 'clear.open' | 'clear.opened' | 'old-read' | 'migrate' | 'imports.run') => void
  /** How long a look at `memoir.library` is waited for (a connection that never closes must not stall the lock). Default 5 s. */
  peekTimeoutMs?: number
  /** How long after `sentinel-changed` ("try again soon", 3.5) the imports run once more. Default 3 s. */
  retryAfterMs?: number
}

export type LibraryFacade = {
  /** The launch: see the file comment. Memoised; `retryClear` and `restart` run it again. */
  start(): Promise<ArchiveView>
  /** `readArchiveWithReport`. After `start`. A strict read refuses (throws) a library that is pending a clear or closed to this build. */
  read(options?: { migrateLegacy?: boolean; strict?: boolean }): Promise<ArchiveView>
  /** `updateArchive`: the shim of 4.1. */
  update(transform: ArchiveTransform, signal?: AbortSignal, options?: { derivedFrom?: DerivedFrom }): Promise<ArchiveView>
  /**
   * What a library backup reads (5b). Strict: a pending Delete all or a library closed to this build rejects, never an empty file.
   * On `memoir.library` the memoirs are a stream (`Library.each`), on the old layout the list.
   */
  backup(): Promise<BackupRead>
  /**
   * Restore (5b). On `memoir.library` each memoir of `incoming` is merged in its own transaction (`Library.merge`: never deletes,
   * every write stays when a later one fails, a rerun finishes it). Before the migration has committed the library is not the person's
   * copy, so the restore stays on the old layout: `legacy` is the transform of the old restore, run by `updateArchive` as before. A
   * Delete all that is pending, or a library closed to this build, rejects with nothing written. A failure after some memoirs were
   * written carries `mergeProgress` and lists the app again.
   */
  restore(incoming: readonly Memoir[], legacy: ArchiveTransform, signal?: AbortSignal): Promise<RestoreRun>
  /** Delete all. Resolves with the localStorage keys that could not be removed (empty when none). */
  deleteAll(): Promise<{ localKeysLeft: string[] }>
  /** "Try again" of "Delete all not finished". */
  retryClear(): Promise<ArchiveView>
  /** Runs the launch again (after the library could not be opened, say). */
  restart(): Promise<ArchiveView>
  /** "Try again" of a blocked migration. */
  retryMigration(): Promise<void>
  /** What the launch-time run does again later: the imports on a migrated library, the migration (if allowed) on an old one. Coalesced. */
  maintain(): Promise<void>
  /** The idle scrub of deleted memoirs (3.6). */
  tidy(): Promise<void>
  /** The notice `old-delete-all`: Keep. (Remove all is `deleteAll`.) */
  keepAfterOldDeleteAll(): Promise<void>
  answerOldRemoved(answer: 'keep' | 'remove'): Promise<void>
  answerOldHeld(answer: 'add' | 'remove'): Promise<void>
  /** Closes an information notice on this device. */
  dismiss(kind: 'library-rebuilt' | 'library-not-found' | 'local-keys-left', at?: string): void
  state(): LibraryState
  subscribe(listener: () => void): () => void
  /** Resolves when no background work (the migration, an imports run) is running. For tests and for waiting on a launch. */
  whenIdle(): Promise<void>
}

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = []
  for (let depth = 0; depth < 6 && error !== undefined && error !== null; depth += 1) {
    chain.push(error)
    error = typeof error === 'object' ? (error as { cause?: unknown }).cause : undefined
  }
  return chain
}

/** `mergeProgress`, as 3c attaches it, for the writes the shim made before it stopped (restore reads it). */
function attachProgress(error: unknown, added: number, updated: number): void {
  if (typeof error !== 'object' || error === null || added + updated === 0) return
  try {
    Object.defineProperty(error, 'mergeProgress', {
      value: { added, updated, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 },
      configurable: true,
      writable: true,
      enumerable: false,
    })
  } catch {
    // A frozen error carries nothing; the library is still as the restore left it.
  }
}

/** The ids of unreadable records a restore or an import must not put a plain copy over: those that may carry a seal (no title, or the seal line). */
function maybeSealedIds(unreadable: readonly UnreadableArchiveRecord[]): Set<string> {
  const ids = new Set<string>()
  for (const { id, title } of unreadable) {
    if (id && (title === null || /^sealed\b/i.test(title))) ids.add(id)
  }
  return ids
}

function isAuthoritative(peek: LibraryPeek): boolean {
  if (peek.state !== 'present') return false
  const meta = peek.values[LIBRARY_META_KEY]
  return libraryGate(meta).writable && isRecord(meta) && meta.authoritative === true
}

function gateOf(peek: LibraryPeek): LibraryGate | null {
  return peek.state === 'present' ? libraryGate(peek.values[LIBRARY_META_KEY]) : null
}

/** An older build wrote this envelope without the build tag, recently: the evidence of the per-device gate (3.8). */
function recentStampLessWrite(value: unknown, now: number): string | null {
  if (!isRecord(value) || (value.version !== 2 && value.version !== 3) || !Array.isArray(value.memoirs)) return null
  if (isSentinel(value)) return null
  if (typeof value.w === 'string' && value.w) return null
  if (typeof value.updatedAt !== 'string') return null
  const at = Date.parse(value.updatedAt)
  if (Number.isNaN(at)) return null
  // A time ahead of the clock is recent, too: the clock may have been set back.
  return now - at < GATE_DAYS * DAY_MS ? value.updatedAt : null
}

/** One read of the live record of `memoir.client` that never creates the database. `undefined` when there is none. (Exported so a read-only look from outside can ask the same question.) */
export async function peekOldRecord(factory: IDBFactory): Promise<unknown> {
  let created = false
  const db = await new Promise<IDBDatabase | null>((resolve) => {
    let request: IDBOpenDBRequest
    try {
      request = factory.open(OLD_LAYOUT.databaseName)
    } catch {
      resolve(null)
      return
    }
    request.onupgradeneeded = () => {
      created = true
      try {
        request.transaction?.abort()
      } catch {
        // Already finished.
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => resolve(null)
    request.onblocked = () => resolve(null)
  })
  if (!db || created) return undefined
  try {
    if (!db.objectStoreNames.contains(OLD_LAYOUT.storeName)) return undefined
    const request = db.transaction(OLD_LAYOUT.storeName, 'readonly').objectStore(OLD_LAYOUT.storeName).get(OLD_LAYOUT.recordKey)
    return await new Promise<unknown>((resolve) => {
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(undefined)
    })
  } catch {
    return undefined
  } finally {
    db.close()
  }
}

const EMPTY_STATE = (): LibraryState => ({
  phase: 'starting',
  mode: 'legacy',
  clear: null,
  readOnly: null,
  notices: [],
  migration: { state: 'none' },
  localKeysLeft: [],
  indexedDbUnavailable: false,
  revision: 0,
})

// ---------------------------------------------------------------------------------------------------
// The facade

export function createLibraryFacade(options: FacadeOptions = {}): LibraryFacade {
  const migrateOn = options.migrate ?? MIGRATE
  const now = options.now ?? (() => new Date())
  const today = options.today ?? (() => todayDay())

  function factory(): IDBFactory | null {
    if (options.indexedDB !== undefined) return options.indexedDB
    return typeof window === 'undefined' ? null : window.indexedDB ?? null
  }

  function storage(): Storage | null {
    if (options.localStorage !== undefined) return options.localStorage
    try {
      return typeof window === 'undefined' ? null : window.localStorage
    } catch {
      return null
    }
  }

  const lockOption = options.locks !== undefined ? { locks: options.locks } : {}
  const rangeOption = options.IDBKeyRange !== undefined ? { IDBKeyRange: options.IDBKeyRange } : {}

  /** A v2 marker in localStorage: a Delete all of this layout was asked for. It may be finished already (a receipt beside it says so). */
  function marker(): string | null {
    try {
      const value = storage()?.getItem(LIBRARY_PENDING_CLEAR_KEY) ?? null
      return isLibraryPendingClearMarker(value) ? value : null
    } catch {
      return null
    }
  }

  // --- the parts, built once, over one store (so the lease and the connection are shared)

  type Parts = { store: LibraryStore; library: Library; clear: LibraryClear; imports: LibraryImports; migration: LibraryMigration }
  let built: Parts | null = null

  function parts(): Parts {
    if (built) return built
    const idb = factory()
    const local = storage()
    const store = options.store ?? createLibraryStore({ indexedDB: idb })
    const shared = {
      store,
      ...lockOption,
      ...rangeOption,
      indexedDB: idb,
      localStorage: local,
      now,
      ...(options.today ? { today: options.today } : {}),
      ...(options.build ? { build: options.build } : {}),
      ...(options.clientTimeoutMs !== undefined ? { clientTimeoutMs: options.clientTimeoutMs } : {}),
    }
    const library = createLibrary({
      store,
      ...lockOption,
      ...rangeOption,
      now,
      ...(options.today ? { today: options.today } : {}),
      ...(options.build ? { build: options.build } : {}),
    })
    const clear = createLibraryClear({
      store,
      ...lockOption,
      indexedDB: idb,
      localStorage: local,
      now,
      ...(options.createId ? { createId: options.createId } : {}),
      ...(options.clientTimeoutMs !== undefined ? { clientTimeoutMs: options.clientTimeoutMs } : {}),
    })
    const imports = createLibraryImports({
      ...shared,
      ...(options.batchMemoirs !== undefined ? { batchMemoirs: options.batchMemoirs } : {}),
    })
    const migration = createLibraryMigration({
      ...shared,
      ...(options.estimate !== undefined ? { estimate: options.estimate } : {}),
      ...(options.createId ? { createId: options.createId } : {}),
      ...(options.batchMemoirs !== undefined ? { batchMemoirs: options.batchMemoirs } : {}),
      // 4b's retire hangs on the commit, under the migration's own lock and lease.
      onCommitted: () => imports.onCommitted(),
      onProgress: ({ phase, copied, total }) => {
        setState({ migration: { state: 'running', phase, copied, total } })
      },
    })
    built = { store, library, clear, imports, migration }
    return built
  }

  // --- state

  let state: LibraryState = EMPTY_STATE()
  const listeners = new Set<() => void>()
  /** Titles of the memoirs of the last read, for the `old-removed` list. Sealed memoirs are never named. */
  let titles = new Map<string, { title: string; sealed: boolean }>()

  function setState(patch: Partial<LibraryState>): void {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  function bump(): void {
    setState({ revision: state.revision + 1 })
  }

  function viewOf(report: ArchiveReport, extra: Partial<ArchiveView> = {}): ArchiveView {
    return { ...report, mode: state.mode, ...extra }
  }

  function pendingView(clear: ClearState): ArchiveView {
    return { memoirs: [], unreadable: [], mode: state.mode, clearPending: clear }
  }

  function readOnlyView(readOnly: ReadOnlyState): ArchiveView {
    return { memoirs: [], unreadable: [], mode: state.mode, readOnly }
  }

  // --- notices

  function dismissed(): Set<string> {
    try {
      const raw = storage()?.getItem(DISMISSED_NOTICES_KEY)
      const parsed: unknown = raw ? JSON.parse(raw) : []
      return new Set(Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [])
    } catch {
      return new Set()
    }
  }

  /** Dismissals of this session when localStorage cannot keep them. */
  const dismissedHere = new Set<string>()

  function noticeViews(values: Record<string, unknown>): StorageNotice[] {
    const records = Array.isArray(values.notices) ? values.notices : []
    const closed = dismissed()
    const imports = isRecord(values.imports) ? values.imports : null
    const held = imports && Array.isArray(imports.held) ? imports.held : []
    const result: StorageNotice[] = []
    for (const entry of records) {
      if (!isRecord(entry) || typeof entry.kind !== 'string' || typeof entry.at !== 'string') continue
      const notice = entry as unknown as Notice
      if (notice.kind === 'old-delete-all' && notice.state === 'open') {
        result.push({ kind: 'old-delete-all', at: notice.at })
      } else if (notice.kind === 'old-removed' && notice.state === 'open' && Array.isArray(notice.ids)) {
        result.push({
          kind: 'old-removed',
          at: notice.at,
          entries: notice.ids.filter((id): id is string => typeof id === 'string').map((id) => {
            const known = titles.get(id)
            return { id, title: known && !known.sealed ? known.title : null, sealed: known?.sealed === true, known: known !== undefined }
          }),
        })
      } else if (notice.kind === 'old-held' && notice.state === 'open' && typeof notice.count === 'number') {
        const reasons = new Set(held.filter(isRecord).map((item) => item.reason))
        const kind = reasons.size === 1 && reasons.has('stale-source') ? 'stale-source' : reasons.size === 1 && reasons.has('older-than-clear') ? 'older-than-clear' : 'mixed'
        result.push({ kind: 'old-held', at: notice.at, count: notice.count, held: kind })
      } else if ((notice.kind === 'library-rebuilt' || notice.kind === 'library-not-found')
        && !closed.has(`${notice.kind}@${notice.at}`) && !dismissedHere.has(`${notice.kind}@${notice.at}`)) {
        result.push(notice.kind === 'library-rebuilt'
          ? { kind: 'library-rebuilt', at: notice.at, from: typeof notice.from === 'string' ? notice.from : notice.at }
          : { kind: 'library-not-found', at: notice.at })
      }
    }
    return result
  }

  /**
   * `peekLibraryMeta` with the two guards the facade needs. (1) An engine's `databases()` may list incompletely: when it says
   * "absent" but the old live record is the sentinel (a library should exist), the answer is checked by opening and aborting
   * instead. (2) A look that does not answer within `peekTimeoutMs` is "unreadable", which is never authoritative: it runs under
   * the lock on every legacy operation, and a blocked upgrade elsewhere must not stall them all.
   */
  async function lookLibrary(idb: IDBFactory | null, keys: readonly string[]): Promise<LibraryPeek> {
    const guarded = <T,>(work: Promise<T>, late: T): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(late), options.peekTimeoutMs ?? 5000)
      })
      return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
    }
    const unreadable: LibraryPeek = { state: 'unreadable' }
    const first = await guarded(peekLibraryMeta(idb, keys), unreadable)
    // Only for Release A's skip (switch off, no marker): with the switch on `clear.open()` opens the library itself, and with a marker
    // the pending Delete all decides; and nothing may look at `memoir.client` before `clear.open()` has had its turn.
    if (first.state !== 'absent' || !idb || typeof idb.databases !== 'function' || migrateOn || marker() !== null) return first
    const live = await guarded(peekOldRecord(idb), undefined)
    return isSentinel(live) ? guarded(peekLibraryMeta(idb, keys, { trustListing: false }), unreadable) : first
  }

  async function refreshNotices(): Promise<void> {
    const peek = await lookLibrary(factory(), ['notices', 'imports'])
    setState({ notices: peek.state === 'present' ? noticeViews(peek.values) : [] })
  }

  function learnTitles(memoirs: readonly Memoir[]): void {
    const day = today()
    titles = new Map(memoirs.map((memoir) => [memoir.id, { title: memoir.title, sealed: isSealed(memoir, day) }]))
  }

  // --- the layout: which one is the library now

  /** Asks `meta['library']`, without creating anything. Moves the mode to `v4` once the library is authoritative (it never goes back). */
  async function refreshMode(): Promise<StorageMode> {
    if (state.mode === 'v4') return 'v4'
    const idb = factory()
    if (!idb) return state.mode
    const peek = await lookLibrary(idb, [LIBRARY_META_KEY])
    if (isAuthoritative(peek)) switchToV4()
    return state.mode
  }

  /** Another tab committed the migration: from now on this tab uses the library, and the app lists again. */
  function switchToV4(): void {
    if (state.mode === 'v4') return
    setState({ mode: 'v4' })
    bump()
  }

  /**
   * Delete all pending (3.11): an intent, or a v2 marker with no receipt. A marker and a library that cannot be looked at is pending as well.
   * `clearedAt` is the watermark `meta['library']` held in the same look (one transaction, so the two agree): a restore passes it to
   * `merge` so that a Delete all that finishes after this look ends the restore.
   */
  async function lookClear(): Promise<{ pending: ClearState | null; clearedAt: string | null | undefined }> {
    const idb = factory()
    const hasMarker = marker() !== null
    // `clearedAt: undefined` is "not seen": a look that did not get the library's record (no database, an open error, a timeout) is not a
    // library that was never cleared, and the first merge step then takes its own baseline.
    if (!idb) return { pending: hasMarker ? { kind: 'cannot-open' } : null, clearedAt: undefined }
    const peek = await lookLibrary(idb, [CLEAR_INTENT_KEY, CLEAR_RECEIPT_KEY, LIBRARY_META_KEY])
    if (peek.state === 'present') {
      const intent = peek.values[CLEAR_INTENT_KEY] !== undefined
      const receipt = peek.values[CLEAR_RECEIPT_KEY] !== undefined
      const meta = peek.values[LIBRARY_META_KEY]
      const record = typeof meta === 'object' && meta !== null ? (meta as { clearedAt?: unknown }) : null
      return { pending: intent || (hasMarker && !receipt) ? { kind: 'unfinished' } : null, clearedAt: record === null ? undefined : typeof record.clearedAt === 'string' ? record.clearedAt : null }
    }
    return { pending: hasMarker ? { kind: 'cannot-open' } : null, clearedAt: undefined }
  }

  async function pendingClear(): Promise<ClearState | null> {
    return (await lookClear()).pending
  }

  function noteClear(clear: ClearState | null): void {
    if (state.clear?.kind !== clear?.kind) setState({ clear })
  }

  /** What the errors that mean "a Delete all is pending" or "closed to this build" do to the state, then the error again. */
  function noteRefusal(error: unknown): void {
    if (error instanceof LibraryClearPendingError || error instanceof LibraryClearIncompleteError) {
      noteClear({ kind: 'unfinished' })
    } else if (error instanceof LibraryReadOnlyError) {
      setState({ readOnly: error.gate.reason === 'newer-format' ? 'newer-format' : 'unreadable-meta' })
    } else if (error instanceof LibraryOpenError && error.reason === 'newer-version') {
      setState({ readOnly: 'newer-format' })
    }
  }

  // --- reads

  type V4Read = { memoirs: Memoir[]; revs: Map<string, number>; unreadable: UnreadableArchiveRecord[] }

  /** Every readable memoir of the library with its photos (what the app holds until 8a), and the records that cannot be read. */
  async function readAllV4(strict: boolean): Promise<V4Read | ArchiveView> {
    const { library } = parts()
    const report: LibraryReport = await library.list()
    if (report.clearPending) {
      noteClear({ kind: 'unfinished' })
      if (strict) throw new LibraryClearPendingError()
      return pendingView({ kind: 'unfinished' })
    }
    if (report.readOnly) {
      setState({ readOnly: report.readOnly })
      if (strict && !report.gate.writable) throw new LibraryReadOnlyError(report.gate)
      return readOnlyView(report.readOnly)
    }
    if (!report.gate.writable) {
      // No meta record: nobody claimed this library, so it is not the person's copy. `refreshMode` only chooses `v4` for an authoritative one.
      return { memoirs: [], revs: new Map(), unreadable: [...report.unreadable] }
    }
    noteClear(null)
    const memoirs: Memoir[] = []
    const revs = new Map<string, number>()
    const unreadable = [...report.unreadable]
    for (const summary of report.summaries) {
      const result = await library.loadResult(summary.id)
      if (result.ok) {
        memoirs.push(result.memoir)
        revs.set(summary.id, result.rev)
      } else if (result.reason !== 'missing') {
        unreadable.push({ id: summary.id, title: summary.sealed ? null : summary.title })
      }
    }
    learnTitles(memoirs)
    return { memoirs, revs, unreadable }
  }

  function isView(value: V4Read | ArchiveView): value is ArchiveView {
    return 'mode' in value
  }

  async function readV4(strict: boolean): Promise<ArchiveView> {
    const read = await readAllV4(strict)
    if (isView(read)) return read
    return viewOf({ memoirs: read.memoirs, unreadable: read.unreadable })
  }

  async function readLegacy(readOptions: { migrateLegacy?: boolean; strict?: boolean }): Promise<ArchiveView> {
    // 3.11: the old record is still readable while a Delete all is unfinished, but it must not be shown as current.
    const pending = await pendingClear()
    noteClear(pending)
    if (pending) {
      if (readOptions.strict) throw new LibraryClearPendingError()
      return pendingView(pending)
    }
    const idb = factory()
    // The layout is looked at again inside the lock (3.5 "Multi-tab"): this read may have waited behind a migration, after
    // which `memoir.client` holds only the sentinel, and a read with `migrateLegacy` would write the old layout again.
    const report = await withLibraryLock(async () => {
      if (idb && isAuthoritative(await lookLibrary(idb, [LIBRARY_META_KEY]))) return 'switch' as const
      options.trace?.('old-read')
      return readArchiveWithReportLockHeld(readOptions)
    }, lockOption)
    if (report === 'switch') {
      switchToV4()
      return readV4(readOptions.strict === true)
    }
    learnTitles(report.memoirs)
    setState({ indexedDbUnavailable: report.indexedDbUnavailable === true })
    return viewOf(report)
  }

  async function readCurrent(readOptions: { migrateLegacy?: boolean; strict?: boolean }): Promise<ArchiveView> {
    const mode = await refreshMode()
    return mode === 'v4' ? readV4(readOptions.strict === true) : readLegacy(readOptions)
  }

  // --- the launch

  let launching: Promise<ArchiveView> | null = null
  let background: Promise<void> = Promise.resolve()

  function inBackground(work: () => Promise<void>): Promise<void> {
    const run = background.then(work).catch(() => undefined)
    background = run
    return run
  }

  async function launch(): Promise<ArchiveView> {
    setState({ phase: 'starting', clear: null, readOnly: null })
    const idb = factory()
    if (!idb) {
      // No IndexedDB at all: the localStorage fallback is the library, unless a Delete all of this layout is waiting (3.11).
      if (marker()) {
        setState({ phase: 'ready', mode: 'localStorage', clear: { kind: 'cannot-open' } })
        return pendingView({ kind: 'cannot-open' })
      }
      setState({ mode: 'localStorage' })
      const view = await readLegacy({ migrateLegacy: true })
      setState({ phase: 'ready' })
      return view
    }

    const peek = await lookLibrary(idb, [LIBRARY_META_KEY])
    if (peek.state === 'absent' && marker() === null && !migrateOn) {
      // Release A on a device that never migrated: the old layout, as it was, and no new database.
      setState({ mode: 'legacy' })
      const view = await readLegacy({ migrateLegacy: true })
      setState({ phase: 'ready' })
      return view
    }

    // The replay of a Delete all, and the look for an older build's, before anything reads or writes either layout.
    try {
      options.trace?.('clear.open')
      await parts().clear.open()
      options.trace?.('clear.opened')
    } catch (error) {
      return openFailed(error, peek)
    }

    const after = await lookLibrary(idb, [LIBRARY_META_KEY])
    const gate = gateOf(after)
    if (gate && !gate.writable && gate.reason !== 'no-meta') {
      const readOnly = gate.reason === 'newer-format' ? 'newer-format' : 'unreadable-meta'
      setState({ phase: 'ready', mode: 'v4', readOnly })
      return readOnlyView(readOnly)
    }
    if (isAuthoritative(after)) {
      setState({ mode: 'v4' })
      await runImports()
    } else {
      setState({ mode: 'legacy' })
      // The evidence of the per-device gate is taken before the first read: that read imports a newer localStorage envelope into
      // the old record and removes the key, which would erase it.
      if (migrateOn) launchEvidence = await gateEvidence()
    }
    const view = await readCurrent({ migrateLegacy: true })
    // After the read: a notice names a memoir by the title the read just learned (a sealed one is never named).
    await refreshNotices()
    setState({ phase: 'ready' })
    if (state.mode !== 'v4' && migrateOn && !view.clearPending) void inBackground(() => runMigration(false))
    return view
  }

  /** `clear.open()` could not finish. What each failure means for the person (3.11, 3.7). */
  async function openFailed(error: unknown, peek: LibraryPeek): Promise<ArchiveView> {
    const chain = causeChain(error)
    if (chain.some((entry) => entry instanceof LibraryReadOnlyError) || chain.some((entry) => entry instanceof LibraryOpenError && entry.reason === 'newer-version')) {
      // A library at a newer format (or a newer IndexedDB version): the facade says "Update the app", never "no library" (3.7).
      setState({ phase: 'ready', mode: 'v4', readOnly: 'newer-format' })
      return readOnlyView('newer-format')
    }
    if (error instanceof PartialArchiveClearError || error instanceof LibraryClearIncompleteError) {
      setState({ phase: 'ready', clear: { kind: 'unfinished' } })
      return pendingView({ kind: 'unfinished' })
    }
    if (error instanceof LibraryOpenError) {
      const pending = await pendingClear()
      if (pending) {
        // A marker waits and the library cannot be opened: the clear cannot be finished or checked, so the old list is not shown as current.
        setState({ phase: 'ready', clear: pending })
        return pendingView(pending)
      }
      if (isAuthoritative(peek)) {
        setState({ phase: 'ready', mode: 'v4', readOnly: 'unavailable' })
        return readOnlyView('unavailable')
      }
      // A library that was never the person's copy cannot be opened: the old layout carries on, as it did before this build.
      setState({ mode: 'legacy' })
      const view = await readLegacy({ migrateLegacy: true })
      setState({ phase: 'ready' })
      return view
    }
    throw error
  }

  function ready(): Promise<ArchiveView> {
    if (!launching) {
      launching = launch().catch((error: unknown) => {
        launching = null
        setState({ phase: 'ready' })
        throw error
      })
    }
    return launching
  }

  // --- the migration

  /** What the launch saw before its read: the time of a recent write without the build tag, or null. Kept until it is old enough. */
  let launchEvidence: string | null = null

  /** The time of the newest write without the P1a tag in the old record or the localStorage fallback, if it is recent (3.8). */
  async function gateEvidence(): Promise<string | null> {
    const idb = factory()
    const at = now().getTime()
    if (idb) {
      const since = recentStampLessWrite(await peekOldRecord(idb), at)
      if (since) return since
    }
    try {
      const raw = storage()?.getItem('memoir.archive.v2') ?? null
      const since = raw === null ? null : recentStampLessWrite(JSON.parse(raw), at)
      if (since) return since
    } catch {
      // A value that is not JSON is no evidence of a recent write.
    }
    return null
  }

  /** The per-device gate of 3.8: has a build without the P1a tag written to the old layout in the last `GATE_DAYS` days? */
  async function deviceGate(): Promise<{ ok: true } | { ok: false; since: string }> {
    const remembered = launchEvidence !== null && recentStampLessWrite({ version: 3, memoirs: [], updatedAt: launchEvidence }, now().getTime()) !== null
    const since = remembered ? launchEvidence : await gateEvidence()
    return since === null ? { ok: true } : { ok: false, since }
  }

  async function runMigration(retry: boolean): Promise<void> {
    if (!migrateOn || state.mode === 'v4') return
    const idb = factory()
    if (!idb) return
    // "Try again" does not skip the gate: an older build that wrote lately may still be open.
    const gate = await deviceGate()
    if (!gate.ok) {
      setState({ migration: { state: 'held-back', since: gate.since } })
      return
    }
    setState({ migration: { state: 'running', phase: 'reading', copied: 0, total: 0 } })
    let outcome: MigrationOutcome
    try {
      options.trace?.('migrate')
      outcome = await parts().migration.migrate({ retry })
    } catch (error) {
      // An unexpected failure: the old layout keeps working and the run stays counted (3.5). Nothing is said until it blocks.
      setState({ migration: { state: 'none' } })
      noteRefusal(error)
      return
    }
    switch (outcome.result) {
      case 'committed':
        setState({ mode: 'v4', migration: { state: 'none' } })
        // The commit is durable even when the retire step did not finish; `run` finishes it.
        await runImports()
        await refreshNotices()
        bump()
        return
      case 'waiting':
        setState({ migration: { state: 'waiting', retryAfter: outcome.retryAfter } })
        return
      case 'blocked':
        setState({ migration: { state: 'blocked', reason: outcome.reason } })
        return
      case 'skipped':
        setState({ migration: { state: 'none' } })
        // `superseded` is another tab's run ("another tab is on it", not a problem); the others are refusals the state already shows.
        if (outcome.reason === 'authoritative') {
          if ((await refreshMode()) === 'v4') bump()
        } else if (outcome.reason === 'newer-format') {
          setState({ readOnly: 'newer-format' })
        } else if (outcome.reason === 'unreadable-meta') {
          setState({ readOnly: 'unreadable-meta' })
        } else if (outcome.reason === 'clear-pending') {
          noteClear({ kind: 'unfinished' })
        }
        return
    }
  }

  // --- the imports

  async function runImports(): Promise<void> {
    if (state.mode !== 'v4') return
    let outcome: ImportsOutcome
    try {
      options.trace?.('imports.run')
      outcome = await parts().imports.run()
    } catch (error) {
      noteRefusal(error)
      return
    }
    if (outcome.result === 'done') {
      const { totals } = outcome
      if (outcome.snapshots > 0 || outcome.localCollected > 0
        || totals.added + totals.updated + totals.deleted + totals.renamed + totals.noticeCopies > 0) bump()
      await refreshNotices()
    } else if (outcome.reason === 'clear-pending') {
      noteClear({ kind: 'unfinished' })
    } else if (outcome.reason === 'newer-format') {
      setState({ readOnly: 'newer-format' })
    }
    // `superseded` is another tab's run: not a problem, and it says nothing. `sentinel-changed` and `cleared-meanwhile` (a Delete all finished while the run was looking) are "try again soon" (3.5): once more
    // after a short wait, a few times at most, and it says nothing either.
    if (outcome.result === 'skipped' && (outcome.reason === 'sentinel-changed' || outcome.reason === 'cleared-meanwhile')) scheduleImportsRetry()
    else if (outcome.result === 'done') importRetries = 0
  }

  let importRetries = 0
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  function scheduleImportsRetry(): void {
    if (importRetries >= 3 || retryTimer !== null) return
    importRetries += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      void inBackground(runImports)
    }, options.retryAfterMs ?? 3000)
    // A pending retry never keeps a process alive.
    ;(retryTimer as { unref?: () => void }).unref?.()
  }

  /** A relaunch or a Delete all begins again from its own state: a retry planned by the run before it is not wanted. */
  function cancelImportsRetry(): void {
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
    importRetries = 0
  }

  // --- writes

  /** The shim of 4.1 over `memoir.library`: read all, run the transform, write only what came back as a different object, remove what vanished. */
  async function updateV4(transform: ArchiveTransform, signal: AbortSignal | undefined): Promise<ArchiveView> {
    signal?.throwIfAborted()
    const { library } = parts()
    const read = await readAllV4(true)
    if (isView(read)) return read
    const context: ArchiveContext = { sealedIds: maybeSealedIds(read.unreadable) }
    const next = transform(read.memoirs, context)
    if (next === read.memoirs) return viewOf({ memoirs: read.memoirs, unreadable: read.unreadable })

    const before = new Map(read.memoirs.map((memoir) => [memoir.id, memoir]))
    const known = new Set(read.memoirs)
    const nextIds = new Set(next.map((memoir) => memoir.id))
    const writes = next.filter((memoir) => !known.has(memoir))
    const removals = read.memoirs.filter((memoir) => !nextIds.has(memoir.id))
    let added = 0
    let updated = 0
    try {
      for (const memoir of writes) {
        signal?.throwIfAborted()
        const base = before.get(memoir.id) ?? null
        await library.save({ draft: memoir, base }, signal)
        if (base) updated += 1
        else added += 1
      }
      for (const memoir of removals) {
        signal?.throwIfAborted()
        // `changed` leaves the memoir where it is; the read below shows it, and the app says "This memoir changed".
        await library.remove(memoir.id, memoir.updatedAt, read.revs.get(memoir.id) ?? 0, signal)
      }
    } catch (error) {
      attachProgress(error, added, updated)
      noteRefusal(error)
      throw error
    }
    return readV4(false)
  }

  async function updateLegacy(transform: ArchiveTransform, signal: AbortSignal | undefined, derivedFrom: DerivedFrom): Promise<ArchiveView | 'switch'> {
    const idb = factory()
    return withLibraryLock(async () => {
      // 3.5 "Multi-tab": another tab may have committed the migration. Looking is inside this lock, and the commit is too.
      if (idb && isAuthoritative(await lookLibrary(idb, [LIBRARY_META_KEY]))) return 'switch' as const
      try {
        const report = await updateArchiveLockHeld(transform, signal, { derivedFrom })
        return viewOf(report)
      } catch (error) {
        noteRefusal(error)
        throw error
      }
    }, { signal, ...lockOption })
  }

  async function update(transform: ArchiveTransform, signal?: AbortSignal, updateOptions: { derivedFrom?: DerivedFrom } = {}): Promise<ArchiveView> {
    signal?.throwIfAborted()
    await ready()
    const derivedFrom = updateOptions.derivedFrom ?? 'edit'
    if (state.mode !== 'v4') {
      const done = await updateLegacy(transform, signal, derivedFrom)
      if (done !== 'switch') {
        learnTitles(done.memoirs)
        return done
      }
      switchToV4()
    }
    return updateV4(transform, signal)
  }

  // --- backup and restore (5b)

  /** The stream of a backup of `memoir.library`: the ids at the start, then one memoir per step (`Library.each`). */
  async function backupV4(): Promise<BackupRead> {
    const { library } = parts()
    // The list is the strict check (a pending Delete all, a closed library) and the titles of what cannot be backed up. It reads the
    // text of every record and the keys of the assets, never a photo: the photos come one memoir at a time below.
    const report: LibraryReport = await library.list()
    if (report.clearPending) {
      noteClear({ kind: 'unfinished' })
      throw new LibraryClearPendingError()
    }
    if (report.readOnly) {
      setState({ readOnly: report.readOnly })
      if (!report.gate.writable) throw new LibraryReadOnlyError(report.gate)
    }
    noteClear(null)
    const unreadable = [...report.unreadable]
    const listed = new Set(unreadable.flatMap(({ id }) => (id === null ? [] : [id])))
    // The list names a memoir that lost a photo as damaged, and the stream gives it without that photo: it is in the file, so it is
    // "incomplete" and not "not included".
    const partial = new Set<string>()
    let incomplete = 0
    // A record that went bad since the list was read is named by its id alone.
    const onSkip = (id: string, reason: 'unreadable' | 'missing-assets' | 'missing-assets-partial'): void => {
      if (reason === 'missing-assets-partial') {
        incomplete += 1
        partial.add(id)
      } else if (!listed.has(id)) {
        listed.add(id)
        unreadable.push({ id, title: null })
      }
    }
    async function* stream(): AsyncGenerator<Memoir, void, undefined> {
      try {
        for await (const memoir of library.each({ onSkip })) yield memoir
      } catch (error) {
        noteRefusal(error)
        throw error
      }
    }
    return {
      memoirs: stream(),
      find: (id) => library.load(id),
      isPartial: (id) => partial.has(id),
      finish: () => ({ unreadable: unreadable.filter(({ id }) => id === null || !partial.has(id)), incomplete }),
    }
  }

  async function backup(): Promise<BackupRead> {
    await ready()
    if ((await refreshMode()) === 'v4') return backupV4()
    // What `read({ strict: true })` does on the old layout, step for step. The read can have moved to the library (another tab
    // committed the migration while it waited for the lock): then the list is whole already.
    const view = await readLegacy({ strict: true })
    return {
      memoirs: view.memoirs,
      find: async (id) => view.memoirs.find((memoir) => memoir.id === id) ?? null,
      finish: () => ({ unreadable: view.unreadable, incomplete: 0 }),
    }
  }

  async function restoreV4(incoming: readonly Memoir[], signal: AbortSignal | undefined): Promise<RestoreRun> {
    const { library } = parts()
    // A Delete all that is pending (3.11) refuses every write, and the merge would find that out per memoir; looking first means the
    // person is not made to wait, and a v2 marker whose library cannot be looked at counts too.
    const { pending, clearedAt } = await lookClear()
    noteClear(pending)
    if (pending) throw new LibraryClearPendingError()
    let outcome: MergeOutcome
    try {
      // `expectedClearedAt`: the watermark of the same look, so a Delete all that finishes between it and the first step stops the restore.
      outcome = await library.merge(incoming, { tombstones: 'ignore', ...(clearedAt !== undefined ? { expectedClearedAt: clearedAt } : {}), ...(options.createId ? { createId: options.createId } : {}) }, signal)
    } catch (error) {
      noteRefusal(error)
      // Some copies may be in the library already: the app lists it again.
      const progress = mergeProgressOf(error)
      if (progress && progress.added + progress.updated > 0) bump()
      throw error
    }
    let view: ArchiveView | null = null
    try {
      view = await readV4(false)
    } catch {
      bump()
    }
    return { layout: 'v4', outcome, view }
  }

  async function restore(incoming: readonly Memoir[], legacy: ArchiveTransform, signal?: AbortSignal): Promise<RestoreRun> {
    signal?.throwIfAborted()
    await ready()
    if (state.mode !== 'v4') {
      const done = await updateLegacy(legacy, signal, 'replace')
      if (done !== 'switch') {
        learnTitles(done.memoirs)
        return { layout: 'legacy', view: done }
      }
      // Another tab committed the migration while this one waited for the lock: the library is the person's copy now.
      switchToV4()
    }
    return restoreV4(incoming, signal)
  }

  // --- Delete all

  async function deleteAll(): Promise<{ localKeysLeft: string[] }> {
    cancelImportsRetry()
    await ready()
    const idb = factory()
    // Which layout there is to clear is decided inside the lock: a library another tab creates and commits between a look and
    // the lock would otherwise survive a Delete all that cleared only `memoir.client`. If there is none by then, one created
    // afterwards migrates from a record that is already cleared.
    const oldOnly = await withLibraryLock(async () => {
      const peek = idb ? await lookLibrary(idb, [LIBRARY_META_KEY]) : ({ state: 'absent' } as const)
      if (!idb || (peek.state === 'absent' && marker() === null && !migrateOn)) {
        // No new layout to clear: today's Delete all, exactly (a device without IndexedDB, or Release A that never migrated).
        await clearArchiveStorageLockHeld()
        return true
      }
      return false
    }, lockOption)
    if (oldOnly) {
      learnTitles([])
      setState({ localKeysLeft: [] })
      return { localKeysLeft: [] }
    }
    let result: { localKeysLeft: string[] }
    try {
      result = await parts().clear.deleteAll()
    } catch (error) {
      // Once the intent is written the Delete all will finish; until it has, the library is closed (3.11).
      if (error instanceof LibraryClearIncompleteError || error instanceof PartialArchiveClearError) noteClear({ kind: 'unfinished' })
      else noteRefusal(error)
      throw error
    }
    learnTitles([])
    noteClear(null)
    setState({ localKeysLeft: result.localKeysLeft })
    await refreshNotices()
    return { localKeysLeft: result.localKeysLeft }
  }

  async function retryClear(): Promise<ArchiveView> {
    cancelImportsRetry()
    launching = null
    return ready()
  }

  // --- the answers

  /**
   * An answer the imports did not give (`skipped`, whatever the reason but "already answered") is refused in words, as every other write is,
   * never swallowed: a Delete all that is pending shows its screen; a library closed to this build says so; the rest are "try again".
   */
  function refuseSkippedAnswer(outcome: { result: string; reason?: ImportsSkipReason | 'no-notice' }): void {
    if (outcome.result !== 'skipped' || outcome.reason === undefined || outcome.reason === 'no-notice') return
    if (outcome.reason === 'clear-pending') {
      const error = new LibraryClearPendingError()
      noteRefusal(error)
      throw error
    }
    if (outcome.reason === 'newer-format' || outcome.reason === 'unreadable-meta') setState({ readOnly: outcome.reason })
    throw new ImportsAnswerSkippedError(outcome.reason)
  }

  async function afterAnswer(changedMemoirs: boolean): Promise<void> {
    await refreshNotices()
    if (changedMemoirs) bump()
  }

  const facade: LibraryFacade = {
    start: ready,

    async read(readOptions = {}) {
      await ready()
      return readCurrent(readOptions)
    },

    update,
    backup,
    restore,
    deleteAll,
    retryClear,

    restart() {
      cancelImportsRetry()
      launching = null
      return ready()
    },

    async retryMigration() {
      await ready()
      await inBackground(() => runMigration(true))
    },

    async maintain() {
      await ready()
      if (state.clear || state.readOnly) return
      await inBackground(async () => {
        await refreshMode()
        if (state.mode === 'v4') {
          await runImports()
          return
        }
        if (migrateOn) await runMigration(false)
      })
    },

    async tidy() {
      await ready()
      if (state.mode !== 'v4' || state.clear || state.readOnly) return
      await inBackground(async () => {
        try {
          const outcome = await parts().imports.scrub()
          if (outcome.result === 'done') await refreshNotices()
        } catch (error) {
          noteRefusal(error)
        }
      })
    },

    async keepAfterOldDeleteAll() {
      await ready()
      try {
        await parts().clear.keepAfterOldDeleteAll()
      } catch (error) {
        // A Delete all began (another tab, or the launch could not finish it): the screen says "Delete all not finished", not a generic refusal.
        noteRefusal(error)
        throw error
      }
      await afterAnswer(false)
    },

    async answerOldRemoved(answer) {
      await ready()
      refuseSkippedAnswer(await parts().imports.answerOldRemoved(answer))
      await afterAnswer(answer === 'remove')
    },

    async answerOldHeld(answer) {
      await ready()
      refuseSkippedAnswer(await parts().imports.answerOldHeld(answer))
      await afterAnswer(answer === 'add')
    },

    dismiss(kind, at) {
      if (kind === 'local-keys-left') {
        setState({ localKeysLeft: [] })
        return
      }
      if (!at) return
      const key = `${kind}@${at}`
      dismissedHere.add(key)
      try {
        const all = dismissed()
        all.add(key)
        storage()?.setItem(DISMISSED_NOTICES_KEY, JSON.stringify([...all]))
      } catch {
        // Closed for this visit only.
      }
      setState({ notices: state.notices.filter((notice) => !(notice.kind === kind && notice.at === at)) })
    },

    state: () => state,

    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },

    whenIdle() {
      return background
    },
  }
  return facade
}

// ---------------------------------------------------------------------------------------------------
// The page's own facade, and the old names

let shared: { key: unknown[]; facade: LibraryFacade } | null = null

function environmentKey(): unknown[] {
  const win = typeof window === 'undefined' ? undefined : window
  const local = (() => {
    try {
      return win?.localStorage ?? null
    } catch {
      return null
    }
  })()
  return [win?.indexedDB ?? null, local, typeof navigator === 'undefined' ? null : navigator.locks ?? null]
}

/**
 * The facade of this page, over its own `indexedDB`, `localStorage` and `navigator.locks`. It is made again if any of
 * the three is not the one it was made over (a page never changes them; a test swaps them).
 */
export function getLibraryFacade(): LibraryFacade {
  const key = environmentKey()
  if (!shared || shared.key.some((entry, index) => entry !== key[index])) shared = { key, facade: createLibraryFacade() }
  return shared.facade
}

/** `storage.ts`'s `readArchiveWithReport`, through the facade. */
export function readArchiveWithReport(options: { migrateLegacy?: boolean; strict?: boolean } = {}): Promise<ArchiveView> {
  return getLibraryFacade().read(options)
}

/** `storage.ts`'s `updateArchive`, through the facade (the shim of 4.1 once the library is on `memoir.library`). */
export function updateArchive(transform: ArchiveTransform, signal?: AbortSignal, options: { derivedFrom?: DerivedFrom } = {}): Promise<ArchiveView> {
  return getLibraryFacade().update(transform, signal, options)
}

/** `storage.ts`'s `clearArchiveStorage`, through the facade: Delete all for whichever layout is the library. */
export async function clearArchiveStorage(): Promise<{ localKeysLeft: string[] }> {
  return getLibraryFacade().deleteAll()
}
