// Phase 4b (docs/19 3.6, 3.7, 5.2): retire the old live record, collect what older builds write afterwards (the inbox)
// and import it by the rules of 3.6, on the in-house fake IndexedDB. A page is a store, a library, a migration and the
// imports; a crash and a restart make a new one on the same data. The old builds are the real thing: the current
// `storage.ts` (the P1a build), and the step 2 (master) and step 1 (deploy/step-1) storage modules vendored under
// `old-builds/`, driven against memoir.client after the retire.
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { createFakeBrowser, installFakeNavigator } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { buildSentinel, createLibraryClear, isSentinel, LIBRARY_PENDING_CLEAR_KEY } from './library-clear.ts'
import { createLibraryImports, STEP1_FIELDS } from './library-imports.ts'
import { createLibraryLease, LEASE_MS, LibraryLeaseLostError } from './library-lease.ts'
import type { ImportsOutcome, LibraryImportsOptions } from './library-imports.ts'
import { createLibraryMigration, fingerprintOldRecord } from './library-migrate.ts'
import type { LibraryMigrationOptions, MigrationOutcome } from './library-migrate.ts'
import { createLibrary } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  createLibraryStore,
  LIBRARY_DB_NAME,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type { ImportsState, LibraryMeta, MemoirRecord, Notice } from './library-store.ts'
import * as step1 from './old-builds/step1/storage.ts'
import * as step2 from './old-builds/step2/storage.ts'
import { OLD_LAYOUT, readArchiveWithReport, updateArchive, updateArchiveLockHeld } from './storage.ts'
import { BUILD, KNOWN_MEMOIR_FIELDS, NOTICE_MEMOIR_ID, wrapStoredBody } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const CLIENT = 'memoir.client'
const ARCHIVE = 'archive'
const LIVE = 'memoir.archive'
const PRE_V4 = 'memoir.archive.pre-v4'
const INBOX = 'memoir.archive.inbox.'
const SEEDED_AT = '2026-05-01T00:00:00.000Z'
const V1_MARKER = 'v1:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a11'
const T0 = Date.parse('2026-06-01T10:00:00.000Z')

let clockMs = T0
const now = () => new Date(clockMs)
/** The device clock the lease reads (4c). It is not `now`: a run restarted minutes later must not change what it writes. */
let leaseMs = T0
/** Every page of the test is in a browser with no Web Locks, and takes the lease (4c). Set by the no-locks sweeps. */
let noLocksMode = false
let restoreNavigator: (() => void) | null = null
/** Run ids of the lease: unique across the pages of a test, so a rival is never mistaken for the holder it replaced. */
let holderSeq = 0

beforeEach(() => {
  clockMs = T0
  leaseMs = T0
  noLocksMode = false
})

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
  restoreNavigator?.()
  restoreNavigator = null
})

// ---------------------------------------------------------------------------------------------------
// Fixtures

function photo(id: string, tag: string, size = 40) {
  return { id, name: `${id}.jpg`, dataUrl: `data:image/jpeg;base64,${tag}${'A'.repeat(size)}`, width: 1200, height: 900 }
}

function memoir(id: string, extra: Partial<Memoir> = {}, size = 40): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Title of ${id}`,
    createdAt: '2026-04-25T12:00:00.000Z',
    updatedAt: '2026-04-25T12:00:00.000Z',
    assets: [photo('asset-1', `${id}x`, size), photo('asset-2', `${id}y`, size)],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'c', body: 'b' }],
    ...extra,
  }
}

function oldRecord(records: unknown[], updatedAt = SEEDED_AT) {
  return { version: 3, updatedAt, memoirs: records }
}

function seedClient(fake: FakeIdb, records: Array<{ key: string; value: unknown }>) {
  fake.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records }] })
}

/** A window with the browser's localStorage and IndexedDB, for `storage.ts` and the vendored old builds. */
function installWindow(browser: Browser): void {
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
}

type PageOptions = { imports?: Partial<LibraryImportsOptions>; migration?: Partial<LibraryMigrationOptions>; hook?: boolean; noLocks?: boolean }

/**
 * The reconcile pass of a page that dies with the browser (the migration's own test explains why): a pass that finds the
 * fake's epoch moved never gives control back.
 */
function reconcileOf(fake: FakeIdb): () => Promise<unknown> {
  return async () => {
    const epoch = fake.epoch
    try {
      await updateArchiveLockHeld((memoirs) => memoirs)
    } catch (error) {
      if (fake.epoch !== epoch) return new Promise<never>(() => undefined)
      throw error
    }
    if (fake.epoch !== epoch) return new Promise<never>(() => undefined)
    return undefined
  }
}

/**
 * The IndexedDB of a page that dies with the browser. The library's `step` repeats a step once when its connection was dropped, which
 * is how a page whose browser crashed would carry on into the restarted browser and claim a lease there (the reconcile pass has the same
 * wrapper for the same reason). A factory made before a crash or restart opens nothing after it: the dead page never gets control back.
 */
function mortal(fake: FakeIdb): IDBFactory {
  const epoch = fake.epoch
  const real = fake.indexedDB
  const never = () => ({}) as IDBOpenDBRequest
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'open' || prop === 'deleteDatabase') return (...args: unknown[]) => (fake.epoch !== epoch ? never() : (target[prop] as (...a: unknown[]) => IDBOpenDBRequest)(...args))
      const value = Reflect.get(target, prop) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
}

/** A page: its own connections, the browser's locks and localStorage. The migration's `onCommitted` is the imports' retire, as 5a wires it. */
function page(browser: Browser, options: PageOptions = {}) {
  const dying = options.noLocks ?? noLocksMode
  // A page of a browser with no locks may carry on after a crash (see `mortal`); the others keep the plain factory.
  const idbFactory = dying ? mortal(browser.idb) : browser.idb.indexedDB
  const store = createLibraryStore({ indexedDB: idbFactory })
  // One lease for the page's migration and imports (the retire runs under the migration's), with the test's clock.
  const lease = options.noLocks ?? noLocksMode ? createLibraryLease({ store, now: () => leaseMs, createId: () => `holder-${(holderSeq += 1)}` }) : null
  const locking = lease ? { lease } : { locks: browser.locks }
  // The library and the Delete all of a browser with no locks take none (`navigator.locks` is missing there too).
  const alone = dying ? {} : { locks: browser.locks }
  const library = createLibrary({ store, ...alone, IDBKeyRange: browser.idb.IDBKeyRange, now, today: () => '2026-06-01', build: 'test' })
  let markers = 0
  const clear = createLibraryClear({
    store,
    ...alone,
    indexedDB: idbFactory,
    localStorage: browser.localStorage as unknown as Storage,
    now,
    // Deterministic markers, so two browsers that did the same things hold the same bytes.
    createId: () => `6f1c2a52-6f3e-4d0c-9b53-${String((markers += 1)).padStart(12, '0')}`,
  })
  const imports = createLibraryImports({
    store,
    ...locking,
    indexedDB: idbFactory,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: browser.localStorage as unknown as Storage,
    now,
    today: () => '2026-06-01',
    build: 'test',
    ...options.imports,
  })
  const migration = createLibraryMigration({
    store,
    ...locking,
    indexedDB: idbFactory,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: browser.localStorage as unknown as Storage,
    estimate: () => browser.storage.estimate(),
    now,
    today: () => '2026-06-01',
    createId: () => 'mig-1',
    build: 'test',
    reconcile: reconcileOf(browser.idb),
    ...(options.hook === false ? {} : { onCommitted: () => imports.onCommitted() }),
    ...options.migration,
  })
  return { store, library, clear, imports, migration, lease }
}

/** A browser with no `navigator.locks` for the whole test, whose pages take the lease. */
function noLocksBrowser(): Browser {
  const browser = createFakeBrowser({ locks: false })
  restoreNavigator?.()
  restoreNavigator = installFakeNavigator(browser.navigator)
  noLocksMode = true
  return browser
}

type Page = ReturnType<typeof page>

function view(fake: FakeIdb, db: string, name: string) {
  return fake.view(db, name)
}

function metaValue<T = unknown>(fake: FakeIdb, key: string): T | undefined {
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME) || !fake.storeNames(LIBRARY_DB_NAME).includes(STORE_META)) return undefined
  return view(fake, LIBRARY_DB_NAME, STORE_META).get(key) as T | undefined
}

function importsOf(fake: FakeIdb): ImportsState {
  return metaValue<ImportsState>(fake, 'imports') as ImportsState
}

function libraryOf(fake: FakeIdb): LibraryMeta {
  return metaValue<LibraryMeta>(fake, 'library') as LibraryMeta
}

function noticesOf(fake: FakeIdb): Notice[] {
  return (metaValue<Notice[]>(fake, 'notices') ?? []) as Notice[]
}

function clientView(fake: FakeIdb) {
  return view(fake, CLIENT, ARCHIVE)
}

function clientKeys(fake: FakeIdb): string[] {
  return fake.databaseNames().includes(CLIENT) ? clientView(fake).keys().map(String).sort() : []
}

function inboxKeys(fake: FakeIdb): string[] {
  return clientKeys(fake).filter((key) => key.startsWith(INBOX))
}

function clientSnapshot(fake: FakeIdb) {
  return fake.snapshot().databases.find(({ name }) => name === CLIENT) ?? null
}

function librarySnapshot(fake: FakeIdb) {
  return fake.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME) ?? null
}

/** Everything on disk, without `meta['lease']`: its token counts the runs, which says nothing about what they wrote. */
function everything(browser: Browser) {
  const idb = browser.idb.snapshot()
  for (const db of idb.databases) {
    if (db.name !== LIBRARY_DB_NAME) continue
    for (const store of db.stores) if (store.name === STORE_META) store.records = store.records.filter(({ key }) => key !== 'lease')
  }
  return { idb, local: [...browser.localStorage.data.entries()] }
}

function record(fake: FakeIdb, id: string): MemoirRecord | undefined {
  return view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).get(id) as MemoirRecord | undefined
}

function body(fake: FakeIdb, id: string): Record<string, unknown> {
  const found = record(fake, id)
  assert.ok(found, `the library has ${id}`)
  return found.body
}

function tombstones(fake: FakeIdb): Array<{ id: string; updatedAt: string }> {
  return view(fake, LIBRARY_DB_NAME, STORE_TOMBSTONES).values() as Array<{ id: string; updatedAt: string }>
}

function libraryIds(fake: FakeIdb): string[] {
  return (view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).keys() as string[]).slice().sort()
}

function salvageIds(fake: FakeIdb): Array<string | null> {
  return (view(fake, LIBRARY_DB_NAME, STORE_SALVAGE).values() as Array<{ id: string | null }>).map(({ id }) => id)
}

function committed(outcome: MigrationOutcome) {
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome))
  return outcome as Extract<MigrationOutcome, { result: 'committed' }>
}

function done(outcome: ImportsOutcome) {
  assert.equal(outcome.result, 'done', JSON.stringify(outcome))
  return outcome as Extract<ImportsOutcome, { result: 'done' }>
}

/** The old library, migrated and retired: the library holds `records`, memoir.client holds the sentinel and `pre-v4`. */
async function retired(browser: Browser, records: unknown[], options: PageOptions = {}): Promise<Page> {
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(records) }])
  installWindow(browser)
  const one = page(browser, options)
  const result = committed(await one.migration.migrate())
  assert.equal(result.retired, true)
  return one
}

const STANDARD = () => [memoir('a'), memoir('b'), memoir('c')]

// --- the old builds (they read and write memoir.client through their own code)

function p1aSave(browser: Browser, transform: (memoirs: Memoir[]) => Memoir[]): Promise<unknown> {
  installWindow(browser)
  return updateArchive(transform)
}

function step2Save(browser: Browser, transform: (memoirs: Memoir[]) => Memoir[]): Promise<unknown> {
  installWindow(browser)
  return step2.updateArchive(transform)
}

async function step1Load(browser: Browser): Promise<Memoir[]> {
  installWindow(browser)
  return step1.readArchive()
}

function step1Write(browser: Browser, memoirs: Memoir[]): Promise<void> {
  installWindow(browser)
  return step1.writeArchive(memoirs)
}

/** What the current build's own reader sees in the old record. */
async function oldBuildReads(browser: Browser): Promise<string[]> {
  installWindow(browser)
  const read = await readArchiveWithReport({ strict: true })
  return read.memoirs.map(({ id }) => id).sort()
}

async function step1Reads(browser: Browser): Promise<string[]> {
  return (await step1Load(browser)).map(({ id }) => id).sort()
}

async function step2Reads(browser: Browser): Promise<string[]> {
  installWindow(browser)
  return (await step2.readArchiveWithReport()).memoirs.map(({ id }) => id).sort()
}

const LATER = '2026-06-02T09:00:00.000Z'

function edited(base: Memoir, extra: Partial<Memoir> = {}, updatedAt = LATER): Memoir {
  return { ...base, title: `${base.title} (edited)`, updatedAt, ...extra }
}

// ---------------------------------------------------------------------------------------------------
// Retire (3.6 "Every run" 2 and 3)

test('after the commit the old record is a sentinel, its copy is pre-v4, and sentinelAt is the sentinel\'s own time', async () => {
  const browser = createFakeBrowser()
  const records = STANDARD()
  const live = oldRecord(records)
  seedClient(browser.idb, [{ key: LIVE, value: live }, { key: 'memoir.archive.corrupt', value: ['spare'] }])
  installWindow(browser)
  const one = page(browser)
  const grants = browser.locks.grants
  const result = committed(await one.migration.migrate())
  assert.equal(result.retired, true, 'the hook ran and finished')
  assert.equal(browser.locks.grants, grants + 1, 'the retire ran under the migration\'s lock and took none of its own')

  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.deepEqual(clientView(browser.idb).get(PRE_V4), live, 'a copy of the live record, as it was')
  assert.deepEqual(clientView(browser.idb).get('memoir.archive.corrupt'), ['spare'], 'the spare copy is not touched')
  const sentinel = clientView(browser.idb).get(LIVE) as { v4: { migrationId: string; at: string } }
  assert.equal(sentinel.v4.migrationId, 'mig-1')
  assert.equal(libraryOf(browser.idb).sentinelAt, sentinel.v4.at, 'set whenever the sentinel is written: the sentinel\'s own time')
  const imports = importsOf(browser.idb)
  assert.equal(imports.preV4, 'done', 'nothing was written since the migration read it: verified, not imported again')
  assert.deepEqual(imports.preV4Fingerprint, await fingerprintOldRecord(live))
  assert.deepEqual(await one.library.list().then((report) => report.summaries.map(({ id }) => id).sort()), ['a', 'b', 'c'])
})

test('the retire copies the live record\'s fallbackRevision into the sentinel, so an older build cannot prefer a stale fallback', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: { ...oldRecord(STANDARD()), fallbackRevision: 'rev-7' } }])
  installWindow(browser)
  committed(await page(browser).migration.migrate())
  assert.equal((clientView(browser.idb).get(LIVE) as { fallbackRevision?: string }).fallbackRevision, 'rev-7')
})

test('the retire is idempotent: a sentinel that is already there writes nothing, with or without the hook', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const settled = everything(browser)
  assert.deepEqual(await one.imports.run().then(done).then(({ retire, snapshots }) => ({ retire, snapshots })), { retire: 'already', snapshots: 0 })
  // The pre-v4 copy is already done, so there was nothing to import and nothing was written.
  assert.deepEqual(everything(browser), settled)
  await one.imports.onCommitted()
  assert.deepEqual(everything(browser), settled)
})

test('with no hook, the launch-time run retires any authoritative library that has no sentinelAt (and a second run writes nothing)', async () => {
  const browser = createFakeBrowser()
  const live = oldRecord(STANDARD())
  seedClient(browser.idb, [{ key: LIVE, value: live }])
  installWindow(browser)
  const one = page(browser, { hook: false })
  const result = committed(await one.migration.migrate())
  assert.equal(result.retired, false, 'no hook: the retire is still owed')
  assert.equal(libraryOf(browser.idb).sentinelAt, undefined)
  assert.deepEqual(clientView(browser.idb).get(LIVE), live, 'the old record is as it was')

  const outcome = done(await one.imports.run())
  assert.equal(outcome.retire, 'collected')
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.equal(importsOf(browser.idb).preV4, 'done')
  assert.ok(libraryOf(browser.idb).sentinelAt)
  const settled = everything(browser)
  assert.equal(done(await one.imports.run()).retire, 'already')
  assert.deepEqual(everything(browser), settled)
})

test('a hook that threw is repaired by the launch-time run (retired false, retireError named by the migration)', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const one = page(browser, { hook: false, migration: { onCommitted: () => { throw new TypeError('boom') } } })
  const result = committed(await one.migration.migrate())
  assert.equal(result.retired, false)
  assert.equal(result.retireError, 'TypeError')
  assert.equal(done(await one.imports.run()).retire, 'collected')
})

test('a sentinel without sentinelAt (the page died between the two databases) is repaired from the sentinel itself', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const at = libraryOf(browser.idb).sentinelAt
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...libraryOf(browser.idb), sentinelAt: undefined })
  assert.equal(done(await one.imports.run()).retire, 'repaired')
  assert.equal(libraryOf(browser.idb).sentinelAt, at)
})

test('an old build wrote after the migration read the record: the fingerprint differs, so pre-v4 is pending and is imported (M2)', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a'), memoir('b')]) }])
  installWindow(browser)
  const one = page(browser, { hook: false })
  committed(await one.migration.migrate())
  // An old tab saves a new memoir and edits one before the retire.
  await p1aSave(browser, (memoirs) => [...memoirs.map((m) => (m.id === 'a' ? edited(m) : m)), memoir('late', { updatedAt: LATER })])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.retire, 'collected')
  assert.equal(outcome.snapshots, 1, 'pre-v4 was not "verified": it holds more than the migration read')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'late'])
  assert.equal(body(browser.idb, 'a').title, 'Title of a (edited)')
  assert.equal(importsOf(browser.idb).preV4, 'done')
  assert.deepEqual(outcome.totals, { ...outcome.totals, added: 1, updated: 1, unchanged: 1 })
})

test('no live record and no sentinel yet (a fresh library): the sentinel is installed and memoir.client created', async () => {
  const browser = createFakeBrowser()
  installWindow(browser)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.equal(result.origin, 'fresh')
  assert.equal(result.retired, true)
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.equal(libraryOf(browser.idb).sentinelAt, (clientView(browser.idb).get(LIVE) as { v4: { at: string } }).v4.at)
  assert.equal(importsOf(browser.idb).preV4, 'none')
  assert.deepEqual(clientKeys(browser.idb), [LIVE])
})

test('a fresh library claimed by the facade (no migration, no imports) gets its imports record, with the ids remove left waiting', async () => {
  const browser = createFakeBrowser()
  installWindow(browser)
  const one = page(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('scrub', ['gone-early'])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.retire, 'sentinel-installed')
  assert.deepEqual(importsOf(browser.idb), { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: ['gone-early'] })
  assert.equal(metaValue(browser.idb, 'scrub'), undefined)
})

test('a migrated library with no imports record is damage, never preV4 none: nothing is retired or imported', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const one = page(browser, { hook: false })
  committed(await one.migration.migrate())
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).delete('imports')
  const before = clientSnapshot(browser.idb)
  assert.deepEqual(await one.imports.run(), { result: 'skipped', reason: 'damaged' })
  assert.deepEqual(clientSnapshot(browser.idb), before)
})

test('the gates: not authoritative, a newer format, a clear in progress and an older build\'s Delete all marker skip everything', async () => {
  // Not authoritative: the old record is still the library.
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const one = page(browser)
  assert.deepEqual(await one.imports.run(), { result: 'skipped', reason: 'not-authoritative' })
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  assert.deepEqual(await one.imports.run(), { result: 'skipped', reason: 'not-authoritative' })
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), false)

  const other = createFakeBrowser()
  const two = await retired(other, STANDARD())
  const library = libraryOf(other.idb)
  // A newer format.
  view(other.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...library, format: 2 })
  assert.deepEqual(await two.imports.run(), { result: 'skipped', reason: 'newer-format' })
  view(other.idb, LIBRARY_DB_NAME, STORE_META).set('library', library)
  // A Delete all that has begun.
  view(other.idb, LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: 'v2:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a12', at: SEEDED_AT, mode: 'authoritative' })
  assert.deepEqual(await two.imports.run(), { result: 'skipped', reason: 'clear-pending' })
  view(other.idb, LIBRARY_DB_NAME, STORE_META).delete(CLEAR_INTENT_KEY)
  other.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, 'v2:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a12')
  assert.deepEqual(await two.imports.run(), { result: 'skipped', reason: 'clear-pending' })
  other.localStorage.data.delete(LIBRARY_PENDING_CLEAR_KEY)
  // An older build's Delete all that has not been replayed: a sentinel written now would be wiped by the replay.
  other.localStorage.data.set(OLD_LAYOUT.pendingClearKey, V1_MARKER)
  assert.deepEqual(await two.imports.run(), { result: 'skipped', reason: 'old-clear-pending' })
  other.localStorage.data.delete(OLD_LAYOUT.pendingClearKey)
  assert.equal(done(await two.imports.run()).retire, 'already')
})

test('no live record after a sentinel was written is an older build\'s Delete all: the retire leaves it to 3.11', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  clientView(browser.idb).delete(LIVE)
  const before = everything(browser)
  assert.equal(done(await one.imports.run()).retire, 'gone')
  assert.deepEqual(everything(browser), before, 'no sentinel is put back over what the person deleted')
})

test('no live record before any sentinel: what was in the inbox is stale and is held, never imported (the 3.5 table)', async () => {
  const browser = createFakeBrowser()
  // An older build's Delete all replay removed the live key; pre-v4 and an inbox key were left behind.
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER })]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  assert.equal(importsOf(browser.idb).preV4, 'ignored')
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true, 'the sentinel was installed')
  assert.deepEqual(importsOf(browser.idb).held, [{ inboxKey: PRE_V4, reason: 'stale-source', count: 1 }, { inboxKey: `${INBOX}x1`, reason: 'stale-source', count: 1 }], 'the ignored pre-v4 is asked about too')
  const outcome = done(await one.imports.run())
  assert.equal(outcome.snapshots, 0)
  assert.deepEqual(libraryIds(browser.idb), [])
  assert.deepEqual(noticesOf(browser.idb).filter((notice) => notice.kind === 'old-held'), [{ kind: 'old-held', at: new Date(T0).toISOString(), count: 2, state: 'open' }])
  assert.ok(inboxKeys(browser.idb).includes(`${INBOX}x1`), 'the key stays until the person answers')
})

test('every build old enough to be a problem sees one notice memoir and nothing else after the retire, and never writes memoir.library', async () => {
  const browser = createFakeBrowser()
  await retired(browser, STANDARD())
  const library = librarySnapshot(browser.idb)
  assert.deepEqual(await oldBuildReads(browser), [NOTICE_MEMOIR_ID])
  assert.deepEqual(await step2Reads(browser), [NOTICE_MEMOIR_ID])
  assert.deepEqual(await step1Reads(browser), [NOTICE_MEMOIR_ID])
  assert.deepEqual(librarySnapshot(browser.idb), library, 'reading wrote nothing to memoir.library')
})

// ---------------------------------------------------------------------------------------------------
// Helpers for what an older build leaves behind

/** An older build's record over the sentinel or the live key, as that build would write it. */
function writeLive(browser: Browser, records: unknown[], updatedAt = LATER): void {
  clientView(browser.idb).set(LIVE, oldRecord(records, updatedAt))
}

function noticeMemoir(): Record<string, unknown> {
  return buildSentinel({ at: SEEDED_AT, migrationId: 'x' }).memoirs[0] as unknown as Record<string, unknown>
}

async function summaryOf(one: Page, id: string) {
  const found = (await one.library.list()).summaries.find((summary) => summary.id === id)
  assert.ok(found, `${id} is listed`)
  return found
}

// ---------------------------------------------------------------------------------------------------
// The inbox (3.6 "Every run" 3 and 4)

test('M1: two writes of an older build before any import: both inbox keys exist, neither is overwritten, both import, junk goes to salvage', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER })])
  await one.imports.onCommitted()
  const first = inboxKeys(browser.idb)
  assert.equal(first.length, 1, 'pre-v4 is taken, so the snapshot is an inbox key')
  const firstValue = structuredClone(clientView(browser.idb).get(first[0]))
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true, 'the sentinel went back in the same transaction')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'], 'nothing was imported yet')

  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n2', { updatedAt: LATER })])
  const live = clientView(browser.idb).get(LIVE) as { memoirs: unknown[] }
  clientView(browser.idb).set(LIVE, { ...live, memoirs: [...live.memoirs, { id: 'bad', title: 'Secret title' }] })
  await one.imports.onCommitted()
  const both = inboxKeys(browser.idb)
  assert.equal(both.length, 2)
  assert.ok(both.includes(first[0]))
  assert.deepEqual(clientView(browser.idb).get(first[0]), firstValue, 'the first key was not overwritten')

  const outcome = done(await one.imports.run())
  assert.equal(outcome.snapshots, 2)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'n1', 'n2'])
  assert.deepEqual(inboxKeys(browser.idb), [], 'each key is deleted after its import committed')
  assert.deepEqual(salvageIds(browser.idb), ['bad'], 'an unreadable record goes to salvage and does not block the rest')
  assert.equal(outcome.totals.salvaged, 1)
})

test('an inbox key that is taken is never reused: a snapshot of the same fingerprint gets the next key', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER })])
  await one.imports.onCommitted()
  const [taken] = inboxKeys(browser.idb)
  const value = structuredClone(clientView(browser.idb).get(taken))
  // The very same snapshot comes again (an older tab that did not notice): same fingerprint, same candidate key.
  clientView(browser.idb).set(LIVE, value)
  await one.imports.onCommitted()
  const keys = inboxKeys(browser.idb)
  assert.equal(keys.length, 2)
  assert.deepEqual(clientView(browser.idb).get(taken), value)
})

test('the run takes the Web Lock exactly once (it is not reentrant), however many snapshots it imports', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER })])
  const grants = browser.locks.grants
  done(await one.imports.run())
  assert.equal(browser.locks.grants, grants + 1)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'n1'])
})

// ---------------------------------------------------------------------------------------------------
// Import rules (3.6 "Import rules")

function seedWithUnknowns(): unknown[] {
  return [
    {
      ...memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25', people: ['Ann'] }),
      mystery: { deep: [1, { x: 2 }] },
      assets: [{ ...photo('asset-1', 'ax'), secretAsset: 'keep me' }, photo('asset-2', 'ay')],
      sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'c', body: 'b', hiddenSection: 7 }],
      _w: { build: 'old', fields: ['id', 'title'] },
    },
    memoir('b'),
  ]
}

test('a newer copy replaces the memoir with the P1a recursion: unknown keys, nested ones included, survive; an older or equal one changes nothing', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  const before = structuredClone(record(browser.idb, 'b'))
  // A stale tab of a build without P1a: it dropped everything it does not know, and edited a.
  writeLive(browser, [edited(memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25' })), memoir('b')])
  const outcome = done(await one.imports.run())
  assert.deepEqual(outcome.totals, { ...outcome.totals, updated: 1, unchanged: 1, added: 0 })
  const stored = body(browser.idb, 'a')
  assert.equal(stored.title, 'Title of a (edited)')
  assert.equal(stored.updatedAt, LATER)
  assert.deepEqual(stored.mystery, { deep: [1, { x: 2 }] }, 'a top-level unknown key survives')
  assert.equal((stored.assets as Array<Record<string, unknown>>)[0].secretAsset, 'keep me', 'and one nested in an asset')
  assert.equal((stored.sections as Array<Record<string, unknown>>)[0].hiddenSection, 7, 'and one nested in a section')
  assert.deepEqual(stored.people, ['Ann'], 'a field the old build cannot represent is kept')
  assert.equal(record(browser.idb, 'a')?.rev, 2)
  assert.equal((stored._w as { build: string }).build, BUILD, 'the record is stamped by this build, which wrote it')
  assert.deepEqual(record(browser.idb, 'b'), before, 'an equal copy changes nothing')
  assert.equal(libraryOf(browser.idb).stats.memoirs, 2)
  // The photos of the replaced memoir are still there and read back as they were.
  const loaded = await one.library.load('a')
  assert.equal(loaded?.assets[0].dataUrl, photo('asset-1', 'ax').dataUrl)
  assert.equal(importsOf(browser.idb).seen.a.includes('mystery'), false, 'seen is the field names of the old-side version just imported')

  // An older copy later (the tab that lost the race) changes nothing either.
  writeLive(browser, [memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25' })], '2026-06-03T00:00:00.000Z')
  const snapshot = structuredClone(record(browser.idb, 'a'))
  const again = done(await one.imports.run())
  assert.equal(again.totals.updated, 0)
  assert.deepEqual(record(browser.idb, 'a'), snapshot)
})

test('a newer copy that edits a photo\'s name and a section\'s caption keeps the stored entries\' unknown keys (the entry is merged, not replaced)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  const x = edited(memoir('a', {
    accentColor: '#aabbcc',
    dayDate: '2026-04-25',
    assets: [{ ...photo('asset-1', 'ax'), name: 'renamed.jpg' }, photo('asset-2', 'ay')],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'a new caption', body: 'b' }],
  }))
  writeLive(browser, [x, memoir('b')])
  assert.equal(done(await one.imports.run()).totals.updated, 1)
  const stored = body(browser.idb, 'a')
  const photos = stored.assets as Array<Record<string, unknown>>
  const sections = stored.sections as Array<Record<string, unknown>>
  assert.equal(photos[0].name, 'renamed.jpg', 'the edit is in')
  assert.equal(sections[0].caption, 'a new caption', 'the edit is in')
  assert.equal(photos[0].secretAsset, 'keep me', 'the photo\'s unknown key survived its edit')
  assert.equal(sections[0].hiddenSection, 7, 'and the section\'s')
})

test('a newer copy that carries an unknown top-level key keeps its own value of it, not the older version\'s', async () => {
  // Fuzz seed 1235 (locks and lease), invariant no-field-stripped: the library kept the older version's futureField.
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  // A stale tab of a P1a build edited a and, as P1a does, wrote the key back with the value it holds now.
  const x = { ...edited(memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25' })), mystery: { deep: ['newer'] }, onlyNewer: 3 }
  writeLive(browser, [x, memoir('b')])
  done(await one.imports.run())
  const stored = body(browser.idb, 'a')
  assert.deepEqual(stored.mystery, { deep: ['newer'] }, 'the value of the newer version wins')
  assert.equal(stored.onlyNewer, 3, 'and a key only it has is kept')
})

test('N2: a stamped record deletes a field that is in its writer stamp, and keeps one the writer did not know', async () => {
  const stamped = (fields: readonly string[]) => ({ build: 'p1a', fields: [...fields] })
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  const x = { ...edited(memoir('a', { dayDate: '2026-04-25' })), _w: stamped(KNOWN_MEMOIR_FIELDS) }
  writeLive(browser, [x, memoir('b')])
  done(await one.imports.run())
  const first = body(browser.idb, 'a')
  assert.equal('accentColor' in first, false, 'the writer knew accentColor: its absence is a real delete')
  assert.equal(first.dayDate, '2026-04-25')
  assert.equal('people' in first, false, 'people is in the writer\'s list and absent from the record: deleted too')

  // A writer that did not know `people`: its absence says nothing.
  const other = createFakeBrowser()
  const two = await retired(other, seedWithUnknowns())
  const narrow = { ...edited(memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25' })), _w: stamped(KNOWN_MEMOIR_FIELDS.filter((field) => field !== 'people')) }
  writeLive(other, [narrow, memoir('b')])
  done(await two.imports.run())
  assert.deepEqual(body(other.idb, 'a').people, ['Ann'], 'a field not in `_w.fields` is kept')
  assert.equal(body(other.idb, 'a').accentColor, '#aabbcc')
})

test('N2: a record with no stamp deletes only a field the previous old-side version had and the step 1 build knows', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  // Step 1 style: no stamp; accentColor and people missing (step 1 cannot represent people, so that one is kept).
  writeLive(browser, [edited(memoir('a', { dayDate: '2026-04-25' })), memoir('b')])
  done(await one.imports.run())
  const stored = body(browser.idb, 'a')
  assert.equal('accentColor' in stored, false, 'seen had it and step 1 knows it: a deliberate clear')
  assert.deepEqual(stored.people, ['Ann'], 'seen had it but step 1 cannot represent it: kept')
  assert.ok(STEP1_FIELDS.includes('accentColor') && !STEP1_FIELDS.includes('people'))

  // A field the library gained after the migration (never in `seen`) is kept.
  const other = createFakeBrowser()
  const two = await retired(other, [memoir('a'), memoir('b')])
  const loaded = await two.library.load('a')
  assert.ok(loaded)
  await two.library.save({ draft: { ...loaded, accentColor: '#112233', updatedAt: '2026-05-15T00:00:00.000Z' }, base: loaded })
  writeLive(other, [edited(memoir('a')), memoir('b')])
  done(await two.imports.run())
  assert.equal(body(other.idb, 'a').accentColor, '#112233', 'not in seen: the absence is not a clear')
  assert.equal(body(other.idb, 'a').title, 'Title of a (edited)')
})

test('N2: an untouched record keeps its old stamp, and the notice memoir is ignored while unchanged', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  writeLive(browser, [noticeMemoir(), { ...memoir('a'), _w: { build: 'p1a', fields: ['id'] } }, memoir('b')], '2026-05-02T00:00:00.000Z')
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.added + outcome.totals.updated + outcome.totals.noticeCopies, 0)
  assert.equal((body(browser.idb, 'a')._w as { build: string }).build, 'old', 'the library record is untouched, stamp and all')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b'])
})

test('N2: the notice memoir edited by an old build is imported as a new memoir under a fresh id, once', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const typed = { ...noticeMemoir(), notes: 'My own words, typed in an old build.', updatedAt: LATER }
  writeLive(browser, [typed])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.noticeCopies, 1)
  const fresh = libraryIds(browser.idb).filter((id) => !['a', 'b', 'c'].includes(id))
  assert.equal(fresh.length, 1)
  assert.notEqual(fresh[0], NOTICE_MEMOIR_ID)
  assert.equal(body(browser.idb, fresh[0]).notes, 'My own words, typed in an old build.')
  assert.equal(body(browser.idb, fresh[0]).id, fresh[0])
  // The same edit arriving again (another snapshot of it) is the same copy.
  writeLive(browser, [typed])
  const again = done(await one.imports.run())
  assert.equal(again.totals.noticeCopies, 0)
  assert.deepEqual(libraryIds(browser.idb).filter((id) => !['a', 'b', 'c'].includes(id)), fresh)
})

test('a tombstone keeps a deleted memoir out, and an edit made after the delete brings it back (3.6 Tombstone)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  assert.deepEqual(tombstones(browser.idb).map(({ id }) => id), ['b'])
  writeLive(browser, STANDARD())
  const first = done(await one.imports.run())
  assert.equal(first.totals.deleted, 1)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'c'], 'b stays deleted')
  assert.equal(importsOf(browser.idb).scrub.includes('b'), true)

  writeLive(browser, [edited(memoir('b'))])
  const second = done(await one.imports.run())
  assert.equal(second.totals.added, 1)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'], 'an edit is never discarded')
  assert.deepEqual(tombstones(browser.idb), [], 'the tombstone it passed is cleared, as a save does')
  assert.equal(body(browser.idb, 'b').title, 'Title of b (edited)')
})

test('M7: a library with duplicate ids, then a snapshot that edits one of them: matched on id plus updatedAt, then on the fingerprint, else added as new; nothing is replaced', async () => {
  const browser = createFakeBrowser()
  const dupA = memoir('dup', { title: 'First of dup' })
  const dupB = memoir('dup', { title: 'Second of dup', updatedAt: '2026-04-26T12:00:00.000Z', assets: [photo('asset-1', 'otherphoto')] })
  const one = await retired(browser, [dupA, dupB, memoir('z')])
  const renamed = importsOf(browser.idb).renamed
  assert.equal(renamed.length, 2)
  assert.ok(renamed.find((entry) => entry.newId !== null)?.newId)
  const idsBefore = libraryIds(browser.idb)
  const snapshotsBefore = idsBefore.map((id) => structuredClone(record(browser.idb, id)))

  // A stale tab saves the list it had: the keeper and the second copy as they were. Both match, nothing is added.
  writeLive(browser, [dupA, dupB, memoir('z')])
  const same = done(await one.imports.run())
  assert.equal(same.totals.added + same.totals.renamed + same.totals.updated, 0)
  assert.deepEqual(libraryIds(browser.idb), idsBefore)

  // A match on the fingerprint when the id plus updatedAt cannot decide (the recorded time is not the copy's).
  const original = importsOf(browser.idb)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...original, renamed: original.renamed.map((entry) => ({ ...entry, updatedAt: 'not a time' })) })
  writeLive(browser, [dupA, dupB, memoir('z')])
  assert.equal(done(await one.imports.run()).totals.renamed, 0)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', original)

  // An edit of that id, in a build that knows nothing of the rename: added as a new memoir; neither copy is replaced.
  writeLive(browser, [edited(dupA, { title: 'Edited dup' }), memoir('z')])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.renamed, 1)
  const added = libraryIds(browser.idb).filter((id) => !idsBefore.includes(id))
  assert.equal(added.length, 1)
  assert.equal(body(browser.idb, added[0]).title, 'Edited dup')
  assert.equal(body(browser.idb, added[0]).id, added[0])
  for (const [index, id] of idsBefore.entries()) assert.deepEqual(record(browser.idb, id), snapshotsBefore[index], `${id} is not replaced`)
  assert.equal(importsOf(browser.idb).renamed.length, 3, 'the new copy is recorded, so the same edit again is that copy')
  writeLive(browser, [edited(dupA, { title: 'Edited dup' }), memoir('z')])
  assert.equal(done(await one.imports.run()).totals.renamed, 0)
  assert.equal(libraryIds(browser.idb).length, idsBefore.length + 1)
})

// ---------------------------------------------------------------------------------------------------
// Deletions are never inferred (N1) and the watermark (M5)

function thirty(): Memoir[] {
  return Array.from({ length: 30 }, (_, index) => memoir(`m${String(index).padStart(2, '0')}`, {}, 8))
}

test('N1 (a): after the retire, a build that saves one memoir has the notice id in its snapshot, so the base is empty: 30 source memoirs, none proposed', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, thirty())
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('fresh-one', { updatedAt: LATER })])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.added, 1)
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-removed'), false, 'step 2 plus P1a: no old-removed candidates')
  assert.equal(libraryIds(browser.idb).length, 31)
  // The same through the build without P1a.
  const other = createFakeBrowser()
  const two = await retired(other, thirty())
  await step2Save(other, (memoirs) => [...memoirs, memoir('fresh-two', { updatedAt: LATER })])
  done(await two.imports.run())
  assert.equal(noticesOf(other.idb).some((notice) => notice.kind === 'old-removed'), false)
  assert.equal(libraryIds(other.idb).length, 31)
})

test('N1 (b): a stale step-1 tab that still holds the 30-memoir list deletes D and saves: the candidates are exactly {D}, the new memoir is not proposed, and Remove tombstones D and nothing else', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const stale = await step1Load(browser)
  assert.equal(stale.length, 30)
  const one = page(browser)
  committed(await one.migration.migrate())
  const sourceBefore = structuredClone(importsOf(browser.idb).source)
  // The library gains a memoir after the migration, then the stale tab saves its list without m07.
  await one.library.save({ draft: memoir('brand-new', { updatedAt: LATER }), base: null })
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07'))
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.updated + outcome.totals.added, 0, 'a deletion is not an action')
  assert.equal(libraryIds(browser.idb).length, 31, 'nothing was deleted')
  const notice = noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')
  assert.deepEqual(notice, { kind: 'old-removed', at: new Date(T0).toISOString(), ids: ['m07'], state: 'open' })
  assert.deepEqual(importsOf(browser.idb).source, sourceBefore, 'the base is never replaced by a snapshot')

  const answered = await one.imports.answerOldRemoved('remove')
  assert.deepEqual(answered, { result: 'done', count: 1, skipped: 0 })
  assert.equal(libraryIds(browser.idb).includes('m07'), false)
  assert.equal(libraryIds(browser.idb).includes('brand-new'), true)
  assert.equal(libraryIds(browser.idb).length, 30)
  assert.deepEqual(tombstones(browser.idb).map(({ id }) => id), ['m07'])
  assert.equal(noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')?.state, 'removed')
})

test('N1: a sealed memoir is never a candidate: a stale step 1 tab could not read its envelope, so its list says nothing about it', async () => {
  const browser = createFakeBrowser()
  const memoirs = thirty()
  const sealed = wrapStoredBody({ ...memoirs[3]!, sealedUntil: '2999-01-01' })
  assert.ok(sealed)
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(memoirs.map((one, index) => (index === 3 ? sealed : one))) }])
  installWindow(browser)
  const stale = await step1Load(browser)
  assert.equal(stale.length, 29, 'step 1 does not show the sealed one')
  const one = page(browser)
  committed(await one.migration.migrate())
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07'))
  done(await one.imports.run())
  const notice = noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')
  assert.deepEqual(notice?.kind === 'old-removed' ? notice.ids : null, ['m07'])
  await one.imports.answerOldRemoved('remove')
  assert.equal(libraryIds(browser.idb).includes(memoirs[3]!.id), true, 'the sealed memoir is still here')

  // Its deletion alone asks nothing.
  const other = createFakeBrowser()
  seedClient(other.idb, [{ key: LIVE, value: oldRecord(memoirs.map((entry, index) => (index === 3 ? sealed : entry))) }])
  installWindow(other)
  const list = await step1Load(other)
  const two = page(other)
  committed(await two.migration.migrate())
  await step1Write(other, list)
  done(await two.imports.run())
  assert.equal(noticesOf(other.idb).some((entry) => entry.kind === 'old-removed'), false)
})

test('N1: Keep is remembered: the same absence in the next snapshot is not proposed again', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const stale = await step1Load(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07'))
  done(await one.imports.run())
  assert.deepEqual(await one.imports.answerOldRemoved('keep'), { result: 'done', count: 1, skipped: 0 })
  assert.deepEqual(importsOf(browser.idb).declined, [`m07@${(record(browser.idb, 'm07') as MemoirRecord).updatedAt}`], 'the version that was kept')
  assert.equal(libraryIds(browser.idb).includes('m07'), true)
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07'))
  done(await one.imports.run())
  assert.equal(noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')?.state, 'kept', 'no new notice')
  // A different absence is a new question.
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07' && id !== 'm08'))
  done(await one.imports.run())
  assert.deepEqual(noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed'), { kind: 'old-removed', at: new Date(T0).toISOString(), ids: ['m08'], state: 'open' })
})

test('N1: a snapshot that shares no id with the source, an edited-since memoir, a record that cannot be read, and a scrubbed id are never candidates', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, thirty())
  // A different lineage (another library on the old side): no shared id.
  writeLive(browser, [memoir('elsewhere-1', { updatedAt: LATER }), memoir('elsewhere-2', { updatedAt: LATER })])
  done(await one.imports.run())
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-removed'), false)
  assert.equal(libraryIds(browser.idb).length, 32)

  // The snapshot is of the old library's lineage; the person edited m03 here since, an unreadable record stands for m04, m05 was scrubbed.
  const m03 = await one.library.load('m03')
  assert.ok(m03)
  await one.library.save({ draft: { ...m03, title: 'Edited here', updatedAt: LATER }, base: m03 })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['m05'] })
  const rest = thirty().filter(({ id }) => !['m03', 'm04', 'm05', 'm09'].includes(id))
  writeLive(browser, [...rest, { id: 'm04', title: 'broken record' }])
  done(await one.imports.run())
  const notice = noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')
  assert.deepEqual(notice?.kind === 'old-removed' ? notice.ids : null, ['m09'], 'only m09: the others are edited here, unreadable there or already deleted here')
})

test('M5: an older build\'s deletion produces the old-removed notice and no deletion, through the real step 1 build', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const tab = await step1Load(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  await step1Write(browser, tab.filter(({ id }) => id !== 'b'))
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])
  assert.deepEqual(noticesOf(browser.idb).map((notice) => notice.kind), ['old-removed'])
  assert.deepEqual(tombstones(browser.idb), [])
})

test('M5: a stale step-1 tab after a new-layout Delete all produces old-held, not a resurrected library; Add and Remove are the person\'s', async () => {
  for (const answer of ['add', 'remove'] as const) {
    const browser = createFakeBrowser()
    seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
    installWindow(browser)
    const tab = await step1Load(browser)
    const one = page(browser)
    committed(await one.migration.migrate())
    await one.clear.deleteAll()
    assert.deepEqual(libraryIds(browser.idb), [])
    await step1Write(browser, tab)
    const outcome = done(await one.imports.run())
    assert.equal(outcome.totals.held, 3)
    assert.deepEqual(libraryIds(browser.idb), [], 'nothing came back')
    const held = importsOf(browser.idb).held
    assert.equal(held.length, 1)
    assert.equal(held[0].reason, 'older-than-clear')
    assert.equal(held[0].count, 3)
    assert.ok(clientKeys(browser.idb).includes(held[0].inboxKey), 'the key stays')
    assert.deepEqual(noticesOf(browser.idb).find((notice) => notice.kind === 'old-held'), { kind: 'old-held', at: new Date(T0).toISOString(), count: 3, state: 'open' })
    // Without an answer nothing happens, however often it runs.
    done(await one.imports.run())
    assert.deepEqual(libraryIds(browser.idb), [])
    assert.equal(importsOf(browser.idb).held.length, 1)

    const result = await one.imports.answerOldHeld(answer)
    assert.equal(result.result, 'done')
    assert.deepEqual(libraryIds(browser.idb), answer === 'add' ? ['a', 'b', 'c'] : [])
    assert.deepEqual(inboxKeys(browser.idb), [], 'no inbox key is left once answered')
    assert.equal(importsOf(browser.idb).preV4, 'done', 'pre-v4 stays as the archive until a scrub, but is owed no longer')
    assert.deepEqual(importsOf(browser.idb).held, [])
    assert.equal((noticesOf(browser.idb).find((notice) => notice.kind === 'old-held') as { state: string }).state, answer === 'add' ? 'added' : 'removed')
    // Answered: the memoirs are the person's again (or gone), and a second run does not hold them.
    done(await one.imports.run())
    assert.deepEqual(libraryIds(browser.idb), answer === 'add' ? ['a', 'b', 'c'] : [])
  }
})

test('M5: a snapshot that holds old memoirs and one made after the Delete all: the new one is imported now, the old ones wait', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, [...STANDARD(), memoir('after', { updatedAt: LATER })])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.added, 1)
  assert.equal(outcome.totals.held, 3)
  assert.deepEqual(libraryIds(browser.idb), ['after'])
  assert.equal(importsOf(browser.idb).held[0].count, 3)
  // Remove drops the old ones; what was written after the Delete all is kept.
  await one.imports.answerOldHeld('remove')
  assert.deepEqual(libraryIds(browser.idb), ['after'])
})

test('a new Delete all clears held snapshots and their notice', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, STANDARD())
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.length, 1)
  await one.clear.deleteAll()
  assert.deepEqual(importsOf(browser.idb).held, [])
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-held'), false)
})


// ---------------------------------------------------------------------------------------------------
// Stale-source answers (3.5 table), the localStorage keys (3.6 step 4)

function staleSourceBrowser(): { browser: Browser; page: Page } {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER })]) },
  ])
  installWindow(browser)
  return { browser, page: page(browser) }
}

test('stale-source snapshots are the person\'s: Add imports them, Remove deletes them, and nothing happens without an answer', async () => {
  for (const answer of ['add', 'remove'] as const) {
    const { browser, page: one } = staleSourceBrowser()
    committed(await one.migration.migrate())
    done(await one.imports.run())
    assert.deepEqual(libraryIds(browser.idb), [])
    assert.deepEqual(await one.imports.answerOldHeld(answer), { result: 'done', count: 2, skipped: 0 })
    assert.deepEqual(libraryIds(browser.idb), answer === 'add' ? ['inboxed', 'old-a'] : [])
    assert.deepEqual(inboxKeys(browser.idb), [])
    if (answer === 'remove') assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('old-a'), false, 'Remove takes the old copy off the disk too')
    assert.deepEqual(importsOf(browser.idb).held, [])
    assert.equal((noticesOf(browser.idb).find((notice) => notice.kind === 'old-held') as { state: string }).state, answer === 'add' ? 'added' : 'removed')
    assert.deepEqual(await one.imports.answerOldHeld(answer), { result: 'skipped', reason: 'no-notice' })
  }
})

const LS_V2 = OLD_LAYOUT.localStorageKeys[0]
const LS_V1 = OLD_LAYOUT.localStorageKeys[1]

function fallback(records: unknown[], revision: string | undefined, version = 2): string {
  return JSON.stringify({ version, updatedAt: LATER, ...(revision ? { fallbackRevision: revision } : {}), memoirs: records })
}

test('a localStorage fallback copy is collected as an inbox key, imported, and removed only after that; its revision goes to the sentinel', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('a'), memoir('ls1', { updatedAt: LATER })], 'r9'))
  const outcome = done(await one.imports.run())
  assert.equal(outcome.localCollected, 1)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'ls1'])
  assert.equal(browser.localStorage.data.has(LS_V2), false)
  assert.equal((clientView(browser.idb).get(LIVE) as { fallbackRevision?: string }).fallbackRevision, 'r9', 'an older build cannot prefer a stale fallback')
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.equal(importsOf(browser.idb).lastFallbackRevision, 'r9')
  assert.deepEqual(inboxKeys(browser.idb), [])

  // The same revision again (a page that wrote the key a second time) is only removed, never imported twice.
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls2', { updatedAt: LATER })], 'r9'))
  const again = done(await one.imports.run())
  assert.equal(again.localCollected, 0)
  assert.equal(browser.localStorage.data.has(LS_V2), false)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'ls1'])

  // A new revision and the v1 key are imported the same way; text that is not JSON is kept in salvage.
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls3', { updatedAt: LATER })], 'r10'))
  browser.localStorage.data.set(LS_V1, JSON.stringify(oldRecord([memoir('ls-v1', { updatedAt: LATER })])))
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'ls-v1', 'ls1', 'ls3'])
  assert.equal(importsOf(browser.idb).lastFallbackRevision, 'r10')
  browser.localStorage.data.set(LS_V1, '{{ not json')
  done(await one.imports.run())
  assert.equal(browser.localStorage.data.has(LS_V1), false)
  assert.equal(salvageIds(browser.idb).length, 1, 'the text is kept')
})

test('a localStorage copy waits while the live record is not a sentinel: it is never put in front of an older build\'s write', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls1', { updatedAt: LATER })], 'r1'))
  writeLive(browser, [memoir('a')])
  done(await one.imports.run())
  // The run collected the live record first (back to a sentinel), then the key.
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'ls1'])
  assert.equal(browser.localStorage.data.has(LS_V2), false)
})

// ---------------------------------------------------------------------------------------------------
// Scrub (3.6 "Privacy of deleted memoirs")

function withJunk(): unknown[] {
  return [...STANDARD(), { id: 'bad', title: 'Secret of a broken record' }]
}

test('scrub rewrites pre-v4 in place and removes salvage records with their index entries in one transaction; the lists are drained', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, withJunk())
  assert.deepEqual(salvageIds(browser.idb), ['bad'])
  assert.equal((metaValue<unknown[]>(browser.idb, 'salvage-index') ?? []).length, 1)
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: [...importsOf(browser.idb).scrub, 'bad'] })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('scrub', ['never-there'])

  const outcome = await one.imports.scrub()
  assert.deepEqual(outcome, { result: 'done', ids: ['b', 'bad', 'never-there'], preV4: true, held: 0, salvage: 1 })
  const rest = (clientView(browser.idb).get(PRE_V4) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id)
  assert.deepEqual(rest, ['a', 'c'])
  assert.deepEqual(salvageIds(browser.idb), [])
  assert.deepEqual(metaValue(browser.idb, 'salvage-index'), [])
  assert.deepEqual(importsOf(browser.idb).scrub, [])
  assert.equal(metaValue(browser.idb, 'scrub'), undefined)
  assert.deepEqual(tombstones(browser.idb).map(({ id }) => id), ['b'], 'the tombstone is the long memory')

  const settled = everything(browser)
  assert.deepEqual(await one.imports.scrub(), { result: 'done', ids: [], preV4: false, held: 0, salvage: 0 })
  assert.deepEqual(everything(browser), settled, 'a second scrub writes nothing')
  // A memoir deleted later and scrubbed again: pre-v4 loses it too, and then holds only what is still wanted.
  const c = await summaryOf(one, 'c')
  await one.library.remove('c', c.updatedAt, c.rev)
  assert.equal((await one.imports.scrub()).result, 'done')
  assert.deepEqual((clientView(browser.idb).get(PRE_V4) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id), ['a'])
})

test('a scrub before the first retire keeps the ids until the retire has copied the live record into pre-v4, and the next scrub takes them out (seed 30632 of the sweep after 5d)', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  // The migration committed and stopped before its retire: the live record is still the older build's, and it holds `b`.
  const one = page(browser, { hook: false, migration: { onCommitted: () => { throw new TypeError('boom') } } })
  assert.equal(committed(await one.migration.migrate()).retired, false)
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)

  // Nothing to rewrite yet: `pre-v4` does not exist. The ids must not be dropped from the lists, or the retire below would copy `b` in for good.
  const early = await one.imports.scrub()
  assert.deepEqual(early, { result: 'done', ids: ['b'], preV4: false, held: 0, salvage: 0 })
  assert.deepEqual([...importsOf(browser.idb).scrub, ...(metaValue<string[]>(browser.idb, 'scrub') ?? [])].includes('b'), true, 'b is still waiting to be scrubbed')

  assert.equal(done(await one.imports.run()).retire, 'collected')
  assert.deepEqual((clientView(browser.idb).get(PRE_V4) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id), ['a', 'b', 'c'], 'the retire copied the whole old record')
  const late = await one.imports.scrub()
  assert.deepEqual(late, { result: 'done', ids: ['b'], preV4: true, held: 0, salvage: 0 })
  assert.deepEqual((clientView(browser.idb).get(PRE_V4) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id), ['a', 'c'], 'the removed memoir is not left in pre-v4')
  assert.deepEqual(importsOf(browser.idb).scrub, [])
  assert.equal(metaValue(browser.idb, 'scrub'), undefined)
})

test('a tombstoned memoir that a later snapshot carries into a held inbox key is scrubbed from it too (review of the sweep after 5d)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  // A stale tab writes the list it had, with one memoir the library has never seen. The three old ones are held (older than the Delete all); the new one is added.
  const stale = () => [memoir('a'), memoir('b'), memoir('c'), memoir('after', { title: 'the words of the removed memoir', updatedAt: LATER })]
  writeLive(browser, stale())
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['after'])
  const after = await summaryOf(one, 'after')
  await one.library.remove('after', after.updatedAt, after.rev)
  assert.equal((await one.imports.scrub()).result, 'done')
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('the words of the removed memoir'), false, 'the first scrub took it out of pre-v4')
  assert.deepEqual(importsOf(browser.idb).scrub, [], 'and released the id')

  // The same stale tab writes the same list again: it is retired into an inbox key (pre-v4 is taken), the removed memoir is skipped by its
  // tombstone, and the three held ones keep the key. The key still has the removed memoir's text, so its id is back on the list.
  writeLive(browser, stale())
  done(await one.imports.run())
  assert.equal(inboxKeys(browser.idb).length, 1, 'the held snapshot stays in an inbox key')
  assert.deepEqual(libraryIds(browser.idb), [], 'the removed memoir did not come back')
  assert.deepEqual(importsOf(browser.idb).scrub, ['after'])
  assert.equal(JSON.stringify(clientView(browser.idb).get(inboxKeys(browser.idb)[0])).includes('the words of the removed memoir'), true, 'until the scrub')

  const outcome = await one.imports.scrub()
  assert.deepEqual(outcome, { result: 'done', ids: ['after'], preV4: false, held: 1, salvage: 0 })
  const text = JSON.stringify(clientView(browser.idb).values())
  assert.equal(text.includes('the words of the removed memoir'), false, 'no copy of the removed memoir is left in memoir.client')
  assert.deepEqual(importsOf(browser.idb).held.map(({ count }) => count), [3, 3], 'the held ones (pre-v4 and the inbox key) still wait for their answer')
  assert.deepEqual(importsOf(browser.idb).scrub, [])
})

/** What the text of `memoir.client` still says of a memoir. */
function clientHas(browser: Browser, words: string): boolean {
  return JSON.stringify(clientView(browser.idb).values()).includes(words)
}

test('a removed memoir in a stale localStorage copy that is held is scrubbed from it (seed 110566)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const c = await summaryOf(one, 'c')
  await one.library.remove('c', c.updatedAt, c.rev)
  assert.equal((await one.imports.scrub()).result, 'done')
  assert.deepEqual(importsOf(browser.idb).scrub, [], 'the first scrub released the id')

  // An older copy (stale: before the migrated record) that has `c` and one memoir the library never saw, so it waits for the person.
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('a'), memoir('c', { title: 'removed words' }), memoir('d')] }))
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held.map(({ reason, count }) => ({ reason, count })), [{ reason: 'stale-source', count: 1 }])
  assert.deepEqual(importsOf(browser.idb).scrub, ['c'], 'back on the list, in the write that holds the copy; `a` is not')
  assert.equal(clientHas(browser, 'removed words'), true, 'until the scrub')

  assert.deepEqual(await one.imports.scrub(), { result: 'done', ids: ['c'], preV4: false, held: 1, salvage: 0 })
  assert.equal(clientHas(browser, 'removed words'), false)
  assert.deepEqual(importsOf(browser.idb).held.map(({ count }) => count), [1], '`d` still waits for its answer')
  assert.deepEqual(importsOf(browser.idb).scrub, [])
  await one.imports.answerOldHeld('add')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'd'])
})

test('a copy that was held before a crash gets its removed memoirs listed when it is collected again', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const stale = JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('c', { title: 'removed words' }), memoir('d')] })
  browser.localStorage.data.set(LS_V2, stale)
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).scrub, [], 'nothing was removed yet')
  const c = await summaryOf(one, 'c')
  await one.library.remove('c', c.updatedAt, c.rev)
  // The state of a run that was cut after the copy was held and before its localStorage key went, on a library whose list was released since.
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: [] })
  browser.localStorage.data.set(LS_V2, stale)
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.length, 1, 'the entry is not doubled')
  assert.deepEqual(importsOf(browser.idb).scrub, ['c'])
  await one.imports.scrub()
  assert.equal(clientHas(browser, 'removed words'), false)
})

test('a removed memoir in a stale inbox key that is held before the first sentinel is scrubbed from it', async () => {
  const browser = createFakeBrowser()
  // A fresh library (nothing was migrated) that has no sentinel yet, and an inbox key from an earlier life of the origin.
  seedClient(browser.idb, [{ key: `${INBOX}x1`, value: oldRecord([memoir('gone', { title: 'removed words' }), memoir('d')]) }])
  installWindow(browser)
  const one = page(browser, { hook: false })
  await one.migration.migrate()
  await one.library.save({ draft: memoir('gone', { title: 'removed words' }), base: null })
  const gone = await summaryOf(one, 'gone')
  await one.library.remove('gone', gone.updatedAt, gone.rev)
  // The id has been released: the scrub that followed the delete ran and is done.
  const imports = importsOf(browser.idb)
  if (imports) view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...imports, scrub: [] })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).delete('scrub')

  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held, [{ inboxKey: `${INBOX}x1`, reason: 'stale-source', count: 2 }])
  assert.deepEqual(importsOf(browser.idb).scrub, ['gone'])
  await one.imports.scrub()
  assert.equal(clientHas(browser, 'removed words'), false)
  assert.deepEqual(importsOf(browser.idb).held.map(({ count }) => count), [1])
})

test('a removed renamed copy is scrubbed from a copy that is held after the delete, also when an older build dropped a field of it; the keeper stays', async () => {
  for (const strip of [false, true]) {
    for (const route of ['localStorage', 'inbox'] as const) {
      const label = `${route}, ${strip ? 'a field dropped' : 'as it was'}`
      const browser = createFakeBrowser()
      const first = memoir('dup', { title: 'First of dup' })
      const second = memoir('dup', { title: 'Second of dup', feeling: 'good', updatedAt: '2026-04-26T12:00:00.000Z', assets: [photo('asset-1', 'otherphoto')] })
      const one = await retired(browser, [first, second, memoir('z')])
      const moved = importsOf(browser.idb).renamed.find((entry) => entry.newId !== null)?.newId as string
      const copy = await summaryOf(one, moved)
      await one.library.remove(copy.id, copy.updatedAt, copy.rev)
      assert.equal((await one.imports.scrub()).result, 'done')
      assert.equal(clientHas(browser, 'Second of dup'), false, label)
      assert.deepEqual(importsOf(browser.idb).scrub, [], label)

      const without: Memoir = { ...second }
      delete without.feeling
      const again = [first, strip ? without : second, memoir('d')]
      if (route === 'localStorage') {
        browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: again }))
      } else {
        // Held by the watermark: `d` is older than a Delete all that the library remembers.
        view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...libraryOf(browser.idb), clearedAt: '2026-04-25T18:00:00.000Z' })
        writeLive(browser, again)
      }
      done(await one.imports.run())
      assert.equal(importsOf(browser.idb).held.length, 1, label)
      assert.deepEqual(importsOf(browser.idb).scrub, [moved], `${label}: the copy's own id, not the one the keeper uses`)
      assert.equal(clientHas(browser, 'Second of dup'), true, label)

      assert.equal((await one.imports.scrub()).result, 'done')
      assert.equal(clientHas(browser, 'Second of dup'), false, label)
      const held = clientView(browser.idb).get(importsOf(browser.idb).held[0].inboxKey) as { memoirs: Memoir[] }
      assert.deepEqual(held.memoirs.map(({ title }) => title), ['First of dup', 'Title of d'], `${label}: the keeper's copy and what waits stay`)
      assert.equal(libraryIds(browser.idb).includes('dup'), true, label)
    }
  }
})

test('a scrub does not guess by the time alone when an entry that stays has the same time', async () => {
  const browser = createFakeBrowser()
  // Two copies of one id with one time: only their content tells them apart, and an older build dropped a field of what it wrote.
  const one = await retired(browser, [memoir('dup', { title: 'First of dup', feeling: 'good' }), memoir('dup', { title: 'Second of dup', feeling: 'good' }), memoir('z')])
  const moved = importsOf(browser.idb).renamed.find((entry) => entry.newId !== null)?.newId as string
  const copy = await summaryOf(one, moved)
  await one.library.remove(copy.id, copy.updatedAt, copy.rev)
  await one.imports.scrub()
  const kept = body(browser.idb, 'dup').title as string
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('dup', { title: kept }), memoir('d')] }))
  done(await one.imports.run())
  await one.imports.scrub()
  const held = clientView(browser.idb).get(importsOf(browser.idb).held[0].inboxKey) as { memoirs: Memoir[] }
  assert.deepEqual(held.memoirs.map(({ id }) => id), ['dup', 'd'])
})

test('a removed copy of the edited notice memoir is scrubbed from a copy that is held after the delete, whatever the edit', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  writeLive(browser, [noticeEdit('first private words', LATER)])
  done(await one.imports.run())
  const copyId = libraryIds(browser.idb).find((id) => !['a', 'b', 'c'].includes(id)) as string
  const copy = await summaryOf(one, copyId)
  await one.library.remove(copyId, copy.updatedAt, copy.rev)
  await one.imports.scrub()
  assert.deepEqual(importsOf(browser.idb).scrub, [])

  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [noticeEdit('other private words', '2026-06-02T00:00:00.000Z'), memoir('d')] }))
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).scrub, [copyId])
  await one.imports.scrub()
  assert.equal(clientHas(browser, 'private words'), false)
  assert.deepEqual(importsOf(browser.idb).held.map(({ count }) => count), [1])
})

test('scrub moves a held snapshot to a new key without the ids (never edited in place), and updates the notice\'s count', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, STANDARD())
  done(await one.imports.run())
  writeLive(browser, [...STANDARD(), memoir('d')])
  done(await one.imports.run())
  const before = importsOf(browser.idb).held
  assert.equal(before.length, 2, 'pre-v4 and one inbox key are held')
  const inboxKey = before.find((entry) => entry.inboxKey !== PRE_V4)?.inboxKey as string
  assert.ok(inboxKey)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['a', 'd'] })

  const outcome = await one.imports.scrub()
  assert.deepEqual({ ...outcome, ids: undefined }, { result: 'done', ids: undefined, preV4: true, held: 1, salvage: 0 })
  assert.equal(clientView(browser.idb).get(inboxKey), undefined, 'the old key is gone')
  const held = importsOf(browser.idb).held
  const moved = held.find((entry) => entry.inboxKey !== PRE_V4)
  assert.ok(moved && moved.inboxKey !== inboxKey)
  assert.equal(moved.count, 2)
  assert.deepEqual((clientView(browser.idb).get(moved.inboxKey) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id).sort(), ['b', 'c'])
  assert.equal(held.find((entry) => entry.inboxKey === PRE_V4)?.count, 2, 'pre-v4 is rewritten in place and its count follows')
  assert.equal((noticesOf(browser.idb).find((notice) => notice.kind === 'old-held') as { count: number }).count, 4)

  // Everything of the held snapshot scrubbed: nothing waits, and the notice that asked about it goes.
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['b', 'c'] })
  await one.imports.scrub()
  assert.deepEqual(importsOf(browser.idb).held, [])
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-held' && notice.state === 'open'), false)
  assert.deepEqual(inboxKeys(browser.idb), [])
})

test('a scrub that takes the last readable memoir out of a held snapshot keeps the unreadable records of it in salvage', async () => {
  // Fuzz seed 1599 (locks and lease), invariant unreadable-kept: the rewritten snapshot was dropped with its junk, which had never been salvaged.
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER }), { id: 'junk-1', title: 'words only the snapshot holds' }, 42]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.some((entry) => entry.inboxKey === `${INBOX}x1`), true, 'the snapshot is held for the person')
  assert.equal(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()).includes('words only the snapshot holds'), false, 'a held snapshot keeps its unreadable records where they are')
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['inboxed'] })
  await one.imports.scrub()
  assert.equal(importsOf(browser.idb).held.some((entry) => entry.inboxKey !== PRE_V4), false, 'nothing readable waits in it any more')
  assert.deepEqual(inboxKeys(browser.idb), [], 'so the key is gone')
  const kept = JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values())
  assert.equal(kept.includes('words only the snapshot holds'), true, 'and what could not be read is in salvage')
  assert.equal(kept.includes('inboxed'), false, 'the memoir the person removed is not')
})

test('answering Remove to a held snapshot takes its memoirs out but keeps the unreadable records of it in salvage', async () => {
  // Review of 4d: the answer deleted the whole key, and the records that could not be read went with it.
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER }), { id: 'junk-1', title: 'words only the snapshot holds' }, 42]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.some((entry) => entry.inboxKey === `${INBOX}x1`), true, 'the snapshot is held for the person')
  assert.equal(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()).includes('words only the snapshot holds'), false, 'a held snapshot keeps its unreadable records where they are')
  const answer = await one.imports.answerOldHeld('remove')
  assert.equal(answer.result, 'done')
  assert.deepEqual(inboxKeys(browser.idb), [], 'the held snapshot is gone')
  const kept = JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values())
  assert.equal(kept.includes('words only the snapshot holds'), true, 'and what could not be read is in salvage')
  assert.equal(kept.includes('inboxed'), false, 'the memoir the person removed is not')
  // Answering again changes nothing.
  await one.imports.answerOldHeld('remove')
  assert.equal(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()), kept)
})

test('answering Remove leaves out a broken copy of a memoir it removes: its title is not in salvage or the salvage index', async () => {
  // Review round 2 of 4d: only records that are not a copy of a removed memoir are salvaged, as the scrub does.
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER }), { id: 'inboxed', title: 'a broken copy of inboxed', updatedAt: 12 }, { id: 'junk-1', title: 'words only the snapshot holds' }, 42]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.some((entry) => entry.inboxKey === `${INBOX}x1`), true, 'the snapshot is held for the person')
  assert.equal((await one.imports.answerOldHeld('remove')).result, 'done')
  assert.deepEqual(inboxKeys(browser.idb), [], 'the held snapshot is gone')
  const kept = JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()) + JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_META).get('salvage-index') ?? null)
  assert.equal(kept.includes('a broken copy of inboxed'), false, 'a broken copy of the removed memoir is not kept, in salvage or in its index')
  assert.equal(kept.includes('words only the snapshot holds'), true, 'an unreadable record of no removed memoir still is')
})

test('scrub leaves an inbox key that is waiting for its import alone (the import keeps a tombstone\'d memoir out)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER })])
  await one.imports.onCommitted()
  const [key] = inboxKeys(browser.idb)
  const waiting = structuredClone(clientView(browser.idb).get(key))
  await one.imports.scrub()
  assert.deepEqual(clientView(browser.idb).get(key), waiting, 'pending work is not scrubbed from under the import')
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'c', 'n1'])
  assert.deepEqual(inboxKeys(browser.idb), [])
})

// ---------------------------------------------------------------------------------------------------
// Release C's content check

test('the content check: a settled library is clean; a pending inbox key, an open notice, a missing memoir and an unsalvaged value are named', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, withJunk())
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })

  // (a) pending work and open notices.
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER })])
  await one.imports.onCommitted()
  const pending = await one.imports.contentCheck()
  assert.ok(pending.result === 'done' && !pending.ok && pending.problems.some((problem) => problem.check === 'a'))
  done(await one.imports.run())
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })

  // (b) a memoir of pre-v4 that is neither in the library nor a tombstone.
  const saved = structuredClone(record(browser.idb, 'a'))
  view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).delete('a')
  const missing = await one.imports.contentCheck()
  assert.deepEqual(missing.result === 'done' && missing.problems, [{ check: 'b', detail: 'not in the library: a' }])
  view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).set('a', saved)

  // (b2) an unreadable value of pre-v4 that salvage does not hold.
  const salvage = view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE)
  const entries = salvage.entries()
  for (const [key] of entries) salvage.delete(key as string)
  const lost = await one.imports.contentCheck()
  assert.ok(lost.result === 'done' && lost.problems.length === 1 && lost.problems[0].check === 'b2')
  for (const [key, value] of entries) salvage.set(key as string, value)
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })

  // A library that is not whole is skipped, not judged.
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...libraryOf(browser.idb), authoritative: false })
  assert.deepEqual(await one.imports.contentCheck(), { result: 'skipped', reason: 'not-authoritative' })
})

// ---------------------------------------------------------------------------------------------------
// Old builds, against memoir.client after the retire (3.7)

test('old-build pin, the P1a build (current storage.ts): its first save after the retire is imported without loss or stripping, and it writes nothing to memoir.library', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  const library = librarySnapshot(browser.idb)
  const before = { a: structuredClone(record(browser.idb, 'a')), b: structuredClone(record(browser.idb, 'b')) }
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n1', { updatedAt: LATER, notes: 'written in the P1a build' })])
  assert.deepEqual(librarySnapshot(browser.idb), library, 'the old build never touches memoir.library')
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.added, 1)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'n1'])
  assert.deepEqual(record(browser.idb, 'a'), before.a, 'the memoirs it never saw are as they were, stamps and unknown keys included')
  assert.deepEqual(record(browser.idb, 'b'), before.b)
  assert.equal(body(browser.idb, 'n1').notes, 'written in the P1a build')
  assert.equal(noticesOf(browser.idb).length, 0, 'the notice memoir it carried is not a memoir of the person')
  // Its next save sees only the notice memoir again (the sentinel went back), and is imported the same way.
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('n3', { updatedAt: '2026-06-03T00:00:00.000Z' })])
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'n1', 'n3'])
})

test('old-build pin, the step 2 build (master, no P1a): the same save is imported; a stale tab\'s full list drops nothing and resurrects nothing', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, seedWithUnknowns())
  const library = librarySnapshot(browser.idb)
  await step2Save(browser, (memoirs) => [...memoirs, memoir('n2', { updatedAt: LATER })])
  assert.deepEqual(librarySnapshot(browser.idb), library)
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'n2'])
  assert.deepEqual(body(browser.idb, 'a').mystery, { deep: [1, { x: 2 }] })

  // A deleted memoir that the stale list still holds stays deleted.
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  writeLive(browser, seedWithUnknowns())
  done(await one.imports.run())
  assert.equal(libraryIds(browser.idb).includes('b'), false)
  assert.equal(body(browser.idb, 'a').mystery !== undefined, true)
})

test('old-build pin, the step 1 build (deploy/step-1): a stale tab that edits a memoir keeps the keys it cannot represent, and a memoir deleted here stays deleted', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(seedWithUnknowns()) }])
  installWindow(browser)
  const tab = await step1Load(browser)
  assert.deepEqual(tab.map(({ id }) => id).sort(), ['a', 'b'])
  const one = page(browser)
  committed(await one.migration.migrate())
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  const library = librarySnapshot(browser.idb)
  await step1Write(browser, tab.map((m) => (m.id === 'a' ? edited(m) : m)))
  assert.deepEqual(librarySnapshot(browser.idb), library, 'step 1 never touches memoir.library either')
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.updated, 1)
  assert.equal(outcome.totals.deleted, 1, 'b is kept out by its tombstone')
  assert.deepEqual(libraryIds(browser.idb), ['a'])
  const stored = body(browser.idb, 'a')
  assert.equal(stored.title, 'Title of a (edited)')
  assert.deepEqual(stored.mystery, { deep: [1, { x: 2 }] }, 'a key step 1 never read is still there')
  assert.deepEqual(stored.people, ['Ann'])
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-removed'), false)
})


// ---------------------------------------------------------------------------------------------------
// Review round 1: probes

async function step1Clear(browser: Browser): Promise<void> {
  installWindow(browser)
  await step1.clearArchiveStorage()
}

test('A: with no hook, the launch-time run holds the stale inbox keys before anything can import them', async () => {
  const { browser } = staleSourceBrowser()
  const one = page(browser, { hook: false })
  committed(await one.migration.migrate())
  assert.equal(importsOf(browser.idb).preV4, 'ignored')
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), false, 'no sentinel yet: the hook did not run')
  const outcome = done(await one.imports.run())
  assert.equal(outcome.retire, 'sentinel-installed')
  assert.equal(outcome.snapshots, 0, 'nothing was imported')
  assert.deepEqual(libraryIds(browser.idb), [], 'the stale key did not come back')
  assert.deepEqual(importsOf(browser.idb).held, [{ inboxKey: PRE_V4, reason: 'stale-source', count: 1 }, { inboxKey: `${INBOX}x1`, reason: 'stale-source', count: 1 }])
  assert.ok(inboxKeys(browser.idb).includes(`${INBOX}x1`))
  assert.equal(noticesOf(browser.idb).filter((notice) => notice.kind === 'old-held').length, 1)
})

test('B: a memoir saved in an older build after that build\'s own Delete all is imported (pre-v4 is done, so the write is an inbox key)', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await step1Clear(browser)
  await step1Write(browser, [memoir('new-after', { updatedAt: LATER })])
  await one.clear.open()
  const outcome = done(await one.imports.run())
  assert.equal(outcome.retire, 'collected')
  assert.equal(outcome.snapshots, 1)
  assert.equal(body(browser.idb, 'new-after').title, 'Title of new-after')
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4) ?? null).includes('new-after'), false, 'pre-v4 is the first retire\'s copy only')
})

test('C: Remove on a held pre-v4 takes the removed memoirs off the disk; the content check passes', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a', { title: 'Secret A' }), memoir('b'), memoir('c')]) }])
  installWindow(browser)
  const tab = await step1Load(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  await one.clear.deleteAll()
  await step1Write(browser, tab)
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held[0].inboxKey, PRE_V4, 'the held copy is pre-v4')
  assert.ok(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('Secret A'))

  assert.deepEqual(await one.imports.answerOldHeld('remove'), { result: 'done', count: 1, skipped: 0 })
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('Secret A'), false, 'no title or text of it is left')
  assert.deepEqual(importsOf(browser.idb).held, [])
  await one.imports.scrub()
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })
})

test('C: Remove keeps the memoirs of a partly held pre-v4 that were imported at once', async () => {
  const browser = createFakeBrowser()
  const one = await seedHeld(browser)
  done(await one.imports.run())
  await one.imports.answerOldHeld('remove')
  const rest = (clientView(browser.idb).get(PRE_V4) as { memoirs: Array<{ id: string }> }).memoirs.map(({ id }) => id)
  assert.deepEqual(rest, ['after'])
  assert.deepEqual(libraryIds(browser.idb), ['after'])
})

test('N1: an ignored pre-v4 is asked about like the inbox keys, and the content check blocks until the person answers', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: PRE_V4, value: oldRecord([memoir('old-a')]) }])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  assert.equal(importsOf(browser.idb).preV4, 'ignored')
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held, [{ inboxKey: PRE_V4, reason: 'stale-source', count: 1 }])
  assert.deepEqual(noticesOf(browser.idb).filter((notice) => notice.kind === 'old-held'), [{ kind: 'old-held', at: new Date(T0).toISOString(), count: 1, state: 'open' }])
  assert.deepEqual(libraryIds(browser.idb), [])
  const blocked = await one.imports.contentCheck()
  assert.ok(blocked.result === 'done' && !blocked.ok && blocked.problems.some((problem) => problem.check === 'a'), 'C may not delete a copy nobody was asked about')
  // Remove: the rewrite in place, and the check passes. Add: imported, and it passes.
  await one.imports.answerOldHeld('remove')
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('old-a'), false)
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })

  const other = createFakeBrowser()
  seedClient(other.idb, [{ key: PRE_V4, value: oldRecord([memoir('old-a')]) }])
  installWindow(other)
  const two = page(other, { hook: false })
  committed(await two.migration.migrate())
  done(await two.imports.run())
  assert.equal(importsOf(other.idb).held.length, 1, 'held by the launch-time run too')
  await two.imports.answerOldHeld('add')
  assert.deepEqual(libraryIds(other.idb), ['old-a'])
  assert.deepEqual(await two.imports.contentCheck(), { result: 'done', ok: true, problems: [] })
})

function noticeEdit(notes: string, updatedAt: string): Record<string, unknown> {
  return { ...noticeMemoir(), notes, updatedAt }
}

test('D: a deleted copy of the edited notice memoir stays deleted when the same tab saves again', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const typed = noticeEdit('My own words, typed in an old build.', LATER)
  writeLive(browser, [typed])
  done(await one.imports.run())
  const copies = libraryIds(browser.idb).filter((id) => !['a', 'b', 'c'].includes(id))
  assert.equal(copies.length, 1)
  const copy = await summaryOf(one, copies[0])
  await one.library.remove(copy.id, copy.updatedAt, copy.rev)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])

  writeLive(browser, [typed])
  const again = done(await one.imports.run())
  assert.equal(again.totals.deleted, 1, 'the tombstone keeps it out')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])
  // A later edit of it is a deliberate new write and comes back, under the same id.
  writeLive(browser, [noticeEdit('And then more.', '2026-06-05T00:00:00.000Z')])
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb).filter((id) => !['a', 'b', 'c'].includes(id)), copies)
  assert.equal(body(browser.idb, copies[0]).notes, 'And then more.')
})

test('D: two different edits of the notice memoir are one memoir, not two, and the copy is recorded like a renamed id', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  writeLive(browser, [noticeEdit('first', LATER)])
  done(await one.imports.run())
  writeLive(browser, [noticeEdit('second', '2026-06-04T00:00:00.000Z')])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.updated, 1)
  assert.equal(outcome.totals.noticeCopies, 0)
  const copies = libraryIds(browser.idb).filter((id) => !['a', 'b', 'c'].includes(id))
  assert.equal(copies.length, 1)
  assert.equal(body(browser.idb, copies[0]).notes, 'second')
  assert.deepEqual(importsOf(browser.idb).renamed.map(({ oldId, newId }) => ({ oldId, newId })), [{ oldId: NOTICE_MEMOIR_ID, newId: copies[0] }])
})

test('D: the notice memoir edited before a Delete all is held by the watermark like any memoir', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, [noticeEdit('from before the Delete all', '2026-05-01T00:00:00.000Z')])
  const outcome = done(await one.imports.run())
  assert.equal(outcome.totals.held, 1)
  assert.equal(outcome.totals.noticeCopies, 0)
  assert.deepEqual(libraryIds(browser.idb), [])
  assert.equal(importsOf(browser.idb).held[0].count, 1)
})

test('1: an unmarked v2 older than the migrated record is stale: held, never imported, and nothing is proposed for removal', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  // Older than the old record the migration read (SEEDED_AT).
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('a'), memoir('d')] }))
  done(await one.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'], 'd did not come back')
  assert.equal(browser.localStorage.data.has(LS_V2), false)
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-removed'), false, 'b and c are not proposed for removal')
  assert.equal(importsOf(browser.idb).held.length, 1)
  assert.equal(importsOf(browser.idb).held[0].reason, 'stale-source')
  assert.equal(importsOf(browser.idb).lastFallbackRevision, undefined)
  // The person may still add it.
  await one.imports.answerOldHeld('add')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'd'])
})

test('1: a fallback whose revision the old record or the sentinel already carries is only removed (3.6 step 4)', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: { ...oldRecord(STANDARD()), fallbackRevision: 'rev-7' } }])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  browser.localStorage.data.set(LS_V2, fallback([memoir('x1', { updatedAt: LATER })], 'rev-7'))
  const outcome = done(await one.imports.run())
  assert.equal(outcome.localCollected, 0)
  assert.equal(browser.localStorage.data.has(LS_V2), false)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])
  assert.deepEqual(importsOf(browser.idb).held, [])
  // The unmarked form of the same revision: `local-v2:<updatedAt>` equal to what the sentinel carries.
  const other = createFakeBrowser()
  seedClient(other.idb, [{ key: LIVE, value: { ...oldRecord(STANDARD()), fallbackRevision: `local-v2:${LATER}` } }])
  installWindow(other)
  const two = page(other)
  committed(await two.migration.migrate())
  other.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: LATER, memoirs: [memoir('x2', { updatedAt: LATER })] }))
  assert.equal(done(await two.imports.run()).localCollected, 0)
  assert.deepEqual(libraryIds(other.idb), ['a', 'b', 'c'])
})

test('2: deleting a renamed (duplicate-id) memoir and scrubbing leaves no title or text of it in pre-v4 or salvage; the keeper\'s copy stays', async () => {
  const browser = createFakeBrowser()
  const dupA = memoir('dup', { title: 'First of dup' })
  const dupB = memoir('dup', { title: 'Second of dup', updatedAt: '2026-04-26T12:00:00.000Z', assets: [photo('asset-1', 'otherphoto')] })
  const one = await retired(browser, [dupA, dupB, memoir('z')])
  const moved = importsOf(browser.idb).renamed.find((entry) => entry.newId !== null)?.newId as string
  assert.ok(moved)
  assert.ok(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('Second of dup'))
  assert.ok(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()).includes('Second of dup'))
  const copy = await summaryOf(one, moved)
  await one.library.remove(copy.id, copy.updatedAt, copy.rev)

  const outcome = await one.imports.scrub()
  assert.equal(outcome.result, 'done')
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('Second of dup'), false)
  assert.equal(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()).includes('Second of dup'), false)
  assert.equal(JSON.stringify(await one.library.listSalvage()).includes('Second of dup'), false)
  assert.equal(JSON.stringify(metaValue(browser.idb, 'salvage-index')).includes('Second of dup'), false)
  assert.ok(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('First of dup'), 'the keeper\'s copy is still there')
  assert.ok(libraryIds(browser.idb).includes('dup'))
  // A stale tab that still has the second copy does not bring it back: the renamed entry matches it.
  writeLive(browser, [dupA, dupB])
  done(await one.imports.run())
  assert.equal(libraryIds(browser.idb).includes(moved), false)
  assert.equal(libraryIds(browser.idb).length, 2)
})

test('3: the held count after a scrub counts what is still held, not the memoirs that were imported at once', async () => {
  const browser = createFakeBrowser()
  const one = await seedHeld(browser)
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held[0].count, 3)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['a'] })
  await one.imports.scrub()
  assert.equal(importsOf(browser.idb).held[0].count, 2, 'b and c wait; "after" was imported')
  assert.equal((noticesOf(browser.idb).find((notice) => notice.kind === 'old-held') as { count: number }).count, 2)
  // The same for a held inbox key that is moved.
  writeLive(browser, [...STANDARD(), memoir('after2', { updatedAt: LATER })])
  done(await one.imports.run())
  const inbox = importsOf(browser.idb).held.find((entry) => entry.inboxKey !== PRE_V4)
  assert.equal(inbox?.count, 3)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['c'] })
  await one.imports.scrub()
  assert.deepEqual(importsOf(browser.idb).held.map((entry) => entry.count).sort(), [1, 2])
})


// ---------------------------------------------------------------------------------------------------
// Review round 2: probes

test('N2: a scrub through renamed does not drop the keeper\'s pre-v4 copy when the two differ only in a field the app does not know', async () => {
  const browser = createFakeBrowser()
  const keeper = memoir('dup', { title: 'Keeper of dup' })
  const twin = { ...keeper, extraUnknown: 'only the twin has this' }
  const one = await retired(browser, [keeper, twin, memoir('z')])
  const renamed = importsOf(browser.idb).renamed
  const moved = renamed.find((entry) => entry.newId !== null)
  assert.ok(moved, 'the twin was added under a fresh id')
  const keeperEntry = renamed.find((entry) => entry.newId === null)
  assert.equal(keeperEntry?.key, moved.key, 'the two have the same fingerprint: only the verbatim copy tells them apart')
  const copy = await summaryOf(one, moved.newId as string)
  await one.library.remove(copy.id, copy.updatedAt, copy.rev)

  assert.equal((await one.imports.scrub()).result, 'done')
  const rest = (clientView(browser.idb).get(PRE_V4) as { memoirs: Array<Record<string, unknown>> }).memoirs
  assert.deepEqual(rest.map(({ id }) => id).sort(), ['dup', 'z'], 'the keeper stays')
  assert.equal(JSON.stringify(rest).includes('only the twin has this'), false, 'the twin does not')
  assert.equal(JSON.stringify(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).values()).includes('only the twin has this'), false)
  assert.ok(libraryIds(browser.idb).includes('dup'))
})

test('N3: an edited notice memoir held by the watermark is taken out of pre-v4 by Remove, and counted like the others', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, [noticeEdit('my private words', '2026-05-01T00:00:00.000Z')])
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held, [{ inboxKey: PRE_V4, reason: 'older-than-clear', count: 1 }])
  assert.ok(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('my private words'))
  await one.imports.answerOldHeld('remove')
  assert.equal(JSON.stringify(clientView(browser.idb).get(PRE_V4)).includes('my private words'), false)
  assert.deepEqual(await one.imports.contentCheck(), { result: 'done', ok: true, problems: [] })

  // And a scrub of such a held snapshot counts it the same way.
  const other = createFakeBrowser()
  const two = await retired(other, STANDARD())
  await two.clear.deleteAll()
  writeLive(other, [noticeEdit('my private words', '2026-05-01T00:00:00.000Z'), memoir('q')])
  done(await two.imports.run())
  assert.equal(importsOf(other.idb).held[0].count, 2)
  view(other.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(other.idb), scrub: ['q'] })
  await two.imports.scrub()
  assert.equal(importsOf(other.idb).held[0].count, 1)
})

test('N4: a stale fallback the library already covers opens no old-held; the key is dropped and an unreadable value kept in salvage', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('a'), memoir('b'), { id: 'broken', title: 'Secret of a broken one' }] }))
  const outcome = done(await one.imports.run())
  assert.equal(outcome.localCollected, 0)
  assert.equal(browser.localStorage.data.has(LS_V2), false)
  assert.deepEqual(importsOf(browser.idb).held, [])
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-held'), false)
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.deepEqual(salvageIds(browser.idb), ['broken'], 'what could not be read is kept')

  // One memoir the library lacks: only that one is a question.
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('a'), memoir('b'), memoir('d')] }))
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held.map((entry) => entry.count), [1])
  // A memoir the person deleted is covered by its tombstone: not a question either.
  const c = await summaryOf(one, 'c')
  await one.library.remove('c', c.updatedAt, c.rev)
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('c')] }))
  done(await one.imports.run())
  assert.deepEqual(importsOf(browser.idb).held.map((entry) => entry.count), [1])
})
test('4: a Keep is for the version that was kept: a different version of the same id is asked again', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const stale = await step1Load(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  const without = stale.filter(({ id }) => id !== 'm07')
  await step1Write(browser, without)
  done(await one.imports.run())
  await one.imports.answerOldRemoved('keep')
  await step1Write(browser, without)
  done(await one.imports.run())
  assert.equal(noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')?.state, 'kept', 'the same version: not asked again')
  // The library's copy is now another version (restored from a backup, say), still not newer than the source.
  const held = record(browser.idb, 'm07') as MemoirRecord
  view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).set('m07', { ...held, updatedAt: '2026-04-02T00:00:00.000Z' })
  await step1Write(browser, without)
  done(await one.imports.run())
  assert.deepEqual(noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed'), { kind: 'old-removed', at: new Date(T0).toISOString(), ids: ['m07'], state: 'open' })
})
// ---------------------------------------------------------------------------------------------------
// Crash sweeps (5.2): every commit of a scenario is cut before and after, the page restarts, an older build reads
// memoir.client, the work is finished by the next run, and the end state is the one of an uninterrupted run.

type ImportScenario = {
  name: string
  /** A browser with no Web Locks: every page takes the lease, and the sweep also cuts its commits (4c). */
  noLocks?: boolean
  seed: (browser: Browser) => Promise<void>
  act: (browser: Browser) => Promise<unknown>
  options?: PageOptions
}

const NOTICE_ONLY = [NOTICE_MEMOIR_ID]

type Cut = { kind: 'none' } | { kind: 'before' | 'after' | 'local'; n: number }

async function seedRetireLaunch(browser: Browser): Promise<void> {
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  committed(await page(browser, { hook: false }).migration.migrate())
}

async function seedChangedLive(browser: Browser): Promise<void> {
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a'), memoir('b')]) }])
  installWindow(browser)
  committed(await page(browser, { hook: false }).migration.migrate())
  await p1aSave(browser, (memoirs) => [...memoirs.map((m) => (m.id === 'a' ? edited(m) : m)), memoir('late', { updatedAt: LATER })])
  // The old build stamps the envelope with its own clock; two browsers must hold the same bytes.
  const live = clientView(browser.idb).get(LIVE) as Record<string, unknown>
  clientView(browser.idb).set(LIVE, { ...live, updatedAt: LATER })
}

async function seedInboxKeys(browser: Browser): Promise<void> {
  const one = await retired(browser, seedWithUnknowns())
  writeLive(browser, [edited(memoir('a', { accentColor: '#aabbcc', dayDate: '2026-04-25' })), memoir('n1', { updatedAt: LATER }), { ...noticeMemoir(), notes: 'typed', updatedAt: LATER }])
  await one.imports.onCommitted()
  const live = clientView(browser.idb).get(LIVE) as { memoirs: unknown[] }
  clientView(browser.idb).set(LIVE, { ...live, memoirs: [...live.memoirs, memoir('n2', { updatedAt: LATER }), { id: 'bad', title: 'Secret' }] })
  await one.imports.onCommitted()
}

async function seedHeld(browser: Browser): Promise<Page> {
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, [...STANDARD(), memoir('after', { updatedAt: LATER })])
  return one
}

async function seedHeldTwice(browser: Browser): Promise<Page> {
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, STANDARD())
  done(await one.imports.run())
  writeLive(browser, [...STANDARD(), memoir('d')])
  done(await one.imports.run())
  return one
}

async function seedLocal(browser: Browser): Promise<void> {
  await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('a'), memoir('ls1', { updatedAt: LATER })], 'r9'))
}

async function seedScrub(browser: Browser): Promise<void> {
  const one = await retired(browser, withJunk())
  const b = await summaryOf(one, 'b')
  await one.library.remove('b', b.updatedAt, b.rev)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: [...importsOf(browser.idb).scrub, 'bad'] })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('scrub', ['never-there'])
}

async function seedScrubHeld(browser: Browser): Promise<void> {
  await seedHeldTwice(browser)
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['a', 'd'] })
}

async function seedRemoved(browser: Browser): Promise<void> {
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const stale = await step1Load(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  await step1Write(browser, stale.filter(({ id }) => id !== 'm07'))
  done(await one.imports.run())
}

async function seedStale(browser: Browser): Promise<void> {
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER })]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  done(await one.imports.run())
}

async function seedStaleNoHook(browser: Browser): Promise<void> {
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('old-a')]) },
    { key: `${INBOX}x1`, value: oldRecord([memoir('inboxed', { updatedAt: LATER })]) },
  ])
  installWindow(browser)
  committed(await page(browser, { hook: false }).migration.migrate())
}

async function seedOldDeleteAll(browser: Browser): Promise<void> {
  await retired(browser, STANDARD())
  await step1Clear(browser)
  await step1Write(browser, [memoir('new-after', { updatedAt: LATER })])
}

async function seedRenamedScrub(browser: Browser): Promise<void> {
  const dupA = memoir('dup', { title: 'First of dup' })
  const dupB = memoir('dup', { title: 'Second of dup', updatedAt: '2026-04-26T12:00:00.000Z', assets: [photo('asset-1', 'otherphoto')] })
  const one = await retired(browser, [dupA, dupB, memoir('z')])
  const moved = importsOf(browser.idb).renamed.find((entry) => entry.newId !== null)?.newId as string
  const copy = await summaryOf(one, moved)
  await one.library.remove(copy.id, copy.updatedAt, copy.rev)
}

async function seedStaleLocal(browser: Browser): Promise<void> {
  await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('a'), memoir('d')] }))
}

const importScenarios: ImportScenario[] = [
  { name: 'no hook and stale inbox keys (A)', seed: seedStaleNoHook, act: (browser) => page(browser, { hook: false }).imports.run() },
  { name: 'a save after an older build\'s Delete all (B)', seed: seedOldDeleteAll, act: (browser) => page(browser).imports.run() },
  { name: 'scrub of a deleted renamed memoir', seed: seedRenamedScrub, act: (browser) => page(browser).imports.scrub() },
  { name: 'a stale localStorage fallback', seed: seedStaleLocal, act: (browser) => page(browser).imports.run() },
  { name: 'launch-time retire with no hook', seed: seedRetireLaunch, act: (browser) => page(browser, { hook: false }).imports.run() },
  { name: 'changed live record with a pending pre-v4, one memoir a batch', seed: seedChangedLive, options: { imports: { batchMemoirs: 1 } }, act: (browser) => page(browser, { imports: { batchMemoirs: 1 } }).imports.run() },
  { name: 'inbox keys: replace, add, notice copy, junk', seed: seedInboxKeys, act: (browser) => page(browser, { imports: { batchMemoirs: 2 } }).imports.run() },
  { name: 'older than the clear: one added, three held', seed: async (browser) => { await seedHeld(browser) }, act: (browser) => page(browser).imports.run() },
  { name: 'localStorage fallback', seed: seedLocal, act: (browser) => page(browser).imports.run() },
  { name: 'scrub of pre-v4, salvage and the lists', seed: seedScrub, act: (browser) => page(browser).imports.scrub() },
  { name: 'scrub of held snapshots', seed: seedScrubHeld, act: (browser) => page(browser).imports.scrub() },
  { name: 'answer old-held Add', seed: async (browser) => { await seedHeldTwice(browser) }, act: (browser) => page(browser).imports.answerOldHeld('add') },
  { name: 'answer old-held Remove', seed: async (browser) => { await seedHeldTwice(browser) }, act: (browser) => page(browser).imports.answerOldHeld('remove') },
  { name: 'answer old-held Add, stale source', seed: seedStale, act: (browser) => page(browser).imports.answerOldHeld('add') },
  { name: 'answer old-removed Remove', seed: seedRemoved, act: (browser) => page(browser).imports.answerOldRemoved('remove') },
  { name: 'answer old-removed Keep', seed: seedRemoved, act: (browser) => page(browser).imports.answerOldRemoved('keep') },
]

/** The cut points of each scenario, measured on an uninterrupted run. Pinned so a change in the number of commits shows. */
const IMPORT_POINTS: Record<string, { commits: number; local: number }> = {
  'launch-time retire with no hook': { commits: 2, local: 0 },
  'changed live record with a pending pre-v4, one memoir a batch': { commits: 5, local: 0 },
  'inbox keys: replace, add, notice copy, junk': { commits: 8, local: 0 },
  'older than the clear: one added, three held': { commits: 4, local: 0 },
  'localStorage fallback': { commits: 4, local: 1 },
  'scrub of pre-v4, salvage and the lists': { commits: 3, local: 0 },
  'scrub of held snapshots': { commits: 7, local: 0 },
  'answer old-held Add': { commits: 8, local: 0 },
  'answer old-held Remove': { commits: 5, local: 0 },
  'answer old-held Add, stale source': { commits: 8, local: 0 },
  'answer old-removed Remove': { commits: 2, local: 0 },
  'answer old-removed Keep': { commits: 1, local: 0 },
  'no hook and stale inbox keys (A)': { commits: 3, local: 0 },
  'a save after an older build\'s Delete all (B)': { commits: 5, local: 0 },
  'scrub of a deleted renamed memoir': { commits: 3, local: 0 },
  'a stale localStorage fallback': { commits: 2, local: 1 },
}

async function readsOfOldBuilds(browser: Browser) {
  return { p1a: await oldBuildReads(browser), step2: await step2Reads(browser), step1: await step1Reads(browser) }
}

async function runImportScenario(scenario: ImportScenario, cut: Cut) {
  noLocksMode = false
  const browser = scenario.noLocks ? noLocksBrowser() : createFakeBrowser()
  await scenario.seed(browser)
  installWindow(browser)
  const fake = browser.idb
  const baseline = await readsOfOldBuilds(browser)
  const commitsBefore = fake.writeCommits
  const localBefore = browser.localStorage.writes.length
  let count = 0
  if (cut.kind === 'local') {
    browser.localStorage.afterWrite = () => {
      count += 1
      if (count === cut.n) fake.crash()
    }
  } else if (cut.kind === 'before') fake.crashBeforeCommit(cut.n)
  else if (cut.kind === 'after') fake.crashAfterCommit(cut.n)
  const outcome = await fake.runUntilCrash(scenario.act(browser))
  browser.localStorage.afterWrite = null
  return { browser, fake, outcome, baseline, commits: fake.writeCommits - commitsBefore, localWrites: browser.localStorage.writes.length - localBefore }
}

/** What finishes the work after a restart, and what both the interrupted and the uninterrupted runs do last: the launch-time run, twice. */
async function settle(browser: Browser, scenario: ImportScenario): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    installWindow(browser)
    const outcome = await page(browser, scenario.options).imports.run()
    assert.equal(outcome.result, 'done', `${scenario.name}: settles (${JSON.stringify(outcome)})`)
  }
}

async function importSweep(scenario: ImportScenario, kind: 'before' | 'after' | 'local'): Promise<void> {
  const pinned = IMPORT_POINTS[scenario.name]
  const expectedPoints = kind === 'local' ? pinned.local : pinned.commits
  const reference = await runImportScenario(scenario, { kind: 'none' })
  assert.equal(reference.outcome.crashed, false)
  assert.equal(kind === 'local' ? reference.localWrites : reference.commits, expectedPoints, `${scenario.name} ${kind}: the number of cut points`)
  if (scenario.noLocks) {
    const lease = metaValue<{ token: number; until: number }>(reference.browser.idb, 'lease')
    assert.ok(lease && lease.token >= 1 && lease.until === 0, `${scenario.name}: the run took the lease and released it (${JSON.stringify(lease)})`)
  }
  await settle(reference.browser, scenario)
  const wanted = everything(reference.browser)

  let points = 0
  for (let n = 1; n <= expectedPoints + 2; n += 1) {
    const label = `${scenario.name} ${kind} ${n}`
    const run = await runImportScenario(scenario, { kind, n })
    if (!run.outcome.crashed) {
      assert.equal(n, expectedPoints + 1, `${label}: no cut beyond the last point`)
      break
    }
    points += 1
    run.fake.restart()
    const { browser } = run
    // A run that died holding the lease leaves it there; it is taken over once it has expired.
    if (scenario.noLocks) leaseMs += LEASE_MS + 1_000
    // At every cut an older build reads memoir.client: what it read before, or the notice memoir once the sentinel is in.
    const reads = await readsOfOldBuilds(browser)
    for (const build of ['p1a', 'step2', 'step1'] as const) {
      assert.ok(
        JSON.stringify(reads[build]) === JSON.stringify(run.baseline[build]) || JSON.stringify(reads[build]) === JSON.stringify(NOTICE_ONLY),
        `${label}: the ${build} build reads memoir.client (${JSON.stringify(reads[build])})`,
      )
    }
    // The next run finishes it, and ends where an uninterrupted run ends.
    installWindow(browser)
    await scenario.act(browser)
    await settle(browser, scenario)
    assert.deepEqual(everything(browser), wanted, `${label}: ends where an uninterrupted run ends`)
    const settled = everything(browser)
    await settle(browser, scenario)
    assert.deepEqual(everything(browser), settled, `${label}: a second run writes nothing`)
  }
  assert.equal(points, expectedPoints, `${scenario.name} ${kind}: every point was cut`)
}

for (const scenario of importScenarios) {
  for (const kind of ['before', 'after', 'local'] as const) {
    if (kind === 'local' && !scenario.name.includes('localStorage')) continue
    test(`crash sweep, ${scenario.name}: every ${kind === 'local' ? 'localStorage write' : `commit ${kind}`} ends whole, an older build reads memoir.client, a rerun ends where an uninterrupted run ends`, async () => {
      await importSweep(scenario, kind)
    })
  }
}

// 4c: the same sweeps in a browser with no Web Locks. Every public call takes the lease (the library exists, so the claim is
// a commit of its own) and releases it (one more): two cut points more than with the lock. The retire inside the migration
// runs under the migration's lease and adds none. A cut that leaves the lease held is taken over after it expires, and the end
// states are compared without `meta['lease']`.
const NO_LOCKS_IMPORT_SCENARIOS = [
  'launch-time retire with no hook',
  'inbox keys: replace, add, notice copy, junk',
  'older than the clear: one added, three held',
  'localStorage fallback',
  'scrub of pre-v4, salvage and the lists',
  'answer old-held Add',
  'answer old-removed Remove',
]

for (const base of importScenarios.filter(({ name }) => NO_LOCKS_IMPORT_SCENARIOS.includes(name))) {
  const scenario: ImportScenario = { ...base, name: `${base.name}, no Web Locks`, noLocks: true }
  IMPORT_POINTS[scenario.name] = { commits: IMPORT_POINTS[base.name].commits + 2, local: IMPORT_POINTS[base.name].local }
  for (const kind of ['before', 'after', 'local'] as const) {
    if (kind === 'local' && !scenario.name.includes('localStorage')) continue
    test(`crash sweep, ${scenario.name}: every ${kind === 'local' ? 'localStorage write' : `commit ${kind}`} ends whole, a cut lease is taken over, a rerun ends where an uninterrupted run ends`, async () => {
      await importSweep(scenario, kind)
    })
  }
}

test('a run that has nothing to do writes nothing, in any of the scenarios\' end states', async () => {
  for (const scenario of importScenarios) {
    const { browser } = await runImportScenario(scenario, { kind: 'none' })
    await settle(browser, scenario)
    const settled = everything(browser)
    await settle(browser, scenario)
    assert.deepEqual(everything(browser), settled, scenario.name)
  }
})

// ---------------------------------------------------------------------------------------------------
// 4c: the lease, with no Web Locks. The unit tests of the lease itself are in library-lease.test.ts; the migration's are in
// library-migrate.test.ts. These are the imports': two runs together, a stale run, `library.remove`'s fence, and what ordinary
// saves and Delete all do next to a run.

function leaseOf(fake: FakeIdb): { holder: string; token: number; until: number } | undefined {
  return metaValue(fake, 'lease')
}

/** A library migrated and retired in a browser with no Web Locks, and an older build's save waiting in the inbox. */
async function noLocksWithInbox(snapshotSize: number, updatedAt = LATER): Promise<{ browser: Browser; one: Page; ids: string[] }> {
  const browser = noLocksBrowser()
  const one = await retired(browser, STANDARD(), { imports: { batchMemoirs: 1 } })
  const added = Array.from({ length: snapshotSize }, (_, index) => memoir(`n${index + 1}`, { updatedAt }))
  await p1aSave(browser, (memoirs) => [...memoirs, ...added])
  await one.imports.onCommitted()
  assert.equal(inboxKeys(browser.idb).length, 1)
  return { browser, one, ids: added.map(({ id }) => id) }
}

test('4c: without Web Locks two runs that start together are told apart: one imports, the other is superseded, and nothing is imported twice', async () => {
  const { browser, ids } = await noLocksWithInbox(3)
  const first = page(browser, { imports: { batchMemoirs: 1 } })
  const second = page(browser, { imports: { batchMemoirs: 1 } })
  const grants = browser.locks.grants
  const [a, b] = await Promise.all([first.imports.run(), second.imports.run()])
  assert.equal(browser.locks.grants, grants, 'no Web Lock was asked for')
  assert.deepEqual([a.result, b.result].sort(), ['done', 'skipped'], JSON.stringify([a, b]))
  const loser = a.result === 'skipped' ? a : b
  assert.deepEqual(loser, { result: 'skipped', reason: 'superseded' })
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', ...ids])
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.equal(leaseOf(browser.idb)?.until, 0, 'released')
  // The loser tries again at the next launch, finds nothing to do, and that is not an error.
  assert.equal(done(await second.imports.run()).totals.added, 0)
})

test('4c: a run that stalled until its lease expired is fenced out after another run took over: it writes nothing more and says superseded', async () => {
  const { browser, ids } = await noLocksWithInbox(4)
  const rival = page(browser)
  let rivalDone: Promise<unknown> | undefined
  let release: () => void = () => undefined
  const hold = new Promise<void>((resolve) => { release = resolve })
  let imported = 0
  const stale: Page = page(browser, {
    imports: {
      batchMemoirs: 1,
      fence: async (tx, at) => {
        await stale.lease?.fence(tx, at)
        // After the second batch passed its fence the page stalls: the clock runs out the lease, and a rival takes it over.
        if (at === 'import' && (imported += 1) === 2) {
          leaseMs += LEASE_MS + 1_000
          rivalDone = rival.lease?.run(() => hold)
        }
      },
    },
  })
  const tokenBefore = leaseOf(browser.idb)?.token ?? 0
  const outcome = await stale.imports.run()
  assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' })
  const there = libraryIds(browser.idb).filter((id) => ids.includes(id))
  assert.ok(there.length >= 1 && there.length < ids.length, `only what was written before the takeover is there (${there.join(',')})`)
  assert.equal(inboxKeys(browser.idb).length, 1, 'the key stays: its import did not finish')
  const holder = leaseOf(browser.idb)
  assert.equal(holder?.token, tokenBefore + 2, 'the stale run took one token and the rival the next')
  assert.ok((holder?.until ?? 0) > leaseMs, 'the rival holds it: the stale run did not release over it')
  release()
  await rivalDone
  assert.equal(leaseOf(browser.idb)?.until, 0)
  // The work is finished by the next run, from the key that was left.
  done(await page(browser, { imports: { batchMemoirs: 1 } }).imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', ...ids])
  assert.deepEqual(inboxKeys(browser.idb), [])
})

test('4c: library.remove runs its inTransaction hook first, in the removal\'s own transaction, and a throw from it removes nothing', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const b = await summaryOf(one, 'b')
  const seen: string[] = []
  await assert.rejects(
    one.library.remove('b', b.updatedAt, b.rev, undefined, {
      inTransaction: (tx) => {
        seen.push([...tx.objectStoreNames].sort().join(','))
        throw new LibraryLeaseLostError('taken-over')
      },
    }),
    LibraryLeaseLostError,
  )
  assert.ok(seen[0]?.includes('memoirs') && seen[0].includes('tombstones') && seen[0].includes('meta'), `it ran in the removal's transaction (${seen[0]})`)
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])
  assert.deepEqual(tombstones(browser.idb), [])
  assert.equal(libraryOf(browser.idb).stats.memoirs, 3, 'the statistics did not move')
  // Not throwing, it removes as before.
  assert.equal((await one.library.remove('b', b.updatedAt, b.rev, undefined, { inTransaction: (tx) => { seen.push(String(tx.mode)) } })).removed, true)
  assert.equal(seen.at(-1), 'readwrite')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'c'])
})

test('4c: answerOldRemoved fences its removals (step answer, inside the removal\'s transaction), and a lost lease removes nothing and says superseded', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const tab = await step1Load(browser)
  committed(await page(browser).migration.migrate())
  await step1Write(browser, tab.filter(({ id }) => id !== 'm07'))
  done(await page(browser).imports.run())
  const open = noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed')
  assert.equal(open?.kind === 'old-removed' ? open.state : null, 'open')

  const steps: Array<{ at: string; memoirs: boolean }> = []
  let lose = true
  const fenced = page(browser, {
    imports: {
      fence: (tx, at) => {
        const withMemoirs = [...tx.objectStoreNames].includes('memoirs')
        steps.push({ at, memoirs: withMemoirs })
        // The lease is gone when the removal's own transaction asks.
        if (lose && at === 'answer' && withMemoirs) throw new LibraryLeaseLostError('taken-over')
      },
    },
  })
  assert.deepEqual(await fenced.imports.answerOldRemoved('remove'), { result: 'skipped', reason: 'superseded' })
  assert.deepEqual(steps.filter((entry) => entry.memoirs), [{ at: 'answer', memoirs: true }], 'the removal asked the fence, in its own transaction')
  assert.equal(libraryIds(browser.idb).includes('m07'), true, 'nothing was removed')
  assert.deepEqual(tombstones(browser.idb), [])
  assert.equal((noticesOf(browser.idb).find((entry) => entry.kind === 'old-removed') as { state: string }).state, 'open', 'the notice is still open')

  lose = false
  steps.length = 0
  assert.deepEqual(await fenced.imports.answerOldRemoved('remove'), { result: 'done', count: 1, skipped: 0 })
  assert.deepEqual(steps.filter((entry) => entry.memoirs).map(({ at }) => at), ['answer'])
  assert.equal(libraryIds(browser.idb).includes('m07'), false)
  assert.deepEqual(tombstones(browser.idb).map(({ id }) => id), ['m07'])
})

test('4c: without Web Locks, answerOldRemoved goes through the lease: a live lease of another page stops it, a released one lets it through', async () => {
  const browser = noLocksBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(thirty()) }])
  installWindow(browser)
  const tab = await step1Load(browser)
  committed(await page(browser).migration.migrate())
  await step1Write(browser, tab.filter(({ id }) => id !== 'm07'))
  done(await page(browser).imports.run())
  // Another page holds a live lease: this one does not even start.
  const rival = page(browser)
  let release: () => void = () => undefined
  const hold = new Promise<void>((resolve) => { release = resolve })
  const holding = rival.lease?.run(() => hold)
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  assert.deepEqual(await page(browser).imports.answerOldRemoved('remove'), { result: 'skipped', reason: 'superseded' })
  assert.equal(libraryIds(browser.idb).includes('m07'), true)
  release()
  await holding
  assert.deepEqual(await page(browser).imports.answerOldRemoved('remove'), { result: 'done', count: 1, skipped: 0 })
  assert.equal(libraryIds(browser.idb).includes('m07'), false)
})

test('4c: ordinary saves take no lease: a live lease of another page does not hold one up, and a save between two batches of a run is neither lost nor stops the run', async () => {
  const { browser, one, ids } = await noLocksWithInbox(3)
  const rival = page(browser, { imports: { batchMemoirs: 1 } })
  // (1) Another page holds a live lease and the save goes through: it takes the library's own transaction, not the lease.
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('lease', { holder: 'ghost', token: 9, until: leaseMs + LEASE_MS })
  const before = await one.library.load('b')
  assert.ok(before)
  await one.library.save({ draft: { ...before, title: 'Edited while a lease was held', updatedAt: LATER }, base: before })
  assert.equal((await one.library.load('b'))?.title, 'Edited while a lease was held')
  assert.deepEqual(leaseOf(browser.idb), { holder: 'ghost', token: 9, until: leaseMs + LEASE_MS }, 'the save did not touch the lease')
  // The imports run is the one that waits (the lease is the ghost's until it expires).
  assert.deepEqual(await rival.imports.run(), { result: 'skipped', reason: 'superseded' })
  leaseMs += LEASE_MS + 1_000

  // (2) A save between two batches of a run: the run is not stopped by it, and the save is not lost.
  const c = await one.library.load('c')
  assert.ok(c)
  let saved: Promise<unknown> | undefined
  let imported = 0
  const running: Page = page(browser, {
    imports: {
      batchMemoirs: 1,
      fence: async (tx, at) => {
        await running.lease?.fence(tx, at)
        if (at === 'import' && (imported += 1) === 1) {
          // Asked without waiting: the save's transaction queues behind this one, as a save from another tab would.
          saved = one.library.save({ draft: { ...c, title: 'Edited between batches', updatedAt: LATER }, base: c })
        }
      },
    },
  })
  done(await running.imports.run())
  await saved
  assert.equal((await one.library.load('c'))?.title, 'Edited between batches', 'the save is there')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', ...ids], 'and so is everything the run imported')
  assert.equal(libraryOf(browser.idb).stats.memoirs, 3 + ids.length, 'the statistics add up')
  assert.equal(leaseOf(browser.idb)?.until, 0)
})

test('4c: Delete all takes no lease either: it goes through in the middle of a run, which then stops, and nothing of the old library comes back', async () => {
  // The old build's memoirs are older than the Delete all (the person made them before pressing it).
  const { browser, one } = await noLocksWithInbox(3, '2026-05-20T00:00:00.000Z')
  let imported = 0
  let clearing: Promise<unknown> | undefined
  const running: Page = page(browser, {
    imports: {
      batchMemoirs: 1,
      fence: async (tx, at) => {
        await running.lease?.fence(tx, at)
        // The person presses Delete all in another tab after the first batch.
        if (at === 'import' && (imported += 1) === 1) clearing = one.clear.deleteAll()
      },
    },
  })
  const outcome = await running.imports.run()
  await clearing
  assert.deepEqual(outcome, { result: 'skipped', reason: 'clear-pending' }, 'the next write found the Delete all that had begun')
  assert.deepEqual(libraryIds(browser.idb), [], 'the library is cleared, and what the run had imported with it')
  assert.equal(metaValue(browser.idb, 'clear-intent'), undefined, 'the Delete all finished')
  assert.deepEqual(inboxKeys(browser.idb), [], 'and the inbox with it')
  // The next launch finds the library as the Delete all left it.
  assert.equal(done(await page(browser).imports.run()).totals.added, 0)
  assert.deepEqual(libraryIds(browser.idb), [])
})

test('4c: a Delete all that finishes between a batch\'s plan and its write makes the plan stale: the batch is planned again against the new watermark, and the old memoirs are held, not added', async () => {
  const { browser } = await noLocksWithInbox(2, '2026-05-20T00:00:00.000Z')
  let writes = 0
  const running: Page = page(browser, {
    imports: {
      batchMemoirs: 1,
      fence: async (tx, at) => {
        await running.lease?.fence(tx, at)
        // The first batch has been planned and its write transaction has begun; a Delete all of another tab finished just
        // before it (committed data, written straight in), so the watermark the plan used is out of date.
        if (at === 'import' && (writes += 1) === 1) {
          const lib = libraryOf(browser.idb)
          view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...lib, clearedAt: '2026-05-25T00:00:00.000Z' })
        }
      },
    },
  })
  done(await running.imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'], 'nothing from before the Delete all was added')
  const held = noticesOf(browser.idb).find((notice) => notice.kind === 'old-held')
  assert.ok(held && held.kind === 'old-held' && held.count === 2, JSON.stringify(held))
  assert.equal(inboxKeys(browser.idb).length, 1, 'the snapshot waits for the person\'s answer')
})

/** What a Delete all of another tab leaves in memoir.client when its step 3 finishes: everything cleared, and a fresh sentinel. Written straight in. */
function sentinelAtOf(fake: FakeIdb): string | undefined {
  const live = clientView(fake).get(LIVE) as { v4?: { at?: string } } | undefined
  return live?.v4?.at
}

function deleteAllLeavesClient(browser: Browser, at: string): void {
  clientView(browser.idb).clear()
  clientView(browser.idb).set(LIVE, buildSentinel({ at, migrationId: 'mig-1' }))
}

test('4c review: without Web Locks a scrub cannot put a held snapshot back after a Delete all took it: the write is refused in its own transaction, and nothing is left once the Delete all is done', async () => {
  const browser = noLocksBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, STANDARD())
  done(await one.imports.run())
  writeLive(browser, [...STANDARD(), memoir('d')])
  done(await one.imports.run())
  const held = importsOf(browser.idb).held.find((entry) => entry.inboxKey !== PRE_V4)
  assert.ok(held, 'a snapshot is held, with the memoir that is to be scrubbed in it')
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('imports', { ...importsOf(browser.idb), scrub: ['d'] })

  let fired = 0
  const tabA: Page = page(browser, {
    imports: {
      fence: async (tx, at) => {
        await tabA.lease?.fence(tx, at)
        // The scrub has committed its note that the new key is coming; the Delete all of tab B finishes before the key is written.
        if (at === 'scrub' && (fired += 1) === 1) deleteAllLeavesClient(browser, '2026-06-03T00:00:00.000Z')
      },
    },
  })
  assert.deepEqual(await tabA.imports.scrub(), { result: 'skipped', reason: 'cleared-meanwhile' }, 'the Delete all has finished: nothing is pending, so not clear-pending')
  assert.deepEqual(inboxKeys(browser.idb), [], 'the held snapshot did not come back under a new key')
  assert.equal(sentinelAtOf(browser.idb), '2026-06-03T00:00:00.000Z', 'and the Delete all\'s sentinel is untouched')

  // The Delete all finishes (its own replay is idempotent): nothing is left that asks about what the person deleted.
  await one.clear.deleteAll()
  done(await page(browser).imports.run())
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.deepEqual(importsOf(browser.idb).held, [])
  assert.equal(noticesOf(browser.idb).some((notice) => notice.kind === 'old-held' && notice.state === 'open'), false)
  assert.deepEqual(libraryIds(browser.idb), [])
})

test('4c review: without Web Locks collect-local does not accept the fresh sentinel of a Delete all that came after the run looked: the fallback is not put in memoir.client, and not given a revision', async () => {
  const browser = noLocksBrowser()
  const one = await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls1', { updatedAt: LATER })], 'r9'))
  let fired = false
  const real = browser.localStorage
  const trap = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (prop !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (key: string) => {
        const text = target.getItem(key)
        // The run has read the key; the Delete all of another tab finishes (it removes the key too) before the run writes.
        if (key === LS_V2 && text !== null && !fired) {
          fired = true
          deleteAllLeavesClient(browser, '2026-06-03T00:00:00.000Z')
          target.removeItem(LS_V2)
        }
        return text
      }
    },
  }) as unknown as Storage
  const tabA = page(browser, { imports: { localStorage: trap } })
  assert.deepEqual(await tabA.imports.run(), { result: 'skipped', reason: 'cleared-meanwhile' })
  assert.equal(fired, true)
  assert.deepEqual(inboxKeys(browser.idb), [], 'the old fallback did not come back as an inbox key')
  assert.equal((clientView(browser.idb).get(LIVE) as { fallbackRevision?: string }).fallbackRevision, undefined, 'the fresh sentinel was not touched')
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c'])
  void one
})

test('a fallback an older tab replaces while the run is collecting the one before it is not removed: both are imported (PR 6 review)', async () => {
  // The step 1 build writes localStorage without the Web Lock, so holding it does not keep the key still.
  for (const way of ['collect', 'stale', 'applied'] as const) {
    const browser = createFakeBrowser()
    await retired(browser, STANDARD())
    const read = way === 'stale'
      ? JSON.stringify({ version: 2, updatedAt: '2026-04-01T00:00:00.000Z', memoirs: [memoir('ls1')] })
      : fallback([memoir('ls1', { updatedAt: LATER })], 'r9')
    if (way === 'applied') clientView(browser.idb).set(LIVE, { ...(clientView(browser.idb).get(LIVE) as object), fallbackRevision: 'r9' })
    const newer = fallback([memoir('ls1', { updatedAt: LATER }), memoir('ls2', { updatedAt: LATER })], 'r10')
    browser.localStorage.data.set(LS_V2, read)
    let fired = false
    const trap = new Proxy(browser.localStorage, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown
        if (prop !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
        return (key: string) => {
          const text = target.getItem(key)
          if (key === LS_V2 && text === read && !fired) {
            fired = true
            target.data.set(LS_V2, newer)
          }
          return text
        }
      },
    }) as unknown as Storage
    const one = page(browser, { imports: { localStorage: trap } })
    done(await one.imports.run())
    done(await one.imports.run())
    assert.equal(fired, true, way)
    assert.equal(libraryIds(browser.idb).includes('ls2'), true, `${way}: the newer save was not lost`)
    assert.equal(browser.localStorage.data.has(LS_V2), false, `${way}: and its key went once it was collected`)
  }
})

test('4c review: an older build that overwrites the sentinel in the middle of a run stops the write with its own reason, sentinel-changed (try again), not clear-pending; the next run collects the new record', async () => {
  const browser = noLocksBrowser()
  await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls1', { updatedAt: LATER })], 'r9'))
  let fired = false
  const real = browser.localStorage
  const trap = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (prop !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (key: string) => {
        const text = target.getItem(key)
        if (key === LS_V2 && text !== null && !fired) {
          fired = true
          // An older build saves: the sentinel is replaced by its record (no Delete all, no marker).
          writeLive(browser, [...STANDARD(), memoir('older', { updatedAt: LATER })])
        }
        return text
      }
    },
  }) as unknown as Storage
  const tabA = page(browser, { imports: { localStorage: trap } })
  assert.deepEqual(await tabA.imports.run(), { result: 'skipped', reason: 'sentinel-changed' })
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), false, 'the older build\'s record was not written over')
  assert.deepEqual(inboxKeys(browser.idb), [])
  // Try again: the record is retired and imported, and the fallback with it.
  done(await page(browser).imports.run())
  assert.deepEqual(libraryIds(browser.idb), ['a', 'b', 'c', 'ls1', 'older'])
})

test('4c review: a write on the old layout is refused while a Delete all has marked itself in localStorage since the run looked', async () => {
  const browser = noLocksBrowser()
  await retired(browser, STANDARD())
  browser.localStorage.data.set(LS_V2, fallback([memoir('ls1', { updatedAt: LATER })], 'r9'))
  let fired = false
  const real = browser.localStorage
  const trap = new Proxy(real, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (prop !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (key: string) => {
        const text = target.getItem(key)
        if (key === LS_V2 && text !== null && !fired) {
          fired = true
          target.setItem(LIBRARY_PENDING_CLEAR_KEY, 'v2:6f1c2a52-6f3e-4d0c-9b53-000000000099')
        }
        return text
      }
    },
  }) as unknown as Storage
  const tabA = page(browser, { imports: { localStorage: trap } })
  assert.deepEqual(await tabA.imports.run(), { result: 'skipped', reason: 'clear-pending' })
  assert.deepEqual(inboxKeys(browser.idb), [])
  assert.ok(browser.localStorage.data.has(LS_V2), 'the key stays where it was')
})

test('4c review: answering Add to held memoirs stops when a Delete all moved the watermark since the answer began: nothing the person deleted is added to the cleared library', async () => {
  const browser = noLocksBrowser()
  const one = await retired(browser, STANDARD())
  await one.clear.deleteAll()
  writeLive(browser, STANDARD())
  done(await one.imports.run())
  assert.equal(importsOf(browser.idb).held.length, 1)
  let writes = 0
  const answering: Page = page(browser, {
    imports: {
      fence: async (tx, at) => {
        await answering.lease?.fence(tx, at)
        // Another tab's Delete all finished between the plan and the write of the first batch.
        if (at === 'import' && (writes += 1) === 1) {
          view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', { ...libraryOf(browser.idb), clearedAt: '2026-06-03T00:00:00.000Z' })
        }
      },
    },
  })
  assert.deepEqual(await answering.imports.answerOldHeld('add'), { result: 'skipped', reason: 'cleared-meanwhile' })
  assert.deepEqual(libraryIds(browser.idb), [], 'the held memoirs were not added again')
})

test('4c review: onCommitted tells the migration when it was stopped: retired is false and retireError says why (a lease that went to another run is "superseded")', async () => {
  const browser = noLocksBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  // Another run takes the lease right after the migration commits (as a rival of a stalled run would), so the retire's first write is refused.
  let seized = false
  const stalled: Page = page(browser, {
    migration: {
      onCommitted: async () => {
        if (!seized) {
          seized = true
          const lease = leaseOf(browser.idb)!
          view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('lease', { holder: 'rival', token: lease.token + 1, until: leaseMs + LEASE_MS })
        }
        return stalled.imports.onCommitted()
      },
    },
  })
  const result = committed(await stalled.migration.migrate())
  assert.equal(result.retired, false)
  assert.equal(result.retireError, 'superseded')
})

test('4c: a migration and the imports of one page share the page\'s lease: the retire runs under the migration\'s, with one token for the whole run', async () => {
  const browser = noLocksBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.equal(result.retired, true, 'the hook ran (a lease of its own would have been refused)')
  assert.equal(leaseOf(browser.idb)?.token, 1, 'one run, one token')
  assert.equal(leaseOf(browser.idb)?.until, 0)
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
})

test('4c: a migrate and an imports run started together on one page queue behind each other, as they would behind the Web Lock', async () => {
  const browser = noLocksBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(STANDARD()) }])
  installWindow(browser)
  const one = page(browser, { hook: false })
  const [migrated, launched] = await Promise.all([one.migration.migrate(), one.imports.run()])
  assert.equal(migrated.result, 'committed', JSON.stringify(migrated))
  // The imports run asked second and ran second: the library was authoritative by then, and it retired the old record.
  assert.equal(launched.result, 'done', JSON.stringify(launched))
  assert.equal(isSentinel(clientView(browser.idb).get(LIVE)), true)
  assert.equal(leaseOf(browser.idb)?.token, 2, 'two runs, two tokens')
})

test('a voice note written to the old record is imported into its own asset', async () => {
  const browser = createFakeBrowser()
  const one = await retired(browser, STANDARD())
  const voiceNote = { dataUrl: 'data:audio/webm;base64,AAAABBBB', seconds: 8, recordedAt: '2026-04-25T18:00:00.000Z' }
  await p1aSave(browser, (memoirs) => [...memoirs, memoir('spoken', { updatedAt: LATER, voiceNote })])
  await one.imports.onCommitted()
  done(await one.imports.run())
  assert.deepEqual((await one.library.load('spoken'))?.voiceNote, voiceNote)
  assert.match((body(browser.idb, 'spoken').voiceNote as { dataUrl: { key: string } }).dataUrl.key, /^voice:spoken#/)
})
