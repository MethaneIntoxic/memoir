// The structural IndexedDB behaviour that Memoir's storage layers will rely on, written once and run
// against every implementation: the in-house fake (fake-idb.ts), `fake-indexeddb` and real Chrome.
// Each case returns a plain, JSON-safe observation. The suites then require the observations to be equal
// (docs/19, 5.1: "Anything the in-house fake does differently from Chrome is a bug in the fake").
//
// This file must stay standalone (no imports), because scripts/idb-conformance-chrome.mjs strips its
// types and loads it into a browser page.

export type ConformanceEnv = {
  indexedDB: IDBFactory
  IDBKeyRange: typeof IDBKeyRange
  /** The page's `navigator` (or a fake of it) for cases that wait on `estimate()` or a lock inside a transaction. */
  navigator: { locks?: LockManager; storage?: StorageManager }
  /**
   * Caps what the origin may store (null removes the cap), where the implementation can: the in-house fake sets
   * `quotaBytes`, Chrome gets a DevTools quota override. Absent for `fake-indexeddb`, which has no quota.
   */
  setQuota?: (bytes: number | null) => Promise<void>
}

export type ConformanceCase = {
  name: string
  /** True when the observation is expected to be `{ thrown }`; any other case that throws is a failure. */
  expectsThrow?: boolean
  run: (env: ConformanceEnv) => Promise<unknown>
}

/**
 * Probes where real Chrome is more lenient than the in-house fake on purpose. The golden file records what
 * Chrome does; the fake is held to the stricter outcome below, which is also what Node and, most likely,
 * Firefox and WebKit do. A difference that is listed here is not a bug in the fake: code that relies on
 * Chrome's behaviour would break on the other browsers (and on the iOS WebView), so the fake refuses it.
 * Keyed by case name, then by observation key.
 */
export const knownChromeLeniency: Record<string, Record<string, { chrome: string; fake: string; why: string }>> = {
  'a transaction stays usable through microtasks and not through other tasks': {
    'crypto.subtle.digest': {
      chrome: 'no throw / complete',
      fake: 'TransactionInactiveError / complete',
      why: 'Chrome answers crypto.subtle.digest() within the same turn, so a transaction survives it. Node answers from its thread pool in a later task and Firefox and WebKit most likely do too, so awaiting a digest inside a transaction is a bug that only Chrome hides.',
    },
  },
}

/**
 * What the in-house fake is held to for a case: Chrome's observation, except for the listed leniencies, which
 * must still read as recorded (so a change in Chrome shows up) and are then swapped for the strict outcome.
 */
export function expectedOfFake(name: string, chrome: unknown): unknown {
  const lenient = knownChromeLeniency[name]
  if (!lenient || typeof chrome !== 'object' || chrome === null) return chrome
  const expected: Record<string, unknown> = { ...(chrome as Record<string, unknown>) }
  for (const [key, entry] of Object.entries(lenient)) {
    if (expected[key] !== entry.chrome) {
      throw new Error(`Chrome no longer shows the known leniency "${key}" of "${name}" (recorded ${JSON.stringify(entry.chrome)}, got ${JSON.stringify(expected[key])}); update knownChromeLeniency`)
    }
    expected[key] = entry.fake
  }
  return expected
}

type Log = string[]

// ---------------------------------------------------------------------------------------------
// Helpers

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

/** Settles when the transaction ends: 'complete', or 'abort:<error name>'. */
function ended(tx: IDBTransaction): Promise<string> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve('complete')
    tx.onabort = () => resolve(`abort:${tx.error?.name ?? 'none'}`)
  })
}

/** The error name of a promise that should reject, or 'resolved'. */
async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    return errorName(error)
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : String(error)
}

/** The error name of a call that should throw synchronously, or 'no throw'. */
function throws(run: () => unknown): string {
  try {
    run()
    return 'no throw'
  } catch (error) {
    return errorName(error)
  }
}

/** Turns anything IndexedDB can hold into JSON, keeping the differences that matter (Dates, binary, undefined). */
function show(value: unknown): unknown {
  if (value === undefined) return { undefined: true }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number') return Number.isNaN(value) ? { nan: true } : Number.isFinite(value) ? value : { number: String(value) }
  if (value instanceof Date) return { date: value.getTime() }
  if (value instanceof File) return { file: value.name, lastModified: value.lastModified, size: value.size, type: value.type }
  if (value instanceof Blob) return { blob: value.size, type: value.type }
  if (value instanceof ArrayBuffer) return { buffer: [...new Uint8Array(value)] }
  if (ArrayBuffer.isView(value)) return { view: value.constructor.name, bytes: [...new Uint8Array(value.buffer, value.byteOffset, value.byteLength)] }
  if (value instanceof Map) return { map: [...value].map(([key, entry]) => [show(key), show(entry)]) }
  if (value instanceof Set) return { set: [...value].map(show) }
  if (Array.isArray(value)) return value.map(show)
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, show(entry)]))
  return String(value)
}

type Upgrade = (db: IDBDatabase, tx: IDBTransaction, event: IDBVersionChangeEvent) => void

function openDb(env: ConformanceEnv, name: string, version: number | undefined, upgrade?: Upgrade): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = version === undefined ? env.indexedDB.open(name) : env.indexedDB.open(name, version)
    open.onupgradeneeded = (event) => upgrade?.(open.result, open.transaction as IDBTransaction, event)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
}

async function allOf(db: IDBDatabase, store: string): Promise<unknown> {
  const tx = db.transaction(store, 'readonly')
  const [keys, values] = await Promise.all([request(tx.objectStore(store).getAllKeys()), request(tx.objectStore(store).getAll())])
  return { keys: show(keys), values: show(values) }
}

// ---------------------------------------------------------------------------------------------
// Cases

export const conformanceCases: ConformanceCase[] = [
  {
    name: 'upgrade lifecycle, versions and the created-now signal',
    async run(env) {
      const log: Log = []
      const db = await openDb(env, 'life', 1, (upgradeDb, tx, event) => {
        log.push(`upgradeneeded ${event.oldVersion}->${event.newVersion}`)
        log.push(`version in upgrade ${upgradeDb.version}`)
        upgradeDb.createObjectStore('b')
        upgradeDb.createObjectStore('a', { keyPath: 'id' })
        log.push(`stores in upgrade ${[...upgradeDb.objectStoreNames].join(',')}`)
        tx.oncomplete = () => log.push('upgrade transaction complete')
      })
      log.push(`success ${db.version} ${[...db.objectStoreNames].join(',')}`)
      db.close()

      const again = await openDb(env, 'life', 1, () => log.push('unexpected upgrade'))
      log.push(`reopened ${again.version}`)
      again.close()

      const unversioned = await openDb(env, 'life', undefined)
      log.push(`no version given: ${unversioned.version}`)
      unversioned.close()

      const rejected = new Promise<string>((resolve) => {
        const open = env.indexedDB.open('life2', 3)
        open.onupgradeneeded = () => {}
        open.onsuccess = () => {
          open.result.close()
          const lowerOpen = env.indexedDB.open('life2', 2)
          lowerOpen.onsuccess = () => resolve('unexpected success')
          lowerOpen.onerror = () => resolve(lowerOpen.error?.name ?? 'no error')
        }
      })
      log.push(`lower version: ${await rejected}`)

      const upgraded = await openDb(env, 'life', 4, (upgradeDb, _tx, event) => {
        log.push(`upgradeneeded ${event.oldVersion}->${event.newVersion}`)
        upgradeDb.deleteObjectStore('b')
        log.push(`stores after delete ${[...upgradeDb.objectStoreNames].join(',')}`)
      })
      log.push(`upgraded ${upgraded.version} ${[...upgraded.objectStoreNames].join(',')}`)
      upgraded.close()
      return log
    },
  },

  {
    name: 'key paths, out-of-line keys and key generators',
    async run(env) {
      const db = await openDb(env, 'keys', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('inline', { keyPath: 'id' })
        upgradeDb.createObjectStore('dotted', { keyPath: 'a.b' })
        upgradeDb.createObjectStore('compound', { keyPath: ['x', 'y'] })
        upgradeDb.createObjectStore('outline')
        upgradeDb.createObjectStore('auto', { autoIncrement: true })
        upgradeDb.createObjectStore('autoPath', { keyPath: 'id', autoIncrement: true })
        upgradeDb.createObjectStore('autoDotted', { keyPath: 'n.id', autoIncrement: true })
      })
      const out: Record<string, unknown> = {}

      let tx = db.transaction(['inline', 'dotted', 'compound', 'outline', 'auto', 'autoPath', 'autoDotted'], 'readwrite')
      const done = ended(tx)
      out.inlineKey = show(await request(tx.objectStore('inline').put({ id: 'k1', v: 1 })))
      out.dottedKey = show(await request(tx.objectStore('dotted').put({ a: { b: 7 }, v: 2 })))
      out.compoundKey = show(await request(tx.objectStore('compound').put({ x: 1, y: 'two', v: 3 })))
      out.outlineKey = show(await request(tx.objectStore('outline').put('v4', 'out1')))
      out.autoKeys = show([
        await request(tx.objectStore('auto').put('a')),
        await request(tx.objectStore('auto').put('b')),
        await request(tx.objectStore('auto').put('c', 10)),
        await request(tx.objectStore('auto').put('d')),
        await request(tx.objectStore('auto').put('e', 5.5)),
        await request(tx.objectStore('auto').put('f')),
        await request(tx.objectStore('auto').put('g', 'text')),
        await request(tx.objectStore('auto').put('h')),
      ])
      out.autoPathKeys = show([
        await request(tx.objectStore('autoPath').put({ v: 'a' })),
        await request(tx.objectStore('autoPath').put({ id: 20, v: 'b' })),
        await request(tx.objectStore('autoPath').put({ v: 'c' })),
      ])
      out.autoPathValues = show(await request(tx.objectStore('autoPath').getAll()))
      out.autoDotted = show([await request(tx.objectStore('autoDotted').put({ v: 'a' })), await request(tx.objectStore('autoDotted').put({ n: {}, v: 'b' }))])
      out.autoDottedValues = show(await request(tx.objectStore('autoDotted').getAll()))
      out.done = await done

      tx = db.transaction(['inline', 'dotted', 'compound', 'outline', 'auto', 'autoPath'], 'readwrite')
      const sync: Record<string, string> = {}
      sync.inlineMissingKey = throws(() => tx.objectStore('inline').put({ v: 1 }))
      sync.inlineInvalidKey = throws(() => tx.objectStore('inline').put({ id: {} }))
      sync.inlineNaNKey = throws(() => tx.objectStore('inline').put({ id: NaN }))
      sync.inlineWithExplicitKey = throws(() => tx.objectStore('inline').put({ id: 'x' }, 'x'))
      sync.outlineNoKey = throws(() => tx.objectStore('outline').put('v'))
      sync.outlineNullKey = throws(() => tx.objectStore('outline').put('v', null as unknown as IDBValidKey))
      sync.outlineObjectKey = throws(() => tx.objectStore('outline').put('v', {} as IDBValidKey))
      sync.outlineBooleanKey = throws(() => tx.objectStore('outline').put('v', true as unknown as IDBValidKey))
      sync.outlineSparseArrayKey = throws(() => tx.objectStore('outline').put('v', new Array(3) as IDBValidKey))
      sync.compoundPartial = throws(() => tx.objectStore('compound').put({ x: 1 }))
      sync.autoPathNotObject = throws(() => tx.objectStore('autoPath').put('string value'))
      sync.getUndefined = throws(() => tx.objectStore('inline').get(undefined as unknown as IDBValidKey))
      sync.getNull = throws(() => tx.objectStore('inline').get(null as unknown as IDBValidKey))
      sync.deleteUndefined = throws(() => tx.objectStore('inline').delete(undefined as unknown as IDBValidKey))
      out.sync = sync
      tx.abort()

      tx = db.transaction('inline', 'readwrite')
      const duplicate = request(tx.objectStore('inline').add({ id: 'k1', v: 'again' }))
      const aborted = ended(tx)
      out.duplicateAdd = await failure(duplicate)
      out.duplicateAbort = await aborted

      out.inline = await allOf(db, 'inline')
      out.compound = await allOf(db, 'compound')
      out.auto = await allOf(db, 'auto')
      db.close()
      return out
    },
  },

  {
    name: 'key order across types, and invalid keys',
    async run(env) {
      const db = await openDb(env, 'order', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('keys')
      })
      const buffer = (...bytes: number[]) => new Uint8Array(bytes).buffer
      const keys: unknown[] = [
        3, -1, 2.5, 0, -0, Infinity, -Infinity, 'b', 'a', '', 'B', 'ab', 'é', '\u{10000}', '￿',
        new Date(5), new Date(0), new Date(-1), buffer(1, 2), buffer(1), buffer(), buffer(255),
        [1], [1, 2], [0, 'z'], [], ['a'], [[1]], [new Date(3)], [buffer(1)],
      ]
      const tx = db.transaction('keys', 'readwrite')
      const store = tx.objectStore('keys')
      const complete = ended(tx)
      keys.forEach((key, index) => store.put(index, key as IDBValidKey))
      const stored = await request(store.getAllKeys())
      const values = await request(store.getAll())
      await complete

      const out: Record<string, unknown> = { order: show(stored), values }
      const read = db.transaction('keys', 'readonly')
      out.cmp = [
        env.indexedDB.cmp(1, 2), env.indexedDB.cmp('a', 'a'), env.indexedDB.cmp([1, 2], [1]), env.indexedDB.cmp(new Date(1), 5),
        env.indexedDB.cmp('a', buffer(1)), env.indexedDB.cmp(buffer(1), [0]), env.indexedDB.cmp(2, 1),
      ]
      out.cmpInvalid = throws(() => env.indexedDB.cmp(NaN, 1))
      out.getUndefinedKeyType = show(await request(read.objectStore('keys').get(-0)))
      db.close()
      return out
    },
  },

  {
    name: 'indexes: ordering, multiEntry, unique, compound, maintenance',
    async run(env) {
      const db = await openDb(env, 'indexes', 1, (upgradeDb) => {
        const people = upgradeDb.createObjectStore('people', { keyPath: 'id' })
        people.createIndex('byAge', 'age')
        people.createIndex('byTag', 'tags', { multiEntry: true })
        people.createIndex('byName', 'name', { unique: true })
        people.createIndex('byFull', ['last', 'first'])
        people.createIndex('byTagArray', 'tags')
      })
      const out: Record<string, unknown> = {}
      const people = [
        { id: 1, name: 'ann', age: 30, tags: ['a', 'b', 'a'], last: 'x', first: 'ann' },
        { id: 2, name: 'bob', age: 25, tags: ['b'], last: 'y', first: 'bob' },
        { id: 3, name: 'cy', age: 30, tags: [], last: 'x', first: 'cy' },
        { id: 4, age: 40, tags: 'c' },
        { id: 5, name: 'ed', age: 'old', tags: ['c', 'a'], last: 'x' },
        { id: 6, name: 'flo', age: 25, tags: [['nested']], last: 'x', first: 'flo' },
      ]
      let tx = db.transaction('people', 'readwrite')
      let store = tx.objectStore('people')
      let done = ended(tx)
      for (const person of people) store.put(person)
      out.names = [...store.indexNames]
      await done

      tx = db.transaction('people', 'readonly')
      store = tx.objectStore('people')
      const ids = (rows: unknown[]) => (rows as Array<{ id: number }>).map((row) => row.id)
      out.byAge = ids(await request(store.index('byAge').getAll()))
      out.byAgeKeys = show(await request(store.index('byAge').getAllKeys()))
      out.byAge30 = ids(await request(store.index('byAge').getAll(30)))
      out.byAgeGet30 = show((await request(store.index('byAge').get(30)) as { id: number }).id)
      out.byAgeGetKey30 = show(await request(store.index('byAge').getKey(30)))
      out.byAgeMissing = show(await request(store.index('byAge').get(99)))
      out.byAgeCount = await request(store.index('byAge').count())
      out.byAgeRange = ids(await request(store.index('byAge').getAll(env.IDBKeyRange.bound(25, 30, true, false))))
      out.byAgeLimit = ids(await request(store.index('byAge').getAll(undefined, 3)))
      out.byTagA = ids(await request(store.index('byTag').getAll('a')))
      out.byTagAll = show(await request(store.index('byTag').getAllKeys()))
      out.byTagCount = await request(store.index('byTag').count())
      out.byTagArray = ids(await request(store.index('byTagArray').getAll()))
      out.byName = show(await request(store.index('byName').getAllKeys()))
      out.byFull = show(await request(store.index('byFull').getAllKeys()))
      out.byFullGet = show(await request(store.index('byFull').getKey(['x', 'cy'])))
      out.meta = {
        keyPath: show(store.index('byFull').keyPath),
        unique: store.index('byName').unique,
        multiEntry: store.index('byTag').multiEntry,
        source: store.index('byAge').objectStore.name,
        missing: throws(() => store.index('nope')),
      }
      await new Promise((resolve) => { tx.oncomplete = resolve })

      tx = db.transaction('people', 'readwrite')
      store = tx.objectStore('people')
      done = ended(tx)
      const unique = request(store.add({ id: 7, name: 'ann', age: 1 }))
      unique.catch(() => {})
      out.uniqueViolation = await failure(unique)
      out.uniqueAbort = await done

      tx = db.transaction('people', 'readwrite')
      store = tx.objectStore('people')
      done = ended(tx)
      store.put({ id: 1, name: 'ann2', age: 31, tags: ['z'], last: 'x', first: 'ann' })
      store.delete(2)
      store.put({ id: 8, name: 'ann', age: 1 })
      const sameKeyUpdate = store.put({ id: 3, name: 'cy', age: 30, tags: [], last: 'x', first: 'cy' })
      out.sameRecordKeepsUniqueName = show(await request(sameKeyUpdate))
      out.afterEdit = {
        byAge: ids(await request(store.index('byAge').getAll())),
        byTag: show(await request(store.index('byTag').getAllKeys())),
        byName: show(await request(store.index('byName').getAllKeys())),
      }
      await done
      db.close()
      return out
    },
  },

  {
    name: 'key ranges, getAll, getAllKeys, count and delete by range',
    async run(env) {
      const { IDBKeyRange: Range } = env
      const db = await openDb(env, 'ranges', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('n')
        upgradeDb.createObjectStore('s')
      })
      let tx = db.transaction(['n', 's'], 'readwrite')
      for (let key = 1; key <= 10; key += 1) tx.objectStore('n').put(`v${key}`, key)
      for (const key of ['a', 'b', 'c', 'ca', 'cb', 'd']) tx.objectStore('s').put(key.toUpperCase(), key)
      await ended(tx)

      tx = db.transaction(['n', 's'], 'readwrite')
      const n = tx.objectStore('n')
      const s = tx.objectStore('s')
      const out: Record<string, unknown> = {}
      out.bound = show(await request(n.getAllKeys(Range.bound(3, 7))))
      out.boundOpenUpper = show(await request(n.getAllKeys(Range.bound(3, 7, false, true))))
      out.boundOpenBoth = show(await request(n.getAllKeys(Range.bound(3, 7, true, true))))
      out.lower = show(await request(n.getAllKeys(Range.lowerBound(8))))
      out.lowerOpen = show(await request(n.getAllKeys(Range.lowerBound(8, true))))
      out.upper = show(await request(n.getAllKeys(Range.upperBound(2))))
      out.upperOpen = show(await request(n.getAllKeys(Range.upperBound(2, true))))
      out.only = show(await request(n.getAll(Range.only(5))))
      out.limit = show(await request(n.getAll(undefined, 3)))
      out.limitRange = show(await request(n.getAllKeys(Range.lowerBound(4), 2)))
      out.nullQuery = show(await request(n.getAllKeys(null)))
      out.zeroCount = show(await request(n.getAllKeys(undefined, 0)))
      out.count = [await request(n.count()), await request(n.count(3)), await request(n.count(Range.bound(2, 4))), await request(n.count(99))]
      out.get = [show(await request(n.get(Range.bound(4, 9)))), show(await request(n.getKey(Range.lowerBound(11)))), show(await request(n.get(11)))]
      out.stringRange = show(await request(s.getAllKeys(Range.bound('b', 'ca'))))
      out.prefix = show(await request(s.getAllKeys(Range.bound('c', 'c￿'))))
      out.rangeProps = (() => {
        const range = Range.bound(1, 3, true, false)
        return { lower: range.lower, upper: range.upper, lowerOpen: range.lowerOpen, upperOpen: range.upperOpen, includes: [range.includes(1), range.includes(2), range.includes(3), range.includes(4)] }
      })()
      out.badRanges = [
        throws(() => Range.bound(5, 3)),
        throws(() => Range.bound(3, 3, true, false)),
        throws(() => Range.bound(3, 3)),
        throws(() => Range.only(NaN)),
        throws(() => Range.lowerBound({} as unknown as IDBValidKey)),
        throws(() => n.getAll(5.5 as unknown as IDBKeyRange, -1)),
      ]
      await request(n.delete(Range.bound(2, 4)))
      await request(n.delete(10))
      out.afterDelete = show(await request(n.getAllKeys()))
      await request(s.clear())
      out.afterClear = show(await request(s.count()))
      await ended(tx)
      db.close()
      return out
    },
  },

  {
    name: 'cursors: directions, ranges, continue, advance, key cursors',
    async run(env) {
      const { IDBKeyRange: Range } = env
      const db = await openDb(env, 'cursors', 1, (upgradeDb) => {
        const store = upgradeDb.createObjectStore('rows', { keyPath: 'id' })
        store.createIndex('byGroup', 'group')
      })
      const rows = [
        { id: 1, group: 'a' }, { id: 2, group: 'b' }, { id: 3, group: 'a' }, { id: 4, group: 'c' },
        { id: 5, group: 'b' }, { id: 6, group: 'a' }, { id: 7 }, { id: 8, group: 'c' },
      ]
      let tx = db.transaction('rows', 'readwrite')
      for (const row of rows) tx.objectStore('rows').put(row)
      await ended(tx)

      tx = db.transaction('rows', 'readonly')
      const store = tx.objectStore('rows')
      const index = store.index('byGroup')

      const walk = (source: IDBObjectStore | IDBIndex, range: IDBKeyRange | null | undefined, direction: IDBCursorDirection, keyOnly = false, step?: (cursor: IDBCursor) => void) =>
        new Promise<unknown[]>((resolve, reject) => {
          const seen: unknown[] = []
          const req = keyOnly ? source.openKeyCursor(range, direction) : source.openCursor(range, direction)
          req.onerror = () => reject(req.error)
          req.onsuccess = () => {
            const cursor = req.result
            if (!cursor) {
              resolve(seen)
              return
            }
            const withValue = cursor as IDBCursorWithValue
            seen.push([show(cursor.key), show(cursor.primaryKey), keyOnly ? 'key-only' : (withValue.value as { id: number }).id])
            if (step) step(cursor)
            else cursor.continue()
          }
        })

      const out: Record<string, unknown> = {}
      for (const direction of ['next', 'nextunique', 'prev', 'prevunique'] as IDBCursorDirection[]) {
        out[`index ${direction}`] = await walk(index, undefined, direction)
        out[`index ${direction} range`] = await walk(index, Range.bound('a', 'b'), direction)
        out[`index ${direction} open range`] = await walk(index, Range.bound('a', 'c', true, true), direction)
        out[`store ${direction}`] = await walk(store, Range.lowerBound(3), direction)
      }
      out.keyOnly = await walk(index, undefined, 'next', true)
      out.storeKeyOnlyPrev = await walk(store, Range.upperBound(3), 'prev', true)
      out.emptyRange = await walk(index, Range.only('zzz'), 'next')
      out.continueKey = await walk(index, undefined, 'next', false, (cursor) => {
        if (cursor.key === 'a') cursor.continue('c')
        else cursor.continue()
      })
      out.continueKeyPrev = await walk(index, undefined, 'prev', false, (cursor) => {
        if (cursor.key === 'c') cursor.continue('a')
        else cursor.continue()
      })
      out.advance = await walk(index, undefined, 'next', false, (cursor) => cursor.advance(3))
      out.advancePrev = await walk(store, undefined, 'prev', false, (cursor) => cursor.advance(2))
      out.continuePrimaryKey = await walk(index, undefined, 'next', false, (cursor) => {
        if (cursor.key === 'a' && cursor.primaryKey === 1) cursor.continuePrimaryKey('b', 5)
        else cursor.continue()
      })
      out.continuePrimaryKeyPrev = await walk(index, undefined, 'prev', false, (cursor) => {
        if (cursor.key === 'c' && cursor.primaryKey === 8) cursor.continuePrimaryKey('b', 2)
        else cursor.continue()
      })
      out.errors = await new Promise((resolve) => {
        const req = index.openCursor()
        req.onsuccess = () => {
          const cursor = req.result as IDBCursorWithValue
          const first = [
            throws(() => cursor.continue('a')),
            throws(() => cursor.advance(0)),
            throws(() => cursor.update({ id: 1, group: 'a' })),
            throws(() => cursor.delete()),
          ]
          cursor.continue()
          const second = throws(() => cursor.continue())
          resolve({ first, second })
        }
      })
      await ended(tx)
      db.close()
      return out
    },
  },

  {
    name: 'cursor writes while iterating',
    async run(env) {
      const db = await openDb(env, 'cursorwrite', 1, (upgradeDb) => {
        const store = upgradeDb.createObjectStore('rows', { keyPath: 'id' })
        store.createIndex('byN', 'n')
      })
      let tx = db.transaction('rows', 'readwrite')
      for (let id = 1; id <= 6; id += 1) tx.objectStore('rows').put({ id, n: id * 10 })
      await ended(tx)

      tx = db.transaction('rows', 'readwrite')
      const done = ended(tx)
      const store = tx.objectStore('rows')
      const visited: number[] = []
      const out: Record<string, unknown> = {}
      await new Promise<void>((resolve) => {
        const req = store.openCursor()
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve()
            return
          }
          const row = cursor.value as { id: number; n: number }
          visited.push(row.id)
          if (row.id === 1) store.put({ id: 9, n: 90 })
          if (row.id === 2) cursor.update({ id: 2, n: 21 })
          if (row.id === 3) cursor.delete()
          if (row.id === 4) store.delete(5)
          cursor.continue()
        }
      })
      out.visited = visited
      out.keyMismatch = await new Promise((resolve) => {
        const req = store.openCursor()
        req.onsuccess = () => resolve(throws(() => req.result!.update({ id: 99, n: 1 })))
      })
      out.after = show(await request(store.getAll()))
      out.byN = show(await request(store.index('byN').getAllKeys()))
      out.done = await done
      db.close()
      return out
    },
  },

  {
    name: 'transactions: atomicity, abort, request errors and preventDefault',
    async run(env) {
      const db = await openDb(env, 'atomic', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('a', { keyPath: 'id' })
        upgradeDb.createObjectStore('b', { keyPath: 'id' })
      })
      const out: Record<string, unknown> = {}
      const log: Log = []

      let tx = db.transaction(['a', 'b'], 'readwrite')
      tx.objectStore('a').put({ id: 1 })
      tx.objectStore('b').put({ id: 1 })
      const aborted = ended(tx)
      tx.abort()
      out.explicitAbort = await aborted
      out.explicitAbortThen = [throws(() => tx.abort()), throws(() => tx.objectStore('a'))]
      out.afterExplicitAbort = [await allOf(db, 'a'), await allOf(db, 'b')]

      tx = db.transaction(['a', 'b'], 'readwrite')
      const first = tx.objectStore('a').put({ id: 1 })
      const second = tx.objectStore('a').add({ id: 1 })
      const third = tx.objectStore('b').put({ id: 3 })
      first.onsuccess = () => log.push('first ok')
      second.onerror = () => log.push(`second error ${second.error?.name}`)
      third.onerror = () => log.push(`third error ${third.error?.name}`)
      tx.onerror = () => log.push(`tx error ${tx.error?.name ?? 'null'}`)
      db.onerror = () => log.push('db error')
      tx.onabort = () => log.push(`tx abort ${tx.error?.name}`)
      db.onabort = () => log.push('db abort')
      await new Promise((resolve) => setTimeout(resolve, 20))
      out.requestErrorLog = log.splice(0)
      out.afterRequestError = [await allOf(db, 'a'), await allOf(db, 'b')]
      db.onerror = null
      db.onabort = null

      tx = db.transaction(['a', 'b'], 'readwrite')
      const complete = ended(tx)
      const dup = tx.objectStore('a').add({ id: 1 })
      dup.onerror = (event) => {
        event.preventDefault()
        log.push(`handled ${dup.error?.name}`)
      }
      tx.objectStore('b').put({ id: 4 })
      out.preventDefaultOutcome = await complete
      out.preventDefaultLog = log.splice(0)
      out.afterPreventDefault = [await allOf(db, 'a'), await allOf(db, 'b')]

      tx = db.transaction('a', 'readwrite')
      const bubbleDone = ended(tx)
      const bubble = tx.objectStore('a').add({ id: 1 })
      bubble.onerror = (event) => {
        event.stopPropagation()
        log.push('stopped at request')
      }
      tx.onerror = () => log.push('tx saw it anyway')
      out.stopPropagationOutcome = await bubbleDone
      out.stopPropagationLog = log.splice(0)

      tx = db.transaction('a', 'readwrite')
      const handledAtTx = ended(tx)
      tx.objectStore('a').add({ id: 1 })
      tx.onerror = (event) => {
        event.preventDefault()
        log.push('handled at transaction')
      }
      out.handledAtTransaction = await handledAtTx
      out.handledAtTransactionLog = log.splice(0)

      tx = db.transaction('a', 'readwrite')
      const throwDone = ended(tx)
      const thrower = tx.objectStore('a').put({ id: 50 })
      thrower.onsuccess = () => {
        throw new Error('handler failure')
      }
      const swallow = (event: Event) => event.preventDefault()
      void swallow
      out.throwingHandler = await Promise.race([throwDone, sleep(200).then(() => 'timeout')])
      out.afterThrowingHandler = await allOf(db, 'a')
      db.close()
      return out
    },
  },

  {
    name: 'transactions: modes, scope, inactivity and auto-commit',
    async run(env) {
      const db = await openDb(env, 'modes', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('a')
        upgradeDb.createObjectStore('b')
      })
      const out: Record<string, unknown> = {}
      out.noStores = throws(() => db.transaction([]))
      out.missingStore = throws(() => db.transaction('nope'))
      out.missingInList = throws(() => db.transaction(['a', 'nope']))
      out.badMode = throws(() => db.transaction('a', 'versionchange' as IDBTransactionMode))

      const readonly = db.transaction('a')
      out.defaultMode = readonly.mode
      out.names = [...db.transaction(['b', 'a']).objectStoreNames]
      out.readOnlyPut = throws(() => readonly.objectStore('a').put(1, 1))
      out.readOnlyDelete = throws(() => readonly.objectStore('a').delete(1))
      out.readOnlyClear = throws(() => readonly.objectStore('a').clear())
      out.outOfScope = throws(() => readonly.objectStore('b'))
      out.dbBack = readonly.db === db
      await ended(readonly)

      const done = db.transaction('a', 'readwrite')
      await ended(done)
      out.finishedObjectStore = throws(() => done.objectStore('a'))

      const tx = db.transaction('a', 'readwrite')
      const store = tx.objectStore('a')
      const complete = ended(tx)
      await sleep(5)
      out.putAfterGap = throws(() => store.put(1, 1))
      out.getAfterGap = throws(() => store.get(1))
      out.emptyOutcome = await complete

      const chained = db.transaction('a', 'readwrite')
      const chainedStore = chained.objectStore('a')
      const chainedDone = ended(chained)
      await request(chainedStore.put('one', 1))
      await Promise.resolve()
      out.putInMicrotask = throws(() => chainedStore.put('two', 2))
      out.chainedOutcome = await chainedDone
      out.stored = await allOf(db, 'a')

      const closing = db.transaction('a', 'readwrite')
      const closingDone = ended(closing)
      closing.objectStore('a').put('three', 3)
      db.close()
      out.closeWaits = await closingDone
      out.afterClose = throws(() => db.transaction('a'))

      const reopened = await openDb(env, 'modes', 1)
      out.persisted = await allOf(reopened, 'a')
      reopened.close()
      return out
    },
  },

  {
    name: 'transactions: ordering of overlapping transactions',
    async run(env) {
      const db = await openDb(env, 'ordering', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
        upgradeDb.createObjectStore('t')
      })
      const log: Log = []
      const seed = db.transaction('s', 'readwrite')
      seed.objectStore('s').put('seed', 'k')
      await ended(seed)

      const reader1 = db.transaction('s', 'readonly')
      const writer = db.transaction('s', 'readwrite')
      const reader2 = db.transaction('s', 'readonly')
      const writer2 = db.transaction('s', 'readwrite')
      const independent = db.transaction('t', 'readwrite')
      const results = await Promise.all([
        request(reader1.objectStore('s').get('k')),
        (async () => {
          const store = writer.objectStore('s')
          await request(store.put('written', 'k'))
          const inside = await request(store.get('k'))
          log.push(`writer reads its own write: ${inside}`)
          return inside
        })(),
        request(reader2.objectStore('s').get('k')),
        (async () => {
          const store = writer2.objectStore('s')
          const before = await request(store.get('k'))
          await request(store.put(`${before}+second`, 'k'))
          return before
        })(),
        request(independent.objectStore('t').put('free', 'k')),
      ])
      const out = { results: show(results), log, final: await allOf(db, 's') }
      db.close()
      return out
    },
  },

  {
    name: 'structured clone: values come out as copies',
    async run(env) {
      const db = await openDb(env, 'clone', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('v')
      })
      const nested = { list: [1, { deep: true }], date: new Date(1234), nothing: null, missing: undefined, nan: NaN, neg0: -0, big: 123n }
      const values: Record<string, unknown> = {
        nested,
        map: new Map<unknown, unknown>([['k', { a: 1 }], [2, [3]]]),
        set: new Set([1, 'two']),
        typed: new Uint8Array([1, 2, 3]),
        float: new Float64Array([1.5, -2]),
        buffer: new Uint8Array([9, 8]).buffer,
        string: 'plain',
        bool: false,
        nul: null,
        undef: undefined,
        regexp: /ab+c/gi,
        sparse: Object.assign([1], { length: 3 }),
      }
      const tx = db.transaction('v', 'readwrite')
      const store = tx.objectStore('v')
      for (const [key, value] of Object.entries(values)) store.put(value, key)
      const original = { inner: { count: 1 } }
      store.put(original, 'mutable')
      original.inner.count = 2
      const out: Record<string, unknown> = {}
      out.functionValue = throws(() => store.put({ f: () => {} }, 'fn'))
      out.symbolValue = throws(() => store.put(Symbol('s'), 'sym'))
      out.classInstance = (() => {
        class Point {
          x = 1
          get double() { return this.x * 2 }
        }
        return throws(() => store.put(new Point(), 'cls'))
      })()
      const stored: Record<string, unknown> = {}
      for (const key of Object.keys(values)) stored[key] = show(await request(store.get(key)))
      out.stored = stored
      out.mutableAfterEdit = show(await request(store.get('mutable')))
      const firstRead = await request(store.get('mutable')) as { inner: { count: number } }
      firstRead.inner.count = 99
      out.readsAreCopies = show(await request(store.get('mutable')))
      const instance = await request(store.get('cls'))
      out.classAsPlain = show(instance)
      await ended(tx)
      db.close()
      return out
    },
  },

  {
    name: 'versionchange, blocked and deleteDatabase',
    async run(env) {
      const log: Log = []
      const first = await openDb(env, 'vc', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
      })
      first.onversionchange = (event) => {
        log.push(`first versionchange ${event.oldVersion}->${event.newVersion}`)
        first.close()
      }
      const second = await openDb(env, 'vc', 2, (upgradeDb, _tx, event) => {
        log.push(`second upgrade ${event.oldVersion}->${event.newVersion}`)
        upgradeDb.createObjectStore('t')
      })
      log.push(`second open ${second.version} ${[...second.objectStoreNames].join(',')}`)
      log.push(`first closed: ${throws(() => first.transaction('s'))}`)

      // A connection that does not close blocks the upgrade until it does.
      const stubborn = second
      stubborn.onversionchange = (event) => log.push(`stubborn versionchange ${event.oldVersion}->${event.newVersion}`)
      const third = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = env.indexedDB.open('vc', 3)
        open.onblocked = (event) => {
          log.push(`blocked ${event.oldVersion}->${event.newVersion}`)
          stubborn.close()
        }
        open.onupgradeneeded = (event) => log.push(`third upgrade ${event.oldVersion}->${event.newVersion}`)
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      log.push(`third open ${third.version}`)

      // A second connection at the same version gets no events and does not block.
      const sibling = await openDb(env, 'vc', 3)
      sibling.onversionchange = () => log.push('sibling versionchange')
      third.onversionchange = () => {
        log.push('third versionchange')
        third.close()
      }
      sibling.onversionchange = () => {
        log.push('sibling versionchange')
        sibling.close()
      }
      third.close()

      const deleted = await new Promise<unknown>((resolve, reject) => {
        const del = env.indexedDB.deleteDatabase('vc')
        del.onblocked = (event) => log.push(`delete blocked ${event.oldVersion}->${event.newVersion}`)
        del.onsuccess = (event) => resolve({ old: (event as IDBVersionChangeEvent).oldVersion, new: (event as IDBVersionChangeEvent).newVersion, result: show(del.result) })
        del.onerror = () => reject(del.error)
      })
      log.push(`deleted ${JSON.stringify(deleted)}`)
      const names = (await env.indexedDB.databases()).map((info) => `${info.name}@${info.version}`)
      log.push(`databases ${names.join(',')}`)

      const fresh = await openDb(env, 'vc', 1, (upgradeDb, _tx, event) => {
        log.push(`fresh upgrade ${event.oldVersion}->${event.newVersion} ${[...upgradeDb.objectStoreNames].join(',') || 'no stores'}`)
      })
      fresh.close()
      return log
    },
  },

  {
    name: 'an aborted or failing upgrade leaves the database as it was',
    async run(env) {
      const out: Record<string, unknown> = {}

      const newDb = await new Promise<string>((resolve) => {
        const open = env.indexedDB.open('abortnew', 1)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('s')
          open.transaction!.abort()
        }
        open.onsuccess = () => resolve('unexpected success')
        open.onerror = () => resolve(`${open.error?.name}`)
      })
      out.abortedNew = newDb
      out.listedAfterAbort = (await env.indexedDB.databases()).map((info) => `${info.name}@${info.version}`)
      const retry = await openDb(env, 'abortnew', 1, (_db, _tx, event) => {
        out.retryOldVersion = event.oldVersion
      })
      out.retryStores = [...retry.objectStoreNames]
      retry.close()

      const existing = await openDb(env, 'abortold', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s').put('kept', 'k')
      })
      existing.close()
      out.abortedOld = await new Promise<unknown>((resolve) => {
        const open = env.indexedDB.open('abortold', 2)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('extra')
          open.result.deleteObjectStore('s')
          open.transaction!.abort()
        }
        open.onsuccess = () => resolve('unexpected success')
        open.onerror = () => resolve(open.error?.name)
      })
      const reopened = await openDb(env, 'abortold', undefined)
      out.versionAfter = reopened.version
      out.storesAfter = [...reopened.objectStoreNames]
      out.valueAfter = await allOf(reopened, 's')
      reopened.close()

      out.throwInUpgrade = await new Promise<unknown>((resolve) => {
        const open = env.indexedDB.open('abortthrow', 1)
        open.onupgradeneeded = () => {
          open.result.createObjectStore('s')
          throw new Error('handler failure')
        }
        open.onsuccess = () => resolve('success')
        open.onerror = () => resolve(open.error?.name)
        setTimeout(() => resolve('timeout'), 300)
      })
      return out
    },
  },

  {
    name: 'schema changes: createIndex on existing data, errors outside an upgrade',
    async run(env) {
      const out: Record<string, unknown> = {}
      const v1 = await openDb(env, 'schema', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('rows', { keyPath: 'id' })
      })
      const tx = v1.transaction('rows', 'readwrite')
      tx.objectStore('rows').put({ id: 1, tag: 'x', tags: ['p', 'q'] })
      tx.objectStore('rows').put({ id: 2, tag: 'y', tags: ['q'] })
      tx.objectStore('rows').put({ id: 3, tag: 'x' })
      await ended(tx)
      out.createStoreOutside = throws(() => v1.createObjectStore('late'))
      out.createIndexOutside = throws(() => v1.transaction('rows').objectStore('rows').createIndex('i', 'tag'))
      out.deleteStoreOutside = throws(() => v1.deleteObjectStore('rows'))
      v1.close()

      const v2 = await openDb(env, 'schema', 2, (upgradeDb, upgradeTx) => {
        const rows = upgradeTx.objectStore('rows')
        rows.createIndex('byTag', 'tag')
        rows.createIndex('byTags', 'tags', { multiEntry: true })
        out.duplicateIndex = throws(() => rows.createIndex('byTag', 'tag'))
        out.duplicateStore = throws(() => upgradeDb.createObjectStore('rows'))
        out.deleteMissingStore = throws(() => upgradeDb.deleteObjectStore('nope'))
        out.deleteMissingIndex = throws(() => rows.deleteIndex('nope'))
        out.autoIncrementEmptyPath = throws(() => upgradeDb.createObjectStore('bad', { keyPath: '', autoIncrement: true }))
        out.autoIncrementArrayPath = throws(() => upgradeDb.createObjectStore('bad2', { keyPath: ['a'], autoIncrement: true }))
        out.multiEntryArrayPath = throws(() => rows.createIndex('bad', ['a', 'b'], { multiEntry: true }))
        out.indexNamesInUpgrade = [...rows.indexNames]
        const temp = rows.createIndex('temp', 'id')
        out.tempName = temp.name
        rows.deleteIndex('temp')
        out.indexNamesAfterDelete = [...rows.indexNames]
        upgradeDb.createObjectStore('other', { keyPath: 'k', autoIncrement: true })
      })
      const read = v2.transaction(['rows', 'other'], 'readonly')
      out.byTag = show(await request(read.objectStore('rows').index('byTag').getAllKeys('x')))
      out.byTags = show(await request(read.objectStore('rows').index('byTags').getAllKeys()))
      out.storeProps = { keyPath: show(read.objectStore('other').keyPath), auto: read.objectStore('other').autoIncrement, rowsKeyPath: show(read.objectStore('rows').keyPath), names: [...v2.objectStoreNames] }
      v2.close()

      const failing = await new Promise<unknown>((resolve) => {
        const open = env.indexedDB.open('schema', 3)
        open.onupgradeneeded = () => {
          const rows = open.transaction!.objectStore('rows')
          rows.createIndex('uniqueTag', 'tag', { unique: true })
          open.transaction!.onabort = () => out.uniqueAbortError = open.transaction!.error?.name
        }
        open.onsuccess = () => resolve('unexpected success')
        open.onerror = () => resolve(open.error?.name)
      })
      out.uniqueIndexOnDuplicates = failing
      const after = await openDb(env, 'schema', undefined)
      out.versionAfterFailedUpgrade = after.version
      after.close()
      return out
    },
  },

  {
    name: 'several databases are independent',
    async run(env) {
      const a = await openDb(env, 'multi-a', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
      })
      const b = await openDb(env, 'multi-b', 7, (upgradeDb) => {
        upgradeDb.createObjectStore('s', { keyPath: 'id' })
      })
      const txA = a.transaction('s', 'readwrite')
      const txB = b.transaction('s', 'readwrite')
      txA.objectStore('s').put('in a', 'k')
      txB.objectStore('s').put({ id: 'k', v: 'in b' })
      txB.abort()
      const [doneA, doneB] = await Promise.all([ended(txA), ended(txB)])
      const out = {
        doneA,
        doneB,
        a: await allOf(a, 's'),
        b: await allOf(b, 's'),
        versions: [a.version, b.version],
        keyPaths: [show(a.transaction('s').objectStore('s').keyPath), show(b.transaction('s').objectStore('s').keyPath)],
        listed: (await env.indexedDB.databases()).map((info) => `${info.name}@${info.version}`).sort(),
      }
      a.close()
      b.close()
      await new Promise<void>((resolve) => {
        const del = env.indexedDB.deleteDatabase('multi-a')
        del.onsuccess = () => resolve()
      })
      const survivor = await openDb(env, 'multi-b', undefined)
      const result = { ...out, afterDelete: (await env.indexedDB.databases()).map((info) => `${info.name}@${info.version}`).sort(), survivor: await allOf(survivor, 's') }
      survivor.close()
      return result
    },
  },

  {
    name: 'store properties, delete, clear and counts',
    async run(env) {
      const db = await openDb(env, 'props', 1, (upgradeDb) => {
        const store = upgradeDb.createObjectStore('s', { keyPath: ['a', 'b'] })
        store.createIndex('z', 'z')
        store.createIndex('m', 'm', { multiEntry: true, unique: false })
        upgradeDb.createObjectStore('t', { autoIncrement: true })
        upgradeDb.createObjectStore('c')
      })
      const out: Record<string, unknown> = {}
      const tx = db.transaction(['s', 't', 'c'], 'readwrite')
      const s = tx.objectStore('s')
      out.s = { name: s.name, keyPath: show(s.keyPath), auto: s.autoIncrement, indexes: [...s.indexNames], hasTransaction: s.transaction === tx }
      out.t = { keyPath: show(tx.objectStore('t').keyPath), auto: tx.objectStore('t').autoIncrement }
      for (let a = 0; a < 3; a += 1) for (let b = 0; b < 3; b += 1) s.put({ a, b, z: a + b, m: [a, b] })
      out.count = await request(s.count())
      out.deleteReturns = show(await request(s.delete([1, 1])))
      out.deleteMissing = show(await request(s.delete([9, 9])))
      out.getDeleted = show(await request(s.get([1, 1])))
      out.zCount = await request(s.index('z').count(2))
      out.mCount = await request(s.index('m').count(1))
      out.clearReturns = show(await request(s.clear()))
      out.afterClear = [await request(s.count()), await request(s.index('z').count())]
      const c = tx.objectStore('c')
      c.put('x', 'k')
      c.put('y', 'k')
      out.overwritten = show(await request(c.getAll()))
      const t = tx.objectStore('t')
      await request(t.put('a'))
      await request(t.clear())
      out.generatorSurvivesClear = show(await request(t.put('b')))
      await ended(tx)
      db.close()
      return out
    },
  },

  {
    name: 'a transaction stays usable through microtasks and not through other tasks',
    async run(env) {
      const db = await openDb(env, 'inactive', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
        upgradeDb.createObjectStore('other')
      })
      const probes: Record<string, () => Promise<unknown>> = {
        'a resolved promise': () => Promise.resolve(),
        'several chained microtasks': async () => {
          await Promise.resolve()
          await Promise.resolve()
          await Promise.resolve()
        },
        'queueMicrotask': () => new Promise<void>((resolve) => queueMicrotask(resolve)),
        'a request on the same transaction': () => Promise.resolve('handled below'),
        'setTimeout 0': () => sleep(0),
        'setTimeout 5': () => sleep(5),
        'storage.estimate()': () => (env.navigator.storage ? env.navigator.storage.estimate() : Promise.resolve()),
        'storage.persisted()': () => (env.navigator.storage ? env.navigator.storage.persisted() : Promise.resolve()),
        'locks.request': () => (env.navigator.locks ? env.navigator.locks.request('conformance-lock', () => 'held') : Promise.resolve()),
        'locks.request ifAvailable': () => (env.navigator.locks ? env.navigator.locks.request('conformance-lock-2', { ifAvailable: true }, () => 'held') : Promise.resolve()),
        'blob.arrayBuffer()': () => new Blob(['abc']).arrayBuffer(),
        'blob.text()': () => new Blob(['abc']).text(),
        'crypto.subtle.digest': () => crypto.subtle.digest('SHA-256', new Uint8Array([1, 2, 3])),
        'a request on another transaction': () => request(db.transaction('other').objectStore('other').get('k')),
      }
      const out: Record<string, string> = {}
      for (const [name, wait] of Object.entries(probes)) {
        const tx = db.transaction('s', 'readwrite')
        const store = tx.objectStore('s')
        const done = ended(tx)
        const touch = await new Promise<string>((resolve) => {
          const first = store.put(1, 'k')
          first.onsuccess = async () => {
            if (name === 'a request on the same transaction') {
              await request(store.get('k'))
            } else {
              await wait()
            }
            resolve(throws(() => store.put(2, 'k2')))
          }
        })
        out[name] = `${touch} / ${await done}`
      }
      db.close()
      return out
    },
  },

  {
    name: 'a transaction created and then left alone across an await commits by itself',
    async run(env) {
      const db = await openDb(env, 'unused', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('a')
        upgradeDb.createObjectStore('b')
      })
      const out: Record<string, unknown> = {}
      const idle = db.transaction('a', 'readwrite')
      const idleStore = idle.objectStore('a')
      const idleDone = ended(idle)
      await request(db.transaction('b').objectStore('b').get('k'))
      out.putOnStoreOfIdleTransaction = throws(() => idleStore.put(1, 'k'))
      out.objectStoreOfIdleTransaction = throws(() => idle.objectStore('a'))
      out.idleOutcome = await idleDone

      const timed = db.transaction('a', 'readwrite')
      const timedStore = timed.objectStore('a')
      const timedDone = ended(timed)
      await sleep(0)
      out.putAfterTimer = throws(() => timedStore.put(1, 'k'))
      out.timedOutcome = await timedDone
      db.close()
      return out
    },
  },

  {
    name: 'commit() ends the transaction once its requests are done',
    async run(env) {
      const db = await openDb(env, 'commit', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
      })
      const out: Record<string, unknown> = {}
      const tx = db.transaction('s', 'readwrite')
      const store = tx.objectStore('s')
      const done = ended(tx)
      const pending = request(store.put('before', 'a'))
      tx.commit()
      out.putAfterCommit = throws(() => store.put('after', 'b'))
      out.getAfterCommit = throws(() => store.get('a'))
      out.commitAgain = throws(() => tx.commit())
      out.abortAfterCommit = throws(() => tx.abort())
      out.pendingRequest = show(await pending)
      out.outcome = await done
      out.stored = await allOf(db, 's')

      const finished = db.transaction('s', 'readwrite')
      await ended(finished)
      out.commitFinished = throws(() => finished.commit())

      const readonly = db.transaction('s', 'readonly')
      const readonlyDone = ended(readonly)
      readonly.commit()
      out.readonlyOutcome = await readonlyDone
      db.close()
      return out
    },
  },

  {
    name: 'Blob and File values keep their size, type, name and contents',
    async run(env) {
      const db = await openDb(env, 'blobs', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('s')
      })
      const out: Record<string, unknown> = {}
      const tx = db.transaction('s', 'readwrite')
      const store = tx.objectStore('s')
      const done = ended(tx)
      store.put(new Blob(['hello'], { type: 'text/plain' }), 'blob')
      store.put(new File(['xy'], 'photo.jpg', { type: 'image/jpeg', lastModified: 1234 }), 'file')
      store.put({ nested: [new File(['n'], 'nested.txt', { lastModified: 5 })] }, 'nested')
      const blob = await request(store.get('blob')) as Blob
      const file = await request(store.get('file')) as File
      const nested = await request(store.get('nested')) as { nested: File[] }
      out.shapes = show([blob, file, nested.nested[0]])
      out.isFile = [blob instanceof File, file instanceof File, nested.nested[0] instanceof File]
      await done
      out.contents = [await blob.text(), await file.text(), await nested.nested[0].text()]
      db.close()
      return out
    },
  },

  {
    name: 'a transaction made after another one is gone once the earlier one answers',
    async run(env) {
      const db = await openDb(env, 'laterTx', 1, (upgradeDb) => {
        upgradeDb.createObjectStore('a')
        upgradeDb.createObjectStore('b')
      })
      const out: Record<string, unknown> = {}

      // B covers another store and has no requests: it commits before A's request is answered.
      const first = db.transaction('a', 'readwrite')
      const second = db.transaction('b', 'readwrite')
      const firstDone = ended(first)
      const secondDone = ended(second)
      await request(first.objectStore('a').put(1, 'k'))
      out.otherStoreObjectStore = throws(() => second.objectStore('b'))
      out.otherStoreOutcome = await secondDone
      out.firstOutcome = await firstDone

      // Two read-only transactions never wait for each other, so the second is gone as well.
      const readA = db.transaction('a')
      const readB = db.transaction('b')
      const readBDone = ended(readB)
      await request(readA.objectStore('a').get('k'))
      out.readonlyObjectStore = throws(() => readB.objectStore('b'))
      out.readonlyOutcome = await readBDone

      // B waits behind A on the same store. It has not started, but it had no requests when the task that
      // created it ended, and that is what counts: it already reads as finished.
      const writer = db.transaction('a', 'readwrite')
      const waiting = db.transaction('a', 'readwrite')
      const writerDone = ended(writer)
      const waitingDone = ended(waiting)
      await request(writer.objectStore('a').put(2, 'k'))
      out.sameStoreObjectStore = throws(() => waiting.objectStore('a'))
      out.writerOutcome = await writerDone
      out.sameStoreOutcome = await waitingDone
      db.close()
      return out
    },
  },

  {
    name: 'a write over the quota aborts the transaction at commit and changes nothing',
    async run(env) {
      if (!env.setQuota) return { skipped: 'this implementation has no quota' }
      // Chrome only honours a quota override that is in place before the origin first touches its databases, so
      // it is set before anything is opened (and the Chrome script gives this case a fresh browser context).
      await env.setQuota(1_000_000)
      const out: Record<string, unknown> = {}
      try {
        const db = await openDb(env, 'quota', 1, (upgradeDb) => {
          upgradeDb.createObjectStore('s')
        })
        const small = db.transaction('s', 'readwrite')
        small.objectStore('s').put('before', 'small')
        out.smallOutcome = await ended(small)

        const tx = db.transaction('s', 'readwrite')
        const store = tx.objectStore('s')
        const done = ended(tx)
        const puts: string[] = []
        for (let i = 0; i < 4; i += 1) {
          const outcome = await new Promise<string>((resolve) => {
            const req = store.put(new Uint8Array(500_000), `big${i}`)
            req.onsuccess = () => resolve('ok')
            req.onerror = () => resolve(`error:${req.error?.name}`)
          })
          puts.push(outcome)
        }
        out.puts = puts
        out.outcome = await done
        out.keysAfter = show(await request(db.transaction('s').objectStore('s').getAllKeys()))

        const again = db.transaction('s', 'readwrite')
        again.objectStore('s').put('after', 'fits')
        out.fittingOutcome = await ended(again)
        out.keysAtEnd = show(await request(db.transaction('s').objectStore('s').getAllKeys()))
        db.close()
      } finally {
        await env.setQuota(null)
      }
      return out
    },
  },
]
