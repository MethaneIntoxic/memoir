// Phase D (docs/19, 3.11): Delete all and the pending-clear marker, on the in-house fake IndexedDB. A page is a
// store plus a library plus a clear; a crash and a restart make a new one on the same data. The crash sweeps walk
// every commit of the Delete all (before and after) and every localStorage write, in both modes, and demand that
// the replay on the next open ends in a fully cleared state.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import {
  buildSentinel,
  createLibraryClear,
  isLibraryPendingClearMarker,
  isOlderThanClear,
  LIBRARY_PENDING_CLEAR_KEY,
  MIGRATION_ATTEMPTS_KEY,
  MIGRATION_BLOCKED_KEY,
} from './library-clear.ts'
import { createLibrary } from './library-ops.ts'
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
import { parseArchiveReport, PartialArchiveClearError } from './storage.ts'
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

type LocalOption = { localStorage?: Storage | null }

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
    indexedDB: browser.idb.indexedDB,
    localStorage: local,
    now,
    createId: newId,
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
  await one.library.ensure({ origin: authoritative ? 'migrated' : 'fresh', authoritative, ...(authoritative ? { migrationId: 'm1' } : {}) })
  await one.library.save({ draft: memoir('a'), base: null })
  await one.library.save({ draft: memoir('b'), base: null })
  const listed = await one.library.list()
  const b = listed.summaries.find(({ id }) => id === 'b')
  assert.ok(b)
  await one.library.remove('b', b.updatedAt, b.rev)
  await one.library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'bad', raw: { id: 'bad', title: 'Secret title' } }])
  const meta = fake.view(LIBRARY_DB_NAME, STORE_META)
  const current = meta.get('library') as LibraryMeta
  meta.set('library', { ...current, ...(authoritative && sentinelAt ? { sentinelAt: SEEDED_AT } : {}) })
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
    mode === 'authoritative' ? ['clear-receipt', 'library'] : ['clear-receipt', 'library', 'migration'],
    at('no title, id or marker is left in meta'),
  )
  if (mode === 'not-authoritative') assert.deepEqual(metaValue(fake, 'migration'), { state: 'idle' }, at('the migration state is reset'))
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

test('a pending intent is replayed in its recorded mode', async () => {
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

// ---------------------------------------------------------------------------------------------------
// Failures after step 1, and the write gate

test('a failure with part of it done is a PartialArchiveClearError, writes are refused, and open() finishes it', async () => {
  for (const failing of ['client', 'library'] as const) {
    const { browser, fake } = await seeded()
    const one = page(browser)
    // The commits of the Delete all: 1 is the intent (library), then memoir.client, then the library again.
    if (failing === 'client') fake.failCommit({ db: CLIENT, mode: 'readwrite', error: 'QuotaExceededError' })
    else fake.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, error: 'QuotaExceededError' })
    await assert.rejects(one.clear.deleteAll(), (error: unknown) => {
      assert.ok(error instanceof PartialArchiveClearError)
      assert.equal(((error as Error).cause as Error).name, 'QuotaExceededError')
      return true
    })
    assert.ok(metaValue(fake, CLEAR_INTENT_KEY), `${failing}: the intent stays`)
    // Until the replay, nothing else is written: it would be wiped again.
    await assert.rejects(one.library.save({ draft: memoir('late'), base: null }), LibraryClearPendingError)
    assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values().some((record) => (record as { id: string }).id === 'late'), false)
    const opened = await page(browser).clear.open()
    assert.equal(opened.replayed, true)
    await assertCleared(browser, 'authoritative', failing)
  }
})

test('a failure with nothing cleared yet is the plain error, and the intent still finishes on the next open', async () => {
  const { browser, fake } = await seeded({ localStorage: false })
  fake.failCommit({ db: CLIENT, mode: 'readwrite', error: 'QuotaExceededError' })
  await assert.rejects(page(browser).clear.deleteAll(), (error: unknown) => {
    assert.ok(!(error instanceof PartialArchiveClearError))
    assert.equal((error as Error).name, 'QuotaExceededError')
    return true
  })
  assert.ok(metaValue(fake, CLEAR_INTENT_KEY))
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
  await page(browser).clear.open()
  await assertCleared(browser, 'authoritative')
})

test('a second Delete all while one is pending finishes that one (same marker)', async () => {
  const { browser, fake } = await seeded()
  fake.failCommit({ db: CLIENT, mode: 'readwrite' })
  await assert.rejects(page(browser).clear.deleteAll())
  const pending = metaValue(fake, CLEAR_INTENT_KEY) as ClearIntent
  const result = await page(browser).clear.deleteAll()
  assert.equal(result.resumed, true)
  assert.equal(result.marker, pending.marker)
  await assertCleared(browser, 'authoritative')
})

test('reads still work while a Delete all is pending, and every other write kind is refused', async () => {
  const { browser, fake } = await seeded()
  fake.failCommit({ db: CLIENT, mode: 'readwrite' })
  const one = page(browser)
  await assert.rejects(one.clear.deleteAll())
  const report = await one.library.list()
  assert.equal(report.summaries.length, 1)
  await assert.rejects(one.library.merge([memoir('m')]), LibraryClearPendingError)
  await assert.rejects(one.library.salvage([{ kind: 'unparsed-archive', source: 'inbox', reason: 'x', raw: 1 }]), LibraryClearPendingError)
  const only = report.summaries[0]
  await assert.rejects(one.library.remove(only.id, only.updatedAt, only.rev), LibraryClearPendingError)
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
