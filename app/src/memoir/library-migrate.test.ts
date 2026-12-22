// Phase 4a (docs/19 3.5, 5.2): the migration that copies the old library into memoir.library, verifies it and commits it,
// on the in-house fake IndexedDB. A page is a store plus a library plus a migration; a crash and a restart make a new
// one on the same data. The crash sweeps walk every commit of the run (before and after) and every localStorage
// write, for each source the migration can have, and demand: the old record is never touched, an authoritative
// library is a whole one, and finishing after the restart ends where an uninterrupted run ends.
import assert from 'node:assert/strict'
import test, { afterEach, beforeEach } from 'node:test'
import { createFakeBrowser, installFakeNavigator } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { buildSentinel, ClientTimeoutError, createLibraryClear, LIBRARY_PENDING_CLEAR_KEY, MIGRATION_ATTEMPTS_KEY, MIGRATION_BLOCKED_KEY } from './library-clear.ts'
import { createLibraryLease, LEASE_MAX_AHEAD_MS, LEASE_MS } from './library-lease.ts'
import { createLibrary } from './library-ops.ts'
import {
  BACKOFF_DAYS,
  createLibraryMigration,
  fingerprintOldRecord,
  MAX_ATTEMPTS,
  MigrationInconsistentError,
  sameRaw,
} from './library-migrate.ts'
import type { LibraryMigrationOptions, MigrationOutcome } from './library-migrate.ts'
import {
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  createLibraryStore,
  LIBRARY_DB_NAME,
  oldFormatRecord,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type { ImportsState, LibraryMeta, MigrationState, Notice } from './library-store.ts'
import { createArchiveStore, readArchiveWithReport, updateArchiveLockHeld } from './storage.ts'
import { NOTICE_MEMOIR_ID, readStoredRecord } from './stored-records.ts'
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
const V2_MARKER = 'v2:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a12'
const T0 = Date.parse('2026-06-01T10:00:00.000Z')

let clockMs = T0
const now = () => new Date(clockMs)
/** The device clock the lease reads (4c). It is not `now`: a run that is restarted minutes later must not change what it writes. */
let leaseMs = T0
let restoreNavigator: (() => void) | null = null
/** Run ids of the lease: unique across the pages of a test, so a rival is never mistaken for the holder it replaced. */
let holderSeq = 0

beforeEach(() => {
  clockMs = T0
  leaseMs = T0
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

/** A record as an older build left it: a field this build does not know, a writer stamp, an odd value. */
function oldMemoir(id: string): Record<string, unknown> {
  return { ...memoir(id), mystery: { nested: [1, 2, { deep: true }] }, _w: { build: 'old', fields: ['id', 'title'] } }
}

const AUDIO = { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAABBBB' } as const

function oldRecord(records: unknown[], updatedAt = SEEDED_AT) {
  return { version: 3, updatedAt, memoirs: records }
}

function seedClient(fake: FakeIdb, records: Array<{ key: string; value: unknown }>) {
  fake.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records }] })
}

/** A window with the browser's localStorage and IndexedDB, for `storage.ts` (the reconcile pass and the old build's reads). */
function installWindow(browser: Browser): void {
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
}

/**
 * `noLocks` is a browser with no `navigator.locks` (iOS Safari 15.0 to 15.3, some WebViews): the migration takes the lease of 4c,
 * with a clock of the test's own (`leaseMs`).
 */
type PageOptions = Partial<LibraryMigrationOptions> & { noLocks?: boolean }

/**
 * The reconcile pass of a page that dies with the browser. A crash makes the pass's own transaction fail, and the pass
 * swallows every error on purpose, so without this the dead page would carry on and find the restarted browser working.
 * The fake's `epoch` moves at every crash and restart: a pass that finds it moved never gives control back.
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

/** A page: its own connections, the browser's locks and localStorage. */
function page(browser: Browser, pageOptions: PageOptions = {}) {
  const { noLocks, ...options } = pageOptions
  // A page of a browser with no locks may carry on after a crash (see `mortal`); the others keep the plain factory.
  const idbFactory = noLocks ? mortal(browser.idb) : browser.idb.indexedDB
  const store = createLibraryStore({ indexedDB: idbFactory })
  const lease = noLocks ? createLibraryLease({ store, now: () => leaseMs, createId: () => `holder-${(holderSeq += 1)}` }) : null
  // The library and the Delete all of a browser with no locks take none (`navigator.locks` is missing there too).
  const alone = noLocks ? {} : { locks: browser.locks }
  const library = createLibrary({ store, ...alone, IDBKeyRange: browser.idb.IDBKeyRange, now, today: () => '2026-06-01', build: 'test' })
  const clear = createLibraryClear({
    store,
    ...alone,
    indexedDB: idbFactory,
    localStorage: browser.localStorage as unknown as Storage,
    now,
  })
  const migration = createLibraryMigration({
    store,
    ...(lease ? { lease } : { locks: browser.locks }),
    indexedDB: idbFactory,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: browser.localStorage as unknown as Storage,
    estimate: () => browser.storage.estimate(),
    now,
    today: () => '2026-06-01',
    createId: () => 'mig-1',
    build: 'test',
    reconcile: reconcileOf(browser.idb),
    ...options,
  })
  return { store, library, clear, migration, lease }
}

/** The browser of a `noLocks` page: `navigator.locks` is missing, for the whole test. */
function noLocksBrowser(): Browser {
  const browser = createFakeBrowser({ locks: false })
  restoreNavigator?.()
  restoreNavigator = installFakeNavigator(browser.navigator)
  return browser
}

/** `meta['lease']` as it is stored. */
function leaseValue(fake: FakeIdb): { holder: string; token: number; until: number } | undefined {
  return metaValue(fake, 'lease') as { holder: string; token: number; until: number } | undefined
}

/** Takes the lease record out, for the comparison of two end states: its token and holder say how many runs there were, not what they wrote. */
function withoutLease(fake: FakeIdb): void {
  if (fake.databaseNames().includes(LIBRARY_DB_NAME) && fake.storeNames(LIBRARY_DB_NAME).includes(STORE_META)) view(fake, LIBRARY_DB_NAME, STORE_META).delete('lease')
}

function view(fake: FakeIdb, db: string, name: string) {
  return fake.view(db, name)
}

function metaValue(fake: FakeIdb, key: string): unknown {
  // A run cut at its very first commit leaves no database (or one without stores yet): nothing there.
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME) || !fake.storeNames(LIBRARY_DB_NAME).includes(STORE_META)) return undefined
  return view(fake, LIBRARY_DB_NAME, STORE_META).get(key)
}

function metaKeys(fake: FakeIdb): string[] {
  return view(fake, LIBRARY_DB_NAME, STORE_META).keys().map(String).sort()
}

function localKeys(browser: Browser): string[] {
  return [...browser.localStorage.data.keys()].sort()
}

function everything(browser: Browser) {
  return { idb: browser.idb.snapshot(), local: [...browser.localStorage.data.entries()] }
}

function clientSnapshot(fake: FakeIdb) {
  return fake.snapshot().databases.find(({ name }) => name === CLIENT) ?? null
}

function librarySnapshot(fake: FakeIdb) {
  return fake.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME) ?? null
}

async function migrated(browser: Browser, options: PageOptions = {}, retry = false): Promise<MigrationOutcome> {
  return page(browser, options).migration.migrate({ retry })
}

function committed(outcome: MigrationOutcome) {
  assert.equal(outcome.result, 'committed', JSON.stringify(outcome))
  return outcome as Extract<MigrationOutcome, { result: 'committed' }>
}

/** The old library with every kind of record the migration has to place. */
function richRecords() {
  const sealed = createArchiveStore([memoir('s1', { sealedUntil: '2031-01-01' })]).memoirs
  const plain = memoir('plainseal', { sealedUntil: '2031-02-02' })
  const dupA = memoir('dup', { title: 'First of dup' })
  const dupB = memoir('dup', { title: 'Second of dup', updatedAt: '2026-04-26T12:00:00.000Z', assets: [photo('asset-1', 'otherphoto')] })
  return [
    oldMemoir('a'),
    memoir('b', { musicTrack: AUDIO }),
    memoir('c', { assets: [photo('same', 'one'), photo('same', 'one'), photo('twin', 'one'), photo('diff', 'p'), photo('diff', 'q')] }),
    ...sealed,
    plain,
    dupA,
    dupB,
    { ...dupA },
    { id: 'bad', title: 'Secret title' },
    'a string',
    null,
    42,
    { id: 'seal-x', title: 'Hidden', sealedUntil: 'not a day', sealed: { v: 9 } },
  ]
}

const RICH_IDS = ['a', 'b', 'c', 's1', 'plainseal', 'dup']

function seedRich(browser: Browser, extra: Array<{ key: string; value: unknown }> = []): unknown[] {
  const records = richRecords()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(records) }, ...extra])
  installWindow(browser)
  return records
}

async function libraryIds(browser: Browser): Promise<string[]> {
  const probe = page(browser)
  const report = await probe.library.list()
  probe.store.close()
  return report.summaries.map(({ id }) => id).sort()
}

const SMALL = { batchMemoirs: 2 }

// ---------------------------------------------------------------------------------------------------
// The happy path

test('a normal old library migrates: every memoir, photo, audio and unknown field comes across, the old record is untouched', async () => {
  const browser = createFakeBrowser()
  const records = seedRich(browser)
  const before = clientSnapshot(browser.idb)
  const grants = browser.locks.grants
  const one = page(browser, SMALL)
  const result = committed(await one.migration.migrate())

  assert.equal(result.sourceKind, 'live')
  assert.equal(result.origin, 'migrated')
  assert.equal(browser.locks.grants, grants + 1, 'the whole run took the Web Lock exactly once (it is not reentrant)')
  assert.deepEqual(clientSnapshot(browser.idb), before, 'memoir.client is untouched')
  assert.deepEqual(localKeys(browser), [], 'the localStorage mirrors are gone')

  const report = await one.library.list()
  const ids = report.summaries.map(({ id }) => id).sort()
  assert.deepEqual(ids.filter((id) => RICH_IDS.includes(id)), [...RICH_IDS].sort())
  assert.equal(ids.length, RICH_IDS.length + 1, 'the second, different memoir of the repeated id is the one more')
  assert.equal(report.authoritative, true)
  assert.equal(report.mode, 'v4')

  // The same memoirs the old loader reads (raw against raw is checked inside; this is the app's view of it).
  for (const id of ['a', 'b', 'c', 'plainseal']) {
    const raw = records.find((record) => (record as { id?: string })?.id === id)
    assert.deepEqual(await one.library.load(id), readStoredRecord(raw)?.memoir, id)
  }
  // Unknown fields and the writer stamp are kept in the stored body.
  const a = view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).get('a') as { body: Record<string, unknown>; rev: number }
  assert.deepEqual(a.body.mystery, { nested: [1, 2, { deep: true }] })
  assert.deepEqual(a.body._w, { build: 'old', fields: ['id', 'title'] })
  assert.equal(a.rev, 1)
  // No sentinel and no notice memoir in the library.
  assert.ok(!ids.includes(NOTICE_MEMOIR_ID))
  assert.equal(metaKeys(browser.idb).includes('notices'), false)
})

test('the statistics are exact: they equal the footprint of what was stored, and later saves and removes keep them right', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a'), memoir('b', { musicTrack: AUDIO }), memoir('c', { assets: [photo('x', 'k', 100)] })]) }])
  installWindow(browser)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  const photos = (id: string) => (view(browser.idb, LIBRARY_DB_NAME, STORE_ASSETS).values() as Array<{ memoirId: string; kind: string; data: string }>)
    .filter((asset) => asset.memoirId === id && asset.kind === 'photo').reduce((sum, asset) => sum + asset.data.length, 0)
  const audio = (id: string) => (view(browser.idb, LIBRARY_DB_NAME, STORE_ASSETS).values() as Array<{ memoirId: string; kind: string; data: string }>)
    .filter((asset) => asset.memoirId === id && asset.kind === 'audio').reduce((sum, asset) => sum + asset.data.length, 0)
  const stats = (metaValue(browser.idb, 'library') as LibraryMeta).stats
  assert.deepEqual(stats, result.stats)
  assert.equal(stats.memoirs, 3)
  assert.equal(stats.photoBytes, photos('a') + photos('b') + photos('c'))
  assert.equal(stats.audioBytes, audio('b'))
  assert.equal(stats.audioBytes, AUDIO.dataUrl.length)
  const text = (view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).values() as Array<{ body: unknown }>).reduce((sum, record) => sum + JSON.stringify(record.body).length, 0)
  assert.equal(stats.textBytes, text)

  // A save and a remove after the migration move the numbers from where the migration left them.
  const listed = await one.library.list()
  for (const summary of listed.summaries) await one.library.remove(summary.id, summary.updatedAt, summary.rev)
  assert.deepEqual((metaValue(browser.idb, 'library') as LibraryMeta).stats, { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }, 'exact numbers return to zero, never below')
})

test('imports is written once, at the commit: source, seen, renamed and the ids waiting in meta[scrub]', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  // `remove` ran before any migration and left an id in meta['scrub'] (3.6 "Where remove puts the id").
  const early = page(browser)
  await early.library.ensure({ origin: 'migrated', authoritative: false })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('scrub', ['gone-before'])
  early.store.close()
  committed(await migrated(browser, SMALL))
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  assert.equal(imports.preV4, 'none')
  assert.deepEqual(imports.scrub, ['gone-before'], 'meta[scrub] moved into imports.scrub')
  assert.equal(metaValue(browser.idb, 'scrub'), undefined, 'and was deleted in the same transaction')
  assert.deepEqual(Object.keys(imports.source).sort(), [...RICH_IDS].sort(), 'the source ids: keepers only')
  assert.equal(imports.source.a, '2026-04-25T12:00:00.000Z')
  assert.deepEqual(imports.seen.a?.includes('mystery'), true)
  assert.deepEqual(imports.held, [])
  // duplicate ids: the first keeps its id, recorded with newId null; the different one is mapped to a fresh id
  const kept = imports.renamed.find((entry) => entry.oldId === 'dup' && entry.newId === null)
  const moved = imports.renamed.find((entry) => entry.oldId === 'dup' && entry.newId !== null)
  assert.ok(kept && moved)
  assert.equal(imports.renamed.length, 2, 'the identical copy needs no entry')
  assert.notEqual(kept.key, moved.key)
  assert.equal(moved.updatedAt, '2026-04-26T12:00:00.000Z')
  const migration = metaValue(browser.idb, 'migration') as Extract<MigrationState, { state: 'committed' }>
  assert.equal(migration.state, 'committed')
  assert.equal(migration.id, 'mig-1')
  assert.equal(migration.source.count, 8, 'the fingerprint is of the old record: its readable records')
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).migrationId, 'mig-1')
})

test('the fingerprint is the one 4b computes of the live record', async () => {
  const browser = createFakeBrowser()
  const records = seedRich(browser)
  const result = committed(await migrated(browser, SMALL))
  assert.deepEqual(result.source, await fingerprintOldRecord(oldRecord(records)))
  assert.equal(result.source.unreadable, 5)
  assert.equal(result.source.count, 8, 'every readable record, a repeated id counted each time')
})

test('a sealed memoir migrates sealed: the library keeps the seal, hides what is inside, and can hand back the very envelope', async () => {
  const browser = createFakeBrowser()
  const records = seedRich(browser)
  const envelope = records.find((record) => (record as { sealed?: unknown })?.sealed !== undefined && (record as { id?: string }).id === 's1')
  assert.ok(envelope)
  const one = page(browser, SMALL)
  committed(await one.migration.migrate())
  const report = await one.library.list()
  const sealed = report.summaries.find(({ id }) => id === 's1')
  assert.deepEqual(sealed, { sealed: true, id: 's1', createdAt: '2026-04-25T12:00:00.000Z', updatedAt: '2026-04-25T12:00:00.000Z', rev: 1, day: sealed && 'day' in sealed ? sealed.day : '', sealedUntil: '2031-01-01' })
  assert.equal(JSON.stringify(report).includes('Title of s1'), false, 'the report never carries the title of a sealed memoir')
  assert.equal(await one.library.loadAsset('s1', 'asset-1'), null, 'its photos are not served while it is sealed')
  const stored = view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).get('s1') as { body: Record<string, unknown>; envelope?: unknown }
  assert.equal(stored.body.sealedUntil, '2031-01-01', 'a library keeps the plain body with the seal day inside (3.10)')
  assert.equal(stored.body.sealed, undefined)
  // The envelope is rebuilt exactly (this is what the verification compared).
  const loaded = await one.library.load('s1')
  assert.ok(loaded)
  assert.deepEqual(oldFormatRecord(Object.assign({}, stored.body, { assets: loaded.assets.map((asset) => ({ ...(stored.body.assets as Array<Record<string, unknown>>).find((entry) => entry.id === asset.id), dataUrl: asset.dataUrl })) }), stored.envelope as never), envelope)
  // A plain record with a seal day (written before the envelope existed) is kept as it was, plain.
  const plain = view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).get('plainseal') as { body: Record<string, unknown> }
  assert.equal(plain.body.sealedUntil, '2031-02-02')
  assert.ok(report.summaries.find(({ id }) => id === 'plainseal')?.sealed)
})

test('unreadable records go to salvage verbatim, with the title that may be seen, and never a sealed one', async () => {
  const browser = createFakeBrowser()
  const records = seedRich(browser, [{ key: 'memoir.archive.corrupt', value: ['spare one', { raw: 2 }] }])
  const one = page(browser, SMALL)
  const result = committed(await one.migration.migrate())
  const listed = await one.library.listSalvage()
  const kinds = listed.map(({ kind }) => kind).sort()
  // 5 unreadable records, 2 spare-copy values, 2 originals of the repeated id (the identical copy shares one key with its twin)
  assert.deepEqual(kinds.filter((kind) => kind === 'unreadable-memoir').length, 5)
  assert.equal(kinds.filter((kind) => kind === 'unparsed-archive').length, 2)
  assert.equal(kinds.filter((kind) => kind === 'duplicate-id').length, 2)
  assert.equal(result.salvaged, 5 + 2 + 2, 'and the two later records of the repeated id')
  const bad = listed.find(({ id }) => id === 'bad')
  assert.equal(bad?.title, 'Secret title')
  const hidden = listed.find(({ id }) => id === 'seal-x')
  assert.equal(hidden?.title, null, 'a record that carries a seal never shows its title')
  const raw = await one.library.readSalvage(bad!.key)
  assert.deepEqual(raw?.raw, records.find((record) => (record as { id?: string })?.id === 'bad'))
  const report = await one.library.list()
  assert.equal(report.unreadable.length, 5 + 2, 'list() reports them as "couldn\'t be read", the duplicate originals are not damage')
  assert.equal(JSON.stringify(report).includes('Hidden'), false)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).size, result.salvaged, 'one record each')
})

test('assets are kept once per distinct data: repeated ids with the same data share a record, different data get content keys', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  committed(await migrated(browser, SMALL))
  const assets = view(browser.idb, LIBRARY_DB_NAME, STORE_ASSETS).values() as Array<{ memoirId: string; id: string; kind: string; data: string }>
  const ofC = assets.filter(({ memoirId }) => memoirId === 'c').map(({ id }) => id).sort()
  assert.equal(ofC.length, 4, 'same+same share one record; twin is its own; diff has two data strings')
  assert.ok(ofC.includes('same') && ofC.includes('twin'))
  assert.equal(ofC.filter((id) => id.startsWith('diff#')).length, 2, 'two data strings under one id: every entry gets a content key')
  const audio = assets.filter(({ memoirId, kind }) => memoirId === 'b' && kind === 'audio')
  assert.equal(audio.length, 1)
  assert.match(audio[0].id, /^audio:b#[0-9a-f]{16}:\d+$/)
  const c = await page(browser).library.load('c')
  assert.deepEqual(c?.assets.map(({ id, dataUrl }) => [id, dataUrl]), [photo('same', 'one'), photo('same', 'one'), photo('twin', 'one'), photo('diff', 'p'), photo('diff', 'q')].map(({ id, dataUrl }) => [id, dataUrl]))
})

test('a repeated id: the first keeps it, a different later memoir gets a stable fresh id, the originals are salvaged, nothing is lost', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  committed(await migrated(browser, SMALL))
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  const moved = imports.renamed.find((entry) => entry.newId !== null)
  assert.ok(moved?.newId)
  assert.match(moved.newId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  const one = page(browser)
  assert.equal((await one.library.load('dup'))?.title, 'First of dup')
  const second = await one.library.load(moved.newId)
  assert.equal(second?.title, 'Second of dup')
  assert.equal(second?.id, moved.newId)
  // A second browser migrating the same old library gets the same id (a resume must find its own copy).
  const other = createFakeBrowser()
  seedRich(other)
  committed(await migrated(other, SMALL))
  assert.equal((metaValue(other.idb, 'imports') as ImportsState).renamed.find((entry) => entry.newId !== null)?.newId, moved.newId)
})

test('a library that is already authoritative is not migrated, and what a finished migration left in localStorage is removed', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  committed(await migrated(browser, SMALL))
  browser.localStorage.data.set(MIGRATION_ATTEMPTS_KEY, '2')
  browser.localStorage.data.set(MIGRATION_BLOCKED_KEY, '1')
  const before = view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).entries()
  const outcome = await migrated(browser, SMALL)
  assert.deepEqual(outcome, { result: 'skipped', reason: 'authoritative' })
  assert.deepEqual(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).entries(), before)
  assert.deepEqual(localKeys(browser), [])
})

test('with no old library at all the migration commits an empty library (a fresh install), creates nothing in memoir.client, and writes no sentinel', async () => {
  const browser = createFakeBrowser()
  installWindow(browser)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.equal(result.sourceKind, 'missing')
  assert.equal(result.origin, 'fresh')
  assert.equal(result.copied, 0)
  const meta = metaValue(browser.idb, 'library') as LibraryMeta
  assert.equal(meta.authoritative, true)
  assert.equal(meta.sentinelAt, undefined, '4a writes no sentinel: that is 4b')
  assert.equal(browser.idb.databaseNames().includes(CLIENT), false, 'looking did not create memoir.client')
  assert.deepEqual(await one.library.list().then((report) => report.summaries), [])
})

test('onCommitted runs under the same lock after the commit, and its failure does not undo the commit', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const seen: string[] = []
  const grants = browser.locks.grants
  const outcome = await migrated(browser, {
    ...SMALL,
    onCommitted: async (info) => {
      seen.push(`${info.migrationId} ${info.sourceKind} ${info.origin}`)
      assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, true, 'already committed when it runs')
      assert.deepEqual(localKeys(browser), [], 'and the mirrors are gone')
      assert.equal(browser.locks.heldNames().length, 1, 'still under the lock')
      throw new Error('4b failed')
    },
  })
  committed(outcome)
  assert.deepEqual(seen, ['mig-1 live migrated'])
  assert.equal(browser.locks.grants, grants + 1)
})

test('without Web Locks the run goes on unlocked (the lease is 4c; fence is its seam)', async () => {
  const browser = createFakeBrowser({ locks: false })
  seedRich(browser)
  const fenced: string[] = []
  const outcome = await page(browser, { locks: null, ...SMALL, fence: (_tx, at) => { fenced.push(at) } }).migration.migrate()
  committed(outcome)
  assert.equal(fenced[0], 'start')
  assert.ok(fenced.includes('batch'))
  assert.equal(fenced.at(-1), 'commit')
})

test('a fence that throws aborts the transaction it is in and the attempt stays counted', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  await assert.rejects(migrated(browser, { ...SMALL, fence: (_tx, at) => { if (at === 'batch') throw new Error('lease lost') } }), /lease lost/)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 1)
})

// ---------------------------------------------------------------------------------------------------
// Reconcile (3.5 step 1) and the lock

test('the localStorage fallback is folded into the old record first, under the one lock, and an old build still reads everything', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a')], SEEDED_AT) }])
  browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r1', memoirs: [memoir('a'), memoir('b')] }))
  installWindow(browser)
  // Installed as the page's navigator too: a lock request made again inside the run would wait behind itself for ever.
  const restore = installFakeNavigator(browser.navigator)
  try {
    const grants = browser.locks.grants
    const result = committed(await migrated(browser))
    assert.equal(browser.locks.grants, grants + 1, 'reconcile used the lock-held helper')
    assert.deepEqual(await libraryIds(browser), ['a', 'b'])
    assert.equal(browser.localStorage.getItem('memoir.archive.v2'), null, 'the key was folded into the record and removed')
    assert.deepEqual(result.localFallbackKeys, [])
    const old = await readArchiveWithReport({ strict: true })
    assert.deepEqual(old.memoirs.map(({ id }) => id).sort(), ['a', 'b'], 'an old build reads the folded record')
  } finally {
    restore()
  }
})

test('a reconcile that fails does not stop the migration: the keys stay for 4b and are reported', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a')]) }])
  browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', memoirs: [memoir('b')] }))
  installWindow(browser)
  const result = committed(await migrated(browser, { reconcile: async () => { throw new DOMException('no room', 'QuotaExceededError') } }))
  assert.deepEqual(result.localFallbackKeys, ['memoir.archive.v2'])
  assert.deepEqual(await libraryIds(browser), ['a'])
  assert.ok(browser.localStorage.getItem('memoir.archive.v2'), 'left where it was')
})

test('the reconcile pass never runs on a sentinel (it would write the fallback over it)', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [{ key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm0' }) }, { key: PRE_V4, value: oldRecord([memoir('a')]) }])
  browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', memoirs: [memoir('b')] }))
  installWindow(browser)
  let ran = 0
  committed(await migrated(browser, { reconcile: async () => { ran += 1 } }))
  assert.equal(ran, 0)
})

// ---------------------------------------------------------------------------------------------------
// Source selection (3.5): never the sentinel, and M3

function sentinelSource(browser: Browser, { preV4 = true, inbox = true } = {}) {
  const original = oldRecord([oldMemoir('a'), memoir('b'), memoir('c', { sealedUntil: '2031-01-01' }), { id: 'bad', title: 'T' }], '2026-05-10T00:00:00.000Z')
  const snapshot = oldRecord([memoir('b', { title: 'B edited in an old build', updatedAt: '2026-05-15T00:00:00.000Z' }), memoir('d')], '2026-05-16T00:00:00.000Z')
  seedClient(browser.idb, [
    { key: LIVE, value: buildSentinel({ at: '2026-05-12T00:00:00.000Z', migrationId: 'm0' }) },
    ...(preV4 ? [{ key: PRE_V4, value: original }] : []),
    ...(inbox ? [{ key: `${INBOX}one`, value: snapshot }] : []),
  ])
  installWindow(browser)
}

test('M3: with the sentinel in the live key and the library gone, the source is pre-v4 plus the inbox keys, never the sentinel', async () => {
  const browser = createFakeBrowser()
  sentinelSource(browser)
  const before = clientSnapshot(browser.idb)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.equal(result.sourceKind, 'sentinel')
  assert.deepEqual(await libraryIds(browser), ['a', 'b', 'c', 'd'])
  assert.equal((await one.library.load('b'))?.title, 'B edited in an old build', 'the newer version of an id wins')
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).has(NOTICE_MEMOIR_ID), false, 'the notice memoir is never copied')
  assert.deepEqual(result.notices, ['library-rebuilt'])
  const notices = metaValue(browser.idb, 'notices') as Notice[]
  assert.deepEqual(notices, [{ kind: 'library-rebuilt', at: new Date(T0).toISOString(), from: '2026-05-10T00:00:00.000Z' }])
  assert.deepEqual((await one.library.list()).notices, notices)
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  assert.equal(imports.preV4, 'done', 'pre-v4 was part of the source and was verified: nothing of it is left to import')
  assert.deepEqual(imports.preV4Fingerprint, await fingerprintOldRecord(view(browser.idb, CLIENT, ARCHIVE).get(PRE_V4)))
  assert.equal((await one.library.listSalvage()).filter(({ source }) => source === 'pre-v4').length, 1, 'its unreadable record is salvaged with its source named')
  assert.deepEqual(clientSnapshot(browser.idb), before, 'the old keys are untouched')
})

test('M3 after a real migration: retire by hand, wipe memoir.library, run again: the library comes back and says it was rebuilt', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  committed(await migrated(browser, SMALL))
  const first = await libraryIds(browser)
  // 4b's retire, by hand: the live record is copied to pre-v4 and replaced by the sentinel, and an old build's save lands in the inbox.
  const client = view(browser.idb, CLIENT, ARCHIVE)
  client.set(PRE_V4, client.get(LIVE))
  client.set(LIVE, buildSentinel({ at: '2026-06-02T00:00:00.000Z', migrationId: 'mig-1' }))
  client.set(`${INBOX}x`, oldRecord([memoir('late')], '2026-06-03T00:00:00.000Z'))
  // The new database is lost.
  for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES, STORE_META]) view(browser.idb, LIBRARY_DB_NAME, name).clear()
  const two = page(browser, SMALL)
  const result = committed(await two.migration.migrate())
  assert.equal(result.sourceKind, 'sentinel')
  assert.deepEqual(result.notices, ['library-rebuilt'])
  assert.deepEqual(await libraryIds(browser), [...first, 'late'].sort(), 'everything that was there, and what the inbox held')
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).has(NOTICE_MEMOIR_ID), false)
  assert.equal((metaValue(browser.idb, 'imports') as ImportsState).preV4, 'done')
})

test('M3, nothing left to rebuild from: the library starts empty and says it was not found; the sentinel is not copied', async () => {
  const browser = createFakeBrowser()
  sentinelSource(browser, { preV4: false, inbox: false })
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.deepEqual(result.notices, ['library-not-found'])
  assert.deepEqual(await libraryIds(browser), [])
  assert.deepEqual(metaValue(browser.idb, 'notices'), [{ kind: 'library-not-found', at: new Date(T0).toISOString() }])
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, true)
  assert.equal(await one.library.load(NOTICE_MEMOIR_ID), null)
})

test('a live record that is not a sentinel, with pre-v4 and inbox keys beside it (an old build saved over the sentinel): one source, the newest version of each id wins, the notice memoir is not copied', async () => {
  const browser = createFakeBrowser()
  const notice = buildSentinel({ at: SEEDED_AT, migrationId: 'm0' }).memoirs[0]
  const preV4 = oldRecord([memoir('older'), memoir('both', { title: 'both, in pre-v4' }), memoir('shadow', { title: 'shadow, in pre-v4', updatedAt: '2026-05-01T00:00:00.000Z' })], '2026-05-05T00:00:00.000Z')
  const inboxOne = oldRecord([memoir('inboxed'), memoir('both', { title: 'both, in the inbox', updatedAt: '2026-05-10T00:00:00.000Z' })], '2026-05-11T00:00:00.000Z')
  const live = oldRecord([notice, memoir('mine'), memoir('shadow', { title: 'shadow, in live', updatedAt: '2026-05-20T00:00:00.000Z' })], '2026-05-21T00:00:00.000Z')
  seedClient(browser.idb, [{ key: LIVE, value: live }, { key: PRE_V4, value: preV4 }, { key: `${INBOX}a`, value: inboxOne }])
  installWindow(browser)
  const before = clientSnapshot(browser.idb)
  const one = page(browser)
  const result = committed(await one.migration.migrate())
  assert.equal(result.sourceKind, 'live')
  assert.deepEqual(await libraryIds(browser), ['both', 'inboxed', 'mine', 'older', 'shadow'])
  assert.equal((await one.library.load('both'))?.title, 'both, in the inbox', 'inbox over pre-v4')
  assert.equal((await one.library.load('shadow'))?.title, 'shadow, in live', 'live over both')
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).has(NOTICE_MEMOIR_ID), false)
  assert.deepEqual(result.notices, ['library-rebuilt'], 'the library holds older data than the live record: the person is told')
  assert.deepEqual(metaValue(browser.idb, 'notices'), [{ kind: 'library-rebuilt', at: new Date(T0).toISOString(), from: '2026-05-05T00:00:00.000Z' }], 'dated by the copy it was completed from')
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  assert.equal(imports.preV4, 'done')
  assert.deepEqual(imports.preV4Fingerprint, await fingerprintOldRecord(preV4))
  assert.equal(imports.source.shadow, '2026-05-20T00:00:00.000Z')
  // What 4b compares at retire is the live record, and the report says exactly that.
  assert.deepEqual(result.source, await fingerprintOldRecord(live))
  assert.equal(result.source.count, 3, 'the notice memoir is in the fingerprint, so an edit of it shows at retire')
  assert.deepEqual(clientSnapshot(browser.idb), before)
})

test('with no live record, pre-v4 and the inbox are not a source: what an old build deleted does not come back, and pre-v4 is marked ignored for 4b', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: PRE_V4, value: oldRecord([memoir('deleted-by-the-person')]) },
    { key: `${INBOX}a`, value: oldRecord([memoir('also-deleted')]) },
  ])
  installWindow(browser)
  const result = committed(await migrated(browser))
  assert.equal(result.sourceKind, 'missing')
  assert.deepEqual(await libraryIds(browser), [])
  assert.deepEqual(result.notices, [])
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  assert.equal(imports.preV4, 'ignored')
  assert.equal(imports.preV4Fingerprint, undefined)
  assert.deepEqual(imports.held, [], '4a does not touch the inbox: 4b decides what the inbox keys mean')
})

test("the migration's source fingerprint is the one fingerprintOldRecord gives of the same old state, with and without a spare copy", async () => {
  for (const spare of [undefined, ['a value an old build kept'], [{ raw: 1 }, 'two']] as const) {
    const browser = createFakeBrowser()
    const live = oldRecord([oldMemoir('a'), memoir('b'), { id: 'bad' }])
    seedClient(browser.idb, [{ key: LIVE, value: live }, ...(spare ? [{ key: 'memoir.archive.corrupt', value: spare }] : [])])
    installWindow(browser)
    const result = committed(await migrated(browser))
    assert.deepEqual(result.source, await fingerprintOldRecord(live, spare), JSON.stringify(spare))
    assert.equal(result.source.unreadable, 1 + (spare?.length ?? 0))
    assert.deepEqual((metaValue(browser.idb, 'migration') as { source: unknown }).source, result.source)
  }
  // A spare copy that changed is a change; one that did not is not.
  const live = oldRecord([memoir('a')])
  const base = await fingerprintOldRecord(live, ['x'])
  assert.deepEqual(await fingerprintOldRecord(live, ['x']), base)
  assert.notDeepEqual(await fingerprintOldRecord(live, ['y']), base)
  assert.notDeepEqual(await fingerprintOldRecord(live), base)
  assert.deepEqual(await fingerprintOldRecord(live, 'x'), await fingerprintOldRecord(live, ['x']), 'a single value is a list of one')
})

test('two versions of an id with the same time and different content: the later one is in the library, the other is kept verbatim as a duplicate; an identical copy needs nothing', async () => {
  const browser = createFakeBrowser()
  const same = memoir('same', { title: 'the same everywhere' })
  const tie = memoir('tie', { title: 'tie, in pre-v4' })
  const tieLive = memoir('tie', { title: 'tie, in live' })
  const older = memoir('old', { title: 'older version', updatedAt: '2026-04-01T00:00:00.000Z' })
  const newer = memoir('old', { title: 'newer version', updatedAt: '2026-04-02T00:00:00.000Z' })
  seedClient(browser.idb, [
    { key: LIVE, value: oldRecord([same, tieLive, newer]) },
    { key: PRE_V4, value: oldRecord([same, tie, older]) },
  ])
  installWindow(browser)
  const one = page(browser)
  committed(await one.migration.migrate())
  assert.equal((await one.library.load('tie'))?.title, 'tie, in live')
  assert.equal((await one.library.load('old'))?.title, 'newer version')
  const salvage = await one.library.listSalvage()
  assert.deepEqual(salvage.map(({ kind, source, id }) => [kind, source, id]), [['duplicate-id', 'pre-v4', 'tie']], 'only the tie: an older copy is just older')
  const raw = await one.library.readSalvage(salvage[0].key)
  assert.deepEqual(raw?.raw, tie)
})

// ---------------------------------------------------------------------------------------------------
// A pending clear (3.11)

/**
 * Everything a refused run must leave alone. Opening `memoir.library` to read its meta may create the empty database
 * (that is what opening is), so an empty one is not counted: what is counted is every record in it.
 */
function snapshotForNoChange(browser: Browser) {
  const library = browser.idb.databaseNames().includes(LIBRARY_DB_NAME)
    ? [STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES].flatMap((name) => view(browser.idb, LIBRARY_DB_NAME, name).entries().map(([key, value]) => [name, key, value]))
    : []
  return { client: clientSnapshot(browser.idb), local: [...browser.localStorage.data.entries()], library }
}

test('a Delete all of the new layout that has begun blocks the migration: nothing is read into, written to or claimed', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const one = page(browser, SMALL)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: V2_MARKER, at: SEEDED_AT, mode: 'not-authoritative' })
  const before = snapshotForNoChange(browser)
  assert.deepEqual(await one.migration.migrate(), { result: 'skipped', reason: 'clear-pending' })
  assert.deepEqual(snapshotForNoChange(browser), before)
})

test('a v2 marker in localStorage with no receipt blocks it too; with a receipt it is a finished clear and does not', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, V2_MARKER)
  const before = snapshotForNoChange(browser)
  assert.deepEqual(await migrated(browser, SMALL), { result: 'skipped', reason: 'clear-pending' })
  assert.deepEqual(snapshotForNoChange(browser), before, 'not even a meta record was created')
  // The receipt says the clear finished: the marker is a leftover (3.11 "Replay").
  const one = page(browser, SMALL)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker: V2_MARKER, at: SEEDED_AT })
  committed(await one.migration.migrate())
})

test("an older build's Delete all that has not been replayed blocks it: copying would bring the library back", async () => {
  const browser = createFakeBrowser()
  seedRich(browser, [{ key: 'memoir.archive.pending-clear', value: 'v1:11111111-1111-4111-8111-111111111111' }])
  browser.localStorage.data.set('memoir.archive.pending-clear', V1_MARKER)
  const before = snapshotForNoChange(browser)
  assert.deepEqual(await migrated(browser, SMALL), { result: 'skipped', reason: 'old-clear-pending' })
  // The one thing written is the empty, not authoritative meta record the gate checks need; no copy, no attempt, no state.
  const after = snapshotForNoChange(browser)
  assert.deepEqual(after.client, before.client)
  assert.deepEqual(after.local, before.local)
  assert.deepEqual(after.library.map(([name, key]) => `${String(name)}/${String(key)}`), ['meta/library'])
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, false)
})

test('a crashed Delete all is finished by open(), and then there is nothing to migrate but an empty library', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const one = page(browser, SMALL)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  browser.idb.crashAfterCommit(1)
  assert.equal((await browser.idb.runUntilCrash(one.clear.deleteAll())).crashed, true)
  browser.idb.restart()
  installWindow(browser)
  const two = page(browser, SMALL)
  assert.deepEqual(await two.migration.migrate(), { result: 'skipped', reason: 'clear-pending' })
  assert.equal((await two.clear.open()).replayed, true)
  const result = committed(await two.migration.migrate())
  assert.equal(result.sourceKind, 'missing', 'Delete all cleared the old record too')
  assert.deepEqual(await libraryIds(browser), [])
  assert.equal(typeof (metaValue(browser.idb, 'library') as LibraryMeta).clearedAt, 'string', 'the watermark survives the commit')
})

test('an authoritative Delete all leaves an explicit empty imports; that is not a source, and nothing migrates', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const one = page(browser, SMALL)
  committed(await one.migration.migrate())
  await one.clear.deleteAll()
  const imports = metaValue(browser.idb, 'imports') as ImportsState
  assert.deepEqual(imports, { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
  assert.deepEqual(await one.migration.migrate(), { result: 'skipped', reason: 'authoritative' })
  // The library is lost as well: what is left is a sentinel with no pre-v4 and no inbox (Delete all wiped them), so
  // it is "not found", not "rebuilt" and not a migration of the emptied imports.
  for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES, STORE_META]) view(browser.idb, LIBRARY_DB_NAME, name).clear()
  const two = page(browser, SMALL)
  const result = committed(await two.migration.migrate())
  assert.equal(result.sourceKind, 'sentinel')
  assert.deepEqual(result.notices, ['library-not-found'])
  assert.deepEqual(await libraryIds(browser), [])
  assert.deepEqual((metaValue(browser.idb, 'imports') as ImportsState).source, {})
})

test('a library at a newer format, or with a record this build cannot read, is not migrated', async () => {
  for (const damage of ['newer', 'unreadable'] as const) {
    const browser = createFakeBrowser()
    seedRich(browser)
    const one = page(browser, SMALL)
    await one.library.ensure({ origin: 'migrated', authoritative: false })
    const current = metaValue(browser.idb, 'library') as LibraryMeta
    view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('library', damage === 'newer' ? { ...current, format: 2 } : { format: 1 })
    const before = snapshotForNoChange(browser)
    assert.deepEqual(await one.migration.migrate(), { result: 'skipped', reason: damage === 'newer' ? 'newer-format' : 'unreadable-meta' })
    assert.deepEqual(snapshotForNoChange(browser), before)
  }
})

test('without IndexedDB for the library nothing happens', async () => {
  const store = createLibraryStore({ indexedDB: null })
  const migration = createLibraryMigration({ store, locks: null, indexedDB: null, localStorage: null, estimate: null })
  assert.deepEqual(await migration.migrate(), { result: 'skipped', reason: 'unavailable' })
})

// ---------------------------------------------------------------------------------------------------
// Quota (3.5)

/** How many bytes the copy of `seed` adds, measured on a browser of its own. */
async function copyBytes(seed: (browser: Browser) => void, options: PageOptions = {}): Promise<{ base: number; added: number }> {
  const browser = createFakeBrowser()
  seed(browser)
  const probe = page(browser, options)
  await probe.library.ensure({ origin: 'migrated', authoritative: false })
  const base = browser.idb.usageBytes()
  committed(await probe.migration.migrate())
  return { base, added: browser.idb.usageBytes() - base }
}

const seedBig = (browser: Browser) => {
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(Array.from({ length: 6 }, (_, index) => memoir(`m${index}`, {}, 2000)).concat([{ id: 'bad', title: 'Secret title' } as never])) }])
  installWindow(browser)
}

test('quota short before anything is copied: blocked, nothing written, and Try again after room is made finishes', async () => {
  const browser = createFakeBrowser()
  seedBig(browser)
  const { added } = await copyBytes(seedBig)
  browser.idb.quotaBytes = browser.idb.usageBytes() + Math.floor(added * 1.5)
  const one = page(browser, SMALL)
  const outcome = await one.migration.migrate()
  assert.equal(outcome.result, 'blocked')
  assert.equal((outcome as { reason: string }).reason, 'quota')
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).size, 0)
  assert.equal((metaValue(browser.idb, 'migration') as { state: string; reason: string }).state, 'blocked')
  assert.ok(browser.localStorage.getItem(MIGRATION_BLOCKED_KEY), 'the localStorage flag is set')
  assert.equal(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY), null, 'the attempt count means nothing once it stopped on purpose')
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, false)
  // It stays blocked until the person says so.
  assert.equal((await one.migration.migrate()).result, 'blocked')
  const status = await one.migration.status()
  assert.equal(status.migration?.state, 'blocked')
  assert.equal(status.blockedFlag, true)
  // Room is made.
  browser.idb.quotaBytes = null
  committed(await one.migration.migrate({ retry: true }))
  assert.deepEqual(localKeys(browser), [])
  assert.equal((await libraryIds(browser)).length, 6)
})

test('quota runs out in the middle of the copy (no estimate on this platform): the unfinished copy is cleared in one transaction, the old record stays, retry finishes', async () => {
  const { base, added } = await copyBytes(seedBig, SMALL)
  const browser = createFakeBrowser()
  seedBig(browser)
  const before = clientSnapshot(browser.idb)
  const seen: number[] = []
  const options: PageOptions = { ...SMALL, estimate: null, onProgress: ({ phase, copied }) => { if (phase === 'copying') seen.push(copied) } }
  const one = page(browser, options)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  browser.idb.quotaBytes = browser.idb.usageBytes() + Math.floor(added * 0.6)
  void base
  const outcome = await one.migration.migrate()
  assert.equal(outcome.result, 'blocked')
  assert.equal((outcome as { reason: string }).reason, 'quota')
  assert.ok(seen.length > 0 && seen.length < 4, `some batches were written before it ran out (${seen.join(',')})`)
  for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE]) assert.equal(view(browser.idb, LIBRARY_DB_NAME, name).size, 0, `${name} is empty again`)
  assert.equal(metaValue(browser.idb, 'salvage-index'), undefined, 'the index holds titles: it goes with the records')
  assert.equal(metaValue(browser.idb, 'restored-copies'), undefined)
  assert.equal(metaValue(browser.idb, 'imports'), undefined, 'imports is written only by a commit')
  assert.deepEqual(clientSnapshot(browser.idb), before, 'the old record is still the library')
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, false)
  assert.ok(browser.localStorage.getItem(MIGRATION_BLOCKED_KEY))
  browser.idb.quotaBytes = null
  const again = committed(await page(browser, options).migration.migrate({ retry: true }))
  assert.equal(again.copied, 6)
  assert.deepEqual(localKeys(browser), [])
  assert.deepEqual(await page(browser).library.listSalvage().then((list) => list.length), 1)
})

test('when even the block cannot be written, the localStorage flag stands and the next run clears the copy and blocks', async () => {
  const browser = createFakeBrowser()
  seedBig(browser)
  const { added } = await copyBytes(seedBig, SMALL)
  const one = page(browser, { ...SMALL, estimate: null })
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  // Room for part of the copy; once it runs out the disk is full, so the block transaction (which stores a record) is refused too.
  browser.idb.quotaBytes = browser.idb.usageBytes() + Math.floor(added * 0.6)
  let full = false
  const fake = browser.idb
  const failing = page(browser, { ...SMALL, estimate: null, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2 && !full) { full = true; fake.quotaFull = true } } })
  const outcome = await failing.migration.migrate()
  assert.equal(outcome.result, 'blocked')
  assert.ok(view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'the copy could not be cleared')
  assert.equal((metaValue(fake, 'migration') as { state: string }).state, 'copying')
  assert.ok(browser.localStorage.getItem(MIGRATION_BLOCKED_KEY))
  fake.quotaFull = false
  fake.quotaBytes = null
  const next = await page(browser, { ...SMALL, estimate: null }).migration.migrate()
  assert.equal(next.result, 'blocked', 'the flag outlived the meta write: still blocked, until the person tries again')
  assert.equal(view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0, 'now the copy is cleared')
  assert.equal((metaValue(fake, 'migration') as { state: string }).state, 'blocked')
  committed(await page(browser, { ...SMALL, estimate: null }).migration.migrate({ retry: true }))
})

test('a copy that became authoritative while the run was failing is never cleared', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  const outcome = await migrated(browser, {
    ...SMALL,
    onProgress: ({ phase }) => {
      if (phase !== 'committing') return
      // Another run committed first (a tab with no Web Locks) ...
      const meta = view(fake, LIBRARY_DB_NAME, STORE_META)
      meta.set('library', { ...(meta.get('library') as LibraryMeta), authoritative: true })
      // ... and then this one hits the quota.
      throw new DOMException('no room', 'QuotaExceededError')
    },
  })
  assert.deepEqual(outcome, { result: 'skipped', reason: 'authoritative' })
  assert.ok(view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'the library is still there')
})

// ---------------------------------------------------------------------------------------------------
// Attempts and back-off (3.5)

const failing: PageOptions = { ...SMALL, fence: (_tx, at) => { if (at === 'batch') throw new Error('killed') } }

test('attempts are counted before the source is read and mirrored in localStorage; 2 unfinished wait a day, 3 wait three, 4 stop', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const mirror = () => JSON.parse(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY) ?? 'null') as { attempts: number; at: string; id: string } | null
  const state = () => metaValue(browser.idb, 'migration') as { state: string; attempts: number; lastAttemptAt: string }

  // The count is there before anything is read.
  let counted: number | null = null
  await assert.rejects(migrated(browser, { ...failing, onProgress: ({ phase }) => { if (phase === 'reading') counted = state().attempts } }), /killed/)
  assert.equal(counted, 1)
  assert.deepEqual(mirror(), { v: 1, attempts: 1, at: new Date(T0).toISOString(), id: 'mig-1' })
  assert.equal(state().attempts, 1)

  // A second try is allowed at once.
  await assert.rejects(migrated(browser, failing), /killed/)
  assert.equal(state().attempts, 2)

  // After two unfinished attempts the next waits one day, counted from the last attempt.
  assert.equal(BACKOFF_DAYS[2], 1)
  clockMs = T0 + 3600_000
  const waiting = await migrated(browser, failing)
  assert.deepEqual(waiting, { result: 'waiting', attempts: 2, retryAfter: new Date(T0 + 86_400_000).toISOString() })
  assert.equal((await page(browser).migration.status()).nextAttemptAt, new Date(T0 + 86_400_000).toISOString())
  assert.equal(state().attempts, 2, 'waiting counts nothing')
  clockMs = T0 + 86_400_000
  await assert.rejects(migrated(browser, failing), /killed/)
  assert.equal(state().attempts, 3)

  // After three, three days.
  clockMs = T0 + 86_400_000 + 3 * 86_400_000 - 1
  assert.equal((await migrated(browser, failing)).result, 'waiting')
  clockMs = T0 + 4 * 86_400_000
  await assert.rejects(migrated(browser, failing), /killed/)
  assert.equal(state().attempts, MAX_ATTEMPTS)

  // After four it stops, with a state the Settings line reads.
  clockMs += 10 * 86_400_000
  const stopped = await migrated(browser, SMALL)
  assert.equal(stopped.result, 'blocked')
  assert.equal((stopped as { reason: string }).reason, 'memory')
  assert.equal((metaValue(browser.idb, 'migration') as { state: string; reason: string }).reason, 'memory')
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal(mirror()?.attempts, MAX_ATTEMPTS, 'the mirror keeps the count: a lost meta record still blocks')
  assert.equal((await migrated(browser, SMALL)).result, 'blocked', 'it stays blocked')
  assert.equal(browser.localStorage.getItem(MIGRATION_BLOCKED_KEY), null, 'the quota flag is for quota only')

  // Try again clears the block and the count, and it finishes.
  const result = committed(await migrated(browser, SMALL, true))
  assert.equal(result.copied, 6 + 1)
  assert.deepEqual(localKeys(browser), [])
})

test('the localStorage mirror counts when the new database lost its state', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  await assert.rejects(migrated(browser, failing), /killed/)
  await assert.rejects(migrated(browser, failing), /killed/)
  // The meta record is lost (the database is what is broken), the mirror is not.
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).delete('migration')
  clockMs = T0 + 60_000
  const waiting = await migrated(browser, SMALL)
  assert.equal(waiting.result, 'waiting')
  assert.equal((waiting as { attempts: number }).attempts, 2)
  // A bare number from an older mirror is read too.
  browser.localStorage.data.set(MIGRATION_ATTEMPTS_KEY, '4')
  assert.equal((await migrated(browser, SMALL)).result, 'blocked')
})

test('a run that finds copying resumes the same migration: same id, started once, attempts rising', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  let n = 0
  const ids = ['mig-A', 'mig-B', 'mig-C']
  const options: PageOptions = { ...failing, createId: () => ids[n++] }
  await assert.rejects(migrated(browser, options), /killed/)
  await assert.rejects(migrated(browser, options), /killed/)
  const state = metaValue(browser.idb, 'migration') as { id: string; startedAt: string; attempts: number }
  assert.equal(state.id, 'mig-A')
  assert.equal(state.attempts, 2)
  assert.equal(n, 1, 'one id made for the one migration')
})

// ---------------------------------------------------------------------------------------------------
// Verification and resumption

test('a copy that does not match is caught by the read-back: blocked, cleared, the old record kept', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  const before = clientSnapshot(fake)
  const outcome = await migrated(browser, {
    ...SMALL,
    onProgress: ({ phase, copied }) => {
      if (phase !== 'verifying' || copied !== 2) return
      // Damage one written photo behind the migration's back.
      const assets = view(fake, LIBRARY_DB_NAME, STORE_ASSETS)
      const key = assets.keys()[0]
      const record = assets.get(key) as { data: string }
      assets.set(key, { ...record, data: `${record.data}X` })
    },
  })
  assert.equal(outcome.result, 'blocked')
  assert.equal((outcome as { reason: string }).reason, 'verify-failed')
  assert.match((outcome as { detail: string }).detail, /does not match/)
  assert.equal(view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal((metaValue(fake, 'library') as LibraryMeta).authoritative, false)
  assert.deepEqual(clientSnapshot(fake), before)
  // The block keeps the broken copy from being "resumed" and skipped: trying again writes everything again.
  committed(await migrated(browser, SMALL, true))
  assert.equal(await page(browser).library.load('a').then((loaded) => loaded?.title), 'Title of a')
})

test('a resumed run verifies what an earlier run wrote (a batch written and not yet checked is not trusted)', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  // First run: written, then the process dies before the read-back (here: the progress hook throws at 'verifying').
  await assert.rejects(migrated(browser, { ...SMALL, onProgress: ({ phase, copied }) => { if (phase === 'verifying' && copied === 2) throw new Error('killed before verify') } }), /killed before verify/)
  const assets = view(fake, LIBRARY_DB_NAME, STORE_ASSETS)
  const key = assets.keys()[0]
  assets.set(key, { ...(assets.get(key) as object), data: 'data:image/jpeg;base64,TAMPERED' })
  const outcome = await migrated(browser, SMALL)
  assert.equal(outcome.result, 'blocked')
  assert.equal((outcome as { reason: string }).reason, 'verify-failed')
})

test('a source that changed between attempts: the old copy is discarded, not mixed in', async () => {
  const browser = createFakeBrowser()
  const records = [memoir('a'), memoir('b'), memoir('c'), memoir('d')]
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(records) }])
  installWindow(browser)
  await assert.rejects(migrated(browser, { ...SMALL, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied === 2) throw new Error('killed') } }), /killed/)
  assert.deepEqual(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).keys().sort(), ['a', 'b'])
  // An old build deletes b and adds e in the meantime.
  view(browser.idb, CLIENT, ARCHIVE).set(LIVE, oldRecord([memoir('a'), memoir('c'), memoir('d'), memoir('e')], '2026-05-02T00:00:00.000Z'))
  committed(await migrated(browser, SMALL))
  assert.deepEqual(await libraryIds(browser), ['a', 'c', 'd', 'e'], 'b is not left in the new library')
})

test('a connection the browser dropped under the run is reopened and the run finishes', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  let dropped = 0
  const outcome = await migrated(browser, {
    ...SMALL,
    onProgress: ({ phase, copied }) => {
      if (phase === 'copying' && copied === 2) dropped = browser.idb.dropConnection(LIBRARY_DB_NAME)
    },
  })
  assert.ok(dropped > 0)
  committed(outcome)
  assert.deepEqual((await libraryIds(browser)).filter((id) => RICH_IDS.includes(id)), [...RICH_IDS].sort())
})

test('status() reports the state for Settings and reads without the lock', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const one = page(browser, SMALL)
  assert.deepEqual((await one.migration.status()).migration, null)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  committed(await one.migration.migrate())
  const status = await one.migration.status()
  assert.equal(status.authoritative, true)
  assert.equal(status.migration?.state, 'committed')
  assert.equal(status.attempts, 0)
  assert.equal(status.nextAttemptAt, null)
})

// ---------------------------------------------------------------------------------------------------
// Review round 1: what counts as an attempt, a resumed quota check, a stale run, and the retire seam

test('a resumed run counts what an earlier attempt already copied: it passes the quota check a fresh run of the same source would fail', async () => {
  const withFree = (free: number): PageOptions => ({ ...SMALL, estimate: async () => ({ usage: 0, quota: free }) })
  const freshBlocked = async (free: number) => {
    const browser = createFakeBrowser()
    seedBig(browser)
    return (await page(browser, withFree(free)).migration.migrate()).result === 'blocked'
  }
  // The least free space with which a fresh run is not blocked (every record is about the same size).
  let low = 1
  let high = 1 << 28
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (await freshBlocked(middle)) low = middle + 1
    else high = middle
  }
  const free = Math.floor(low * 0.7)
  assert.equal(await freshBlocked(free), true, 'a fresh run is short of room at this size')

  const browser = createFakeBrowser()
  seedBig(browser)
  await assert.rejects(migrated(browser, { ...SMALL, estimate: null, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied === 4) throw new Error('killed') } }), /killed/)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 4, 'four of six memoirs are in the library')
  const outcome = await page(browser, withFree(free)).migration.migrate()
  assert.equal(outcome.result, 'committed', `the run resumes instead of blocking and wiping its progress (${JSON.stringify(outcome)})`)
  assert.equal((await libraryIds(browser)).length, 6)
})

test('a caller abort does not count as an unfinished attempt: after any number of them the next run goes ahead with no waiting', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  for (let round = 0; round < MAX_ATTEMPTS + 2; round += 1) {
    const controller = new AbortController()
    const one = page(browser, { ...SMALL, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) controller.abort() } })
    await assert.rejects(one.migration.migrate({ signal: controller.signal }), (error) => (error as { name?: string }).name === 'AbortError')
    assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 0, `round ${round}: the attempt was taken back`)
    assert.equal(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY), null, `round ${round}: and so was the mirror`)
  }
  assert.ok(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'the copy so far stays, and the next run resumes it')
  committed(await migrated(browser, SMALL))
})

test('an abort that comes while earlier attempts are counted only takes back its own', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  await assert.rejects(migrated(browser, failing), /killed/)
  const controller = new AbortController()
  await assert.rejects(
    page(browser, { ...SMALL, onProgress: ({ phase }) => { if (phase === 'copying') controller.abort() } }).migration.migrate({ signal: controller.signal }),
    (error) => (error as { name?: string }).name === 'AbortError',
  )
  assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 1)
  assert.equal((JSON.parse(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY) ?? 'null') as { attempts: number }).attempts, 1)
})

test('memoir.client not answering in time does not count as an attempt either', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const real = browser.idb.indexedDB
  const hung = {
    open: (name: string, version?: number) => (name === CLIENT ? ({} as IDBOpenDBRequest) : real.open(name, version)),
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
    databases: () => real.databases(),
  } as unknown as IDBFactory
  for (let round = 0; round < MAX_ATTEMPTS + 1; round += 1) {
    await assert.rejects(migrated(browser, { ...SMALL, indexedDB: hung, clientTimeoutMs: 10 }), (error) => error instanceof ClientTimeoutError)
    assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 0, `round ${round}`)
    assert.equal(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY), null)
  }
  committed(await migrated(browser, SMALL))
})

test('an abort after two killed runs, once the day has passed, leaves nothing to wait for: the next run goes ahead at once', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  await assert.rejects(migrated(browser, failing), /killed/)
  await assert.rejects(migrated(browser, failing), /killed/)
  clockMs = T0 + 86_400_000
  const controller = new AbortController()
  await assert.rejects(
    page(browser, { ...SMALL, onProgress: ({ phase }) => { if (phase === 'copying') controller.abort() } }).migration.migrate({ signal: controller.signal }),
    (error) => (error as { name?: string }).name === 'AbortError',
  )
  const state = metaValue(browser.idb, 'migration') as { attempts: number; lastAttemptAt: string }
  assert.equal(state.attempts, 2)
  assert.equal(state.lastAttemptAt, new Date(T0).toISOString(), 'the time of the attempt that was taken back is taken back too')
  const mirror = JSON.parse(browser.localStorage.getItem(MIGRATION_ATTEMPTS_KEY) ?? 'null') as { attempts: number; at: string }
  assert.deepEqual([mirror.attempts, mirror.at], [2, new Date(T0).toISOString()])
  const next = await migrated(browser, SMALL)
  assert.notEqual(next.result, 'waiting')
  committed(next)
})

test('a live record merged with only inbox keys is a rebuild too, dated by the newest data it holds', async () => {
  const browser = createFakeBrowser()
  seedClient(browser.idb, [
    { key: LIVE, value: oldRecord([memoir('mine')], '2026-05-21T00:00:00.000Z') },
    { key: `${INBOX}a`, value: oldRecord([memoir('inboxed')], '2026-05-11T00:00:00.000Z') },
  ])
  installWindow(browser)
  const result = committed(await migrated(browser))
  assert.deepEqual(result.notices, ['library-rebuilt'])
  assert.deepEqual(await libraryIds(browser), ['inboxed', 'mine'])
  assert.equal((metaValue(browser.idb, 'imports') as ImportsState).preV4, 'none')
})

test('a copy of a source that has changed is cleared before the quota check, so the check sees the room it will really have', async () => {
  const browser = createFakeBrowser()
  const records = Array.from({ length: 6 }, (_, index) => memoir(`m${index}`, {}, 2000))
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord(records) }])
  installWindow(browser)
  await assert.rejects(migrated(browser, { ...SMALL, estimate: null, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied === 4) throw new Error('killed') } }), /killed/)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 4)
  // An old build saves again: the source is not the one the copy was made from.
  view(browser.idb, CLIENT, ARCHIVE).set(LIVE, oldRecord([...records, memoir('m6', {}, 2000)], '2026-05-02T00:00:00.000Z'))
  const held: number[] = []
  const outcome = await migrated(browser, {
    ...SMALL,
    estimate: async () => {
      held.push(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size)
      return { usage: browser.idb.usageBytes(), quota: browser.idb.usageBytes() + (1 << 30) }
    },
  })
  committed(outcome)
  assert.deepEqual(held, [0], 'the stale copy was gone when the room was measured')
  assert.equal((await libraryIds(browser)).length, 7)
})

test('a commit that landed before a dropped connection is this run\'s own: it finishes as committed, the hook runs, the mirrors go', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  let hooked = 0
  const outcome = await migrated(browser, {
    ...SMALL,
    onCommitted: () => { hooked += 1 },
    onProgress: ({ phase }) => {
      if (phase !== 'committing') return
      // The commit of this very run is already there when the step is (re)tried: the state a repeated step finds.
      const metas = view(fake, LIBRARY_DB_NAME, STORE_META)
      metas.set('library', { ...(metas.get('library') as LibraryMeta), authoritative: true, migrationId: 'mig-1' })
    },
  })
  committed(outcome)
  assert.equal(hooked, 1)
  assert.deepEqual(localKeys(browser), [])
})

test('an authoritative library with another run\'s id is not this run\'s commit: skipped, the hook does not run', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  let hooked = 0
  const outcome = await migrated(browser, {
    ...SMALL,
    onCommitted: () => { hooked += 1 },
    onProgress: ({ phase }) => {
      if (phase !== 'committing') return
      const metas = view(fake, LIBRARY_DB_NAME, STORE_META)
      metas.set('library', { ...(metas.get('library') as LibraryMeta), authoritative: true, migrationId: 'someone-else' })
    },
  })
  assert.deepEqual(outcome, { result: 'skipped', reason: 'authoritative' })
  assert.equal(hooked, 0)
})

test('records that do not add up against their own plan block the run with reason error, the copy cleared; Try again is a new run', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const outcome = await migrated(browser, {
    ...SMALL,
    onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new MigrationInconsistentError('The records of the old library were not all accounted for.') },
  })
  assert.equal(outcome.result, 'blocked')
  assert.equal((outcome as { reason: string }).reason, 'error')
  assert.match((outcome as { detail: string }).detail, /not all accounted for/)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal((metaValue(browser.idb, 'migration') as { state: string; reason: string }).reason, 'error')
  assert.equal((await migrated(browser, SMALL)).result, 'blocked', 'it stays blocked until the person says so')
  committed(await migrated(browser, SMALL, true))
})

test('a failure of the storage itself still counts as an attempt (the run may have been killed)', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  await assert.rejects(migrated(browser, { ...SMALL, onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new DOMException('gone', 'InvalidStateError') } }))
  assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 1)
})

test('a stale run cannot clear the copy of a run that took over: its block comes back as superseded and writes nothing', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const fake = browser.idb
  const outcome = await migrated(browser, {
    ...SMALL,
    onProgress: ({ phase, copied }) => {
      if (phase !== 'copying' || copied < 2) return
      // Another run (a tab with no Web Locks) took over: the state now names it.
      const metas = view(fake, LIBRARY_DB_NAME, STORE_META)
      metas.set('migration', { ...(metas.get('migration') as object), id: 'someone-else' })
      throw new DOMException('no room', 'QuotaExceededError')
    },
  })
  assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' })
  assert.ok(view(fake, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'the other run keeps its copy')
  assert.equal((metaValue(fake, 'migration') as { id: string; state: string }).id, 'someone-else')
  assert.equal((metaValue(fake, 'migration') as { state: string }).state, 'copying')
})

test('the block-and-clear asks the fence, and a lease that is not ours stops it: it rejects instead of clearing', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const steps: string[] = []
  await assert.rejects(migrated(browser, {
    ...SMALL,
    fence: (_tx, at) => {
      steps.push(at)
      if (at === 'block') throw new Error('lease lost')
    },
    onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new DOMException('no room', 'QuotaExceededError') },
  }), /lease lost/)
  assert.equal(steps.at(-1), 'block')
  assert.ok(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'nothing was cleared')
  assert.equal((metaValue(browser.idb, 'migration') as { state: string }).state, 'copying')
})

test('the salvage writes go through the guard and the fence too: a lease lost at the first write leaves nothing in salvage', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  let calls = 0
  await assert.rejects(migrated(browser, { ...SMALL, fence: (_tx, at) => { if (at === 'batch' && (calls += 1) === 1) throw new Error('lease lost') } }), /lease lost/)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_SALVAGE).size, 0)
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0, 'the first batch fence call was the salvage write: no memoir was written before it')
  // And a salvage write of a run that is no longer the owner stops with superseded, not with a copy of its own.
  const other = createFakeBrowser()
  seedRich(other)
  let seen = 0
  const outcome = await migrated(other, {
    ...SMALL,
    fence: (tx, at) => {
      if (at === 'batch' && (seen += 1) === 1) {
        // The very first salvage transaction: the state is taken over before its guard reads it next time round.
        const metas = view(other.idb, LIBRARY_DB_NAME, STORE_META)
        metas.set('migration', { ...(metas.get('migration') as object), id: 'someone-else' })
        void tx
      }
    },
  })
  assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' })
})

test('the result says whether the retire hook finished: retired false with the error name when it threw, true when it did, false when there is none', async () => {
  const failed = createFakeBrowser()
  seedRich(failed)
  const one = committed(await migrated(failed, { ...SMALL, onCommitted: () => { throw new TypeError('4b failed') } }))
  assert.equal(one.retired, false)
  assert.equal(one.retireError, 'TypeError')
  const done = createFakeBrowser()
  seedRich(done)
  const two = committed(await migrated(done, { ...SMALL, onCommitted: async () => undefined }))
  assert.equal(two.retired, true)
  assert.equal(two.retireError, undefined)
  const none = createFakeBrowser()
  seedRich(none)
  const three = committed(await migrated(none, SMALL))
  assert.equal(three.retired, false)
  assert.equal(three.retireError, undefined)
})


// ---------------------------------------------------------------------------------------------------
// Crash sweeps (5.2 "Migration crash sweep")

type Scenario = {
  name: string
  seed: (browser: Browser) => void
  /** The browser has no Web Locks: the run takes the lease (4c), and the sweep also cuts its own two commits. */
  noLocks?: boolean
  options?: PageOptions
  /** The ids the library holds when it is done. */
  ids: string[]
  /** The reconcile pass rewrites the old record, so it is allowed to differ from the seeded one. */
  clientChanges?: boolean
}

type Final = { library: unknown; local: Array<[string, string]>; client: unknown }

/**
 * The whole end state. When the reconcile pass rewrote the old record, its `updatedAt` is the wall clock of `storage.ts`
 * (not injectable), so that record is compared by its memoirs.
 */
function finalState(browser: Browser, clientChanges = false): Final {
  withoutLease(browser.idb)
  const library = librarySnapshot(browser.idb)
  if (!clientChanges) return { library, local: [...browser.localStorage.data.entries()], client: clientSnapshot(browser.idb) }
  const record = view(browser.idb, CLIENT, ARCHIVE).get(LIVE) as { memoirs: unknown[]; updatedAt: string }
  // The library's fingerprint carries that clock reading too.
  const masked = JSON.parse(JSON.stringify(library).split(record.updatedAt).join('<folded at>')) as unknown
  return { library: masked, local: [...browser.localStorage.data.entries()], client: record.memoirs }
}

/** What an older build sees in the old record, through its own code. */
async function oldBuildReads(browser: Browser): Promise<string[]> {
  installWindow(browser)
  const read = await readArchiveWithReport({ strict: true })
  return read.memoirs.map(({ id }) => id).sort()
}

/** `authoritative` implies a whole library; anything else has no imports and is not committed. */
async function assertConsistent(browser: Browser, scenario: Scenario, label: string): Promise<void> {
  const fake = browser.idb
  const meta = metaValue(fake, 'library') as LibraryMeta | undefined
  const migration = metaValue(fake, 'migration') as MigrationState | undefined
  if (meta?.authoritative) {
    assert.equal(migration?.state, 'committed', `${label}: authoritative means committed`)
    assert.ok(metaValue(fake, 'imports'), `${label}: imports is written with the commit`)
    assert.deepEqual(await libraryIds(browser), [...scenario.ids].sort(), `${label}: an authoritative library holds all of it`)
    assert.equal(meta.stats.memoirs, scenario.ids.length, `${label}: the statistics are complete`)
  } else {
    assert.notEqual(migration?.state, 'committed', `${label}: not committed`)
    assert.equal(metaValue(fake, 'imports'), undefined, `${label}: no imports before the commit`)
  }
}

type Cut = { kind: 'none' } | { kind: 'before' | 'after' | 'local'; n: number }

/** A scenario's page options: with no Web Locks the page takes the lease. */
function optionsOf(scenario: Scenario): PageOptions {
  return scenario.noLocks ? { ...scenario.options, noLocks: true } : (scenario.options ?? {})
}

async function runScenario(scenario: Scenario, cut: Cut) {
  const browser = scenario.noLocks ? noLocksBrowser() : createFakeBrowser()
  scenario.seed(browser)
  installWindow(browser)
  const fake = browser.idb
  const baseline = await oldBuildReads(browser)
  const clientBefore = clientSnapshot(fake)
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
  const outcome = await fake.runUntilCrash(page(browser, optionsOf(scenario)).migration.migrate())
  browser.localStorage.afterWrite = null
  return {
    browser,
    fake,
    outcome,
    baseline,
    clientBefore,
    commits: fake.writeCommits - commitsBefore,
    localWrites: browser.localStorage.writes.length - localBefore,
  }
}

async function sweep(scenario: Scenario, kind: 'before' | 'after' | 'local', expectedPoints: number): Promise<void> {
  // The uninterrupted run is the reference for the end state.
  const reference = await runScenario(scenario, { kind: 'none' })
  assert.equal(reference.outcome.crashed, false)
  const refOutcome = (reference.outcome as { crashed: false; value: MigrationOutcome }).value
  assert.equal(refOutcome.result, 'committed', `${scenario.name}: the uninterrupted run commits (${JSON.stringify(refOutcome)})`)
  const wanted = finalState(reference.browser, scenario.clientChanges)
  assert.deepEqual(await libraryIds(reference.browser), [...scenario.ids].sort(), `${scenario.name}: the reference holds the whole library`)
  assert.equal(kind === 'local' ? reference.localWrites : reference.commits, expectedPoints, `${scenario.name} ${kind}: the number of cut points`)

  let points = 0
  for (let n = 1; n <= expectedPoints + 2; n += 1) {
    const label = `${scenario.name} ${kind} ${n}`
    const run = await runScenario(scenario, { kind, n })
    if (!run.outcome.crashed) {
      assert.equal(n, expectedPoints + 1, `${label}: no cut beyond the last point`)
      break
    }
    points += 1
    run.fake.restart()
    const { browser, fake } = run
    // A run that died holding the lease leaves it there; it is taken over once it has expired.
    if (scenario.noLocks) leaseMs += LEASE_MS + 1_000
    // Whatever the cut, the old record is what it was, and an older build reads it.
    if (!scenario.clientChanges) assert.deepEqual(clientSnapshot(fake), run.clientBefore, `${label}: memoir.client is untouched`)
    const reads = await oldBuildReads(browser)
    if (scenario.clientChanges) for (const id of run.baseline) assert.ok(reads.includes(id), `${label}: an older build still reads ${id}`)
    else assert.deepEqual(reads, run.baseline, `${label}: an older build reads the old record as before`)
    await assertConsistent(browser, scenario, label)

    // Finish after the restart.
    let last: MigrationOutcome | null = null
    for (let again = 0; again < 3; again += 1) {
      last = await page(browser, optionsOf(scenario)).migration.migrate()
      if (last.result === 'committed' || (last.result === 'skipped' && last.reason === 'authoritative')) break
    }
    assert.ok(last && (last.result === 'committed' || (last.result === 'skipped' && last.reason === 'authoritative')), `${label}: finishes (${JSON.stringify(last)})`)
    if (scenario.noLocks) assert.equal(leaseValue(browser.idb)?.until, 0, `${label}: the lease is released`)
    assert.deepEqual(finalState(browser, scenario.clientChanges), wanted, `${label}: ends where an uninterrupted run ends`)
    assert.deepEqual(await libraryIds(browser), [...scenario.ids].sort(), `${label}: the whole library`)
    // Running again changes nothing.
    withoutLease(browser.idb)
    const settled = everything(browser)
    assert.deepEqual(await page(browser, optionsOf(scenario)).migration.migrate(), { result: 'skipped', reason: 'authoritative' })
    withoutLease(browser.idb)
    assert.deepEqual(everything(browser), settled, `${label}: a second run writes nothing`)
  }
  assert.equal(points, expectedPoints, `${scenario.name} ${kind}: every point was cut`)
}

const scenarios: Scenario[] = [
  {
    name: 'live source with junk, sealed, duplicate and audio',
    seed: (browser) => { seedRich(browser) },
    options: SMALL,
    ids: ['a', 'b', 'c', 's1', 'plainseal', 'dup', '<renamed>'],
  },
  {
    name: 'small live source, one batch',
    seed: (browser) => {
      seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a'), memoir('b', { musicTrack: AUDIO }), { id: 'bad' }]) }])
    },
    ids: ['a', 'b'],
  },
  {
    name: 'sentinel source (M3)',
    seed: (browser) => { sentinelSource(browser) },
    ids: ['a', 'b', 'c', 'd'],
  },
  {
    name: 'missing source',
    seed: () => undefined,
    ids: [],
  },
  {
    name: 'live record with pre-v4, inbox, a tie and a spare copy',
    seed: (browser) => {
      seedClient(browser.idb, [
        { key: LIVE, value: oldRecord([memoir('mine'), memoir('tie', { title: 'tie, in live' }), { id: 'bad' }]) },
        { key: PRE_V4, value: oldRecord([memoir('older'), memoir('tie', { title: 'tie, in pre-v4' })], '2026-05-05T00:00:00.000Z') },
        { key: `${INBOX}a`, value: oldRecord([memoir('inboxed')], '2026-05-11T00:00:00.000Z') },
        { key: 'memoir.archive.corrupt', value: ['spare'] },
      ])
    },
    ids: ['inboxed', 'mine', 'older', 'tie'],
  },
  {
    name: 'localStorage fallback with reconcile',
    seed: (browser) => {
      seedClient(browser.idb, [{ key: LIVE, value: oldRecord([memoir('a')]) }])
      browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r1', memoirs: [memoir('a'), memoir('b')] }))
    },
    ids: ['a', 'b'],
    clientChanges: true,
  },
]

/** `<renamed>` stands for the fresh id the repeated memoir gets; it is known only after a run. */
async function withRenamedId(scenario: Scenario): Promise<Scenario> {
  if (!scenario.ids.includes('<renamed>')) return scenario
  const probe = createFakeBrowser()
  scenario.seed(probe)
  installWindow(probe)
  committed(await page(probe, scenario.options).migration.migrate())
  const moved = (metaValue(probe.idb, 'imports') as ImportsState).renamed.find((entry) => entry.newId !== null)?.newId
  assert.ok(moved)
  return { ...scenario, ids: scenario.ids.map((id) => (id === '<renamed>' ? moved : id)) }
}

/** The number of cut points of a scenario, measured on an uninterrupted run. Pinned below so a change in the number of commits shows. */
const POINTS: Record<string, { commits: number; local: number }> = {
  'live source with junk, sealed, duplicate and audio': { commits: 13, local: 2 },
  'small live source, one batch': { commits: 7, local: 2 },
  'sentinel source (M3)': { commits: 7, local: 2 },
  'missing source': { commits: 5, local: 2 },
  'live record with pre-v4, inbox, a tie and a spare copy': { commits: 7, local: 2 },
  'localStorage fallback with reconcile': { commits: 7, local: 3 },
}

for (const scenario of scenarios) {
  for (const kind of ['before', 'after', 'local'] as const) {
    test(`crash sweep, ${scenario.name}: every ${kind === 'local' ? 'localStorage write' : `commit ${kind}`} ends in a whole library and the old record intact`, async () => {
      const resolved = await withRenamedId(scenario)
      const pinned = POINTS[scenario.name]
      await sweep(resolved, kind, kind === 'local' ? pinned.local : pinned.commits)
    })
  }
}

// 4c: the same sweeps in a browser with no Web Locks. These libraries do not exist yet, so the run takes the lease inside its
// first write (the fence claims it there: no commit of its own) and releases it in one more commit: one cut point more
// than with the lock. A cut that leaves the lease held is taken over once it has expired, and the end state is compared
// without `meta['lease']` (its token counts the runs).
const NO_LOCKS_POINTS: Record<string, { commits: number; local: number }> = {
  'live source with junk, sealed, duplicate and audio': { commits: POINTS['live source with junk, sealed, duplicate and audio'].commits + 1, local: 2 },
  'small live source, one batch': { commits: POINTS['small live source, one batch'].commits + 1, local: 2 },
  'sentinel source (M3)': { commits: POINTS['sentinel source (M3)'].commits + 1, local: 2 },
  'localStorage fallback with reconcile': { commits: POINTS['localStorage fallback with reconcile'].commits + 1, local: 3 },
}

for (const base of scenarios.filter(({ name }) => name in NO_LOCKS_POINTS)) {
  const scenario: Scenario = { ...base, name: `${base.name}, no Web Locks`, noLocks: true }
  for (const kind of ['before', 'after', 'local'] as const) {
    test(`crash sweep, ${scenario.name}: every ${kind === 'local' ? 'localStorage write' : `commit ${kind}`} ends whole, a cut lease is taken over, the old record intact`, async () => {
      const resolved = await withRenamedId(base)
      const pinned = NO_LOCKS_POINTS[base.name]
      await sweep({ ...resolved, name: scenario.name, noLocks: true }, kind, kind === 'local' ? pinned.local : pinned.commits)
    })
  }
}

test('crash sweep, quota ran out and the person tries again: every cut of the retry ends whole', async () => {
  const scenario: Scenario = { name: 'quota retry', seed: seedBig, options: { ...SMALL, estimate: null }, ids: Array.from({ length: 6 }, (_, index) => `m${index}`) }
  const { added } = await copyBytes(seedBig, SMALL)
  const reference = createFakeBrowser()
  seedBig(reference)
  const probe = page(reference, scenario.options)
  await probe.library.ensure({ origin: 'migrated', authoritative: false })
  reference.idb.quotaBytes = reference.idb.usageBytes() + Math.floor(added * 0.6)
  assert.equal((await probe.migration.migrate()).result, 'blocked')
  reference.idb.quotaBytes = null
  const wanted = committed(await page(reference, scenario.options).migration.migrate({ retry: true }))
  const wantedState = finalState(reference)
  assert.equal(wanted.copied, 6)
  const cuts = { before: 0, after: 0 }
  for (const kind of ['before', 'after'] as const) {
    for (let n = 1; n < 40; n += 1) {
      const browser = createFakeBrowser()
      seedBig(browser)
      const fake = browser.idb
      const first = page(browser, scenario.options)
      await first.library.ensure({ origin: 'migrated', authoritative: false })
      fake.quotaBytes = fake.usageBytes() + Math.floor(added * 0.6)
      assert.equal((await first.migration.migrate()).result, 'blocked')
      fake.quotaBytes = null
      const before = clientSnapshot(fake)
      if (kind === 'before') fake.crashBeforeCommit(n)
      else fake.crashAfterCommit(n)
      const run = await fake.runUntilCrash(page(browser, scenario.options).migration.migrate({ retry: true }))
      if (!run.crashed) break
        fake.restart()
      assert.deepEqual(clientSnapshot(fake), before, `${kind} ${n}: the old record is untouched`)
      assert.deepEqual(await oldBuildReads(browser), scenario.ids.slice().sort().filter((id) => id.startsWith('m')), `${kind} ${n}: an older build reads it`)
      await assertConsistent(browser, scenario, `${kind} ${n}`)
      let last: MigrationOutcome | null = null
      for (let again = 0; again < 3; again += 1) {
        // A retry cut before its first commit leaves the block standing: the person presses Try again once more.
        last = await page(browser, scenario.options).migration.migrate({ retry: last?.result === 'blocked' })
        if (last.result === 'committed' || (last.result === 'skipped' && last.reason === 'authoritative')) break
      }
      assert.ok(last && (last.result === 'committed' || last.result === 'skipped'), `${kind} ${n}: finishes (${JSON.stringify(last)})`)
      assert.deepEqual(await libraryIds(browser), scenario.ids.slice().sort(), `${kind} ${n}: whole`)
      assert.deepEqual(finalState(browser), wantedState, `${kind} ${n}: ends where an uninterrupted retry ends`)
      assert.deepEqual(localKeys(browser), [], `${kind} ${n}: the mirrors are gone`)
      cuts[kind] += 1
    }
  }
  assert.deepEqual(cuts, { before: 7, after: 7 }, "the number of commits of a retry")
})

test('sameRaw compares raw values key by key: an extra, missing or changed key, a different order of an array, a different type', () => {
  assert.equal(sameRaw({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 }), true, 'key order is not part of a record')
  assert.equal(sameRaw({ a: 1 }, { a: 1, b: undefined }), false, 'an extra key, even an undefined one')
  assert.equal(sameRaw({ a: 1, b: 2 }, { a: 1 }), false)
  assert.equal(sameRaw([1, 2], [2, 1]), false)
  assert.equal(sameRaw({ a: '1' }, { a: 1 }), false)
  assert.equal(sameRaw(null, {}), false)
  assert.equal(sameRaw('x', 'x'), true)
})

// ---------------------------------------------------------------------------------------------------
// 4c: the lease (3.5 "Lease (no Web Locks)"), in a browser with no `navigator.locks`. The unit tests of the lease itself are in
// library-lease.test.ts; the imports' are in library-imports.test.ts; the crash sweeps above have no-locks variants.

const LEASE_STEP = 90_000

function otherPage(browser: Browser, options: PageOptions = {}) {
  return page(browser, { ...SMALL, ...options, noLocks: true })
}

test('4c: with Web Locks the lease is never used: no meta record, the lock taken once', async () => {
  const browser = createFakeBrowser()
  seedRich(browser)
  const grants = browser.locks.grants
  committed(await migrated(browser, SMALL))
  assert.equal(browser.locks.grants, grants + 1)
  assert.equal(leaseValue(browser.idb), undefined)
  assert.equal(metaKeys(browser.idb).includes('lease'), false)
})

test('4c: with no Web Locks the run takes the lease by default (the page\'s own, shared by every module built on the store) and releases it, keeping the token', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  // No `locks` and no `lease` option: the global navigator has no locks, so the page's lease is used, on the real clock.
  const one = page(browser, SMALL)
  const result = await createLibraryMigration({
    store: one.store,
    indexedDB: browser.idb.indexedDB,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: browser.localStorage as unknown as Storage,
    estimate: null,
    now,
    createId: () => 'mig-1',
    reconcile: reconcileOf(browser.idb),
    ...SMALL,
  }).migrate()
  committed(result)
  const lease = leaseValue(browser.idb)
  assert.ok(lease && lease.token === 1 && lease.until === 0 && lease.holder.length > 0, JSON.stringify(lease))
})

test('4c: locks: null means the caller excludes others already: no lock and no lease', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  committed(await migrated(browser, { ...SMALL, locks: null }))
  assert.equal(leaseValue(browser.idb), undefined)
})

test('4c: a fence of the caller replaces the lease\'s fence (the run still holds the lease, but the caller\'s fence decides)', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const steps: string[] = []
  committed(await otherPage(browser, { fence: (_tx, at) => { steps.push(at) } }).migration.migrate())
  assert.equal(steps[0], 'start')
  assert.equal(steps.at(-1), 'commit')
  // The library did not exist when the run began, so its eager claim failed quietly; the lease's fence never ran (the caller's did),
  // so nothing took the lease: the caller who gives a fence owns the fencing.
  assert.equal(leaseValue(browser.idb), undefined)
})

test('4c: two runs that start together: one wins, the other is superseded and writes nothing', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const first = otherPage(browser)
  const second = otherPage(browser)
  // The library exists (as it does on every launch after the first), so the claims race in a transaction each.
  await first.library.ensure({ origin: 'migrated', authoritative: false })
  const grants = browser.locks.grants
  const outcomes = await Promise.all([first.migration.migrate(), second.migration.migrate()])
  assert.equal(browser.locks.grants, grants, 'no Web Lock was asked for')
  const winner = outcomes.filter((outcome) => outcome.result === 'committed')
  const loser = outcomes.filter((outcome) => outcome.result !== 'committed')
  assert.equal(winner.length, 1, JSON.stringify(outcomes))
  assert.equal(loser.length, 1)
  assert.ok(
    JSON.stringify(loser[0]) === JSON.stringify({ result: 'skipped', reason: 'superseded' }) || JSON.stringify(loser[0]) === JSON.stringify({ result: 'skipped', reason: 'authoritative' }),
    JSON.stringify(loser[0]),
  )
  assert.equal((await libraryIds(browser)).length, RICH_IDS.length + 1, 'the whole library, once (the repeated id is kept under a new one)')
  assert.equal(leaseValue(browser.idb)?.until, 0, 'released')
})

test('4c: the loser of two runs that started together is "authoritative" when the winner finished before it looked', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  committed(await otherPage(browser).migration.migrate())
  assert.deepEqual(await otherPage(browser).migration.migrate(), { result: 'skipped', reason: 'authoritative' })
})

test('4c: a run whose lease expired mid-run and was taken over cannot write after the takeover: the next batch\'s fence aborts it', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const rival = otherPage(browser)
  const copied: number[] = []
  const stale = otherPage(browser, {
    onProgress: async ({ phase, copied: n }) => {
      if (phase !== 'copying') return
      copied.push(n)
      if (copied.length === 1) {
        // The page stalls (a backgrounded tab): the lease runs out and another page takes it over, then lets go.
        leaseMs += LEASE_MS + 1_000
        await rival.lease?.run(async () => undefined)
      }
    },
  })
  const outcome = await stale.migration.migrate()
  assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' })
  assert.equal(copied.length, 1, 'no second batch was reported: it was stopped before writing')
  const stored = view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size
  assert.ok(stored >= 1 && stored <= SMALL.batchMemoirs, `only the first batch is there (${stored})`)
  assert.equal(leaseValue(browser.idb)?.token, 2, 'the rival took it over; the stale run did not release over it')
  assert.notEqual((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, true)
  // Finished by the next run, which takes the lease over the rival's released one.
  leaseMs += 1_000
  committed(await otherPage(browser).migration.migrate())
  assert.equal(leaseValue(browser.idb)?.token, 3)
})

test('4c: renewal keeps a long run alive: every batch pushes the lease two minutes ahead, so a run longer than the lease is never taken from', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const rival = otherPage(browser)
  const rivalOutcomes: string[] = []
  const started = leaseMs
  let batches = 0
  const long = otherPage(browser, {
    onProgress: async ({ phase }) => {
      if (phase !== 'copying') return
      batches += 1
      // 90 seconds pass per batch: far more than the lease in total, never more than it between two renewals.
      leaseMs += LEASE_STEP
      const outcome = await rival.migration.migrate()
      rivalOutcomes.push(JSON.stringify(outcome))
    },
  })
  committed(await long.migration.migrate())
  assert.ok(batches >= 3, `several batches (${batches})`)
  assert.ok(leaseMs - started > 2 * LEASE_MS, `the run lasted longer than two leases (${leaseMs - started} ms)`)
  assert.equal(rivalOutcomes.length, batches)
  for (const outcome of rivalOutcomes) assert.equal(outcome, JSON.stringify({ result: 'skipped', reason: 'superseded' }), 'the rival found a live lease every time')
  assert.equal(leaseValue(browser.idb)?.token, 1, 'one run, never taken over')
  // The same run without its renewals would have been taken from: the record's `until` is two minutes after its last fence.
  assert.equal(leaseValue(browser.idb)?.until, 0)
})

test('4c: a crash leaves the lease held; the next run waits for it to expire, then takes it over with a new token', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const first = otherPage(browser)
  await first.library.ensure({ origin: 'migrated', authoritative: false })
  const fake = browser.idb
  // The claim (the first commit of the run) lands, and the page dies there.
  fake.crashAfterCommit(1)
  const run = await fake.runUntilCrash(first.migration.migrate())
  assert.equal(run.crashed, true)
  fake.restart()
  const left = leaseValue(fake)
  assert.ok(left && left.token === 1 && left.until > leaseMs, `the dead run's lease is still there (${JSON.stringify(left)})`)
  // Too early: the lease is live, and the run says so without touching anything.
  const snapshot = everything(browser)
  assert.deepEqual(await otherPage(browser).migration.migrate(), { result: 'skipped', reason: 'superseded' })
  assert.deepEqual(everything(browser), snapshot)
  // Once it has expired the run takes it over.
  leaseMs += LEASE_MS + 1
  committed(await otherPage(browser).migration.migrate())
  assert.equal(leaseValue(fake)?.token, 2)
  assert.equal(leaseValue(fake)?.until, 0)
})

test('4c: a lease that is further ahead than a lease can be (the clock was set back, or the record is damaged) counts as expired; one that is only a little ahead does not', async () => {
  const live = { holder: 'ghost', token: 7, until: 0 }
  const cases: Array<{ name: string; until: number; taken: boolean }> = [
    { name: 'expired a second ago', until: leaseMs - 1_000, taken: true },
    { name: 'a full lease ahead', until: leaseMs + LEASE_MS, taken: false },
    { name: 'a lease and the allowance ahead', until: leaseMs + LEASE_MAX_AHEAD_MS, taken: false },
    { name: 'just past the allowance (clock set back a little)', until: leaseMs + LEASE_MAX_AHEAD_MS + 1_000, taken: true },
    { name: 'a day ahead (clock set back a day)', until: leaseMs + 24 * 60 * 60 * 1000, taken: true },
    { name: 'a thousand years ahead', until: leaseMs + 1000 * 365 * 24 * 60 * 60 * 1000, taken: true },
    { name: 'released (until 0)', until: 0, taken: true },
  ]
  for (const { name, until, taken } of cases) {
    const browser = noLocksBrowser()
    seedRich(browser)
    const probe = otherPage(browser)
    await probe.library.ensure({ origin: 'migrated', authoritative: false })
    view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('lease', { ...live, until })
    const outcome = await otherPage(browser).migration.migrate()
    if (taken) {
      committed(outcome)
      assert.equal(leaseValue(browser.idb)?.token, 8, `${name}: taken over, with the next token`)
    } else {
      assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' }, name)
      assert.deepEqual(leaseValue(browser.idb), { ...live, until }, `${name}: untouched`)
    }
  }
})

test('4c: a lease record that is not a lease (a wrong shape, a number that is not finite) is taken over, and its token still counts when it is a number', async () => {
  for (const [name, record, token] of [
    ['a string', 'busy', 1],
    ['no holder', { token: 4, until: leaseMs + LEASE_MS }, 5],
    ['until is text', { holder: 'x', token: 4, until: 'soon' }, 5],
    ['until is NaN', { holder: 'x', token: 4, until: Number.NaN }, 5],
    ['token is text', { holder: 'x', token: 'four', until: leaseMs + LEASE_MS }, 1],
  ] as const) {
    const browser = noLocksBrowser()
    seedRich(browser)
    const probe = otherPage(browser)
    await probe.library.ensure({ origin: 'migrated', authoritative: false })
    view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('lease', record)
    committed(await otherPage(browser).migration.migrate())
    assert.equal(leaseValue(browser.idb)?.token, token, name)
  }
})

test('4c: the token only goes up: runs after each other never meet an older token, whoever holds it', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const seen: number[] = []
  const one = otherPage(browser, { onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new Error('killed') } })
  await assert.rejects(one.migration.migrate(), /killed/)
  seen.push(leaseValue(browser.idb)?.token ?? 0)
  const two = otherPage(browser, { onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 4) throw new Error('killed again') } })
  await assert.rejects(two.migration.migrate(), /killed again/)
  seen.push(leaseValue(browser.idb)?.token ?? 0)
  clockMs += 2 * 24 * 60 * 60 * 1000 // two unfinished attempts wait a day (3.5)
  committed(await otherPage(browser).migration.migrate())
  seen.push(leaseValue(browser.idb)?.token ?? 0)
  assert.deepEqual(seen, [1, 2, 3])
})

test('4c: the block-and-clear of a run that lost the lease writes nothing: it is superseded, and the copy of the run that took over stays', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const rival = otherPage(browser)
  let blocked = false
  const stale = otherPage(browser, {
    onProgress: async ({ phase, copied }) => {
      if (phase !== 'copying' || copied < 2 || blocked) return
      blocked = true
      leaseMs += LEASE_MS + 1_000
      await rival.lease?.run(async () => undefined)
      // The stale run now runs out of room.
      throw new DOMException('no room', 'QuotaExceededError')
    },
  })
  const outcome = await stale.migration.migrate()
  assert.deepEqual(outcome, { result: 'skipped', reason: 'superseded' })
  assert.ok(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size > 0, 'the copy was not cleared')
  assert.equal((metaValue(browser.idb, 'migration') as { state: string }).state, 'copying', 'and not blocked')
  assert.equal(browser.localStorage.data.has(MIGRATION_BLOCKED_KEY), false, 'the stale run left no quota flag behind: the next run would take it for its own')
  leaseMs += 1_000
  clockMs += 2 * 24 * 60 * 60 * 1000
  committed(await otherPage(browser).migration.migrate())
})

/** A localStorage whose reads of the quota flag go through `onRead` (a write by another run lands there), and which tells what was set. */
function watchedFlag(browser: Browser, onRead: (target: Browser['localStorage']) => void, onSet?: (text: string) => void): Storage {
  return new Proxy(browser.localStorage, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (prop === 'setItem') {
        return (key: string, text: string) => {
          if (key === MIGRATION_BLOCKED_KEY) onSet?.(text)
          target.setItem(key, text)
        }
      }
      if (prop === 'getItem') {
        return (key: string) => {
          if (key === MIGRATION_BLOCKED_KEY) onRead(target)
          return target.getItem(key)
        }
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  }) as unknown as Storage
}

test('4c review: a stale run takes back only the quota flag it set: two real runs on the same migration id each carry a nonce of their own, and the live run\'s flag stays', async () => {
  // The live run, in a browser of its own: it runs out of room and leaves its flag. Its migration id is the same ('mig-1'): a run that
  // takes over continues the migration it found.
  const live = noLocksBrowser()
  seedRich(live)
  const liveRun = otherPage(live, { onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new DOMException('no room', 'QuotaExceededError') } })
  assert.equal((await liveRun.migration.migrate()).result, 'blocked')
  const LIVE_FLAG = live.localStorage.data.get(MIGRATION_BLOCKED_KEY) as string
  const liveId = JSON.parse(LIVE_FLAG).id as string
  assert.ok(liveId && liveId !== 'mig-1', 'the flag names the run, not the migration')

  const browser = noLocksBrowser()
  seedRich(browser)
  // The stale run sets its flag; the live run's lands before the stale run reads it again to take it back.
  let armed = false
  let staleFlag = ''
  const trap = watchedFlag(
    browser,
    (target) => {
      if (!armed) return
      armed = false
      target.setItem(MIGRATION_BLOCKED_KEY, LIVE_FLAG)
    },
    (text) => {
      staleFlag = text
      armed = true
    },
  )
  const rival = otherPage(browser)
  let blocked = false
  const stale = otherPage(browser, {
    localStorage: trap,
    onProgress: async ({ phase, copied }) => {
      if (phase !== 'copying' || copied < 2 || blocked) return
      blocked = true
      leaseMs += LEASE_MS + 1_000
      await rival.lease?.run(async () => undefined)
      throw new DOMException('no room', 'QuotaExceededError')
    },
  })
  assert.deepEqual(await stale.migration.migrate(), { result: 'skipped', reason: 'superseded' })
  const staleId = JSON.parse(staleFlag).id as string
  assert.ok(staleId && staleId !== liveId, 'two runs of one migration, two nonces')
  assert.equal(browser.localStorage.data.get(MIGRATION_BLOCKED_KEY), LIVE_FLAG, 'the live run\'s flag was not taken back')
})

test('4c review: a stale run that replaced a flag puts it back (a flag left by an earlier run, found at the start, is not this run\'s to remove)', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  // An earlier run is killed in the middle of its copy; a quota flag it had set is still there.
  const first = otherPage(browser, { onProgress: ({ phase, copied }) => { if (phase === 'copying' && copied >= 2) throw new Error('killed') } })
  await assert.rejects(first.migration.migrate(), /killed/)
  const LEFT = JSON.stringify({ v: 1, reason: 'quota', at: '2026-06-01T09:00:00.000Z', id: 'earlier-run' })
  browser.localStorage.data.set(MIGRATION_BLOCKED_KEY, LEFT)
  clockMs += 60_000
  // The next run finds the flag and blocks at once (the flag outlived a meta write). Another run replaces the migration's state in
  // between (it took over), so this one is superseded and takes back what it set, which puts the earlier flag back.
  let swapped = false
  const trap = watchedFlag(browser, () => {
    if (swapped) return
    swapped = true
    const metas = view(browser.idb, LIBRARY_DB_NAME, STORE_META)
    metas.set('migration', { ...(metas.get('migration') as object), id: 'taken-over' })
  })
  const stale = otherPage(browser, { localStorage: trap })
  assert.deepEqual(await stale.migration.migrate(), { result: 'skipped', reason: 'superseded' })
  assert.equal(swapped, true)
  assert.equal(browser.localStorage.data.get(MIGRATION_BLOCKED_KEY), LEFT, 'the flag that was there is back as it was')
})

test('4c review: the quota flag a run sets carries a nonce of that run, not the migration id', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const one = otherPage(browser, {
    createId: () => 'quota-run',
    onProgress: ({ phase, copied }) => {
      if (phase === 'copying' && copied >= 2) throw new DOMException('no room', 'QuotaExceededError')
    },
  })
  assert.equal((await one.migration.migrate()).result, 'blocked')
  const id = JSON.parse(browser.localStorage.data.get(MIGRATION_BLOCKED_KEY) as string).id as string
  assert.ok(id && id !== 'quota-run')
})

test('4c: an aborted run that lost the lease does not take its attempt back (the write is fenced)', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const rival = otherPage(browser)
  const controller = new AbortController()
  const stale = otherPage(browser, {
    onProgress: async ({ phase }) => {
      if (phase !== 'copying') return
      leaseMs += LEASE_MS + 1_000
      await rival.lease?.run(async () => undefined)
      controller.abort()
    },
  })
  await assert.rejects(stale.migration.migrate({ signal: controller.signal }))
  assert.equal((metaValue(browser.idb, 'migration') as { attempts: number }).attempts, 1, 'the attempt stays counted: nothing was written for it')
})

test('4c: a migration that finds a Delete all begun in the middle of its run stops with clear-pending', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const clearer = otherPage(browser)
  let pending: Promise<unknown> | undefined
  const running = otherPage(browser, {
    onProgress: ({ phase, copied }) => {
      if (phase === 'copying' && copied >= 2 && !pending) pending = clearer.clear.deleteAll()
    },
  })
  const outcome = await running.migration.migrate()
  await pending
  assert.ok(outcome.result === 'skipped' && (outcome.reason === 'clear-pending' || outcome.reason === 'superseded'), JSON.stringify(outcome))
  assert.equal(view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0, 'nothing of the copy is left')
  assert.equal((metaValue(browser.idb, 'library') as LibraryMeta).authoritative, false)
})

test('4c: ordinary saves and restores are not ordered by the lease: a library that is authoritative takes a save while a ghost holds a live lease', async () => {
  const browser = noLocksBrowser()
  seedRich(browser)
  const one = otherPage(browser)
  committed(await one.migration.migrate())
  view(browser.idb, LIBRARY_DB_NAME, STORE_META).set('lease', { holder: 'ghost', token: 40, until: leaseMs + LEASE_MS })
  const loaded = await one.library.load('a')
  assert.ok(loaded)
  const grants = browser.locks.grants
  await one.library.save({ draft: { ...loaded, title: 'Saved beside a live lease', updatedAt: '2026-06-03T00:00:00.000Z' }, base: loaded })
  assert.equal((await one.library.load('a'))?.title, 'Saved beside a live lease')
  assert.equal(browser.locks.grants, grants, 'and took no Web Lock either (the page\'s library uses the fake locks, which this browser does not offer)')
})

test('a voice note migrates into its own asset and loads as it was stored', async () => {
  const browser = createFakeBrowser()
  const voiceNote = { dataUrl: 'data:audio/webm;base64,AAAABBBB', seconds: 8, recordedAt: '2026-04-25T18:00:00.000Z', later: true }
  const stored = { ...memoir('v', { musicTrack: AUDIO }), voiceNote }
  seedClient(browser.idb, [{ key: LIVE, value: oldRecord([stored]) }])
  installWindow(browser)
  const before = clientSnapshot(browser.idb)
  const one = page(browser)
  committed(await one.migration.migrate())

  assert.deepEqual(clientSnapshot(browser.idb), before)
  assert.deepEqual(await one.library.load('v'), readStoredRecord(stored)?.memoir)
  const body = (view(browser.idb, LIBRARY_DB_NAME, STORE_MEMOIRS).get('v') as { body: { voiceNote: { later: boolean; dataUrl: { key: string } } } }).body
  assert.equal(body.voiceNote.later, true)
  assert.match(body.voiceNote.dataUrl.key, /^voice:v#/)
  const audio = (view(browser.idb, LIBRARY_DB_NAME, STORE_ASSETS).values() as Array<{ kind: string; data: string }>).filter((asset) => asset.kind === 'audio')
  assert.deepEqual(audio.map((asset) => asset.data).sort(), [AUDIO.dataUrl, voiceNote.dataUrl].sort())
})
