// The whole storage-check run (docs/19-storage-that-grows.md, phase 5d) against the in-house fake browser: that it can only touch
// scratch databases, that it clears what a killed tab left, that its report has the shape the person copies, and that it works on
// engines with no Web Locks and no `databases()`.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../../test-support/fake-idb.ts'
import { LIBRARY_DB_NAME, LIBRARY_META_KEY, STORE_META } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { buildReport, createRunner, readHeader, SECTION_TITLES, type CheckEnv, type Sections } from './run.ts'
import { isScratchDatabaseName } from './scratch.ts'
import { LOOKED_AT } from './real-look.ts'

const REAL = [OLD_LAYOUT.databaseName, LIBRARY_DB_NAME]
const OLD_RECORD = { version: 3, updatedAt: '2026-05-01T00:00:00.000Z', memoirs: [{ id: 'mine', title: 'My real memoir' }] }
const META = { format: 1, createdAt: '2026-05-01T00:00:00.000Z', authoritative: true, origin: 'migrated', stats: { memoirs: 1, photoBytes: 0, audioBytes: 0, textBytes: 10 } }

function fakeDocument(): Document {
  const context = {
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect() {}, beginPath() {}, ellipse() {}, fill() {}, putImageData() {},
    getImageData: () => ({ data: new Uint8ClampedArray(16) }),
    fillStyle: '',
  }
  return { createElement: () => ({ width: 0, height: 0, getContext: () => context, toDataURL: () => `data:image/jpeg;base64,${'QUJD'.repeat(300)}` }) } as unknown as Document
}

type Call = { op: 'open' | 'deleteDatabase' | 'databases'; name?: string; version?: number }

/**
 * A page with the person's real databases in it, every call to its IndexedDB, Web Locks and localStorage recorded, and the globals
 * of a page (`window`, `navigator`) pointing at the same recording objects, so code that reaches for a global is caught too.
 */
function makePage(options: { locks?: boolean; databases?: boolean; seedReal?: boolean; leftovers?: string[] } = {}) {
  const browser = createFakeBrowser({ locks: options.locks !== false })
  if (options.seedReal !== false) {
    browser.idb.defineDatabase({ name: OLD_LAYOUT.databaseName, version: 1, stores: [{ name: OLD_LAYOUT.storeName, records: [{ key: OLD_LAYOUT.recordKey, value: OLD_RECORD }] }] })
    browser.idb.defineDatabase({ name: LIBRARY_DB_NAME, version: 1, stores: [{ name: STORE_META, records: [{ key: LIBRARY_META_KEY, value: META }] }] })
  }
  for (const name of options.leftovers ?? []) browser.idb.defineDatabase({ name, version: 1, stores: [{ name: 'x' }] })
  const realSnapshot = () => JSON.stringify(browser.idb.snapshot().databases.filter((db) => REAL.includes(db.name)))
  const before = realSnapshot()
  const calls: Call[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (name: string, version?: number) => { calls.push({ op: 'open', name, ...(version !== undefined ? { version } : {}) }); return version === undefined ? real.open(name) : real.open(name, version) },
    deleteDatabase: (name: string) => { calls.push({ op: 'deleteDatabase', name }); return real.deleteDatabase(name) },
    cmp: real.cmp.bind(real),
    ...(options.databases === false ? {} : { databases: () => { calls.push({ op: 'databases' }); return real.databases() } }),
  } as unknown as IDBFactory
  const lockNames: string[] = []
  const fakeLocks = browser.navigator.locks as unknown as { request: (...args: unknown[]) => Promise<unknown> } | undefined
  const locks = fakeLocks
    ? { request: (name: string, ...rest: unknown[]) => { lockNames.push(name); return fakeLocks.request(name, ...rest) } }
    : undefined
  let localReads = 0
  const getItem = browser.localStorage.getItem
  browser.localStorage.getItem = (key: string) => { localReads += 1; return getItem(key) }
  const env: CheckEnv = {
    indexedDB: factory,
    navigator: { userAgent: 'fake-browser/1.0', ...(locks ? { locks } : {}), storage: browser.navigator.storage as CheckEnv['navigator']['storage'] },
    document: fakeDocument(),
    IDBKeyRange: browser.idb.IDBKeyRange,
    performance,
    secure: true,
    screen: { width: 390, height: 844 },
    devicePixelRatio: 3,
    now: () => new Date('2026-12-10T10:00:00.000Z'),
  }
  // Globals a library module could reach for by itself. `window.indexedDB` is the recording factory, so a stray use shows in `calls`.
  const g = globalThis as unknown as Record<string, unknown>
  const savedWindow = g.window
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  g.window = { indexedDB: factory, localStorage: browser.localStorage }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get: () => env.navigator })
  const restore = () => {
    if (savedWindow === undefined) delete g.window
    else g.window = savedWindow
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
    else delete g.navigator
  }
  return { browser, env, calls, lockNames, realSnapshot, before, localReads: () => localReads, restore }
}

function recorder() {
  const sections: Sections = {}
  const progress: string[] = []
  let stop = false
  return { sections, progress, stop: () => { stop = true }, reporter: { section: (id: string, lines: string[]) => { sections[id] = lines }, progress: (text: string) => progress.push(text), shouldStop: () => stop } }
}

const SMALL = { wallStepsMib: [1, 2], estimateBytes: 1024 * 1024 }

test('everything runs, and the real databases, localStorage and lock names are never touched', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    await runner.open()
    await runner.everything({ heavy: false, memoirs: 6 })
  } finally {
    page.restore()
  }
  // The real databases hold exactly what they held.
  assert.equal(page.realSnapshot(), page.before)
  // No call named a real database except the plain look: an open with no version. Never a delete, never an upgrade.
  for (const call of page.calls) {
    if (call.op === 'databases') continue
    if (isScratchDatabaseName(call.name)) continue
    assert.equal(call.op, 'open', `${call.op} ${call.name}`)
    assert.equal(call.version, undefined, `a versioned open of ${call.name}`)
    assert.ok(LOOKED_AT.includes(call.name!), call.name)
  }
  assert.deepEqual(page.calls.filter((c) => c.op === 'deleteDatabase' && !isScratchDatabaseName(c.name)), [])
  // The person's localStorage: never written and never read.
  assert.deepEqual(page.browser.localStorage.writes, [])
  assert.equal(page.localReads(), 0)
  // Web Locks: a lock of the app's name would stall a tab that is saving.
  assert.ok(page.lockNames.length > 0)
  for (const name of page.lockNames) assert.match(name, /^memoir\.storage-check\./, name)
  // Nothing is left behind.
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
  // It did real work: the migration committed on the scratch copy and the file restored.
  const text = sections.migration.join('\n')
  assert.match(text, /committed, 6 of 6 memoirs copied/)
  assert.match(text, /library lock held for/)
  assert.match(text, /backup through facade\.backup\(\): file/)
  assert.match(text, /restore of that file/)
})

test('the library check opens its stand-ins by their scratch names, and only the scratch names reach the browser', async () => {
  const page = makePage()
  const { reporter } = recorder()
  try {
    await createRunner(page.env, reporter, SMALL).migration(4)
  } finally {
    page.restore()
  }
  const opened = new Set(page.calls.filter((c) => c.op === 'open').map((c) => c.name))
  assert.ok(opened.has('memoir.storage-check.client') && opened.has('memoir.storage-check.library'), [...opened].join())
  for (const name of opened) assert.equal(isScratchDatabaseName(name), true, String(name))
  assert.equal(page.realSnapshot(), page.before)
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort(), 'the check deleted its scratch databases itself')
})

test('leftovers of a killed tab are cleared on open, including a scratch name nobody lists by hand, and the real databases stay', async () => {
  const page = makePage({ leftovers: ['memoir.storage-check.wall', 'memoir.storage-check.library', 'memoir.storage-check.from-an-older-build'] })
  const { reporter, sections } = recorder()
  try {
    await createRunner(page.env, reporter, SMALL).open()
  } finally {
    page.restore()
  }
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
  assert.match(sections.cleanup.join(), /left from an earlier load: 3 \(/)
  assert.match(sections.cleanup.join(), /from-an-older-build/)
  assert.equal(page.realSnapshot(), page.before)
})

test('on an engine with no databases() it still clears the known scratch names and says so', async () => {
  const page = makePage({ databases: false, leftovers: ['memoir.storage-check.wall'] })
  const { reporter, sections } = recorder()
  try {
    await createRunner(page.env, reporter, SMALL).open()
  } finally {
    page.restore()
  }
  assert.match(sections.cleanup.join(), /cannot list databases/)
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
})

test('the report has the header and every section, in order, as plain text', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    await runner.open()
    await runner.everything({ heavy: false, memoirs: 4 })
  } finally {
    page.restore()
  }
  const header = readHeader(page.env)
  assert.deepEqual(header.slice(0, 3), ['Memoir storage check', 'Time: 2026-12-10T10:00:00.000Z', 'User agent: fake-browser/1.0'])
  const report = buildReport(header, sections)
  let at = 0
  for (const [id, title] of SECTION_TITLES) {
    const found = report.indexOf(`--- ${title} ---`, at)
    assert.ok(found >= at, `${id} is missing or out of order`)
    at = found
  }
  assert.doesNotMatch(report, /undefined|NaN|\[object/)
  assert.match(report, /navigator\.locks: present, WORKS/)
  assert.match(report, /indexedDB\.databases\(\): memoir\.client v1, memoir\.library v1/)
  assert.match(report, /plain open of memoir\.library: exists/)
  assert.match(report, /listing check: complete for the real databases/)
  assert.match(report, /scratch listing check: right every time/)
  assert.match(report, /the facade's look at meta\['library'\]: present, format 1, authoritative, origin migrated, 1 memoirs/)
  assert.match(report, /checkRoomForSave/)
  assert.match(report, /MiB {2}saved/)
  // Copyable: lines, no markup.
  assert.doesNotMatch(report, /<|&nbsp;/)
})

test('a listing that leaves out a database a plain open finds is reported as incomplete', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  const base = page.env.indexedDB as IDBFactory
  const lying = { open: base.open.bind(base), deleteDatabase: base.deleteDatabase.bind(base), databases: async () => [{ name: OLD_LAYOUT.databaseName, version: 1 }] } as unknown as IDBFactory
  try {
    await createRunner({ ...page.env, indexedDB: lying }, reporter, SMALL).listing()
  } finally {
    page.restore()
  }
  assert.match(sections.listing.join('\n'), /plain open of memoir\.library: exists .*listing: does not list it/)
  assert.match(sections.listing.join('\n'), /listing check: INCOMPLETE \(1 database exist/)
})

test('with no Web Locks the lease is the only path, and the backup still runs', async () => {
  const page = makePage({ locks: false })
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    await runner.quick()
    await runner.migration(4)
  } finally {
    page.restore()
  }
  assert.match(sections.locks.join(), /ABSENT/)
  const text = sections.migration.join('\n')
  assert.match(text, /navigator\.locks is absent here/)
  assert.match(text, /migration on the lease/)
  assert.match(text, /committed, 4 of 4 memoirs copied/)
  assert.match(text, /no gap reached a lease/)
  assert.match(text, /backup through facade\.backup\(\): file/)
  assert.equal(page.realSnapshot(), page.before)
})

test('with no IndexedDB every check says so and nothing throws', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner({ ...page.env, indexedDB: null }, reporter, SMALL)
    await runner.open()
    await runner.everything({ heavy: false, memoirs: 4 })
  } finally {
    page.restore()
  }
  for (const id of ['cleanup', 'estimate', 'migration', 'library', 'wall']) assert.match(sections[id].join(), /IndexedDB is not available/, id)
  assert.match(sections.listing.join(), /not available in this page/)
})

test('Stop before a step ends the run, and a stopped migration says so and leaves nothing behind', async () => {
  const page = makePage()
  const { reporter, sections, stop } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    stop()
    await runner.everything({ heavy: false, memoirs: 4 })
    assert.deepEqual(Object.keys(sections), [])
    await runner.migration(4)
  } finally {
    page.restore()
  }
  assert.match(sections.migration.join(), /stopped/)
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
})
