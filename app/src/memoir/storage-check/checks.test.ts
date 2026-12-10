import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../../test-support/fake-idb.ts'
import { readStoredRecord } from '../stored-records.ts'
import { formatEstimateResult, formatScratchListing, judgeEstimate, runEstimateCheck, runScratchListing, type EstimateResult } from './checks.ts'
import { buildMemoirRows } from './memoirs.ts'
import { formatRealLook, plainOpen, type RealLook } from './real-look.ts'
import { createMemoryStorage, createRenamingFactory, createTimedLocks } from './scratch-env.ts'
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
