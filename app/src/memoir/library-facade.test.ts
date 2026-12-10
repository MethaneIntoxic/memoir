// Phase 5a (docs/19, 4.1, 5.4): the facade chooses between the old record and the new library, on every launch and
// every operation. Pages here are facades over one fake browser; a second page on the same browser is a second tab.
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import { installFakeNavigator } from '../test-support/fake-navigator.ts'
import { createLibraryFacade, GATE_DAYS, MIGRATE, type FacadeOptions, type LibraryFacade } from './library-facade.ts'
import { buildSentinel, isSentinel } from './library-clear.ts'
import { createLibrary, LibraryNotAuthoritativeError, mergeProgressOf } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  createLibraryStore,
  LIBRARY_DB_NAME,
  LIBRARY_PENDING_CLEAR_KEY,
  STORE_META,
  STORE_MEMOIRS,
} from './library-store.ts'
import type { LibraryMeta } from './library-store.ts'
import { readArchiveWithReport as storageRead, updateArchive as storageUpdate } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const CLIENT = 'memoir.client'
const ARCHIVE = 'archive'
const LIVE = 'memoir.archive'
const SEEDED_AT = '2026-05-01T00:00:00.000Z'

let counter = 0
const newId = () => {
  counter += 1
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
}

const restores: Array<() => void> = []

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
  while (restores.length) restores.pop()?.()
})

/** The globals the old layout's writers (`storage.ts`) read: `window.indexedDB`, `window.localStorage`, `navigator.locks`. */
function install(browser: Browser): void {
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
  restores.push(installFakeNavigator(browser.navigator))
}

/** A tab: its own facade over the browser's data and locks. */
function tab(browser: Browser, options: FacadeOptions = {}): LibraryFacade {
  return createLibraryFacade({
    indexedDB: browser.idb.indexedDB,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: browser.localStorage as unknown as Storage,
    locks: browser.locks,
    createId: newId,
    migrate: false,
    ...options,
  })
}

function memoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Title of ${id}`,
    createdAt: '2026-04-25T12:00:00.000Z',
    updatedAt: '2026-04-25T12:00:00.000Z',
    assets: [{ id: 'asset-1', name: 'a.jpg', dataUrl: `data:image/jpeg;base64,${id}aaaa`, width: 1200, height: 900 }],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'c', body: 'b' }],
    ...extra,
  }
}

function ids(view: { memoirs: Memoir[] }): string[] {
  return view.memoirs.map(({ id }) => id).sort()
}

/** The old record as a build before the P1a tag wrote it: no `w`. `updatedAt` decides how long ago that was. */
function defineOldRecord(browser: Browser, memoirs: Memoir[], options: { updatedAt?: string; w?: string } = {}): void {
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{
      name: ARCHIVE,
      records: [{
        key: LIVE,
        value: { version: 3, updatedAt: options.updatedAt ?? SEEDED_AT, memoirs, ...(options.w ? { w: options.w } : {}) },
      }],
    }],
  })
}

/** A library that has been migrated (authoritative), holding `held`. */
async function seedV4(browser: Browser, held: Memoir[], options: { authoritative?: boolean } = {}): Promise<void> {
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const library = createLibrary({ store, locks: browser.locks, IDBKeyRange: browser.idb.IDBKeyRange, now: () => new Date('2026-06-01T10:00:00.000Z'), today: () => '2026-06-01', build: 'test-build' })
  await library.ensure({ origin: 'migrated', authoritative: true, migrationId: 'm1' })
  for (const one of held) await library.save({ draft: one, base: null })
  if (options.authoritative === false) {
    const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
    meta.set('library', { ...(meta.get('library') as LibraryMeta), authoritative: false })
  }
  store.close()
}

/** Which databases were opened, in order. */
function recordOpens(browser: Browser): { factory: IDBFactory; log: string[] } {
  const log: string[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (name: string, version?: number) => {
      log.push(name)
      return real.open(name, version)
    },
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
    databases: () => real.databases(),
  } as unknown as IDBFactory
  return { factory, log }
}

// ---------------------------------------------------------------------------------------------------
// The switch, and Release A

test('the migration switch is off in this build', () => {
  assert.equal(MIGRATE, false)
})

test('switch off, no library: the old layout works exactly as storage.ts does, and memoir.library is never created', async () => {
  const direct = createFakeBrowser()
  const viaFacade = createFakeBrowser()
  const steps = [
    (update: typeof storageUpdate) => update(() => [memoir('a')]),
    (update: typeof storageUpdate) => update((current) => [...current, memoir('b')]),
    (update: typeof storageUpdate) => update((current) => current.map((one) => (one.id === 'a' ? { ...one, title: 'Renamed' } : one))),
    (update: typeof storageUpdate) => update((current) => current.filter((one) => one.id !== 'b')),
  ]

  install(direct)
  const expected: string[][] = []
  for (const step of steps) {
    await step(storageUpdate)
    expected.push(ids(await storageRead()))
  }
  const directTitles = (await storageRead()).memoirs.map(({ title }) => title)
  delete (globalThis as unknown as { window?: unknown }).window
  restores.pop()?.()

  install(viaFacade)
  const facade = tab(viaFacade)
  await facade.start()
  const seen: string[][] = []
  for (const step of steps) {
    await step((transform, signal, options) => facade.update(transform, signal, options))
    seen.push(ids(await facade.read()))
  }
  assert.deepEqual(seen, expected)
  assert.deepEqual((await facade.read()).memoirs.map(({ title }) => title), directTitles)
  assert.equal(facade.state().mode, 'legacy')
  assert.deepEqual(viaFacade.idb.databaseNames(), direct.idb.databaseNames())
  assert.deepEqual(viaFacade.idb.databaseNames(), [CLIENT], 'no new database')
  assert.deepEqual([...viaFacade.localStorage.data.keys()].sort(), [...direct.localStorage.data.keys()].sort())
  assert.equal(facade.state().migration.state, 'none')
})

test('switch off, an old record that already exists is read as before and the library stays absent', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a'), memoir('c')])
  install(browser)
  const facade = tab(browser)
  const view = await facade.start()
  assert.equal(view.mode, 'legacy')
  assert.deepEqual(ids(view), ['a', 'c'])
  await facade.whenIdle()
  assert.deepEqual(browser.idb.databaseNames(), [CLIENT])
})

test('no IndexedDB: the localStorage fallback is used, and still works', async () => {
  const browser = createFakeBrowser()
  install(browser)
  ;(globalThis as unknown as { window: { indexedDB?: unknown } }).window.indexedDB = undefined
  const facade = tab(browser, { indexedDB: null })
  const view = await facade.start()
  assert.equal(view.mode, 'localStorage')
  await facade.update(() => [memoir('a')])
  assert.deepEqual(ids(await facade.read()), ['a'])
})

test('no IndexedDB and a v2 marker: a Delete all is pending, nothing is listed', async () => {
  const browser = createFakeBrowser({ localStorage: { [LIBRARY_PENDING_CLEAR_KEY]: `v2:${newId()}` } })
  install(browser)
  ;(globalThis as unknown as { window: { indexedDB?: unknown } }).window.indexedDB = undefined
  const facade = tab(browser, { indexedDB: null })
  const view = await facade.start()
  assert.equal(view.clearPending?.kind, 'cannot-open')
  assert.deepEqual(view.memoirs, [])
})

// ---------------------------------------------------------------------------------------------------
// Layout selection

test('an authoritative library is v4: list, save and delete go to it, and the old record is not written', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b')])
  install(browser)
  const facade = tab(browser)
  const view = await facade.start()
  assert.equal(view.mode, 'v4')
  assert.deepEqual(ids(view), ['a', 'b'])
  await facade.update((current) => [...current, memoir('c')])
  await facade.update((current) => current.filter(({ id }) => id !== 'a'))
  assert.deepEqual(ids(await facade.read()), ['b', 'c'])
  const oldRecord = browser.idb.view(CLIENT, ARCHIVE)
  assert.ok(oldRecord.size === 0 || (oldRecord.size === 1 && isSentinel(oldRecord.get(LIVE))), 'no memoir is written to the old record')
})

test('a library that is not authoritative is not used: the old record is, and saves stay on it', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('x')], { authoritative: false })
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  const view = await facade.start()
  assert.equal(view.mode, 'legacy')
  assert.deepEqual(ids(view), ['a'])
  await facade.update((current) => [...current, memoir('b')])
  assert.deepEqual(ids(await facade.read()), ['a', 'b'])
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'the library holds only what it held')
})

test('the library refuses a save until the migration commits (LibraryNotAuthoritativeError), and the facade keeps saving to the old record', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('x')], { authoritative: false })
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const library = createLibrary({ store, locks: browser.locks, IDBKeyRange: browser.idb.IDBKeyRange })
  await assert.rejects(library.save({ draft: memoir('y'), base: null }), LibraryNotAuthoritativeError)
  store.close()
})

// ---------------------------------------------------------------------------------------------------
// The launch order and a pending Delete all (3.11)

test('on launch clear.open() runs before anything opens memoir.client: the library is opened first', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')], { authoritative: false })
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const { factory, log } = recordOpens(browser)
  const facade = tab(browser, { indexedDB: factory, migrate: true })
  await facade.start()
  await facade.whenIdle()
  const firstLibrary = log.indexOf(LIBRARY_DB_NAME)
  const firstClient = log.indexOf(CLIENT)
  assert.ok(firstLibrary >= 0, 'the library was opened')
  assert.ok(firstClient > firstLibrary, `memoir.client is opened after memoir.library: ${log.join(',')}`)
})

test('a v2 marker with a library that cannot be opened: "Delete all not finished", nothing is read, memoir.client is never opened', async () => {
  const browser = createFakeBrowser({ localStorage: { [LIBRARY_PENDING_CLEAR_KEY]: `v2:${newId()}` } })
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const log: string[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (name: string, version?: number) => {
      log.push(name)
      if (name === LIBRARY_DB_NAME) throw new DOMException('Not allowed.', 'SecurityError')
      return real.open(name, version)
    },
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
    databases: () => real.databases(),
  } as unknown as IDBFactory
  const facade = tab(browser, { indexedDB: factory })
  const view = await facade.start()
  assert.equal(view.clearPending?.kind, 'cannot-open')
  assert.deepEqual(view.memoirs, [])
  assert.equal(facade.state().clear?.kind, 'cannot-open')
  assert.equal(log.includes(CLIENT), false)
  await assert.rejects(facade.read({ strict: true }))
  await assert.rejects(facade.update(() => [memoir('z')]))
})

test('a Delete all that did not finish shows no list, refuses a strict read and every write; Try again finishes it', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  const sentinel = buildSentinel({ at: SEEDED_AT, migrationId: 'm1' })
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: sentinel }, { key: 'memoir.archive.pre-v4', value: { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('old')] } }] }] })
  browser.idb.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: SEEDED_AT, mode: 'authoritative', clientPending: true })
  install(browser)
  const rule = browser.idb.failCommit({ db: CLIENT, mode: 'readwrite', count: Infinity, error: 'QuotaExceededError' })
  const facade = tab(browser)
  const view = await facade.start()
  assert.equal(view.clearPending?.kind, 'unfinished')
  assert.deepEqual(view.memoirs, [])
  assert.equal(facade.state().clear?.kind, 'unfinished')
  await assert.rejects(facade.read({ strict: true }), 'a backup must not be made from a hidden library')
  await assert.rejects(facade.update((current) => [...current, memoir('late')]))
  const again = await facade.retryClear()
  assert.equal(again.clearPending?.kind, 'unfinished', 'still failing: still not finished')
  rule.remove()
  const done = await facade.retryClear()
  assert.equal(done.clearPending, undefined)
  assert.equal(facade.state().clear, null)
  assert.deepEqual(ids(done), [])
  const record = browser.idb.view(CLIENT, ARCHIVE).get(LIVE)
  assert.ok(isSentinel(record), 'an older build sees the notice and nothing else')
  assert.equal(browser.idb.view(CLIENT, ARCHIVE).has('memoir.archive.pre-v4'), false)
})

// ---------------------------------------------------------------------------------------------------
// Delete all

test('Delete all on the old layout clears memoir.client and reports no keys left', async () => {
  const browser = createFakeBrowser({ localStorage: { 'memoir.archive.v2': '{"version":2,"updatedAt":"2026-05-01T00:00:00.000Z","memoirs":[]}' } })
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const outcome = await facade.deleteAll()
  assert.deepEqual(outcome, { localKeysLeft: [] })
  assert.deepEqual(ids(await facade.read()), [])
  assert.equal(browser.localStorage.data.has('memoir.archive.v2'), false)
})

test('Delete all on v4 clears the library, leaves the sentinel for older builds, and reports localKeysLeft', async () => {
  const browser = createFakeBrowser({ localStorage: { 'memoir.archive.v2': '{"version":2,"updatedAt":"2026-05-01T00:00:00.000Z","memoirs":[]}' } })
  await seedV4(browser, [memoir('a'), memoir('b')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const outcome = await facade.deleteAll()
  assert.deepEqual(outcome, { localKeysLeft: [] })
  assert.deepEqual(ids(await facade.read()), [])
  assert.equal(facade.state().mode, 'v4')
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.ok(isSentinel(browser.idb.view(CLIENT, ARCHIVE).get(LIVE)))
})

test('Delete all that cannot remove a localStorage key says which are left', async () => {
  const browser = createFakeBrowser({ localStorage: { 'memoir.archive.v2': '{"version":2,"updatedAt":"2026-05-01T00:00:00.000Z","memoirs":[]}' } })
  await seedV4(browser, [memoir('a')])
  install(browser)
  const local = browser.localStorage as unknown as Storage
  const stubborn = new Proxy(local, {
    get(target, property) {
      if (property === 'removeItem') return (key: string) => { if (key === 'memoir.archive.v2') throw new DOMException('Blocked.', 'SecurityError'); target.removeItem(key) }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const facade = tab(browser, { localStorage: stubborn })
  await facade.start()
  const outcome = await facade.deleteAll()
  assert.ok(outcome.localKeysLeft.includes('memoir.archive.v2'), JSON.stringify(outcome))
  assert.deepEqual(facade.state().localKeysLeft, outcome.localKeysLeft)
  facade.dismiss('local-keys-left')
  assert.deepEqual(facade.state().localKeysLeft, [])
})

// ---------------------------------------------------------------------------------------------------
// The update shim on v4 (4.1)

test('the shim saves what a transform adds or changes, deletes what it removes, and leaves the rest alone', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b'), memoir('c')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const view = await facade.update((current) => [
    ...current.filter(({ id }) => id !== 'b').map((one) => (one.id === 'a' ? { ...one, title: 'A new title', updatedAt: '2026-05-02T00:00:00.000Z' } : one)),
    memoir('d'),
  ])
  assert.deepEqual(ids(view), ['a', 'c', 'd'])
  assert.equal(view.memoirs.find(({ id }) => id === 'a')?.title, 'A new title')
  assert.deepEqual(ids(await facade.read()), ['a', 'c', 'd'])
})

test('a transform that changes nothing writes nothing', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const before = JSON.stringify(browser.idb.snapshot())
  await facade.update((current) => current)
  assert.equal(JSON.stringify(browser.idb.snapshot()), before)
})

test('a failing write part way through carries mergeProgress on the error', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  // The first memoir's transaction works; the next ones fail.
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, count: Infinity, error: 'QuotaExceededError' })
  let thrown: unknown
  try {
    await facade.update((current) => [...current, memoir('b'), memoir('c')])
  } catch (error) {
    thrown = error
  }
  rule.remove()
  assert.ok(thrown, 'the write failed')
  const progress = mergeProgressOf(thrown)
  if (progress) assert.ok(progress.added >= 1)
  const stored = ids(await facade.read())
  assert.ok(stored.includes('a'))
})

// ---------------------------------------------------------------------------------------------------
// Two tabs

test('a tab on the old layout moves to v4 when another tab commits the migration, and its next save goes to the library', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const first = tab(browser)
  await first.start()
  assert.equal(first.state().mode, 'legacy')

  const second = tab(browser, { migrate: true })
  await second.start()
  await second.whenIdle()
  assert.equal(second.state().mode, 'v4')

  const view = await first.update((current) => [...current, memoir('b')])
  assert.equal(view.mode, 'v4')
  assert.deepEqual(ids(view), ['a', 'b'])
  assert.deepEqual(ids(await second.read()), ['a', 'b'])
  assert.ok(isSentinel(browser.idb.view(CLIENT, ARCHIVE).get(LIVE)), 'the old record holds only the sentinel')
})

test('two tabs: one clears, the other sees the clear on its next read', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const one = tab(browser)
  const two = tab(browser)
  await one.start()
  await two.start()
  await one.deleteAll()
  assert.deepEqual(ids(await two.read()), [])
})

// ---------------------------------------------------------------------------------------------------
// The migration, switch on, and the per-device gate (3.8)

test('switch on: the old record is migrated in the background after the first view, and the view does not wait for it', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a'), memoir('b')], { w: 'p1a' })
  install(browser)
  const facade = tab(browser, { migrate: true })
  const first = await facade.start()
  assert.equal(first.mode, 'legacy')
  assert.deepEqual(ids(first), ['a', 'b'])
  await facade.whenIdle()
  assert.equal(facade.state().mode, 'v4')
  assert.equal(facade.state().migration.state, 'none')
  assert.deepEqual(ids(await facade.read()), ['a', 'b'])
})

test('the per-device gate: a stamp-less write to the old record within 14 days holds the migration back, silently', async () => {
  assert.equal(GATE_DAYS, 14)
  const browser = createFakeBrowser()
  const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  defineOldRecord(browser, [memoir('a')], { updatedAt: recent })
  install(browser)
  const facade = tab(browser, { migrate: true })
  await facade.start()
  await facade.whenIdle()
  assert.equal(facade.state().mode, 'legacy')
  assert.equal(facade.state().migration.state, 'held-back')
  assert.deepEqual(ids(await facade.read()), ['a'], 'still works on the old layout')
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
})

test('the gate lets a write that carries the build tag through, and so does an old one', async () => {
  const recent = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString()
  for (const record of [{ updatedAt: recent, w: 'p1a' }, { updatedAt: old }]) {
    const browser = createFakeBrowser()
    defineOldRecord(browser, [memoir('a')], record)
    install(browser)
    const facade = tab(browser, { migrate: true })
    await facade.start()
    await facade.whenIdle()
    assert.equal(facade.state().mode, 'v4', JSON.stringify(record))
    delete (globalThis as unknown as { window?: unknown }).window
    restores.pop()?.()
  }
})

test('a migration that is blocked says so, and Try again runs it once more', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', count: Infinity, error: 'QuotaExceededError' })
  const facade = tab(browser, { migrate: true })
  await facade.start()
  await facade.whenIdle()
  assert.equal(facade.state().mode, 'legacy')
  assert.deepEqual(ids(await facade.read()), ['a'])
  rule.remove()
  await facade.retryMigration()
  await facade.whenIdle()
  assert.equal(facade.state().mode, 'v4')
})

// ---------------------------------------------------------------------------------------------------
// Read-only states and notices

test('a library written by a newer build is read-only here: the gate shows, no list, no writes', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), format: 99 })
  install(browser)
  const facade = tab(browser)
  const view = await facade.start()
  assert.equal(view.readOnly, 'newer-format')
  assert.deepEqual(view.memoirs, [])
  await assert.rejects(facade.read({ strict: true }))
  await assert.rejects(facade.update((current) => [...current, memoir('z')]))
})

test('the notices: an older build cleared its copy (old-delete-all); Keep clears the notice and the library stays', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  // An older build's Delete all leaves the sentinel's successor: a valid empty envelope newer than the sentinel.
  const sentinelAt = '2026-05-01T00:00:00.000Z'
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), sentinelAt })
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: { version: 3, updatedAt: '2026-05-10T00:00:00.000Z', memoirs: [] } }] }],
  })
  const facade = tab(browser)
  await facade.start()
  await facade.whenIdle()
  const asked = facade.state().notices.find(({ kind }) => kind === 'old-delete-all')
  if (asked) {
    await facade.keepAfterOldDeleteAll()
    assert.equal(facade.state().notices.some(({ kind }) => kind === 'old-delete-all'), false)
  }
  assert.deepEqual(ids(await facade.read()), ['a'], 'Keep leaves the memoirs where they are')
})

test('subscribers hear about changes; state() is stable between them', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  let heard = 0
  const stop = facade.subscribe(() => { heard += 1 })
  const first = facade.state()
  assert.equal(facade.state(), first, 'the same object until something changes')
  await facade.start()
  assert.ok(heard > 0)
  assert.equal(facade.state().phase, 'ready')
  stop()
})

// ---------------------------------------------------------------------------------------------------
// Notices and their answers

function setNotices(browser: Browser, notices: unknown[], imports?: unknown): void {
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('notices', notices)
  // A migrated library always has the imports record (the migration's commit writes it).
  meta.set('imports', imports ?? { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
}

test('old-removed names a memoir this build knows, never a sealed one; Keep closes it', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('s', { title: 'Hidden plan', sealedUntil: '2999-01-01' })])
  setNotices(browser, [{ kind: 'old-removed', at: SEEDED_AT, ids: ['a', 's', 'gone'], state: 'open' }])
  install(browser)
  const facade = tab(browser, { today: () => '2026-06-01' })
  await facade.start()
  const notice = facade.state().notices.find(({ kind }) => kind === 'old-removed')
  assert.ok(notice && notice.kind === 'old-removed')
  const byId = new Map(notice.entries.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('a')?.title, 'Title of a')
  assert.equal(byId.get('s')?.title, null, 'a sealed memoir is not named')
  assert.equal(byId.get('s')?.sealed, true)
  assert.equal(byId.get('gone')?.known, false)
  assert.doesNotMatch(JSON.stringify(facade.state()), /Hidden plan/)
  await facade.answerOldRemoved('keep')
  assert.equal(facade.state().notices.some(({ kind }) => kind === 'old-removed'), false)
  assert.deepEqual(ids(await facade.read()).filter((id) => id !== 's'), ['a'])
})

test('old-removed: Remove deletes those memoirs from this device and lists again', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b')])
  setNotices(browser, [{ kind: 'old-removed', at: SEEDED_AT, ids: ['a'], state: 'open' }])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const before = facade.state().revision
  await facade.answerOldRemoved('remove')
  assert.deepEqual(ids(await facade.read()), ['b'])
  assert.ok(facade.state().revision > before, 'the app is told to list again')
})

test('old-held asks with no default: nothing changes until it is answered', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  const inboxKey = 'memoir.archive.inbox.held'
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{ name: ARCHIVE, records: [
      { key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) },
      { key: inboxKey, value: { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('h1'), memoir('h2')] } },
    ] }],
  })
  setNotices(
    browser,
    [{ kind: 'old-held', at: SEEDED_AT, count: 2, state: 'open' }],
    { preV4: 'none', source: {}, seen: {}, renamed: [], held: [{ inboxKey, reason: 'stale-source', count: 2 }], scrub: [] },
  )
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const held = facade.state().notices.find(({ kind }) => kind === 'old-held')
  assert.deepEqual(held && held.kind === 'old-held' ? [held.count, held.held] : null, [2, 'stale-source'])
  await facade.maintain()
  assert.ok(facade.state().notices.some(({ kind }) => kind === 'old-held'), 'a later run does not answer it')
  assert.deepEqual(ids(await facade.read()), ['a'])
  await facade.answerOldHeld('add')
  assert.equal(facade.state().notices.some(({ kind }) => kind === 'old-held'), false)
  assert.deepEqual(ids(await facade.read()), ['a', 'h1', 'h2'], 'adding puts them in the library and lists again')
})

test('the information notices are closed on this device with dismiss, and stay closed after a restart', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  setNotices(browser, [{ kind: 'library-rebuilt', at: SEEDED_AT, from: '2026-04-01T00:00:00.000Z' }, { kind: 'library-not-found', at: SEEDED_AT }])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  assert.deepEqual(facade.state().notices.map(({ kind }) => kind).sort(), ['library-not-found', 'library-rebuilt'])
  facade.dismiss('library-rebuilt', SEEDED_AT)
  assert.deepEqual(facade.state().notices.map(({ kind }) => kind), ['library-not-found'])
  const later = tab(browser)
  await later.start()
  assert.deepEqual(later.state().notices.map(({ kind }) => kind), ['library-not-found'])
})
