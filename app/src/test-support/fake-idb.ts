// An in-house IndexedDB for tests that can be made to fail on purpose (docs/19, 5.1).
//
// Why not just `fake-indexeddb`? The migration needs deterministic crash points ("lose power after the
// third commit, across both databases") and a handful of failure modes that no library offers. This one
// is checked against `fake-indexeddb` and real Chrome by the conformance suite
// (idb-conformance-cases.ts), so anything it does differently from Chrome is a bug in the fake.
//
// Structure (2a):
//  - several databases, versions, `upgradeneeded` / `versionchange` / `blocked`, `deleteDatabase`
//  - object stores with in-line key paths (strings, dotted, arrays) and out-of-line keys, key generators
//  - indexes (unique, multiEntry, compound), key ranges, `getAll` / `getAllKeys` / `count`
//  - cursors in all four directions, `continue(key)`, `continuePrimaryKey`, `advance`, `update`, `delete`
//  - structured-clone semantics (values are copied in and out)
//  - real transaction atomicity: writes are staged in a copy and dropped on abort, overlapping read-write
//    transactions run one after another, a request error aborts unless `preventDefault()` is called
//  - a transaction is only usable inside its callbacks and the microtasks that follow them. Awaiting anything
//    that resolves in a later task (setTimeout, `estimate()`, `navigator.locks`, `blob.arrayBuffer()`,
//    `crypto.subtle.digest()`, a request on another transaction) makes it inactive, as in Chrome, so code that
//    does that fails here with TransactionInactiveError exactly as it would in a browser
//  - idle transactions commit by themselves; `tx.commit()` is honoured
//
// Failure knobs (2b) are plain fields and methods on the `FakeIdb` object:
//  - `failOpen`, `failReadKey`, `failNextWrite`, `abortNextWrite`
//  - `quotaBytes` / `quotaFull` (QuotaExceededError, enforced when the transaction commits, as in Chrome; set
//    `quotaAtCommit = false` for the per-put failure Firefox shows), `maxValueBytes` with `maxValueThrows`
//  - `failCommit({db, nth, error})`
//  - `crashBeforeCommit(n)` / `crashAfterCommit(n)` / `crash()` (only on a fake from createFakeBrowser), counted across every database, then `restart()`. A crash
//    delivers nothing more to the page: no events, no localStorage writes, no lock answers, opens stay pending; wait with `whenCrashed()` or `runUntilCrash(promise)`
//  - `dropConnection()` (fires `close`), `sendVersionChange()`
//  - `failOn(rule)` for the nth request of a kind
// Opening a database at a lower version than it holds fails with VersionError by itself, as in browsers
// (docs/19, 1.1 item 3), so there is no separate knob for it.
//
// Nothing here touches globals. Hand `fake.indexedDB` to the code under test.

import { FakeLocalStorage, FakeLocks, FakeStorageManager, createFakeNavigator } from './fake-navigator.ts'

export * from './fake-navigator.ts'

// ---------------------------------------------------------------------------------------------
// Small helpers

function dom(name: string, message: string): DOMException {
  return new DOMException(message, name)
}

function later(run: () => void): void {
  setImmediate(run)
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

type Dict = Record<string, unknown>

// ---------------------------------------------------------------------------------------------
// Keys

export type KeyPath = string | string[]

function isBinary(value: unknown): value is ArrayBuffer | ArrayBufferView {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value)
}

function bytesOf(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
}

export function isValidKey(key: unknown, ancestors: unknown[] = []): boolean {
  if (typeof key === 'number') return !Number.isNaN(key)
  if (typeof key === 'string') return true
  if (key instanceof Date) return !Number.isNaN(key.getTime())
  if (isBinary(key)) return true
  if (Array.isArray(key)) {
    if (ancestors.includes(key)) return false
    const chain = [...ancestors, key]
    for (let index = 0; index < key.length; index += 1) {
      if (!(index in key) || !isValidKey(key[index], chain)) return false
    }
    return true
  }
  return false
}

function keyRank(key: unknown): number {
  if (typeof key === 'number') return 0
  if (key instanceof Date) return 1
  if (typeof key === 'string') return 2
  if (isBinary(key)) return 3
  return 4
}

/** The IndexedDB key order: numbers, dates, strings, binary, arrays. */
export function compareKeys(a: unknown, b: unknown): number {
  const rankA = keyRank(a)
  const rankB = keyRank(b)
  if (rankA !== rankB) return rankA < rankB ? -1 : 1
  switch (rankA) {
    case 0: {
      const [x, y] = [a as number, b as number]
      return x < y ? -1 : x > y ? 1 : 0
    }
    case 1: {
      const [x, y] = [(a as Date).getTime(), (b as Date).getTime()]
      return x < y ? -1 : x > y ? 1 : 0
    }
    case 2: {
      const [x, y] = [a as string, b as string]
      return x < y ? -1 : x > y ? 1 : 0
    }
    case 3: {
      const x = bytesOf(a as ArrayBuffer)
      const y = bytesOf(b as ArrayBuffer)
      const shared = Math.min(x.length, y.length)
      for (let index = 0; index < shared; index += 1) {
        if (x[index] !== y[index]) return x[index] < y[index] ? -1 : 1
      }
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1
    }
    default: {
      const x = a as unknown[]
      const y = b as unknown[]
      const shared = Math.min(x.length, y.length)
      for (let index = 0; index < shared; index += 1) {
        const order = compareKeys(x[index], y[index])
        if (order !== 0) return order
      }
      return x.length === y.length ? 0 : x.length < y.length ? -1 : 1
    }
  }
}

type PathResult = { found: true; value: unknown } | { found: false }

function evaluateKeyPath(value: unknown, keyPath: KeyPath): PathResult {
  if (Array.isArray(keyPath)) {
    const out: unknown[] = []
    for (const path of keyPath) {
      const one = evaluateKeyPath(value, path)
      if (!one.found) return one
      out.push(one.value)
    }
    return { found: true, value: out }
  }
  if (keyPath === '') return { found: true, value }
  let current = value
  for (const identifier of keyPath.split('.')) {
    if ((typeof current === 'string' || Array.isArray(current)) && identifier === 'length') {
      current = current.length
    } else if (typeof current === 'object' && current !== null && Object.hasOwn(current, identifier)) {
      current = (current as Dict)[identifier]
    } else {
      return { found: false }
    }
  }
  return { found: true, value: current }
}

/** True when a generated key could be written at `keyPath` (every existing step is an object). */
function canInjectKey(value: unknown, keyPath: string): boolean {
  let current = value
  for (const identifier of keyPath.split('.')) {
    if (typeof current !== 'object' || current === null) return false
    if (!Object.hasOwn(current, identifier)) return true
    current = (current as Dict)[identifier]
  }
  return false
}

function injectKey(value: unknown, keyPath: string, key: unknown): void {
  const identifiers = keyPath.split('.')
  const last = identifiers.pop() as string
  let current = value as Dict
  for (const identifier of identifiers) {
    if (!Object.hasOwn(current, identifier)) current[identifier] = {}
    current = current[identifier] as Dict
  }
  current[last] = key
}

function collectFiles(value: unknown, seen: Set<unknown>, out: File[]): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return
  seen.add(value)
  if (typeof File !== 'undefined' && value instanceof File) {
    out.push(value)
  } else if (value instanceof Map) {
    for (const [key, entry] of value) {
      collectFiles(key, seen, out)
      collectFiles(entry, seen, out)
    }
  } else if (value instanceof Set || Array.isArray(value)) {
    for (const entry of value) collectFiles(entry, seen, out)
  } else if (!(value instanceof Blob) && !isBinary(value) && !(value instanceof Date)) {
    for (const entry of Object.values(value)) collectFiles(entry, seen, out)
  }
}

/** Puts `File` back where the original had one: Node's structuredClone turns a File into a plain Blob. */
function restoreFiles(original: unknown, cloned: unknown, seen: Set<unknown>): unknown {
  if (typeof original !== 'object' || original === null || typeof cloned !== 'object' || cloned === null) return cloned
  if (typeof File !== 'undefined' && original instanceof File) {
    return new File([cloned as Blob], original.name, { type: original.type, lastModified: original.lastModified })
  }
  if (seen.has(cloned)) return cloned
  seen.add(cloned)
  if (original instanceof Map && cloned instanceof Map) {
    const originalEntries = [...original]
    const clonedEntries = [...cloned]
    cloned.clear()
    clonedEntries.forEach(([key, entry], at) => cloned.set(restoreFiles(originalEntries[at][0], key, seen), restoreFiles(originalEntries[at][1], entry, seen)))
  } else if (original instanceof Set && cloned instanceof Set) {
    const originalEntries = [...original]
    const clonedEntries = [...cloned]
    cloned.clear()
    clonedEntries.forEach((entry, at) => cloned.add(restoreFiles(originalEntries[at], entry, seen)))
  } else if (!(cloned instanceof Blob) && !isBinary(cloned) && !(cloned instanceof Date)) {
    const target = cloned as Dict
    for (const key of Object.keys(target)) target[key] = restoreFiles((original as Dict)[key], target[key], seen)
  }
  return cloned
}

/** structuredClone, but a File keeps its name and lastModified, as it does in a browser. */
function copy<T>(value: T): T {
  const cloned = structuredClone(value)
  if (typeof File === 'undefined') return cloned
  const files: File[] = []
  collectFiles(value, new Set(), files)
  return files.length === 0 ? cloned : (restoreFiles(value, cloned, new Set()) as T)
}

/** Rough serialized size in bytes: strings count their length, so test thresholds are easy to reason about. */
export function sizeOf(value: unknown, seen: Set<unknown> = new Set()): number {
  switch (typeof value) {
    case 'string': return value.length
    case 'number': case 'bigint': return 8
    case 'boolean': return 1
    case 'object': {
      if (value === null) return 1
      if (seen.has(value)) return 0
      if (value instanceof Date) return 8
      if (isBinary(value)) return value.byteLength
      if (value instanceof Blob) return value.size + value.type.length
      seen.add(value)
      let total = 0
      if (value instanceof Map) {
        for (const [key, entry] of value) total += sizeOf(key, seen) + sizeOf(entry, seen)
      } else if (value instanceof Set) {
        for (const entry of value) total += sizeOf(entry, seen)
      } else if (Array.isArray(value)) {
        for (const entry of value) total += sizeOf(entry, seen)
      } else {
        for (const [key, entry] of Object.entries(value)) total += key.length + sizeOf(entry, seen)
      }
      return total
    }
    default: return 0
  }
}

// ---------------------------------------------------------------------------------------------
// Key ranges

export class FakeKeyRange {
  readonly lower: unknown
  readonly upper: unknown
  readonly lowerOpen: boolean
  readonly upperOpen: boolean

  constructor(lower: unknown, upper: unknown, lowerOpen: boolean, upperOpen: boolean) {
    this.lower = lower
    this.upper = upper
    this.lowerOpen = lowerOpen
    this.upperOpen = upperOpen
  }

  static only(value: unknown): FakeKeyRange {
    assertKey(value)
    return new FakeKeyRange(copy(value), copy(value), false, false)
  }

  static lowerBound(lower: unknown, open = false): FakeKeyRange {
    assertKey(lower)
    return new FakeKeyRange(copy(lower), undefined, Boolean(open), true)
  }

  static upperBound(upper: unknown, open = false): FakeKeyRange {
    assertKey(upper)
    return new FakeKeyRange(undefined, copy(upper), true, Boolean(open))
  }

  static bound(lower: unknown, upper: unknown, lowerOpen = false, upperOpen = false): FakeKeyRange {
    assertKey(lower)
    assertKey(upper)
    const order = compareKeys(lower, upper)
    if (order > 0 || (order === 0 && (lowerOpen || upperOpen))) {
      throw dom('DataError', 'The lower key is greater than the upper key, or they are equal and one of the bounds is open.')
    }
    return new FakeKeyRange(copy(lower), copy(upper), Boolean(lowerOpen), Boolean(upperOpen))
  }

  includes(key: unknown): boolean {
    assertKey(key)
    return this.contains(key)
  }

  contains(key: unknown): boolean {
    if (this.lower !== undefined) {
      const order = compareKeys(key, this.lower)
      if (order < 0 || (order === 0 && this.lowerOpen)) return false
    }
    if (this.upper !== undefined) {
      const order = compareKeys(key, this.upper)
      if (order > 0 || (order === 0 && this.upperOpen)) return false
    }
    return true
  }
}

function assertKey(key: unknown): void {
  if (!isValidKey(key)) throw dom('DataError', 'The parameter is not a valid key.')
}

function toRange(query: unknown, required = false): FakeKeyRange | null {
  if (query === undefined || query === null) {
    if (required) throw dom('DataError', 'The parameter is not a valid key or key range.')
    return null
  }
  if (query instanceof FakeKeyRange) return query
  assertKey(query)
  return FakeKeyRange.only(query)
}

function toCount(count: unknown): number {
  if (count === undefined) return 0
  const number = Number(count)
  if (!Number.isInteger(number) || number < 0) throw new TypeError('The count is not a valid unsigned integer.')
  return number
}

// ---------------------------------------------------------------------------------------------
// Stored data

type Rec = { key: unknown; value: unknown; size: number }
type IndexEntry = { key: unknown; pk: unknown; rec: Rec }
type IndexDef = { name: string; keyPath: KeyPath; unique: boolean; multiEntry: boolean }

function firstIndex<T>(items: readonly T[], isAtOrAfter: (item: T) => boolean): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (isAtOrAfter(items[middle])) high = middle
    else low = middle + 1
  }
  return low
}

function indexKeys(def: IndexDef, value: unknown): unknown[] {
  const result = evaluateKeyPath(value, def.keyPath)
  if (!result.found) return []
  if (def.multiEntry && Array.isArray(result.value)) {
    const keys: unknown[] = []
    for (const candidate of result.value) {
      if (isValidKey(candidate) && !keys.some((existing) => compareKeys(existing, candidate) === 0)) keys.push(candidate)
    }
    return keys
  }
  return isValidKey(result.value) ? [result.value] : []
}

class StoreState {
  readonly name: string
  readonly keyPath: KeyPath | null
  readonly autoIncrement: boolean
  records: Rec[] = []
  bytes = 0
  nextKey = 1
  rev = 0
  indexes = new Map<string, IndexDef>()
  private cache = new Map<string, { rev: number; def: IndexDef; entries: IndexEntry[] }>()

  constructor(name: string, keyPath: KeyPath | null, autoIncrement: boolean) {
    this.name = name
    this.keyPath = keyPath
    this.autoIncrement = autoIncrement
  }

  clone(): StoreState {
    const next = new StoreState(this.name, this.keyPath, this.autoIncrement)
    next.records = this.records.slice()
    next.bytes = this.bytes
    next.nextKey = this.nextKey
    next.rev = this.rev
    next.indexes = new Map(this.indexes)
    next.cache = new Map(this.cache)
    return next
  }

  find(key: unknown): { at: number; found: boolean } {
    const at = firstIndex(this.records, (rec) => compareKeys(rec.key, key) >= 0)
    return { at, found: at < this.records.length && compareKeys(this.records[at].key, key) === 0 }
  }

  entriesFor(def: IndexDef): IndexEntry[] {
    const cached = this.cache.get(def.name)
    if (cached && cached.rev === this.rev && cached.def === def) return cached.entries
    const entries: IndexEntry[] = []
    for (const rec of this.records) {
      for (const key of indexKeys(def, rec.value)) entries.push({ key, pk: rec.key, rec })
    }
    entries.sort((a, b) => compareKeys(a.key, b.key) || compareKeys(a.pk, b.pk))
    this.cache.set(def.name, { rev: this.rev, def, entries })
    return entries
  }

  /** Does another record already hold this index key? (unique indexes) */
  indexKeyTakenByOther(def: IndexDef, key: unknown, primaryKey: unknown): boolean {
    const entries = this.entriesFor(def)
    for (let at = firstIndex(entries, (entry) => compareKeys(entry.key, key) >= 0); at < entries.length; at += 1) {
      if (compareKeys(entries[at].key, key) !== 0) return false
      if (compareKeys(entries[at].pk, primaryKey) !== 0) return true
    }
    return false
  }

  put(rec: Rec): void {
    const { at, found } = this.find(rec.key)
    if (found) {
      this.bytes -= this.records[at].size
      this.records[at] = rec
    } else {
      this.records.splice(at, 0, rec)
    }
    this.bytes += rec.size
    this.rev += 1
  }

  remove(from: number, to: number): void {
    for (const rec of this.records.splice(from, to - from)) this.bytes -= rec.size
    this.rev += 1
  }
}

type Source = {
  entries: () => unknown[]
  key: (entry: unknown) => unknown
  pk: (entry: unknown) => unknown
  rec: (entry: unknown) => Rec
}

function storeSource(state: StoreState): Source {
  return { entries: () => state.records, key: (entry) => (entry as Rec).key, pk: (entry) => (entry as Rec).key, rec: (entry) => entry as Rec }
}

function indexSource(state: StoreState, def: IndexDef): Source {
  return {
    entries: () => state.entriesFor(def),
    key: (entry) => (entry as IndexEntry).key,
    pk: (entry) => (entry as IndexEntry).pk,
    rec: (entry) => (entry as IndexEntry).rec,
  }
}

function sliceRange(source: Source, range: FakeKeyRange | null): [number, number] {
  const entries = source.entries()
  const from = range && range.lower !== undefined
    ? firstIndex(entries, (entry) => {
      const order = compareKeys(source.key(entry), range.lower)
      return range.lowerOpen ? order > 0 : order >= 0
    })
    : 0
  const to = range && range.upper !== undefined
    ? firstIndex(entries, (entry) => {
      const order = compareKeys(source.key(entry), range.upper)
      return range.upperOpen ? order >= 0 : order > 0
    })
    : entries.length
  return [from, Math.max(from, to)]
}

type QueryKind = 'get' | 'getKey' | 'getAll' | 'getAllKeys' | 'count'

function runQuery(kind: QueryKind, source: Source, range: FakeKeyRange | null, count: number): unknown {
  const entries = source.entries()
  const [from, to] = sliceRange(source, range)
  switch (kind) {
    case 'count': return to - from
    case 'get': return from < to ? copy(source.rec(entries[from]).value) : undefined
    case 'getKey': return from < to ? copy(source.pk(entries[from])) : undefined
    default: {
      const end = count > 0 ? Math.min(to, from + count) : to
      const slice = entries.slice(from, end)
      return kind === 'getAll' ? slice.map((entry) => copy(source.rec(entry).value)) : slice.map((entry) => copy(source.pk(entry)))
    }
  }
}

type CursorDirection = 'next' | 'nextunique' | 'prev' | 'prevunique'
type CursorTarget = { key: unknown; pk?: unknown } | null

/** The next entry a cursor lands on. Binary searches, so walking a large store is not quadratic. */
function seek(
  source: Source,
  range: FakeKeyRange | null,
  direction: CursorDirection,
  position: { key: unknown; pk: unknown } | null,
  target: CursorTarget,
): unknown | null {
  const entries = source.entries()
  const cmp = (entry: unknown, key: unknown, pk?: unknown) => compareKeys(source.key(entry), key) || (pk === undefined ? 0 : compareKeys(source.pk(entry), pk))
  const forward = direction === 'next' || direction === 'nextunique'
  const unique = direction === 'nextunique' || direction === 'prevunique'

  if (forward) {
    const start = firstIndex(entries, (entry) => {
      if (range && range.lower !== undefined) {
        const order = compareKeys(source.key(entry), range.lower)
        if (range.lowerOpen ? order <= 0 : order < 0) return false
      }
      if (position && (unique ? cmp(entry, position.key) <= 0 : cmp(entry, position.key, position.pk) <= 0)) return false
      if (target && cmp(entry, target.key, target.pk) < 0) return false
      return true
    })
    if (start >= entries.length) return null
    const entry = entries[start]
    if (range && range.upper !== undefined) {
      const order = compareKeys(source.key(entry), range.upper)
      if (range.upperOpen ? order >= 0 : order > 0) return null
    }
    return entry
  }

  // Backwards: the last entry that is still before the position, the target and the range's upper bound.
  const firstTooHigh = firstIndex(entries, (entry) => {
    if (range && range.upper !== undefined) {
      const order = compareKeys(source.key(entry), range.upper)
      if (range.upperOpen ? order >= 0 : order > 0) return true
    }
    if (position && (unique ? cmp(entry, position.key) >= 0 : cmp(entry, position.key, position.pk) >= 0)) return true
    if (target && cmp(entry, target.key, target.pk) > 0) return true
    return false
  })
  const last = firstTooHigh - 1
  if (last < 0) return null
  let entry = entries[last]
  if (range && range.lower !== undefined) {
    const order = compareKeys(source.key(entry), range.lower)
    if (range.lowerOpen ? order <= 0 : order < 0) return null
  }
  if (unique) {
    // Of the entries sharing this key, going backwards lands on the one with the lowest primary key.
    entry = entries[firstIndex(entries, (candidate) => compareKeys(source.key(candidate), source.key(entry)) >= 0)]
  }
  return entry
}

// ---------------------------------------------------------------------------------------------
// Events

export class FakeEvent {
  readonly type: string
  readonly bubbles: boolean
  readonly cancelable: boolean
  target: unknown = null
  currentTarget: unknown = null
  defaultPrevented = false
  cancelBubble = false
  oldVersion?: number
  newVersion?: number | null

  constructor(type: string, options: { bubbles?: boolean; cancelable?: boolean; oldVersion?: number; newVersion?: number | null } = {}) {
    this.type = type
    this.bubbles = options.bubbles ?? false
    this.cancelable = options.cancelable ?? false
    if (options.oldVersion !== undefined) this.oldVersion = options.oldVersion
    if (options.newVersion !== undefined) this.newVersion = options.newVersion
  }

  preventDefault(): void {
    if (this.cancelable) this.defaultPrevented = true
  }

  stopPropagation(): void {
    this.cancelBubble = true
  }

  stopImmediatePropagation(): void {
    this.cancelBubble = true
  }
}

class FakeTarget {
  private listeners = new Map<string, Array<{ fn: (event: FakeEvent) => void; once: boolean }>>()

  addEventListener(type: string, fn: (event: FakeEvent) => void, options?: boolean | { once?: boolean }): void {
    const list = this.listeners.get(type) ?? []
    const once = typeof options === 'object' && options.once === true
    if (!list.some((entry) => entry.fn === fn)) list.push({ fn, once })
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: (event: FakeEvent) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry.fn !== fn))
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target ??= this
    event.currentTarget = this
    this.invoke(event)
    return !event.defaultPrevented
  }

  /** Runs the `on<type>` handler, then the listeners. A throw reaches the caller after every listener has run. */
  invoke(event: FakeEvent): void {
    const thrown: unknown[] = []
    const run = (fn: unknown) => {
      if (typeof fn !== 'function') return
      try {
        fn.call(this, event)
      } catch (error) {
        thrown.push(error)
      }
    }
    run((this as unknown as Dict)[`on${event.type}`])
    for (const entry of [...(this.listeners.get(event.type) ?? [])]) {
      if (entry.once) this.removeEventListener(event.type, entry.fn)
      run(entry.fn)
    }
    if (thrown.length > 0) throw thrown[0]
  }
}

// ---------------------------------------------------------------------------------------------
// Failure injection

export type RequestOp =
  | 'get' | 'getKey' | 'getAll' | 'getAllKeys' | 'count'
  | 'put' | 'add' | 'delete' | 'clear'
  | 'openCursor' | 'openKeyCursor' | 'continue' | 'advance' | 'update' | 'cursorDelete'

/** What the fake knows about a request when it is about to run it. */
export type RequestInfo = {
  db: string
  store: string
  index: string | null
  op: RequestOp
  /** The key or key range the caller passed, if any. */
  key: unknown
  mode: IDBTransactionMode | 'versionchange'
  /** How many requests of this kind (same db, store and op) ran before this one, plus one. */
  nth: number
}

export type FailRule = {
  db?: string
  store?: string
  index?: string
  op?: RequestOp | RequestOp[]
  /** Fail the nth matching request (1 is the first). Default 1. */
  nth?: number
  /** How many matching requests fail, starting at `nth`. Default 1. `Infinity` fails them all. */
  count?: number
  /** A DOMException name such as 'QuotaExceededError', or an error to deliver as is. Default 'UnknownError'. */
  error?: string | Error
}

export type FailHook = (info: RequestInfo) => string | Error | null | undefined | false | void

export type CommitRule = {
  db?: string
  mode?: 'readwrite' | 'versionchange'
  /** Fail the nth matching write commit (1 is the first). Default 1. */
  nth?: number
  count?: number
  error?: string | Error
}

export type FailHandle = {
  remove(): void
  /** Requests that matched the rule so far. */
  readonly matches: number
  /** Requests the rule made fail. */
  readonly fired: number
}

type ActiveRule = { rule: FailRule | FailHook; handle: { matches: number; fired: number } }

type Op = {
  request: FakeRequest
  info: Omit<RequestInfo, 'mode' | 'nth'>
  run: () => unknown
  write: boolean
  /** A put, add or cursor update: the writes that store data and so can hit quota and the value size limit. */
  stores: boolean
  size: number
}

// ---------------------------------------------------------------------------------------------
// Requests

class FakeRequest extends FakeTarget {
  readyState: 'pending' | 'done' = 'pending'
  source: unknown = null
  transaction: FakeTransaction | null = null
  private outcome: { result: unknown; error: DOMException | Error | null } = { result: undefined, error: null }
  onsuccess: ((event: FakeEvent) => void) | null = null
  onerror: ((event: FakeEvent) => void) | null = null

  get result(): unknown {
    if (this.readyState !== 'done') throw dom('InvalidStateError', 'The request has not finished.')
    return this.outcome.result
  }

  get error(): DOMException | Error | null {
    if (this.readyState !== 'done') throw dom('InvalidStateError', 'The request has not finished.')
    return this.outcome.error
  }

  setOutcome(result: unknown, error: DOMException | Error | null): void {
    this.readyState = 'done'
    this.outcome = { result, error }
  }

  setPending(): void {
    this.readyState = 'pending'
    this.outcome = { result: undefined, error: null }
  }
}

class FakeOpenRequest extends FakeRequest {
  /** The crash count when the request was made. A request that was running when the page crashed hears nothing. */
  epoch = 0
  onupgradeneeded: ((event: FakeEvent) => void) | null = null
  onblocked: ((event: FakeEvent) => void) | null = null
}

// ---------------------------------------------------------------------------------------------
// Databases, connections, transactions

class DbState {
  readonly name: string
  version = 0
  stores = new Map<string, StoreState>()
  connections = new Set<FakeConnection>()
  transactions: FakeTransaction[] = []
  queue: Promise<void> = Promise.resolve()
  /** What a strict commit last made durable, for `crashDropsUnflushed`. */
  flushed: { version: number; stores: Map<string, StoreState> } | null = null
  private waiters: Array<() => void> = []

  constructor(name: string) {
    this.name = name
  }

  untilNoConnections(): Promise<void> {
    if (this.connections.size === 0) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  connectionClosed(): void {
    if (this.connections.size > 0) return
    const waiters = this.waiters
    this.waiters = []
    for (const resolve of waiters) resolve()
  }
}

class DomStringList extends Array<string> {
  contains(value: string): boolean {
    return this.includes(value)
  }

  item(index: number): string | null {
    return this[index] ?? null
  }
}

function stringList(names: Iterable<string>): DomStringList {
  const list = new DomStringList()
  for (const name of [...names].sort()) list.push(name)
  return list
}

type TransactionMode = IDBTransactionMode | 'versionchange'

class FakeTransaction extends FakeTarget {
  readonly connection: FakeConnection
  readonly mode: TransactionMode
  readonly durability: string
  error: DOMException | Error | null = null
  oncomplete: ((event: FakeEvent) => void) | null = null
  onabort: ((event: FakeEvent) => void) | null = null
  onerror: ((event: FakeEvent) => void) | null = null

  readonly scope: string[] | null
  readonly work = new Map<string, StoreState>()
  readonly owned = new Set<string>()
  readonly baseBytes = new Map<string, number>()
  readonly done: Promise<void>
  private resolveDone!: () => void
  private queue: Op[] = []
  private readonly fake: FakeIdb
  private readonly database: DbState
  started = false
  /** Requests may be placed only while this is true: inside a callback of this transaction, or right after creating it. */
  active = true
  /** `commit()` was called: no more requests may be placed, and the transaction commits when its queue drains. */
  committing = false
  /** A put, add or cursor update ran: the commit is subject to the quota. */
  stored = false
  /** No request was placed before the creating task ended, so the transaction can only commit empty. */
  idle = false
  /** A commit or an abort has begun. */
  ended = false
  aborted = false
  finished = false
  /** For a version change: the version being installed. */
  newVersion = 0

  constructor(connection: FakeConnection, mode: TransactionMode, scope: string[] | null, durability: string) {
    super()
    this.connection = connection
    this.mode = mode
    this.scope = scope
    this.durability = durability
    this.fake = connection.fake
    this.database = connection.db
    this.done = new Promise((resolve) => { this.resolveDone = resolve })
    this.database.transactions.push(this)
    connection.transactions.add(this)
    if (mode === 'versionchange') {
      // Every other connection is closed by now, so the version change owns all stores from the start.
      for (const [name, state] of this.database.stores) this.work.set(name, state)
    }
    queueMicrotask(() => process.nextTick(() => {
      this.active = false
      // No request by the end of the task that created it: the transaction is as good as finished, even while
      // it waits behind another one (Chrome throws InvalidStateError from objectStore() from here on).
      if (mode !== 'versionchange' && this.queue.length === 0) this.idle = true
    }))
    later(() => this.fake.pump(this.database))
  }

  /**
   * A transaction stays usable through the microtasks that follow the code that created it or the callback
   * that ran, and stops being usable once they have all run (a promise continuation on the same chain still
   * works; anything that waits for another task does not).
   */
  private scheduleDeactivate(): void {
    queueMicrotask(() => process.nextTick(() => { this.active = false }))
  }

  get objectStoreNames(): DomStringList {
    return stringList(this.scope ?? this.work.keys())
  }

  get db(): FakeConnection {
    return this.connection
  }

  objectStore(name: string): FakeObjectStore {
    if (this.ended || this.idle) throw dom('InvalidStateError', 'The transaction has finished.')
    if (this.scope && !this.scope.includes(name)) throw dom('NotFoundError', `The object store '${name}' is not in the transaction's scope.`)
    if (!this.scope && !this.work.has(name) && this.started) throw dom('NotFoundError', `The object store '${name}' was not found.`)
    return new FakeObjectStore(this, name)
  }

  abort(): void {
    if (this.ended || this.committing) throw dom('InvalidStateError', 'The transaction has already been committed or aborted.')
    this.abortWith(null)
  }

  commit(): void {
    if (this.ended || !this.active || this.committing) throw dom('InvalidStateError', 'The transaction is not active.')
    // Requests already placed still run, nothing new may be placed, and the commit follows when the queue is empty.
    this.committing = true
  }

  // --- used by the object store, index and cursor wrappers

  assertActive(): void {
    if (this.ended || !this.active || this.committing) throw dom('TransactionInactiveError', 'The transaction is inactive or has finished.')
  }

  assertWritable(): void {
    this.assertActive()
    if (this.mode === 'readonly') throw dom('ReadOnlyError', 'The transaction is read-only.')
  }

  state(name: string): StoreState {
    // A transaction that is still waiting its turn has not looked at the stores yet; their shape cannot change meanwhile.
    const state = this.work.get(name) ?? (this.started ? undefined : this.database.stores.get(name))
    if (!state) throw dom('InvalidStateError', `The object store '${name}' has been deleted.`)
    return state
  }

  writable(name: string): StoreState {
    const state = this.state(name)
    if (this.owned.has(name)) return state
    const own = state.clone()
    this.baseBytes.set(name, state.bytes)
    this.work.set(name, own)
    this.owned.add(name)
    return own
  }

  enqueue(op: Omit<Op, 'request'>, request: FakeRequest = new FakeRequest()): FakeRequest {
    request.transaction = this
    this.queue.push({ ...op, request })
    return request
  }

  delta(): number {
    let total = 0
    for (const name of this.owned) total += (this.work.get(name)?.bytes ?? 0) - (this.baseBytes.get(name) ?? 0)
    return total
  }

  // --- scheduling

  begin(): void {
    this.started = true
    if (this.mode !== 'versionchange') {
      for (const name of this.scope ?? []) {
        const state = this.database.stores.get(name)
        if (state) this.work.set(name, state)
      }
    }
    // A transaction nobody placed a request on has nothing to wait for. It commits as soon as it may start, which
    // is before the next request of any transaction ahead of it gets its answer, as in Chrome: a transaction made
    // after another one and used only after awaiting that one's request is already gone.
    if (this.queue.length === 0 && !this.active) {
      queueMicrotask(() => {
        if (!this.ended && !this.active && this.queue.length === 0) this.commitNow()
      })
    }
    later(() => this.step())
  }

  private step(): void {
    this.active = false
    if (this.ended) return
    const op = this.queue.shift()
    if (!op) {
      this.commitNow()
      return
    }
    this.execute(op)
    if (!this.ended) later(() => this.step())
  }

  private execute(op: Op): void {
    this.active = true
    const info: RequestInfo = { ...op.info, mode: this.mode, nth: this.fake.countRequest(op.info) }
    let failure = this.fake.checkFailure(info, op)
    let result: unknown
    if (!failure) {
      try {
        result = op.run()
      } catch (error) {
        if (!(error instanceof DOMException)) throw error
        failure = error
      }
    }
    op.request.setOutcome(failure ? undefined : result, failure)
    if (failure) {
      this.fireRequestError(op.request, failure)
    } else {
      try {
        op.request.dispatchEvent(new FakeEvent('success'))
      } catch (error) {
        this.fake.uncaught.push(error)
        this.abortWith(dom('AbortError', 'An exception was thrown in a success handler.'))
      }
    }
    this.scheduleDeactivate()
  }

  /** Delivers an error event up request, transaction and connection. Returns it, and whether a handler threw. */
  private deliverError(request: FakeRequest): { event: FakeEvent; threw: boolean } {
    const event = new FakeEvent('error', { bubbles: true, cancelable: true })
    event.target = request
    let threw = false
    for (const node of [request, this, this.connection] as FakeTarget[]) {
      if (event.cancelBubble) break
      event.currentTarget = node
      try {
        node.invoke(event)
      } catch (thrown) {
        threw = true
        this.fake.uncaught.push(thrown)
      }
    }
    return { event, threw }
  }

  private fireRequestError(request: FakeRequest, error: DOMException | Error): void {
    const { event, threw } = this.deliverError(request)
    if (threw) this.abortWith(dom('AbortError', 'An exception was thrown in an error handler.'))
    else if (!event.defaultPrevented) this.abortWith(error)
    this.scheduleDeactivate()
  }

  abortWith(error: DOMException | Error | null): void {
    if (this.ended) return
    this.ended = true
    this.aborted = true
    this.active = false
    this.error = error
    later(() => this.finishAbort())
  }

  private finishAbort(): void {
    // A page that crashed hears nothing: the transaction is cleaned up, but no event reaches the code under test.
    const silent = this.fake.crashed
    for (const op of this.queue.splice(0)) {
      const error = dom('AbortError', 'The transaction was aborted.')
      op.request.setOutcome(undefined, error)
      if (!silent) this.deliverError(op.request)
    }
    if (!silent) this.dispatchBubbling(new FakeEvent('abort', { bubbles: true }))
    this.finalize()
  }

  private dispatchBubbling(event: FakeEvent): void {
    event.target = this
    for (const node of [this, this.connection] as FakeTarget[]) {
      if (event.cancelBubble || (node !== this && !event.bubbles)) break
      event.currentTarget = node
      try {
        node.invoke(event)
      } catch (thrown) {
        this.fake.uncaught.push(thrown)
      }
    }
  }

  private commitNow(): void {
    this.ended = true
    const fake = this.fake
    const writes = this.mode !== 'readonly'

    if (writes) {
      const failure = this.commitFailure()
      if (failure !== undefined) {
        this.aborted = true
        this.error = failure
        this.finishAbortSoon()
        return
      }
      fake.writeCommits += 1
      if (fake.crashBefore !== null && (fake.crashBefore -= 1) === 0) {
        fake.crashBefore = null
        this.aborted = true
        this.error = crashError()
        fake.crash()
        this.finishAbortSoon()
        return
      }
    }

    if (writes) this.apply()

    if (writes && fake.crashAfter !== null && (fake.crashAfter -= 1) === 0) {
      fake.crashAfter = null
      // The data is on disk, but the page is gone and never hears about it.
      this.aborted = true
      this.error = crashError()
      fake.crash()
      this.finishAbortSoon()
      return
    }

    this.dispatchBubbling(new FakeEvent('complete'))
    this.finalize()
  }

  /** Why this commit must fail, or undefined when it may go ahead. `null` is a plain abort with no error. */
  private commitFailure(): DOMException | Error | null | undefined {
    const fake = this.fake
    if (this.mode === 'readwrite' && fake.abortNextWrite) {
      fake.abortNextWrite = false
      return null
    }
    const injected = fake.commitRuleFailure(this)
    if (injected) return injected
    if (fake.quotaAtCommit && this.stored) {
      const over = fake.quotaFull || (fake.quotaBytes !== null && this.delta() > 0 && fake.usageBytes() > fake.quotaBytes)
      if (over) return dom('QuotaExceededError', 'The quota has been exceeded.')
    }
    return undefined
  }

  private finishAbortSoon(): void {
    this.active = false
    later(() => this.finishAbort())
  }

  private apply(): void {
    const db = this.database
    const freed = -this.delta()
    if (freed > 0 && this.fake.deferReclaim) this.fake.garbageBytes += freed
    db.flushed ??= { version: db.version, stores: new Map(db.stores) }
    if (this.mode === 'versionchange') {
      db.stores = new Map(this.work)
      db.version = this.newVersion
    } else {
      for (const name of this.owned) {
        const state = this.work.get(name)
        if (state && db.stores.has(name)) db.stores.set(name, state)
      }
    }
    // A strict commit is on disk when it returns; anything committed since may be lost with the power.
    if (this.durability === 'strict') db.flushed = { version: db.version, stores: new Map(db.stores) }
  }

  finalize(): void {
    if (this.finished) return
    this.finished = true
    this.active = false
    const db = this.database
    db.transactions = db.transactions.filter((entry) => entry !== this)
    this.connection.transactionFinished(this)
    this.resolveDone()
    this.fake.pump(db)
  }

  /** True when an earlier transaction on the same database still has to finish first. */
  isBlocked(): boolean {
    for (const earlier of this.database.transactions) {
      if (earlier === this) return false
      if (earlier.finished) continue
      if (earlier.mode === 'readonly' && this.mode === 'readonly') continue
      const overlaps = earlier.scope === null || this.scope === null || earlier.scope.some((name) => this.scope?.includes(name))
      if (overlaps) return true
    }
    return false
  }
}

function crashError(): DOMException {
  return dom('AbortError', 'Simulated crash (fake-idb): the page went away.')
}

class FakeConnection extends FakeTarget {
  readonly name: string
  readonly fake: FakeIdb
  readonly db: DbState
  versionNumber: number
  closePending = false
  closed = false
  readonly transactions = new Set<FakeTransaction>()
  upgrade: FakeTransaction | null = null
  onabort: ((event: FakeEvent) => void) | null = null
  onclose: ((event: FakeEvent) => void) | null = null
  onerror: ((event: FakeEvent) => void) | null = null
  onversionchange: ((event: FakeEvent) => void) | null = null

  constructor(fake: FakeIdb, db: DbState, version: number) {
    super()
    this.fake = fake
    this.db = db
    this.name = db.name
    this.versionNumber = version
    db.connections.add(this)
  }

  get version(): number {
    return this.versionNumber
  }

  get objectStoreNames(): DomStringList {
    const upgrade = this.upgrade
    return stringList(upgrade && !upgrade.ended ? upgrade.work.keys() : this.db.stores.keys())
  }

  createObjectStore(name: string, options: { keyPath?: KeyPath | null; autoIncrement?: boolean } = {}): FakeObjectStore {
    const tx = this.versionChange()
    const keyPath = options.keyPath ?? null
    const autoIncrement = Boolean(options.autoIncrement)
    if (tx.work.has(name)) throw dom('ConstraintError', `An object store named '${name}' already exists.`)
    if (Array.isArray(keyPath) && keyPath.length === 0) throw dom('SyntaxError', 'The keyPath is an empty array.')
    if (autoIncrement && (keyPath === '' || Array.isArray(keyPath))) throw dom('InvalidAccessError', 'A key generator cannot be used with this key path.')
    const state = new StoreState(name, keyPath === null ? null : copy(keyPath), autoIncrement)
    tx.work.set(name, state)
    tx.owned.add(name)
    tx.baseBytes.set(name, 0)
    return new FakeObjectStore(tx, name)
  }

  deleteObjectStore(name: string): void {
    const tx = this.versionChange()
    if (!tx.work.has(name)) throw dom('NotFoundError', `The object store '${name}' was not found.`)
    tx.work.delete(name)
    tx.owned.delete(name)
  }

  private versionChange(): FakeTransaction {
    const tx = this.upgrade
    if (!tx || tx.ended) throw dom('InvalidStateError', 'The database is not running a version change transaction.')
    if (!tx.active) throw dom('TransactionInactiveError', 'The transaction is inactive.')
    return tx
  }

  transaction(storeNames: string | string[], mode: IDBTransactionMode = 'readonly', options: { durability?: string } = {}): FakeTransaction {
    if (this.fake.crashed) throw dom('InvalidStateError', 'Simulated crash (fake-idb): the page went away.')
    if (this.closed || this.closePending) throw dom('InvalidStateError', 'The database connection is closing.')
    if (this.upgrade && !this.upgrade.ended) throw dom('InvalidStateError', 'A version change transaction is running.')
    if (mode !== 'readonly' && mode !== 'readwrite') throw new TypeError(`The provided value '${String(mode)}' is not a valid enum value of type IDBTransactionMode.`)
    const names = typeof storeNames === 'string' ? [storeNames] : [...storeNames]
    if (names.length === 0) throw dom('InvalidAccessError', 'The storeNames parameter is empty.')
    for (const name of names) {
      if (!this.db.stores.has(name)) throw dom('NotFoundError', `One of the specified object stores ('${name}') was not found.`)
    }
    this.fake.transactions += 1
    return new FakeTransaction(this, mode, [...new Set(names)], options.durability ?? 'default')
  }

  close(): void {
    this.closePending = true
    if (this.transactions.size === 0) this.finishClose()
  }

  transactionFinished(tx: FakeTransaction): void {
    this.transactions.delete(tx)
    if (this.closePending && this.transactions.size === 0) this.finishClose()
  }

  private finishClose(): void {
    if (this.closed) return
    this.closed = true
    this.db.connections.delete(this)
    this.db.connectionClosed()
    this.fake.pump(this.db)
  }

  /** The browser closed this connection (backgrounded Safari, storage cleared): abort everything, fire `close`. */
  forceClose(): void {
    if (this.closed) return
    this.closePending = true
    const running = [...this.transactions]
    for (const tx of running) tx.abortWith(dom('AbortError', 'The connection was closed.'))
    void Promise.all(running.map((tx) => tx.done)).then(() => {
      this.finishClose()
      later(() => {
        try {
          this.dispatchEvent(new FakeEvent('close'))
        } catch (error) {
          this.fake.uncaught.push(error)
        }
      })
    })
  }
}

// ---------------------------------------------------------------------------------------------
// Object stores, indexes and cursors

function validateKeyPathForStore(state: StoreState, value: unknown, key: unknown): void {
  if (state.keyPath !== null) {
    if (key !== undefined) throw dom('DataError', 'The object store uses in-line keys and the key parameter was provided.')
    const found = evaluateKeyPath(value, state.keyPath)
    if (found.found) {
      if (!isValidKey(found.value)) throw dom('DataError', 'Evaluating the object store\'s key path yielded a value that is not a valid key.')
    } else if (!state.autoIncrement || typeof state.keyPath !== 'string' || !canInjectKey(value, state.keyPath)) {
      throw dom('DataError', 'Evaluating the object store\'s key path did not yield a value.')
    }
  } else if (key === undefined) {
    if (!state.autoIncrement) throw dom('DataError', 'The object store uses out-of-line keys and has no key generator and the key parameter was not provided.')
  } else {
    assertKey(key)
  }
}

class FakeObjectStore {
  private readonly tx: FakeTransaction
  readonly name: string

  constructor(tx: FakeTransaction, name: string) {
    this.tx = tx
    this.name = name
  }

  private get state(): StoreState {
    return this.tx.state(this.name)
  }

  get transaction(): FakeTransaction {
    return this.tx
  }

  /** Throws when the store has been deleted. */
  private ensure(): StoreState {
    return this.state
  }

  get keyPath(): KeyPath | null {
    const { keyPath } = this.state
    return keyPath === null ? null : copy(keyPath)
  }

  get autoIncrement(): boolean {
    return this.state.autoIncrement
  }

  get indexNames(): DomStringList {
    return stringList(this.state.indexes.keys())
  }

  private info(op: RequestOp, key?: unknown): Omit<RequestInfo, 'mode' | 'nth'> {
    return { db: this.tx.connection.name, store: this.name, index: null, op, key }
  }

  put(value: unknown, key?: unknown): FakeRequest {
    return this.write('put', value, key)
  }

  add(value: unknown, key?: unknown): FakeRequest {
    return this.write('add', value, key)
  }

  private write(op: 'put' | 'add', value: unknown, key: unknown): FakeRequest {
    const tx = this.tx
    tx.assertWritable()
    const state = this.state
    validateKeyPathForStore(state, value, key)
    const clone = copy(value)
    const explicit = key === undefined ? undefined : copy(key)
    const fake = tx.connection.fake
    const inline = state.keyPath === null ? null : evaluateKeyPath(clone, state.keyPath)
    const size = fake.measure(clone) + (explicit !== undefined ? fake.measure(explicit) : inline?.found ? fake.measure(inline.value) : 8)
    if (fake.maxValueThrows && fake.maxValueBytes !== null && size > fake.maxValueBytes) {
      throw dom('DataError', 'Data provided to an operation does not meet requirements.')
    }
    const request = tx.enqueue({
      info: this.info(op, explicit),
      write: true,
      stores: true,
      size,
      run: () => storeRecord(tx, this.name, clone, explicit, op === 'put'),
    })
    request.source = this
    return request
  }

  get(query: unknown): FakeRequest {
    return this.read('get', query, true)
  }

  getKey(query: unknown): FakeRequest {
    return this.read('getKey', query, true)
  }

  getAll(query?: unknown, count?: number): FakeRequest {
    return this.read('getAll', query, false, count)
  }

  getAllKeys(query?: unknown, count?: number): FakeRequest {
    return this.read('getAllKeys', query, false, count)
  }

  count(query?: unknown): FakeRequest {
    return this.read('count', query, false)
  }

  private read(kind: QueryKind, query: unknown, required: boolean, count?: number): FakeRequest {
    this.tx.assertActive()
    this.ensure()
    const range = toRange(query, required)
    const limit = toCount(count)
    const request = this.tx.enqueue({
      info: this.info(kind, query),
      write: false,
      stores: false,
      size: 0,
      run: () => runQuery(kind, storeSource(this.tx.state(this.name)), range, limit),
    })
    request.source = this
    return request
  }

  delete(query: unknown): FakeRequest {
    const tx = this.tx
    tx.assertWritable()
    this.ensure()
    const range = toRange(query, true) as FakeKeyRange
    const request = tx.enqueue({
      info: this.info('delete', query),
      write: true,
      stores: false,
      size: 0,
      run: () => {
        const state = tx.writable(this.name)
        const [from, to] = sliceRange(storeSource(state), range)
        state.remove(from, to)
        return undefined
      },
    })
    request.source = this
    return request
  }

  clear(): FakeRequest {
    const tx = this.tx
    tx.assertWritable()
    this.ensure()
    const request = tx.enqueue({
      info: this.info('clear'),
      write: true,
      stores: false,
      size: 0,
      run: () => {
        const state = tx.writable(this.name)
        state.remove(0, state.records.length)
        return undefined
      },
    })
    request.source = this
    return request
  }

  openCursor(query?: unknown, direction: CursorDirection = 'next'): FakeRequest {
    return openCursor(this, this.tx, () => storeSource(this.tx.state(this.name)), query, direction, false, this.info('openCursor'))
  }

  openKeyCursor(query?: unknown, direction: CursorDirection = 'next'): FakeRequest {
    return openCursor(this, this.tx, () => storeSource(this.tx.state(this.name)), query, direction, true, this.info('openKeyCursor'))
  }

  createIndex(name: string, keyPath: KeyPath, options: { unique?: boolean; multiEntry?: boolean } = {}): FakeIndex {
    const tx = this.tx
    if (tx.mode !== 'versionchange') throw dom('InvalidStateError', 'The database is not running a version change transaction.')
    if (!tx.active || tx.ended) throw dom('TransactionInactiveError', 'The transaction is inactive.')
    const current = this.state
    if (current.indexes.has(name)) throw dom('ConstraintError', `An index named '${name}' already exists.`)
    if (Array.isArray(keyPath) && keyPath.length === 0) throw dom('SyntaxError', 'The keyPath is an empty array.')
    const def: IndexDef = { name, keyPath: copy(keyPath), unique: Boolean(options.unique), multiEntry: Boolean(options.multiEntry) }
    if (def.multiEntry && Array.isArray(keyPath)) throw dom('InvalidAccessError', 'A multiEntry index cannot have an array key path.')
    const state = tx.writable(this.name)
    state.indexes.set(name, def)
    state.rev += 1
    if (def.unique) {
      const entries = state.entriesFor(def)
      for (let at = 1; at < entries.length; at += 1) {
        if (compareKeys(entries[at - 1].key, entries[at].key) === 0) {
          tx.abortWith(dom('ConstraintError', 'Unable to add key to index: at least one key does not satisfy the uniqueness requirements.'))
          break
        }
      }
    }
    return new FakeIndex(this, name)
  }

  deleteIndex(name: string): void {
    const tx = this.tx
    if (tx.mode !== 'versionchange') throw dom('InvalidStateError', 'The database is not running a version change transaction.')
    if (!tx.active || tx.ended) throw dom('TransactionInactiveError', 'The transaction is inactive.')
    if (!this.state.indexes.has(name)) throw dom('NotFoundError', `The index '${name}' was not found.`)
    const state = tx.writable(this.name)
    state.indexes.delete(name)
    state.rev += 1
  }

  index(name: string): FakeIndex {
    if (this.tx.ended) throw dom('InvalidStateError', 'The transaction has finished.')
    if (!this.state.indexes.has(name)) throw dom('NotFoundError', `The index '${name}' was not found.`)
    return new FakeIndex(this, name)
  }
}

/** The shared tail of put, add and cursor.update. Runs when the request executes. */
function storeRecord(tx: FakeTransaction, storeName: string, value: unknown, explicitKey: unknown, overwrite: boolean): unknown {
  const state = tx.writable(storeName)
  tx.stored = true
  let key = explicitKey
  if (state.keyPath !== null) {
    const found = evaluateKeyPath(value, state.keyPath)
    if (found.found) {
      key = found.value
    } else {
      key = state.nextKey
      injectKey(value, state.keyPath as string, key)
    }
  } else if (key === undefined) {
    key = state.nextKey
  }
  key = copy(key)

  const existing = state.find(key)
  if (existing.found && !overwrite) throw dom('ConstraintError', 'Unable to add key to the object store: a record with this key already exists.')
  for (const def of state.indexes.values()) {
    if (!def.unique) continue
    for (const indexKey of indexKeys(def, value)) {
      if (state.indexKeyTakenByOther(def, indexKey, key)) {
        throw dom('ConstraintError', `Unable to put a record: the unique index '${def.name}' already has this key.`)
      }
    }
  }

  const fake = tx.connection.fake
  const size = fake.measure(value) + fake.measure(key)
  fake.assertRoom(size - (existing.found ? state.records[existing.at].size : 0))

  if (state.autoIncrement && typeof key === 'number' && key >= state.nextKey) state.nextKey = Math.min(Math.floor(key) + 1, 2 ** 53)
  state.put({ key, value, size })
  return copy(key)
}

class FakeIndex {
  private readonly store: FakeObjectStore
  readonly name: string

  constructor(store: FakeObjectStore, name: string) {
    this.store = store
    this.name = name
  }

  private get tx(): FakeTransaction {
    return this.store.transaction
  }

  private get def(): IndexDef {
    const def = this.tx.state(this.store.name).indexes.get(this.name)
    if (!def) throw dom('InvalidStateError', `The index '${this.name}' has been deleted.`)
    return def
  }

  /** Throws when the index has been deleted. */
  private ensure(): IndexDef {
    return this.def
  }

  get objectStore(): FakeObjectStore {
    return this.store
  }

  get keyPath(): KeyPath {
    return copy(this.def.keyPath)
  }

  get unique(): boolean {
    return this.def.unique
  }

  get multiEntry(): boolean {
    return this.def.multiEntry
  }

  private info(op: RequestOp, key?: unknown): Omit<RequestInfo, 'mode' | 'nth'> {
    return { db: this.tx.connection.name, store: this.store.name, index: this.name, op, key }
  }

  private source(): Source {
    return indexSource(this.tx.state(this.store.name), this.def)
  }

  get(query: unknown): FakeRequest {
    return this.read('get', query, true)
  }

  getKey(query: unknown): FakeRequest {
    return this.read('getKey', query, true)
  }

  getAll(query?: unknown, count?: number): FakeRequest {
    return this.read('getAll', query, false, count)
  }

  getAllKeys(query?: unknown, count?: number): FakeRequest {
    return this.read('getAllKeys', query, false, count)
  }

  count(query?: unknown): FakeRequest {
    return this.read('count', query, false)
  }

  private read(kind: QueryKind, query: unknown, required: boolean, count?: number): FakeRequest {
    this.tx.assertActive()
    this.ensure()
    const range = toRange(query, required)
    const limit = toCount(count)
    const request = this.tx.enqueue({
      info: this.info(kind, query),
      write: false,
      stores: false,
      size: 0,
      run: () => runQuery(kind, this.source(), range, limit),
    })
    request.source = this
    return request
  }

  openCursor(query?: unknown, direction: CursorDirection = 'next'): FakeRequest {
    return openCursor(this, this.tx, () => this.source(), query, direction, false, this.info('openCursor'))
  }

  openKeyCursor(query?: unknown, direction: CursorDirection = 'next'): FakeRequest {
    return openCursor(this, this.tx, () => this.source(), query, direction, true, this.info('openKeyCursor'))
  }
}

const directions: CursorDirection[] = ['next', 'nextunique', 'prev', 'prevunique']

function openCursor(
  owner: FakeObjectStore | FakeIndex,
  tx: FakeTransaction,
  source: () => Source,
  query: unknown,
  direction: CursorDirection,
  keyOnly: boolean,
  info: Omit<RequestInfo, 'mode' | 'nth'>,
): FakeRequest {
  tx.assertActive()
  source()
  const range = toRange(query)
  if (!directions.includes(direction)) throw new TypeError(`The provided value '${String(direction)}' is not a valid enum value of type IDBCursorDirection.`)
  const request = new FakeRequest()
  request.source = owner
  const cursor = new FakeCursor(owner, tx, source, range, direction, keyOnly, request)
  tx.enqueue({ info, write: false, stores: false, size: 0, run: () => cursor.step(1, null) }, request)
  return request
}

class FakeCursor {
  readonly source: FakeObjectStore | FakeIndex
  readonly direction: CursorDirection
  readonly request: FakeRequest
  key: unknown = undefined
  primaryKey: unknown = undefined
  private recValue: unknown = undefined
  private readonly tx: FakeTransaction
  private readonly sourceOf: () => Source
  private readonly range: FakeKeyRange | null
  private readonly keyOnly: boolean
  private position: { key: unknown; pk: unknown } | null = null
  private gotValue = false

  constructor(
    owner: FakeObjectStore | FakeIndex,
    tx: FakeTransaction,
    source: () => Source,
    range: FakeKeyRange | null,
    direction: CursorDirection,
    keyOnly: boolean,
    request: FakeRequest,
  ) {
    this.source = owner
    this.tx = tx
    this.sourceOf = source
    this.range = range
    this.direction = direction
    this.keyOnly = keyOnly
    this.request = request
  }

  get value(): unknown {
    return this.keyOnly ? undefined : this.recValue
  }

  /** Moves `steps` entries along and returns the cursor, or null at the end. */
  step(steps: number, target: CursorTarget): FakeCursor | null {
    const source = this.sourceOf()
    let entry: unknown | null = null
    for (let taken = 0; taken < steps; taken += 1) {
      entry = seek(source, this.range, this.direction, this.position, taken === steps - 1 ? target : null)
      if (entry === null) break
      this.position = { key: source.key(entry), pk: source.pk(entry) }
    }
    if (entry === null) {
      this.gotValue = false
      return null
    }
    this.gotValue = true
    this.key = copy(source.key(entry))
    this.primaryKey = copy(source.pk(entry))
    this.recValue = this.keyOnly ? undefined : copy(source.rec(entry).value)
    return this
  }

  private info(op: RequestOp): Omit<RequestInfo, 'mode' | 'nth'> {
    const owner = this.source
    const isIndex = owner instanceof FakeIndex
    return {
      db: this.tx.connection.name,
      store: isIndex ? owner.objectStore.name : (owner as FakeObjectStore).name,
      index: isIndex ? owner.name : null,
      op,
      key: this.key,
    }
  }

  private move(op: RequestOp, steps: number, target: CursorTarget): void {
    this.gotValue = false
    this.request.setPending()
    this.tx.enqueue({ info: this.info(op), write: false, stores: false, size: 0, run: () => this.step(steps, target) }, this.request)
  }

  private assertReady(): void {
    this.tx.assertActive()
    if (!this.gotValue) throw dom('InvalidStateError', 'The cursor is being iterated or has iterated past its end.')
  }

  continue(key?: unknown): void {
    this.assertReady()
    if (key !== undefined) {
      assertKey(key)
      const order = compareKeys(key, this.key)
      const forward = this.direction === 'next' || this.direction === 'nextunique'
      if (forward ? order <= 0 : order >= 0) throw dom('DataError', 'The parameter is less than or equal to this cursor\'s position.')
    }
    this.move('continue', 1, key === undefined ? null : { key })
  }

  continuePrimaryKey(key: unknown, primaryKey: unknown): void {
    this.assertReady()
    if (!(this.source instanceof FakeIndex)) throw dom('InvalidAccessError', 'The cursor\'s source is not an index.')
    if (this.direction === 'nextunique' || this.direction === 'prevunique') throw dom('InvalidAccessError', 'The cursor\'s direction is unique.')
    assertKey(key)
    assertKey(primaryKey)
    const order = compareKeys(key, this.key) || compareKeys(primaryKey, this.primaryKey)
    const forward = this.direction === 'next'
    if (forward ? order <= 0 : order >= 0) throw dom('DataError', 'The parameters are not past the cursor\'s position.')
    this.move('continue', 1, { key, pk: primaryKey })
  }

  advance(count: number): void {
    this.assertReady()
    if (!Number.isInteger(count) || count <= 0) throw new TypeError('A count of zero is not allowed.')
    this.move('advance', count, null)
  }

  update(value: unknown): FakeRequest {
    this.tx.assertWritable()
    if (!this.gotValue) throw dom('InvalidStateError', 'The cursor is being iterated or has iterated past its end.')
    if (this.keyOnly) throw dom('InvalidStateError', 'The cursor is a key cursor.')
    const storeName = this.source instanceof FakeIndex ? this.source.objectStore.name : (this.source as FakeObjectStore).name
    const state = this.tx.state(storeName)
    const clone = copy(value)
    if (state.keyPath !== null) {
      const found = evaluateKeyPath(clone, state.keyPath)
      if (!found.found || !isValidKey(found.value) || compareKeys(found.value, this.primaryKey) !== 0) {
        throw dom('DataError', 'The key path of the new value does not match the cursor\'s primary key.')
      }
    }
    const primaryKey = copy(this.primaryKey)
    const request = this.tx.enqueue({
      info: this.info('update'),
      write: true,
      stores: true,
      size: this.tx.connection.fake.measure(clone) + this.tx.connection.fake.measure(primaryKey),
      run: () => storeRecord(this.tx, storeName, clone, state.keyPath === null ? primaryKey : undefined, true),
    })
    request.source = this
    return request
  }

  delete(): FakeRequest {
    this.tx.assertWritable()
    if (!this.gotValue) throw dom('InvalidStateError', 'The cursor is being iterated or has iterated past its end.')
    if (this.keyOnly) throw dom('InvalidStateError', 'The cursor is a key cursor.')
    const storeName = this.source instanceof FakeIndex ? this.source.objectStore.name : (this.source as FakeObjectStore).name
    const primaryKey = copy(this.primaryKey)
    const request = this.tx.enqueue({
      info: this.info('cursorDelete'),
      write: true,
      stores: false,
      size: 0,
      run: () => {
        const state = this.tx.writable(storeName)
        const [from, to] = sliceRange(storeSource(state), FakeKeyRange.only(primaryKey))
        state.remove(from, to)
        return undefined
      },
    })
    request.source = this
    return request
  }
}

// ---------------------------------------------------------------------------------------------
// The factory

class FakeFactory {
  private readonly fake: FakeIdb

  constructor(fake: FakeIdb) {
    this.fake = fake
  }

  open(name: string, version?: number): FakeOpenRequest {
    if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > Number.MAX_SAFE_INTEGER)) {
      throw new TypeError('The version provided must be a positive integer.')
    }
    const request = new FakeOpenRequest()
    const fake = this.fake
    request.epoch = fake.epoch
    const db = fake.dbState(String(name))
    fake.pendingOpens += 1
    db.queue = db.queue
      .then(() => nextTick())
      .then(() => fake.processOpen(request, db, version))
      .catch((error: unknown) => { fake.uncaught.push(error) })
      .finally(() => { fake.pendingOpens -= 1 })
    return request
  }

  deleteDatabase(name: string): FakeOpenRequest {
    const request = new FakeOpenRequest()
    const fake = this.fake
    request.epoch = fake.epoch
    const db = fake.dbState(String(name))
    fake.pendingOpens += 1
    db.queue = db.queue
      .then(() => nextTick())
      .then(() => fake.processDelete(request, db))
      .catch((error: unknown) => { fake.uncaught.push(error) })
      .finally(() => { fake.pendingOpens -= 1 })
    return request
  }

  databases(): Promise<Array<{ name: string; version: number }>> {
    return Promise.resolve(this.fake.databaseNames().map((name) => ({ name, version: this.fake.dbState(name).version })))
  }

  cmp(a: unknown, b: unknown): number {
    assertKey(a)
    assertKey(b)
    return compareKeys(a, b)
  }
}

// ---------------------------------------------------------------------------------------------
// The fake

export type StoreSpec = {
  name: string
  keyPath?: KeyPath | null
  autoIncrement?: boolean
  indexes?: Array<{ name: string; keyPath: KeyPath; unique?: boolean; multiEntry?: boolean }>
  /** Records to start with. With a key path the key is read from the value; otherwise give `key`. Stored by reference. */
  records?: Array<{ key?: unknown; value: unknown }>
}

export type DatabaseSpec = { name: string; version: number; stores: StoreSpec[] }

export type FakeIdbSnapshot = {
  databases: Array<{
    name: string
    version: number
    stores: Array<{
      name: string
      keyPath: KeyPath | null
      autoIncrement: boolean
      nextKey: number
      indexes: IndexDef[]
      records: Array<{ key: unknown; value: unknown }>
    }>
  }>
}

export type FakeIdbOptions = {
  snapshot?: FakeIdbSnapshot
  /** Size used for `maxValueBytes` and quota accounting. Default: `sizeOf`. */
  sizeOf?: (value: unknown) => number
}

/** A live, Map-like window on the committed contents of one object store (test inspection and seeding). */
export class StoreView {
  private readonly fake: FakeIdb
  private readonly dbName: string
  private readonly storeName: string

  constructor(fake: FakeIdb, dbName: string, storeName: string) {
    this.fake = fake
    this.dbName = dbName
    this.storeName = storeName
  }

  private get state(): StoreState {
    const state = this.fake.dbState(this.dbName).stores.get(this.storeName)
    if (!state) throw new Error(`fake-idb: no store ${this.dbName}/${this.storeName}`)
    return state
  }

  get size(): number {
    return this.state.records.length
  }

  has(key: unknown): boolean {
    return this.state.find(key).found
  }

  /** The stored value itself, not a copy. Two reads with no write between them give the same object. */
  get(key: unknown): unknown {
    const { at, found } = this.state.find(key)
    return found ? this.state.records[at].value : undefined
  }

  /** Writes straight into committed data, by reference, without a transaction. For seeding and damaging data. */
  set(key: unknown, value: unknown): this {
    const state = this.state
    state.put({ key, value, size: this.fake.measure(value) + this.fake.measure(key) })
    return this
  }

  delete(key: unknown): boolean {
    const state = this.state
    const { at, found } = state.find(key)
    if (found) state.remove(at, at + 1)
    return found
  }

  clear(): void {
    const state = this.state
    state.remove(0, state.records.length)
  }

  keys(): unknown[] {
    return this.state.records.map((rec) => rec.key)
  }

  values(): unknown[] {
    return this.state.records.map((rec) => rec.value)
  }

  entries(): Array<[unknown, unknown]> {
    return this.state.records.map((rec) => [rec.key, rec.value])
  }

  [Symbol.iterator](): Iterator<[unknown, unknown]> {
    return this.entries()[Symbol.iterator]()
  }
}

export class FakeIdb {
  /** Give this to the code under test as `indexedDB`. */
  readonly indexedDB: IDBFactory
  /** Give this to tests that need ranges. */
  readonly IDBKeyRange: typeof IDBKeyRange = FakeKeyRange as unknown as typeof IDBKeyRange

  // --- failure knobs

  /** `indexedDB.open` fails. A function picks databases by name. */
  failOpen: boolean | ((name: string) => boolean) = false
  /** A `get` of this key fails with an error. */
  failReadKey: string | null = null
  /** The next write request (put, add, delete, clear, cursor write) fails once with an error. */
  failNextWrite = false
  /** The next read-write transaction is aborted just before it would commit. */
  abortNextWrite = false
  /** A stored value (key included) above this many bytes is refused with `UnknownError`, as Chrome refuses 127 MiB. */
  maxValueBytes: number | null = null
  /** Chrome often refuses an oversized value in `put()` itself, with a synchronous `DataError`. */
  maxValueThrows = false
  /** Like a full disk: a transaction that stores data is refused with `QuotaExceededError`. Deletes still work. */
  quotaFull = false
  /** Total bytes the fake may hold across all databases. A transaction that leaves it over this fails with `QuotaExceededError`. */
  quotaBytes: number | null = null
  /**
   * Where quota failures show up. True (the default, and what Chrome does): every put succeeds and the
   * transaction aborts at commit with QuotaExceededError, leaving every store unchanged. False (Firefox
   * style): the put that crosses the limit fails with a request error.
   */
  quotaAtCommit = true
  /** Keep the bytes of deleted data counted in `usageBytes()` until `compact()`, as browsers do for a while. */
  deferReclaim = false
  garbageBytes = 0
  /** A crash also loses commits that were not `durability: 'strict'` since the last strict one. */
  crashDropsUnflushed = false

  // --- state and counters

  /** Calls to `db.transaction()`, any mode. */
  transactions = 0
  /** Read-write and version-change transactions that reached their commit point, across every database. */
  writeCommits = 0
  crashed = false
  /** Set by `createFakeBrowser`, which owns what a crash must take down besides the database. */
  browser = false
  /** Counts crashes. Requests made before a crash hear nothing afterwards. */
  epoch = 0
  /** Errors thrown by event handlers, which a browser would only log. A test can assert this stays empty. */
  uncaught: unknown[] = []
  pendingOpens = 0
  /** Counts down to a crash at a write commit. See `crashBeforeCommit`. */
  crashBefore: number | null = null
  crashAfter: number | null = null

  private readonly databases = new Map<string, DbState>()
  private readonly rules: ActiveRule[] = []
  private readonly commitRules: Array<{ rule: CommitRule; handle: { matches: number; fired: number } }> = []
  private readonly requestCounts = new Map<string, number>()
  private crashListeners: Array<() => void> = []
  private restartListeners: Array<() => void> = []
  private crashWaiters: Array<() => void> = []
  readonly measure: (value: unknown) => number

  constructor(options: FakeIdbOptions = {}) {
    this.measure = options.sizeOf ?? sizeOf
    this.indexedDB = new FakeFactory(this) as unknown as IDBFactory
    if (options.snapshot) this.restoreSnapshot(options.snapshot)
  }

  // --- seeding and inspection

  /** Creates (or replaces) a database as a previous build of the app would have left it. */
  defineDatabase(spec: DatabaseSpec): void {
    const db = this.dbState(spec.name)
    db.version = spec.version
    db.stores = new Map()
    for (const storeSpec of spec.stores) {
      const state = new StoreState(storeSpec.name, storeSpec.keyPath ?? null, Boolean(storeSpec.autoIncrement))
      for (const index of storeSpec.indexes ?? []) {
        state.indexes.set(index.name, { name: index.name, keyPath: index.keyPath, unique: Boolean(index.unique), multiEntry: Boolean(index.multiEntry) })
      }
      for (const record of storeSpec.records ?? []) {
        let key = record.key
        if (state.keyPath !== null) {
          const found = evaluateKeyPath(record.value, state.keyPath)
          if (!found.found) throw new Error(`fake-idb: record without key path value in ${spec.name}/${storeSpec.name}`)
          key = found.value
        }
        state.put({ key, value: record.value, size: this.measure(record.value) + this.measure(key) })
        if (state.autoIncrement && typeof key === 'number' && key >= state.nextKey) state.nextKey = Math.floor(key) + 1
      }
      db.stores.set(storeSpec.name, state)
    }
  }

  view(dbName: string, storeName: string): StoreView {
    return new StoreView(this, dbName, storeName)
  }

  /** Committed records of a store, in key order. Values are the stored objects, not copies. */
  peek(dbName: string, storeName: string): Array<{ key: unknown; value: unknown }> {
    return this.view(dbName, storeName).entries().map(([key, value]) => ({ key, value }))
  }

  databaseNames(): string[] {
    return [...this.databases.values()].filter((db) => db.version > 0).map((db) => db.name).sort()
  }

  version(dbName: string): number {
    return this.dbState(dbName).version
  }

  storeNames(dbName: string): string[] {
    return [...this.dbState(dbName).stores.keys()].sort()
  }

  /** Open connections to a database (all of them when no name is given). */
  connectionCount(dbName?: string): number {
    return [...this.databases.values()].filter((db) => dbName === undefined || db.name === dbName).reduce((sum, db) => sum + db.connections.size, 0)
  }

  /** Committed bytes in every database plus what running read-write transactions have staged (and deleted bytes not yet compacted). This is what `estimate()` reports as usage. */
  usageBytes(): number {
    let total = 0
    for (const db of this.databases.values()) {
      for (const state of db.stores.values()) total += state.bytes
      for (const tx of db.transactions) if (tx.started && !tx.aborted) total += tx.delta()
    }
    return total + this.garbageBytes
  }

  snapshot(): FakeIdbSnapshot {
    return {
      databases: [...this.databases.values()].filter((db) => db.version > 0).map((db) => ({
        name: db.name,
        version: db.version,
        stores: [...db.stores.values()].map((state) => ({
          name: state.name,
          keyPath: state.keyPath,
          autoIncrement: state.autoIncrement,
          nextKey: state.nextKey,
          indexes: [...state.indexes.values()],
          records: state.records.map((rec) => ({ key: copy(rec.key), value: copy(rec.value) })),
        })),
      })),
    }
  }

  private restoreSnapshot(snapshot: FakeIdbSnapshot): void {
    for (const db of snapshot.databases) {
      this.defineDatabase({
        name: db.name,
        version: db.version,
        stores: db.stores.map((store) => ({
          name: store.name,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes: store.indexes,
          records: store.records.map((record) => ({ key: record.key, value: copy(record.value) })),
        })),
      })
      for (const store of db.stores) this.dbState(db.name).stores.get(store.name)!.nextKey = store.nextKey
    }
  }

  /** Resolves once every transaction and open request has finished. Rejects if something is stuck (a blocked open). */
  async whenIdle({ allowUncaught = false } = {}): Promise<void> {
    for (let turn = 0; turn < 5_000; turn += 1) {
      await nextTick()
      const busy = this.pendingOpens > 0 || [...this.databases.values()].some((db) => db.transactions.length > 0)
      if (!busy) {
        if (!allowUncaught && this.uncaught.length > 0) {
          throw new Error(`fake-idb: ${this.uncaught.length} exception(s) escaped an event handler; first: ${String(this.uncaught[0])} (pass { allowUncaught: true } if expected)`, { cause: this.uncaught[0] })
        }
        return
      }
    }
    throw new Error('fake-idb: still busy after 5000 turns (a blocked open or a transaction that never ends?)')
  }

  /**
   * Waits for `promise` or for the crash, whichever comes first, so a test of a crash cannot hang on the dead
   * page's silence: `{ crashed: true }` once the page died (the promise is left pending, as the page's code
   * would be), else `{ crashed: false, value }`, or the rejection of `promise`. Pair it with a test timeout.
   */
  runUntilCrash<T>(promise: Promise<T>): Promise<{ crashed: true } | { crashed: false; value: T }> {
    promise.catch(() => undefined) // a page that died never reports what it failed with
    return Promise.race([
      this.whenCrashed().then(() => ({ crashed: true as const })),
      promise.then((value) => ({ crashed: false as const, value })),
    ])
  }

  private needBrowser(what: string): void {
    if (!this.browser) {
      throw new Error(`fake-idb: ${what} needs createFakeBrowser(): a crash also takes down localStorage and navigator.locks, which a bare createFakeIdb() does not own, so it would leave them alive after the page died.`)
    }
  }

  /** Resolves when the page crashes. After a crash the code under test hears nothing, so a test waits here instead of on it. */
  whenCrashed(): Promise<void> {
    if (this.crashed) return Promise.resolve()
    return new Promise((resolve) => this.crashWaiters.push(resolve))
  }

  /** Runs when the page crashes or restarts: how the browser fakes (localStorage, locks) follow along. */
  onCrash(listener: () => void): void {
    this.crashListeners.push(listener)
  }

  onRestart(listener: () => void): void {
    this.restartListeners.push(listener)
  }

  /** Forget bytes that deleted data still occupies. */
  compact(): void {
    this.garbageBytes = 0
  }

  // --- failure knobs that are methods

  /**
   * Power loss just before the nth write commit from now (counted across every database, version changes
   * included, read-only transactions not). That commit is lost, every running transaction aborts, and from
   * then on every call fails until `restart()`.
   */
  crashBeforeCommit(n: number): void {
    this.needBrowser('crashBeforeCommit()')
    this.crashBefore = n
  }

  /**
   * Power loss just after the nth write commit from now. The data is committed, but the page sees an abort
   * instead of `complete`, so it never learns that the write landed.
   */
  crashAfterCommit(n: number): void {
    this.needBrowser('crashAfterCommit()')
    this.crashAfter = n
  }

  /**
   * Called by a crash point (or directly by a test). Aborts every running transaction and closes every
   * connection, all without events: the page is gone and hears nothing more. New calls fail until `restart()`.
   */
  crash(): void {
    this.needBrowser('crash()')
    if (this.crashed) return
    this.crashed = true
    this.epoch += 1
    this.crashBefore = null
    this.crashAfter = null
    for (const db of this.databases.values()) {
      for (const tx of [...db.transactions]) tx.abortWith(crashError())
      for (const connection of [...db.connections]) {
        connection.closePending = true
        connection.closed = true
        db.connections.delete(connection)
      }
      db.connectionClosed()
      if (this.crashDropsUnflushed && db.flushed) {
        db.version = db.flushed.version
        db.stores = new Map(db.flushed.stores)
      }
    }
    for (const listener of this.crashListeners) listener()
    const waiters = this.crashWaiters
    this.crashWaiters = []
    for (const resolve of waiters) resolve()
  }

  /**
   * The app starts again on the same data, as a new process: the crash is over, connections are gone, and the
   * counters (`writeCommits`, `transactions`, request counts), `failOn` and `failCommit` rules and crash plans
   * start from zero. Stored data stays, and so do the plain knobs such as `quotaBytes` and `failOpen`.
   */
  restart(): void {
    this.crashed = false
    this.epoch += 1 // opens made while the page was dead never settle
    this.crashBefore = null
    this.crashAfter = null
    this.writeCommits = 0
    this.transactions = 0
    this.requestCounts.clear()
    this.rules.length = 0
    this.commitRules.length = 0
    for (const db of this.databases.values()) {
      for (const connection of [...db.connections]) {
        connection.closePending = true
        connection.closed = true
        db.connections.delete(connection)
      }
      db.connectionClosed()
      db.flushed = null
    }
    for (const listener of this.restartListeners) listener()
  }

  /** Safari closing connections after the page was in the background: aborts running transactions and fires `close`. */
  dropConnection(dbName?: string): number {
    let dropped = 0
    for (const db of this.databases.values()) {
      if (dbName !== undefined && db.name !== dbName) continue
      for (const connection of [...db.connections]) {
        connection.forceClose()
        dropped += 1
      }
    }
    return dropped
  }

  /** Another tab wants to upgrade: fires `versionchange` on live connections without changing anything. */
  sendVersionChange(dbName: string, newVersion: number | null = null): number {
    const db = this.dbState(dbName)
    let sent = 0
    for (const connection of [...db.connections]) {
      if (connection.closePending) continue
      sent += 1
      try {
        connection.dispatchEvent(new FakeEvent('versionchange', { oldVersion: db.version, newVersion }))
      } catch (error) {
        this.uncaught.push(error)
      }
    }
    return sent
  }

  /**
   * Makes matching requests fail. A rule object picks requests by db, store, index and op and fails the nth
   * (and the following `count - 1`); a function sees every request and returns an error name or an error to
   * fail it. The request gets a cancelable error event: unless a handler calls `preventDefault()` the
   * transaction aborts, as in a browser.
   */
  failOn(rule: FailRule | FailHook): FailHandle {
    const handle = { matches: 0, fired: 0 }
    const active: ActiveRule = { rule, handle }
    this.rules.push(active)
    return {
      remove: () => {
        const at = this.rules.indexOf(active)
        if (at >= 0) this.rules.splice(at, 1)
      },
      get matches() { return handle.matches },
      get fired() { return handle.fired },
    }
  }

  /**
   * Makes the commit of the nth matching write transaction fail with the given error: the transaction aborts,
   * its writes are dropped, and the page sees an `abort` event with `tx.error` set. Matches by database,
   * transaction mode and count, like `failOn`.
   */
  failCommit(rule: CommitRule = {}): FailHandle {
    const handle = { matches: 0, fired: 0 }
    const active = { rule, handle }
    this.commitRules.push(active)
    return {
      remove: () => {
        const at = this.commitRules.indexOf(active)
        if (at >= 0) this.commitRules.splice(at, 1)
      },
      get matches() { return handle.matches },
      get fired() { return handle.fired },
    }
  }

  // --- internals used by the classes above

  commitRuleFailure(tx: FakeTransaction): DOMException | Error | null {
    for (const { rule, handle } of this.commitRules) {
      if (rule.db !== undefined && rule.db !== tx.connection.name) continue
      if (rule.mode !== undefined && rule.mode !== tx.mode) continue
      handle.matches += 1
      const nth = rule.nth ?? 1
      const count = rule.count ?? 1
      if (handle.matches >= nth && handle.matches < nth + count) {
        handle.fired += 1
        const error = rule.error ?? 'UnknownError'
        return typeof error === 'string' ? dom(error, `Injected ${error} (failCommit)`) : error
      }
    }
    return null
  }

  dbState(name: string): DbState {
    let db = this.databases.get(name)
    if (!db) {
      db = new DbState(name)
      this.databases.set(name, db)
    }
    return db
  }

  countRequest(info: Omit<RequestInfo, 'mode' | 'nth'>): number {
    const key = `${info.db}/${info.store}/${info.op}`
    const next = (this.requestCounts.get(key) ?? 0) + 1
    this.requestCounts.set(key, next)
    return next
  }

  checkFailure(info: RequestInfo, op: Op): DOMException | Error | null {
    for (const { rule, handle } of this.rules) {
      if (typeof rule === 'function') {
        const outcome = rule(info)
        if (outcome) {
          handle.matches += 1
          handle.fired += 1
          return typeof outcome === 'string' ? dom(outcome, `Injected ${outcome} (failOn)`) : outcome
        }
        continue
      }
      const ops = rule.op === undefined ? null : Array.isArray(rule.op) ? rule.op : [rule.op]
      if (rule.db !== undefined && rule.db !== info.db) continue
      if (rule.store !== undefined && rule.store !== info.store) continue
      if (rule.index !== undefined && rule.index !== info.index) continue
      if (ops && !ops.includes(info.op)) continue
      handle.matches += 1
      const nth = rule.nth ?? 1
      const count = rule.count ?? 1
      if (handle.matches >= nth && handle.matches < nth + count) {
        handle.fired += 1
        const error = rule.error ?? 'UnknownError'
        return typeof error === 'string' ? dom(error, `Injected ${error} (failOn)`) : error
      }
    }
    if (op.write && this.failNextWrite) {
      this.failNextWrite = false
      return new Error('Write failed')
    }
    if (op.stores && this.quotaFull && !this.quotaAtCommit) return dom('QuotaExceededError', 'The quota has been exceeded.')
    if (op.stores && this.maxValueBytes !== null && op.size > this.maxValueBytes) {
      return dom('UnknownError', `The serialized keys and/or value are too large (size=${op.size} bytes, max=${this.maxValueBytes} bytes).`)
    }
    if (this.failReadKey !== null && (info.op === 'get' || info.op === 'getKey') && info.key === this.failReadKey) {
      return new Error(`Read failed: ${this.failReadKey}`)
    }
    return null
  }

  /** Throws QuotaExceededError when storing `extra` more bytes would pass `quotaBytes`. */
  assertRoom(extra: number): void {
    if (this.quotaBytes === null || this.quotaAtCommit || extra <= 0) return
    if (this.usageBytes() + extra > this.quotaBytes) throw dom('QuotaExceededError', 'The quota has been exceeded.')
  }

  /** Starts every transaction that is no longer waiting behind an earlier one. */
  pump(db: DbState): void {
    for (const tx of [...db.transactions]) {
      if (!tx.started && !tx.ended && !tx.isBlocked()) tx.begin()
    }
  }

  private shouldFailOpen(name: string): boolean {
    return typeof this.failOpen === 'function' ? this.failOpen(name) : this.failOpen
  }

  async processOpen(request: FakeOpenRequest, db: DbState, requested: number | undefined): Promise<void> {
    if (request.epoch !== this.epoch) return
    if (this.crashed) return // the page is gone: the request stays unsettled
    if (this.shouldFailOpen(db.name)) return this.failRequest(request, dom('UnknownError', 'Internal error opening backing store for indexedDB.open.'))
    const oldVersion = db.version
    const newVersion = requested ?? (oldVersion || 1)
    if (newVersion < oldVersion) {
      return this.failRequest(request, dom('VersionError', `The requested version (${newVersion}) is less than the existing version (${oldVersion}).`))
    }

    if (newVersion === oldVersion) {
      const connection = new FakeConnection(this, db, oldVersion)
      this.succeed(request, connection)
      return
    }

    await this.closeOthers(db, request, oldVersion, newVersion)
    if (request.epoch !== this.epoch) return
    if (this.crashed) return // the page is gone: the request stays unsettled

    const connection = new FakeConnection(this, db, newVersion)
    const tx = new FakeTransaction(connection, 'versionchange', null, 'default')
    tx.newVersion = newVersion
    connection.upgrade = tx
    request.transaction = tx
    request.setOutcome(connection, null)
    try {
      request.dispatchEvent(new FakeEvent('upgradeneeded', { oldVersion, newVersion }))
    } catch (error) {
      this.uncaught.push(error)
      tx.abortWith(dom('AbortError', 'An exception was thrown in an upgradeneeded handler.'))
    }
    await tx.done
    if (request.epoch !== this.epoch) return
    request.transaction = null
    if (tx.aborted) {
      connection.closePending = true
      connection.closed = true
      db.connections.delete(connection)
      db.connectionClosed()
      // Whatever the reason, the open request reports an AbortError; the cause is only visible on the upgrade transaction's own abort event.
      return this.failRequest(request, dom('AbortError', 'The upgrade transaction was aborted.'))
    }
    connection.upgrade = null
    if (connection.closePending) {
      connection.close()
      return this.failRequest(request, dom('AbortError', 'The connection was closed during the upgrade.'))
    }
    this.succeed(request, connection)
  }

  async processDelete(request: FakeOpenRequest, db: DbState): Promise<void> {
    if (request.epoch !== this.epoch) return
    if (this.crashed) return // the page is gone: the request stays unsettled
    const oldVersion = db.version
    await this.closeOthers(db, request, oldVersion, null)
    if (request.epoch !== this.epoch) return
    if (this.crashed) return // the page is gone: the request stays unsettled
    db.version = 0
    db.stores = new Map()
    request.setOutcome(undefined, null)
    try {
      request.dispatchEvent(new FakeEvent('success', { oldVersion, newVersion: null }))
    } catch (error) {
      this.uncaught.push(error)
    }
  }

  private async closeOthers(db: DbState, request: FakeOpenRequest, oldVersion: number, newVersion: number | null): Promise<void> {
    for (const connection of [...db.connections]) {
      if (connection.closePending) continue
      try {
        connection.dispatchEvent(new FakeEvent('versionchange', { oldVersion, newVersion }))
      } catch (error) {
        this.uncaught.push(error)
      }
    }
    if ([...db.connections].some((connection) => !connection.closePending)) {
      try {
        request.dispatchEvent(new FakeEvent('blocked', { oldVersion, newVersion }))
      } catch (error) {
        this.uncaught.push(error)
      }
    }
    await db.untilNoConnections()
  }

  private succeed(request: FakeOpenRequest, connection: FakeConnection): void {
    request.setOutcome(connection, null)
    try {
      request.dispatchEvent(new FakeEvent('success'))
    } catch (error) {
      this.uncaught.push(error)
    }
  }

  private failRequest(request: FakeOpenRequest, error: DOMException): void {
    request.setOutcome(undefined, error)
    try {
      request.dispatchEvent(new FakeEvent('error', { bubbles: true, cancelable: true }))
    } catch (thrown) {
      this.uncaught.push(thrown)
    }
  }
}

export function createFakeIdb(options: FakeIdbOptions = {}): FakeIdb {
  return new FakeIdb(options)
}

/**
 * Everything the page owns, so that a crash takes it all with it: the fake IndexedDB, `localStorage` and
 * `navigator.locks`. On a crash, later `localStorage` writes are dropped and held or waiting locks stay pending forever; on
 * `restart()` there are fresh locks with no holders, and `localStorage` holds what it held when the page died.
 * `estimate()` reports the fake database's byte count against `quotaBytes` (when set).
 */
export function createFakeBrowser(options: { locks?: boolean; estimate?: boolean; localStorage?: Record<string, string> } = {}) {
  const idb = createFakeIdb()
  idb.browser = true
  const navigator = createFakeNavigator({ ...options, usage: () => idb.usageBytes(), quota: () => idb.quotaBytes })
  const localStorage = new FakeLocalStorage(options.localStorage)
  idb.onCrash(() => {
    localStorage.crash()
    navigator.parts.locks.crash()
  })
  idb.onRestart(() => {
    localStorage.restart()
    const fresh = new FakeLocks()
    navigator.parts.locks = fresh
    if (navigator.locks) navigator.locks = fresh
  })
  return {
    idb,
    navigator,
    localStorage,
    storage: navigator.parts.storage as FakeStorageManager,
    get locks(): FakeLocks { return navigator.parts.locks },
    restart: () => idb.restart(),
  }
}
