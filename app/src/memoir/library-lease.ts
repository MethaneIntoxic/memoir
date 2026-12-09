import { idbRequest, LibraryOpenError, STORE_META, withLibraryLock } from './library-store.ts'
import type { LibraryLease, LibraryStore, LockRequester } from './library-store.ts'

/**
 * Phase 4c of docs/19 (storage that grows), 3.5 "Lease (no Web Locks)": the exclusion a migration or an import run uses
 * when `navigator.locks` is missing (iOS Safari 15.0 to 15.3, some WebViews, possibly `file://` in the packaged desktop
 * app). Where the Web Lock exists nothing here is used; `selectExclusion` is the one place that decides.
 *
 * `meta['lease'] = { holder, token, until }`.
 *
 *  - **Taking it** is a compare-and-set in one `readwrite` transaction of `memoir.library`: the record is read, and the run
 *    may take it when there is none, when it is released (`until: 0`), expired or not a lease at all, or when it is this
 *    run's own. The new record has a `token` one higher than any that was there. A live lease of another holder is
 *    refused (`LibraryLeaseBusyError`).
 *  - **Fencing** is `fence(tx, step)`, called inside every transaction a run writes `memoir.library` with: it reads the
 *    lease in that same transaction and throws `LibraryLeaseLostError` unless it is still this run's (same holder and
 *    token). So a run that stalled (a backgrounded tab) and was taken over from cannot write after the takeover. It
 *    does not ask whether `until` has passed: nobody took over, so nothing was lost, and the clock of a device that
 *    changed its time must not stop a run that is still the holder.
 *  - **Renewal** is the same call: a fence that passes pushes `until` to 2 minutes ahead, in the same transaction, so a
 *    run is kept alive by the batches and steps it makes and costs no extra commit.
 *  - **Release** is one more small transaction at the end of the run. It keeps the record (`until: 0`) and never
 *    deletes it: the token only goes up, so a stale run can never meet a token that looks like its own. A crash leaves
 *    the lease where it was; it expires, and the next run takes it over.
 *
 * **The clock.** The lease is compared with the device clock, which all the tabs of a profile share. A lease is only ever
 * written with `until` at most `LEASE_MS` ahead of the writer's clock, so one that is further ahead than
 * `LEASE_MAX_AHEAD_MS` can only come from a clock that has been set back since (or from damage) and counts as
 * expired: a lease must not lock a library for a day because the clock moved. A clock that moves forward makes a live
 * lease look expired early; the takeover that follows is safe, because the old holder is fenced at its next
 * transaction. Fencing, not the clock, is what keeps two runs from writing.
 *
 * **Not reentrant**, like the Web Lock (3.1). `run` queues behind another `run` of the same page (as the Web Lock does),
 * so an operation that is called from inside another one waits for it for ever: the lock-held forms (`onCommitted`,
 * and the migration's `onProgress`) are the way in, and they use the lease the run already holds, because every module
 * of a page that is built over one `LibraryStore` shares one lease (`libraryLeaseFor`).
 *
 * **What it does not cover.** Ordinary saves, restore and Delete all take no lease (they take the Web Lock where there
 * is one and nothing where there is none), and neither does the old layout: see "As built (4c)" in docs/19 for how they
 * are ordered against a run.
 */

/** The key in `meta`. */
export const LEASE_KEY = 'lease'
/** A lease runs for 2 minutes from its last renewal (3.5). */
export const LEASE_MS = 2 * 60 * 1000
/**
 * A lease whose `until` is more than this far ahead of the clock is treated as expired. An honest one is at most
 * `LEASE_MS` ahead; the rest is room for a clock that was adjusted a little.
 */
export const LEASE_MAX_AHEAD_MS = LEASE_MS + 30 * 1000

/** Another holder has a live lease. The run did not start, or (inside a transaction) must not go on. */
export class LibraryLeaseBusyError extends Error {
  readonly holder: string
  readonly until: number

  constructor(holder: string, until: number) {
    super('Another run holds the library lease.')
    this.name = 'LibraryLeaseBusyError'
    this.holder = holder
    this.until = until
  }
}

/** The lease is not this run's any more (another run took it over), or this run never held it. Nothing may be written. */
export class LibraryLeaseLostError extends Error {
  readonly reason: 'taken-over' | 'not-held'

  constructor(reason: 'taken-over' | 'not-held') {
    super(reason === 'taken-over' ? 'Another run took over the library lease.' : 'This run does not hold the library lease.')
    this.name = 'LibraryLeaseLostError'
    this.reason = reason
  }
}

/** Either error of a lease: what a module turns into `superseded`. */
export function isLeaseError(error: unknown): error is LibraryLeaseBusyError | LibraryLeaseLostError {
  return error instanceof LibraryLeaseBusyError || error instanceof LibraryLeaseLostError
}

export type LibraryLeaseOptions = {
  store: LibraryStore
  /** The device clock in milliseconds. Default `Date.now`. A test moves it to expire a lease. */
  now?: () => number
  /** The id of a run (its `holder`). Default a random UUID. */
  createId?: () => string
  /** How long a lease runs from its last renewal. Default `LEASE_MS`. */
  ttlMs?: number
}

export type LeaseControl = {
  /**
   * Runs `run` as the holder of the lease: waits behind another `run` of this page, takes the lease, runs, releases it.
   * Rejects with `LibraryLeaseBusyError`, without running anything, when another holder has a live lease. A failure to
   * take it for any other reason (the library is not set up yet, a Delete all is pending, a newer format) does not stop
   * `run`: those are what the run's own gates report, and the fence takes the lease in the first transaction that
   * writes. `run` is never given a second lease; calling `run` from inside `run` waits for itself (not reentrant).
   */
  run<T>(run: () => Promise<T> | T, options?: { signal?: AbortSignal }): Promise<T>
  /**
   * Call inside a write transaction of `memoir.library`, before anything is written. Passes (and renews the lease) when
   * the lease is this run's. A run that has not taken it yet takes it here, in this transaction. Throws
   * `LibraryLeaseLostError` when another run took it over, and `LibraryLeaseBusyError` when another run holds it; the
   * transaction aborts. Outside a `run` it throws `LibraryLeaseLostError('not-held')`.
   */
  fence(tx: IDBTransaction, step?: string): Promise<void>
  /** The lease this page's current run holds, or null. For tests and the status page. */
  held(): { holder: string; token: number } | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A stored lease as a value, or null for anything that is not one (missing, a wrong shape, a number that is not finite). */
export function readLease(value: unknown): LibraryLease | null {
  if (!isRecord(value)) return null
  const { holder, token, until } = value
  if (typeof holder !== 'string' || typeof token !== 'number' || typeof until !== 'number') return null
  if (!Number.isFinite(token) || !Number.isFinite(until)) return null
  return { holder, token, until }
}

/** The token a new lease must beat: the stored one when it is a number (a lease that is damaged otherwise still counts), else 0. */
function tokenOf(value: unknown): number {
  return isRecord(value) && typeof value.token === 'number' && Number.isFinite(value.token) ? value.token : 0
}

/** True while the lease can be held by someone: not released, not expired, and not further ahead than a lease can be. */
export function leaseIsLive(lease: LibraryLease, at: number): boolean {
  return lease.until > at && lease.until <= at + LEASE_MAX_AHEAD_MS
}

function randomId(): string {
  const crypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

type Session = { holder: string; token: number | null }

export function createLibraryLease(options: LibraryLeaseOptions): LeaseControl {
  const { store } = options
  const clock = options.now ?? (() => Date.now())
  const makeId = options.createId ?? randomId
  const ttl = options.ttlMs ?? LEASE_MS

  /** The run in progress on this page (there is at most one: `run` queues). */
  let current: Session | null = null
  /** The end of the queue: resolves when the last queued run has finished. */
  let tail: Promise<void> = Promise.resolve()

  /** The compare-and-set. Reads the record in `tx` and either takes it for `session` or says why not. */
  async function claim(tx: IDBTransaction, session: Session): Promise<void> {
    const metas = tx.objectStore(STORE_META)
    const stored: unknown = await idbRequest(metas.get(LEASE_KEY))
    const at = clock()
    const lease = readLease(stored)
    if (lease && leaseIsLive(lease, at) && lease.holder !== session.holder) throw new LibraryLeaseBusyError(lease.holder, lease.until)
    const token = tokenOf(stored) + 1
    metas.put({ holder: session.holder, token, until: at + ttl } satisfies LibraryLease, LEASE_KEY)
    session.token = token
  }

  /** The fence of a run that holds the lease: still ours, and renewed. */
  async function renew(tx: IDBTransaction, session: Session): Promise<void> {
    const metas = tx.objectStore(STORE_META)
    const lease = readLease(await idbRequest(metas.get(LEASE_KEY)))
    if (!lease || lease.holder !== session.holder || lease.token !== session.token) throw new LibraryLeaseLostError('taken-over')
    // Released (`until: 0`): a straggler of a run that has finished must not bring the lease back to life.
    if (lease.until === 0) throw new LibraryLeaseLostError('not-held')
    metas.put({ holder: lease.holder, token: lease.token, until: clock() + ttl } satisfies LibraryLease, LEASE_KEY)
  }

  /** Takes the lease before the run reads anything, so two runs that start together are told apart at once. */
  async function acquire(session: Session): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const handle = await store.open()
        await handle.write([STORE_META], (tx) => claim(tx, session))
        return
      } catch (error) {
        if (error instanceof LibraryLeaseBusyError) throw error
        // A connection the browser dropped without saying: the run's own steps reopen it, and so does the second try.
        if (attempt === 0 && error instanceof LibraryOpenError && error.reason === 'closed') {
          store.close()
          continue
        }
        // Anything else (no library record yet, a Delete all pending, a newer format, no IndexedDB, a failed
        // transaction) is for the run's gates to report; the first fence of a write takes the lease then.
        return
      }
    }
  }

  async function release(session: Session): Promise<void> {
    if (session.token === null) return
    const token = session.token
    const handle = await store.open()
    // `clearing`: a Delete all that began while the run was going refuses every other write, and the lease must still be
    // let go (a write of this one small record adds nothing the Delete all would have to remove).
    await handle.write([STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const lease = readLease(await idbRequest(metas.get(LEASE_KEY)))
      // Only our own record: one that another run took over is theirs.
      if (lease && lease.holder === session.holder && lease.token === token) {
        metas.put({ holder: lease.holder, token: lease.token, until: 0 } satisfies LibraryLease, LEASE_KEY)
      }
    }, { clearing: true })
  }

  /** Waits for `ahead`, or rejects with the signal's reason when it aborts first. */
  function waitFor(ahead: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (!signal) return ahead
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      ahead.then(
        () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        },
      )
    })
  }

  return {
    async run(run, { signal } = {}) {
      signal?.throwIfAborted()
      let open!: () => void
      const mine = new Promise<void>((resolve) => {
        open = resolve
      })
      const ahead = tail
      tail = ahead.then(() => mine)
      try {
        await waitFor(ahead, signal)
        signal?.throwIfAborted()
      } catch (error) {
        // Gave up while queued: the next one still waits for the run ahead (`tail` chains behind `ahead`).
        open()
        throw error
      }
      const session: Session = { holder: makeId(), token: null }
      current = session
      try {
        await acquire(session)
        return await run()
      } finally {
        // The run is over before the lease is let go: a fence that arrives from here on (a write of this run that was still
        // in flight) finds nothing held and fails, instead of renewing the lease that is being released.
        if (current === session) current = null
        try {
          await release(session)
        } catch {
          // The lease simply expires: a failed release must not hide the run's own outcome.
        }
        open()
      }
    },

    async fence(tx) {
      const session = current
      if (!session) throw new LibraryLeaseLostError('not-held')
      if (session.token === null) await claim(tx, session)
      else await renew(tx, session)
    },

    held() {
      return current && current.token !== null ? { holder: current.holder, token: current.token } : null
    },
  }
}

const shared = new WeakMap<object, LeaseControl>()

/**
 * The lease of a page: one per database, so the migration and the imports that a page builds over it share it, even over
 * two `LibraryStore` objects (the key is the store's IndexedDB factory, `store.database()`; a store without one is told
 * apart by its own identity). That is what lets the imports' `onCommitted` run under the migration's lease without
 * taking a lease of its own, and what makes two operations of one page queue instead of fighting. The lease itself is
 * made over the first store that asked, which is only ever used to open the database.
 */
export function libraryLeaseFor(store: LibraryStore): LeaseControl {
  const key = store.database?.() ?? store
  let found = shared.get(key)
  if (!found) {
    found = createLibraryLease({ store })
    shared.set(key, found)
  }
  return found
}

export type ExclusionOptions = {
  store: LibraryStore
  /** `navigator.locks` or a stand-in; `undefined` looks at the global one; `null` says the caller has excluded others already. */
  locks?: LockRequester | null
  /**
   * Used only when there is no lock manager: `undefined` is the page's lease (`libraryLeaseFor`), `null` is none, and an
   * instance is that lease (a test gives its own clock). With a lock manager it is ignored: the lock is used.
   */
  lease?: LeaseControl | null
}

export type Exclusion = { kind: 'locks' } | { kind: 'lease'; lease: LeaseControl } | { kind: 'none' }

/**
 * 3.1 and 3.5: the Web Lock when there is one, the lease only when there is not. `locks: null` is the caller that
 * already holds the exclusion (the imports' internal library, a test that drives one step) and gets neither.
 */
export function selectExclusion({ store, locks, lease }: ExclusionOptions): Exclusion {
  const manager = locks === undefined ? (typeof navigator === 'undefined' ? undefined : navigator.locks) : locks
  if (manager) return { kind: 'locks' }
  if (lease !== undefined) return lease === null ? { kind: 'none' } : { kind: 'lease', lease }
  // A `locks: null` that was passed on purpose is not a missing Web Lock.
  return locks === undefined ? { kind: 'lease', lease: libraryLeaseFor(store) } : { kind: 'none' }
}

/** Runs `run` under whichever exclusion was selected. Rejects with `LibraryLeaseBusyError` when the lease is held by another run. */
export function withExclusion<T>(exclusion: Exclusion, run: () => Promise<T> | T, { signal, locks }: { signal?: AbortSignal; locks?: LockRequester | null } = {}): Promise<T> {
  if (exclusion.kind === 'lease') return exclusion.lease.run(run, signal ? { signal } : {})
  return withLibraryLock(run, { ...(signal ? { signal } : {}), ...(locks !== undefined ? { locks } : {}) })
}
