// Phase 5a (docs/19, 4.1, 5.4): the facade chooses between the old record and the new library, on every launch and
// every operation. Pages here are facades over one fake browser; a second page on the same browser is a second tab.
import assert from 'node:assert/strict'
import test, { afterEach, mock } from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import { installFakeNavigator } from '../test-support/fake-navigator.ts'
import { ImportsAnswerSkippedError } from './library-imports.ts'
import { createLibraryFacade, getLibraryFacade, GATE_DAYS, MIGRATE, type FacadeOptions, type LibraryFacade } from './library-facade.ts'
import { buildSentinel, isSentinel } from './library-clear.ts'
import { runLibraryBackup, runLibraryRestore, sealedClashKind } from './backup-flow.ts'
import { runLibraryBackup as runLibraryBackupBefore5b, runLibraryRestore as runLibraryRestoreBefore5b } from './old-builds/pre5b/backup-flow.ts'
import { describeNoticeRefusal, describeStorageRefusal } from './library-facade-copy.ts'
import { createLibrary, LibraryNotAuthoritativeError, LibraryRecordError, mergeProgressOf } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  createLibraryStore,
  LibraryClearPendingError,
  LIBRARY_DB_NAME,
  LIBRARY_PENDING_CLEAR_KEY,
  STORE_ASSETS,
  STORE_META,
  STORE_MEMOIRS,
} from './library-store.ts'
import type { LibraryMeta } from './library-store.ts'
import { clearArchiveStorage as storageClear, readArchiveWithReport as storageRead, updateArchive as storageUpdate } from './storage.ts'
import {
  LAST_BACKUP_ATTEMPT_STORAGE_KEY,
  LAST_BACKUP_STORAGE_KEY,
  checkRoomForSave,
  ensureReminderSince,
  planStorageUi,
  readSpaceStatus,
  writeLastBackupAt,
  writeLastBackupAttemptAt,
  type StorageManagerLike,
} from './storage-health.ts'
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

/** A memoir whose photos are real base64, so that a backup can pack them. */
function packable(id: string, extra: Partial<Memoir> = {}): Memoir {
  const base = memoir(id, extra)
  return { ...base, assets: base.assets.map((asset, index) => ({ ...asset, dataUrl: `data:image/jpeg;base64,${Buffer.from(`${id}-photo-${index}`).toString('base64')}` })) }
}

/** A memoir the way an older or newer build may have stored it: fields this build does not know, at every level. */
function withUnknownFields(id: string): Memoir {
  const base = packable(id)
  return {
    ...base,
    futureTop: { keep: id },
    sections: base.sections.map((section) => ({ ...section, futureSection: `${id}-section` })),
    assets: base.assets.map((asset) => ({ ...asset, futureAsset: true })),
  } as unknown as Memoir
}

/**
 * One Release A session on a fresh browser, through plain `storage.ts` or through the facade with the switch off: the launch
 * read, an edit, a restore-style replace, Delete all. Returns every database and the localStorage after each step, and the Web Lock
 * requests, so the two can be compared byte for byte. The caller fixes the clock.
 */
async function releaseARun(kind: 'plain' | 'facade') {
  const browser = createFakeBrowser({
    localStorage: { 'memoir.archive.v2': JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', memoirs: [packable('ls'), withUnknownFields('a'), withUnknownFields('b')] }) },
  })
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{
      name: ARCHIVE,
      records: [{
        key: LIVE,
        value: { version: 3, updatedAt: SEEDED_AT, futureEnvelope: { n: 1 }, memoirs: [withUnknownFields('a'), withUnknownFields('b')] },
      }],
    }],
  })
  const locks: string[] = []
  const recorder = {
    request: (...args: unknown[]) => {
      locks.push(String(args[0]))
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
  restores.push(installFakeNavigator(Object.create(browser.navigator, { locks: { value: recorder } })))
  const steps: unknown[] = []
  const snap = (memoirs: Memoir[], extra: unknown = null) => steps.push({ memoirs, extra, idb: browser.idb.snapshot(), local: [...browser.localStorage.data.entries()] })
  const edit = (current: Memoir[]) => current.map((one) => (one.id === 'a' ? { ...one, title: 'Edited', updatedAt: '2026-06-01T10:00:00.000Z' } : one))
  const replace = (current: Memoir[]) => [...current.filter((one) => one.id !== 'b'), { ...withUnknownFields('b'), title: 'Restored', updatedAt: '2001-01-01T00:00:00.000Z' }]
  const drop = (current: Memoir[]) => current.filter((one) => one.id !== 'ls')
  const delivered: string[] = []
  const deliver = async (name: string, content: Uint8Array) => {
    delivered.push(`${name}:${Buffer.from(content).toString('base64')}`)
    return 'download' as const
  }
  const backupSteps = { now: new Date('2026-06-01T10:00:00.000Z'), deliver, recordBackup: (at: Date) => writeLastBackupAt(at) }
  const firstFile = () => new Blob([Buffer.from(delivered[0].slice(delivered[0].indexOf(':') + 1), 'base64')])

  if (kind === 'plain') {
    // The build before 5b: the old reads and writes, called directly, and the flows of that build (`old-builds/pre5b`, vendored from 31685f4)
    // given them, so that a change to the flows or to `createLibraryBackup` the facade side shares shows as a difference.
    snap((await storageRead({ migrateLegacy: true })).memoirs)
    const first = await runLibraryBackupBefore5b({ ...backupSteps, readArchive: () => storageRead({ strict: true }) })
    snap([], { first, delivered: [...delivered] })
    snap((await storageUpdate(edit)).memoirs)
    snap((await storageUpdate(replace, undefined, { derivedFrom: 'replace' })).memoirs)
    snap((await storageUpdate(drop)).memoirs)
    const restored = await runLibraryRestoreBefore5b({
      file: firstFile(),
      update: (transform) => storageUpdate(transform, undefined, { derivedFrom: 'replace' }).then((report) => report.memoirs),
    })
    snap([], restored)
    // A backup is never made from the localStorage fallback when the old database cannot be read: it is the person's older copy.
    const rule = browser.idb.failOn((info) => (info.db === CLIENT ? 'UnknownError' : null))
    const refused = await runLibraryBackupBefore5b({ ...backupSteps, readArchive: () => storageRead({ strict: true }) })
    rule.remove()
    snap([], { refused, delivered: [...delivered] })
    await storageClear()
    snap([])
  } else {
    // The page's own facade, with nothing injected: what the app runs.
    const facade = getLibraryFacade()
    snap((await facade.start()).memoirs)
    const first = await runLibraryBackup(backupSteps)
    snap([], { first, delivered: [...delivered] })
    snap((await facade.update(edit)).memoirs)
    snap((await facade.update(replace, undefined, { derivedFrom: 'replace' })).memoirs)
    snap((await facade.update(drop)).memoirs)
    const restored = await runLibraryRestore({
      file: firstFile(),
      restore: (incoming, legacy, signal) => facade.restore(incoming, legacy, signal),
    })
    snap([], restored)
    const rule = browser.idb.failOn((info) => (info.db === CLIENT ? 'UnknownError' : null))
    const refused = await runLibraryBackup(backupSteps)
    rule.remove()
    snap([], { refused, delivered: [...delivered] })
    await facade.deleteAll()
    snap([])
  }
  const databases = browser.idb.databaseNames()
  delete (globalThis as unknown as { window?: unknown }).window
  restores.pop()?.()
  return { steps, locks, databases }
}

// ---------------------------------------------------------------------------------------------------
// The switch, and Release A

test('the migration switch is off in this build', () => {
  assert.equal(MIGRATE, false)
})

test('switch off, no library: the old layout works exactly as storage.ts does (every byte, every lock), and memoir.library is never created', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-01T10:00:00.000Z') })
  try {
    const plain = await releaseARun('plain')
    const viaFacade = await releaseARun('facade')
    assert.equal(viaFacade.steps.length, plain.steps.length)
    for (const [index, step] of plain.steps.entries()) assert.deepEqual(viaFacade.steps[index], step, `step ${index}`)
    assert.deepEqual(viaFacade.locks, plain.locks, 'the same Web Lock requests, in the same order')
    assert.ok(plain.locks.length >= 4, 'every operation takes the lock')
    assert.deepEqual(viaFacade.databases, plain.databases)
    assert.deepEqual(viaFacade.databases, [CLIENT], 'no new database')

    // The run is not trivially equal: the localStorage fallback was imported, an edit kept what this build does not know, and a restore-style
    // replace wrote the memoir as it is.
    const afterRead = JSON.stringify(plain.steps[0])
    assert.match(afterRead, /Title of ls/, 'the newer localStorage copy was imported by the launch read')
    const afterEdit = JSON.stringify(plain.steps[2])
    assert.match(afterEdit, /futureTop/, 'an edit keeps fields it does not know')
    assert.match(afterEdit, /futureSection/)
    assert.match(afterEdit, /futureAsset/)
    assert.match(afterEdit, /Edited/)
    assert.match(JSON.stringify(plain.steps[3]), /Restored/)
    // Backup and restore are part of the run, and they did something: three memoirs in the file (the unknown fields of a stored memoir
    // are not in a backup), and the restore of that file brought back the one that was dropped, replaced the one that was older, and left the rest.
    const backed = plain.steps[1] as { extra: { first: { ok: boolean; savedCount: number; recordedAt: string }; delivered: string[] } }
    assert.deepEqual([backed.extra.first.ok, backed.extra.first.savedCount], [true, 3])
    assert.equal(backed.extra.delivered.length, 1)
    assert.match(JSON.stringify(plain.steps[1]), /memoir\.last-backup\.v1/, 'the time of the backup was kept')
    const restored = plain.steps[5] as { extra: { ok: boolean; added: number; updated: number; unchanged: number; wrote: boolean } }
    assert.deepEqual([restored.extra.ok, restored.extra.added, restored.extra.updated, restored.extra.unchanged, restored.extra.wrote], [true, 1, 1, 1, true])
    // The memoir the restore wrote over (b, which carried fields this build does not know) is the backup's copy as it is: the file has
    // no unknown fields, and none are carried over from the memoir it replaced (the restore is a replace, P1a).
    assert.match(JSON.stringify(plain.steps[4]), /"keep":"b"/, 'before the restore b had its unknown fields')
    assert.doesNotMatch(JSON.stringify(plain.steps[5]), /"keep":"b"/, 'after it, the backup copy only')
    // A database that cannot be read is no reason to back up the older localStorage copy: nothing is made, nothing recorded.
    const refused = plain.steps[6] as { extra: { refused: { ok: boolean; error?: string }; delivered: string[] } }
    assert.deepEqual(refused.extra.refused, { ok: false, error: "Couldn't read your library. Try again." })
    assert.equal(refused.extra.delivered.length, 1, 'no second file')
  } finally {
    mock.timers.reset()
  }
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

/** The real order of a launch: the steps the facade reports and every open of a database, in one list. */
function orderOf(browser: Browser, options: FacadeOptions = {}) {
  const log: string[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (name: string, version?: number) => {
      log.push(`open:${name}`)
      return real.open(name, version)
    },
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
    databases: () => real.databases(),
  } as unknown as IDBFactory
  const facade = tab(browser, { indexedDB: factory, trace: (step) => log.push(step), ...options })
  return { facade, log }
}

test('on every launch clear.open() finishes before the old layout is read, the migration runs, or the imports run (not authoritative)', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')], { authoritative: false })
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  const { facade, log } = orderOf(browser, { migrate: true })
  await facade.start()
  await facade.whenIdle()
  const at = (step: string) => log.indexOf(step)
  assert.ok(at('clear.open') >= 0 && at('clear.opened') > at('clear.open'), log.join(','))
  assert.ok(at('old-read') > at('clear.opened'), `the old layout is read after clear.open: ${log.join(',')}`)
  assert.ok(at('migrate') > at('clear.opened'), `the migration runs after clear.open: ${log.join(',')}`)
  assert.ok(at('migrate') > at('old-read'), 'and after the first view')
  // Nothing of memoir.client is opened before clear.open() has begun (its own opens are inside it).
  const clientOpen = log.indexOf(`open:${CLIENT}`)
  assert.ok(clientOpen > at('clear.open'), `memoir.client is not opened before clear.open(): ${log.join(',')}`)
})

test('on every launch clear.open() finishes before the imports run (authoritative), and nothing reads the old layout', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const { facade, log } = orderOf(browser)
  await facade.start()
  await facade.whenIdle()
  const at = (step: string) => log.indexOf(step)
  assert.ok(at('clear.opened') > at('clear.open') && at('clear.open') >= 0, log.join(','))
  assert.ok(at('imports.run') > at('clear.opened'), `the imports run after clear.open: ${log.join(',')}`)
  assert.equal(at('old-read'), -1, 'an authoritative library never reads the old layout')
  assert.equal(at('migrate'), -1)
  assert.ok(log.indexOf(`open:${CLIENT}`) > at('clear.open'), log.join(','))
})

test('maintain() on an authoritative library runs the imports, never the old layout first', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const { facade, log } = orderOf(browser)
  await facade.start()
  const before = log.length
  await facade.maintain()
  assert.ok(log.slice(before).includes('imports.run'))
  assert.equal(log.slice(before).includes('old-read'), false)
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

test('a write that fails part way carries mergeProgress, and running the same restore again finishes it', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const restore = (current: Memoir[]) => {
    const have = new Set(current.map(({ id }) => id))
    const missing = [memoir('b'), memoir('c')].filter(({ id }) => !have.has(id))
    return missing.length > 0 ? [...current, ...missing] : current
  }
  // The first memoir's write commits; the second and every later one fail.
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, count: Infinity, error: 'QuotaExceededError' })
  let thrown: unknown
  try {
    await facade.update(restore)
  } catch (error) {
    thrown = error
  }
  rule.remove()
  assert.ok(thrown, 'the write failed')
  const progress = mergeProgressOf(thrown)
  assert.ok(progress, 'the error says how far it got')
  assert.equal(progress.added, 1)
  assert.equal(progress.updated, 0)
  assert.deepEqual(ids(await facade.read()), ['a', 'b'], 'what was written stays')
  // The same restore, again, finishes the rest.
  const view = await facade.update(restore)
  assert.deepEqual(ids(view), ['a', 'b', 'c'])
})

test('a write that fails before anything was written carries no progress', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', count: Infinity, error: 'QuotaExceededError' })
  await assert.rejects(facade.update((current) => [...current, memoir('b')]), (error: unknown) => mergeProgressOf(error) === null)
  rule.remove()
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
  // An older build's Delete all: `memoir.client` exists, its store is empty, and the library had written a sentinel there.
  const sentinelAt = '2026-05-01T00:00:00.000Z'
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), sentinelAt })
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{ name: ARCHIVE, records: [] }],
  })
  const facade = tab(browser)
  await facade.start()
  await facade.whenIdle()
  const asked = facade.state().notices.find(({ kind }) => kind === 'old-delete-all')
  assert.ok(asked, 'an older build cleared its copy: the question is asked')
  await facade.keepAfterOldDeleteAll()
  assert.equal(facade.state().notices.some(({ kind }) => kind === 'old-delete-all'), false)
  assert.deepEqual(ids(await facade.read()), ['a'], 'Keep leaves the memoirs where they are')
})

test('the answers to a notice, tapped while a Delete all is pending (another tab began one): refused in words, the gate shows, Try again finishes it', async () => {
  // Seed 24092 of the migration fuzz: an older build's Delete all raised the notice, then a new Delete all stopped after its first commit.
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const sentinelAt = '2026-05-01T00:00:00.000Z'
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), sentinelAt })
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [] }] })
  const facade = tab(browser)
  await facade.start()
  await facade.whenIdle()
  assert.ok(facade.state().notices.some(({ kind }) => kind === 'old-delete-all'), 'the question is asked')
  assert.equal(facade.state().clear, null)

  // The other tab's Delete all: its intent is in, nothing else has happened yet.
  meta.set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T10:00:00.000Z', mode: 'authoritative' })
  const answers = {
    keep: () => facade.keepAfterOldDeleteAll(),
    'held-remove': () => facade.answerOldHeld('remove'),
    'removed-remove': () => facade.answerOldRemoved('remove'),
  }
  for (const [name, answer] of Object.entries(answers)) {
    const error = await answer().then(() => null, (thrown: unknown) => thrown)
    assert.ok(error instanceof LibraryClearPendingError, `${name}: ${String(error)}`)
    const words = describeNoticeRefusal(error) ?? ''
    assert.match(words, /Delete all hasn't finished/, name)
    assert.match(words, /can't be answered yet/, name)
    assert.equal(facade.state().clear?.kind, 'unfinished', `${name}: the person is shown "Delete all not finished" with Try again`)
  }
  assert.equal(browser.idb.view(CLIENT, ARCHIVE).get(LIVE), undefined, 'no sentinel was put over the old record')

  // Try again replays the Delete all: it finishes, and the question is gone with everything else.
  const done = await facade.retryClear()
  assert.equal(done.clearPending, undefined)
  assert.equal(facade.state().clear, null)
  assert.deepEqual(ids(done), [])
  assert.equal(facade.state().notices.some(({ kind }) => kind === 'old-delete-all'), false)
})

test('the answers to a notice are refused in words for every reason the imports skip them (not swallowed), and "already answered" is silent', async () => {
  const meta = (browser: Browser) => browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  const started = async (prepare?: (browser: Browser) => void) => {
    const browser = createFakeBrowser()
    await seedV4(browser, [memoir('a')])
    // A migrated library has its import bookkeeping (a seeded one has none, which the imports call damage).
    meta(browser).set('imports', { preV4: 'done', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
    prepare?.(browser)
    install(browser)
    const facade = tab(browser)
    await facade.start()
    await facade.whenIdle()
    return { browser, facade }
  }
  const refusal = async (facade: LibraryFacade) => {
    const errors: unknown[] = []
    for (const answer of [() => facade.answerOldHeld('remove'), () => facade.answerOldRemoved('keep')]) errors.push(await answer().then(() => null, (thrown: unknown) => thrown))
    return errors
  }

  // Nothing to answer: the person already did, in another window. Silent.
  const idle = await started()
  assert.deepEqual(await refusal(idle.facade), [null, null])

  // A library that is no longer the person's copy (another tab recreated it), one it cannot read, one made by a newer build, damaged bookkeeping.
  const cases: Array<[string, (browser: Browser) => void, RegExp | null, ImportsAnswerSkippedError['reason']]> = [
    ['not-authoritative', (browser) => meta(browser).set('library', { ...(meta(browser).get('library') as LibraryMeta), authoritative: false }), /still tidying/, 'not-authoritative'],
    ['damaged', (browser) => meta(browser).delete('imports'), /part of its own notes/, 'damaged'],
    ['newer-format', (browser) => meta(browser).set('library', { ...(meta(browser).get('library') as LibraryMeta), format: 99 }), /newer Memoir/, 'newer-format'],
    ['unreadable-meta', (browser) => meta(browser).set('library', 'junk'), /safely/, 'unreadable-meta'],
    ['old-clear-pending', (browser) => browser.localStorage.data.set('memoir.archive.pending-clear', 'v1:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a11'), /older version of Memoir has a Delete all waiting/, 'old-clear-pending'],
  ]
  for (const [name, change, words, reason] of cases) {
    const { browser, facade } = await started()
    change(browser)
    for (const error of await refusal(facade)) {
      assert.ok(error instanceof ImportsAnswerSkippedError, `${name}: ${String(error)}`)
      assert.equal(error.reason, reason, name)
      assert.match(describeNoticeRefusal(error) ?? '', words as RegExp, name)
    }
    if (name === 'newer-format' || name === 'unreadable-meta') assert.equal(facade.state().readOnly, name, `${name}: the gate shows`)
  }
  // And the reasons that mean "try again": the caller's own generic line says so.
  for (const reason of ['superseded', 'sentinel-changed', 'cleared-meanwhile'] as const) assert.equal(describeNoticeRefusal(new ImportsAnswerSkippedError(reason)), null, reason)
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

// ---------------------------------------------------------------------------------------------------
// A read or a write on the old layout looks at the layout again inside the lock (review, MAJOR 1)

/** Runs `onCopying` the first time the migration reports it is copying, which is while it holds the library lock. */
function whenCopying(facade: LibraryFacade, onCopying: () => void): void {
  let fired = false
  facade.subscribe(() => {
    const migration = facade.state().migration
    if (fired || migration.state !== 'running' || migration.phase !== 'copying') return
    fired = true
    onCopying()
  })
}

test('a read that waits behind the migration returns the migrated library, strict or not, in this tab and in another', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a'), memoir('b')], { w: 'p1a' })
  install(browser)
  const second = tab(browser)
  await second.start()
  assert.equal(second.state().mode, 'legacy')
  const revision = second.state().revision

  const first = tab(browser, { migrate: true, batchMemoirs: 1 })
  const reads: Array<Promise<{ name: string; ids: string[]; mode: string }>> = []
  const read = (name: string, who: LibraryFacade, options: { strict?: boolean }) => {
    reads.push(who.read(options).then((view) => ({ name, ids: ids(view), mode: view.mode })))
  }
  whenCopying(first, () => {
    read('same tab, plain', first, {})
    read('same tab, strict', first, { strict: true })
    read('other tab, plain', second, {})
    read('other tab, strict', second, { strict: true })
  })
  await first.start()
  await first.whenIdle()
  assert.equal(first.state().mode, 'v4')
  const results = await Promise.all(reads)
  assert.equal(results.length, 4, 'the reads were made while the migration was copying')
  for (const result of results) {
    assert.deepEqual(result.ids, ['a', 'b'], `${result.name}: the library, not the sentinel's notice memoir`)
    assert.equal(result.mode, 'v4', result.name)
  }
  assert.equal(second.state().mode, 'v4')
  assert.ok(second.state().revision > revision, 'the other tab is told to list again')
})

test('a launch read that waits for the lock reads the library another tab committed meanwhile, and writes nothing on the old layout', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a'), memoir('b')], { w: 'p1a' })
  install(browser)
  let commit: (() => Promise<void>) | null = async () => {
    const other = tab(browser, { migrate: true })
    await other.start()
    await other.whenIdle()
    assert.equal(other.state().mode, 'v4')
  }
  // The first request for the lock is the launch read's: another tab commits just before it is granted.
  const locks = {
    request: async (...args: unknown[]) => {
      const run = commit
      commit = null
      if (run) await run()
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  const late = tab(browser, { locks })
  const view = await late.start()
  assert.equal(view.mode, 'v4')
  assert.deepEqual(ids(view), ['a', 'b'])
  assert.equal(late.state().mode, 'v4')
  assert.ok(isSentinel(browser.idb.view(CLIENT, ARCHIVE).get(LIVE)), 'the old record still holds only the sentinel')
})

test('a launch read with the localStorage fallback does not write the old layout after another tab committed', async () => {
  const browser = createFakeBrowser({
    localStorage: { 'memoir.archive.v2': JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r1', memoirs: [memoir('ls')] }) },
  })
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  let commit: (() => Promise<void>) | null = async () => {
    const other = tab(browser, { migrate: true })
    await other.start()
    await other.whenIdle()
  }
  const locks = {
    request: async (...args: unknown[]) => {
      const run = commit
      commit = null
      if (run) await run()
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  const late = tab(browser, { locks })
  const view = await late.start()
  assert.equal(view.mode, 'v4')
  assert.ok(ids(view).length > 0, 'the library is read')
  assert.ok(isSentinel(browser.idb.view(CLIENT, ARCHIVE).get(LIVE)), 'the fallback import did not overwrite the sentinel')
})

test('a save on the old layout that waited behind the commit goes to the library', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  const second = tab(browser)
  await second.start()
  const first = tab(browser, { migrate: true, batchMemoirs: 1 })
  let saved: Promise<unknown> | null = null
  whenCopying(first, () => {
    saved = second.update((current) => [...current, memoir('z')])
  })
  await first.start()
  await first.whenIdle()
  await saved
  assert.deepEqual(ids(await first.read()), ['a', 'z'])
  assert.equal(second.state().mode, 'v4')
})

// ---------------------------------------------------------------------------------------------------
// The sealed ids of the shim on v4 (review, MAJOR 5)

test('on v4 a restore never puts a plain copy over an unreadable sealed memoir, and the unreadable plain one is refused in words', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('ok'), memoir('s1', { sealedUntil: '2999-01-01', title: 'Hidden plan' }), memoir('u1', { title: 'Visible title' })])
  // The sealed memoir loses a photo and the plain one is damaged: neither can be shown, and neither may be written over.
  const assets = browser.idb.view(LIBRARY_DB_NAME, STORE_ASSETS)
  for (const key of assets.keys()) {
    const [owner] = Array.isArray(key) ? key : [String(key)]
    if (owner === 's1') assets.delete(key)
  }
  // The plain one's record is damaged in itself (what a save is refused over).
  const stored = browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const damaged = stored.get('u1') as { body: Record<string, unknown> }
  stored.set('u1', { ...damaged, body: { ...damaged.body, tone: 'not-a-tone' } })
  install(browser)
  const facade = tab(browser, { today: () => '2026-06-01' })
  await facade.start()
  const records = browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const before = JSON.stringify([records.get('s1'), records.get('u1')])

  let seen: ReadonlySet<string> | null = null
  const unreadable: string[] = []
  const restore = (current: Memoir[], context?: { sealedIds: ReadonlySet<string> }) => {
    seen = context?.sealedIds ?? null
    const incoming = [memoir('s1', { title: 'Plain copy' }), memoir('new')]
    const landing = incoming.filter((one) => {
      const clash = sealedClashKind(one, current, context, true)
      if (clash) unreadable.push(`${one.id}:${clash}`)
      return clash === null
    })
    return [...current, ...landing]
  }
  const view = await facade.update(restore)
  assert.deepEqual([...(seen ?? [])], ['s1'], 'the sealed one is known by id, the plain one with a title is not')
  assert.deepEqual(unreadable, ['s1:hidden'], 'the plain copy of the sealed memoir is left out')
  assert.deepEqual(ids(view).filter((id) => id === 'new' || id === 's1'), ['new'])
  assert.equal(JSON.stringify([records.get('s1'), records.get('u1')]), before, 'neither stored record was touched')

  // A copy of the unreadable plain one is refused, in words that are not about storage space, and the stored record stays.
  const error = await facade.update((current) => [...current, memoir('u1', { title: 'Plain copy' })]).then(() => null, (thrown: unknown) => thrown)
  assert.ok(error instanceof LibraryRecordError, String(error))
  const words = describeStorageRefusal(error)
  assert.ok(words && !/out of storage/i.test(words) && /can't be read/.test(words), words ?? '')
  assert.equal(JSON.stringify([records.get('s1'), records.get('u1')]), before)
})

// ---------------------------------------------------------------------------------------------------
// The device gate is looked at before the first read (review, MINOR 1)

test('the gate sees a recent stamp-less localStorage envelope before the launch read imports it and removes the key', async () => {
  const recent = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  const browser = createFakeBrowser({
    localStorage: { 'memoir.archive.v2': JSON.stringify({ version: 2, updatedAt: recent, fallbackRevision: 'r1', memoirs: [memoir('ls')] }) },
  })
  defineOldRecord(browser, [memoir('a')], { w: 'p1a', updatedAt: '2026-01-01T00:00:00.000Z' })
  install(browser)
  const facade = tab(browser, { migrate: true })
  const view = await facade.start()
  await facade.whenIdle()
  assert.ok(ids(view).includes('ls'), 'the read took the newer copy in')
  assert.equal(browser.localStorage.data.has('memoir.archive.v2'), false, 'and removed the key: the evidence is gone from storage')
  assert.equal(facade.state().migration.state, 'held-back', 'but the gate had seen it')
  assert.equal(facade.state().mode, 'legacy')
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
})

// ---------------------------------------------------------------------------------------------------
// Looking for the library never creates it, and an empty one is none (review, MINOR 2)

test('an empty memoir.library with no meta store is no library: Release A neither uses nor completes it', async () => {
  const browser = createFakeBrowser()
  browser.idb.defineDatabase({ name: LIBRARY_DB_NAME, version: 1, stores: [] })
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  const before = JSON.stringify(browser.idb.snapshot().databases.find((db) => db.name === LIBRARY_DB_NAME))
  const { facade, log } = orderOf(browser)
  const view = await facade.start()
  assert.equal(view.mode, 'legacy')
  assert.deepEqual(ids(view), ['a'])
  assert.equal(log.includes('clear.open'), false, 'the Release A skip held: nothing opened the library for writing')
  assert.equal(JSON.stringify(browser.idb.snapshot().databases.find((db) => db.name === LIBRARY_DB_NAME)), before, 'the empty database is as it was')
})

test('where the engine cannot list its databases the look still creates nothing, and where it can the library is not even opened', async () => {
  for (const listing of [true, false]) {
    const browser = createFakeBrowser()
    defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
    install(browser)
    const real = browser.idb.indexedDB
    const opened: string[] = []
    const factory = {
      open: (name: string, version?: number) => {
        opened.push(name)
        return real.open(name, version)
      },
      deleteDatabase: (name: string) => real.deleteDatabase(name),
      cmp: (left: unknown, right: unknown) => real.cmp(left, right),
      ...(listing ? { databases: () => real.databases() } : {}),
    } as unknown as IDBFactory
    const facade = tab(browser, { indexedDB: factory })
    await facade.start()
    await facade.update((current) => [...current, memoir('z')])
    assert.deepEqual(browser.idb.databaseNames(), [CLIENT], `listing ${listing}: no new database`)
    assert.equal(opened.includes(LIBRARY_DB_NAME), !listing, `listing ${listing}`)
    delete (globalThis as unknown as { window?: unknown }).window
    restores.pop()?.()
  }
})

// ---------------------------------------------------------------------------------------------------
// Delete all decides the layout inside the lock (review, MINOR 3)

test('Delete all clears the library too when another tab created and committed it between the look and the lock', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a'), memoir('b')], { w: 'p1a' })
  install(browser)
  let commit: (() => Promise<void>) | null = null
  const locks = {
    request: async (...args: unknown[]) => {
      const run = commit
      commit = null
      if (run) await run()
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  const facade = tab(browser, { locks })
  await facade.start()
  assert.equal(browser.idb.databaseNames().includes(LIBRARY_DB_NAME), false)
  commit = async () => {
    const other = tab(browser, { migrate: true })
    await other.start()
    await other.whenIdle()
    assert.equal(other.state().mode, 'v4')
  }
  await facade.deleteAll()
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0, 'nothing of the library survives')
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_ASSETS).size, 0)
  assert.deepEqual(ids(await facade.read()), [])
  assert.equal(facade.state().mode, 'v4')
})

// ---------------------------------------------------------------------------------------------------
// "Try again soon" (review, MINOR 5)

test('sentinel-changed says nothing and the imports run once more a moment later', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) }] }] })
  browser.idb.view(LIBRARY_DB_NAME, STORE_META).set('imports', { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
  browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r9', memoirs: [memoir('ls')] }))
  install(browser)
  const real = browser.localStorage
  let fired = false
  const trap = new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown
      if (property !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (key: string) => {
        const text = target.getItem(key)
        if (key === 'memoir.archive.v2' && text !== null && !fired) {
          fired = true
          // An older build saves: the sentinel is replaced by its own record.
          browser.idb.view(CLIENT, ARCHIVE).set(LIVE, { version: 3, updatedAt: '2026-05-25T00:00:00.000Z', memoirs: [memoir('older')] })
        }
        return text
      }
    },
  }) as unknown as Storage
  const facade = tab(browser, { localStorage: trap, retryAfterMs: 10 })
  await facade.start()
  await facade.whenIdle()
  assert.equal(fired, true, 'the older build wrote in the middle of the first run')
  assert.deepEqual(facade.state().notices, [])
  assert.equal(facade.state().clear, null)
  assert.equal(facade.state().readOnly, null)
  for (let waited = 0; waited < 40 && !ids(await facade.read()).includes('older'); waited += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(ids(await facade.read()).includes('older'), 'the retry collected what the older build saved')
})

test('a Delete all that finishes in the middle of a run is not "Delete all not finished": the run says nothing and is made once more (cleared-meanwhile)', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) }] }] })
  browser.idb.view(LIBRARY_DB_NAME, STORE_META).set('imports', { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
  browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r9', memoirs: [memoir('ls')] }))
  install(browser)
  const real = browser.localStorage
  let fired = false
  const trap = new Proxy(real, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown
      if (property !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      return (key: string) => {
        const text = target.getItem(key)
        if (key === 'memoir.archive.v2' && text !== null && !fired) {
          fired = true
          // Another tab's Delete all finishes: a fresh sentinel, and the fallback it removed.
          browser.idb.view(CLIENT, ARCHIVE).set(LIVE, buildSentinel({ at: '2026-06-03T00:00:00.000Z', migrationId: 'm1' }))
          target.removeItem('memoir.archive.v2')
        }
        return text
      }
    },
  }) as unknown as Storage
  const runs: string[] = []
  const facade = tab(browser, { localStorage: trap, retryAfterMs: 10, trace: (step) => runs.push(step) })
  await facade.start()
  await facade.whenIdle()
  assert.equal(fired, true)
  assert.equal(facade.state().clear, null, 'no Delete all is pending, so no gate')
  assert.deepEqual(facade.state().notices, [])
  for (let waited = 0; waited < 40 && runs.filter((step) => step === 'imports.run').length < 2; waited += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(runs.filter((step) => step === 'imports.run').length >= 2, 'the imports were run once more')
  assert.equal(facade.state().clear, null)
})

// ---------------------------------------------------------------------------------------------------
// Review, round 3

test('an engine whose databases() leaves out an existing library does not hide it: the sentinel is the sign to look by opening', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b')])
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) }] }] })
  install(browser)
  const real = browser.idb.indexedDB
  const forgetful = {
    open: (name: string, version?: number) => real.open(name, version),
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
    databases: async () => (await real.databases()).filter((entry) => entry.name !== LIBRARY_DB_NAME),
  } as unknown as IDBFactory
  const facade = tab(browser, { indexedDB: forgetful })
  const view = await facade.start()
  assert.equal(view.mode, 'v4', 'not the sentinel\'s notice memoir')
  assert.deepEqual(ids(view), ['a', 'b'])
  await facade.update((current) => [...current, memoir('c')])
  assert.ok(isSentinel(browser.idb.view(CLIENT, ARCHIVE).get(LIVE)), 'nothing was saved into the old record')
  assert.deepEqual(ids(await facade.read()), ['a', 'b', 'c'])
})

test('a look at the library that never answers counts as not authoritative after peekTimeoutMs, so a legacy operation is not stalled', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [memoir('a')], { w: 'p1a' })
  install(browser)
  const real = browser.idb.indexedDB
  let hang = false
  const factory = {
    open: (name: string, version?: number) => (hang && name === LIBRARY_DB_NAME ? ({} as IDBOpenDBRequest) : real.open(name, version)),
    deleteDatabase: (name: string) => real.deleteDatabase(name),
    cmp: (left: unknown, right: unknown) => real.cmp(left, right),
  } as unknown as IDBFactory
  const facade = tab(browser, { indexedDB: factory, peekTimeoutMs: 20 })
  await facade.start()
  hang = true
  const view = await facade.read()
  assert.deepEqual(ids(view), ['a'])
  const saved = await facade.update((current) => [...current, memoir('z')])
  assert.deepEqual(ids(saved), ['a', 'z'])
  assert.equal(facade.state().mode, 'legacy')
})

test('restart, retryClear and deleteAll cancel the retry that sentinel-changed planned', async () => {
  for (const cancel of ['restart', 'retryClear', 'deleteAll'] as const) {
    const browser = createFakeBrowser()
    await seedV4(browser, [memoir('a')])
    browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) }] }] })
    browser.idb.view(LIBRARY_DB_NAME, STORE_META).set('imports', { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] })
    browser.localStorage.data.set('memoir.archive.v2', JSON.stringify({ version: 2, updatedAt: '2026-05-20T00:00:00.000Z', fallbackRevision: 'r9', memoirs: [memoir('ls')] }))
    install(browser)
    const real = browser.localStorage
    let fired = false
    const trap = new Proxy(real, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown
        if (property !== 'getItem') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
        return (key: string) => {
          const text = target.getItem(key)
          if (key === 'memoir.archive.v2' && text !== null && !fired) {
            fired = true
            browser.idb.view(CLIENT, ARCHIVE).set(LIVE, { version: 3, updatedAt: '2026-05-25T00:00:00.000Z', memoirs: [memoir('older')] })
          }
          return text
        }
      },
    }) as unknown as Storage
    const runs: string[] = []
    const facade = tab(browser, { localStorage: trap, retryAfterMs: 60, trace: (step) => { if (step === 'imports.run') runs.push(step) } })
    await facade.start()
    await facade.whenIdle()
    assert.equal(fired, true)
    const before = runs.length
    if (cancel === 'restart') await facade.restart()
    else if (cancel === 'retryClear') await facade.retryClear()
    else await facade.deleteAll()
    const after = runs.length
    await new Promise<void>((resolve) => setTimeout(resolve, 150))
    await facade.whenIdle()
    assert.equal(runs.length, after, `${cancel}: the planned retry did not run (${before} before, ${after} after the call)`)
    delete (globalThis as unknown as { window?: unknown }).window
    restores.pop()?.()
  }
})

// ---------------------------------------------------------------------------------------------------
// Release A and phase 5c (docs/19, 3.8, 3.12, 3.13): the room check, the reminder and the share-sheet note change nothing in storage

const MIB = 1024 * 1024

test('switch off, 5c: reading the room, checking a save and working out the reminder open no database and take no lock', async () => {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [packable('a'), packable('b')])
  const locks: string[] = []
  const recorder = {
    request: (...args: unknown[]) => {
      locks.push(String(args[0]))
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
  restores.push(installFakeNavigator(Object.create(browser.navigator, { locks: { value: recorder } })))
  const storage = browser.navigator.storage as StorageManagerLike
  const before = browser.idb.snapshot()
  const now = new Date('2026-09-01T12:00:00.000Z')

  // Room: a fit, and a "no" (advisory: nothing refuses a save on it) when the fake device has no room (the estimate is the only thing asked).
  browser.navigator.parts.storage.quota = 1000 * MIB
  browser.navigator.parts.storage.usageOffset = 100 * MIB
  assert.equal((await readSpaceStatus(50 * MIB, storage)).level, 'ok')
  assert.deepEqual(await checkRoomForSave(10 * MIB, storage), { ok: true })
  browser.navigator.parts.storage.usageOffset = 995 * MIB
  assert.equal((await readSpaceStatus(50 * MIB, storage)).level, 'red')
  assert.equal((await checkRoomForSave(10 * MIB, storage)).ok, false)
  // The reminder: the first sight is kept in localStorage, and the plan is a pure function of what it is given.
  assert.equal(ensureReminderSince(now, browser.localStorage as unknown as Storage), now.toISOString())
  const plan = planStorageUi({
    view: 'archive', archiveReady: true, saveProblem: false, memoirCount: 2, changedAt: '2026-08-30T00:00:00.000Z', lastBackupAt: null, lastAttemptAt: null,
    sinceAt: now.toISOString(), persistenceDenied: false, space: 'red', spaceSnooze: null, backupSnoozedAt: null, largeLibrary: false, now,
  })
  assert.equal(plan.bar, 'space-red')

  assert.deepEqual(browser.idb.snapshot(), before, 'not one byte of any database changed')
  assert.deepEqual(browser.idb.databaseNames(), [CLIENT], 'memoir.library was not created')
  assert.deepEqual(locks, [], 'no Web Lock was asked for')
  // Reading the old record afterwards works as before and still creates nothing.
  const facade = tab(browser)
  assert.deepEqual(ids(await facade.start()), ['a', 'b'])
  await facade.whenIdle()
  assert.deepEqual(browser.idb.databaseNames(), [CLIENT])
})

/** One Release A backup that goes to a phone's share sheet, through the flow of the build before 5c or through this build's. */
async function shareSheetRun(kind: 'plain' | 'facade') {
  const browser = createFakeBrowser()
  defineOldRecord(browser, [packable('a'), packable('b')])
  const locks: string[] = []
  const recorder = {
    request: (...args: unknown[]) => {
      locks.push(String(args[0]))
      return (browser.locks.request as (...a: unknown[]) => Promise<unknown>)(...args)
    },
  }
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
  restores.push(installFakeNavigator(Object.create(browser.navigator, { locks: { value: recorder } })))
  const steps = { now: new Date('2026-06-01T10:00:00.000Z'), deliver: async () => 'share-sheet' as const, recordBackup: (at: Date) => writeLastBackupAt(at) }
  let outcome: unknown
  if (kind === 'plain') {
    await storageRead({ migrateLegacy: true })
    outcome = await runLibraryBackupBefore5b({ ...steps, readArchive: () => storageRead({ strict: true }) })
  } else {
    await getLibraryFacade().start()
    outcome = await runLibraryBackup({ ...steps, recordAttempt: (at) => writeLastBackupAttemptAt(at) })
  }
  const result = { idb: browser.idb.snapshot(), locks, local: Object.fromEntries(browser.localStorage.data.entries()), databases: browser.idb.databaseNames(), outcome }
  delete (globalThis as unknown as { window?: unknown }).window
  restores.pop()?.()
  return result
}

test('switch off, 5c: a backup handed to the share sheet writes the same bytes and takes the same locks as before, and adds one localStorage key', async () => {
  const plain = await shareSheetRun('plain')
  const viaFacade = await shareSheetRun('facade')
  assert.deepEqual(viaFacade.idb, plain.idb, 'every database byte for byte')
  assert.deepEqual(viaFacade.locks, plain.locks, 'the same Web Lock requests')
  assert.ok(plain.locks.length >= 1)
  assert.deepEqual(viaFacade.databases, [CLIENT])
  assert.deepEqual(plain.databases, [CLIENT])
  // The one difference, on purpose: the time the file went to the share sheet. "Last backed up" is not written (the phone cannot say it was kept).
  const attempt = '2026-06-01T10:00:00.000Z'
  assert.deepEqual(viaFacade.local, { ...plain.local, [LAST_BACKUP_ATTEMPT_STORAGE_KEY]: attempt })
  assert.equal(LAST_BACKUP_STORAGE_KEY in viaFacade.local, false)
  assert.deepEqual((viaFacade.outcome as { attemptedAt: string }).attemptedAt, attempt)
})
