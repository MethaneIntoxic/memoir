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
  assert.equal(result.report.summaries.length, 1)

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
  await library.remove('m1', first.updatedAt)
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
  await b.library.remove('m1', first.updatedAt)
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
  await library.remove('b', memoir('b').updatedAt)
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

  const result = await library.remove('a', a.updatedAt)
  assert.equal(result.removed, true)
  assert.deepEqual(result.report.summaries.map((summary) => summary.id), ['b'])
  assert.deepEqual(records(fake).map((record) => record.id), ['b'])
  assert.equal(assetRecords(fake, 'a').length, 0)
  assert.equal(assetRecords(fake, 'b').length, 3, 'the other memoir keeps its photos, which share ids with the removed one')
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).get('a'), { id: 'a', updatedAt: a.updatedAt, deletedAt: NOW } satisfies Tombstone)
  const imports = fake.view(LIBRARY_DB_NAME, STORE_META).get('imports') as ImportsState
  assert.deepEqual(imports.scrub, ['a'])
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assertNoOrphans(fake)
})

test('remove keeps an existing imports record and adds to its scrub list once', async () => {
  const { fake, library } = await started()
  const imports: ImportsState = { preV4: 'pending', source: { x: '1' }, seen: {}, renamed: [], held: [], scrub: ['earlier'] }
  fake.view(LIBRARY_DB_NAME, STORE_META).set('imports', imports)
  const a = await saved(library, memoir('a'))
  await library.remove('a', a.updatedAt)
  const again = await saved(library, memoir('a'))
  await library.remove('a', again.updatedAt)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('imports'), { ...imports, scrub: ['earlier', 'a'] })
})

test('remove refuses a memoir that changed since the person looked, and one that is not there', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  await saved(library, edit(first, { title: 'Changed elsewhere' }, '2026-05-09T00:00:00.000Z'), first)
  const before = fake.snapshot()

  const stale = await library.remove('m1', first.updatedAt)
  assert.equal(stale.removed, false)
  assert.equal(stale.removed === false && stale.reason, 'changed')
  const missing = await library.remove('nobody', first.updatedAt)
  assert.equal(missing.removed === false && missing.reason, 'missing')
  assert.deepEqual(fake.snapshot(), before)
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
  await assert.rejects(library.remove('m1', first.updatedAt))
  assert.deepEqual(fake.snapshot(), before)
  assert.equal((await library.remove('m1', first.updatedAt)).removed, true)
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
  assert.equal(result.report.summaries.length, 1)
})

// ---------------------------------------------------------------------------------------------------
// The format gate

test('a library at a newer format is read-only: nothing is listed, loaded, saved or removed', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('m1'))
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 2 })
  const before = fake.snapshot()

  await assert.rejects(library.save({ draft: edit(first, { title: 'Refused' }), base: first }), LibraryReadOnlyError)
  await assert.rejects(library.remove('m1', first.updatedAt), LibraryReadOnlyError)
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
