import { createHash } from 'node:crypto'

// Test doubles for the browser pieces that sit next to IndexedDB: `navigator.locks`,
// `navigator.storage.estimate()` and `localStorage`. They live apart from fake-idb.ts so a test can
// have any one of them absent or failing on its own (docs/19, 5.1: "locks absent and present;
// estimate absent; quota and usage numbers; setItem throwing").
//
// Like the IndexedDB fake, none of these are installed globally unless a test asks for it.
//
// Everything here answers in a later task, never in a microtask, like the real thing: code that awaits
// `estimate()` or a lock inside an IndexedDB transaction finds the transaction inactive here, as in Chrome.

/** Runs `run` in a later task. */
function macrotask(run: () => void): void {
  setImmediate(run)
}

function inLaterTask<T>(produce: () => T): Promise<T> {
  return new Promise((resolve, reject) => {
    macrotask(() => {
      try {
        resolve(produce())
      } catch (error) {
        reject(error)
      }
    })
  })
}

// ---------------------------------------------------------------------------------------------
// navigator.locks

export type FakeLockMode = 'exclusive' | 'shared'

export type FakeLockOptions = {
  mode?: FakeLockMode
  ifAvailable?: boolean
  steal?: boolean
  signal?: AbortSignal
}

export type FakeLockInfo = { name: string; mode: FakeLockMode; clientId: string }

type HeldLock = {
  name: string
  mode: FakeLockMode
  /** Rejects the request promise of a lock that was stolen. */
  steal: () => void
  release: () => void
}

type WaitingLock = {
  name: string
  mode: FakeLockMode
  grant: () => void
  cancel: (reason: unknown) => void
}

/**
 * The Web Locks API, in one page. Exclusive and shared modes, `ifAvailable`, `steal`, abort signals
 * and `query()`. A request waits behind every earlier request for the same name, as in browsers.
 * Callbacks run in a microtask after the grant.
 */
export class FakeLocks {
  private held: HeldLock[] = []
  private dead = false
  private waiting: WaitingLock[] = []
  /** How many locks have ever been granted. Handy for "took the lock exactly once" assertions. */
  grants = 0

  request<T>(name: string, callback: (lock: { name: string; mode: FakeLockMode } | null) => Promise<T> | T): Promise<T>
  request<T>(name: string, options: FakeLockOptions, callback: (lock: { name: string; mode: FakeLockMode } | null) => Promise<T> | T): Promise<T>
  request(name: string, a: unknown, b?: unknown): Promise<unknown> {
    const options = (typeof a === 'function' ? {} : a ?? {}) as FakeLockOptions
    const callback = (typeof a === 'function' ? a : b) as (lock: { name: string; mode: FakeLockMode } | null) => unknown
    const mode = options.mode ?? 'exclusive'
    return new Promise<unknown>((resolve, reject) => {
      if (typeof callback !== 'function') {
        reject(new TypeError('The callback provided as parameter 2 is not a function.'))
        return
      }
      if (name.startsWith('-')) {
        reject(new DOMException("Names cannot start with '-'.", 'NotSupportedError'))
        return
      }
      if (options.steal && options.ifAvailable) {
        reject(new DOMException("The 'steal' and 'ifAvailable' options cannot be used together.", 'NotSupportedError'))
        return
      }
      if (options.steal && mode !== 'exclusive') {
        reject(new DOMException("The 'steal' option may only be used with 'exclusive' locks.", 'NotSupportedError'))
        return
      }
      const signal = options.signal
      if (signal && (options.steal || options.ifAvailable)) {
        reject(new DOMException("The 'signal' option cannot be used with 'steal' or 'ifAvailable'.", 'NotSupportedError'))
        return
      }
      if (signal?.aborted) {
        reject(signal.reason)
        return
      }
      if (this.dead) {
        reject(new DOMException('The page is gone.', 'AbortError'))
        return
      }

      const broken = () => reject(new DOMException("Lock broken by another request with the 'steal' option.", 'AbortError'))
      const run = async (lock: { name: string; mode: FakeLockMode } | null, release: () => void) => {
        try {
          resolve(await callback(lock))
        } catch (error) {
          reject(error)
        } finally {
          release()
        }
      }

      if (options.ifAvailable && !this.grantable(name, mode)) {
        // The callback hears "not available" in a later task, after request() has returned.
        macrotask(() => void run(null, () => {}))
        return
      }

      if (options.steal) {
        for (const lock of this.held.filter((entry) => entry.name === name)) lock.steal()
        this.held = this.held.filter((entry) => entry.name !== name)
        this.grantNow(name, mode, run, broken)
        return
      }

      if (this.grantable(name, mode)) {
        this.grantNow(name, mode, run, broken)
        return
      }

      const waiting: WaitingLock = {
        name,
        mode,
        grant: () => {
          signal?.removeEventListener('abort', onAbort)
          this.grantNow(name, mode, run, broken)
        },
        cancel: reject,
      }
      const onAbort = () => {
        this.waiting = this.waiting.filter((entry) => entry !== waiting)
        reject(signal?.reason)
        this.drain()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.waiting.push(waiting)
    })
  }

  /** The page crashed: every lock is gone, held ones as if stolen, waiting requests rejected, new ones refused. */
  crash(): void {
    this.dead = true
    const held = this.held
    const waiting = this.waiting
    this.held = []
    this.waiting = []
    for (const lock of held) lock.steal()
    for (const entry of waiting) entry.cancel(new DOMException('The page is gone.', 'AbortError'))
  }

  query(): Promise<{ held: FakeLockInfo[]; pending: FakeLockInfo[] }> {
    const info = (entry: { name: string; mode: FakeLockMode }): FakeLockInfo => ({ name: entry.name, mode: entry.mode, clientId: 'fake-client' })
    return inLaterTask(() => ({ held: this.held.map(info), pending: this.waiting.map(info) }))
  }

  /** Names of the locks held right now. */
  heldNames(): string[] {
    return this.held.map(({ name }) => name)
  }

  private grantable(name: string, mode: FakeLockMode): boolean {
    if (this.waiting.some((entry) => entry.name === name)) return false
    const holders = this.held.filter((entry) => entry.name === name)
    return mode === 'shared' ? holders.every((entry) => entry.mode === 'shared') : holders.length === 0
  }

  private grantNow(
    name: string,
    mode: FakeLockMode,
    run: (lock: { name: string; mode: FakeLockMode } | null, release: () => void) => Promise<void>,
    onSteal: () => void,
  ) {
    this.grants += 1
    const held: HeldLock = {
      name,
      mode,
      steal: onSteal,
      release: () => {
        this.held = this.held.filter((entry) => entry !== held)
        this.drain()
      },
    }
    this.held.push(held)
    macrotask(() => void run({ name, mode }, held.release))
  }

  private drain() {
    let progressed = true
    while (progressed) {
      progressed = false
      for (const entry of this.waiting) {
        // Only the earliest waiting request for a name may be granted, and shared ones can follow it.
        const earlier = this.waiting.slice(0, this.waiting.indexOf(entry)).some((other) => other.name === entry.name && !(other.mode === 'shared' && entry.mode === 'shared'))
        if (earlier) continue
        const holders = this.held.filter((lock) => lock.name === entry.name)
        const free = entry.mode === 'shared' ? holders.every((lock) => lock.mode === 'shared') : holders.length === 0
        if (!free) continue
        this.waiting = this.waiting.filter((other) => other !== entry)
        entry.grant()
        progressed = true
        break
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// navigator.storage

export type FakeEstimate = { usage: number; quota: number }

/**
 * `navigator.storage`. `estimate()` reports `usageOffset` plus whatever `usage()` says (the IndexedDB
 * fake's byte count, when wired in), against `quota`. Set `failing` to make it reject.
 */
export class FakeStorageManager {
  quota = 10 * 1024 * 1024 * 1024
  /** When it returns a number, that is the quota (so `estimate()` follows the fake database's `quotaBytes`). */
  followQuota: () => number | null = () => null
  /** Report this usage instead of the live number, like a browser whose estimate lags behind the writes. */
  frozenUsage: number | null = null
  /** Bytes of usage that did not come from the fake database (caches, the platform's own files). */
  usageOffset = 0
  failing = false
  persistGranted = false
  /** When set, `estimate()` returns this verbatim: for odd shapes such as missing fields. */
  override: Partial<FakeEstimate> | null = null
  estimateCalls = 0
  private readonly usage: () => number

  constructor(usage: () => number = () => 0) {
    this.usage = usage
  }

  /** From now on `estimate()` reports today's usage however much is written or deleted. `thaw()` ends it. */
  freeze(): void {
    this.frozenUsage = this.usageOffset + this.usage()
  }

  thaw(): void {
    this.frozenUsage = null
  }

  estimate = (): Promise<FakeEstimate> => {
    this.estimateCalls += 1
    return inLaterTask(() => {
      if (this.failing) throw new DOMException('The estimate could not be read.', 'UnknownError')
      return {
        usage: this.frozenUsage ?? this.usageOffset + this.usage(),
        quota: this.followQuota() ?? this.quota,
        ...this.override,
      }
    })
  }

  persist = (): Promise<boolean> => inLaterTask(() => this.persistGranted)
  persisted = (): Promise<boolean> => inLaterTask(() => this.persistGranted)
}

// ---------------------------------------------------------------------------------------------
// navigator

export type FakeNavigatorOptions = {
  /** Default true. False models iOS Safari 15.0 to 15.3 and some WebViews: `navigator.locks` is undefined. */
  locks?: boolean
  /** Default true. False models a platform with no `navigator.storage.estimate`. */
  estimate?: boolean
  /** Source of the usage number for `estimate()`, normally `() => fake.usageBytes()`. */
  usage?: () => number
  /** Source of the quota for `estimate()` when it has one, normally `() => fake.quotaBytes`. */
  quota?: () => number | null
}

export type FakeNavigator = {
  locks?: FakeLocks
  storage?: Partial<FakeStorageManager>
  /** Always present so a test can reach the parts even when the navigator hides them. */
  parts: { locks: FakeLocks; storage: FakeStorageManager }
}

export function createFakeNavigator(options: FakeNavigatorOptions = {}): FakeNavigator {
  const locks = new FakeLocks()
  const storage = new FakeStorageManager(options.usage)
  if (options.quota) storage.followQuota = options.quota
  const navigator: FakeNavigator = { parts: { locks, storage } }
  if (options.locks !== false) navigator.locks = locks
  navigator.storage = options.estimate === false
    ? { persist: storage.persist, persisted: storage.persisted }
    : storage
  return navigator
}

/** Replaces `globalThis.navigator` and returns the function that puts the old one back. */
export function installFakeNavigator(navigator: object): () => void {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  Object.defineProperty(globalThis, 'navigator', { configurable: true, enumerable: true, get: () => navigator })
  return () => {
    if (previous) Object.defineProperty(globalThis, 'navigator', previous)
    else delete (globalThis as { navigator?: unknown }).navigator
  }
}

// ---------------------------------------------------------------------------------------------
// localStorage

/**
 * A `Storage` that records every write. `failSetItem` makes `setItem` throw `QuotaExceededError`
 * (true for all keys, or a function that picks keys).
 */
export class FakeLocalStorage {
  readonly data: Map<string, string>
  readonly writes: string[] = []
  failSetItem: boolean | ((key: string) => boolean) = false
  failRemoveItem = false
  /** Writes made after a crash, which the page never got to persist. */
  readonly dropped: string[] = []
  private dead = false

  constructor(initial: Record<string, string> = {}) {
    this.data = new Map(Object.entries(initial))
  }

  get length(): number {
    return this.data.size
  }

  // Arrow properties, so a test can take `storage.setItem` out, wrap it and put a replacement back.
  key = (index: number): string | null => [...this.data.keys()][index] ?? null

  getItem = (key: string): string | null => this.data.get(key) ?? null

  setItem = (key: string, value: string): void => {
    if (this.dead) {
      this.dropped.push(`set ${key}`)
      return
    }
    const fails = typeof this.failSetItem === 'function' ? this.failSetItem(key) : this.failSetItem
    if (fails) throw new DOMException(`Failed to execute 'setItem' on 'Storage': Setting the value of '${key}' exceeded the quota.`, 'QuotaExceededError')
    this.writes.push(`set ${key}`)
    this.data.set(key, String(value))
  }

  removeItem = (key: string): void => {
    if (this.dead) {
      this.dropped.push(`remove ${key}`)
      return
    }
    if (this.failRemoveItem) throw new DOMException('Storage is unavailable.', 'SecurityError')
    this.writes.push(`remove ${key}`)
    this.data.delete(key)
  }

  /** The page crashed: nothing it writes from here on reaches the disk. What was stored before stays. */
  crash(): void {
    this.dead = true
  }

  /** The page starts again and sees what had been stored before the crash. */
  restart(): void {
    this.dead = false
  }

  clear = (): void => {
    if (this.dead) {
      this.dropped.push('clear')
      return
    }
    this.writes.push('clear')
    this.data.clear()
  }
}

// ---------------------------------------------------------------------------------------------
// Node's async APIs, made to settle the way a browser's do

/**
 * Two promises that settle in a different kind of turn in Node than in Chrome, which matters for an
 * IndexedDB transaction (it stays usable only through microtasks):
 *  - `blob.arrayBuffer()` and `blob.text()` settle in a later task in Chrome, but Node settles them within
 *    the same turn, so code that awaits a Blob read inside a transaction would pass in tests and break in
 *    Chrome.
 *  - `crypto.subtle.digest()` keeps a Chrome transaction alive, but Node answers from its thread pool in a
 *    later task, so code that hashes inside a transaction would fail in tests and work in Chrome.
 * This patches both, until the returned function is called. The conformance suite runs with it installed.
 */
export function installBrowserLikeAsync(): () => void {
  const blobProto = Blob.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
  const originals = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  for (const method of ['arrayBuffer', 'text', 'bytes'] as const) {
    const original = blobProto[method]
    if (typeof original !== 'function') continue
    originals.set(method, original)
    blobProto[method] = function (this: Blob, ...args: unknown[]) {
      return inLaterTask(() => undefined).then(() => original.apply(this, args))
    }
  }

  const subtle = globalThis.crypto?.subtle
  const originalDigest = subtle?.digest
  if (subtle && originalDigest) {
    const algorithms: Record<string, string> = { 'SHA-1': 'sha1', 'SHA-256': 'sha256', 'SHA-384': 'sha384', 'SHA-512': 'sha512' }
    subtle.digest = ((algorithm: AlgorithmIdentifier, data: BufferSource) => {
      const name = algorithms[(typeof algorithm === 'string' ? algorithm : algorithm.name).toUpperCase()]
      if (!name) return originalDigest.call(subtle, algorithm, data)
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      const hash = createHash(name).update(bytes).digest()
      return Promise.resolve(hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength))
    }) as typeof subtle.digest
  }

  return () => {
    for (const [method, original] of originals) blobProto[method] = original
    if (subtle && originalDigest) subtle.digest = originalDigest
  }
}
