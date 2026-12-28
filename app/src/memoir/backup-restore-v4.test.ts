// Phase 5b (docs/19 4.2, 5.2): backup and restore on the new layout, through the flows the app runs (`runLibraryBackup`,
// `runLibraryRestore`) and the facade (`backup()`, `restore()`), on the in-house fake browser. 3c tested `each()` and `merge()`
// themselves; this file tests what 5b adds on top of them: the backup is a stream, the restore is one merge per memoir, and
// the words and the guards (Delete all, the layout that is not the library yet, two tabs) around them.
import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { installFakeNavigator } from '../test-support/fake-navigator.ts'
import {
  backupSourceWithUnsavedMemoir,
  createRestoreGuard,
  describeBackupOutcome,
  describeKeptSealed,
  describeRestoreOutcome,
  readArchiveWithUnsavedMemoir,
  runLibraryBackup,
  runLibraryRestore,
  type BackupOutcome,
  type RestoreOutcome,
} from './backup-flow.ts'
import { createLibraryBackup, readLibraryBackup } from './library-backup.ts'
import { createLibraryFacade, type FacadeOptions, type LibraryFacade } from './library-facade.ts'
import { createLibrary, LibraryNotAuthoritativeError, mergeProgressOf } from './library-ops.ts'
import type { Library } from './library-ops.ts'
import {
  CLEAR_INTENT_KEY,
  createLibraryStore,
  LIBRARY_DB_NAME,
  LIBRARY_PENDING_CLEAR_KEY,
  recordFromStored,
  STORE_ASSETS,
  STORE_META,
  STORE_MEMOIRS,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type { AssetRecord, LibraryMeta, MemoirRecord } from './library-store.ts'
import { BUILD } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const NOW = new Date('2026-12-02T09:30:00.000Z')
const TODAY = '2026-06-01'
const CLIENT = 'memoir.client'
const ARCHIVE = 'archive'
const LIVE = 'memoir.archive'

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
    today: () => TODAY,
    ...options,
  })
}

/** A library handle over the same data, to seed it and to look at it. */
function libraryOf(browser: Browser): { library: Library; close(): void } {
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const library = createLibrary({
    store,
    locks: browser.locks,
    IDBKeyRange: browser.idb.IDBKeyRange,
    now: () => new Date('2026-06-01T10:00:00.000Z'),
    today: () => TODAY,
    build: 'test-build',
  })
  return { library, close: () => store.close() }
}

function b64(text: string): string {
  return Buffer.from(text).toString('base64')
}

function audio(id: string): NonNullable<Memoir['musicTrack']> {
  return { kind: 'audio', name: `${id}.mp3`, dataUrl: `data:audio/mpeg;base64,${b64(`${id}-audio`)}` }
}

/** A memoir whose photos are real base64 (so a backup can pack them) and differ from memoir to memoir. */
function memoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  const base = createSampleMemoir()
  return {
    ...base,
    id,
    title: `Title of ${id}`,
    assets: base.assets.map((asset, index) => ({ ...asset, dataUrl: `data:image/jpeg;base64,${b64(`${id}-photo-${index}`)}` })),
    ...extra,
  }
}

/** Everything a backup keeps, at once: photos, audio, names, a feeling, the person's own words and a day. */
function richMemoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  return memoir(id, {
    musicTrack: audio(id),
    people: ['Mum', 'Sam'],
    places: ['Lisbon'],
    feeling: 'good',
    ownWords: 'Written by me, not the model.',
    dayDate: '2026-04-24',
    accentColor: '#aa5500',
    ...extra,
  })
}

async function seedV4(browser: Browser, held: Memoir[], options: { authoritative?: boolean } = {}): Promise<void> {
  const { library, close } = libraryOf(browser)
  await library.ensure({ origin: 'migrated', authoritative: true, migrationId: 'm1' })
  for (const one of held) await library.save({ draft: one, base: null })
  if (options.authoritative === false) {
    const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
    meta.set('library', { ...(meta.get('library') as LibraryMeta), authoritative: false })
  }
  close()
}

/** A record the way a later build may have stored it: unknown fields at every level, a writer stamp, a record key of its own. */
async function seedRaw(browser: Browser, raw: unknown, extra: Record<string, unknown> = {}): Promise<void> {
  const split = recordFromStored(raw)
  assert.ok(split)
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const { library } = { library: createLibrary({ store, locks: browser.locks, IDBKeyRange: browser.idb.IDBKeyRange, today: () => TODAY }) }
  await library.ensure({ origin: 'migrated', authoritative: true, migrationId: 'm1' })
  const handle = await store.open()
  await handle.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => {
    tx.objectStore(STORE_MEMOIRS).put({ ...split.record, ...extra })
    for (const asset of split.assets) tx.objectStore(STORE_ASSETS).put(asset)
  })
  store.close()
}

function withFutureFields(id: string, extra: Partial<Memoir> = {}): Record<string, unknown> {
  const base = memoir(id, extra)
  return {
    ...base,
    futureTop: { keep: id },
    sections: base.sections.map((section) => ({ ...section, futureSection: `${id}-section` })),
    assets: base.assets.map((asset) => ({ ...asset, futureAsset: true })),
    _w: { build: 'later-build', fields: ['title'] },
  }
}

function records(fake: FakeIdb): MemoirRecord[] {
  return fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values() as MemoirRecord[]
}

function recordOf(fake: FakeIdb, id: string): MemoirRecord {
  const found = records(fake).find((record) => record.id === id)
  assert.ok(found, `a record for ${id}`)
  return found
}

function assetsOf(fake: FakeIdb, id?: string): AssetRecord[] {
  const all = fake.view(LIBRARY_DB_NAME, STORE_ASSETS).values() as AssetRecord[]
  return id === undefined ? all : all.filter((asset) => asset.memoirId === id)
}

async function idsOf(library: Library): Promise<string[]> {
  return (await library.list()).summaries.map(({ id }) => id).sort()
}

/** The flow's backup, into memory: the file bytes the person would be handed. */
async function backUp(facade: LibraryFacade, extra: Partial<Parameters<typeof runLibraryBackup>[0]> = {}) {
  const delivered: Array<{ name: string; bytes: Uint8Array }> = []
  const recorded: string[] = []
  const outcome = await runLibraryBackup({
    now: NOW,
    source: () => facade.backup(),
    deliver: async (name, content) => {
      delivered.push({ name, bytes: content })
      return 'download'
    },
    recordBackup: (at) => {
      recorded.push(at.toISOString())
      return at.toISOString()
    },
    ...extra,
  })
  return { outcome, delivered, recorded }
}

function restoreInto(facade: LibraryFacade, bytes: Uint8Array | Blob, extra: Partial<Parameters<typeof runLibraryRestore>[0]> = {}): Promise<RestoreOutcome> {
  return runLibraryRestore({
    file: bytes instanceof Blob ? bytes : new Blob([bytes as BlobPart]),
    restore: (incoming, legacy, signal) => facade.restore(incoming, legacy, signal),
    ...extra,
  })
}

/** A backup file of memoirs as they are (what another device made). */
async function fileOf(memoirs: Memoir[]): Promise<Blob> {
  return (await createLibraryBackup(memoirs, NOW)).blob
}

function okRestore(outcome: RestoreOutcome): Extract<RestoreOutcome, { ok: true }> {
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.error)
  return outcome
}

function okBackup(outcome: BackupOutcome): Extract<BackupOutcome, { ok: true }> {
  assert.ok(outcome.ok, outcome.ok ? '' : outcome.error)
  return outcome
}

// ---------------------------------------------------------------------------------------------------
// A backup of the library is a stream

test('a round trip on the new layout: photos, audio, names, a sealed memoir and an opened capsule come back as they were, and the file is the same bytes again', async () => {
  const source = createFakeBrowser()
  await seedV4(source, [
    richMemoir('open', { updatedAt: '2026-05-02T08:00:00.000Z' }),
    memoir('plain', { updatedAt: '2026-05-03T08:00:00.000Z' }),
    richMemoir('sealed', { sealedUntil: '2999-01-01', updatedAt: '2026-05-04T08:00:00.000Z' }),
    memoir('opened', { capsuleOpenedOn: '2026-05-01', updatedAt: '2026-05-05T08:00:00.000Z' }),
  ])
  install(source)
  const from = tab(source)
  await from.start()

  const made = await backUp(from)
  const outcome = okBackup(made.outcome)
  assert.equal(outcome.savedCount, 4)
  assert.equal(made.delivered.length, 1)
  assert.deepEqual(made.recorded, [NOW.toISOString()], 'recorded once the file was handed over')
  const text = Buffer.from(made.delivered[0].bytes).toString('latin1')
  assert.match(text, /"format":"com\.memoir\.library-backup","version":2/, 'a sealed memoir makes it a version 2 file (3.10)')
  assert.match(text, /"sealed":\{"v":1,"memoir":/, 'and the sealed memoir is the envelope with its photos replaced inside it')
  assert.doesNotMatch(text, /data:image\/jpeg;base64/, 'no photo is inline in the file')

  // The file reads back as the same memoirs the library gives.
  const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
  assert.ok(read.ok)
  const reader = libraryOf(source)
  for (const id of ['open', 'plain', 'sealed', 'opened']) {
    assert.deepEqual(read.memoirs.find((one) => one.id === id), await reader.library.load(id), id)
  }

  // Into another device's empty library, through the restore flow: every memoir arrives whole.
  const target = createFakeBrowser()
  await seedV4(target, [])
  install(target)
  const into = tab(target)
  await into.start()
  const restored = okRestore(await restoreInto(into, made.delivered[0].bytes))
  assert.deepEqual([restored.added, restored.updated, restored.unchanged, restored.wrote], [4, 0, 0, true])
  const check = libraryOf(target)
  for (const id of ['open', 'plain', 'sealed', 'opened']) {
    assert.deepEqual(await check.library.load(id), await reader.library.load(id), `${id} is the same memoir`)
  }
  assert.equal(((await check.library.load('sealed')) as Memoir).sealedUntil, '2999-01-01', 'still sealed')
  assert.equal(((await check.library.load('open')) as Memoir).musicTrack?.kind, 'audio')
  assert.equal(assetsOf(target.idb, 'open').filter((asset) => asset.kind === 'photo').length, 3)
  assert.equal(assetsOf(target.idb, 'open').filter((asset) => asset.kind === 'audio').length, 1)

  // A backup of the restored library is the same file: nothing was lost or changed on the way.
  const again = await backUp(into)
  assert.deepEqual(Buffer.from(again.delivered[0].bytes), Buffer.from(made.delivered[0].bytes))
  reader.close()
  check.close()
})

test('a backup reads the library one memoir at a time: at each step only that memoir has been read, never the library', async () => {
  const browser = createFakeBrowser()
  const held = Array.from({ length: 10 }, (_, index) => memoir(`m${String(index + 1).padStart(2, '0')}`, { musicTrack: audio(`m${index}`) }))
  await seedV4(browser, held)
  install(browser)
  const facade = tab(browser)
  await facade.start()

  const counts = { assetGet: 0, assetBulk: 0, memoirGet: 0, memoirBulk: 0 }
  browser.idb.failOn((info) => {
    if (info.db !== LIBRARY_DB_NAME) return null
    if (info.store === STORE_ASSETS && info.op === 'get') counts.assetGet += 1
    if (info.store === STORE_ASSETS && (info.op === 'getAll' || info.op === 'openCursor')) counts.assetBulk += 1
    if (info.store === STORE_MEMOIRS && info.op === 'get') counts.memoirGet += 1
    if (info.store === STORE_MEMOIRS && (info.op === 'getAll' || info.op === 'openCursor')) counts.memoirBulk += 1
    return null
  })
  const photosAndAudio = 4
  const handedOver: Array<{ at: number; memoirs: number }> = []
  const made = await backUp(facade, {
    create: async (memoirs, at) => {
      assert.ok(!Array.isArray(memoirs), 'the writer is given a stream, not a list')
      async function* watched(): AsyncGenerator<Memoir, void, undefined> {
        for await (const one of memoirs as AsyncIterable<Memoir>) {
          handedOver.push({ at: counts.assetGet, memoirs: counts.memoirGet })
          yield one
        }
      }
      return createLibraryBackup(watched(), at)
    },
  })
  assert.equal(okBackup(made.outcome).savedCount, 10)
  assert.deepEqual(handedOver.map((entry) => entry.at), held.map((_, index) => photosAndAudio * (index + 1)), 'memoir k was handed over when 4k assets had been read')
  assert.deepEqual(handedOver.map((entry) => entry.memoirs), held.map((_, index) => index + 1), 'and k records')
  assert.equal(counts.assetBulk, 0, 'no asset store is read whole')
  assert.equal(counts.memoirBulk, 1, 'the one text read is the list that names what cannot be backed up')
  assert.equal(counts.assetGet, 10 * photosAndAudio, 'every asset exactly once')
})

test('a backup names what it could not include: a record that cannot be read, a memoir that lost a photo, and says how many are in', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b'), memoir('bad', { title: 'The damaged one' }), memoir('short')])
  // `bad` no longer validates; `short` lost one of its three photo records.
  const stored = browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const damaged = stored.get('bad') as { body: Record<string, unknown> }
  stored.set('bad', { ...damaged, body: { ...damaged.body, tone: 'not-a-tone' } })
  browser.idb.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['short', 'asset-2'])
  install(browser)
  const facade = tab(browser)
  await facade.start()

  const made = await backUp(facade)
  const outcome = okBackup(made.outcome)
  assert.equal(outcome.savedCount, 3, 'a, b and short')
  assert.deepEqual(outcome.unreadable, [{ id: 'bad', title: 'The damaged one' }])
  assert.equal(outcome.incomplete, 1)
  const words = describeBackupOutcome(outcome)
  assert.match(words.message, /^Backed up 3 memoirs\./)
  assert.ok(words.details?.some((detail) => /couldn't be read and wasn't included/.test(detail.text) && detail.items.includes('The damaged one')))
  assert.ok(words.details?.some((detail) => /Some photos or recordings of 1 memoir aren't on this device, so they're not in the backup/.test(detail.text)))
  const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
  assert.ok(read.ok)
  assert.deepEqual(read.memoirs.find(({ id }) => id === 'short')?.assets.map(({ id }) => id), ['asset-1', 'asset-3'], 'the photos it has are in the file')
  assert.equal(recordOf(browser.idb, 'bad').id, 'bad', 'and nothing stored was touched')
})

test('a backup is refused, and nothing is handed over or recorded, while a Delete all is pending or the library is closed to this build', async () => {
  const pending = createFakeBrowser()
  await seedV4(pending, [memoir('a'), memoir('b')])
  install(pending)
  const facade = tab(pending)
  await facade.start()
  pending.idb.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T00:00:00.000Z', mode: 'authoritative' })
  const refused = await backUp(facade)
  assert.deepEqual(refused.outcome, { ok: false, error: "Couldn't read your library. Try again." })
  assert.equal(refused.delivered.length + refused.recorded.length, 0)
  assert.equal(facade.state().clear?.kind, 'unfinished', 'and the app is told why')

  // A Delete all that cleared everything and did not finish: an empty library is no reason to say "nothing to back up".
  const emptied = createFakeBrowser()
  await seedV4(emptied, [])
  install(emptied)
  const hollow = tab(emptied)
  await hollow.start()
  emptied.idb.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T00:00:00.000Z', mode: 'authoritative' })
  assert.deepEqual((await backUp(hollow)).outcome, { ok: false, error: "Couldn't read your library. Try again." })

  const newer = createFakeBrowser()
  await seedV4(newer, [memoir('a')])
  const meta = newer.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), format: 2 })
  install(newer)
  const closed = tab(newer)
  await closed.start()
  const result = await backUp(closed)
  assert.deepEqual(result.outcome, { ok: false, error: "Couldn't read your library. Try again." })
  assert.equal(result.delivered.length + result.recorded.length, 0, 'never an empty file for a library nobody could read')
})

test('a Delete all that begins while a backup is being read stops it: no file, no recorded time', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, Array.from({ length: 6 }, (_, index) => memoir(`m${index}`)))
  install(browser)
  const facade = tab(browser)
  await facade.start()
  let reads = 0
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'get' && (reads += 1) === 3) {
      browser.idb.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T00:00:00.000Z', mode: 'authoritative' })
    }
    return null
  })
  const made = await backUp(facade)
  assert.deepEqual(made.outcome, { ok: false, error: "Couldn't read your library. Try again." })
  assert.equal(made.delivered.length + made.recorded.length, 0)
  assert.ok(reads >= 3 && reads < 6, 'it stopped part way')
})

test('a library with nothing in it says so, whether it is a list or a stream', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const made = await backUp(facade)
  assert.deepEqual(made.outcome, { ok: false, error: 'There is nothing to back up yet.' })
  assert.equal(made.delivered.length, 0)
})

test('an unsaved edit goes into the file of a library that is read as a stream: in its stored memoir\'s place, or as a copy when a newer one is stored, or last when it is new', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a', { updatedAt: '2026-05-01T00:00:00.000Z' }), memoir('b', { updatedAt: '2026-05-10T00:00:00.000Z' }), memoir('c', { updatedAt: '2026-05-01T00:00:00.000Z' })])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const titles = async (unsaved: { memoir: Memoir; base: Memoir | null }) => {
    let streamed = false
    const made = await backUp(facade, {
      source: async () => {
        const source = await backupSourceWithUnsavedMemoir(unsaved)()
        streamed = !Array.isArray(source.memoirs)
        return source
      },
    })
    assert.ok(streamed, 'still a stream')
    const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
    assert.ok(read.ok)
    return { ids: read.memoirs.map(({ id }) => id), byId: new Map(read.memoirs.map((one) => [one.id, one])), outcome: okBackup(made.outcome) }
  }

  // Newer than the stored copy, with its base: it replaces the stored memoir.
  const a = (await createLibraryFor(browser)).stored('a')
  const edited = { ...a, title: 'Edited a', updatedAt: '2026-05-20T00:00:00.000Z' }
  const first = await titles({ memoir: edited, base: a })
  assert.deepEqual(first.ids, ['a', 'b', 'c'])
  assert.equal(first.byId.get('a')?.title, 'Edited a')
  assert.equal(first.outcome.editCopy, undefined)

  // A newer copy is stored (b, 10 May) and the edit is older, with no base to merge from: both are kept.
  const stale = { ...memoir('b'), title: 'Stale edit of b', updatedAt: '2026-05-02T00:00:00.000Z' }
  const second = await titles({ memoir: stale, base: null })
  assert.equal(second.ids.length, 4)
  assert.equal(second.byId.get('b')?.title, 'Title of b', 'the stored copy is kept')
  assert.equal(second.outcome.editCopy, 'Stale edit of b')
  assert.ok([...second.byId.keys()].some((id) => id.startsWith('b-edit-')))

  // A memoir that was never saved goes in, last.
  const third = await titles({ memoir: memoir('new'), base: null })
  assert.deepEqual(third.ids, ['a', 'b', 'c', 'new'])

  // The same decisions as the list version makes for the old layout, over the same library.
  const list = await readArchiveWithUnsavedMemoir({ memoir: stale, base: null }, async () => ({ memoirs: [a, memoir('b', { updatedAt: '2026-05-10T00:00:00.000Z' })], unreadable: [] }))()
  assert.equal(list.editCopy, 'Stale edit of b')
})

test('an unsaved edit is placed against the copy the stream gives: a memoir that lost a photo is not "not stored", and a save in another tab since the backup began counts', async () => {
  // (a) `load` refuses a memoir that lost a photo, so a look before the stream would find nothing and the edit would replace a newer copy.
  const lost = createFakeBrowser()
  await seedV4(lost, [memoir('a', { updatedAt: '2026-05-10T00:00:00.000Z' })])
  lost.idb.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['a', 'asset-2'])
  install(lost)
  const facade = tab(lost)
  await facade.start()
  const stale = { ...memoir('a'), title: 'Stale edit of a', updatedAt: '2026-05-02T00:00:00.000Z' }
  const made = await backUp(facade, { source: backupSourceWithUnsavedMemoir({ memoir: stale, base: null }) })
  const outcome = okBackup(made.outcome)
  assert.equal(outcome.editCopy, 'Stale edit of a', 'the newer stored copy was seen')
  const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
  assert.ok(read.ok)
  assert.equal(read.memoirs.find(({ id }) => id === 'a')?.title, 'Title of a', 'and it is in the file, not replaced')
  assert.equal(read.memoirs.length, 2)

  // (b) Another tab saves after the backup has begun and before the stream reaches that memoir.
  const raced = createFakeBrowser()
  await seedV4(raced, [memoir('a', { updatedAt: '2026-05-01T00:00:00.000Z' }), memoir('b', { updatedAt: '2026-05-01T00:00:00.000Z' })])
  install(raced)
  const second = tab(raced)
  await second.start()
  const base = (await createLibraryFor(raced)).stored('a')
  const edit = { ...base, title: 'Edited a', updatedAt: '2026-05-20T00:00:00.000Z' }
  const source = await backupSourceWithUnsavedMemoir({ memoir: edit, base })()
  const other = libraryOf(raced)
  const saved = await other.library.save({ draft: { ...base, summary: 'Summary from the other tab', updatedAt: '2026-05-25T00:00:00.000Z' }, base })
  assert.ok(saved, 'the other tab saved')
  other.close()
  const made2 = await backUp(second, { source: async () => source })
  okBackup(made2.outcome)
  const read2 = await readLibraryBackup(new Blob([made2.delivered[0].bytes as BlobPart]))
  assert.ok(read2.ok)
  const inFile = read2.memoirs.find(({ id }) => id === 'a')
  assert.equal(inFile?.title, 'Edited a', 'the edit is in')
  assert.equal(inFile?.summary, 'Summary from the other tab', 'and so is what the other tab saved since')
})

test('an unsaved edit is not merged into a stored copy that lost a photo: the photo only the edit holds stays in the file', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a', { updatedAt: '2026-05-01T00:00:00.000Z' })])
  browser.idb.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['a', 'asset-2'])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const whole = memoir('a', { updatedAt: '2026-05-01T00:00:00.000Z' })
  const assetsInFile = async (made: Awaited<ReturnType<typeof backUp>>, id: string) => {
    const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
    assert.ok(read.ok)
    return read.memoirs.filter((one) => one.id === id || id === '*').map((one) => ({ id: one.id, title: one.title, assets: one.assets.map(({ id: assetId }) => assetId) }))
  }

  // The edit is newer and holds all three photos: it stands whole, and the file has the photo the stored copy lost.
  const edit = { ...whole, title: 'Edited a', updatedAt: '2026-05-20T00:00:00.000Z' }
  const made = await backUp(facade, { source: backupSourceWithUnsavedMemoir({ memoir: edit, base: whole }) })
  const outcome = okBackup(made.outcome)
  assert.deepEqual(await assetsInFile(made, 'a'), [{ id: 'a', title: 'Edited a', assets: ['asset-1', 'asset-2', 'asset-3'] }])
  assert.equal(outcome.incomplete ?? 0, 0, 'what is in the file is whole')
  assert.equal(outcome.editCopy, undefined)

  // The stored copy is newer: it stays as it is (without the photo) and the edit goes in beside it, with its photo.
  const older = { ...whole, title: 'Older edit of a', updatedAt: '2026-04-20T00:00:00.000Z' }
  const second = await backUp(facade, { source: backupSourceWithUnsavedMemoir({ memoir: older, base: whole }) })
  const outcome2 = okBackup(second.outcome)
  const files = await assetsInFile(second, '*')
  assert.equal(files.length, 2)
  assert.deepEqual(files.find(({ id }) => id === 'a'), { id: 'a', title: 'Title of a', assets: ['asset-1', 'asset-3'] })
  assert.deepEqual(files.find(({ id }) => id !== 'a')?.assets, ['asset-1', 'asset-2', 'asset-3'])
  assert.equal(outcome2.editCopy, 'Older edit of a')
  assert.equal(outcome2.incomplete, 1, 'the stored copy is in the file without its photo')
})

test('a stored memoir that has the id the edit\'s copy would take: replaced when the copy is made, kept when it is not, and kept when the edit is new', async () => {
  const copyIdOf = (edit: Memoir) => `${edit.id}-edit-${edit.updatedAt.replace(/[^0-9A-Za-z]/g, '')}`
  const stale = { ...memoir('m'), title: 'Stale edit of m', updatedAt: '2026-05-02T00:00:00.000Z' }
  const copyId = copyIdOf(stale)
  const run = async (held: Memoir[], unsaved: { memoir: Memoir; base: Memoir | null }) => {
    const browser = createFakeBrowser()
    await seedV4(browser, held)
    install(browser)
    const facade = tab(browser)
    await facade.start()
    const made = await backUp(facade, { source: backupSourceWithUnsavedMemoir(unsaved) })
    const outcome = okBackup(made.outcome)
    const read = await readLibraryBackup(new Blob([made.delivered[0].bytes as BlobPart]))
    assert.ok(read.ok)
    return { titles: new Map(read.memoirs.map((one) => [one.id, one.title])), count: read.memoirs.length, outcome }
  }

  // The copy is made (m is stored and newer, no base): the stored memoir with the copy's id is replaced by it, not kept beside it.
  const made = await run([memoir('m', { updatedAt: '2026-05-10T00:00:00.000Z' }), memoir(copyId, { title: 'An older copy' })], { memoir: stale, base: null })
  assert.equal(made.count, 2)
  assert.equal(made.titles.get(copyId), 'Stale edit of m')
  assert.equal(made.outcome.editCopy, 'Stale edit of m')

  // No copy is made (the edit is newer than m): the memoir that has the copy's id is a memoir like any other, and is kept.
  const newer = { ...stale, updatedAt: '2026-05-20T00:00:00.000Z' }
  const kept = await run([memoir('m', { updatedAt: '2026-05-10T00:00:00.000Z' }), memoir(copyIdOf(newer), { title: 'A memoir with that id' })], { memoir: newer, base: null })
  assert.equal(kept.count, 2)
  assert.equal(kept.titles.get('m'), 'Stale edit of m')
  assert.equal(kept.titles.get(copyIdOf(newer)), 'A memoir with that id')
  assert.equal(kept.outcome.editCopy, undefined)

  // The edit is new (m is not stored): the memoir with the copy's id is met first, held, and still given.
  const fresh = await run([memoir(copyId, { title: 'A memoir with that id' })], { memoir: stale, base: null })
  assert.equal(fresh.count, 2)
  assert.equal(fresh.titles.get('m'), 'Stale edit of m')
  assert.equal(fresh.titles.get(copyId), 'A memoir with that id')
})

test('a restore whose look for a Delete all could not read the library takes its baseline from the first step: no false "Delete all finished"', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('mine')])
  // The library was cleared once, long ago.
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  meta.set('library', { ...(meta.get('library') as LibraryMeta), clearedAt: '2026-05-01T00:00:00.000Z' })
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const file = await fileOf([memoir('a'), memoir('b')])
  // The one read-only transaction before the first memoir fails.
  let failed = 0
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.mode === 'readonly' && failed === 0) {
      failed += 1
      return 'UnknownError'
    }
    return null
  })
  const outcome = okRestore(await restoreInto(facade, file))
  assert.equal(failed, 1, 'the look failed')
  assert.deepEqual([outcome.added, outcome.updated], [2, 0])
  assert.deepEqual(records(browser.idb).map(({ id }) => id).sort(), ['a', 'b', 'mine'])
})

/** The stored memoirs by id, as the library gives them. */
async function createLibraryFor(browser: Browser): Promise<{ stored(id: string): Memoir }> {
  const { library, close } = libraryOf(browser)
  const held = new Map<string, Memoir>()
  for (const id of await idsOf(library)) held.set(id, (await library.load(id)) as Memoir)
  close()
  return { stored: (id) => held.get(id) as Memoir }
}

// ---------------------------------------------------------------------------------------------------
// A restore on the new layout is one merge per memoir

test('a restore replaces a memoir as it is (the copy has no pass-through) and leaves every memoir it does not replace byte for byte as it was', async () => {
  const browser = createFakeBrowser()
  await seedRaw(browser, withFutureFields('m1', { updatedAt: '2026-05-01T00:00:00.000Z' }), { futureRecordKey: 'kept' })
  await seedRaw(browser, withFutureFields('m2', { updatedAt: '2026-05-01T00:00:00.000Z' }), { futureRecordKey: 'kept too' })
  await seedRaw(browser, withFutureFields('m3', { updatedAt: '2026-05-01T00:00:00.000Z' }))
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const before = { m2: structuredClone(recordOf(browser.idb, 'm2')), m3: structuredClone(recordOf(browser.idb, 'm3')), assets: structuredClone(assetsOf(browser.idb, 'm2')) }
  const puts: string[] = []
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put') puts.push('memoir')
    return null
  })

  const outcome = okRestore(await restoreInto(facade, await fileOf([
    memoir('m1', { title: 'Newer copy', updatedAt: '2026-06-01T00:00:00.000Z' }),
    memoir('m2', { title: 'Older copy', updatedAt: '2026-01-01T00:00:00.000Z' }),
    memoir('m3', { updatedAt: '2026-05-01T00:00:00.000Z' }),
    memoir('m4'),
  ])))
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [1, 1, 2])
  assert.equal(puts.length, 2, 'a record is put for the memoir that is replaced and the one that is added, and for no other')

  const replaced = recordOf(browser.idb, 'm1') as MemoirRecord & { futureRecordKey?: string }
  const body = replaced.body as { title: string; futureTop?: unknown; _w?: { build: string }; sections: Array<{ futureSection?: unknown }> }
  assert.equal(body.title, 'Newer copy')
  assert.equal(body.futureTop, undefined, 'a replacement is a different memoir that shares an id: written as it is (3.9 "edits versus replacements")')
  assert.equal(body.sections.some((section) => section.futureSection !== undefined), false)
  assert.equal(body._w?.build, BUILD)
  assert.equal(replaced.futureRecordKey, 'kept', 'the keys a later build put on the record stay')
  assert.equal(replaced.rev, 2)

  assert.deepEqual(recordOf(browser.idb, 'm2'), before.m2, 'a copy that is older changes nothing: unknown fields, stamp and record keys intact')
  assert.deepEqual(recordOf(browser.idb, 'm3'), before.m3)
  assert.deepEqual(assetsOf(browser.idb, 'm2'), before.assets)
  const m3 = recordOf(browser.idb, 'm3').body as { futureTop: unknown; _w: { build: string }; assets: Array<{ futureAsset?: unknown }> }
  assert.deepEqual(m3.futureTop, { keep: 'm3' })
  assert.equal(m3._w.build, 'later-build')
  assert.equal(m3.assets[0].futureAsset, true)
})

test('a restore onto records that cannot be read leaves them as they are, adds a copy of a plain one under a new id, never over a sealed one, and a second run changes nothing', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('ok'), memoir('u1', { title: 'Plain damaged' }), memoir('s1', { sealedUntil: '2999-01-01', title: 'Hidden plan' })])
  const stored = browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  for (const id of ['u1', 's1']) {
    const damaged = stored.get(id) as { body: Record<string, unknown> }
    stored.set(id, { ...damaged, body: { ...damaged.body, tone: 'not-a-tone' } })
  }
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const unreadableBefore = structuredClone([recordOf(browser.idb, 'u1'), recordOf(browser.idb, 's1')])
  const file = await fileOf([memoir('ok'), memoir('u1', { title: 'Copy of the plain one' }), memoir('s1', { title: 'Plain copy of the sealed one' }), memoir('fresh')])

  // Today's restore would throw `LibraryRecordError` here and stop on every run; this one counts the record and goes on.
  const first = okRestore(await restoreInto(facade, file))
  assert.deepEqual([first.added, first.updated, first.unchanged, first.wrote], [2, 0, 1, true])
  assert.equal(first.renamed.length, 1)
  assert.equal(first.renamed[0].id, 'u1')
  assert.equal(first.sealedSkipped, 1, 'the sealed record keeps its id: a plain copy would undo its seal, and is not named')
  assert.deepEqual([recordOf(browser.idb, 'u1'), recordOf(browser.idb, 's1')], unreadableBefore, 'both stored records are exactly as they were')
  const words = describeRestoreOutcome(first)
  assert.match(words.message, /^Restored: 2 added, 0 updated, 1 unchanged\.$/)
  assert.ok(words.details?.some((detail) => /added under a new id/.test(detail.text) && detail.items.includes('Copy of the plain one')))
  assert.ok(words.details?.some((detail) => /skipped because a newer version of Memoir has sealed it/.test(detail.text)))
  assert.ok(!JSON.stringify(words).includes('Hidden plan') && !JSON.stringify(words).includes('Plain copy of the sealed one'), 'a sealed memoir is never named')

  const after = JSON.stringify(browser.idb.snapshot())
  const second = okRestore(await restoreInto(facade, file))
  assert.deepEqual([second.added, second.updated, second.unchanged, second.wrote], [0, 0, 3, false], 'the copy under a new id is the same copy, not a second one')
  assert.equal(second.renamed.length, 0)
  assert.equal(JSON.stringify(browser.idb.snapshot()), after, 'nothing was written')
  assert.equal((await tab(browser).read()).memoirs.length, 3, 'ok, fresh and the copy of u1')
})

test('a restore never undoes a seal (3.10), and a sealed copy is still merged by date: kept sealed, counted, never named', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [
    memoir('kept', { sealedUntil: '2999-01-01', title: 'Secret one', updatedAt: '2026-05-01T00:00:00.000Z' }),
    memoir('plain', { title: 'Open one', updatedAt: '2026-05-01T00:00:00.000Z' }),
  ])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const file = await fileOf([
    memoir('kept', { title: 'Open copy of the secret', updatedAt: '2030-01-01T00:00:00.000Z' }),
    memoir('plain', { title: 'Sealed copy', sealedUntil: '2999-02-02', updatedAt: '2026-06-01T00:00:00.000Z' }),
  ])
  const outcome = okRestore(await restoreInto(facade, file))
  assert.deepEqual([outcome.added, outcome.updated, outcome.keptSealed], [0, 1, 1])
  const { library, close } = libraryOf(browser)
  assert.equal((await library.load('kept'))?.title, 'Secret one')
  assert.equal((await library.load('kept'))?.sealedUntil, '2999-01-01')
  assert.equal((await library.load('plain'))?.sealedUntil, '2999-02-02', 'an open memoir can be sealed by a newer copy that carries its own seal')
  close()
  const words = describeRestoreOutcome(outcome)
  assert.ok(words.details?.some((detail) => detail.text === describeKeptSealed(1)))
  assert.ok(!JSON.stringify(words).includes('Secret one'))
  assert.ok(file.size > 0 && Buffer.from(await file.arrayBuffer()).toString('latin1').includes('"version":2'))
})

// ---------------------------------------------------------------------------------------------------
// A restore that stops part way

test('a restore that runs out of room says how many were saved and why, the app lists again, and running it again finishes it', async () => {
  const source = createFakeBrowser()
  await seedV4(source, Array.from({ length: 6 }, (_, index) => richMemoir(`m${index + 1}`, { updatedAt: `2026-05-0${index + 1}T00:00:00.000Z` })))
  install(source)
  const made = await backUp(tab(source))
  const bytes = okBackup(made.outcome) && made.delivered[0].bytes

  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('mine')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const revision = facade.state().revision
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 3, count: Infinity, error: 'QuotaExceededError' })
  const stopped = await restoreInto(facade, bytes)
  rule.remove()
  assert.equal(stopped.ok, false)
  assert.equal(
    stopped.ok ? '' : stopped.error,
    'The restore stopped part way. 2 memoirs were saved. There isn\'t enough room on this device. Free some space, then run it again.',
  )
  assert.ok(facade.state().revision > revision, 'the app is told to list again: the library changed under it')
  const { library, close } = libraryOf(browser)
  assert.deepEqual(await idsOf(library), ['m1', 'm2', 'mine'], 'what was written stays')
  assert.equal(assetsOf(browser.idb, 'm3').length, 0, 'and nothing of the memoir that failed')
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_META).has('restored-copies'), false)

  const done = okRestore(await restoreInto(facade, bytes))
  assert.deepEqual([done.added, done.unchanged], [4, 2])
  assert.deepEqual(await idsOf(library), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'mine'])
  const ledger = libraryOf(source)
  for (const id of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']) assert.deepEqual(await library.load(id), await ledger.library.load(id), id)
  close()
  ledger.close()
})

test('a restore that is cut off by a crash, before or after a commit, is finished by running it again on the restarted page, with no memoir twice', async () => {
  const source = createFakeBrowser()
  await seedV4(source, Array.from({ length: 5 }, (_, index) => memoir(`m${index + 1}`, { updatedAt: `2026-05-0${index + 1}T00:00:00.000Z` })))
  install(source)
  const bytes = (await backUp(tab(source))).delivered[0].bytes

  for (const kind of ['crashBeforeCommit', 'crashAfterCommit'] as const) {
    const browser = createFakeBrowser()
    await seedV4(browser, [])
    install(browser)
    const facade = tab(browser)
    await facade.start()
    browser.idb[kind](3)
    // The page is gone: nothing it was doing answers any more, and no message is shown.
    const cut = await browser.idb.runUntilCrash(restoreInto(facade, bytes))
    assert.equal(cut.crashed, true, kind)
    assert.deepEqual(records(browser.idb).map(({ id }) => id).sort(), kind === 'crashBeforeCommit' ? ['m1', 'm2'] : ['m1', 'm2', 'm3'], `${kind}: what had committed stays`)

    // The next page starts on the same data.
    browser.restart()
    install(browser)
    const next = tab(browser)
    await next.start()
    const done = okRestore(await restoreInto(next, bytes))
    assert.equal(done.added + done.unchanged, 5, kind)
    assert.equal(done.added, kind === 'crashBeforeCommit' ? 3 : 2, `${kind}: the commit that the crash cut was ${kind === 'crashBeforeCommit' ? 'lost' : 'kept'}`)
    const { library, close } = libraryOf(browser)
    assert.deepEqual(await idsOf(library), ['m1', 'm2', 'm3', 'm4', 'm5'], kind)
    assert.equal(records(browser.idb).length, 5, 'no memoir twice')
    close()
  }
})

test('a restore with nothing of its own to write says so in its counts and writes nothing', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const before = JSON.stringify(browser.idb.snapshot())
  const outcome = okRestore(await restoreInto(facade, await fileOf([memoir('a'), memoir('b')])))
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged, outcome.wrote], [0, 0, 2, false])
  assert.equal(JSON.stringify(browser.idb.snapshot()), before)
})

test('a restore brings back a memoir the person deleted, as the old restore did: a restore the person asked for ignores the tombstone', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a'), memoir('b')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const file = await fileOf([memoir('a'), memoir('b')])
  const { library, close } = libraryOf(browser)
  const stored = recordOf(browser.idb, 'b')
  assert.equal((await library.remove('b', stored.updatedAt, stored.rev)).removed, true)
  assert.deepEqual(await idsOf(library), ['a'])
  assert.equal(browser.idb.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).values().length, 1, 'the delete left its tombstone')

  const outcome = okRestore(await restoreInto(facade, file))
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [1, 0, 1])
  assert.deepEqual(await idsOf(library), ['a', 'b'])
  close()
})

// ---------------------------------------------------------------------------------------------------
// A restore that must not run

test('a restore is refused, with nothing written, while a Delete all is pending: through the facade and through the flow', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('a')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const file = await fileOf([memoir('a'), memoir('b')])
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)

  meta.set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T00:00:00.000Z', mode: 'authoritative' })
  const before = JSON.stringify(browser.idb.snapshot())
  const stopped = await restoreInto(facade, file)
  assert.deepEqual(stopped, { ok: false, error: "Delete all hasn't finished, so nothing can be saved yet." })
  assert.equal(JSON.stringify(browser.idb.snapshot()), before, 'nothing was written')
  assert.equal(facade.state().clear?.kind, 'unfinished')

  // A v2 marker with no intent and no receipt is a Delete all that was asked for and has not begun to clear: pending too.
  meta.delete(CLEAR_INTENT_KEY)
  browser.localStorage.setItem(LIBRARY_PENDING_CLEAR_KEY, `v2:${newId()}`)
  const marked = await restoreInto(facade, file)
  assert.deepEqual(marked, { ok: false, error: "Delete all hasn't finished, so nothing can be saved yet." })
  assert.deepEqual(records(browser.idb).map(({ id }) => id), ['a'])
})

test('a Delete all that finishes in another tab while a restore is running stops it: nothing of the backup is written into the cleared library', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('mine')])
  install(browser)
  const restoring = tab(browser)
  const deleting = tab(browser)
  await restoring.start()
  await deleting.start()
  const file = await fileOf(['a', 'b', 'c', 'd'].map((id) => memoir(id)))

  let puts = 0
  let deleteAll: Promise<unknown> | null = null
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1 && !deleteAll) deleteAll = deleting.deleteAll()
    return null
  })
  const outcome = await restoreInto(restoring, file)
  await deleteAll
  assert.deepEqual(outcome, { ok: false, error: 'Delete all finished while this backup was being restored, so the restore stopped. Nothing from it is in your library.' })
  assert.deepEqual(records(browser.idb), [], 'the library is empty: part of a deleted diary did not come back')
  assert.deepEqual(assetsOf(browser.idb), [])
})

test('a Delete all that finishes after the restore looked for one and before its first memoir is written stops it, too', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('mine')])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const file = await fileOf(['a', 'b', 'c'].map((id) => memoir(id)))
  const meta = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  // The first request of the first merge step is the read of the library's record: the other tab's Delete all has finished by then.
  let fired = false
  browser.idb.failOn((info) => {
    if (!fired && info.db === LIBRARY_DB_NAME && info.store === STORE_META && info.mode === 'readwrite' && info.op === 'get') {
      fired = true
      meta.set('library', { ...(meta.get('library') as LibraryMeta), clearedAt: '2026-06-01T09:59:00.000Z' })
    }
    return null
  })
  const outcome = await restoreInto(facade, file)
  assert.ok(fired, 'the other tab\'s Delete all landed in the gap')
  assert.deepEqual(outcome, { ok: false, error: 'Delete all finished while this backup was being restored, so the restore stopped. Nothing from it is in your library.' })
  assert.deepEqual(records(browser.idb).map(({ id }) => id), ['mine'], 'none of the backup was written')
})

test('a restore that waited behind another tab\'s migration goes to the library, and one on a library that is not the person\'s copy yet stays on the old layout', async () => {
  // Not authoritative: the old record is the library. The restore runs there, as it always did; the library is not written.
  const old = createFakeBrowser()
  old.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: { version: 3, updatedAt: '2026-05-01T00:00:00.000Z', w: 'p1a', memoirs: [memoir('old')] } }] }],
  })
  await seedV4(old, [], { authoritative: false })
  install(old)
  const facade = tab(old)
  await facade.start()
  assert.equal(facade.state().mode, 'legacy')
  const libraryBefore = JSON.stringify(old.idb.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME) ?? null)
  const run = okRestore(await restoreInto(facade, await fileOf([memoir('new1'), memoir('new2')])))
  assert.deepEqual([run.added, run.wrote], [2, true])
  assert.deepEqual((await facade.read()).memoirs.map(({ id }) => id).sort(), ['new1', 'new2', 'old'])
  assert.equal(JSON.stringify(old.idb.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME) ?? null), libraryBefore, 'memoir.library was not written')
  const { library, close } = libraryOf(old)
  await assert.rejects(library.merge([memoir('x')]), LibraryNotAuthoritativeError, 'and the library itself refuses a restore until the migration commits')
  close()

  // A tab on the old layout whose restore waits behind the commit of another tab's migration: the restore lands in the library.
  const browser = createFakeBrowser()
  browser.idb.defineDatabase({
    name: CLIENT,
    version: 1,
    stores: [{ name: ARCHIVE, records: [{ key: LIVE, value: { version: 3, updatedAt: '2026-05-01T00:00:00.000Z', w: 'p1a', memoirs: [memoir('a')] } }] }],
  })
  install(browser)
  const second = tab(browser)
  await second.start()
  const first = tab(browser, { migrate: true, batchMemoirs: 1 })
  let restored: Promise<RestoreOutcome> | null = null
  let fired = false
  first.subscribe(() => {
    const migration = first.state().migration
    if (fired || migration.state !== 'running' || migration.phase !== 'copying') return
    fired = true
    void fileOf([memoir('z1'), memoir('z2')]).then((file) => { restored = restoreInto(second, file) })
  })
  await first.start()
  await first.whenIdle()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const outcome = okRestore(await (restored as Promise<RestoreOutcome> | null) as RestoreOutcome)
  assert.equal(outcome.added, 2)
  assert.equal(second.state().mode, 'v4')
  assert.deepEqual((await first.read()).memoirs.map(({ id }) => id).sort(), ['a', 'z1', 'z2'])
  const check = libraryOf(browser)
  assert.deepEqual(await idsOf(check.library), ['a', 'z1', 'z2'], 'in the library, which is now the copy')
  check.close()
})

// ---------------------------------------------------------------------------------------------------
// Two tabs

test('a restore and a save in another tab keep both: a save between two memoirs of the restore, and an edit of a memoir the restore holds an older copy of', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('mine', { updatedAt: '2026-05-01T00:00:00.000Z' }), memoir('shared', { title: 'Shared', notes: 'First notes', updatedAt: '2026-05-01T00:00:00.000Z' })])
  install(browser)
  const restoring = tab(browser)
  await restoring.start()
  const reader = libraryOf(browser)
  // The other tab: its own library handle over the same data and locks, with the memoirs as it opened them.
  const writer = libraryOf(browser)
  const sharedBase = (await reader.library.load('shared')) as Memoir
  const mineBase = (await reader.library.load('mine')) as Memoir
  const file = await fileOf([
    memoir('a1'),
    memoir('a2'),
    memoir('a3'),
    memoir('shared', { title: 'Shared, restored', notes: 'First notes', updatedAt: '2026-04-01T00:00:00.000Z' }),
  ])

  // While the first memoir of the restore is written, the other tab edits two memoirs.
  let puts = 0
  const saves: Array<Promise<unknown>> = []
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1) {
      saves.push(writer.library.save({ draft: { ...mineBase, title: 'Edited while restoring', updatedAt: '2026-06-01T00:00:00.000Z' }, base: mineBase }))
      saves.push(writer.library.save({ draft: { ...sharedBase, notes: 'Notes from the other tab', updatedAt: '2026-06-02T00:00:00.000Z' }, base: sharedBase }))
    }
    return null
  })
  const outcome = okRestore(await restoreInto(restoring, file))
  await Promise.all(saves)
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [3, 0, 1], 'the older copy of shared is not newer than what the other tab saved')
  assert.deepEqual(await idsOf(reader.library), ['a1', 'a2', 'a3', 'mine', 'shared'])
  assert.equal((await reader.library.load('mine'))?.title, 'Edited while restoring', 'the other tab\'s edit is kept')
  assert.equal((await reader.library.load('shared'))?.notes, 'Notes from the other tab')
  reader.close()
  writer.close()
})

test('a restore that writes a memoir just before another tab saves it keeps the restored fields and the other tab\'s edit', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [memoir('m', { title: 'Old title', notes: 'Old notes', updatedAt: '2026-05-01T00:00:00.000Z' })])
  install(browser)
  const restoring = tab(browser)
  await restoring.start()
  const reader = libraryOf(browser)
  const writer = libraryOf(browser)
  const base = (await reader.library.load('m')) as Memoir
  const file = await fileOf([memoir('m', { title: 'Restored title', notes: 'Old notes', updatedAt: '2026-06-01T00:00:00.000Z' }), memoir('z')])

  let puts = 0
  let save: Promise<unknown> | null = null
  browser.idb.failOn((info) => {
    // The other tab opened `m` before the restore and saves its edit of the notes right after the restore wrote it.
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1) {
      save = writer.library.save({ draft: { ...base, notes: 'Notes written meanwhile', updatedAt: '2026-06-02T00:00:00.000Z' }, base })
    }
    return null
  })
  const outcome = okRestore(await restoreInto(restoring, file))
  await save
  assert.deepEqual([outcome.updated, outcome.added], [1, 1])
  const merged = (await reader.library.load('m')) as Memoir
  assert.equal(merged.title, 'Restored title', 'what the restore brought back, which the other tab did not touch')
  assert.equal(merged.notes, 'Notes written meanwhile', 'what the other tab changed')
  assert.deepEqual(await idsOf(reader.library), ['m', 'z'])
  reader.close()
  writer.close()
})

test('a restore cancelled by a Delete all in this tab stops between two memoirs and says what the Delete all did', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const guard = createRestoreGuard()
  const signal = guard.start()
  let puts = 0
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1) guard.invalidate(Promise.resolve(true))
    return null
  })
  const outcome = await restoreInto(facade, await fileOf([memoir('a'), memoir('b'), memoir('c')]), { signal })
  assert.deepEqual(outcome, { ok: false, error: 'Nothing was restored because the library was deleted.' })
  assert.deepEqual(records(browser.idb).map(({ id }) => id), ['a'], 'it stopped before the second memoir')
})

test('a restore stopped by a Delete all in this tab that did not go through says how many memoirs it had saved, not "nothing"', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const guard = createRestoreGuard()
  const signal = guard.start()
  let puts = 0
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1) guard.invalidate(Promise.resolve(false))
    return null
  })
  const outcome = await restoreInto(facade, await fileOf([memoir('a'), memoir('b'), memoir('c')]), { signal })
  assert.deepEqual(outcome, { ok: false, error: 'The restore stopped part way because Delete all was started. 1 memoir was saved.' })
  assert.deepEqual(records(browser.idb).map(({ id }) => id), ['a'], 'and it is there')
})

test('a Delete all that begins in another tab while a restore runs stops it without saying "run it again": what was saved is cleared with the rest', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  let puts = 0
  browser.idb.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put' && (puts += 1) === 1) {
      browser.idb.view(LIBRARY_DB_NAME, STORE_META).set(CLEAR_INTENT_KEY, { marker: `v2:${newId()}`, at: '2026-06-01T00:00:00.000Z', mode: 'authoritative' })
    }
    return null
  })
  const outcome = await restoreInto(facade, await fileOf([memoir('a'), memoir('b'), memoir('c')]))
  assert.deepEqual(outcome, { ok: false, error: 'Delete all started while this backup was being restored, so the restore stopped. Nothing from it will be kept in your library.' })
  assert.doesNotMatch(JSON.stringify(outcome), /saved|run it again/i)
})

test('mergeProgress is on the error a restore stops with, for the flow and for whoever reads it next', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const rule = browser.idb.failCommit({ db: LIBRARY_DB_NAME, mode: 'readwrite', nth: 2, count: Infinity, error: 'QuotaExceededError' })
  const file = await fileOf([memoir('a'), memoir('b'), memoir('c')])
  const read = await readLibraryBackup(file)
  assert.ok(read.ok)
  const error = await facade.restore(read.memoirs, (current) => current).then(() => null, (thrown: unknown) => thrown)
  rule.remove()
  assert.equal(mergeProgressOf(error)?.added, 1)
})

test('a restore that merged but could not read the library back is a success, and the app is told to list again', async () => {
  const browser = createFakeBrowser()
  await seedV4(browser, [])
  install(browser)
  const facade = tab(browser)
  await facade.start()
  const revision = facade.state().revision
  let merged = false
  const outcome = await restoreInto(facade, await fileOf([memoir('a'), memoir('b')]), {
    restore: async (incoming, legacy, signal) => {
      // The facade's own restore, but the read after it fails: its first read of a memoir record after the writes.
      const rule = browser.idb.failOn((info) => (merged && info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'getAll' ? 'UnknownError' : null))
      const writeEnd = browser.idb.failOn((info) => {
        if (info.db === LIBRARY_DB_NAME && info.store === STORE_MEMOIRS && info.op === 'put') merged = true
        return null
      })
      try {
        return await facade.restore(incoming, legacy, signal)
      } finally {
        rule.remove()
        writeEnd.remove()
      }
    },
  })
  const done = okRestore(outcome)
  assert.deepEqual([done.added, done.wrote], [2, true])
  assert.ok(facade.state().revision > revision)
})

test('voice notes are in the library backup, inline in the memoir file, and come back after a restore, a sealed one still sealed', async () => {
  const voiceNote = { dataUrl: `data:audio/mp4;base64,${b64('my voice')}`, seconds: 9, recordedAt: '2026-05-01T18:00:00.000Z' }
  const source = createFakeBrowser()
  await seedV4(source, [richMemoir('open', { voiceNote }), memoir('sealed', { voiceNote, sealedUntil: '2999-01-01' })])
  install(source)
  const from = tab(source)
  await from.start()
  const made = await backUp(from)
  okBackup(made.outcome)

  const target = createFakeBrowser()
  await seedV4(target, [])
  install(target)
  const into = tab(target)
  await into.start()
  okRestore(await restoreInto(into, made.delivered[0].bytes))
  const check = libraryOf(target)
  for (const id of ['open', 'sealed']) assert.deepEqual((await check.library.load(id))?.voiceNote, voiceNote, id)
  assert.equal(assetsOf(target.idb, 'sealed').filter((asset) => asset.data === voiceNote.dataUrl).length, 1)
  check.close()
})
