// VENDORED, DO NOT EDIT. The storage module of the step-1 build (deploy/step-1, fb40176), kept verbatim so the
// tests can drive the real old code against memoir.client. Only the import paths were changed.
import type { Memoir } from '../../types.ts'
import { normalizeApiBase, parseMemoir, parseMemoirList } from './validation.ts'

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
const pendingClearFormat = /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type ArchiveStoreV2 = {
  version: 2
  updatedAt: string
  memoirs: unknown[]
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

type StoredJson = {
  exists: boolean
  value: unknown | null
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

function readStoredJson(key: string): StoredJson {
  const storage = getLocalStorage()
  const rawValue = storage?.getItem(key) ?? null

  if (rawValue === null) {
    return { exists: false, value: null }
  }

  try {
    return { exists: true, value: JSON.parse(rawValue) }
  } catch {
    return { exists: true, value: null }
  }
}

function readJson(key: string): unknown | null {
  return readStoredJson(key).value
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

function storedMemoirs(value: unknown): unknown[] | null {
  if (Array.isArray(value)) {
    return value
  }

  if (isArchiveStoreV2(value) || isArchiveStoreV3(value)) {
    return value.memoirs
  }

  return null
}

export function parseArchiveMemoirs(value: unknown): Memoir[] {
  return parseMemoirList(storedMemoirs(value))
}

export function createArchiveStore(memoirs: Memoir[], updatedAt = new Date().toISOString()): ArchiveStoreV3 {
  return {
    version: 3,
    updatedAt,
    memoirs,
  }
}

function readLocalArchive(): StoredJson {
  const currentArchive = readStoredJson(archiveKey)
  return currentArchive.exists ? currentArchive : readStoredJson(legacyArchiveKey)
}

function unreadableMemoirs(value: unknown): unknown[] {
  return storedMemoirs(value)?.filter((memoir) => !parseMemoir(memoir)) ?? []
}

function readPendingClear(storage: Storage | null): string | null {
  const marker = storage?.getItem(pendingClearKey) ?? ''
  return pendingClearFormat.test(marker) ? marker : null
}

function removePendingClear(storage: Storage | null, marker: string | null) {
  // The receipt makes a committed clear safe to replay if local cleanup fails.
  try {
    if (marker !== null && storage?.getItem(pendingClearKey) === marker) storage.removeItem(pendingClearKey)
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

function writeArchiveToLocalStorage(memoirs: Memoir[]): boolean {
  const storage = getLocalStorage()
  if (!storage) {
    return false
  }

  const payload = {
    version: 2,
    updatedAt: new Date().toISOString(),
    memoirs: [...memoirs, ...unreadableMemoirs(readLocalArchive().value)],
  } satisfies ArchiveStoreV2

  storage.setItem(archiveKey, JSON.stringify(payload))
  storage.removeItem(legacyArchiveKey)
  return true
}

function clearLocalArchiveStorage(): boolean {
  const storage = getLocalStorage()
  if (!storage) {
    return false
  }

  storage.removeItem(archiveKey)
  storage.removeItem(legacyArchiveKey)
  return true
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

async function readArchiveFromIndexedDb(): Promise<unknown> {
  const database = await openArchiveDatabase()

  try {
    return await new Promise((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const storage = getLocalStorage()
      let result: unknown
      let marker: string | null = null
      let readError: unknown

      readIndexedRecord(transaction.objectStore(archiveObjectStoreName), storage, (value, pending) => {
        result = value
        marker = pending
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

async function writeArchiveToIndexedDb(memoirs: Memoir[], legacyArchive?: unknown): Promise<void> {
  const database = await openArchiveDatabase()

  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      const storage = getLocalStorage()
      let marker: string | null = null
      let writeError: unknown

      readIndexedRecord(store, storage, (stored, pending) => {
        marker = pending
        const payload = createArchiveStore(memoirs)
        payload.memoirs = [...memoirs, ...unreadableMemoirs(stored), ...unreadableMemoirs(legacyArchive)]
        if (isArchiveStoreV3(stored) && typeof stored.fallbackRevision === 'string') {
          payload.fallbackRevision = stored.fallbackRevision
        }
        store.put(payload, archiveRecordKey)
      }, (error) => {
        writeError = error
        transaction.abort()
      })
      transaction.oncomplete = () => {
        removePendingClear(storage, marker)
        resolve()
      }
      transaction.onabort = () => reject(writeError ?? transaction.error ?? new Error('Archive write aborted'))
    })
  } finally {
    database.close()
  }
}

async function clearIndexedDbArchive(): Promise<void> {
  const database = await openArchiveDatabase()

  try {
    await new Promise<void>((resolve, reject) => {
      const storage = getLocalStorage()
      const marker = storage?.getItem(pendingClearKey) ?? null
      const transaction = database.transaction(archiveObjectStoreName, 'readwrite', { durability: 'strict' })
      const store = transaction.objectStore(archiveObjectStoreName)
      store.clear()
      if (marker !== null && pendingClearFormat.test(marker)) store.put(marker, pendingClearKey)
      transaction.oncomplete = () => {
        removePendingClear(storage, marker)
        resolve()
      }
      transaction.onabort = () => reject(transaction.error ?? new Error('Archive clear aborted'))
    })
  } finally {
    database.close()
  }
}

export async function readArchive(): Promise<Memoir[]> {
  if (!getIndexedDb()) {
    return parseArchiveMemoirs(readLocalArchive().value)
  }

  try {
    const storedArchive = await readArchiveFromIndexedDb()
    const records = storedMemoirs(storedArchive)
    if (records) {
      return parseMemoirList(records)
    }

    const legacyArchive = readLocalArchive()
    if (legacyArchive.exists) {
      const memoirs = parseArchiveMemoirs(legacyArchive.value)
      await writeArchiveToIndexedDb(memoirs, legacyArchive.value)
      clearLocalArchiveStorage()
      return memoirs
    }

    return []
  } catch {
    return parseArchiveMemoirs(readLocalArchive().value)
  }
}

export async function writeArchive(memoirs: Memoir[]): Promise<void> {
  try {
    await writeArchiveToIndexedDb(memoirs)
    clearLocalArchiveStorage()
  } catch {
    if (!writeArchiveToLocalStorage(memoirs)) {
      throw new Error('Archive storage unavailable')
    }
  }
}

export async function clearArchiveStorage(): Promise<void> {
  const indexedDbCleared = await clearIndexedDbArchive()
    .then(() => true)
    .catch(() => false)

  const localArchiveCleared = clearLocalArchiveStorage()
  getLocalStorage()?.removeItem(corruptArchiveKey)
  if (!indexedDbCleared && !localArchiveCleared) {
    throw new Error('Archive storage unavailable')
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
