import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../../test-support/fake-idb.ts'
import { readStoredRecord } from '../stored-records.ts'
import { formatEstimateResult, formatScratchListing, judgeEstimate, runEstimateCheck, runScratchListing, type EstimateResult } from './checks.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { NOTICE_MEMOIR_ID } from '../stored-records.ts'
import { buildMemoirRows } from './memoirs.ts'
import { formatRealLook, lookAtRealDatabases, plainOpen, type RealLook } from './real-look.ts'
import { createMemoryStorage, createRenamingFactory, createTimedLocks, shadowGlobals, ShadowError } from './scratch-env.ts'
import { guardScratchIndexedDB, ScratchGuardError } from './scratch.ts'

const MB = 1024 * 1024

function estimateResult(rises: number[], written = 32 * MB): EstimateResult {
  return {
    available: true, callMs: [3, 1, 1, 1, 1], persisted: false, persistedMs: 1, usage: 0, quota: 1000 * MB, written,
    afterWrite: [0, 250, 1000, 3000].map((afterMs, i) => ({ afterMs, usage: rises[i] * written, delta: rises[i] * written })),
    afterDelete: [], level: 'ok', roomChecks: [], verdict: '',
  }
}

test('judgeEstimate tells an estimate that follows a write at once from a late one, a flat one and an over-stated one', () => {
  assert.match(judgeEstimate(estimateResult([1, 1, 1, 1])), /followed the write at once \(100%/)
  assert.match(judgeEstimate(estimateResult([0.1, 0.1, 1, 1])), /followed the write, but late: 10% straight after, 100% after 1000 ms/)
  assert.match(judgeEstimate(estimateResult([0, 0, 0, 0])), /did not follow the write/)
  assert.match(judgeEstimate(estimateResult([2, 2, 2, 2])), /counts more than was written \(200%\)/)
  assert.match(judgeEstimate(estimateResult([0.6, 0.6, 0.6, 0.6])), /only in part \(60% after 3 s\)/)
  assert.match(judgeEstimate({ ...estimateResult([1, 1, 1, 1]), written: 0, writeError: 'QuotaExceededError' }), /could not write the test value/)
  assert.match(judgeEstimate({ ...estimateResult([1, 1, 1, 1]), available: false }), /not available/)
})

test('the estimate check writes one scratch value, reads estimate() after it and after the delete, and leaves no database', async () => {
  const browser = createFakeBrowser()
  const guarded = guardScratchIndexedDB(browser.idb.indexedDB)
  const result = await runEstimateCheck({ indexedDB: guarded, storage: browser.navigator.storage as never, performance, sleep: async () => {}, writeBytes: 2 * MB })
  assert.equal(result.written, 2 * MB)
  assert.deepEqual(result.afterWrite.map((s) => s.afterMs), [0, 250, 1000, 3000])
  assert.deepEqual(result.afterDelete.map((s) => s.afterMs), [0, 1000, 3000])
  assert.match(result.verdict, /followed the write at once/)
  assert.equal(result.callMs.length, 5)
  assert.equal(result.persisted, false)
  assert.equal(browser.idb.snapshot().databases.length, 0)
  // The app's own room check ran against this browser: a save that needs more than the room left is refused, a small one is not.
  assert.deepEqual(result.roomChecks.map((c) => c.ok), [true, true, false])
  const text = formatEstimateResult(result).join('\n')
  assert.match(text, /REFUSED \(needs/)
  assert.match(text, /persist\(\) was not called/)
  assert.match(text, /verdict: estimate\(\) followed the write at once/)
})

test('the estimate check on a browser that does not follow writes says a refusal cannot be built on it', async () => {
  const browser = createFakeBrowser()
  browser.storage.freeze()
  const result = await runEstimateCheck({ indexedDB: guardScratchIndexedDB(browser.idb.indexedDB), storage: browser.navigator.storage as never, performance, sleep: async () => {}, writeBytes: MB })
  assert.match(result.verdict, /did not follow the write/)
})

test('the estimate check with no estimate() says so and writes nothing', async () => {
  const browser = createFakeBrowser({ estimate: false })
  const result = await runEstimateCheck({ indexedDB: guardScratchIndexedDB(browser.idb.indexedDB), storage: browser.navigator.storage as never, performance })
  assert.equal(result.available, false)
  assert.equal(browser.idb.snapshot().databases.length, 0)
  assert.match(formatEstimateResult(result).join(), /not available/)
})

test('the scratch listing check follows create, close, upgrade and delete, and reports a late or wrong listing', async () => {
  const browser = createFakeBrowser()
  const right = await runScratchListing(guardScratchIndexedDB(browser.idb.indexedDB), async () => {})
  assert.deepEqual(right.stages.map((s) => [s.listed, s.version, s.lagMs]), [[true, 1, 0], [true, 1, 0], [true, 2, 0], [false, null, 0]])
  assert.match(formatScratchListing(right).join('\n'), /right every time, at once/)
  // An engine whose listing never learns about a new database.
  const real = browser.idb.indexedDB
  const blind = { open: real.open.bind(real), deleteDatabase: real.deleteDatabase.bind(real), databases: async () => [] } as unknown as IDBFactory
  const wrong = await runScratchListing(guardScratchIndexedDB(blind), async () => {})
  assert.match(formatScratchListing(wrong).join('\n'), /UNRELIABLE \(3 wrong answers\)/)
  // An engine with no listing.
  const none = { open: real.open.bind(real), deleteDatabase: real.deleteDatabase.bind(real) } as unknown as IDBFactory
  assert.match(formatScratchListing(await runScratchListing(guardScratchIndexedDB(none))).join(), /not available/)
})

test('the real look reports a stale listing, a missing listing and a look that changed the listing', () => {
  const absent = { state: 'absent' as const }
  const look = (over: Partial<RealLook>): RealLook => ({ listing: { available: true, entries: [] }, listingAfter: { available: true, entries: [] }, opens: [{ name: 'memoir.client', open: absent }, { name: 'memoir.library', open: absent }], library: absent, ...over })
  assert.match(formatRealLook(look({})).join('\n'), /listing check: complete/)
  assert.match(formatRealLook(look({ listing: { available: true, entries: [{ name: 'memoir.library', version: 1 }] } })).join('\n'), /listing check: STALE \(1 listed/)
  assert.match(formatRealLook(look({ listing: { available: false }, listingAfter: { available: false } })).join('\n'), /not available on this engine[\s\S]*cannot say/)
  assert.match(formatRealLook(look({ listingAfter: { available: true, entries: [{ name: 'memoir.library', version: 1 }] } })).join('\n'), /WARNING: the look changed the listing/)
  assert.match(formatRealLook(null).join(), /not available in this page/)
})

test('plainOpen never creates a database: an open that would create one is aborted, and a present one is only opened and closed', async () => {
  const browser = createFakeBrowser()
  assert.deepEqual(await plainOpen(browser.idb.indexedDB, 'memoir.library'), { state: 'absent' })
  assert.equal(browser.idb.snapshot().databases.length, 0)
  browser.idb.defineDatabase({ name: 'memoir.library', version: 3, stores: [{ name: 'meta' }] })
  assert.deepEqual(await plainOpen(browser.idb.indexedDB, 'memoir.library'), { state: 'present', version: 3, stores: ['meta'] })
  assert.equal(browser.idb.writeCommits, 0)
})

test('the renaming factory answers to the two real names with scratch databases, and refuses every other name', async () => {
  const browser = createFakeBrowser()
  const names: string[] = []
  const real = browser.idb.indexedDB
  const spy = { open: (n: string, v?: number) => { names.push(n); return v === undefined ? real.open(n) : real.open(n, v) }, deleteDatabase: (n: string) => { names.push(n); return real.deleteDatabase(n) }, databases: () => real.databases() } as unknown as IDBFactory
  const factory = createRenamingFactory(guardScratchIndexedDB(spy))
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('memoir.library', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('meta')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
  assert.deepEqual(names, ['memoir.storage-check.library'])
  assert.deepEqual(await factory.databases(), [{ name: 'memoir.library', version: 1 }])
  assert.throws(() => factory.open('memoir.somethingelse'), ScratchGuardError)
  assert.throws(() => factory.deleteDatabase('memoir.storage-check.library'), ScratchGuardError, 'only the real names are answered; a scratch name is not an alias')
  assert.deepEqual(names, ['memoir.storage-check.library'], 'nothing else reached the browser')
})

test('the timed locks move every name under the scratch prefix and record how long each request waited and held', async () => {
  const browser = createFakeBrowser()
  const seen: string[] = []
  const manager = { request: (name: string, ...rest: unknown[]) => { seen.push(name); return (browser.navigator.locks as never as { request: (...a: unknown[]) => Promise<unknown> }).request(name, ...rest) } }
  let t = 0
  const timed = createTimedLocks(manager, () => (t += 10))!
  let release!: () => void
  const first = timed.locks.request('memoir.archive', {}, () => new Promise<void>((resolve) => { release = resolve }))
  const second = timed.locks.request('memoir.archive', {}, () => 'second')
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  await Promise.all([first, second])
  assert.deepEqual(seen, ['memoir.storage-check.memoir.archive', 'memoir.storage-check.memoir.archive'])
  const [a, b] = timed.events
  assert.ok(a.grantedAt! > a.queuedAt && a.releasedAt! > a.grantedAt!)
  assert.ok(b.grantedAt! >= a.releasedAt!, 'the second request was granted only after the first let go')
  assert.equal(createTimedLocks(undefined, () => 0), null)
})

test('the in-memory localStorage behaves like one', () => {
  const storage = createMemoryStorage()
  storage.setItem('a', '1')
  assert.equal(storage.getItem('a'), '1')
  assert.equal(storage.getItem('b'), null)
  assert.equal(storage.length, 1)
  storage.removeItem('a')
  assert.equal(storage.length, 0)
})

test('the check memoirs are records the app reads, each with its photos', () => {
  const rows = buildMemoirRows(5, 3, ['data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,BBBB'])
  assert.equal(rows.length, 5)
  assert.equal(new Set(rows.map((m) => m.id)).size, 5)
  for (const memoir of rows) {
    assert.equal(memoir.assets.length, 3)
    assert.ok(readStoredRecord(memoir), `the app cannot read ${memoir.id}`)
  }
})

test('on a small quota the estimate check says the absolute lines decide, and what the 5c warning would show', async () => {
  const browser = createFakeBrowser()
  browser.idb.quotaBytes = 60 * MB
  const result = await runEstimateCheck({ indexedDB: guardScratchIndexedDB(browser.idb.indexedDB), storage: browser.navigator.storage as never, performance, sleep: async () => {}, writeBytes: MB })
  // 60 MB quota, nothing used: 59 MB free is under the 200 MiB amber line but over the 50 MiB red line.
  assert.equal(result.level, 'amber')
  const text = formatEstimateResult(result).join('\n')
  assert.match(text, /the warning would show "amber" now/)
  assert.match(text, /this quota is below both/)
  // And on a large one only the percentages matter.
  browser.idb.quotaBytes = 10000 * MB
  const large = await runEstimateCheck({ indexedDB: guardScratchIndexedDB(browser.idb.indexedDB), storage: browser.navigator.storage as never, performance, sleep: async () => {}, writeBytes: MB })
  assert.match(formatEstimateResult(large).join('\n'), /above both, so only the percentages matter/)
})

/** A browser with the databases named, and a record of every call made to its IndexedDB. */
function spiedBrowser(options: { listed: boolean; present: string[]; clientRecord?: unknown }) {
  const browser = createFakeBrowser()
  for (const name of options.present) {
    const stores = name === 'memoir.client' && options.clientRecord !== undefined
      ? [{ name: OLD_LAYOUT.storeName, records: [{ key: OLD_LAYOUT.recordKey, value: options.clientRecord }] }]
      : [{ name: 'meta' }]
    browser.idb.defineDatabase({ name, version: 1, stores })
  }
  const calls: string[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (n: string, v?: number) => { calls.push(`open ${n}`); return v === undefined ? real.open(n) : real.open(n, v) },
    deleteDatabase: (n: string) => { calls.push(`delete ${n}`); return real.deleteDatabase(n) },
    cmp: real.cmp.bind(real),
    ...(options.listed ? { databases: () => { calls.push('databases'); return real.databases() } } : {}),
  } as unknown as IDBFactory
  return { browser, factory, calls }
}

test('the real look never opens memoir.client unless it is listed, so an aborted open cannot leave an empty one that breaks the old layout', async () => {
  // A fresh device: the listing is empty, nothing is opened, and the report says there was nothing to compare.
  const fresh = spiedBrowser({ listed: true, present: [] })
  const look = await lookAtRealDatabases(fresh.factory)
  assert.deepEqual(fresh.calls.filter((c) => c.startsWith('open')), [])
  assert.deepEqual(look?.opens.map((o) => o.open.state), ['skipped', 'skipped'])
  const text = formatRealLook(look).join('\n')
  assert.match(text, /plain open of memoir\.client: not opened \(not listed/)
  assert.match(text, /listing check: nothing to compare/)
  assert.deepEqual(fresh.browser.idb.snapshot().databases, [])
  // memoir.library listed, memoir.client not: the library is looked at, the client is not.
  const libraryOnly = spiedBrowser({ listed: true, present: ['memoir.library'] })
  await lookAtRealDatabases(libraryOnly.factory)
  assert.ok(libraryOnly.calls.includes('open memoir.library'))
  assert.ok(!libraryOnly.calls.includes('open memoir.client'))
  // memoir.client listed with an ordinary record, memoir.library not: no library is expected (the facade looks the same way), so it is not opened.
  const ordinary = spiedBrowser({ listed: true, present: ['memoir.client'], clientRecord: { version: 3, memoirs: [{ id: 'mine' }] } })
  const quiet = await lookAtRealDatabases(ordinary.factory)
  assert.deepEqual(quiet?.opens.map((o) => [o.name, o.open.state]), [['memoir.client', 'present'], ['memoir.library', 'skipped']])
  assert.ok(!ordinary.calls.includes('open memoir.library'))
  assert.match(formatRealLook(quiet).join('\n'), /does not hold the sentinel, so no library is expected/)
  // The old record is read only in that one case (client listed, library not): with both listed, memoir.client is opened once (the plain open).
  const bothListed = spiedBrowser({ listed: true, present: ['memoir.client', 'memoir.library'], clientRecord: { version: 3, memoirs: [{ id: 'mine' }] } })
  await lookAtRealDatabases(bothListed.factory)
  assert.equal(bothListed.calls.filter((c) => c === 'open memoir.client').length, 1)
  assert.equal(ordinary.calls.filter((c) => c === 'open memoir.client').length, 2, 'the plain open and the one read of the old record')
  // memoir.client listed and holding the sentinel, memoir.library not: a library should exist, so it is opened (and is absent here).
  const sentinel = { version: 3, v4: { migrationId: 'm1' }, memoirs: [{ id: NOTICE_MEMOIR_ID }] }
  const marked = spiedBrowser({ listed: true, present: ['memoir.client'], clientRecord: sentinel })
  const found = await lookAtRealDatabases(marked.factory)
  assert.deepEqual(found?.opens.map((o) => [o.name, o.open.state]), [['memoir.client', 'present'], ['memoir.library', 'absent']])
  assert.deepEqual(marked.browser.idb.snapshot().databases.map((d) => d.name), ['memoir.client'])
  // ... and when it does exist, unlisted, that is the incomplete listing.
  const incomplete = spiedBrowser({ listed: true, present: ['memoir.client'], clientRecord: sentinel })
  incomplete.browser.idb.defineDatabase({ name: 'memoir.library', version: 1, stores: [{ name: 'meta' }] })
  const real = incomplete.browser.idb.indexedDB
  const lying = { ...incomplete.factory, databases: async () => (await real.databases()).filter((d) => d.name !== 'memoir.library') } as unknown as IDBFactory
  assert.match(formatRealLook(await lookAtRealDatabases(lying)).join('\n'), /listing check: INCOMPLETE \(1 database/)
})

test('where there is no databases() the real look does only what the facade does: the aborted open of memoir.library, never memoir.client', async () => {
  const none = spiedBrowser({ listed: false, present: [] })
  const look = await lookAtRealDatabases(none.factory)
  assert.deepEqual(none.calls, ['open memoir.library'])
  assert.deepEqual(look?.opens.map((o) => [o.name, o.open.state]), [['memoir.client', 'skipped'], ['memoir.library', 'absent']])
  assert.match(formatRealLook(look).join('\n'), /plain open of memoir\.client: not opened \(there is no usable listing/)
  assert.deepEqual(none.browser.idb.snapshot().databases, [])
  // With both present and no listing, the client is still left alone.
  const both = spiedBrowser({ listed: false, present: ['memoir.client', 'memoir.library'] })
  await lookAtRealDatabases(both.factory)
  assert.ok(!both.calls.includes('open memoir.client'))
})

test('shadowGlobals replaces the three globals and puts each back exactly as it was, whether it was an own property or inherited', () => {
  const ownIndexed = { value: 'real indexedDB', writable: true, configurable: true, enumerable: true }
  const win: Record<string, unknown> = {}
  Object.defineProperty(win, 'indexedDB', ownIndexed)
  Object.defineProperty(win, 'localStorage', { get: () => 'real localStorage', configurable: true, enumerable: true })
  const proto = { locks: 'real locks' }
  const nav = Object.create(proto) as Record<string, unknown>
  const restore = shadowGlobals({ window: win, navigator: nav }, { indexedDB: 'fake idb', localStorage: 'fake storage', locks: 'fake locks' })
  assert.deepEqual([win.indexedDB, win.localStorage, nav.locks], ['fake idb', 'fake storage', 'fake locks'])
  assert.throws(() => { 'use strict'; win.indexedDB = 'overwritten' }, TypeError, 'a stray assignment does not replace the stand-in')
  restore()
  assert.deepEqual([win.indexedDB, win.localStorage, nav.locks], ['real indexedDB', 'real localStorage', 'real locks'])
  assert.deepEqual(Object.getOwnPropertyDescriptor(win, 'indexedDB'), ownIndexed)
  assert.equal(Object.prototype.hasOwnProperty.call(nav, 'locks'), false, 'the shadow on the navigator is removed, not left as an own property')
  restore()
  assert.equal(win.indexedDB, 'real indexedDB', 'a second restore changes nothing')
  // With no Web Locks to offer the page sees none.
  const nolocks = shadowGlobals({ window: {}, navigator: nav }, { indexedDB: 1, localStorage: 2, locks: undefined })
  assert.equal(nav.locks, undefined)
  nolocks()
  assert.equal(nav.locks, 'real locks')
})

test('the timed locks take both forms of request, with and without options', async () => {
  const browser = createFakeBrowser()
  const seen: string[] = []
  const manager = { request: (name: string, ...rest: unknown[]) => { seen.push(name); return (browser.navigator.locks as never as { request: (...a: unknown[]) => Promise<unknown> }).request(name, ...rest) } }
  const timed = createTimedLocks(manager, () => 0)!
  assert.equal(await timed.locks.request('memoir.archive', () => 'two arguments'), 'two arguments')
  assert.equal(await timed.locks.request('memoir.archive', {}, () => 'three arguments'), 'three arguments')
  assert.deepEqual(seen, ['memoir.storage-check.memoir.archive', 'memoir.storage-check.memoir.archive'])
})

test('shadowGlobals reads the stand-ins back through window and each alias, and refuses, with everything put back, if any answers with the page\'s own', () => {
  const real = { idb: 'real indexedDB', storage: 'real storage', locks: 'real locks' }
  const win: Record<string, unknown> = { indexedDB: real.idb, localStorage: real.storage }
  const nav: Record<string, unknown> = { locks: real.locks }
  // An alias that is the same object as the window sees the shadow.
  win.self = win
  const ok = shadowGlobals({ window: win, navigator: nav, aliases: [win] }, { indexedDB: 'fake', localStorage: 'fake storage', locks: 'fake locks' })
  assert.equal(win.indexedDB, 'fake')
  ok()
  assert.equal(win.indexedDB, real.idb)
  // An alias that is not the window and answers with the real one (a global the shadow did not reach) is refused.
  const stubborn = { get indexedDB() { return real.idb } }
  assert.throws(() => shadowGlobals({ window: win, navigator: nav, aliases: [win, stubborn] }, { indexedDB: 'fake', localStorage: 'fake storage', locks: 'fake locks' }), (error: unknown) => error instanceof ShadowError && /alias 2\.indexedDB still answers with the page's own/.test(error.message))
  assert.deepEqual([win.indexedDB, win.localStorage, nav.locks], [real.idb, real.storage, real.locks], 'everything is put back after a refusal')
  // A property that stays what it was (a setter-less accessor that ignores the new descriptor cannot be made here, but a Proxy can).
  const proxied = new Proxy({ indexedDB: real.idb } as Record<string, unknown>, { defineProperty: () => true, get: (target, key) => target[key as string] })
  assert.throws(() => shadowGlobals({ window: proxied, navigator: nav }, { indexedDB: 'fake', localStorage: 'x', locks: 'y' }), (error: unknown) => error instanceof ShadowError && /the window's indexedDB/.test(error.message))
  assert.equal(nav.locks, real.locks)
})

test('shadowGlobals is all or nothing: if a later property cannot be set, the ones already set are put back', () => {
  const win: Record<string, unknown> = { indexedDB: 'real indexedDB', localStorage: 'real storage' }
  // navigator.locks cannot be redefined: a frozen object.
  const nav = Object.freeze({ locks: 'real locks' }) as Record<string, unknown>
  const before = [Object.getOwnPropertyDescriptor(win, 'indexedDB'), Object.getOwnPropertyDescriptor(win, 'localStorage')]
  assert.throws(() => shadowGlobals({ window: win, navigator: nav }, { indexedDB: 'fake', localStorage: 'fake storage', locks: 'fake locks' }), (error: unknown) => error instanceof ShadowError && /cannot be replaced/.test(error.message))
  assert.deepEqual([Object.getOwnPropertyDescriptor(win, 'indexedDB'), Object.getOwnPropertyDescriptor(win, 'localStorage')], before)
  assert.equal(nav.locks, 'real locks')
  // And one that cannot be put back does not keep the others from being put back.
  const win2: Record<string, unknown> = { indexedDB: 'real indexedDB', localStorage: 'real storage' }
  const nav2: Record<string, unknown> = { locks: 'real locks' }
  const restore = shadowGlobals({ window: win2, navigator: nav2 }, { indexedDB: 'a', localStorage: 'b', locks: 'c' })
  Object.defineProperty(nav2, 'locks', { configurable: false, get: () => 'c' })
  assert.doesNotThrow(() => restore())
  assert.equal(win2.indexedDB, 'real indexedDB')
  assert.equal(win2.localStorage, 'real storage')
})
