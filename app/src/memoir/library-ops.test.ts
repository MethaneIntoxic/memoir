// Phase 3b (docs/19, 3.2, 4.1, 4.2, 4.3, 5.2): list, load, loadAsset, save and remove on the library store,
// on the in-house fake IndexedDB with the browser-like async timing every app test gets. A "tab" is a store
// (its own connection) plus a library; two tabs share one fake database and one set of Web Locks, as two tabs
// of one browser do. Nothing awaits anything but IndexedDB requests while a transaction is open (the fake
// fails the test if something does).
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import {
  createLibrary,
  findPlaceholderLeak,
  LibraryNotAuthoritativeError,
  LibraryRecordError,
} from './library-ops.ts'
import type { Library, MemoirSummary, OpenMemoirSummary } from './library-ops.ts'
import {
  assetHash,
  createLibraryStore,
  LIBRARY_DB_NAME,
  LibraryReadOnlyError,
  recordFromEdit,
  recordFromStored,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_TOMBSTONES,
  storedRefs,
} from './library-store.ts'
import type { AssetRecord, ImportsState, LibraryMeta, MemoirRecord, Tombstone } from './library-store.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const TODAY = '2026-06-01'
const NOW = '2026-06-01T10:00:00.000Z'

/** One tab: its own connection to the library, the browser's shared Web Locks. */
function tab(browser: Browser, extra: { today?: string } = {}) {
  const store = createLibraryStore({ indexedDB: browser.idb.indexedDB })
  const library = createLibrary({
    store,
    locks: browser.locks,
    IDBKeyRange: browser.idb.IDBKeyRange,
    now: () => new Date(NOW),
    today: () => extra.today ?? TODAY,
    build: 'test-build',
  })
  return { store, library }
}

async function started(browser: Browser = createFakeBrowser()) {
  const one = tab(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  return { browser, fake: browser.idb, ...one }
}

function photo(id: string, tag: string) {
  return { id, name: `${id}.jpg`, dataUrl: `data:image/jpeg;base64,${tag}`, width: 1200, height: 900 }
}

function memoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    createdAt: '2026-04-25T12:00:00.000Z',
    updatedAt: '2026-04-25T12:00:00.000Z',
    ...extra,
  }
}

function edit(base: Memoir, patch: Partial<Memoir>, at = '2026-05-01T08:00:00.000Z'): Memoir {
  return { ...base, ...patch, updatedAt: at }
}

function open(summary: MemoirSummary): OpenMemoirSummary {
  assert.equal(summary.sealed, false)
  return summary as OpenMemoirSummary
}

function records(fake: FakeIdb): MemoirRecord[] {
  return fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values() as MemoirRecord[]
}

function assetRecords(fake: FakeIdb, memoirId?: string): AssetRecord[] {
  const all = fake.view(LIBRARY_DB_NAME, STORE_ASSETS).values() as AssetRecord[]
  return memoirId === undefined ? all : all.filter((asset) => asset.memoirId === memoirId)
}

function revIn(fake: FakeIdb, id: string): number {
  const record = records(fake).find((entry) => entry.id === id)
  assert.ok(record, `a record for ${id}`)
  return record.rev
}

function metaOf(fake: FakeIdb): LibraryMeta {
  return fake.view(LIBRARY_DB_NAME, STORE_META).get('library') as LibraryMeta
}

/** Every reference has its asset record and every asset record is referenced: nothing lost, nothing orphaned. */
function assertNoOrphans(fake: FakeIdb): void {
  const referenced = new Set<string>()
  for (const record of records(fake)) {
    for (const key of storedRefs(record.body).keys()) referenced.add(`${record.id}\0${key}`)
  }
  const present = new Set(assetRecords(fake).map((asset) => `${asset.memoirId}\0${asset.id}`))
  assert.deepEqual([...present].sort(), [...referenced].sort())
}

/** The statistics a fresh count of the stored records gives. */
function countedStats(fake: FakeIdb): LibraryMeta['stats'] {
  const stats = { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }
  for (const record of records(fake)) {
    stats.memoirs += 1
    stats.textBytes += JSON.stringify(record.body).length
  }
  for (const asset of assetRecords(fake)) {
    if (asset.kind === 'photo') stats.photoBytes += asset.size
    if (asset.kind === 'audio') stats.audioBytes += asset.size
  }
  return stats
}

async function saved(library: Library, draft: Memoir, base: Memoir | null = null): Promise<Memoir> {
  return (await library.save({ draft, base })).saved
}

async function seedStored(browser: Browser, raw: unknown): Promise<void> {
  const split = recordFromStored(raw)
  assert.ok(split)
  const { store, library } = tab(browser)
  await library.ensure({ origin: 'fresh', authoritative: true })
  const handle = await store.open()
  await handle.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => {
    tx.objectStore(STORE_MEMOIRS).put(split.record)
    for (const asset of split.assets) tx.objectStore(STORE_ASSETS).put(asset)
  })
}

// ---------------------------------------------------------------------------------------------------
// Round trips

test('save, load and list round trip a new memoir with its photos and audio', async () => {
  const { fake, library } = await started()
  const draft = memoir('m1', {
    dayDate: '2026-04-24',
    feeling: 'good',
    people: ['Mum'],
    places: ['Tokyo'],
    ownWords: 'A line of my own.',
    musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' },
  })

  const result = await library.save({ draft, base: null })
  assert.deepEqual(result.saved, draft)
  assert.equal(result.report?.summaries.length, 1)

  const loaded = await library.load('m1')
  assert.deepEqual(loaded, draft)

  const record = records(fake)[0]
  assert.equal(record.rev, 1)
  assert.equal(record.dayKey, '2026-04-24')
  assert.equal(record.cover, 'asset-1')
  assert.equal(JSON.stringify(record.body).includes('base64,aaaa'), false, 'no data string stays in the body')
  assert.equal(assetRecords(fake, 'm1').length, 4)
  assertNoOrphans(fake)

  const report = await library.list()
  assert.deepEqual(report.gate, { writable: true })
  assert.equal(report.mode, 'v4')
  assert.equal(report.authoritative, true)
  const summary = open(report.summaries[0])
  assert.equal(summary.id, 'm1')
  assert.equal(summary.title, draft.title)
  assert.equal(summary.day, '2026-04-24')
  assert.equal(summary.rev, 1)
  assert.equal(summary.coverAssetId, 'asset-1')
  assert.equal(summary.photoCount, 3)
  assert.equal(summary.hasAudio, true)
  assert.equal(summary.bytes, 3 * 'data:image/jpeg;base64,aaaa'.length + 'data:audio/mpeg;base64,AAAA'.length)
  assert.deepEqual(summary.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3'])
  assert.equal(JSON.stringify(report).includes('base64'), false, 'a summary carries no photo or audio data')
  assert.deepEqual(fake.uncaught, [])
})

test('list is newest first, and a missing memoir loads as null', async () => {
  const { library } = await started()
  await saved(library, memoir('older', { updatedAt: '2026-04-01T00:00:00.000Z' }))
  await saved(library, memoir('newer', { updatedAt: '2026-05-01T00:00:00.000Z' }))
  await saved(library, memoir('tie', { updatedAt: '2026-05-01T00:00:00.000Z' }))
  assert.deepEqual((await library.list()).summaries.map((summary) => summary.id), ['newer', 'tie', 'older'])
  assert.equal(await library.load('nobody'), null)
  assert.deepEqual(await library.loadResult('nobody'), { ok: false, reason: 'missing' })
})

test('loadAsset returns one photo or the audio without loading the memoir', async () => {
  const { library } = await started()
  await saved(library, memoir('m1', { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  assert.equal(await library.loadAsset('m1', 'asset-2'), 'data:image/jpeg;base64,bbbb')
  assert.equal(await library.loadAsset('m1', 'audio:m1'), 'data:audio/mpeg;base64,AAAA')
  assert.equal(await library.loadAsset('m1', 'nope'), null)
  assert.equal(await library.loadAsset('other', 'asset-1'), null)
})

test('a memoir that repeats a photo id with different data loads back unchanged', async () => {
  const { fake, library } = await started()
  const sections = createSampleMemoir().sections.map((section, index) => ({ ...section, assetId: ['p', 'p', 'q'][index] }))
  const draft = memoir('m1', { assets: [photo('p', 'aaaa'), photo('p', 'bbbb'), photo('q', 'cccc')], sections })
  await saved(library, draft)
  assert.deepEqual(await library.load('m1'), draft)
  assert.equal(assetRecords(fake, 'm1').length, 3)
  assertNoOrphans(fake)
})

test('the fields a build does not know and the writer stamp survive a save of an edit', async () => {
  const browser = createFakeBrowser()
  await seedStored(browser, { ...structuredClone(createSampleMemoir()), id: 'm1', futureField: { nested: [1, { deep: true }] }, _w: { build: 'older-build', fields: ['id'] } })
  const { library } = tab(browser)
  const base = await library.load('m1')
  assert.ok(base)
  await library.save({ draft: edit(base, { title: 'Renamed' }), base })
  const body = records(browser.idb)[0].body as Record<string, unknown>
  assert.deepEqual(body.futureField, { nested: [1, { deep: true }] })
  assert.equal((body._w as { build: string }).build !== 'older-build', true, 'the edit is stamped by this build')
  assert.equal(body.title, 'Renamed')
})

// ---------------------------------------------------------------------------------------------------
// The save transaction

test('a save of an edit writes only new or changed assets, bumps rev and keeps the others where they were', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  // Mark the stored copies so that a rewrite would be visible.
  const marked = fake.view(LIBRARY_DB_NAME, STORE_ASSETS)
  for (const [key, asset] of marked.entries()) marked.set(key, { ...(asset as AssetRecord), mime: 'marked/yes' })

  const next = await saved(library, edit(first, { title: 'Second title', assets: [...first.assets, photo('asset-4', 'dddd')] }), first)
  assert.equal(next.title, 'Second title')
  const byId = new Map(assetRecords(fake, 'm1').map((asset) => [asset.id, asset]))
  assert.equal(byId.get('asset-1')?.mime, 'marked/yes', 'an unchanged photo is not written again')
  assert.equal(byId.get('asset-3')?.mime, 'marked/yes')
  assert.equal(byId.get('asset-4')?.mime, 'image/jpeg', 'a new photo is written')
  assert.equal(records(fake)[0].rev, 2)
  assertNoOrphans(fake)
})

test('a photo removed in an edit is deleted in the same transaction as the record that stopped referencing it', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const next = await saved(library, edit(first, { assets: first.assets.slice(0, 2), sections: first.sections.filter((section) => section.assetId !== 'asset-3') }), first)
  assert.deepEqual(next.assets.map((asset) => asset.id), ['asset-1', 'asset-2'])
  assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.id).sort(), ['asset-1', 'asset-2'])
  assertNoOrphans(fake)
})

test('replacing a photo under the same id with data of the same length is written, and read back', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const swapped = edit(first, { assets: first.assets.map((asset) => (asset.id === 'asset-1' ? { ...asset, dataUrl: 'data:image/jpeg;base64,zzzz' } : asset)) })
  assert.equal(swapped.assets[0].dataUrl.length, first.assets[0].dataUrl.length)
  await saved(library, swapped, first)
  assert.equal(await library.loadAsset('m1', 'asset-1'), 'data:image/jpeg;base64,zzzz')
  assert.equal(assetRecords(fake, 'm1').length, 3)
  assertNoOrphans(fake)
})

test('replacing the audio swaps its content key and releases the old one', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1', { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  await saved(library, edit(first, { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,BBBB' } }), first)
  const audio = assetRecords(fake, 'm1').filter((asset) => asset.kind === 'audio')
  assert.equal(audio.length, 1)
  assert.equal(audio[0].data, 'data:audio/mpeg;base64,BBBB')
  assert.equal((await library.load('m1'))?.musicTrack?.kind, 'audio')
  assertNoOrphans(fake)
})

test('two saves in flight at once for different memoirs both survive', async () => {
  const { fake, library } = await started()
  await Promise.all([saved(library, memoir('a')), saved(library, memoir('b')), saved(library, memoir('c'))])
  assert.deepEqual(records(fake).map((record) => record.id).sort(), ['a', 'b', 'c'])
  assert.equal(assetRecords(fake).length, 9)
  assert.equal(metaOf(fake).stats.memoirs, 3)
  assertNoOrphans(fake)
})

test('a save after a delete is a new write and clears the tombstone', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  await library.remove('m1', first.updatedAt, revIn(fake, 'm1'))
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).size, 1)
  const again = await saved(library, edit(first, { title: 'Back again' }), first)
  assert.equal(again.title, 'Back again')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).size, 0)
  assert.equal(records(fake)[0].rev, 1)
  assertNoOrphans(fake)
})

test('a memoir saved with a pre-aborted signal writes nothing', async () => {
  const { fake, library } = await started()
  const before = fake.snapshot()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(library.save({ draft: memoir('m1'), base: null }, controller.signal))
  assert.deepEqual(fake.snapshot(), before)
})

test('unchanged data that was loaded is not hashed again', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('m1'))
  // A deliberately wrong hash in the stored body makes reuse visible: a save that hashed the data would find
  // the hash differs from the stored one and rewrite the asset; a save that reuses the loaded hash does not.
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const record = view.get('m1') as MemoirRecord
  const body = structuredClone(record.body) as { assets: Array<{ dataUrl: { hash: string } }> }
  for (const entry of body.assets) entry.dataUrl.hash = 'feedfacefeedface'
  view.set('m1', { ...record, body })
  const marked = fake.view(LIBRARY_DB_NAME, STORE_ASSETS)
  for (const [key, asset] of marked.entries()) marked.set(key, { ...(asset as AssetRecord), mime: 'marked/yes' })

  const loaded = await library.load('m1')
  assert.ok(loaded)
  await library.save({ draft: edit(loaded, { title: 'Reuses hashes' }), base: loaded })
  assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.mime), ['marked/yes', 'marked/yes', 'marked/yes'], 'nothing was hashed again, so nothing looked changed')
  const stillWrong = (records(fake)[0].body as { assets: Array<{ dataUrl: { hash: string } }> }).assets.map((entry) => entry.dataUrl.hash)
  assert.deepEqual(stillWrong, ['feedfacefeedface', 'feedfacefeedface', 'feedfacefeedface'])

  // The memoir a save returns is the next base: its memo holds exactly its strings, and still answers for them.
  const second = (await library.save({ draft: edit(loaded, { title: 'Reuses hashes' }), base: loaded })).saved
  await library.save({ draft: edit(second, { title: 'Again' }), base: second })
  assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.mime), ['marked/yes', 'marked/yes', 'marked/yes'])
})

test('recordFromEdit takes the hash a caller knows for a data string, and hashes the rest', () => {
  const draft = memoir('m1')
  const known = new Map([['data:image/jpeg;base64,aaaa', 'aaaaaaaaaaaaaaaa']])
  const built = recordFromEdit(draft, null, { hashOf: (_kind, data) => known.get(data) })
  const hashes = [...storedRefs(built.record.body).entries()].map(([key, ref]) => [key, ref.hash])
  assert.deepEqual(hashes[0], ['asset-1', 'aaaaaaaaaaaaaaaa'])
  assert.equal(hashes[1][1], assetHash('photo', 'data:image/jpeg;base64,bbbb'))
  assert.equal(storedRefs(recordFromEdit(draft, null).record.body).get('asset-1')?.hash, assetHash('photo', 'data:image/jpeg;base64,aaaa'))
})

test('a base this library did not load (a copy) is hashed, and the save still writes only what changed', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const marked = fake.view(LIBRARY_DB_NAME, STORE_ASSETS)
  for (const [key, asset] of marked.entries()) marked.set(key, { ...(asset as AssetRecord), mime: 'marked/yes' })
  const copy = structuredClone(first)
  const result = await library.save({ draft: edit(copy, { title: 'From a copy', assets: [...copy.assets, photo('asset-4', 'dddd')] }), base: copy })
  assert.equal(result.saved.title, 'From a copy')
  assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.mime), ['marked/yes', 'marked/yes', 'marked/yes', 'image/jpeg'])
  assertNoOrphans(fake)
})

// ---------------------------------------------------------------------------------------------------
// The placeholder merge (4.2) across two tabs

test('two tabs editing different fields of one memoir keep both edits', async () => {
  const browser = createFakeBrowser()
  const a = tab(browser)
  const b = tab(browser)
  await a.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(a.library, memoir('m1'))
  const inA = await a.library.load('m1')
  const inB = await b.library.load('m1')
  assert.ok(inA && inB)

  await b.library.save({ draft: edit(inB, { title: 'Title from B' }, '2026-05-02T00:00:00.000Z'), base: inB })
  const result = await a.library.save({ draft: edit(inA, { notes: 'Notes from A' }, '2026-05-03T00:00:00.000Z'), base: inA })
  assert.equal(result.saved.title, 'Title from B')
  assert.equal(result.saved.notes, 'Notes from A')
  assert.deepEqual(await b.library.load('m1'), result.saved)
  assert.equal(records(browser.idb)[0].rev, 3)
  assertNoOrphans(browser.idb)
  assert.deepEqual(browser.idb.uncaught, [])
})

test('a photo added in one tab while the other edits text: neither is lost, and the photo is not rewritten', async () => {
  const browser = createFakeBrowser()
  const a = tab(browser)
  const b = tab(browser)
  await a.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(a.library, memoir('m1'))
  const inA = await a.library.load('m1')
  const inB = await b.library.load('m1')
  assert.ok(inA && inB)

  await b.library.save({ draft: edit(inB, { assets: [...inB.assets, photo('asset-x', 'xxxx')] }, '2026-05-02T00:00:00.000Z'), base: inB })
  const marked = browser.idb.view(LIBRARY_DB_NAME, STORE_ASSETS)
  for (const [key, asset] of marked.entries()) marked.set(key, { ...(asset as AssetRecord), mime: 'marked/yes' })

  const result = await a.library.save({ draft: edit(inA, { title: 'Text from A' }, '2026-05-03T00:00:00.000Z'), base: inA })
  assert.equal(result.saved.title, 'Text from A')
  assert.deepEqual(result.saved.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3', 'asset-x'])
  assert.equal(result.saved.assets[3].dataUrl, 'data:image/jpeg;base64,xxxx', 'the other tab\'s photo came back with its data')
  assert.deepEqual(assetRecords(browser.idb, 'm1').map((asset) => asset.mime), ['marked/yes', 'marked/yes', 'marked/yes', 'marked/yes'])
  assertNoOrphans(browser.idb)
  assert.deepEqual(await a.library.load('m1'), result.saved)
})

test('a photo removed in one tab while the other edits text: the photo stays removed and its record is deleted', async () => {
  const browser = createFakeBrowser()
  const a = tab(browser)
  const b = tab(browser)
  await a.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(a.library, memoir('m1'))
  const inA = await a.library.load('m1')
  const inB = await b.library.load('m1')
  assert.ok(inA && inB)

  await b.library.save({
    draft: edit(inB, { assets: inB.assets.slice(0, 2), sections: inB.sections.filter((section) => section.assetId !== 'asset-3') }, '2026-05-02T00:00:00.000Z'),
    base: inB,
  })
  const result = await a.library.save({ draft: edit(inA, { notes: 'Notes from A' }, '2026-05-03T00:00:00.000Z'), base: inA })
  assert.equal(result.saved.notes, 'Notes from A')
  assert.deepEqual(result.saved.assets.map((asset) => asset.id), ['asset-1', 'asset-2'])
  assert.deepEqual(assetRecords(browser.idb, 'm1').map((asset) => asset.id).sort(), ['asset-1', 'asset-2'])
  assertNoOrphans(browser.idb)
})

test('a tab that removes a photo while the other adds one: the draft decides the photos, nothing is orphaned', async () => {
  const browser = createFakeBrowser()
  const a = tab(browser)
  const b = tab(browser)
  await a.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(a.library, memoir('m1'))
  const inA = await a.library.load('m1')
  const inB = await b.library.load('m1')
  assert.ok(inA && inB)

  await b.library.save({ draft: edit(inB, { assets: [...inB.assets, photo('asset-x', 'xxxx')] }, '2026-05-02T00:00:00.000Z'), base: inB })
  const result = await a.library.save({
    draft: edit(inA, { assets: [...inA.assets, photo('asset-y', 'yyyy')] }, '2026-05-03T00:00:00.000Z'),
    base: inA,
  })
  // The merge of 4.2 takes the whole photo list of a draft that changed it (as it did in the old layout).
  assert.deepEqual(result.saved.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3', 'asset-y'])
  assert.deepEqual(assetRecords(browser.idb, 'm1').map((asset) => asset.id).sort(), ['asset-1', 'asset-2', 'asset-3', 'asset-y'])
  assertNoOrphans(browser.idb)
})

test('a save of a stale draft whose memoir was deleted elsewhere writes it as new, with no leftover assets', async () => {
  const browser = createFakeBrowser()
  const a = tab(browser)
  const b = tab(browser)
  await a.library.ensure({ origin: 'fresh', authoritative: true })
  const first = await saved(a.library, memoir('m1'))
  const inA = await a.library.load('m1')
  assert.ok(inA)
  await b.library.remove('m1', first.updatedAt, revIn(browser.idb, 'm1'))
  assert.equal(assetRecords(browser.idb).length, 0)
  await a.library.save({ draft: edit(inA, { title: 'Written after delete' }), base: inA })
  assert.equal(records(browser.idb).length, 1)
  assert.equal(assetRecords(browser.idb, 'm1').length, 3)
  assertNoOrphans(browser.idb)
})

test('a stored record that cannot be read is refused by a save and left as it is', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('m1'))
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const record = view.get('m1') as MemoirRecord
  view.set('m1', { ...record, body: { ...record.body, tone: 'not-a-tone', title: '' } })
  const before = fake.snapshot()
  await assert.rejects(library.save({ draft: memoir('m1', { title: 'New' }), base: null }), (error) => error instanceof LibraryRecordError && error.reason === 'unreadable')
  assert.deepEqual(fake.snapshot(), before)
  const report = await library.list()
  assert.deepEqual(report.summaries, [])
  assert.equal(report.unreadable.length, 1)
  assert.deepEqual(await library.loadResult('m1'), { ok: false, reason: 'unreadable' })
})

test('a record that refers to a missing asset is reported, not loaded, and not deleted', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('good'))
  await saved(library, memoir('damaged', { title: 'Visible title' }))
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['damaged', 'asset-2'])

  const report = await library.list()
  assert.deepEqual(report.summaries.map((summary) => summary.id), ['good'])
  assert.deepEqual(report.unreadable, [{ id: 'damaged', title: 'Visible title' }])
  const result = await library.loadResult('damaged')
  assert.equal(result.ok, false)
  assert.equal(result.ok === false && result.reason, 'missing-assets')
  assert.equal(records(fake).length, 2, 'nothing was deleted on inference')
  assert.equal(assetRecords(fake, 'damaged').length, 2)
})

// ---------------------------------------------------------------------------------------------------
// Stats and lastWrite

test('stats and lastWrite are kept in each save and remove, and match a fresh count', async () => {
  const { fake, library } = await started()
  assert.deepEqual(metaOf(fake).stats, { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 })
  const a = await saved(library, memoir('a', { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  await saved(library, memoir('b'))
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assert.equal(metaOf(fake).stats.memoirs, 2)
  assert.deepEqual(metaOf(fake).lastWrite, { at: NOW, build: 'test-build' })

  const grown = await saved(library, edit(a, { assets: [...a.assets, photo('asset-4', 'dddddddd')], title: 'A much longer title than before' }), a)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  await saved(library, edit(grown, { assets: grown.assets.slice(0, 1), sections: grown.sections.slice(0, 1) }), grown)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  await library.remove('b', memoir('b').updatedAt, revIn(fake, 'b'))
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assert.equal(metaOf(fake).stats.memoirs, 1)
  assert.deepEqual((await library.list()).stats, metaOf(fake).stats)
})

// ---------------------------------------------------------------------------------------------------
// Remove

test('remove deletes the record and its assets, writes a tombstone and a scrub entry, and leaves other memoirs alone', async () => {
  const { fake, library } = await started()
  const a = await saved(library, memoir('a', { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  await saved(library, memoir('b'))

  const result = await library.remove('a', a.updatedAt, revIn(fake, 'a'))
  assert.equal(result.removed, true)
  assert.deepEqual(result.report?.summaries.map((summary) => summary.id), ['b'])
  assert.deepEqual(records(fake).map((record) => record.id), ['b'])
  assert.equal(assetRecords(fake, 'a').length, 0)
  assert.equal(assetRecords(fake, 'b').length, 3, 'the other memoir keeps its photos, which share ids with the removed one')
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).get('a'), { id: 'a', updatedAt: a.updatedAt, deletedAt: NOW } satisfies Tombstone)
  // 4a has not written `imports` yet, so remove must not invent it: the id waits in meta['scrub'].
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_META).has('imports'), false)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('scrub'), ['a'])
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assertNoOrphans(fake)
})

test('ids removed before imports exists wait in meta scrub, once each, and imports is never created by remove', async () => {
  const { fake, library } = await started()
  const a = await saved(library, memoir('a'))
  const b = await saved(library, memoir('b'))
  await library.remove('a', a.updatedAt, revIn(fake, 'a'))
  await library.remove('b', b.updatedAt, revIn(fake, 'b'))
  const again = await saved(library, memoir('a'))
  await library.remove('a', again.updatedAt, revIn(fake, 'a'))
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('scrub'), ['a', 'b'])
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_META).has('imports'), false)
})

test('remove keeps an existing imports record and adds to its scrub list once', async () => {
  const { fake, library } = await started()
  const imports: ImportsState = { preV4: 'pending', source: { x: '1' }, seen: {}, renamed: [], held: [], scrub: ['earlier'] }
  fake.view(LIBRARY_DB_NAME, STORE_META).set('imports', imports)
  const a = await saved(library, memoir('a'))
  await library.remove('a', a.updatedAt, revIn(fake, 'a'))
  const again = await saved(library, memoir('a'))
  await library.remove('a', again.updatedAt, revIn(fake, 'a'))
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('imports'), { ...imports, scrub: ['earlier', 'a'] })
})

test('remove refuses a memoir that changed since the person looked, and one that is not there', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  await saved(library, edit(first, { title: 'Changed elsewhere' }, '2026-05-09T00:00:00.000Z'), first)
  const before = fake.snapshot()

  const stale = await library.remove('m1', first.updatedAt, revIn(fake, 'm1'))
  assert.equal(stale.removed, false)
  assert.equal(stale.removed === false && stale.reason, 'changed')
  const missing = await library.remove('nobody', first.updatedAt, 0)
  assert.equal(missing.removed === false && missing.reason, 'missing')
  assert.deepEqual(fake.snapshot(), before)
})

test('remove refuses when the rev moved even though updatedAt is the same', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  await saved(library, edit(first, { title: 'Same stamp, new rev' }, first.updatedAt), first)
  assert.equal(revIn(fake, 'm1'), 2)
  const before = fake.snapshot()
  const stale = await library.remove('m1', first.updatedAt, 1)
  assert.equal(stale.removed === false && stale.reason, 'changed')
  assert.deepEqual(fake.snapshot(), before)
  assert.equal((await library.remove('m1', first.updatedAt, 2)).removed, true)
})

test('remove deletes every asset of the memoir, whatever characters a key has, and no other memoir\'s', async () => {
  const { fake, library } = await started()
  const odd = '\uffff\uffff\uffff'
  const draft = memoir('m1', {
    assets: [photo(odd, 'aaaa'), photo('asset-2', 'bbbb'), photo('asset-3', 'cccc')],
    sections: createSampleMemoir().sections.map((section, index) => ({ ...section, assetId: [odd, 'asset-2', 'asset-3'][index] })),
  })
  const first = await saved(library, draft)
  await saved(library, memoir('m2'))
  assert.equal(assetRecords(fake, 'm1').length, 3)
  await library.remove('m1', first.updatedAt, revIn(fake, 'm1'))
  assert.equal(assetRecords(fake, 'm1').length, 0)
  assert.equal(assetRecords(fake, 'm2').length, 3)
})

test('when the report cannot be read after the commit, the save and the remove still resolve, with a null report', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const rule = fake.failOn({ store: STORE_MEMOIRS, op: 'getAll', count: Infinity })
  const result = await library.save({ draft: edit(first, { title: 'Committed' }), base: first })
  assert.equal(result.report, null)
  assert.equal(result.saved.title, 'Committed')
  const removed = await library.remove('m1', result.saved.updatedAt, revIn(fake, 'm1'))
  assert.deepEqual(removed, { removed: true, report: null })
  rule.remove()
  assert.equal(records(fake).length, 0)
  assert.deepEqual((await library.list()).summaries, [])
})

// ---------------------------------------------------------------------------------------------------
// Failures

test('a save that runs out of quota at commit leaves every store exactly as it was, and works once there is room', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const before = fake.snapshot()
  fake.quotaBytes = fake.usageBytes() + 200

  const big = `data:image/jpeg;base64,${'A'.repeat(5000)}`
  await assert.rejects(
    library.save({ draft: edit(first, { title: 'Too big', assets: [...first.assets, photo('asset-big', big.slice(23))] }), base: first }),
    (error) => (error as { name?: string }).name === 'QuotaExceededError',
  )
  assert.deepEqual(fake.snapshot(), before)
  assert.deepEqual(await library.load('m1'), first)

  fake.quotaBytes = null
  const retried = await library.save({ draft: edit(first, { title: 'Fits now', assets: [...first.assets, photo('asset-big', big.slice(23))] }), base: first })
  assert.equal(retried.saved.title, 'Fits now')
  assertNoOrphans(fake)
  assert.deepEqual(fake.uncaught, [])
})

test('a remove that runs out of quota or fails leaves the memoir, its photos and the scrub list as they were', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const before = fake.snapshot()
  fake.abortNextWrite = true
  await assert.rejects(library.remove('m1', first.updatedAt, revIn(fake, 'm1')))
  assert.deepEqual(fake.snapshot(), before)
  assert.equal((await library.remove('m1', first.updatedAt, revIn(fake, 'm1'))).removed, true)
})

test('a failed put leaves the previous record and assets exactly as before', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  const before = fake.snapshot()
  fake.failNextWrite = true
  await assert.rejects(library.save({ draft: edit(first, { title: 'Never stored', assets: [...first.assets, photo('asset-4', 'dddd')] }), base: first }))
  assert.deepEqual(fake.snapshot(), before)
  assert.deepEqual(await library.load('m1'), first)
})

test('a crash before the commit loses the save and nothing else; after a restart the library is intact and saves again', async () => {
  const browser = createFakeBrowser()
  const fake = browser.idb
  const one = tab(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  const first = await saved(one.library, memoir('m1'))
  const before = fake.snapshot()

  fake.crashBeforeCommit(1)
  const outcome = await fake.runUntilCrash(one.library.save({ draft: edit(first, { title: 'Lost', assets: [...first.assets, photo('asset-4', 'dddd')] }), base: first }))
  assert.equal(outcome.crashed, true)
  browser.restart()
  assert.deepEqual(fake.snapshot(), before)

  const next = tab(browser)
  assert.deepEqual(await next.library.load('m1'), first)
  assertNoOrphans(fake)
  const again = await next.library.save({ draft: edit(first, { title: 'Saved after restart' }), base: first })
  assert.equal(again.saved.title, 'Saved after restart')
  assertNoOrphans(fake)
})

test('a crash after the commit keeps the save whole, and repeating it afterwards changes nothing it should not', async () => {
  const browser = createFakeBrowser()
  const fake = browser.idb
  const one = tab(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  const first = await saved(one.library, memoir('m1'))

  const draft = edit(first, { title: 'Committed', assets: [...first.assets, photo('asset-4', 'dddd')] })
  fake.crashAfterCommit(1)
  const outcome = await fake.runUntilCrash(one.library.save({ draft, base: first }))
  assert.equal(outcome.crashed, true)
  browser.restart()

  const next = tab(browser)
  const landed = await next.library.load('m1')
  assert.equal(landed?.title, 'Committed')
  assert.deepEqual(landed?.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3', 'asset-4'])
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))

  // The person never saw the save finish, so the app saves the same draft again.
  const retried = await next.library.save({ draft, base: first })
  assert.deepEqual(retried.saved, landed)
  assert.equal(assetRecords(fake, 'm1').length, 4)
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
})

test('the connection dropping before a save is replaced once and the save goes through', async () => {
  const browser = createFakeBrowser()
  const { library } = await started(browser)
  browser.idb.dropConnection(LIBRARY_DB_NAME)
  const result = await library.save({ draft: memoir('m1'), base: null })
  assert.equal(result.report?.summaries.length, 1)
})

// ---------------------------------------------------------------------------------------------------
// The format gate

test('a library at a newer format is read-only: nothing is listed, loaded, saved or removed', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 2 })
  const before = fake.snapshot()

  await assert.rejects(library.save({ draft: edit(first, { title: 'Refused' }), base: first }), LibraryReadOnlyError)
  await assert.rejects(library.remove('m1', first.updatedAt, revIn(fake, 'm1')), LibraryReadOnlyError)
  assert.deepEqual(fake.snapshot(), before)

  const report = await library.list()
  assert.equal(report.readOnly, 'newer-format')
  assert.deepEqual(report.gate, { writable: false, reason: 'newer-format', format: 2 })
  assert.deepEqual(report.summaries, [])
  const loaded = await library.loadResult('m1')
  assert.equal(loaded.ok === false && loaded.reason, 'unavailable')
  assert.equal(await library.loadAsset('m1', 'asset-1'), null)
})

test('a tab that opened a writable library does not write into it after a newer build raised the format', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  assert.equal(await library.load('m1') !== null, true)
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 7 })
  const before = fake.snapshot()
  await assert.rejects(library.save({ draft: edit(first, { title: 'Refused' }), base: first }), LibraryReadOnlyError)
  await assert.rejects(library.save({ draft: memoir('other'), base: null }), LibraryReadOnlyError)
  assert.deepEqual(fake.snapshot(), before)
})

test('nothing is written into a library nobody has claimed, and a meta record this build cannot read closes it', async () => {
  const browser = createFakeBrowser()
  const one = tab(browser)
  await assert.rejects(one.library.save({ draft: memoir('m1'), base: null }), LibraryReadOnlyError)
  assert.equal(records(browser.idb).length, 0)
  const report = await one.library.list()
  assert.deepEqual(report.gate, { writable: false, reason: 'no-meta' })
  assert.equal(report.readOnly, undefined)

  await one.library.ensure({ origin: 'fresh', authoritative: true })
  const view = browser.idb.view(LIBRARY_DB_NAME, STORE_META)
  view.set('library', { format: 1, createdAt: NOW })
  await assert.rejects(one.library.save({ draft: memoir('m1'), base: null }), LibraryReadOnlyError)
  assert.equal((await one.library.list()).readOnly, 'unreadable-meta')
})

// ---------------------------------------------------------------------------------------------------
// Sealed memoirs

const SEALED: Partial<Memoir> = {
  sealedUntil: '2999-01-01',
  title: 'Secret title',
  summary: 'Secret summary line',
  quote: 'Secret quote words',
  notes: 'Secret notes text',
  musicCue: 'Secret cue',
  people: ['Secret Person'],
  places: ['Secret Place'],
  ownWords: 'Secret own words',
  feeling: 'rough',
  dayDate: '2026-03-03',
}

const SECRETS = ['Secret', 'frame-1', 'asset-1', 'asset-2', 'cover', 'base64', 'rough', 'Person']

test('a sealed memoir never shows its content through list: no title, no cover, no names', async () => {
  const { fake, library } = await started()
  const sealed = await saved(library, memoir('s1', { ...SEALED, musicTrack: { kind: 'audio', name: 'Secret song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  await saved(library, memoir('o1', { title: 'Open title' }))

  // The record is in the library with its cover; the list must still not show it.
  assert.equal(records(fake).find((record) => record.id === 's1')?.cover, 'asset-1')
  const report = await library.list()
  const summary = report.summaries.find((entry) => entry.id === 's1')
  assert.deepEqual(summary, {
    sealed: true,
    id: 's1',
    createdAt: sealed.createdAt,
    updatedAt: sealed.updatedAt,
    rev: 1,
    day: '2026-03-03',
    dayDate: '2026-03-03',
    sealedUntil: '2999-01-01',
  })
  const shown = JSON.stringify(summary)
  for (const secret of SECRETS) assert.equal(shown.includes(secret), false, `${secret} must not appear in the list`)
  assert.equal(JSON.stringify(report).includes('Secret'), false)
  assert.equal(open(report.summaries.find((entry) => entry.id === 'o1')!).title, 'Open title')

  // Loading it is a deliberate act on one memoir, and gives everything back.
  assert.deepEqual(await library.load('s1'), sealed)
})

test('a sealed memoir that cannot be shown is reported by id only, never by title', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('s1', { ...SEALED }))
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['s1', 'asset-3'])
  const report = await library.list()
  assert.deepEqual(report.summaries, [])
  assert.equal(report.unreadable.length, 1)
  assert.equal(report.unreadable[0].id, 's1')
  const text = JSON.stringify(report)
  for (const secret of SECRETS.slice(0, 1)) assert.equal(text.includes(secret), false)
  assert.equal(report.unreadable[0].title === null || report.unreadable[0].title.startsWith('Sealed until'), true)
})

test('a memoir whose seal day has come is listed as an open memoir', async () => {
  const browser = createFakeBrowser()
  const early = tab(browser)
  await early.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(early.library, memoir('s1', { ...SEALED, sealedUntil: '2030-01-01' }))
  assert.equal((await early.library.list()).summaries[0].sealed, true)
  const later = tab(browser, { today: '2030-01-01' })
  const summary = open((await later.library.list()).summaries[0])
  assert.equal(summary.title, 'Secret title')
  assert.equal(summary.coverAssetId, 'asset-1')
})

test('saving an edit of a sealed memoir keeps the seal and the other fields', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('s1', { ...SEALED }))
  const next = await saved(library, edit(first, { notes: 'Secret notes, edited' }), first)
  assert.equal(next.sealedUntil, '2999-01-01')
  assert.equal(next.notes, 'Secret notes, edited')
  assert.equal((records(fake)[0].body as { sealedUntil?: string }).sealedUntil, '2999-01-01')
  assert.equal(JSON.stringify((await library.list()).summaries).includes('Secret'), false)
})

test('loadAsset refuses the assets of a memoir that is sealed today, and serves them once it opens', async () => {
  const browser = createFakeBrowser()
  const early = tab(browser)
  await early.library.ensure({ origin: 'fresh', authoritative: true })
  await saved(early.library, memoir('s1', { ...SEALED, sealedUntil: '2030-01-01', musicTrack: { kind: 'audio', name: 'Secret song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  assert.equal(await early.library.loadAsset('s1', 'asset-1'), null)
  assert.equal(await early.library.loadAsset('s1', 'audio:s1'), null)
  const later = tab(browser, { today: '2030-01-01' })
  assert.equal(await later.library.loadAsset('s1', 'asset-1'), 'data:image/jpeg;base64,aaaa')
  assert.equal(await later.library.loadAsset('s1', 'audio:s1'), 'data:audio/mpeg;base64,AAAA')
})

test('a record that cannot be read gives no asset', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('m1'))
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  const record = view.get('m1') as MemoirRecord
  view.set('m1', { ...record, body: { ...record.body, sealedUntil: 'not a day' } })
  assert.equal(await library.loadAsset('m1', 'asset-1'), null)
})

// ---------------------------------------------------------------------------------------------------
// Data the parsed memoir cannot see (M1)

const HIDDEN_TRACKS: Array<[string, Record<string, unknown>]> = [
  ['a track of a kind a later build wrote', { kind: 'recording', name: 'R', dataUrl: 'data:audio/mp4;base64,VOICEMEMO' }],
  ['a link track that carries a data string', { kind: 'link', name: 'L', url: 'https://example.com/song', dataUrl: 'data:audio/mp4;base64,LINKDATA' }],
  // Not a guard against the read-back: the stand-in for this audio passes the checks the real string fails, so the
  // merge sees a track "added elsewhere" and reads it back anyway. It is kept as a behaviour test.
  ['audio the current checks refuse', { kind: 'audio', name: 'A', dataUrl: 'data:audio/mp4;base64,%%%%not-base64' }],
]

for (const [name, track] of HIDDEN_TRACKS) {
  test(`${name} survives an unrelated edit, and no placeholder is stored in its place`, async () => {
    const browser = createFakeBrowser()
    await seedStored(browser, { ...structuredClone(createSampleMemoir()), id: 'm1', musicTrack: track })
    const fake = browser.idb
    const { library } = tab(browser)
    const base = await library.load('m1')
    assert.ok(base, 'the memoir reads without the track')
    assert.equal(base.musicTrack?.kind === 'audio', false)
    const stored = assetRecords(fake, 'm1').map((asset) => asset.data).sort()

    await library.save({ draft: edit(base, { title: 'Title only' }), base })
    assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.data).sort(), stored, 'every data string is still there, unchanged')
    for (const asset of assetRecords(fake, 'm1')) assert.equal(asset.data.startsWith('asset:') || asset.data.startsWith('data:audio/x-memoir-asset'), false)
    assert.deepEqual((records(fake)[0].body as { musicTrack: { kind: string } }).musicTrack.kind, track.kind)
    assertNoOrphans(fake)

    // A second edit from the memoir the first returned, and one where the draft removes a photo, keep it too.
    const again = await library.load('m1')
    assert.ok(again)
    await library.save({ draft: edit(again, { assets: again.assets.slice(0, 2), sections: again.sections.slice(0, 2) }), base: again })
    assert.equal(assetRecords(fake, 'm1').some((asset) => asset.data === (track.dataUrl as string)), true)
    assertNoOrphans(fake)
  })
}

test('a sealed memoir with a track the reader cannot see keeps its data through an edit', async () => {
  const browser = createFakeBrowser()
  const raw = { ...structuredClone(createSampleMemoir()), id: 's1', sealedUntil: '2999-01-01', musicTrack: { kind: 'recording', name: 'R', dataUrl: 'data:audio/mp4;base64,SEALEDVOICE' } }
  await seedStored(browser, raw)
  const { library } = tab(browser)
  const base = await library.load('s1')
  assert.ok(base)
  await library.save({ draft: edit(base, { notes: 'Edited while sealed' }), base })
  assert.equal(assetRecords(browser.idb, 's1').some((asset) => asset.data === 'data:audio/mp4;base64,SEALEDVOICE'), true)
  for (const asset of assetRecords(browser.idb, 's1')) assert.equal(asset.data.startsWith('data:audio/x-memoir-asset'), false)
  assertNoOrphans(browser.idb)
})

test('the placeholder guard names a leaked stand-in and lets real data through', () => {
  const created = new Set(['asset:5:aaaa', 'data:audio/x-memoir-asset;base64,4/bbbb'])
  const real = new Set(['data:image/jpeg;base64,real'])
  assert.equal(findPlaceholderLeak([{ id: 'p', data: 'data:image/jpeg;base64,real' }], created, real), null)
  assert.equal(findPlaceholderLeak([{ id: 'p', data: 'asset:hello' }], created, real), null, 'real data that only looks like one')
  assert.equal(findPlaceholderLeak([{ id: 'p', data: 'asset:5:aaaa' }], created, new Set([...real, 'asset:5:aaaa'])), null, 'a real string that equals a created placeholder')
  assert.equal(findPlaceholderLeak([{ id: 'ok', data: 'x' }, { id: 'p', data: 'asset:5:aaaa' }], created, real), 'p')
  assert.equal(findPlaceholderLeak([{ id: 'a', data: 'data:audio/x-memoir-asset;base64,4/bbbb' }], created, real), 'a')
})

test('photos and audio whose real data looks like a placeholder save and round trip', async () => {
  const { fake, library } = await started()
  const second = 'data:image/jpeg;base64,bbbb'
  const lookalike = `asset:${second.length}:${assetHash('photo', second)}`
  const audio = 'data:audio/x-memoir-asset;base64,4/0123456789abcdef'
  const draft = memoir('m1', {
    assets: [photo('asset-1', 'aaaa'), { ...photo('asset-2', 'bbbb'), dataUrl: second }, { ...photo('asset-3', 'cccc'), dataUrl: 'asset:hello' }, { ...photo('asset-4', 'dddd'), dataUrl: lookalike }],
    sections: createSampleMemoir().sections,
    musicTrack: { kind: 'audio', name: 'Odd', dataUrl: audio },
  })
  const first = await saved(library, draft)
  assert.deepEqual(first, draft)
  assert.deepEqual(await library.load('m1'), draft)
  assert.deepEqual(await library.loadAsset('m1', 'asset-3'), 'asset:hello')

  // An edit keeps them, and a copy of the memoir (no known hashes) can be edited too.
  const loaded = await library.load('m1')
  assert.ok(loaded)
  const edited = (await library.save({ draft: edit(loaded, { title: 'Edited' }), base: loaded })).saved
  assert.deepEqual(edited.assets.map((asset) => asset.dataUrl), draft.assets.map((asset) => asset.dataUrl))
  const copy = structuredClone(edited)
  const again = (await library.save({ draft: edit(copy, { notes: 'From a copy' }), base: copy })).saved
  assert.deepEqual(again.assets.map((asset) => asset.dataUrl), draft.assets.map((asset) => asset.dataUrl))
  assert.equal(again.musicTrack?.kind === 'audio' && again.musicTrack.dataUrl, audio)
  assertNoOrphans(fake)
})

test('4c review: save and merge refuse a library that is not the authoritative copy yet (the memoirs are in the old layout until the migration commits), and write nothing', async () => {
  const browser = createFakeBrowser()
  const one = tab(browser)
  await one.library.ensure({ origin: 'migrated', authoritative: false })
  const before = JSON.stringify(browser.idb.snapshot())
  await assert.rejects(one.library.save({ draft: memoir('m1'), base: null }), LibraryNotAuthoritativeError)
  await assert.rejects(one.library.merge([memoir('m2')]), (error: unknown) => error instanceof LibraryNotAuthoritativeError || (error as { cause?: unknown }).cause instanceof LibraryNotAuthoritativeError)
  assert.equal(JSON.stringify(browser.idb.snapshot()), before, 'nothing was written')
  // The same library once it is authoritative saves as before.
  const lib = browser.idb.view('memoir.library', 'meta')
  lib.set('library', { ...(lib.get('library') as LibraryMeta), authoritative: true })
  assert.equal((await one.library.save({ draft: memoir('m1'), base: null })).saved.id, 'm1')
})

// ---------------------------------------------------------------------------------------------------
// The voice note: an asset of its own, next to the song's

const SONG = { kind: 'audio' as const, name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' }
const voice = (data: string) => ({ dataUrl: `data:audio/webm;base64,${data}`, seconds: 12, recordedAt: '2026-04-25T18:00:00.000Z' })

test('a voice note is stored beside the song as its own asset, loads back whole and can be read alone', async () => {
  const { fake, library } = await started()
  const draft = memoir('m1', { musicTrack: SONG, voiceNote: voice('BBBB') })
  await saved(library, draft)

  assert.deepEqual(await library.load('m1'), draft)
  const body = records(fake)[0].body as { voiceNote: { seconds: number; dataUrl: { key: string } } }
  assert.match(body.voiceNote.dataUrl.key, /^voice:m1#/)
  assert.equal(body.voiceNote.seconds, 12)
  assert.equal(JSON.stringify(body).includes('base64'), false, 'no data string stays in the body')
  assert.equal(metaOf(fake).stats.audioBytes, SONG.dataUrl.length + voice('BBBB').dataUrl.length)
  assert.equal(await library.loadAsset('m1', 'voice:m1'), voice('BBBB').dataUrl)
  assert.equal(await library.loadAsset('m1', 'audio:m1'), SONG.dataUrl)
  const summary = open((await library.list()).summaries[0])
  assert.equal('voiceNote' in summary, false)
  assert.equal(summary.bytes, 3 * 'data:image/jpeg;base64,aaaa'.length + SONG.dataUrl.length + voice('BBBB').dataUrl.length)
  assertNoOrphans(fake)
})

test('without a song, the song key answers nothing even when there is a voice note', async () => {
  const { library } = await started()
  await saved(library, memoir('m1', { voiceNote: voice('BBBB') }))
  assert.equal(await library.loadAsset('m1', 'audio:m1'), null)
})

test('recording again releases the old recording, removing releases it, and an edit elsewhere keeps it', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1', { voiceNote: voice('BBBB') }))
  const second = await saved(library, edit(first, { voiceNote: voice('CCCC') }), first)
  assert.deepEqual(assetRecords(fake, 'm1').filter((asset) => asset.kind === 'audio').map((asset) => asset.data), [voice('CCCC').dataUrl])
  const third = await saved(library, edit(second, { title: 'Renamed' }, '2026-05-02T08:00:00.000Z'), second)
  assert.equal(third.voiceNote?.dataUrl, voice('CCCC').dataUrl)
  const fourth = await saved(library, edit(third, { voiceNote: undefined }, '2026-05-03T08:00:00.000Z'), third)
  assert.equal('voiceNote' in fourth, false)
  assert.equal(assetRecords(fake, 'm1').filter((asset) => asset.kind === 'audio').length, 0)
  assert.equal(metaOf(fake).stats.audioBytes, 0)
  assertNoOrphans(fake)
})

test('removing a memoir removes its recording, and a recording that went missing is reported, not dropped', async () => {
  const { fake, library } = await started()
  const one = await saved(library, memoir('m1', { voiceNote: voice('BBBB') }))
  const key = assetRecords(fake, 'm1').find((asset) => asset.kind === 'audio')!.id
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['m1', key])
  assert.deepEqual(await library.loadResult('m1'), { ok: false, reason: 'missing-assets', missing: [key] })
  await library.remove('m1', one.updatedAt, 1)
  assert.equal(assetRecords(fake).length, 0)
})
