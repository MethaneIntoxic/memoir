import { ARCHIVE_LOCK_NAME } from './archive-lock.ts'
import { createId } from './ids.ts'
import {
  isLibraryPendingClearMarker,
  LIBRARY_PENDING_CLEAR_KEY,
  LibraryClearPendingError,
  peekClearState,
} from './library-store.ts'
import type { Memoir } from './types.ts'
import {
  BUILD,
  describeUnreadableRecord,
  sealedRecordIds,
  readStoredRecord,
  carryStoredItems,
  splitStoredRecords,
  toStorableMemoirs,
  toStoredRecords,
  type DerivedFrom,
} from './stored-records.ts'
import { normalizeApiBase } from './validation.ts'

const archiveKey = 'memoir.archive.v2'
const legacyArchiveKey = 'memoir.archive.v1'
const corruptArchiveKey = 'memoir.archive.corrupt'
const apiBaseKey = 'memoir.api-base.v2'
const legacyApiBaseKey = 'memoir.api-base.v1'
const archiveDatabaseName = 'memoir.client'
const archiveDatabaseVersion = 1
const archiveObjectStoreName = 'archive'
const archiveRecordKey = 'memoir.archive'
const pendingClearKey = 'memoir.archive.pending-clear'

/**
 * The names of the old layout, for the Delete all of the new one (`library-clear.ts`, docs/19 3.11), which has to
 * clear `memoir.client` and the localStorage fallback without going through this file's locked helpers.
 */
export const OLD_LAYOUT = {
  databaseName: archiveDatabaseName,
  databaseVersion: archiveDatabaseVersion,
  storeName: archiveObjectStoreName,
  /** The live record's key in the store. It is also the name of the Web Lock. */
  recordKey: archiveRecordKey,
  /** The spare copy's key in the store. */
  corruptKey: corruptArchiveKey,
  /** localStorage: the v1 marker, and the receipt's key in the store. */
  pendingClearKey,
  /** localStorage fallback keys, plus the spare copy. */
  localStorageKeys: [archiveKey, legacyArchiveKey, corruptArchiveKey],
  /** The copy of the live record taken when it is retired (docs/19 3.6, 4b). Unknown to every older build. */
  preV4Key: 'memoir.archive.pre-v4',
  /** `memoir.archive.inbox.<uuid>`: one snapshot of an older build's write, append-only (3.6, 4b). */
  inboxPrefix: 'memoir.archive.inbox.',
} as const

/** True for a marker an old build wrote (`v1:<uuid>`). */
export function isOldPendingClearMarker(value: unknown): value is string {
  return typeof value === 'string' && /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

type ArchiveStoreV2 = {
  version: 2
  updatedAt: string
  memoirs: unknown[]
  fallbackRevision?: string
  /** The build that last wrote this record, as in the IndexedDB envelope. */
  w?: string
}

type ArchiveStoreV3 = {
  version: 3
  updatedAt: string
  memoirs: unknown[]
  fallbackRevision?: string
  /** The build that last wrote this record. Builds without the pass-through drop it when they rewrite it. */
  w?: string
}

type ApiBaseStore = {
  version: 1
  apiBase: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getLocalStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}

function getIndexedDb(): IDBFactory | null {
  return typeof window === 'undefined' ? null : window.indexedDB ?? null
}

function parseJson(raw: string | null): unknown {
  try {
    return raw === null ? null : JSON.parse(raw)
  } catch {
    return null
  }
}

function readJson(key: string): unknown | null {
  return parseJson(getLocalStorage()?.getItem(key) ?? null)
}

function isArchiveStoreV2(value: unknown): value is ArchiveStoreV2 {
  return isRecord(value) && value.version === 2 && typeof value.updatedAt === 'string' && Array.isArray(value.memoirs)
}

function isArchiveStoreV3(value: unknown): value is ArchiveStoreV3 {
  return isRecord(value) && value.version === 3 && typeof value.updatedAt === 'string' && Array.isArray(value.memoirs)
}

function isApiBaseStore(value: unknown): value is ApiBaseStore {
  return isRecord(value) && value.version === 1 && typeof value.apiBase === 'string'
}

/** A stored record that could not be read as a memoir. The id and title are only what could be seen. */
export type UnreadableArchiveRecord = { id: string | null; title: string | null }

export type ArchiveReport = {
  memoirs: Memoir[]
  unreadable: UnreadableArchiveRecord[]
  /** IndexedDB exists, but only the local fallback could be read. */
  indexedDbUnavailable?: true
}

/** The memoir records of an old-layout value (a bare array or a version 2 or 3 envelope), or null when it is neither. */
export function storedRecords(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value
  }

  if (isArchiveStoreV2(value) || isArchiveStoreV3(value)) {
    return value.memoirs
  }

  return null
}

function describeUnreadable(record: unknown): UnreadableArchiveRecord {
  return describeUnreadableRecord(record)
}

function splitArchiveRecords(records: unknown[]) {
  const { items, unreadable } = splitStoredRecords(records)
  return { memoirs: items.map(({ memoir }) => memoir), items, unreadable }
}

/** Same memoirs as parseArchiveMemoirs, plus the stored records that were left out. */
export function parseArchiveReport(value: unknown): ArchiveReport {
  const { memoirs, unreadable } = splitArchiveRecords(storedRecords(value) ?? [])
  return { memoirs, unreadable: unreadable.map(describeUnreadable) }
}

export function parseArchiveMemoirs(value: unknown): Memoir[] {
  return parseArchiveReport(value).memoirs
}

export function createArchiveStore(memoirs: Memoir[], updatedAt = new Date().toISOString()): ArchiveStoreV3 {
  return {
    version: 3,
    updatedAt,
    // A sealed memoir is stored as its envelope, never as a plain record with a seal date.
    memoirs: toStorableMemoirs(memoirs),
  }
}

function unreadableRecords(records: unknown[]): unknown[] {
  return records.filter((record) => !readStoredRecord(record))
}

function readLocalArchives(storage: Storage | null) {
  return [archiveKey, legacyArchiveKey].flatMap((key) => {
    const raw = storage?.getItem(key) ?? null
    const value = parseJson(raw)
    const envelope = key === archiveKey && isArchiveStoreV2(value) ? value : null
    return raw === null ? [] : [{ key, raw, records: storedRecords(value), envelope }]
  })
}

type LocalArchives = ReturnType<typeof readLocalArchives>

function localCorruptValues(archives: LocalArchives): string[] {
  return archives.filter(({ records }) => records === null).map(({ raw }) => raw)
}

function localUnreadableRecords(archives: LocalArchives): unknown[] {
  return archives.flatMap(({ records }) => unreadableRecords(records ?? []))
}

function primaryLocalArchive(archives: LocalArchives) {
  return archives.find(({ records }) => records !== null)
}

function localFallbackRevision(primary: LocalArchives[number] | undefined, indexed: unknown): string | undefined {
  const envelope = primary?.envelope
  if (!envelope) return undefined
  if (typeof envelope.fallbackRevision === 'string') return envelope.fallbackRevision
  if (!isArchiveStoreV2(indexed) && !isArchiveStoreV3(indexed)) return undefined
  // Previous versions of the app wrote an unmarked v2 record when they fell back.
  const revision = `local-v2:${envelope.updatedAt}`
  return indexed.fallbackRevision === revision || Date.parse(envelope.updatedAt) > Date.parse(indexed.updatedAt)
    ? revision
    : undefined
}

function readLocalCorruptArchives(storage: Storage | null): string[] {
  const raw = storage?.getItem(corruptArchiveKey) ?? null
  if (raw === null) return []
  const saved = parseJson(raw)
  return Array.isArray(saved) && saved.every((value) => typeof value === 'string') ? saved : [raw]
}

function removeLocalArchives(storage: Storage | null, archives: LocalArchives) {
  const removed = new Set<LocalArchives[number]>()
  for (const archive of archives) {
    const { key, raw } = archive
    // Cleanup follows a committed migration. A cleanup failure cannot undo that write.
    try {
      if (storage?.getItem(key) === raw) storage.removeItem(key)
      removed.add(archive)
    } catch {
      // A migrated fallback revision is remembered by IndexedDB.
    }
  }
  return removed
}

function describeLocalDamage(archives: LocalArchives, savedCorrupt: string[]): UnreadableArchiveRecord[] {
  const corrupt = new Set([...savedCorrupt, ...localCorruptValues(archives)])
  return [...localUnreadableRecords(archives).map(describeUnreadable), ...[...corrupt].map(() => describeUnreadable(null))]
}

function describeNewDamage(memoirs: Memoir[], current: Memoir[]): UnreadableArchiveRecord[] {
  if (memoirs === current) return []
  const alreadyRead = new Set(current)
  return unreadableRecords(memoirs.filter((memoir) => !alreadyRead.has(memoir))).map(describeUnreadable)
}

function updateLocalArchive(storage: Storage, transform: (memoirs: Memoir[], context: ArchiveContext) => Memoir[], derivedFrom: DerivedFrom): ArchiveReport {
  const archives = readLocalArchives(storage)
  const primary = primaryLocalArchive(archives)
  const savedCorrupt = readLocalCorruptArchives(storage)
  const { memoirs: currentMemoirs, items, unreadable } = splitArchiveRecords(primary?.records ?? [])
  const memoirs = transform(currentMemoirs, { sealedIds: sealedRecordIds(unreadable) })
  if (memoirs === currentMemoirs) {
    return {
      memoirs,
      unreadable: [...unreadable.map(describeUnreadable), ...describeLocalDamage(archives.filter((archive) => archive !== primary), savedCorrupt)],
    }
  }

  const current = archives.find(({ key }) => key === archiveKey)
  const sources = current?.records ? [current] : archives
  const corrupt = localCorruptValues(sources)
  const keptCorrupt = [...new Set([...savedCorrupt, ...corrupt])]
  if (corrupt.length) {
    storage.setItem(corruptArchiveKey, JSON.stringify(keptCorrupt))
  }

  const keptUnreadable = [...unreadable, ...localUnreadableRecords(sources.filter((archive) => archive !== primary))]
  const payload = {
    version: 2,
    fallbackRevision: createId(),
    updatedAt: new Date().toISOString(),
    w: BUILD,
    memoirs: [...toStoredRecords(memoirs, items, derivedFrom), ...keptUnreadable],
  } satisfies ArchiveStoreV2

  const newDamage = describeNewDamage(memoirs, currentMemoirs)
  storage.setItem(archiveKey, JSON.stringify(payload))
  const removed = removeLocalArchives(storage, sources.filter(({ key }) => key === legacyArchiveKey))
  const remaining = archives.filter((archive) => archive.key !== archiveKey && !removed.has(archive))
  return {
    memoirs,
    unreadable: [...newDamage, ...keptUnreadable.map(describeUnreadable), ...describeLocalDamage(remaining, keptCorrupt)],
  }
}

function openArchiveDatabase(): Promise<IDBDatabase> {
  const indexedDb = getIndexedDb()
  if (!indexedDb) {
    return Promise.reject(new Error('IndexedDB unavailable'))
  }

  return new Promise((resolve, reject) => {
    const request = indexedDb.open(archiveDatabaseName, archiveDatabaseVersion)
    let blocked = false

    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(archiveObjectStoreName)) {
        database.createObjectStore(archiveObjectStoreName)
      }
    }

    request.onsuccess = () => {
      if (blocked) request.result.close()
      else resolve(request.result)
    }
    request.onerror = () => reject(request.error ?? new Error('Archive database open failed'))
    request.onblocked = () => {
      blocked = true
      reject(new Error('Archive database open blocked'))
    }
  })
}

function indexedCorruptArchives(value: unknown): unknown[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

function readPendingClear(storage: Storage | null): string | null {
  const marker = storage?.getItem(pendingClearKey) ?? ''
  return isOldPendingClearMarker(marker) ? marker : null
}

function removePendingClear(storage: Storage | null, marker: string | null) {
  // The receipt makes a committed clear safe to replay if local cleanup fails.
  try {
    if (marker && storage?.getItem(pendingClearKey) === marker) storage.removeItem(pendingClearKey)
  } catch {
    // Retry cleanup on the next archive transaction.
  }
}

function readIndexedRecord(
  store: IDBObjectStore,
  storage: Storage | null,
  onRead: (value: unknown, marker: string | null) => void,
  onError: (error: unknown) => void,
) {
  const receipt = store.get(pendingClearKey)
  receipt.onsuccess = () => {
    try {
      const marker = readPendingClear(storage)
      if (marker && receipt.result !== marker) {
        store.delete(archiveRecordKey)
        store.delete(corruptArchiveKey)
        store.put(marker, pendingClearKey)
      }
      const archive = store.get(archiveRecordKey)
      archive.onsuccess = () => {
        try {
          onRead(archive.result, marker)
        } catch (error) {
          onError(error)
        }
      }
    } catch (error) {
      onError(error)
    }
  }
}

async function readArchiveFromIndexedDb(): Promise<{ value: unknown; corrupt: unknown[] }> {
  const database = await openArchiveDatabase()

  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      const storage = getLocalStorage()
      let result = { value: undefined as unknown, corrupt: [] as unknown[] }
      let marker: string | null = null
      let readError: unknown
      readIndexedRecord(store, storage, (value, pending) => {
        marker = pending
        const corrupt = store.get(corruptArchiveKey)
        corrupt.onsuccess = () => { result = { value, corrupt: indexedCorruptArchives(corrupt.result) } }
        corrupt.onerror = (event) => {
          event.preventDefault()
          event.stopPropagation()
          result = { value, corrupt: [null] }
        }
      }, (error) => {
        readError = error
        transaction.abort()
      })
      transaction.oncomplete = () => {
        removePendingClear(storage, marker)
        resolve(result)
      }
      transaction.onabort = () => reject(readError ?? transaction.error ?? new Error('Archive read aborted'))
    })
  } finally {
    database.close()
  }
}

/** What a transform may know about the stored records that are not shown: the ids of sealed ones. */
export type ArchiveContext = { sealedIds: ReadonlySet<string> }

/** `context` is always given by storage. It is optional here so a plain `(memoirs) => memoirs` and test doubles stay valid. */
export type ArchiveTransform = (memoirs: Memoir[], context?: ArchiveContext) => Memoir[]

async function updateIndexedArchive(
  database: IDBDatabase,
  transform?: ArchiveTransform,
  signal?: AbortSignal,
  derivedFrom: DerivedFrom = 'edit',
): Promise<ArchiveReport> {
  const storage = getLocalStorage()
  let local: LocalArchives = []
  let archives: LocalArchives = []
  let savedLocalCorrupt: string[] = []
  let indexedDamage: UnreadableArchiveRecord[] = []

  try {
    signal?.throwIfAborted()
    const migrated = await new Promise<ArchiveReport>((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      let result: ArchiveReport = { memoirs: [], unreadable: [] }
      let writeError: unknown
      let pendingClear: string | null = null
      const abort = () => {
        try {
          transaction.abort()
        } catch {
          // IndexedDB has already committed or aborted the transaction.
        }
      }
      signal?.addEventListener('abort', abort, { once: true })
      transaction.oncomplete = () => {
        signal?.removeEventListener('abort', abort)
        removePendingClear(storage, pendingClear)
        resolve(result)
      }
      transaction.onabort = () => {
        signal?.removeEventListener('abort', abort)
        reject(signal?.aborted ? signal.reason : writeError ?? transaction.error ?? new Error('Archive write aborted'))
      }

      function write(next: unknown[], fallbackRevision?: string) {
        signal?.throwIfAborted()
        const payload: ArchiveStoreV3 = { version: 3, updatedAt: new Date().toISOString(), memoirs: next, fallbackRevision, w: BUILD }
        store.put(payload, archiveRecordKey)
      }

      readIndexedRecord(store, storage, (value, marker) => {
        pendingClear = marker
        const records = storedRecords(value)
        const appliedRevision = isArchiveStoreV3(value) ? value.fallbackRevision : undefined
        local = readLocalArchives(storage)
        savedLocalCorrupt = readLocalCorruptArchives(storage)
        const primary = primaryLocalArchive(local)
        const fallbackRevision = localFallbackRevision(primary, value)

        const indexedIsCurrent = records !== null && (!fallbackRevision || fallbackRevision === appliedRevision)
        const source = indexedIsCurrent ? records : primary?.records ?? []
        const { memoirs: current, items, unreadable } = splitArchiveRecords(source)
        const sealedIds = sealedRecordIds([...unreadable, ...(indexedIsCurrent ? [] : unreadableRecords(records ?? []))])
        const memoirs = transform ? transform(current, { sealedIds }) : current
        if (!indexedIsCurrent || fallbackRevision) archives = records && primary ? [primary] : local
        const additional = indexedIsCurrent ? [] : [
          ...localUnreadableRecords(archives.filter((archive) => archive !== primary)),
          ...unreadableRecords(records ?? []),
        ]
        result = {
          memoirs,
          unreadable: [...describeNewDamage(memoirs, current), ...unreadable.map(describeUnreadable), ...additional.map(describeUnreadable)],
        }
        const needsWrite = memoirs !== current || (!indexedIsCurrent && archives.length > 0)
        const malformed = !records && value !== undefined
        const preserved: unknown[] = needsWrite && !indexedIsCurrent ? localCorruptValues(archives) : []
        if (needsWrite && malformed) preserved.unshift(value)

        const saved = store.get(corruptArchiveKey)
        saved.onsuccess = () => finish(false)
        saved.onerror = (event) => {
          if (preserved.length) return
          event.preventDefault()
          event.stopPropagation()
          finish(true)
        }

        function finish(corruptReadFailed: boolean) {
          try {
            const corrupt = [...(corruptReadFailed ? [null] : indexedCorruptArchives(saved.result)), ...preserved]
            indexedDamage = corrupt.map(() => describeUnreadable(null))
            if (malformed && !needsWrite) indexedDamage.push(describeUnreadable(null))
            if (preserved.length) store.put(corrupt, corruptArchiveKey)
            if (needsWrite) {
              const next = memoirs === current ? carryStoredItems(source, items) : [...toStoredRecords(memoirs, items, derivedFrom), ...unreadable]
              write([...next, ...additional], fallbackRevision ?? appliedRevision)
            }
          } catch (error) {
            writeError = error
            abort()
          }
        }
      }, (error) => {
        writeError = error
        abort()
      })
    })
    const removed = removeLocalArchives(storage, archives)
    const remaining = local.filter((archive) => !removed.has(archive))
    return {
      memoirs: migrated.memoirs,
      unreadable: [...migrated.unreadable, ...describeLocalDamage(remaining, savedLocalCorrupt), ...indexedDamage],
    }
  } finally {
    database.close()
  }
}

function readLocalArchiveReport(storage: Storage | null): ArchiveReport {
  const archives = readLocalArchives(storage)
  const primary = primaryLocalArchive(archives)
  const report = parseArchiveReport(primary?.records)
  report.unreadable.push(...describeLocalDamage(archives.filter((archive) => archive !== primary), readLocalCorruptArchives(storage)))
  return report
}

async function loadArchive(migrateLegacy: boolean, strict: boolean): Promise<ArchiveReport> {
  if (!getIndexedDb()) {
    return readLocalArchiveReport(getLocalStorage())
  }

  try {
    const { value, corrupt } = await readArchiveFromIndexedDb()
    const records = storedRecords(value)
    const storage = getLocalStorage()
    const archives = readLocalArchives(storage)
    const fallbackRevision = localFallbackRevision(primaryLocalArchive(archives), value)
    const preferFallback = fallbackRevision !== undefined
      && (!isArchiveStoreV3(value) || value.fallbackRevision !== fallbackRevision)
    if (migrateLegacy && ((!records && archives.length) || preferFallback)) {
      await assertNoClearPending()
      const database = await openArchiveDatabase()
      return await updateIndexedArchive(database)
    }

    const local = readLocalArchiveReport(storage)
    const indexed = records ? parseArchiveReport(records) : null
    return {
      memoirs: preferFallback ? local.memoirs : indexed?.memoirs ?? local.memoirs,
      unreadable: [
        ...(indexed?.unreadable ?? []),
        ...local.unreadable,
        ...corrupt.map(() => describeUnreadable(null)),
        ...(!records && value !== undefined ? [describeUnreadable(null)] : []),
      ],
    }
  } catch (error) {
    if (strict) throw error
    return { ...readLocalArchiveReport(getLocalStorage()), indexedDbUnavailable: true }
  }
}

export async function readArchive(): Promise<Memoir[]> {
  return (await readArchiveWithReport({ migrateLegacy: true })).memoirs
}

/**
 * Like readArchive, but also lists the stored records that were left out because they could not be
 * read as memoirs. Legacy migration is opt-in. A strict read propagates storage failures.
 */
export async function readArchiveWithReport({ migrateLegacy = false, strict = false } = {}): Promise<ArchiveReport> {
  return withArchiveLock(() => loadArchive(migrateLegacy, strict))
}

/**
 * `readArchiveWithReport` for a caller that already holds the Web Lock `memoir.archive` (not reentrant: see
 * `updateArchiveLockHeld`). The same body without the lock request, for the facade (5a) and the migration (4a).
 */
export function readArchiveWithReportLockHeld({ migrateLegacy = false, strict = false } = {}): Promise<ArchiveReport> {
  return loadArchive(migrateLegacy, strict)
}

/**
 * Refuses an old-layout write while a Delete all of the new layout is unfinished (docs/19 3.11): its replay would
 * wipe what is written now, and the person was told the library was deleted. Pending means `meta['clear-intent']`
 * is there, or a v2 marker is in localStorage with no receipt to say it finished (a marker beside a receipt is
 * stale: the clear is done). Called under the archive lock, before anything is written. Reads are not refused.
 */
async function assertNoClearPending(): Promise<void> {
  let value: string | null = null
  try {
    value = getLocalStorage()?.getItem(LIBRARY_PENDING_CLEAR_KEY) ?? null
  } catch {
    // A localStorage that cannot be read holds no marker for us.
  }
  const marker = isLibraryPendingClearMarker(value) ? value : null
  const state = await peekClearState(getIndexedDb())
  const pending = state ? state.intent || (marker !== null && !state.receipt) : marker !== null
  if (pending) throw new LibraryClearPendingError()
}

function withArchiveLock<T>(run: () => Promise<T> | T, signal?: AbortSignal): Promise<T> | T {
  // A deferred clear uses localStorage when it can't take an IndexedDB lock.
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks ? locks.request(ARCHIVE_LOCK_NAME, { signal }, run) : run()
}

/** Reads and changes the current archive under one IndexedDB write lock.
 * The result includes unreadable records preserved by the transaction.
 * The transform runs synchronously. Return the input unchanged to skip writing.
 */
export async function updateArchive(
  transform: ArchiveTransform,
  signal?: AbortSignal,
  options: { derivedFrom?: DerivedFrom } = {},
): Promise<ArchiveReport> {
  signal?.throwIfAborted()
  return withArchiveLock(() => updateArchiveWithoutLock(transform, signal, options), signal)
}

/**
 * `updateArchive` for a caller that **already holds** the Web Lock `memoir.archive` (docs/19 3.1 lock note for 4a and
 * 5a). Web Locks are not reentrant, so a migration or a facade step that touches both layouts under one lock cannot
 * call `updateArchive`: it would wait behind itself for ever. This is the same body without the lock request;
 * calling it without holding the lock gives up the exclusion with older builds.
 */
export function updateArchiveLockHeld(
  transform: ArchiveTransform,
  signal?: AbortSignal,
  options: { derivedFrom?: DerivedFrom } = {},
): Promise<ArchiveReport> {
  return updateArchiveWithoutLock(transform, signal, options)
}

async function updateArchiveWithoutLock(
  transform: ArchiveTransform,
  signal: AbortSignal | undefined,
  { derivedFrom = 'edit' }: { derivedFrom?: DerivedFrom },
): Promise<ArchiveReport> {
  signal?.throwIfAborted()
  await assertNoClearPending()
  signal?.throwIfAborted()
  if (getIndexedDb()) {
    // An IndexedDB failure may mean the live library is temporarily inaccessible.
    // Writing a fallback in that case could hide work from another tab.
    return updateIndexedArchive(await openArchiveDatabase(), transform, signal, derivedFrom)
  }

  const storage = getLocalStorage()
  if (!storage) throw new Error('Archive storage unavailable')
  return updateLocalArchive(storage, (memoirs, context) => {
    const next = transform(memoirs, context)
    signal?.throwIfAborted()
    return next
  }, derivedFrom)
}

export async function writeArchive(memoirs: Memoir[]): Promise<void> {
  await updateArchive(() => memoirs, undefined, { derivedFrom: 'replace' })
}

export class PartialArchiveClearError extends Error {
  constructor(cause: unknown) {
    super('The archive could only be partly cleared', { cause })
    this.name = 'PartialArchiveClearError'
  }
}

export async function clearArchiveStorage(): Promise<void> {
  await withArchiveLock(clearArchive)
}

/** `clearArchiveStorage` for a caller that already holds the Web Lock `memoir.archive` (the facade, 5a: not reentrant). */
export function clearArchiveStorageLockHeld(): Promise<void> {
  return clearArchive()
}

async function clearArchive(): Promise<void> {
  const storage = getLocalStorage()
  let deferred = false
  const database = getIndexedDb() ? await openArchiveDatabase().catch((error: unknown) => {
    if (!storage) throw error
    deferred = true
    return null
  }) : null
  if (!database && !storage) throw new Error('Archive storage unavailable')

  if (database) {
    try {
      await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
        const marker = readPendingClear(storage)
        transaction.oncomplete = () => {
          removePendingClear(storage, marker)
          resolve()
        }
        transaction.onabort = () => reject(transaction.error ?? new Error('Archive clear aborted'))
        const store = transaction.objectStore(archiveObjectStoreName)
        store.clear()
        if (marker) store.put(marker, pendingClearKey)
      })
    } finally {
      database.close()
    }
  }

  if (!storage) return

  let changed = database !== null
  const marker = deferred ? 'v1:' + createId() : null
  let markerWritten = false
  try {
    if (marker) {
      try {
        storage.setItem(pendingClearKey, marker)
        markerWritten = true
        changed = true
      } catch (error) {
        // If storage is full, deleting local copies first can make room for the marker.
        if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error
      }
    }

    for (const key of [archiveKey, legacyArchiveKey, corruptArchiveKey]) {
      const existed = storage.getItem(key) !== null
      storage.removeItem(key)
      changed ||= existed
    }
    if (marker && !markerWritten) storage.setItem(pendingClearKey, marker)
  } catch (error) {
    if (changed) throw new PartialArchiveClearError(error)
    throw error
  }
}

export function readApiBase(): string {
  const desktopApiBase =
    typeof window !== 'undefined' && typeof window.memoirDesktop?.apiBase === 'string'
      ? window.memoirDesktop.apiBase
      : ''

  if (desktopApiBase) {
    return normalizeApiBase(desktopApiBase)
  }

  const saved = readJson(apiBaseKey)
  if (isApiBaseStore(saved)) {
    return normalizeApiBase(saved.apiBase)
  }

  const storage = getLocalStorage()
  return normalizeApiBase(storage?.getItem(legacyApiBaseKey) || '/api')
}

export function writeApiBase(apiBase: string) {
  const storage = getLocalStorage()
  if (!storage) {
    return
  }

  const payload = {
    version: 1,
    apiBase: normalizeApiBase(apiBase),
  } satisfies ApiBaseStore

  storage.setItem(apiBaseKey, JSON.stringify(payload))
  storage.removeItem(legacyApiBaseKey)
}
