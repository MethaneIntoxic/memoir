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

type ArchiveStoreV2 = {
  version: 2
  updatedAt: string
  memoirs: unknown[]
}

type ArchiveStoreV3 = {
  version: 3
  updatedAt: string
  memoirs: unknown[]
}

type ApiBaseStore = {
  version: 1
  apiBase: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function getLocalStorage(): Storage | null {
  return typeof window === 'undefined' ? null : window.localStorage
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
    return raw === null ? [] : [{ key, raw, records: storedRecords(parseJson(raw)) }]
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

function readLocalCorruptArchives(storage: Storage | null): string[] {
  const raw = storage?.getItem(corruptArchiveKey) ?? null
  if (raw === null) return []
  const saved = parseJson(raw)
  return Array.isArray(saved) && saved.every((value) => typeof value === 'string') ? saved : [raw]
}

function removeLocalArchives(storage: Storage | null, archives: LocalArchives) {
  for (const { key, raw } of archives) {
    if (storage?.getItem(key) === raw) storage.removeItem(key)
  }
}

function writeArchiveToLocalStorage(storage: Storage, memoirs: Memoir[]): void {
  const archives = readLocalArchives(storage)
  const current = archives.find(({ key }) => key === archiveKey)
  const sources = current?.records ? [current] : archives
  const corrupt = localCorruptValues(sources)
  if (corrupt.length) {
    const saved = readLocalCorruptArchives(storage)
    storage.setItem(corruptArchiveKey, JSON.stringify([...new Set([...saved, ...corrupt])]))
  }

  const payload = {
    version: 2,
    updatedAt: new Date().toISOString(),
    memoirs: [...memoirs, ...localUnreadableRecords(sources)],
  } satisfies ArchiveStoreV2

  storage.setItem(archiveKey, JSON.stringify(payload))
  removeLocalArchives(storage, sources.filter(({ key }) => key === legacyArchiveKey))
}

function clearLocalArchiveStorage(storage: Storage): void {
  storage.removeItem(archiveKey)
  storage.removeItem(legacyArchiveKey)
  storage.removeItem(corruptArchiveKey)
}

function openArchiveDatabase(): Promise<IDBDatabase> {
  const indexedDb = getIndexedDb()
  if (!indexedDb) {
    return Promise.reject(new Error('IndexedDB unavailable'))
  }

  return new Promise((resolve, reject) => {
    const request = indexedDb.open(archiveDatabaseName, archiveDatabaseVersion)

    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains(archiveObjectStoreName)) {
        database.createObjectStore(archiveObjectStoreName)
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Archive database open failed'))
  })
}

function indexedCorruptArchives(value: unknown): unknown[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

async function readArchiveFromIndexedDb(): Promise<{ value: unknown; corrupt: unknown[] }> {
  const database = await openArchiveDatabase()

  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readonly')
      const store = transaction.objectStore(archiveObjectStoreName)
      const archive = store.get(archiveRecordKey)
      const corrupt = store.get(corruptArchiveKey)

      transaction.oncomplete = () => resolve({ value: archive.result, corrupt: indexedCorruptArchives(corrupt.result) })
      transaction.onabort = () => reject(transaction.error ?? new Error('Archive read aborted'))
      transaction.onerror = () => reject(transaction.error ?? new Error('Archive read failed'))
    })
  } finally {
    database.close()
  }
}

async function writeArchiveToIndexedDb(database: IDBDatabase, memoirs?: Memoir[]): Promise<Memoir[]> {
  let storage: Storage | null = null
  let archives: LocalArchives = []

  try {
    const migrated = await new Promise<Memoir[]>((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      const request = store.get(archiveRecordKey)
      let readable: Memoir[] = []
      let writeError: unknown
      transaction.oncomplete = () => resolve(readable)
      transaction.onabort = () => reject(writeError ?? transaction.error ?? new Error('Archive write aborted'))

      function write(next: unknown[]) {
        const payload: ArchiveStoreV3 = { version: 3, updatedAt: new Date().toISOString(), memoirs: next }
        store.put(payload, archiveRecordKey)
      }

      request.onsuccess = () => {
        try {
          const value: unknown = request.result
          const records = storedRecords(value)
          if (records) {
            if (memoirs) write([...memoirs, ...unreadableRecords(records)])
            else readable = parseArchiveMemoirs(records)
            return
          }

          // Import the local archive only while IndexedDB has no readable archive envelope.
          storage = getLocalStorage()
          archives = readLocalArchives(storage)
          if (!memoirs && !archives.length) return

          const primary = primaryLocalArchive(archives)
          const next = memoirs
            ? [...memoirs, ...localUnreadableRecords(archives)]
            : [...(primary?.records ?? []), ...localUnreadableRecords(archives.filter((archive) => archive !== primary))]
          if (!memoirs) readable = parseArchiveMemoirs(next)

          const corrupt = localCorruptValues(archives)
          const preserved: unknown[] = value === undefined ? corrupt : [value, ...corrupt]
          if (!preserved.length) {
            write(next)
            return
          }

          const saved = store.get(corruptArchiveKey)
          saved.onsuccess = () => {
            try {
              store.put([...indexedCorruptArchives(saved.result), ...preserved], corruptArchiveKey)
              write(next)
            } catch (error) {
              writeError = error
              transaction.abort()
            }
          }
        } catch (error) {
          writeError = error
          transaction.abort()
        }
      }
    })
    removeLocalArchives(storage, archives)
    return migrated
  } finally {
    database.close()
  }
}

async function clearIndexedDbArchive(): Promise<void> {
  const database = await openArchiveDatabase()

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite')
      transaction.objectStore(archiveObjectStoreName).clear()
      transaction.oncomplete = () => resolve()
      transaction.onabort = () => reject(transaction.error ?? new Error('Archive clear aborted'))
      transaction.onerror = () => reject(transaction.error ?? new Error('Archive clear failed'))
    })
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

async function loadArchive(migrateLegacy: boolean): Promise<ArchiveReport> {
  if (!getIndexedDb()) {
    return readLocalArchiveReport(getLocalStorage())
  }

  try {
    const { value, corrupt } = await readArchiveFromIndexedDb()
    const records = storedRecords(value)
    if (migrateLegacy) {
      if (records) return parseArchiveReport(records)
      const storage = getLocalStorage()
      if (readLocalArchives(storage).length) {
        const database = await openArchiveDatabase()
        return { memoirs: await writeArchiveToIndexedDb(database), unreadable: [] }
      }
    }

    const local = readLocalArchiveReport(getLocalStorage())
    const indexed = records ? parseArchiveReport(records) : null
    return {
      memoirs: indexed?.memoirs ?? local.memoirs,
      unreadable: [
        ...(indexed?.unreadable ?? []),
        ...local.unreadable,
        ...corrupt.map(() => describeUnreadable(null)),
        ...(!records && value !== undefined ? [describeUnreadable(null)] : []),
      ],
    }
  } catch {
    return readLocalArchiveReport(getLocalStorage())
  }
}

export async function readArchive(): Promise<Memoir[]> {
  return (await loadArchive(true)).memoirs
}

/**
 * Like readArchive, but also lists the stored records that were left out because they could not be
 * read as memoirs. It never writes, migrates or deletes anything.
 */
export async function readArchiveWithReport(): Promise<ArchiveReport> {
  return loadArchive(false)
}

export async function writeArchive(memoirs: Memoir[]): Promise<void> {
  const database = await openArchiveDatabase().catch(() => null)
  if (database) {
    await writeArchiveToIndexedDb(database, memoirs)
    return
  }

  const storage = getLocalStorage()
  if (!storage) throw new Error('Archive storage unavailable')
  writeArchiveToLocalStorage(storage, memoirs)
}

export async function clearArchiveStorage(): Promise<void> {
  const indexedDb = getIndexedDb()
  const storage = getLocalStorage()
  if (indexedDb) await clearIndexedDbArchive()
  if (storage) clearLocalArchiveStorage(storage)
  if (!indexedDb && !storage) throw new Error('Archive storage unavailable')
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
