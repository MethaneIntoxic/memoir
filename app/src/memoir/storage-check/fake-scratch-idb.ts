// A small recording IndexedDB, only for the storage-check tests. It keeps every database in memory, logs each
// open and delete by name, can refuse values above `maxValueBytes` (like Chrome's wall) and can fail on demand.
// It is not the general fake of phase 2a: it supports just what measure-core uses.

import type { IDBFactoryLike } from './measure-core.mjs'

type StoreDef = { keyPath: string | null; indexes: Map<string, string> }
type StoreData = Map<unknown, unknown>
type FakeDb = { stores: Map<string, { def: StoreDef; data: StoreData }>; version: number }

export type FakeIdb = IDBFactoryLike & {
  log: string[]
  dbs: Map<string, FakeDb>
  opened: () => string[]
  deleted: () => string[]
  failPutsOver: number
  /** Every value handed to a put, in order (the value itself, not a copy). */
  puts: unknown[]
  failEveryPut: boolean
  /** Names whose deleteDatabase is blocked (another tab holds them) until unblock(name) is called. */
  blocked: Set<string>
  unblock: (name: string) => void
}

function sizeOf(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value instanceof ArrayBuffer) return value.byteLength
  if (ArrayBuffer.isView(value)) return value.byteLength
  return 0
}

function domError(name: string, message: string): Error {
  const error = new Error(message)
  error.name = name
  return error
}

export function createFakeIdb(): FakeIdb {
  const databases = new Map<string, FakeDb>()
  const log: string[] = []
  const parked = new Map<string, () => void>()
  const later = (fn: () => void) => setTimeout(fn, 0)

  function request<T>(run: () => T, tx?: FakeTx): IDBRequest<T> {
    const r = { result: undefined as unknown, error: null as unknown, onsuccess: null as null | (() => void), onerror: null as null | (() => void) }
    tx?.pending.push(r)
    later(() => {
      try {
        r.result = run()
        r.onsuccess?.()
      } catch (error) {
        r.error = error
        tx?.fail(error)
        r.onerror?.()
      }
    })
    return r as unknown as IDBRequest<T>
  }

  type FakeTx = { fail(error: unknown): void; pending: unknown[] }
  function makeTx(db: FakeDb) {
    const tx = {
      pending: [] as unknown[],
      error: null as unknown,
      oncomplete: null as null | (() => void),
      onabort: null as null | (() => void),
      onerror: null as null | (() => void),
      done: false,
      fail(error: unknown) {
        if (tx.done) return
        tx.done = true
        tx.error = error
        tx.onabort?.()
      },
      finish() {
        if (tx.done) return
        tx.done = true
        tx.oncomplete?.()
      },
      objectStore(name: string) {
        const store = db.stores.get(name)
        if (!store) throw domError('NotFoundError', `no store ${name}`)
        const key = (value: unknown, explicit: unknown) => (store.def.keyPath ? (value as Record<string, unknown>)[store.def.keyPath] : explicit)
        return {
          put(value: unknown, explicit?: unknown) {
            fake.puts.push(value)
            if (fake.failEveryPut) throw domError('UnknownError', 'put failed')
            if (sizeOf(value) > fake.failPutsOver) {
              return request(() => { throw domError('UnknownError', `Failed to write blob. max=${fake.failPutsOver} bytes`) }, tx)
            }
            return request(() => { store.data.set(key(value, explicit), value); return key(value, explicit) }, tx)
          },
          clear: () => request(() => { store.data.clear(); return undefined }, tx),
          get: (k: unknown) => request(() => store.data.get(k), tx),
          getAll: () => request(() => [...store.data.values()], tx),
          index: (indexName: string) => {
            const path = store.def.indexes.get(indexName)!
            return { getAll: (k: unknown) => request(() => [...store.data.values()].filter((v) => (v as Record<string, unknown>)[path] === k), tx) }
          },
        }
      },
    }
    later(() => later(() => tx.finish()))
    return tx
  }

  const fake: FakeIdb = {
    log,
    dbs: databases,
    failPutsOver: Infinity,
    puts: [],
    failEveryPut: false,
    blocked: new Set<string>(),
    unblock(name: string) {
      fake.blocked.delete(name)
      parked.get(name)?.()
      parked.delete(name)
    },
    opened: () => log.filter((l) => l.startsWith('open:')).map((l) => l.slice(5)),
    deleted: () => log.filter((l) => l.startsWith('delete:')).map((l) => l.slice(7)),
    open(name: string) {
      log.push(`open:${name}`)
      const r = { result: undefined as unknown, error: null, onsuccess: null as null | (() => void), onerror: null, onupgradeneeded: null as null | (() => void), onblocked: null }
      later(() => {
        let db = databases.get(name)
        const created = !db
        if (!db) {
          db = { stores: new Map(), version: 1 }
          databases.set(name, db)
        }
        const handle = db
        r.result = {
          createObjectStore(storeName: string, options?: { keyPath?: string }) {
            const def: StoreDef = { keyPath: options?.keyPath ?? null, indexes: new Map() }
            handle.stores.set(storeName, { def, data: new Map() })
            return { createIndex: (indexName: string, path: string) => { def.indexes.set(indexName, path) } }
          },
          transaction: () => makeTx(handle),
          close() {},
        }
        if (created) r.onupgradeneeded?.()
        r.onsuccess?.()
      })
      return r as unknown as IDBOpenDBRequest
    },
    deleteDatabase(name: string) {
      log.push(`delete:${name}`)
      const r = { result: undefined, error: null, onsuccess: null as null | (() => void), onerror: null, onblocked: null as null | (() => void) }
      const finish = () => {
        databases.delete(name)
        r.onsuccess?.()
      }
      later(() => {
        if (fake.blocked.has(name)) {
          parked.set(name, finish)
          r.onblocked?.()
        } else finish()
      })
      return r as unknown as IDBOpenDBRequest
    },
  }
  return fake
}
