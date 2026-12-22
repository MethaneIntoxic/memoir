// Phase D (docs/19, 3.11): Delete all and the pending-clear marker, on the in-house fake IndexedDB. A page is a
// store plus a library plus a clear; a crash and a restart make a new one on the same data. The crash sweeps walk
// every commit of the Delete all (before and after) and every localStorage write, in both modes, and demand that
// the replay on the next open ends in a fully cleared state.
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import {
  buildSentinel,
  createLibraryClear,
  isLibraryPendingClearMarker,
  isOlderThanClear,
  ClientTimeoutError,
  LibraryClearIncompleteError,
  LIBRARY_PENDING_CLEAR_KEY,
  MIGRATION_ATTEMPTS_KEY,
  MIGRATION_BLOCKED_KEY,
} from './library-clear.ts'
import { createLibrary, LibraryClearedBaseError } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  createLibraryStore,
  LIBRARY_DB_NAME,
  LibraryClearPendingError,
  LibraryReadOnlyError,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type { ClearIntent, LibraryMeta, Notice } from './library-store.ts'
import { parseArchiveReport, PartialArchiveClearError, updateArchive } from './storage.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const CLIENT = 'memoir.client'
const ARCHIVE = 'archive'
const LIVE = 'memoir.archive'
const V1_MARKER = 'v1:6f1c2a52-6f3e-4d0c-9b53-0d9f6f1d2a11'
const SEEDED_AT = '2026-05-01T00:00:00.000Z'

let clockMs = Date.parse('2026-06-01T10:00:00.000Z')
/** A clock that moves on at every look, so `clearedAt` is later than anything seeded and the receipt is never "newer by accident". */
const now = () => new Date((clockMs += 1000))

let counter = 0
/** A v4 uuid, as `createId` makes. */
const newId = () => {
  counter += 1
  return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`
}

type LocalOption = {
  localStorage?: Storage | null
  /** What Delete all opens `memoir.client` through, when it should differ from the browser's. */
  client?: IDBFactory
  /** How long Delete all waits for `memoir.client` to open or be deleted. The default is seconds; a test that expects a timeout shortens it. */
  clientTimeoutMs?: number
}

/** A page: its own connections, the browser's locks and localStorage. */
function page(browser: Browser, options: LocalOption = {}) {
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const local = options.localStorage === undefined ? (browser.localStorage as unknown as Storage) : options.localStorage
  const library = createLibrary({
    store,
    locks: browser.locks,
    IDBKeyRange: browser.idb.IDBKeyRange,
    now,
    today: () => '2026-06-01',
    build: 'test-build',
  })
  const clear = createLibraryClear({
    store,
    locks: browser.locks,
    indexedDB: options.client ?? browser.idb.indexedDB,
    localStorage: local,
    now,
    createId: newId,
    ...(options.clientTimeoutMs !== undefined ? { clientTimeoutMs: options.clientTimeoutMs } : {}),
  })
  return { store, library, clear }
}

function photo(id: string, tag: string) {
  return { id, name: `${id}.jpg`, dataUrl: `data:image/jpeg;base64,${tag}`, width: 1200, height: 900 }
}

function memoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Title of ${id}`,
    createdAt: '2026-04-25T12:00:00.000Z',
    updatedAt: '2026-04-25T12:00:00.000Z',
    assets: [photo('asset-1', `${id}aaaa`)],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'c', body: 'b' }],
    ...extra,
  }
}

const EMPTY_IMPORTS = { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [] }

/** A window with the browser's localStorage and IndexedDB, for the old layout's writers in `storage.ts`. */
function installWindow(browser: Browser): void {
  ;(globalThis as unknown as { window: unknown }).window = { localStorage: browser.localStorage, indexedDB: browser.idb.indexedDB }
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window
})

/** A factory whose `deleteDatabase` always fails, so a `memoir.client` that cannot be cleared cannot be deleted either. */
function withoutDelete(idb: IDBFactory): IDBFactory {
  return {
    open: (name: string, version?: number) => idb.open(name, version),
    deleteDatabase: () => { throw new DOMException('Not allowed.', 'SecurityError') },
    cmp: (left: unknown, right: unknown) => idb.cmp(left, right),
    databases: () => idb.databases(),
  } as unknown as IDBFactory
}

/** A Storage whose every call throws, as one that is disabled or broken does. */
const brokenStorage = {
  getItem: () => { throw new DOMException('Storage is unavailable.', 'SecurityError') },
  setItem: () => { throw new DOMException('Storage is unavailable.', 'SecurityError') },
  removeItem: () => { throw new DOMException('Storage is unavailable.', 'SecurityError') },
} as unknown as Storage

const LOCAL_KEYS = {
  'memoir.archive.v2': '{"version":2,"updatedAt":"2026-05-01T00:00:00.000Z","memoirs":[]}',
  'memoir.archive.v1': '[]',
  'memoir.archive.corrupt': '["junk"]',
}

type SeedOptions = {
  authoritative?: boolean
  sentinelAt?: boolean
  client?: boolean
  localStorage?: boolean
}

/** A browser holding a library in both layouts and the localStorage fallback, as a person who used the app would have it. */
async function seeded(options: SeedOptions = {}) {
  const { authoritative = true, sentinelAt = true, client = true, localStorage = true } = options
  const browser = createFakeBrowser({
    localStorage: localStorage ? { ...LOCAL_KEYS, 'memoir.archive.pending-clear': V1_MARKER } : {},
  })
  const fake = browser.idb
  const one = page(browser)
  // Saves refuse a library that is not authoritative (4c review), so the partial copy of the other mode is made authoritative first
  // and turned back below.
  await one.library.ensure({ origin: authoritative ? 'migrated' : 'fresh', authoritative: true, ...(authoritative ? { migrationId: 'm1' } : {}) })
  await one.library.save({ draft: memoir('a'), base: null })
  await one.library.save({ draft: memoir('b'), base: null })
  const listed = await one.library.list()
  const b = listed.summaries.find(({ id }) => id === 'b')
  assert.ok(b)
  await one.library.remove('b', b.updatedAt, b.rev)
  await one.library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'bad', raw: { id: 'bad', title: 'Secret title' } }])
  const meta = fake.view(LIBRARY_DB_NAME, STORE_META)
  const current = meta.get('library') as LibraryMeta
  meta.set('library', { ...current, authoritative, ...(authoritative && sentinelAt ? { sentinelAt: SEEDED_AT } : {}) })
  meta.set('imports', { preV4: 'pending', source: { a: SEEDED_AT }, seen: {}, renamed: [], held: [{ inboxKey: 'x', reason: 'older-than-clear', count: 2 }], scrub: ['b'] })
  meta.set('notices', [{ kind: 'quota', at: SEEDED_AT, level: 'amber' }, { kind: 'old-held', at: SEEDED_AT, count: 2, state: 'open' }])
  meta.set('restored-copies', [{ oldId: 'z', updatedAt: SEEDED_AT, key: 'k', newId: 'z2' }])
  if (!authoritative) meta.set('migration', { state: 'copying', id: 'm9', startedAt: SEEDED_AT, attempts: 2, source: { updatedAt: SEEDED_AT, count: 1, unreadable: 0, ids: 'h' }, copied: 1, total: 2 })
  one.store.close()
  if (client) {
    const real = { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('a'), memoir('c')] }
    fake.defineDatabase({
      name: CLIENT,
      version: 1,
      stores: [{
        name: ARCHIVE,
        records: [
          { key: LIVE, value: authoritative ? buildSentinel({ at: SEEDED_AT, migrationId: 'm1' }) : real },
          ...(authoritative ? [{ key: 'memoir.archive.pre-v4', value: real }, { key: 'memoir.archive.inbox.one', value: real }] : []),
          { key: 'memoir.archive.corrupt', value: ['junk'] },
          { key: 'memoir.archive.pending-clear', value: V1_MARKER },
        ],
      }],
    })
  }
  return { browser, fake }
}

function metaValue(fake: FakeIdb, key: string): unknown {
  return fake.view(LIBRARY_DB_NAME, STORE_META).get(key)
}

function metaKeys(fake: FakeIdb): string[] {
  return fake.view(LIBRARY_DB_NAME, STORE_META).keys().map(String).sort()
}

function localKeys(browser: Browser): string[] {
  return [...browser.localStorage.data.keys()].sort()
}

/** What a test compares to say "nothing changed": every database and localStorage. */
function everything(browser: Browser) {
  return { idb: browser.idb.snapshot(), local: [...browser.localStorage.data.entries()] }
}

/** The whole of 3.11: every copy is gone, in the layout and mode the library was in. */
async function assertCleared(browser: Browser, mode: 'authoritative' | 'not-authoritative', label = ''): Promise<void> {
  const fake = browser.idb
  const at = (what: string) => `${label} ${what}`.trim()
  for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES]) {
    assert.equal(fake.view(LIBRARY_DB_NAME, name).size, 0, at(`${name} is empty`))
  }
  const meta = metaValue(fake, 'library') as LibraryMeta
  assert.ok(meta, at('the library record stays'))
  assert.equal(meta.authoritative, mode === 'authoritative', at('the mode does not change'))
  assert.deepEqual(meta.stats, { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }, at('the statistics are reset'))
  assert.equal(typeof meta.clearedAt, 'string', at('clearedAt is set'))
  const receipt = metaValue(fake, CLEAR_RECEIPT_KEY) as { marker: string; at: string }
  assert.ok(receipt && isLibraryPendingClearMarker(receipt.marker), at('a receipt with a v2 marker'))
  assert.equal(receipt.at, meta.clearedAt, at('the receipt and clearedAt are one moment'))
  assert.deepEqual(
    metaKeys(fake),
    mode === 'authoritative' ? ['clear-receipt', 'imports', 'library'] : ['clear-receipt', 'library', 'migration'],
    at('no title, id or marker is left in meta'),
  )
  if (mode === 'not-authoritative') assert.deepEqual(metaValue(fake, 'migration'), { state: 'idle' }, at('the migration state is reset'))
  else assert.deepEqual(metaValue(fake, 'imports'), EMPTY_IMPORTS, at('imports is explicitly empty: nothing pending, nothing held'))
  const client = fake.view(CLIENT, ARCHIVE)
  if (mode === 'authoritative') {
    assert.deepEqual(client.keys(), [LIVE], at('memoir.client holds only the live record'))
    const report = parseArchiveReport(client.get(LIVE))
    assert.deepEqual(report.memoirs.map(({ id }) => id), [NOTICE_MEMOIR_ID], at('an older build sees the notice memoir and nothing else'))
    assert.deepEqual(report.unreadable, [], at('the sentinel is a valid library'))
    assert.equal(meta.sentinelAt, meta.clearedAt, at('sentinelAt is the sentinel written by this Delete all'))
  } else {
    assert.equal(client.size, 0, at('no sentinel in the not-authoritative mode'))
    assert.equal(meta.sentinelAt, undefined, at('sentinelAt stays unset'))
  }
  assert.deepEqual(localKeys(browser), [], at('no localStorage key is left (archive keys, v1 marker, v2 marker)'))
  // And through the API: no unreadable titles, no salvage.
  const probe = page(browser)
  const report = await probe.library.list()
  assert.deepEqual(report.summaries, [], at('list() shows no memoir'))
  assert.deepEqual(report.unreadable, [], at('list() shows no unreadable title'))
  assert.deepEqual(report.notices, [], at('list() shows no notice'))
  assert.deepEqual(await probe.library.listSalvage(), [], at('no salvage'))
  probe.store.close()
}

// ---------------------------------------------------------------------------------------------------
// The happy path, both modes

test('Delete all in the authoritative mode clears both layouts and leaves a fresh sentinel', async () => {
  const { browser, fake } = await seeded()
  const one = page(browser)
  const result = await one.clear.deleteAll()
  assert.equal(result.mode, 'authoritative')
  assert.equal(result.resumed, false)
  assert.match(result.marker, /^v2:/)
  await assertCleared(browser, 'authoritative')
  const sentinel = fake.view(CLIENT, ARCHIVE).get(LIVE) as { v4: { migrationId: string } }
  assert.equal(sentinel.v4.migrationId, 'm1')
  assert.equal((metaValue(fake, CLEAR_RECEIPT_KEY) as { marker: string }).marker, result.marker)
})

test('Delete all in the not-authoritative mode writes no sentinel and clears the partial copy', async () => {
  const { browser, fake } = await seeded({ authoritative: false })
  const result = await page(browser).clear.deleteAll()
  assert.equal(result.mode, 'not-authoritative')
  await assertCleared(browser, 'not-authoritative')
  // The old record was the real library, and it is gone too.
  assert.equal(fake.view(CLIENT, ARCHIVE).get(LIVE), undefined)
})

test('the localStorage mirrors of the migration go with a not-authoritative Delete all, and stay in the other mode (nothing writes them there)', async () => {
  const { browser } = await seeded({ authoritative: false })
  browser.localStorage.data.set(MIGRATION_ATTEMPTS_KEY, '2')
  browser.localStorage.data.set(MIGRATION_BLOCKED_KEY, '1')
  await page(browser).clear.deleteAll()
  assert.deepEqual(localKeys(browser), [])
})

test('Delete all of a library nobody has claimed yet makes a not-authoritative record to hold the intent and writes no sentinel', async () => {
  const browser = createFakeBrowser({ localStorage: { ...LOCAL_KEYS } })
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('a')] } }] }] })
  const result = await page(browser).clear.deleteAll()
  assert.equal(result.mode, 'not-authoritative')
  await assertCleared(browser, 'not-authoritative')
})

test('Delete all clears a client database that does not exist yet, and the authoritative mode still leaves its sentinel', async () => {
  const { browser, fake } = await seeded({ client: false })
  await page(browser).clear.deleteAll()
  await assertCleared(browser, 'authoritative')
  assert.deepEqual(fake.databaseNames().includes(CLIENT), true)
})

test('after Delete all, a save works and the library carries on from the empty state', async () => {
  const { browser } = await seeded()
  const one = page(browser)
  await one.clear.deleteAll()
  await one.library.save({ draft: memoir('fresh'), base: null })
  const report = await one.library.list()
  assert.deepEqual(report.summaries.map(({ id }) => id), ['fresh'])
  assert.equal(report.stats?.memoirs, 1)
})

test('the marker is the v2 kind in its own key; nothing writes a v1 marker, and the old marker key is removed', async () => {
  const { browser } = await seeded()
  await page(browser).clear.deleteAll()
  const sets = browser.localStorage.writes.filter((entry) => entry.startsWith('set '))
  assert.deepEqual(sets, [`set ${LIBRARY_PENDING_CLEAR_KEY}`])
  assert.equal(LIBRARY_PENDING_CLEAR_KEY, 'memoir.library.pending-clear')
  assert.equal(isLibraryPendingClearMarker(`v1:${newId()}`), false)
  assert.equal(isLibraryPendingClearMarker(`v2:${newId()}`), true)
})

test('the steps run in order: intent, then marker, then local keys, then memoir.client, then memoir.library, then the marker comes off', async () => {
  const { browser, fake } = await seeded()
  const seen: string[] = []
  const peek = (entry: string) => {
    const intent = metaValue(fake, CLEAR_INTENT_KEY) !== undefined
    const clientKeys = fake.view(CLIENT, ARCHIVE).size
    const memoirs = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size
    seen.push(`${entry} intent=${intent} client=${clientKeys > 0 ? 'full' : 'empty'} library=${memoirs > 0 ? 'full' : 'empty'}`)
  }
  browser.localStorage.afterWrite = peek
  await page(browser).clear.deleteAll()
  assert.deepEqual(seen, [
    `set ${LIBRARY_PENDING_CLEAR_KEY} intent=true client=full library=full`,
    'remove memoir.archive.v2 intent=true client=full library=full',
    'remove memoir.archive.v1 intent=true client=full library=full',
    'remove memoir.archive.corrupt intent=true client=full library=full',
    'remove memoir.archive.pending-clear intent=true client=full library=full',
    `remove ${LIBRARY_PENDING_CLEAR_KEY} intent=false client=full library=empty`,
  ])
})

test('between step 3 and step 4 the old layout is cleared and the library still holds its data and the intent', async () => {
  const { browser, fake } = await seeded()
  const one = page(browser)
  fake.crashAfterCommit(2)
  assert.equal((await fake.runUntilCrash(one.clear.deleteAll())).crashed, true)
  fake.restart()
  const intent = metaValue(fake, CLEAR_INTENT_KEY) as ClearIntent
  assert.equal(intent.mode, 'authoritative')
  assert.match(intent.marker, /^v2:/)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
  assert.deepEqual(fake.view(CLIENT, ARCHIVE).keys(), [LIVE])
  assert.equal(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY), intent.marker)
  assert.deepEqual(localKeys(browser), [LIBRARY_PENDING_CLEAR_KEY])
})

// ---------------------------------------------------------------------------------------------------
// Step 1

test('when step 1 cannot be written nothing has changed, and the marker is not written either', async () => {
  for (const authoritative of [true, false]) {
    const { browser, fake } = await seeded({ authoritative })
    const before = everything(browser)
    fake.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', error: 'QuotaExceededError' })
    await assert.rejects(page(browser).clear.deleteAll(), (error: unknown) => {
      assert.ok(!(error instanceof PartialArchiveClearError))
      assert.equal((error as Error).name, 'QuotaExceededError')
      return true
    })
    assert.deepEqual(everything(browser), before)
    // A later Delete all works.
    await page(browser).clear.deleteAll()
    await assertCleared(browser, authoritative ? 'authoritative' : 'not-authoritative')
  }
})

test('a power cut before step 1 commits changes nothing', async () => {
  // No localStorage in the seed: its v1 marker would make open() raise the notice, which is a change of its own.
  const { browser, fake } = await seeded({ localStorage: false })
  const before = everything(browser)
  fake.crashBeforeCommit(1)
  assert.equal((await fake.runUntilCrash(page(browser).clear.deleteAll())).crashed, true)
  fake.restart()
  assert.deepEqual(everything(browser), before)
  const two = page(browser)
  const opened = await two.clear.open()
  assert.equal(opened.replayed, false)
  assert.deepEqual(everything(browser), before)
})

test('a library closed to this build (newer format) refuses Delete all and changes nothing', async () => {
  const { browser, fake } = await seeded()
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...(metaValue(fake, 'library') as LibraryMeta), format: 2 })
  const before = everything(browser)
  await assert.rejects(page(browser).clear.deleteAll(), LibraryReadOnlyError)
  assert.deepEqual(everything(browser), before)
})

// ---------------------------------------------------------------------------------------------------
// Crashes and replay

type Point = { how: 'before' | 'after' | 'local'; n: number }

/**
 * Runs the Delete all with a power cut at point `n` of kind `how`, restarts, opens, and checks. Returns false when
 * `n` is past the last point (the Delete all finished without a cut).
 */
async function crashAt(mode: 'authoritative' | 'not-authoritative', { how, n }: Point, withLocalStorage = true): Promise<boolean> {
  const authoritative = mode === 'authoritative'
  const { browser, fake } = await seeded({ authoritative, localStorage: withLocalStorage })
  const before = everything(browser)
  let count = 0
  if (how === 'local') {
    browser.localStorage.afterWrite = () => {
      count += 1
      if (count === n) fake.crash()
    }
  } else if (how === 'before') fake.crashBeforeCommit(n)
  else fake.crashAfterCommit(n)
  const one = page(browser, withLocalStorage ? {} : { localStorage: null })
  const outcome = await fake.runUntilCrash(one.clear.deleteAll())
  browser.localStorage.afterWrite = null
  const label = `${mode} ${how} ${n}`
  if (!outcome.crashed) {
    await assertCleared(browser, mode, `${label} (no cut)`)
    return false
  }
  fake.restart()
  const two = page(browser, withLocalStorage ? {} : { localStorage: null })
  if (metaValue(fake, CLEAR_INTENT_KEY) === undefined && metaValue(fake, CLEAR_RECEIPT_KEY) === undefined) {
    // The cut came before the intent: nothing has changed, and a new Delete all does it.
    assert.deepEqual(everything(browser), before, `${label}: nothing changed`)
    await two.clear.deleteAll()
  } else {
    const opened = await two.clear.open()
    assert.deepEqual(opened.notices.filter(({ kind }) => kind === 'old-delete-all'), [], `${label}: our own Delete all raises no notice`)
  }
  await assertCleared(browser, mode, label)
  // And opening again changes nothing.
  const settled = everything(browser)
  const three = page(browser, withLocalStorage ? {} : { localStorage: null })
  assert.equal((await three.clear.open()).replayed, false)
  assert.deepEqual(everything(browser), settled, `${label}: a second open writes nothing`)
  return true
}

async function sweep(mode: 'authoritative' | 'not-authoritative', how: Point['how'], expectedPoints: number, withLocalStorage = true): Promise<void> {
  let points = 0
  for (let n = 1; n <= 20; n += 1) {
    if (!(await crashAt(mode, { how, n }, withLocalStorage))) break
    points += 1
  }
  assert.equal(points, expectedPoints, `${mode} ${how}: the number of cut points`)
}

for (const mode of ['authoritative', 'not-authoritative'] as const) {
  // Three write commits: the intent, memoir.client, memoir.library.
  test(`${mode}: a power cut just before each commit ends fully cleared after the replay`, { timeout: 60_000 }, async () => {
    await sweep(mode, 'before', 3)
  })

  test(`${mode}: a power cut just after each commit (the page never learns it landed) ends fully cleared after the replay`, { timeout: 60_000 }, async () => {
    await sweep(mode, 'after', 3)
  })

  // The marker, the four keys (six in the not-authoritative mode, with the migration mirrors), and the marker's removal.
  test(`${mode}: a power cut after each localStorage write ends fully cleared after the replay`, { timeout: 60_000 }, async () => {
    await sweep(mode, 'local', mode === 'authoritative' ? 6 : 8)
  })

  test(`${mode}: without a localStorage the intent alone is enough, through every commit`, { timeout: 60_000 }, async () => {
    await sweep(mode, 'before', 3, false)
    await sweep(mode, 'after', 3, false)
  })
}

test('a Delete all without a localStorage clears the layouts and leaves nothing to find', async () => {
  const { browser, fake } = await seeded()
  const before = browser.localStorage.writes.length
  await page(browser, { localStorage: null }).clear.deleteAll()
  assert.equal(browser.localStorage.writes.length, before, 'the page never touched the localStorage it did not have')
  // (The localStorage keys of the seed are the person's fallback copy in a browser that has one; this page had none.)
  assert.equal(fake.view(CLIENT, ARCHIVE).size, 1)
  assert.equal(metaValue(fake, CLEAR_INTENT_KEY), undefined)
  assert.ok(metaValue(fake, CLEAR_RECEIPT_KEY))
})

test('a v2 marker that has no intent is finished, in the mode the library is in', async () => {
  for (const authoritative of [true, false]) {
    const { browser, fake } = await seeded({ authoritative })
    browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
    assert.equal(metaValue(fake, CLEAR_INTENT_KEY), undefined)
    const opened = await page(browser).clear.open()
    assert.equal(opened.replayed, true)
    await assertCleared(browser, authoritative ? 'authoritative' : 'not-authoritative')
  }
})

test('a v2 marker with no intent and no library record makes the record (not authoritative) and clears', async () => {
  const browser = createFakeBrowser({ localStorage: { ...LOCAL_KEYS, [LIBRARY_PENDING_CLEAR_KEY]: `v2:${newId()}` } })
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('a')] } }] }] })
  const opened = await page(browser).clear.open()
  assert.equal(opened.replayed, true)
  await assertCleared(browser, 'not-authoritative')
})

test('a v2 marker whose receipt is there is a finished Delete all: nothing is cleared again, the marker is removed', async () => {
  const { browser, fake } = await seeded()
  const marker = `v2:${newId()}`
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker, at: SEEDED_AT })
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, marker)
  const memoirsBefore = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size
  const opened = await page(browser).clear.open()
  assert.equal(opened.replayed, false)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, memoirsBefore)
  assert.equal(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY), null)
})

test('something that is not a v2 marker in the marker key is ignored', async () => {
  const { browser, fake } = await seeded()
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, V1_MARKER)
  const opened = await page(browser).clear.open()
  assert.equal(opened.replayed, false)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
})

test('a pending intent is replayed in the mode the library is in, which is the recorded one unless the library changed', async () => {
  for (const mode of ['authoritative', 'not-authoritative'] as const) {
    const { browser, fake } = await seeded({ authoritative: mode === 'authoritative' })
    const intent: ClearIntent = { marker: `v2:${newId()}`, at: SEEDED_AT, mode }
    fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, intent)
    const opened = await page(browser).clear.open()
    assert.equal(opened.replayed, true)
    await assertCleared(browser, mode)
    assert.equal((metaValue(fake, CLEAR_RECEIPT_KEY) as { marker: string }).marker, intent.marker)
  }
})

test('an intent recorded as authoritative on a library that is not (recreated since) is cleared as not authoritative: no sentinel', async () => {
  const { browser, fake } = await seeded({ authoritative: false })
  const intent: ClearIntent = { marker: `v2:${newId()}`, at: SEEDED_AT, mode: 'authoritative' }
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, intent)
  await page(browser).clear.open()
  await assertCleared(browser, 'not-authoritative')
})

test('an intent recorded as not authoritative on a library that has since become authoritative (a migration committed) is cleared with a sentinel', async () => {
  const { browser, fake } = await seeded({ authoritative: true })
  const intent: ClearIntent = { marker: `v2:${newId()}`, at: SEEDED_AT, mode: 'not-authoritative' }
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, intent)
  await page(browser).clear.open()
  await assertCleared(browser, 'authoritative')
})

// ---------------------------------------------------------------------------------------------------
// A stale marker (ABA)

test('a v2 marker beside a receipt that is not its own is stale: it is removed and nothing is replayed', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker: `v2:${newId()}`, at: SEEDED_AT })
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
  const opened = await page(browser).clear.open()
  assert.equal(opened.replayed, false)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'nothing is wiped')
  assert.equal(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY), null)
})

test('a Delete all that stopped between steps 4 and 5, then another with a full localStorage, then new saves: a reload wipes nothing', async () => {
  for (const failing of ['setItem', 'setItem and removeItem'] as const) {
    const { browser, fake } = await seeded()
    // #1: the library commit lands, the page dies before the marker is removed.
    fake.crashAfterCommit(3)
    assert.equal((await fake.runUntilCrash(page(browser).clear.deleteAll())).crashed, true)
    fake.restart()
    const first = browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY)
    assert.ok(first, 'the first marker is still there')
    // #2 starts without an open() in between, in a browser whose localStorage is full.
    browser.localStorage.failSetItem = true
    browser.localStorage.failRemoveItem = failing === 'setItem and removeItem'
    const two = page(browser)
    await two.clear.deleteAll()
    browser.localStorage.failSetItem = false
    browser.localStorage.failRemoveItem = false
    assert.equal(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY) === first, failing === 'setItem and removeItem', 'a stale marker survives only if it could not be removed')
    await two.library.save({ draft: memoir('new-1'), base: null })
    two.store.close()
    // A reload.
    const three = page(browser)
    const opened = await three.clear.open()
    assert.equal(opened.replayed, false)
    assert.deepEqual((await three.library.list()).summaries.map(({ id }) => id), ['new-1'], `${failing}: the new save is still there`)
    assert.equal(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY), null)
  }
})

test('when the marker cannot be written, an older one is removed; step 5 removes the key whatever it holds', async () => {
  const { browser } = await seeded({ localStorage: false })
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
  const stale = browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY)
  const seen: Array<string | null> = []
  browser.localStorage.failSetItem = true
  browser.localStorage.afterWrite = () => seen.push(browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY))
  await page(browser).clear.deleteAll()
  assert.ok(stale)
  assert.equal(seen.includes(stale), false, 'the stale marker was removed at the start')
  // Step 5 with a marker someone else wrote in between.
  browser.localStorage.failSetItem = false
  browser.localStorage.afterWrite = null
  const other = await seeded({ localStorage: false })
  other.browser.localStorage.afterWrite = (entry) => {
    if (entry === `set ${LIBRARY_PENDING_CLEAR_KEY}`) other.browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
  }
  await page(other.browser).clear.deleteAll()
  assert.equal(other.browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY), null)
})

// ---------------------------------------------------------------------------------------------------
// Failures after step 1, and the write gate

test('a failure with part of it done is a PartialArchiveClearError, writes are refused, and open() finishes it', async () => {
  // The library's own commit fails (the second commit there: the first was the intent). memoir.client was cleared.
  const { browser, fake } = await seeded()
  const one = page(browser)
  fake.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, error: 'QuotaExceededError' })
  await assert.rejects(one.clear.deleteAll(), (error: unknown) => {
    assert.ok(error instanceof PartialArchiveClearError)
    assert.equal(((error as Error).cause as Error).name, 'QuotaExceededError')
    return true
  })
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY), 'the intent stays')
  await assert.rejects(one.library.save({ draft: memoir('late'), base: null }), LibraryClearPendingError)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values().some((record) => (record as { id: string }).id === 'late'), false)
  const opened = await page(browser).clear.open()
  assert.equal(opened.replayed, true)
  await assertCleared(browser, 'authoritative')
})

test('after step 1 Delete all never says "nothing changed": with nothing cleared it is LibraryClearIncompleteError, and the next open finishes it', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  // Nothing can be cleared: memoir.client neither clears nor deletes, and the library's own commit fails too.
  const rules = [
    fake.failCommit({ db: CLIENT, mode: 'readwrite', count: Infinity, error: 'QuotaExceededError' }),
    fake.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, error: 'QuotaExceededError' }),
  ]
  await assert.rejects(page(browser, { client: withoutDelete(fake.indexedDB) }).clear.deleteAll(), (error: unknown) => {
    assert.ok(error instanceof LibraryClearIncompleteError)
    assert.ok(!(error instanceof PartialArchiveClearError))
    assert.match((error as Error).message, /next time Memoir opens/)
    return true
  })
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY))
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'nothing was cleared')
  for (const rule of rules) rule.remove()
  await page(browser).clear.open()
  await assertCleared(browser, 'authoritative')
})

test('a second Delete all while one is pending finishes that one (same marker)', async () => {
  const { browser, fake } = await seeded()
  const rule = fake.failCommit({ db: CLIENT, mode: 'readwrite', count: Infinity })
  await assert.rejects(page(browser, { client: withoutDelete(fake.indexedDB) }).clear.deleteAll())
  const pending = metaValue(fake, CLEAR_INTENT_KEY) as ClearIntent
  rule.remove()
  const result = await page(browser).clear.deleteAll()
  assert.equal(result.resumed, true)
  assert.equal(result.marker, pending.marker)
  await assertCleared(browser, 'authoritative')
})

// ---------------------------------------------------------------------------------------------------
// A step that never works must not wedge the library (3.11, as built)

test('step 3 failing for good: the library is still cleared, the intent stays (clientPending), both layouts refuse writes, and open() finishes it', async () => {
  for (const mode of ['authoritative', 'not-authoritative'] as const) {
    const { browser, fake } = await seeded({ authoritative: mode === 'authoritative' })
    installWindow(browser)
    const rule = fake.failCommit({ db: CLIENT, mode: 'readwrite', count: Infinity, error: 'QuotaExceededError' })
    const one = page(browser, { client: withoutDelete(fake.indexedDB) })
    await assert.rejects(one.clear.deleteAll(), (error: unknown) => {
      assert.ok(error instanceof PartialArchiveClearError, `${mode}: one layout cleared, the other not`)
      assert.equal(((error as Error).cause as Error).name, 'QuotaExceededError')
      return true
    })
    // The library holds nothing of what was deleted.
    for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE, STORE_TOMBSTONES]) assert.equal(fake.view(LIBRARY_DB_NAME, name).size, 0, `${mode}: ${name}`)
    for (const key of ['salvage-index', 'restored-copies', 'notices', 'scrub']) assert.equal(metaValue(fake, key), undefined, `${mode}: ${key}`)
    assert.equal(((metaValue(fake, 'library') as LibraryMeta).stats).memoirs, 0)
    // The intent says what is left to do; there is no receipt yet.
    const intent = metaValue(fake, CLEAR_INTENT_KEY) as ClearIntent
    assert.equal(intent.clientPending, true)
    assert.equal(metaValue(fake, CLEAR_RECEIPT_KEY), undefined)
    // memoir.client still holds the old data, and the old layout is closed to writes until it has been cleared.
    assert.ok(fake.view(CLIENT, ARCHIVE).size > 0)
    await assert.rejects(updateArchive((memoirs) => [...memoirs, memoir('sneaked-in')]), LibraryClearPendingError)
    await assert.rejects(one.library.save({ draft: memoir('late'), base: null }), LibraryClearPendingError)
    // open() tries step 3 again; while it fails it rejects and the state stays.
    await assert.rejects(page(browser, { client: withoutDelete(fake.indexedDB) }).clear.open(), PartialArchiveClearError)
    assert.ok(metaValue(fake, CLEAR_INTENT_KEY))
    rule.remove()
    const opened = await page(browser).clear.open()
    assert.equal(opened.replayed, true)
    await assertCleared(browser, mode)
    await updateArchive((memoirs) => memoirs)
  }
})

test('memoir.client that cannot be opened is deleted instead, and the sentinel is made again', async () => {
  const { browser, fake } = await seeded()
  let opens = 0
  fake.failOpen = (name) => name === CLIENT && (opens += 1) === 1
  const result = await page(browser).clear.deleteAll()
  assert.equal(result.mode, 'authoritative')
  assert.equal(opens >= 2, true, 'it was opened again after the delete')
  await assertCleared(browser, 'authoritative')
})

test('memoir.client that cannot be committed to is deleted instead (not authoritative: nothing is made again)', async () => {
  const { browser, fake } = await seeded({ authoritative: false })
  fake.failCommit({ db: CLIENT, mode: 'readwrite', error: 'UnknownError' })
  await page(browser).clear.deleteAll()
  assert.deepEqual(fake.databaseNames().includes(CLIENT), false)
  const meta = metaValue(fake, 'library') as LibraryMeta
  assert.equal(meta.authoritative, false)
  assert.equal(metaValue(fake, CLEAR_INTENT_KEY), undefined)
  assert.ok(metaValue(fake, CLEAR_RECEIPT_KEY))
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
})

test('memoir.client that cannot be opened at all (failOpen), with deleting refused too, is finished by a later open()', async () => {
  const { browser, fake } = await seeded()
  fake.failOpen = (name) => name === CLIENT
  await assert.rejects(page(browser, { client: withoutDelete(fake.indexedDB) }).clear.deleteAll(), PartialArchiveClearError)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal((await page(browser).library.list()).clearPending, true)
  fake.failOpen = false
  await page(browser).clear.open()
  await assertCleared(browser, 'authoritative')
})

test('a localStorage that throws does not stop Delete all; the keys it could not remove are reported', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  const result = await page(browser, { localStorage: brokenStorage }).clear.deleteAll()
  assert.deepEqual(result.localKeysLeft.sort(), ['memoir.archive.corrupt', 'memoir.archive.pending-clear', 'memoir.archive.v1', 'memoir.archive.v2'])
  assert.equal(metaValue(fake, CLEAR_INTENT_KEY), undefined)
  assert.ok(metaValue(fake, CLEAR_RECEIPT_KEY))
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.deepEqual(fake.view(CLIENT, ARCHIVE).keys(), [LIVE])
  // Replay with the same broken storage finishes too.
  const crashed = await seeded({ localStorage: false })
  crashed.fake.crashAfterCommit(2)
  assert.equal((await crashed.fake.runUntilCrash(page(crashed.browser, { localStorage: brokenStorage }).clear.deleteAll())).crashed, true)
  crashed.fake.restart()
  const opened = await page(crashed.browser, { localStorage: brokenStorage }).clear.open()
  assert.equal(opened.replayed, true)
  assert.equal(crashed.fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal(metaValue(crashed.fake, CLEAR_INTENT_KEY), undefined)
})

/** A connection that never closes by itself: no `versionchange` handler, as a tab that is stuck or busy has. */
function openRaw(fake: FakeIdb, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = fake.indexedDB.open(name, 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Resolves with what `promise` settles with, or with 'frozen' if it has not settled in `ms`. */
function orFrozen<T>(promise: Promise<T>, ms = 3000): Promise<{ value: T } | { error: unknown } | 'frozen'> {
  return Promise.race([
    promise.then((value) => ({ value }), (error: unknown) => ({ error })),
    new Promise<'frozen'>((resolve) => setTimeout(() => resolve('frozen'), ms)),
  ])
}

test('a memoir.client that another connection never lets go of does not freeze open(): the step times out, the clear stays pending, the lock is released', { timeout: 30_000 }, async () => {
  const { browser, fake } = await seeded({ authoritative: false, localStorage: false })
  const held = await openRaw(fake, CLIENT)
  const rule = fake.failCommit({ db: CLIENT, mode: 'readwrite', count: Infinity, error: 'UnknownError' })
  const one = page(browser, { clientTimeoutMs: 30 })
  // Step 3 cannot commit, and deleting the database is blocked by the connection above (and stays queued).
  await assert.rejects(one.clear.deleteAll(), PartialArchiveClearError)
  // The next open() would wait behind the queued delete for ever; it gives that step up and says the clear is unfinished.
  const outcome = await orFrozen(one.clear.open())
  assert.notEqual(outcome, 'frozen', 'open() came back')
  assert.ok(typeof outcome === 'object' && 'error' in outcome)
  assert.ok(outcome.error instanceof PartialArchiveClearError)
  assert.ok(((outcome.error as Error).cause) instanceof ClientTimeoutError)
  // The Web Lock was released, so the tab is not frozen: the library answers, and says the clear is pending.
  const listed = await orFrozen(one.library.list())
  assert.notEqual(listed, 'frozen')
  assert.ok(typeof listed === 'object' && 'value' in listed && listed.value.clearPending === true)
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY))
  // The other tab lets go: the next open() finishes it.
  held.close()
  rule.remove()
  const done = await orFrozen(page(browser, { clientTimeoutMs: 1000 }).clear.open())
  assert.notEqual(done, 'frozen')
  await assertCleared(browser, 'not-authoritative')
})

test('detection gives up on a memoir.client it cannot open in time and releases the lock', { timeout: 30_000 }, async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  const held = await openRaw(fake, CLIENT)
  // Someone's delete is waiting for `held`, and every open queues behind it.
  fake.indexedDB.deleteDatabase(CLIENT)
  const one = page(browser, { clientTimeoutMs: 30 })
  const outcome = await orFrozen(one.clear.open())
  assert.notEqual(outcome, 'frozen', 'open() came back')
  assert.ok(typeof outcome === 'object' && 'value' in outcome)
  assert.equal(outcome.value.checked, false)
  assert.equal(outcome.value.raised, false)
  assert.equal(outcome.value.sentinelWritten, false)
  const listed = await orFrozen(one.library.list())
  assert.notEqual(listed, 'frozen')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'nothing was touched')
  held.close()
})

// ---------------------------------------------------------------------------------------------------
// The old layout while a clear is pending (3.11, as built)

test('old-layout writes (storage.ts) are refused while an intent is pending, or a v2 marker has no receipt; reads still work', async () => {
  const { browser, fake } = await seeded({ authoritative: false, localStorage: false })
  installWindow(browser)
  // An intent.
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: SEEDED_AT, mode: 'not-authoritative' })
  await assert.rejects(updateArchive((memoirs) => memoirs), LibraryClearPendingError)
  fake.view(LIBRARY_DB_NAME, STORE_META).delete(CLEAR_INTENT_KEY)
  await updateArchive((memoirs) => memoirs)
  // A marker with no receipt (and no intent).
  browser.localStorage.data.set(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
  await assert.rejects(updateArchive((memoirs) => memoirs), LibraryClearPendingError)
  // A marker beside a receipt is a finished Delete all's leftover.
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker: `v2:${newId()}`, at: SEEDED_AT })
  await updateArchive((memoirs) => memoirs)
})

test('looking for a pending clear never creates memoir.library', async () => {
  const browser = createFakeBrowser()
  browser.idb.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [] }] })
  installWindow(browser)
  await updateArchive(() => [memoir('a')])
  assert.deepEqual(browser.idb.databaseNames(), [CLIENT])
})

// ---------------------------------------------------------------------------------------------------
// What a pending clear shows (3.11, as built)

test('while an intent is pending list() says clearPending and shows nothing; load, loadAsset, readSalvage and each refuse', async () => {
  const { browser, fake } = await seeded()
  const one = page(browser)
  const before = await one.library.list()
  assert.equal(before.summaries.length, 1)
  assert.equal(before.clearPending, undefined)
  const [salvaged] = await one.library.listSalvage()
  assert.ok(salvaged)
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: SEEDED_AT, mode: 'authoritative' })
  const report = await one.library.list()
  assert.equal(report.clearPending, true)
  assert.deepEqual(report.summaries, [])
  assert.deepEqual(report.unreadable, [])
  assert.deepEqual(report.notices, [])
  assert.deepEqual(await one.library.listSalvage(), [])
  await assert.rejects(one.library.load('a'), LibraryClearPendingError)
  await assert.rejects(one.library.loadAsset('a', 'asset-1'), LibraryClearPendingError)
  await assert.rejects(one.library.readSalvage(salvaged.key), LibraryClearPendingError)
  await assert.rejects(async () => {
    for await (const item of one.library.each()) void item
  }, LibraryClearPendingError)
  await one.clear.open()
  const after = await one.library.list()
  assert.equal(after.clearPending, undefined)
  assert.deepEqual(after.summaries, [])
})

// ---------------------------------------------------------------------------------------------------
// A library record this build cannot read (3.11, as built)

test('Delete all in a library whose record cannot be read clears both layouts, writes no sentinel and leaves a fresh not-authoritative record', async () => {
  for (const damage of [{ format: 1 }, 'junk', { format: 1, authoritative: true }] as const) {
    const { browser, fake } = await seeded()
    fake.view(LIBRARY_DB_NAME, STORE_META).set('library', damage)
    const result = await page(browser).clear.deleteAll()
    assert.equal(result.mode, 'not-authoritative')
    await assertCleared(browser, 'not-authoritative', JSON.stringify(damage))
    const meta = metaValue(fake, 'library') as LibraryMeta
    assert.equal(meta.origin, 'fresh')
    assert.equal(meta.format, 1)
  }
})

// ---------------------------------------------------------------------------------------------------
// A stale tab (3.6 watermark)

test('a save of a memoir that Delete all removed, from a copy older than clearedAt, is refused; a newer copy is a deliberate new write', async () => {
  const { browser, fake } = await seeded()
  const stale = page(browser)
  const base = await stale.library.load('a')
  assert.ok(base)
  await page(browser).clear.deleteAll()
  await assert.rejects(stale.library.save({ draft: { ...base, title: 'Edited in a stale tab', updatedAt: '2030-01-01T00:00:00.000Z' }, base }), (error: unknown) => {
    assert.ok(error instanceof LibraryClearedBaseError)
    assert.equal((error as LibraryClearedBaseError).id, 'a')
    return true
  })
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0, 'nothing came back')
  // A new memoir (no base) is fine, and so is a copy made after the Delete all, after someone removed it.
  const fresh = (await stale.library.save({ draft: memoir('fresh', { updatedAt: '2031-01-01T00:00:00.000Z' }), base: null })).saved
  const listed = (await stale.library.list()).summaries.find(({ id }) => id === 'fresh')
  assert.ok(listed)
  await stale.library.remove('fresh', listed.updatedAt, listed.rev)
  await stale.library.save({ draft: { ...fresh, title: 'Again', updatedAt: '2032-01-01T00:00:00.000Z' }, base: fresh })
  assert.deepEqual((await stale.library.list()).summaries.map(({ id }) => id), ['fresh'])
})

// ---------------------------------------------------------------------------------------------------
// What is left, through the API

test('after Delete all, list() shows no unreadable titles and no salvage, in both modes', async () => {
  for (const authoritative of [true, false]) {
    const { browser, fake } = await seeded({ authoritative })
    const one = page(browser)
    const before = await one.library.list()
    assert.deepEqual(before.unreadable, [{ id: 'bad', title: 'Secret title' }], 'seeded: the salvage shows')
    await one.clear.deleteAll()
    const report = await one.library.list()
    assert.deepEqual(report.unreadable, [])
    assert.deepEqual(report.summaries, [])
    assert.deepEqual(await one.library.listSalvage(), [])
    assert.equal(metaValue(fake, 'salvage-index'), undefined)
    assert.equal(metaValue(fake, 'restored-copies'), undefined)
    assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).size, 0)
  }
})

test('the sentinel exists only in the authoritative mode', async () => {
  const auth = await seeded({ authoritative: true })
  await page(auth.browser).clear.deleteAll()
  assert.ok(auth.fake.view(CLIENT, ARCHIVE).get(LIVE))
  assert.equal((metaValue(auth.fake, 'library') as LibraryMeta).authoritative, true)
  const plain = await seeded({ authoritative: false })
  await page(plain.browser).clear.deleteAll()
  assert.equal(plain.fake.view(CLIENT, ARCHIVE).get(LIVE), undefined)
  assert.equal(plain.fake.view(CLIENT, ARCHIVE).size, 0)
  assert.equal((metaValue(plain.fake, 'library') as LibraryMeta).authoritative, false)
})

test('the sentinel is a valid library for every older build, with the reserved notice memoir and the v4 mark', () => {
  const sentinel = buildSentinel({ at: SEEDED_AT, migrationId: 'm1' })
  const report = parseArchiveReport(sentinel)
  assert.deepEqual(report.memoirs.map(({ id }) => id), [NOTICE_MEMOIR_ID])
  assert.deepEqual(report.unreadable, [])
  assert.equal('sealedUntil' in sentinel.memoirs[0], false)
  assert.deepEqual(sentinel.v4, { migrationId: 'm1', at: SEEDED_AT })
})

// ---------------------------------------------------------------------------------------------------
// An older build's Delete all (3.11)

/** The state an older build's Delete all leaves: `memoir.client` exists, its store is empty. */
function oldDeleteAll(fake: FakeIdb): void {
  fake.view(CLIENT, ARCHIVE).clear()
}

async function noticesOf(browser: Browser): Promise<Notice[]> {
  const probe = page(browser)
  const { notices } = await probe.library.list()
  probe.store.close()
  return notices
}

test('an older build\'s Delete all raises old-delete-all, once, and leaves the library alone', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  const opened = await page(browser).clear.open()
  assert.equal(opened.checked, true)
  assert.equal(opened.raised, true)
  assert.equal(opened.sentinelWritten, false)
  assert.equal(opened.replayed, false)
  const [notice] = opened.notices.filter(({ kind }) => kind === 'old-delete-all')
  assert.equal(notice.kind, 'old-delete-all')
  assert.equal((notice as Extract<Notice, { kind: 'old-delete-all' }>).state, 'open')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'the memoirs are still here')
  assert.equal(fake.view(CLIENT, ARCHIVE).size, 0, 'the sentinel is not written back without an answer')
  assert.deepEqual((await noticesOf(browser)).map(({ kind }) => kind).sort(), ['old-delete-all', 'old-held', 'quota'])
  const again = await page(browser).clear.open()
  assert.equal(again.raised, false)
  assert.deepEqual(again.notices, opened.notices, 'the notice is not re-raised or re-dated')
})

test('a notice that was answered comes back when an older build deletes again', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  await page(browser).clear.open()
  await page(browser).clear.keepAfterOldDeleteAll()
  oldDeleteAll(fake)
  const opened = await page(browser).clear.open()
  assert.equal(opened.raised, true)
  assert.deepEqual(opened.notices.filter(({ kind }) => kind === 'old-delete-all').map((notice) => (notice as { state: string }).state), ['open'])
})

test('old-delete-all needs all four conditions: authoritative', async () => {
  const { browser, fake } = await seeded({ authoritative: false, localStorage: false })
  oldDeleteAll(fake)
  const opened = await page(browser).clear.open()
  assert.equal(opened.checked, false)
  assert.equal(opened.raised, false)
  assert.equal(fake.view(CLIENT, ARCHIVE).size, 0, 'and no sentinel is written into a library that has not moved')
})

test('old-delete-all needs all four conditions: sentinelAt is set', async () => {
  const { browser, fake } = await seeded({ sentinelAt: false, localStorage: false })
  oldDeleteAll(fake)
  const opened = await page(browser).clear.open()
  assert.equal(opened.checked, true)
  assert.equal(opened.raised, false)
  assert.deepEqual((await noticesOf(browser)).filter(({ kind }) => kind === 'old-delete-all'), [])
})

test('old-delete-all needs all four conditions: no clear-receipt newer than sentinelAt', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker: `v2:${newId()}`, at: '2026-05-02T00:00:00.000Z' })
  assert.equal((await page(browser).clear.open()).raised, false)
  // A receipt that is not newer (older, or the same moment) does not stop it.
  fake.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_RECEIPT_KEY, { marker: `v2:${newId()}`, at: '2026-04-30T00:00:00.000Z' })
  assert.equal((await page(browser).clear.open()).raised, true)
})

test('old-delete-all needs all four conditions: memoir.client existed before this run; if this run created it, a sentinel is written quietly', async () => {
  const { browser, fake } = await seeded({ client: false, localStorage: false })
  const opened = await page(browser).clear.open()
  assert.equal(opened.checked, true)
  assert.equal(opened.sentinelWritten, true)
  assert.equal(opened.raised, false)
  assert.deepEqual(opened.notices.filter(({ kind }) => kind === 'old-delete-all'), [])
  const report = parseArchiveReport(fake.view(CLIENT, ARCHIVE).get(LIVE))
  assert.deepEqual(report.memoirs.map(({ id }) => id), [NOTICE_MEMOIR_ID])
  const meta = metaValue(fake, 'library') as LibraryMeta
  assert.notEqual(meta.sentinelAt, SEEDED_AT, 'sentinelAt moves to the new sentinel')
  // The next run finds a sentinel and is quiet.
  const next = await page(browser).clear.open()
  assert.equal(next.sentinelWritten, false)
  assert.equal(next.raised, false)
})

test('a database that was removed wholesale (not an older Delete all) is the same: a quiet sentinel', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  await new Promise<void>((resolve, reject) => {
    const request = fake.indexedDB.deleteDatabase(CLIENT)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
  const opened = await page(browser).clear.open()
  assert.equal(opened.sentinelWritten, true)
  assert.equal(opened.raised, false)
})

test('with the live record present nothing is raised (the sentinel, or a snapshot an older build saved)', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  assert.equal((await page(browser).clear.open()).raised, false)
  fake.view(CLIENT, ARCHIVE).set(LIVE, { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('older')] })
  assert.equal((await page(browser).clear.open()).raised, false)
})

test('after the new Delete all, an older build\'s Delete all is noticed (the receipt is not "newer" than the sentinel it wrote)', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  await page(browser).clear.deleteAll()
  assert.equal((await page(browser).clear.open()).raised, false)
  oldDeleteAll(fake)
  assert.equal((await page(browser).clear.open()).raised, true)
})

test('a v1 marker raises the same notice and is never replayed into the new library', async () => {
  const { browser, fake } = await seeded()
  // The old marker is present, the live record too: an older build's Delete all that has not run yet.
  const opened = await page(browser).clear.open()
  assert.equal(opened.raised, true)
  assert.equal(opened.replayed, false)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'no memoir is deleted')
  assert.equal(metaValue(fake, CLEAR_INTENT_KEY), undefined)
  assert.equal(metaValue(fake, CLEAR_RECEIPT_KEY), undefined)
  assert.equal(browser.localStorage.getItem('memoir.archive.pending-clear'), V1_MARKER, 'the marker waits for the answer')
  assert.equal(browser.localStorage.getItem('memoir.archive.v2') !== null, true, 'and so does the rest')
})

test('a v1 marker in a library that has not moved is left to the old layout', async () => {
  const { browser } = await seeded({ authoritative: false })
  const opened = await page(browser).clear.open()
  assert.equal(opened.raised, false)
  assert.equal(browser.localStorage.getItem('memoir.archive.pending-clear'), V1_MARKER)
})

test('Keep writes the sentinel back, removes the v1 marker and marks the notice kept', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  browser.localStorage.data.set('memoir.archive.pending-clear', V1_MARKER)
  oldDeleteAll(fake)
  const clear = page(browser, { localStorage: browser.localStorage as unknown as Storage }).clear
  await clear.open()
  await clear.keepAfterOldDeleteAll()
  const report = parseArchiveReport(fake.view(CLIENT, ARCHIVE).get(LIVE))
  assert.deepEqual(report.memoirs.map(({ id }) => id), [NOTICE_MEMOIR_ID])
  assert.equal(browser.localStorage.getItem('memoir.archive.pending-clear'), null)
  assert.deepEqual((await noticesOf(browser)).filter(({ kind }) => kind === 'old-delete-all').map((notice) => (notice as { state: string }).state), ['kept'])
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'the library is untouched')
  const meta = metaValue(fake, 'library') as LibraryMeta
  assert.notEqual(meta.sentinelAt, SEEDED_AT)
  const after = await page(browser).clear.open()
  assert.equal(after.raised, false)
})

test('Keep does not write over what an older build saved in the old record since', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  const clear = page(browser).clear
  await clear.open()
  const snapshot = { version: 3, updatedAt: SEEDED_AT, memoirs: [memoir('written-after')] }
  fake.view(CLIENT, ARCHIVE).set(LIVE, snapshot)
  await clear.keepAfterOldDeleteAll()
  assert.deepEqual(fake.view(CLIENT, ARCHIVE).get(LIVE), snapshot)
  assert.deepEqual((await noticesOf(browser)).filter(({ kind }) => kind === 'old-delete-all').map((notice) => (notice as { state: string }).state), ['kept'])
})

test('Keep can be repeated after a crash between its steps', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  await page(browser).clear.open()
  // Cut after the sentinel is back (the first commit of Keep), before the notice is marked.
  fake.crashAfterCommit(1)
  assert.equal((await fake.runUntilCrash(page(browser).clear.keepAfterOldDeleteAll())).crashed, true)
  fake.restart()
  assert.deepEqual((await noticesOf(browser)).filter(({ kind }) => kind === 'old-delete-all').map((notice) => (notice as { state: string }).state), ['open'])
  await page(browser).clear.keepAfterOldDeleteAll()
  assert.deepEqual((await noticesOf(browser)).filter(({ kind }) => kind === 'old-delete-all').map((notice) => (notice as { state: string }).state), ['kept'])
})

test('Remove all runs the new Delete all: everything goes, the v1 marker too, and the notice with it', async () => {
  const { browser, fake } = await seeded()
  const clear = page(browser).clear
  const opened = await clear.open()
  assert.equal(opened.raised, true)
  const result = await clear.removeAfterOldDeleteAll()
  assert.equal(result.mode, 'authoritative')
  await assertCleared(browser, 'authoritative')
  assert.equal(browser.localStorage.getItem('memoir.archive.pending-clear'), null)
  assert.ok(fake.view(CLIENT, ARCHIVE).get(LIVE))
})

test('Keep while a Delete all is pending is refused with LibraryClearPendingError and touches nothing; Remove all finishes that Delete all', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  oldDeleteAll(fake)
  const notice = async () => ((metaValue(fake, 'notices') ?? []) as Notice[]).filter(({ kind }) => kind === 'old-delete-all').map((one) => (one as { state: string }).state)
  assert.equal((await page(browser).clear.open()).raised, true)
  // A new Delete all that stopped after its first commit: the intent is in, nothing else has happened.
  fake.crashAfterCommit(1)
  assert.equal((await fake.runUntilCrash(page(browser).clear.deleteAll())).crashed, true)
  fake.restart()
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY))
  const before = JSON.stringify([metaValue(fake, 'library'), metaValue(fake, 'notices'), fake.view(CLIENT, ARCHIVE).keys()])

  // Keep is not an answer to give while everything is about to be removed: the typed refusal, so the facade can word it.
  const refused = await page(browser).clear.keepAfterOldDeleteAll().then(() => null, (error: unknown) => error)
  assert.ok(refused instanceof LibraryClearPendingError, String(refused))
  assert.equal(refused.name, 'LibraryClearPendingError')
  assert.equal(JSON.stringify([metaValue(fake, 'library'), metaValue(fake, 'notices'), fake.view(CLIENT, ARCHIVE).keys()]), before, 'nothing was written')
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY), 'the Delete all is still waiting for its replay')
  assert.deepEqual(await notice(), ['open'], 'the notice was not marked kept')
  assert.equal(fake.view(CLIENT, ARCHIVE).get(LIVE), undefined, 'and no sentinel went over the old record')

  // Remove all is a Delete all: it does not refuse, it finishes the one that was begun.
  const result = await page(browser).clear.removeAfterOldDeleteAll()
  assert.equal(result.resumed, true)
  await assertCleared(browser, 'authoritative')

  // After the replay the notice is gone with everything else, so there is nothing for Keep to answer.
  assert.deepEqual(await notice(), [])
})

// ---------------------------------------------------------------------------------------------------
// The watermark (3.6)

test('clearedAt is the watermark: nothing at or before it is imported (3.6), and with no Delete all there is none', async () => {
  const { browser, fake } = await seeded()
  const before = metaValue(fake, 'library') as LibraryMeta
  assert.equal(isOlderThanClear(before, '2026-01-01T00:00:00.000Z'), false)
  await page(browser).clear.deleteAll()
  const meta = metaValue(fake, 'library') as LibraryMeta
  assert.ok(meta.clearedAt)
  assert.equal(isOlderThanClear(meta, '2026-04-25T12:00:00.000Z'), true)
  assert.equal(isOlderThanClear(meta, meta.clearedAt), true, 'at the moment itself counts as before')
  assert.equal(isOlderThanClear(meta, new Date(Date.parse(meta.clearedAt) + 1).toISOString()), false)
  assert.equal(isOlderThanClear(null, 'x'), false)
})

test('after Delete all and a restore (the memoirs keep their old updatedAt), an ordinary delete in one tab leaves the other tab\'s save a deliberate new write', async () => {
  const { browser, fake } = await seeded()
  await page(browser).clear.deleteAll()
  const tabA = page(browser)
  const tabB = page(browser)
  const restored = memoir('r')
  const outcome = await tabA.library.merge([restored], { tombstones: 'ignore' })
  assert.equal(outcome.added, 1)
  const base = await tabB.library.load('r')
  assert.ok(base)
  assert.ok(isOlderThanClear(metaValue(fake, 'library') as LibraryMeta, base.updatedAt), 'the copy is older than clearedAt')
  const listed = (await tabA.library.list()).summaries.find(({ id }) => id === 'r')
  assert.ok(listed)
  assert.deepEqual((await tabA.library.remove('r', listed.updatedAt, listed.rev)).removed, true)
  assert.ok(fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).has('r'))
  // Tab B's save is not refused: a tombstone is an ordinary delete, which the single-delete rule covers.
  const saved = await tabB.library.save({ draft: { ...base, title: 'B edit', updatedAt: '2030-01-01T00:00:00.000Z' }, base })
  assert.equal(saved.saved.title, 'B edit')
  assert.deepEqual((await tabB.library.list()).summaries.map(({ id }) => id), ['r'])
})

// ---------------------------------------------------------------------------------------------------
// A residual risk of the old-delete-all rule (3.11, as built)

test('pinned: memoir.client removed wholesale and recreated, empty, by an older tab before open() looks, is taken for an older Delete all (Keep is the default and loses nothing)', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  await new Promise<void>((resolve, reject) => {
    const request = fake.indexedDB.deleteDatabase(CLIENT)
    request.onsuccess = () => resolve()
    request.onerror = () => reject(request.error)
  })
  // The older tab's own open: version 1, an empty `archive` store, before the new build's open() has run.
  fake.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records: [] }] })
  const clear = page(browser).clear
  const opened = await clear.open()
  assert.equal(opened.sentinelWritten, false)
  assert.equal(opened.raised, true, 'it cannot tell this from an older build\'s Delete all')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1, 'and does nothing but ask')
  await clear.keepAfterOldDeleteAll()
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
  assert.deepEqual(parseArchiveReport(fake.view(CLIENT, ARCHIVE).get(LIVE)).memoirs.map(({ id }) => id), [NOTICE_MEMOIR_ID])
})
