// Phase 4c (docs/19 3.5 "Lease (no Web Locks)"): the lease itself, on the in-house fake IndexedDB. Taking it is a compare-and-set on
// `meta['lease']`, renewal pushes `until` two minutes ahead inside the transactions a run writes with, the fence aborts a run that was
// taken over from, and the whole thing is used only where `navigator.locks` is missing. What a migration and the imports do with it is
// tested in library-migrate.test.ts and library-imports.test.ts (including the crash sweeps with the lease).
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createFakeBrowser, installFakeNavigator } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { createFakeNavigator } from '../test-support/fake-navigator.ts'
import {
  createLibraryLease,
  isLeaseError,
  LEASE_KEY,
  LEASE_MAX_AHEAD_MS,
  LEASE_MS,
  leaseIsLive,
  LibraryLeaseBusyError,
  LibraryLeaseLostError,
  libraryLeaseFor,
  readLease,
  selectExclusion,
  withExclusion,
} from './library-lease.ts'
import type { LeaseControl } from './library-lease.ts'
import { createLibraryStore, LIBRARY_DB_NAME, newLibraryMeta, STORE_META } from './library-store.ts'
import type { LibraryStore } from './library-store.ts'

const T0 = Date.parse('2026-06-01T10:00:00.000Z')
let ms = T0
let seq = 0
let restoreNavigator: (() => void) | null = null

afterEach(() => {
  ms = T0
  restoreNavigator?.()
  restoreNavigator = null
})

type Lease = { holder: string; token: number; until: number }

function leaseOn(fake: FakeIdb): Lease | undefined {
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME)) return undefined
  return fake.view(LIBRARY_DB_NAME, STORE_META).get(LEASE_KEY) as Lease | undefined
}

/** A page: a connection to the shared fake database, and a lease with the test's clock. */
function page(fake: FakeIdb, options: { ttlMs?: number } = {}) {
  const store = createLibraryStore({ indexedDB: fake.indexedDB })
  const lease = createLibraryLease({ store, now: () => ms, createId: () => `run-${(seq += 1)}`, ...options })
  return { store, lease }
}

/** The library record, so `handle.write` (which needs one) accepts the lease's own transactions. */
async function claimed(store: LibraryStore): Promise<void> {
  const handle = await store.open()
  await handle.ensureMeta(() => newLibraryMeta({ origin: 'migrated', authoritative: false, now: new Date(T0).toISOString() }))
}

/** What a run does with the fence: one write transaction that asks it first. */
async function fencedWrite(store: LibraryStore, lease: LeaseControl, step = 'batch'): Promise<void> {
  const handle = await store.open()
  await handle.write([STORE_META], async (tx) => {
    await lease.fence(tx, step)
  })
}

// ---------------------------------------------------------------------------------------------------
// Taking, renewing, releasing

test('a run takes the lease with token 1, the fence renews it two minutes ahead of the clock, and the end of the run releases it without deleting it', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  await one.lease.run(async () => {
    assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 1, until: T0 + LEASE_MS }, 'taken before the run began')
    assert.deepEqual(one.lease.held(), { holder: 'run-' + seq, token: 1 })
    ms += 90_000
    await fencedWrite(one.store, one.lease)
    assert.equal(leaseOn(browser.idb)?.until, T0 + 90_000 + LEASE_MS, 'renewed from the clock at the fence, not from the first claim')
    assert.equal(leaseOn(browser.idb)?.token, 1, 'renewal keeps the token')
  })
  assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 1, until: 0 }, 'released: the record stays, so the token never starts over')
  assert.equal(one.lease.held(), null)
})

test('the next run takes a released lease with the next token, whoever held it before', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  const two = page(browser.idb)
  await claimed(one.store)
  await one.lease.run(async () => undefined)
  await two.lease.run(async () => undefined)
  await one.lease.run(async () => undefined)
  assert.equal(leaseOn(browser.idb)?.token, 3)
})

test('a library that does not exist yet: the run starts anyway and the first fence takes the lease inside its own transaction', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await one.lease.run(async () => {
    assert.equal(leaseOn(browser.idb), undefined, 'no library record, so the early claim was left to the run\'s own gates')
    await claimed(one.store)
    await fencedWrite(one.store, one.lease, 'start')
    assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 1, until: T0 + LEASE_MS })
  })
  assert.equal(leaseOn(browser.idb)?.until, 0)
})

test('a run that fails still releases the lease, and the failure is the run\'s own', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  await assert.rejects(one.lease.run(async () => { throw new Error('the run failed') }), /the run failed/)
  assert.equal(leaseOn(browser.idb)?.until, 0)
  assert.equal(one.lease.held(), null)
  // And the next run is not held up by it.
  assert.equal(await one.lease.run(() => 'next'), 'next')
})

test('the ttl is the lease\'s own: a shorter one expires sooner', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb, { ttlMs: 10_000 })
  await claimed(one.store)
  await one.lease.run(async () => {
    assert.equal(leaseOn(browser.idb)?.until, T0 + 10_000)
  })
})

// ---------------------------------------------------------------------------------------------------
// Two holders

test('a live lease of another holder is refused without running anything; an expired one is taken over with the next token', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  const two = page(browser.idb)
  await claimed(one.store)
  let ran = false
  await one.lease.run(async () => {
    await assert.rejects(two.lease.run(() => { ran = true }), LibraryLeaseBusyError)
    assert.equal(ran, false, 'the second run never began')
    ms += LEASE_MS - 1
    await assert.rejects(two.lease.run(() => { ran = true }), LibraryLeaseBusyError, 'one millisecond before it expires')
    ms += 2
    await two.lease.run(async () => {
      assert.equal(leaseOn(browser.idb)?.token, 2, 'taken over')
      assert.equal(leaseOn(browser.idb)?.holder, 'run-' + seq)
    })
    assert.equal(ran, false)
  })
})

test('the fence of a run that was taken over from throws and aborts its transaction; the release of that run leaves the new holder\'s record alone', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  const two = page(browser.idb)
  await claimed(one.store)
  let stale: unknown
  await one.lease.run(async () => {
    ms += LEASE_MS + 1_000 // the page stalls, and the lease runs out
    let release: () => void = () => undefined
    const holding = new Promise<void>((resolve) => { release = resolve })
    const second = two.lease.run(() => holding)
    await until(() => leaseOn(browser.idb)?.token === 2)
    // The stale run's transaction writes something and asks the fence: the fence throws and nothing it wrote stays.
    const handle = await one.store.open()
    stale = await handle.write([STORE_META], async (tx) => {
      tx.objectStore(STORE_META).put('marker', 'stale-write')
      await one.lease.fence(tx, 'batch')
    }).catch((error: unknown) => error)
    release()
    await second
  })
  assert.ok(stale instanceof LibraryLeaseLostError && stale.reason === 'taken-over', String(stale))
  assert.equal(fakeMeta(browser.idb, 'marker'), undefined, 'the stale transaction was aborted')
  // The stale run's own release ran after the takeover and did not touch the record: it is the second run's, released by it.
  assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 2, until: 0 })
})

/** Lets the fake's tasks run until `condition` holds (a page that is not awaited from the test makes its progress in later tasks). */
async function until(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !condition(); tries += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assert.ok(condition(), 'the condition came true')
}

function fakeMeta(fake: FakeIdb, key: string): unknown {
  return fake.view(LIBRARY_DB_NAME, STORE_META).get(key)
}

test('a run that nobody took over is not fenced out by the clock: past `until` it still passes, and renews', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  await one.lease.run(async () => {
    ms += 10 * LEASE_MS // a long stall, or a clock that moved forward
    await fencedWrite(one.store, one.lease)
    assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 1, until: ms + LEASE_MS })
  })
})

test('the fence outside a run, or of a run with no lease record at all, throws not-held / taken-over', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  await assert.rejects(fencedWrite(one.store, one.lease), (error: unknown) => error instanceof LibraryLeaseLostError && error.reason === 'not-held')
  await one.lease.run(async () => {
    // The record is wiped by something else (a damaged database): the run no longer holds anything.
    fakeStore(browser.idb).delete(LEASE_KEY)
    await assert.rejects(fencedWrite(one.store, one.lease), (error: unknown) => error instanceof LibraryLeaseLostError && error.reason === 'taken-over')
  })
})

function fakeStore(fake: FakeIdb) {
  return fake.view(LIBRARY_DB_NAME, STORE_META)
}

test('the token and holder both count: a record with the right token but another holder is not ours', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  await one.lease.run(async () => {
    fakeStore(browser.idb).set(LEASE_KEY, { holder: 'someone-else', token: 1, until: ms + LEASE_MS })
    await assert.rejects(fencedWrite(one.store, one.lease), LibraryLeaseLostError)
    fakeStore(browser.idb).set(LEASE_KEY, { holder: 'run-' + seq, token: 2, until: ms + LEASE_MS })
    await assert.rejects(fencedWrite(one.store, one.lease), LibraryLeaseLostError, 'our holder, but another token')
  })
})

// ---------------------------------------------------------------------------------------------------
// The record, and the clock

test('readLease and leaseIsLive: only a whole record is a lease, and one is live only between now and the allowance', () => {
  assert.deepEqual(readLease({ holder: 'a', token: 3, until: 5 }), { holder: 'a', token: 3, until: 5 })
  for (const bad of [undefined, null, 'x', 4, [], {}, { holder: 'a', token: 1 }, { holder: 1, token: 1, until: 1 }, { holder: 'a', token: Number.NaN, until: 1 }, { holder: 'a', token: 1, until: Infinity }]) {
    assert.equal(readLease(bad), null, JSON.stringify(bad))
  }
  const at = 1_000_000
  assert.equal(leaseIsLive({ holder: 'a', token: 1, until: at }, at), false, 'until is now: over')
  assert.equal(leaseIsLive({ holder: 'a', token: 1, until: at + 1 }, at), true)
  assert.equal(leaseIsLive({ holder: 'a', token: 1, until: at + LEASE_MAX_AHEAD_MS }, at), true)
  assert.equal(leaseIsLive({ holder: 'a', token: 1, until: at + LEASE_MAX_AHEAD_MS + 1 }, at), false, 'further ahead than a lease can be: the clock was set back')
  assert.equal(leaseIsLive({ holder: 'a', token: 1, until: 0 }, at), false, 'released')
  assert.ok(LEASE_MAX_AHEAD_MS > LEASE_MS, 'a little room for a clock that was adjusted')
})

test('isLeaseError names both errors and nothing else', () => {
  assert.equal(isLeaseError(new LibraryLeaseBusyError('a', 1)), true)
  assert.equal(isLeaseError(new LibraryLeaseLostError('taken-over')), true)
  assert.equal(isLeaseError(new Error('x')), false)
  assert.equal(isLeaseError(null), false)
})

test('a lease dated in the far future is taken over, with the next token, and a lease whose record lost its token starts again at 1', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  fakeStore(browser.idb).set(LEASE_KEY, { holder: 'ghost', token: 11, until: T0 + 365 * 24 * 60 * 60 * 1000 })
  await one.lease.run(async () => {
    assert.deepEqual(leaseOn(browser.idb), { holder: 'run-' + seq, token: 12, until: T0 + LEASE_MS })
  })
  fakeStore(browser.idb).set(LEASE_KEY, { holder: 'ghost', until: T0 + LEASE_MS })
  await one.lease.run(async () => {
    assert.equal(leaseOn(browser.idb)?.token, 1)
  })
})

// ---------------------------------------------------------------------------------------------------
// One page: the queue (not reentrant, as the Web Lock is not)

test('runs of one page queue in the order they were asked, and a run asked from inside a run waits for it instead of taking a second lease', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  const order: string[] = []
  let inner: Promise<void> | undefined
  const outer = one.lease.run(async () => {
    order.push('outer begins')
    inner = one.lease.run(() => { order.push('inner runs') })
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
    order.push('outer ends')
  })
  const third = one.lease.run(() => { order.push('third runs') })
  await Promise.all([outer, third])
  await inner
  // `third` was asked before `outer` began, `inner` after: first come, first served, the inner one included.
  assert.deepEqual(order, ['outer begins', 'outer ends', 'third runs', 'inner runs'])
  assert.equal(leaseOn(browser.idb)?.token, 3, 'three runs, three tokens: one at a time')
})

test('a run that gives up while it is queued (its signal aborts) leaves the queue as it was: the ones behind it still wait for the one ahead', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  const order: string[] = []
  const controller = new AbortController()
  let finish: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { finish = resolve })
  // Waited on, not guessed at with a timer: the first run begins only after it has taken the lease, which takes as long as it takes.
  let started: () => void = () => undefined
  const firstStarted = new Promise<void>((resolve) => { started = resolve })
  const first = one.lease.run(async () => {
    order.push('first begins')
    started()
    await gate
    order.push('first ends')
  })
  const queued = one.lease.run(() => { order.push('queued runs') }, { signal: controller.signal })
  const behind = one.lease.run(() => { order.push('behind runs') })
  await firstStarted
  controller.abort(new Error('gave up'))
  await assert.rejects(queued, /gave up/)
  assert.deepEqual(order, ['first begins'], 'the one behind did not jump the queue')
  finish()
  await Promise.all([first, behind])
  assert.deepEqual(order, ['first begins', 'first ends', 'behind runs'])
  await assert.rejects(one.lease.run(() => undefined, { signal: AbortSignal.abort(new Error('already')) }), /already/)
})

test('libraryLeaseFor is one lease per database: the migration and the imports of a page share it, even over two store objects', () => {
  const browser = createFakeBrowser({ locks: false })
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const other = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  assert.equal(libraryLeaseFor(store), libraryLeaseFor(store))
  assert.equal(libraryLeaseFor(store), libraryLeaseFor(other), 'two stores over one database: one lease (5a may build them apart)')
  // Another database is another lease, and a stand-in store without `database()` is told apart by itself.
  const elsewhere = createLibraryStore({ indexedDB: createFakeBrowser({ locks: false }).idb.indexedDB })
  assert.notEqual(libraryLeaseFor(store), libraryLeaseFor(elsewhere))
  const bare: LibraryStore = { open: () => store.open(), close: () => store.close() }
  assert.equal(libraryLeaseFor(bare), libraryLeaseFor(bare))
  assert.notEqual(libraryLeaseFor(bare), libraryLeaseFor(store))
})

test('a released lease is not brought back by a late fence: held() is null before the release is written, and renewal refuses a record with until: 0', async () => {
  const browser = createFakeBrowser({ locks: false })
  const one = page(browser.idb)
  await claimed(one.store)
  let late: Promise<void> | undefined
  let ended: () => void = () => undefined
  const over = new Promise<void>((resolve) => { ended = resolve })
  await one.lease.run(async () => {
    // A write of this run that is still in flight when the run ends: it asks the fence after the end.
    late = (async () => {
      await over
      await fencedWrite(one.store, one.lease)
    })()
  })
  ended()
  assert.equal(one.lease.held(), null)
  assert.equal(leaseOn(browser.idb)?.until, 0)
  await assert.rejects(late!, (error: unknown) => error instanceof LibraryLeaseLostError && error.reason === 'not-held')
  assert.equal(leaseOn(browser.idb)?.until, 0, 'still released')

  // The record, released under a run that still has its token (a release that raced the run): renewal refuses it too.
  const two = page(browser.idb)
  await two.lease.run(async () => {
    await fencedWrite(two.store, two.lease)
    fakeStore(browser.idb).set(LEASE_KEY, { ...leaseOn(browser.idb)!, until: 0 })
    await assert.rejects(fencedWrite(two.store, two.lease), (error: unknown) => error instanceof LibraryLeaseLostError && error.reason === 'not-held')
    assert.equal(leaseOn(browser.idb)?.until, 0, 'the refused renewal wrote nothing')
  })
})

// ---------------------------------------------------------------------------------------------------
// Which exclusion: the Web Lock when there is one, the lease only when there is not (3.1, 3.5)

test('selectExclusion: Web Locks when navigator.locks is there, whatever else was given', () => {
  const browser = createFakeBrowser()
  restoreNavigator = installFakeNavigator(browser.navigator)
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const mine = createLibraryLease({ store })
  assert.deepEqual(selectExclusion({ store }), { kind: 'locks' })
  assert.deepEqual(selectExclusion({ store, lease: mine }), { kind: 'locks' }, 'a lease is only for when there is no lock')
  assert.deepEqual(selectExclusion({ store, lease: null }), { kind: 'locks' })
  assert.deepEqual(selectExclusion({ store, locks: browser.locks }), { kind: 'locks' })
})

test('selectExclusion: with no navigator.locks the page\'s lease; locks: null is a caller that excludes already; an explicit lease or null wins', () => {
  const browser = createFakeBrowser({ locks: false })
  restoreNavigator = installFakeNavigator(browser.navigator)
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const mine = createLibraryLease({ store })
  const chosen = selectExclusion({ store })
  assert.equal(chosen.kind, 'lease')
  assert.equal(chosen.kind === 'lease' ? chosen.lease : null, libraryLeaseFor(store))
  assert.deepEqual(selectExclusion({ store, locks: null }), { kind: 'none' })
  assert.deepEqual(selectExclusion({ store, locks: null, lease: mine }), { kind: 'lease', lease: mine }, 'a lease given on purpose is used')
  assert.deepEqual(selectExclusion({ store, lease: mine }), { kind: 'lease', lease: mine })
  assert.deepEqual(selectExclusion({ store, lease: null }), { kind: 'none' })
})

test('selectExclusion: a navigator with a lock manager that appears later is seen (it is read each time), and no navigator at all means no locks', () => {
  const store = createLibraryStore({ indexedDB: createFakeBrowser().idb.indexedDB })
  const without = createFakeNavigator({ locks: false })
  restoreNavigator = installFakeNavigator(without)
  assert.equal(selectExclusion({ store }).kind, 'lease')
  restoreNavigator()
  restoreNavigator = installFakeNavigator(createFakeNavigator())
  assert.equal(selectExclusion({ store }).kind, 'locks')
})

test('withExclusion: the lock runs under the fake lock once, the lease takes no lock, and none just runs', async () => {
  const browser = createFakeBrowser()
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const lease = createLibraryLease({ store, now: () => ms })
  const grants = browser.locks.grants
  assert.equal(await withExclusion({ kind: 'locks' }, () => 'locked', { locks: browser.locks }), 'locked')
  assert.equal(browser.locks.grants, grants + 1)
  await claimed(store)
  assert.equal(await withExclusion({ kind: 'lease', lease }, () => 'leased'), 'leased')
  assert.equal(browser.locks.grants, grants + 1, 'the lease asked for no Web Lock')
  assert.equal(leaseOn(browser.idb)?.token, 1)
  assert.equal(await withExclusion({ kind: 'none' }, () => 'alone', { locks: null }), 'alone')
  assert.equal(browser.locks.grants, grants + 1)
})
