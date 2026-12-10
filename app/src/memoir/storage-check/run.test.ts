// The whole storage-check run (docs/19-storage-that-grows.md, phase 5d) against the in-house fake browser: that it can only touch
// scratch databases, that it clears what a killed tab left, that its report has the shape the person copies, and that it works on
// engines with no Web Locks and no `databases()`.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../../test-support/fake-idb.ts'
import { LIBRARY_DB_NAME, LIBRARY_META_KEY, STORE_META } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { NOTICE_MEMOIR_ID } from '../stored-records.ts'
import { buildReport, createRunner, readHeader, SECTION_TITLES, type CheckEnv, type Sections } from './run.ts'
import { isScratchDatabaseName, SCRATCH_LIBRARY } from './scratch.ts'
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
function makePage(options: { locks?: boolean; databases?: boolean; seedReal?: boolean; leftovers?: string[]; storage?: CheckEnv['navigator']['storage']; clientRecord?: unknown } = {}) {
  const browser = createFakeBrowser({ locks: options.locks !== false })
  if (options.seedReal !== false) {
    browser.idb.defineDatabase({ name: OLD_LAYOUT.databaseName, version: 1, stores: [{ name: OLD_LAYOUT.storeName, records: [{ key: OLD_LAYOUT.recordKey, value: options.clientRecord ?? OLD_RECORD }] }] })
    browser.idb.defineDatabase({ name: LIBRARY_DB_NAME, version: 1, stores: [{ name: STORE_META, records: [{ key: LIBRARY_META_KEY, value: META }] }] })
  }
  for (const name of options.leftovers ?? []) browser.idb.defineDatabase({ name, version: 1, stores: [{ name: 'x' }] })
  const realSnapshot = () => JSON.stringify(browser.idb.snapshot().databases.filter((db) => REAL.includes(db.name)))
  const before = realSnapshot()
  const calls: Call[] = []
  const real = browser.idb.indexedDB
  // For a test that makes the look at the scratch library fail (an open error, as a blocked or timed-out look would be).
  const peekFailure = { on: false }
  const factory = {
    open: (name: string, version?: number) => {
      calls.push({ op: 'open', name, ...(version !== undefined ? { version } : {}) })
      if (peekFailure.on && version === undefined && name === SCRATCH_LIBRARY) throw new Error('the look at the library failed (injected by the test)')
      return version === undefined ? real.open(name) : real.open(name, version)
    },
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
    navigator: { userAgent: 'fake-browser/1.0', ...(locks ? { locks } : {}), storage: options.storage ?? (browser.navigator.storage as CheckEnv['navigator']['storage']) },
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
  const pageWindow = { indexedDB: factory, localStorage: browser.localStorage }
  g.window = pageWindow
  env.scope = { window: pageWindow, navigator: env.navigator, aliases: [pageWindow] }
  Object.defineProperty(globalThis, 'navigator', { configurable: true, get: () => env.navigator })
  const restore = () => {
    if (savedWindow === undefined) delete g.window
    else g.window = savedWindow
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator)
    else delete g.navigator
  }
  return { browser, env, calls, lockNames, realSnapshot, before, localReads: () => localReads, restore, peekFailure, pageWindow, factory }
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
  // The old database holds the sentinel, so a library should exist: the look opens it although the listing leaves it out.
  const page = makePage({ clientRecord: { version: 3, v4: { migrationId: 'm1' }, memoirs: [{ id: NOTICE_MEMOIR_ID }] } })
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

test('if the look at the scratch library fails after the migration, nothing opens, creates or reads the real databases or localStorage', async () => {
  // The facade goes to the old layout whenever it cannot see the library as authoritative (an open error, a late look). That path
  // reads window.indexedDB, window.localStorage and navigator.locks by itself: the check shadows them for as long as it runs.
  const page = makePage({ seedReal: false })
  const { reporter, sections } = recorder()
  const progress = reporter.progress
  reporter.progress = (text: string) => { progress(text); if (text.startsWith('backup: opening')) page.peekFailure.on = true; return 0 }
  const locksBefore = page.env.navigator.locks
  try {
    await createRunner(page.env, reporter, SMALL).migration(3)
  } finally {
    page.restore()
  }
  assert.equal(page.peekFailure.on, true, 'the failure was switched on')
  // Nothing named a real database: not a read, not an open that could create one, not a delete.
  assert.deepEqual(page.calls.filter((c) => c.op !== 'databases' && !isScratchDatabaseName(c.name)), [])
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name), [], 'no database was created, scratch or real')
  assert.deepEqual(page.browser.localStorage.writes, [])
  assert.equal(page.localReads(), 0)
  for (const name of page.lockNames) assert.match(name, /^memoir\.storage-check\./, name)
  // The check says what happened and does not report a backup of something else.
  const text = sections.migration.join('\n')
  assert.match(text, /committed, 3 of 3 memoirs copied/)
  assert.match(text, /the facade did not open the scratch library as the new layout \(mode legacy\); the backup and restore were not run/)
  // The page's own properties are back, and are the very objects they were.
  assert.equal(page.pageWindow.indexedDB, page.factory)
  assert.equal(page.pageWindow.localStorage, page.browser.localStorage)
  assert.equal(page.env.navigator.locks, locksBefore)
})

test('the page globals are shadowed while the library check runs and are put back when it stops or fails', async () => {
  const page = makePage()
  const { reporter, stop } = recorder()
  const seen: unknown[] = []
  const progress = reporter.progress
  reporter.progress = (text: string) => { progress(text); seen.push(page.pageWindow.indexedDB, page.pageWindow.localStorage, page.env.navigator.locks); if (text.startsWith('migration')) stop(); return 0 }
  try {
    await createRunner(page.env, reporter, SMALL).migration(3)
  } finally {
    page.restore()
  }
  assert.ok(seen.length > 0)
  for (let i = 0; i < seen.length; i += 3) {
    assert.notEqual(seen[i], page.factory, 'window.indexedDB is not the page\'s own while the check runs')
    assert.notEqual(seen[i + 1], page.browser.localStorage, 'window.localStorage is not the page\'s own while the check runs')
    assert.notEqual(seen[i + 2], page.browser.navigator.locks, 'navigator.locks is not the page\'s own while the check runs')
  }
  assert.equal(page.pageWindow.indexedDB, page.factory)
  assert.equal(page.pageWindow.localStorage, page.browser.localStorage)
})

test('the library check does not run without a global scope to guard', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  try {
    await createRunner({ ...page.env, scope: undefined }, reporter, SMALL).migration(3)
  } finally {
    page.restore()
  }
  assert.match(sections.migration.join(), /NOT RUN: the page gave no global scope to guard/)
  assert.deepEqual(page.calls, [])
})

const quota = (bytes: number, usage = 0) => ({ estimate: async () => ({ usage, quota: bytes }) }) as CheckEnv['navigator']['storage']

test('a check that would not fit three times over is not run, and before it runs nothing is opened or written', async () => {
  const page = makePage({ storage: quota(20e6) })
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    await runner.migration(6)
    await runner.library(6)
  } finally {
    page.restore()
  }
  assert.match(sections.migration.join('\n'), /plans to write at most .* MB to scratch databases \(6 memoirs x 10 photos\)/)
  assert.match(sections.migration.join('\n'), /NOT RUN: even the smallest plan \(5 memoirs x 10 photos/)
  assert.match(sections.library.join('\n'), /NOT RUN/)
  assert.deepEqual(page.calls, [], 'no database was opened, listed or deleted')
  assert.equal(page.realSnapshot(), page.before)
})

test('the estimate check and the size probe are not run either where the room is too small', async () => {
  const page = makePage({ storage: quota(2.5e6) })
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, SMALL)
    await runner.estimate()
    await runner.wall(false)
  } finally {
    page.restore()
  }
  assert.match(sections.estimate.join('\n'), /NOT RUN: even the smallest plan \(one random value, at most 1\.0 MB\) needs 3\.0 MB left and there is 2\.4 MB/)
  assert.match(sections.wall.join('\n'), /NOT RUN: even the smallest plan \(steps up to 1 MiB/)
  assert.deepEqual(page.calls, [])
})

test('a library check that does not fit is made smaller and says so', async () => {
  const page = makePage({ storage: quota(80e6) })
  const { reporter, sections } = recorder()
  try {
    await createRunner(page.env, reporter, SMALL).migration(120)
  } finally {
    page.restore()
  }
  const text = sections.migration.join('\n')
  assert.match(text, /too little room for the first plan .*made smaller, 10 memoirs x 10 photos/)
  assert.match(text, /committed, 10 of 10 memoirs copied/)
})

test('the size probe drops the steps that would not fit and still runs the ones that do', async () => {
  const page = makePage({ storage: quota(7e6) })
  const { reporter, sections } = recorder()
  try {
    await createRunner(page.env, reporter, { ...SMALL, wallStepsMib: [1, 2, 3] }).wall(false)
  } finally {
    page.restore()
  }
  const text = sections.wall.join('\n')
  assert.match(text, /made smaller, steps up to 2 MiB/)
  assert.match(text, /\b2 MiB {2}saved/)
  assert.doesNotMatch(text, /\n\s+3 MiB/)
})

test('where estimate() gives no room figure the person is asked, and no answer is a no', async () => {
  const noAnswer = makePage({ storage: {} })
  const asked: string[] = []
  const refused = recorder()
  try {
    await createRunner(noAnswer.env, refused.reporter, SMALL).migration(3)
    assert.match(refused.sections.migration.join('\n'), /room: unknown \(this browser has no storage\.estimate\(\)\)/)
    assert.match(refused.sections.migration.join('\n'), /NOT RUN: there is no room figure and no yes/)
    assert.deepEqual(noAnswer.calls, [])
    const said = recorder()
    const no = { ...said.reporter, confirm: async (message: string) => { asked.push(message); return false } }
    await createRunner(noAnswer.env, no, SMALL).migration(3)
    assert.match(said.sections.migration.join('\n'), /NOT RUN/)
    assert.deepEqual(noAnswer.calls, [])
    const yes = recorder()
    await createRunner(noAnswer.env, { ...yes.reporter, confirm: async (message: string) => { asked.push(message); return true } }, SMALL).migration(3)
    assert.match(yes.sections.migration.join('\n'), /you said yes/)
    assert.match(yes.sections.migration.join('\n'), /committed, 3 of 3 memoirs copied/)
  } finally {
    noAnswer.restore()
  }
  assert.equal(asked.length, 2)
  assert.match(asked[0], /writes up to \d+ MB of scratch data .* cannot say how much room is left/)
})

test('leaving the page asks for every scratch database to be deleted, through the guard, and touches nothing else', async () => {
  const page = makePage({ leftovers: ['memoir.storage-check.wall', 'memoir.storage-check.client'] })
  const { reporter } = recorder()
  try {
    createRunner(page.env, reporter, SMALL).leaving()
    await new Promise((resolve) => setTimeout(resolve, 20))
  } finally {
    page.restore()
  }
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
  assert.deepEqual(page.calls.filter((c) => c.op !== 'deleteDatabase'), [])
  for (const call of page.calls) assert.equal(isScratchDatabaseName(call.name), true, String(call.name))
  assert.equal(page.realSnapshot(), page.before)
})

test('a check that stops or fails deletes its scratch databases, and says how many it asked to delete', async () => {
  const page = makePage()
  const { reporter, sections, stop } = recorder()
  const progress = reporter.progress
  reporter.progress = (text: string) => { progress(text); if (text.startsWith('migration')) stop(); return 0 }
  try {
    await createRunner(page.env, reporter, SMALL).migration(3)
  } finally {
    page.restore()
  }
  assert.match(sections.migration.join('\n'), /scratch databases removed after this check: \d+ of \d+ delete requests/)
  assert.deepEqual(page.browser.idb.snapshot().databases.map((db) => db.name).sort(), [...REAL].sort())
})

test('a page whose globals cannot be shadowed gets no library check, and nothing is written or changed', async () => {
  const page = makePage()
  const { reporter, sections } = recorder()
  const window = page.pageWindow
  try {
    // navigator.locks cannot be redefined here: the shadow is refused after the first two were set, and they are put back.
    const frozen = Object.freeze({ locks: page.env.navigator.locks })
    await createRunner({ ...page.env, scope: { window, navigator: frozen, aliases: [window] } }, reporter, SMALL).migration(3)
    assert.match(sections.migration.join('\n'), /NOT RUN: the page's globals cannot be replaced .*so the library check was not run/)
    assert.equal(window.indexedDB, page.factory)
    assert.equal(window.localStorage, page.browser.localStorage)
    // A global the shadow does not reach (an alias that answers with the page's own): refused, with everything put back.
    const stubborn = { get indexedDB() { return page.factory } }
    await createRunner({ ...page.env, scope: { window, navigator: page.env.navigator, aliases: [stubborn] } }, reporter, SMALL).migration(3)
    assert.match(sections.migration.join('\n'), /NOT RUN: alias 1\.indexedDB still answers with the page's own after the shadow was set/)
    assert.equal(window.indexedDB, page.factory)
  } finally {
    page.restore()
  }
  assert.deepEqual(page.calls.filter((c) => c.op !== 'databases' && !isScratchDatabaseName(c.name)), [])
  assert.equal(page.calls.filter((c) => c.op === 'open').length, 0, 'no database was opened')
  assert.equal(page.realSnapshot(), page.before)
})

test('Delete all on the scratch library is done only after a fresh look finds it authoritative, and not otherwise', async () => {
  const page = makePage({ seedReal: false })
  const { reporter, sections, progress } = recorder()
  const hook = reporter.progress
  reporter.progress = (text: string) => { hook(text); if (text.startsWith('restore: looking at the scratch library again')) page.peekFailure.on = true; return 0 }
  try {
    await createRunner(page.env, reporter, SMALL).migration(3)
  } finally {
    page.restore()
  }
  const text = sections.migration.join('\n')
  assert.match(text, /restore of that file into the library that already has it: .* \(ok: 0 added, 0 updated, 3 unchanged/)
  assert.match(text, /restore of that file into a library emptied by Delete all: \(not run: a fresh look at the scratch library found it not authoritative \(unreadable\)/)
  assert.ok(!progress.some((line) => line.startsWith('restore: emptying the scratch library')), 'Delete all was not started')
  assert.doesNotMatch(text, /FAILED/)
})

test('after the check the report says how long the browser took to let go of the deleted data, and gives up after 30 s', async () => {
  const run = async (keepStale: boolean) => {
    let stale = false
    let reads = 0
    const storage = { estimate: async () => { reads += 1; return { usage: stale && (keepStale || reads < 30) ? 200e6 : 0, quota: 10e9 } } } as CheckEnv['navigator']['storage']
    const page = makePage({ storage })
    const { reporter, sections } = recorder()
    const hook = reporter.progress
    const slept: number[] = []
    reporter.progress = (text: string) => { hook(text); if (text.startsWith('restore: reading the file back into the emptied')) stale = true; return 0 }
    try {
      await createRunner(page.env, reporter, { ...SMALL, sleep: async (ms) => { slept.push(ms); reads += 1 } }).migration(3)
    } finally {
      page.restore()
    }
    return { text: sections.migration.join('\n'), slept }
  }
  const comes = await run(false)
  assert.match(comes.text, /usage after the migration check: .* MB, back to the 0\.0 MB it was before after \d+ ms/)
  assert.ok(comes.slept.length > 0 && comes.slept.every((ms) => ms === 500))
  const stuck = await run(true)
  assert.match(stuck.text, /usage after the migration check: still \d+\.\d MB above the 0\.0 MB it was before, after 30000 ms/)
  assert.equal(stuck.slept.length, 60)
})

test('between the two size probes the check waits for usage to come back, so one probe does not sit on top of the last', async () => {
  let written = false
  let polls = 0
  const storage = { estimate: async () => { polls += 1; return { usage: written && polls < 12 ? 50e6 : 0, quota: 10e9 } } } as CheckEnv['navigator']['storage']
  const page = makePage({ storage })
  const { reporter, sections } = recorder()
  try {
    const runner = createRunner(page.env, reporter, { ...SMALL, sleep: async () => { written = true } })
    written = true
    polls = 0
    await runner.wall(false)
  } finally {
    page.restore()
  }
  const text = sections.wall.join('\n')
  assert.match(text, /usage after the string probe: /)
  assert.match(text, /usage after the typed array probe: /)
})
