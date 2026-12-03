import { createId } from './ids.ts'
import type { Memoir } from './types.ts'
import { normalizeApiBase, parseMemoir } from './validation.ts'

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

type ArchiveStoreV2 = {
  version: 2
  updatedAt: string
  memoirs: unknown[]
  fallbackRevision?: string
}

type ArchiveStoreV3 = {
  version: 3
  updatedAt: string
  memoirs: unknown[]
  fallbackRevision?: string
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

function storedRecords(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value
  }

  if (isArchiveStoreV2(value) || isArchiveStoreV3(value)) {
    return value.memoirs
  }

  return null
}

function describeUnreadable(record: unknown): UnreadableArchiveRecord {
  if (!isRecord(record)) {
    return { id: null, title: null }
  }

  return {
    id: typeof record.id === 'string' && record.id ? record.id : null,
    title: typeof record.title === 'string' && record.title.trim() ? record.title : null,
  }
}

/** Same memoirs as parseArchiveMemoirs, plus the stored records that were left out. */
export function parseArchiveReport(value: unknown): ArchiveReport {
  const memoirs: Memoir[] = []
  const unreadable: UnreadableArchiveRecord[] = []

  for (const record of storedRecords(value) ?? []) {
    const memoir = parseMemoir(record)
    if (memoir) {
      memoirs.push(memoir)
    } else {
      unreadable.push(describeUnreadable(record))
    }
  }

  return { memoirs, unreadable }
}

export function parseArchiveMemoirs(value: unknown): Memoir[] {
  return parseArchiveReport(value).memoirs
}

export function createArchiveStore(memoirs: Memoir[], updatedAt = new Date().toISOString()): ArchiveStoreV3 {
  return {
    version: 3,
    updatedAt,
    memoirs,
  }
}

function unreadableRecords(records: unknown[]): unknown[] {
  return records.filter((record) => !parseMemoir(record))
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
  for (const { key, raw } of archives) {
    // Cleanup follows a committed migration. A cleanup failure cannot undo that write.
    try {
      if (storage?.getItem(key) === raw) storage.removeItem(key)
    } catch {
      // A migrated fallback revision is remembered by IndexedDB.
    }
  }
}

function updateLocalArchive(storage: Storage, transform: ArchiveTransform): Memoir[] {
  const archives = readLocalArchives(storage)
  const current = archives.find(({ key }) => key === archiveKey)
  const sources = current?.records ? [current] : archives
  const currentMemoirs = parseArchiveMemoirs(primaryLocalArchive(archives)?.records)
  const memoirs = transform(currentMemoirs)
  if (memoirs === currentMemoirs) return memoirs
  const corrupt = localCorruptValues(sources)
  if (corrupt.length) {
    const saved = readLocalCorruptArchives(storage)
    storage.setItem(corruptArchiveKey, JSON.stringify([...new Set([...saved, ...corrupt])]))
  }

  const payload = {
    version: 2,
    fallbackRevision: createId(),
    updatedAt: new Date().toISOString(),
    memoirs: [...memoirs, ...localUnreadableRecords(sources)],
  } satisfies ArchiveStoreV2

  storage.setItem(archiveKey, JSON.stringify(payload))
  removeLocalArchives(storage, sources.filter(({ key }) => key === legacyArchiveKey))
  return memoirs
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
  return /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(marker) ? marker : null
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

export type ArchiveTransform = (memoirs: Memoir[]) => Memoir[]

async function updateIndexedArchive(database: IDBDatabase, transform?: ArchiveTransform, signal?: AbortSignal): Promise<Memoir[]> {
  const storage = getLocalStorage()
  let archives: LocalArchives = []

  try {
    signal?.throwIfAborted()
    const migrated = await new Promise<Memoir[]>((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      let readable: Memoir[] = []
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
        resolve(readable)
      }
      transaction.onabort = () => {
        signal?.removeEventListener('abort', abort)
        reject(signal?.aborted ? signal.reason : writeError ?? transaction.error ?? new Error('Archive write aborted'))
      }

      function write(next: unknown[], fallbackRevision?: string) {
        signal?.throwIfAborted()
        const payload: ArchiveStoreV3 = { version: 3, updatedAt: new Date().toISOString(), memoirs: next, fallbackRevision }
        store.put(payload, archiveRecordKey)
      }

      readIndexedRecord(store, storage, (value, marker) => {
        pendingClear = marker
        const records = storedRecords(value)
        const appliedRevision = isArchiveStoreV3(value) ? value.fallbackRevision : undefined
        const local = readLocalArchives(storage)
        const primary = primaryLocalArchive(local)
        const fallbackRevision = localFallbackRevision(primary, value)

        if (records && (!fallbackRevision || fallbackRevision === appliedRevision)) {
          const current = parseArchiveMemoirs(records)
          readable = transform ? transform(current) : current
          if (readable !== current) write([...readable, ...unreadableRecords(records)], appliedRevision)
          if (fallbackRevision && primary) archives = [primary]
          return
        }

        archives = records && primary ? [primary] : local
        const source = primary?.records ?? []
        const current = parseArchiveMemoirs(source)
        readable = transform ? transform(current) : current
        if (!archives.length && readable === current) return

        const next = [
          ...(readable === current ? source : [...readable, ...unreadableRecords(source)]),
          ...localUnreadableRecords(archives.filter((archive) => archive !== primary)),
          ...unreadableRecords(records ?? []),
        ]
        const corrupt = localCorruptValues(archives)
        const preserved: unknown[] = records || value === undefined ? corrupt : [value, ...corrupt]
        if (!preserved.length) {
          write(next, fallbackRevision)
          return
        }

        const saved = store.get(corruptArchiveKey)
        saved.onsuccess = () => {
          try {
            store.put([...indexedCorruptArchives(saved.result), ...preserved], corruptArchiveKey)
            write(next, fallbackRevision)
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
    removeLocalArchives(storage, archives)
    return migrated
  } finally {
    database.close()
  }
}

function readLocalArchiveReport(storage: Storage | null): ArchiveReport {
  const archives = readLocalArchives(storage)
  const primary = primaryLocalArchive(archives)
  const report = parseArchiveReport(primary?.records)
  const corrupt = new Set([...readLocalCorruptArchives(storage), ...localCorruptValues(archives)])
  report.unreadable.push(...localUnreadableRecords(archives.filter((archive) => archive !== primary)).map(describeUnreadable))
  report.unreadable.push(...[...corrupt].map(() => describeUnreadable(null)))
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
      const database = await openArchiveDatabase()
      const memoirs = await updateIndexedArchive(database)
      return { ...await loadArchive(false, strict), memoirs }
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

function withArchiveLock<T>(run: () => Promise<T> | T): Promise<T> | T {
  // A deferred clear uses localStorage when it can't take an IndexedDB lock.
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
  return locks ? locks.request(archiveRecordKey, run) : run()
}

/** Reads and changes the current archive under one IndexedDB write lock.
 * The transform runs synchronously. Return the input unchanged to skip writing.
 */
export async function updateArchive(transform: ArchiveTransform, signal?: AbortSignal): Promise<Memoir[]> {
  signal?.throwIfAborted()
  return withArchiveLock(async () => {
    signal?.throwIfAborted()
    if (getIndexedDb()) {
      // An IndexedDB failure may mean the live library is temporarily inaccessible.
      // Writing a fallback in that case could hide work from another tab.
      return updateIndexedArchive(await openArchiveDatabase(), transform, signal)
    }

    const storage = getLocalStorage()
    if (!storage) throw new Error('Archive storage unavailable')
    return updateLocalArchive(storage, (memoirs) => {
      const next = transform(memoirs)
      signal?.throwIfAborted()
      return next
    })
  })
}

export async function writeArchive(memoirs: Memoir[]): Promise<void> {
  await updateArchive(() => memoirs)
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
