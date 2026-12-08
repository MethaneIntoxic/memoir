// Phase 3c (docs/19, 3.2, 4.2, 4.3, 5.2): `merge` (restore), `each` (backup) and the salvage store on the library
// of 3b, on the in-house fake IndexedDB. The restore cases mirror the ones `mergeLibrary`, `runLibraryRestore` and
// `clashesWithSealedMemoir` are tested with (library-backup.test.ts, backup-flow.test.ts), so the library decides
// exactly as the old restore did, plus what only the library has: tombstones, one transaction per memoir, quota and
// a crash between two of them.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { sealedClashKind } from './backup-flow.ts'
import { createLibraryBackup, mergeLibrary, readLibraryBackup } from './library-backup.ts'
import { createLibrary, mergeProgressOf } from './library-ops.ts'
import type { Library } from './library-ops.ts'
import {
  createLibraryStore,
  LIBRARY_DB_NAME,
  LibraryReadOnlyError,
  recordFromStored,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
  storedRefs,
} from './library-store.ts'
import type { AssetRecord, LibraryMeta, MemoirRecord, SalvageRecord, Tombstone } from './library-store.ts'
import { canonicalJson, isUnkeyedSalvageKey, salvageKey, sha256Hex, sha256Plain } from './salvage-key.ts'
import { BUILD, KNOWN_MEMOIR_FIELDS, NOTICE_MEMOIR_ID } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

type Browser = ReturnType<typeof createFakeBrowser>

const TODAY = '2026-06-01'
const NOW = '2026-06-01T10:00:00.000Z'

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

function sealedMemoir(id: string, extra: Partial<Memoir> = {}): Memoir {
  return memoir(id, { sealedUntil: '2999-01-01', ...extra })
}

function records(fake: FakeIdb): MemoirRecord[] {
  return fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values() as MemoirRecord[]
}

function recordOf(fake: FakeIdb, id: string): MemoirRecord {
  const found = records(fake).find((record) => record.id === id)
  assert.ok(found, `a record for ${id}`)
  return found
}

function assetRecords(fake: FakeIdb, memoirId?: string): AssetRecord[] {
  const all = fake.view(LIBRARY_DB_NAME, STORE_ASSETS).values() as AssetRecord[]
  return memoirId === undefined ? all : all.filter((asset) => asset.memoirId === memoirId)
}

function tombstones(fake: FakeIdb): Tombstone[] {
  return fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).values() as Tombstone[]
}

function metaOf(fake: FakeIdb): LibraryMeta {
  return fake.view(LIBRARY_DB_NAME, STORE_META).get('library') as LibraryMeta
}

function assertNoOrphans(fake: FakeIdb): void {
  const referenced = new Set<string>()
  for (const record of records(fake)) {
    for (const key of storedRefs(record.body).keys()) referenced.add(`${record.id}\0${key}`)
  }
  const present = new Set(assetRecords(fake).map((asset) => `${asset.memoirId}\0${asset.id}`))
  assert.deepEqual([...present].sort(), [...referenced].sort())
}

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

function ids(): () => string {
  let n = 0
  return () => `fresh-${(n += 1)}`
}

async function seedStored(browser: Browser, raw: unknown, extra: Record<string, unknown> = {}): Promise<void> {
  const split = recordFromStored(raw)
  assert.ok(split)
  const { store, library } = tab(browser)
  await library.ensure({ origin: 'fresh', authoritative: true })
  const handle = await store.open()
  await handle.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => {
    tx.objectStore(STORE_MEMOIRS).put({ ...split.record, ...extra })
    for (const asset of split.assets) tx.objectStore(STORE_ASSETS).put(asset)
  })
}

async function saved(library: Library, draft: Memoir, base: Memoir | null = null): Promise<Memoir> {
  return (await library.save({ draft, base })).saved
}

async function everything(library: Library): Promise<Memoir[]> {
  const found: Memoir[] = []
  for await (const item of library.each()) found.push(item)
  return found
}

// ---------------------------------------------------------------------------------------------------
// merge: the rules of mergeLibrary

test('a restore into an empty library adds every memoir whole, and the notice memoir an older build backed up is dropped', async () => {
  const { fake, library } = await started()
  const audio = memoir('with-audio', { musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } })
  const incoming = [memoir('a'), audio, memoir(NOTICE_MEMOIR_ID, { title: 'Update Memoir to see your library' })]

  const outcome = await library.merge(incoming)
  assert.deepEqual({ ...outcome, report: undefined }, {
    added: 2, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0, report: undefined,
  })
  assert.deepEqual(outcome.report?.summaries.map(({ id }) => id).sort(), ['a', 'with-audio'])
  assert.deepEqual(await library.load('a'), incoming[0])
  assert.deepEqual(await library.load('with-audio'), audio)
  assert.equal(await library.load(NOTICE_MEMOIR_ID), null)
  assert.equal(recordOf(fake, 'a').rev, 1)
  assert.equal(assetRecords(fake, 'with-audio').length, 4)
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assert.equal(metaOf(fake).lastWrite?.build, 'test-build')
  assert.deepEqual(fake.uncaught, [])
})

test('merge decides like mergeLibrary: newer wins by instant, equal and older stay, nothing is deleted', async () => {
  const { fake, library } = await started()
  const keptOnlyLocal = memoir('local-only', { title: 'Local only', updatedAt: '2026-05-01T10:00:00.000Z' })
  const keptNewerLocal = memoir('newer-local', { title: 'Newer local edit', updatedAt: '2026-05-10T10:00:00.000Z' })
  const keptSameTime = memoir('same-time', { title: 'Same timestamp local', updatedAt: '2026-05-10T10:00:00.000Z' })
  const toBeUpdated = memoir('older-local', { title: 'Old local title', updatedAt: '2026-05-05T12:00:00+02:00' }) // 10:00:00Z
  const existing = [keptOnlyLocal, keptNewerLocal, keptSameTime, toBeUpdated]
  for (const item of existing) await saved(library, item)
  const before = new Map(records(fake).map((record) => [record.id, structuredClone(record)]))

  const incoming = [
    memoir('newer-local', { title: 'Stale backup copy', updatedAt: '2026-05-09T10:00:00.000Z' }),
    memoir('same-time', { title: 'Same timestamp backup', updatedAt: '2026-05-10T10:00:00.000Z' }),
    memoir('older-local', { title: 'Newer backup title', updatedAt: '2026-05-05T10:00:01.000Z' }), // one second later than 12:00:00+02:00
    memoir('brand-new', { title: 'Restored from backup', updatedAt: '2026-05-12T10:00:00.000Z' }),
  ]
  const expected = mergeLibrary(existing, incoming)
  const outcome = await library.merge(incoming)

  assert.equal(outcome.added, expected.added)
  assert.equal(outcome.updated, expected.updated)
  assert.equal(outcome.unchanged, expected.unchanged)
  assert.deepEqual(outcome.renamed, expected.renamed)
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [1, 1, 2])
  const now = await everything(library)
  assert.deepEqual(now.map(({ id }) => id), ['brand-new', 'local-only', 'newer-local', 'older-local', 'same-time'])
  assert.deepEqual(
    Object.fromEntries(now.map((item) => [item.id, item.title])),
    Object.fromEntries(expected.memoirs.map((item) => [item.id, item.title])),
  )
  // The records that were not replaced were not written at all.
  for (const id of ['local-only', 'newer-local', 'same-time']) assert.deepEqual(recordOf(fake, id), before.get(id))
  assert.equal(recordOf(fake, 'older-local').rev, 2)
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
})

test('an unreadable updatedAt never wins, and a stored one that is not a date loses to a real one', async () => {
  const { library } = await started()
  const existing = [
    memoir('m-invalid-date', { title: 'Old broken date', updatedAt: 'not-a-date' }),
    memoir('m-valid-date', { title: 'Valid date', updatedAt: '2026-05-01T10:00:00.000Z' }),
  ]
  for (const item of existing) await saved(library, item)
  const incoming = [
    memoir('m-invalid-date', { title: 'Fixed date', updatedAt: '2026-05-01T10:00:00.000Z' }),
    memoir('m-valid-date', { title: 'Broken incoming date', updatedAt: 'not-a-date' }),
  ]
  const expected = mergeLibrary(existing, incoming)
  const outcome = await library.merge(incoming)
  assert.deepEqual([outcome.updated, outcome.unchanged], [expected.updated, expected.unchanged])
  assert.equal((await library.load('m-invalid-date'))?.title, 'Fixed date')
  assert.equal((await library.load('m-valid-date'))?.title, 'Valid date')
})

test('one invalid memoir stops the restore before anything is written', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('kept'))
  const before = fake.snapshot()
  const commits = fake.writeCommits
  const invalid = { ...memoir('bad'), assets: [] }
  await assert.rejects(library.merge([memoir('ok'), invalid]), /couldn't be read\. Nothing was changed/)
  assert.deepEqual(fake.snapshot(), before)
  assert.equal(fake.writeCommits, commits, 'no transaction was even opened')
})

test('a restore with nothing new writes nothing', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('a'))
  await saved(library, memoir('b', { updatedAt: '2026-05-01T00:00:00.000Z' }))
  const before = fake.snapshot()
  const outcome = await library.merge([structuredClone(first), memoir('b', { title: 'Older', updatedAt: '2020-01-01T00:00:00.000Z' })])
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [0, 0, 2])
  assert.deepEqual(fake.snapshot(), before)
  assert.deepEqual(fake.snapshot(), before)
})

test('duplicate ids in a backup: identical copies merge, different ones both arrive under a new id, and the library keeps what it had', async () => {
  const one = memoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = memoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })

  // Into an empty library: both arrive, the second under a new id, and the person can be told.
  const empty = await started()
  const intoEmpty = await empty.library.merge([one, two], { createId: ids() })
  assert.deepEqual([intoEmpty.added, intoEmpty.unchanged], [2, 0])
  assert.deepEqual(intoEmpty.renamed, [{ title: 'Second twin', id: 'twin', newId: 'fresh-1' }])
  assert.deepEqual(await empty.library.load('twin'), one)
  assert.deepEqual(await empty.library.load('fresh-1'), { ...two, id: 'fresh-1' })
  assert.equal(assetRecords(empty.fake, 'fresh-1').length, 3)
  assertNoOrphans(empty.fake)

  // Into a library that already holds one of them: that one is unchanged, the other still arrives.
  const populated = await started()
  await saved(populated.library, memoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' }))
  await saved(populated.library, memoir('other'))
  const merged = await populated.library.merge([one, two], { createId: ids() })
  assert.deepEqual([merged.added, merged.unchanged, merged.updated], [1, 1, 0])
  assert.equal((await everything(populated.library)).length, 3)

  // Two identical copies are one.
  const same = await started()
  const dedup = await same.library.merge([memoir('x', { title: 'A' }), memoir('x', { title: 'A' })])
  assert.deepEqual([dedup.added, dedup.unchanged, dedup.renamed.length], [1, 1, 0])
  assert.equal(records(same.fake).length, 1)
})

test('a library restore agrees with mergeLibrary behind the old restore flow, over many seeded backups', async () => {
  const DATES = ['2026-05-01T10:00:00.000Z', '2026-05-05T12:00:00+02:00', '2026-05-05T10:00:00.000Z', '2026-05-05T10:00:01.000Z', '2026-05-09T10:00:00.000Z', 'not-a-date']
  for (let seed = 1; seed <= 100; seed += 1) {
    let state = seed * 7919
    const roll = (n: number): number => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0
      return (state >>> 8) % n
    }
    let counter = 0
    const make = (id: string): Memoir => memoir(id, {
      title: `T${(counter += 1)}`,
      updatedAt: DATES[roll(DATES.length)],
      ...(roll(4) === 0 ? { sealedUntil: '2999-01-01' } : {}),
    })
    const existing = Array.from({ length: 1 + roll(5) }, (_, index) => make(`e${index}`))
    const incoming = Array.from({ length: 1 + roll(7) }, () => make(roll(3) === 0 ? `n${roll(3)}` : `e${roll(6)}`))

    const { fake, library } = await started()
    for (const item of existing) await saved(library, item)
    // What runLibraryRestore does before it calls mergeLibrary: copies that clash with a sealed memoir are left out.
    const addable = incoming.filter((item) => sealedClashKind(item, existing, undefined, true) === null)
    const expected = mergeLibrary(existing, addable, { createId: ids() })
    const outcome = await library.merge(incoming, { createId: ids() })

    const label = `seed ${seed} ${JSON.stringify({ existing: existing.map((m) => [m.id, m.updatedAt, m.sealedUntil]), incoming: incoming.map((m) => [m.id, m.updatedAt, m.sealedUntil, m.title]), exp: expected.memoirs.map((m) => [m.id, m.title]) })}`
    assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [expected.added, expected.updated, expected.unchanged], label)
    assert.equal(outcome.keptSealed, incoming.length - addable.length, label)
    assert.deepEqual(outcome.renamed, expected.renamed, label)
    const shape = (item: Memoir) => [item.id, item.title, item.updatedAt, item.sealedUntil ?? null]
    assert.deepEqual((await everything(library)).map(shape).sort(), expected.memoirs.map(shape).sort(), label)
    assertNoOrphans(fake)
    assert.deepEqual(metaOf(fake).stats, countedStats(fake), label)
  }
})

test('a fresh id never collides with a stored memoir or one that comes later in the same backup', async () => {
  const { library } = await started()
  await saved(library, memoir('fresh-1', { title: 'Already here' }))
  const outcome = await library.merge(
    [memoir('x', { title: 'A' }), memoir('x', { title: 'B' }), memoir('fresh-2', { title: 'Later in the file' })],
    { createId: ids() },
  )
  assert.deepEqual(outcome.renamed.map(({ newId }) => newId), ['fresh-3'])
  assert.equal((await library.load('fresh-1'))?.title, 'Already here')
  assert.equal((await library.load('fresh-2'))?.title, 'Later in the file')
  assert.equal((await library.load('fresh-3'))?.title, 'B')
})

test('a stored record that cannot be read keeps its id: the copy is added under a new one and the record is left alone', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('m1'))
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  view.set('m1', { ...recordOf(fake, 'm1'), body: { id: 'm1', junk: true } })
  const before = structuredClone(recordOf(fake, 'm1'))

  const outcome = await library.merge([memoir('m1', { title: 'The copy', updatedAt: '2030-01-01T00:00:00.000Z' })], { createId: ids() })
  assert.deepEqual([outcome.added, outcome.renamed.length], [1, 1])
  assert.deepEqual(recordOf(fake, 'm1'), before)
  assert.equal((await library.load('fresh-1'))?.title, 'The copy')
})

// ---------------------------------------------------------------------------------------------------
// merge: sealed clashes

test('a copy with no seal never replaces a stored sealed memoir, however new, and is counted but never named', async () => {
  const { fake, library } = await started()
  const stored = await saved(library, sealedMemoir('a', { title: 'Secret', updatedAt: '2026-01-01T00:00:00.000Z' }))
  const before = fake.snapshot()
  const keptRecord = structuredClone(recordOf(fake, 'a'))

  const open = memoir('a', { title: 'Open copy', updatedAt: '2030-01-01T00:00:00.000Z' })
  assert.equal(sealedClashKind(open, [stored]), 'kept', 'the old restore flow called this the same')
  const outcome = await library.merge([open, memoir('b')])
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged, outcome.keptSealed, outcome.hiddenSealed], [1, 0, 0, 1, 0])
  assert.deepEqual((await library.load('a')), stored)
  assert.equal(JSON.stringify(outcome).includes('Open copy'), false)
  assert.equal(JSON.stringify(outcome).includes('Secret'), false)
  assert.equal(records(fake).length, 2)
  assert.notDeepEqual(fake.snapshot(), before, 'b was added')
  assert.deepEqual(recordOf(fake, 'a'), keptRecord)
})

test('a copy that carries its own seal is merged by date, and an open stored memoir can be sealed by a newer copy', async () => {
  const { library } = await started()
  const stored = await saved(library, sealedMemoir('a', { title: 'Stored sealed', updatedAt: '2026-01-01T00:00:00.000Z' }))
  const newerSealed = sealedMemoir('a', { title: 'Newer and sealed', updatedAt: '2027-01-01T00:00:00.000Z', sealedUntil: '2998-01-01' })
  assert.equal(sealedClashKind(newerSealed, [stored], undefined, true), null)
  const olderSealed = sealedMemoir('a', { title: 'Older and sealed', updatedAt: '2025-01-01T00:00:00.000Z' })

  const first = await library.merge([olderSealed])
  assert.deepEqual([first.updated, first.unchanged, first.keptSealed], [0, 1, 0])
  const second = await library.merge([newerSealed])
  assert.deepEqual([second.updated, second.unchanged, second.keptSealed], [1, 0, 0])
  const now = await library.load('a')
  assert.equal(now?.title, 'Newer and sealed')
  assert.equal(now?.sealedUntil, '2998-01-01')

  await saved(library, memoir('open', { updatedAt: '2026-01-01T00:00:00.000Z' }))
  const seals = await library.merge([sealedMemoir('open', { title: 'Sealed since', updatedAt: '2026-02-01T00:00:00.000Z' })])
  assert.equal(seals.updated, 1)
  assert.equal((await library.load('open'))?.sealedUntil, '2999-01-01')
})

test('an unsettled capsule whose day has come still counts as sealed, and a restore never settles one', async () => {
  // Written plain before the envelope existed, or by a build that does not settle: the record holds a seal whose day has come.
  const browser = createFakeBrowser()
  await seedStored(browser, { ...structuredClone(createSampleMemoir()), id: 'past', sealedUntil: '2000-01-01', updatedAt: '2026-01-01T00:00:00.000Z' })
  const fake = browser.idb
  const { library } = tab(browser)
  assert.equal((await library.merge([memoir('past', { title: 'Open copy', updatedAt: '2030-01-01T00:00:00.000Z' })])).keptSealed, 1)
  const outcome = await library.merge([memoir('past-2', { sealedUntil: '2000-01-01' })])
  assert.equal(outcome.added, 1)
  const body = recordOf(fake, 'past-2').body as { sealedUntil?: string; capsuleOpenedOn?: string }
  assert.equal(body.sealedUntil, '2000-01-01', 'a replacement writes the seal as it came')
  assert.equal(body.capsuleOpenedOn, undefined)
})

test('a copy whose id belongs to a sealed record this build cannot read is left out, counted, and the record stays', async () => {
  const { fake, library } = await started()
  await saved(library, sealedMemoir('s1', { title: 'Secret' }))
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  view.set('s1', { ...recordOf(fake, 's1'), body: { ...recordOf(fake, 's1').body, sealedUntil: 'a day from a newer build' } })
  const before = structuredClone(recordOf(fake, 's1'))
  assert.equal(sealedClashKind(memoir('s1'), [], { sealedIds: new Set(['s1']) }), 'hidden')

  // Neither a plain copy nor one with a seal of its own may land: both would undo what the newer build did.
  const outcome = await library.merge([memoir('s1', { updatedAt: '2030-01-01T00:00:00.000Z' }), sealedMemoir('s1', { updatedAt: '2031-01-01T00:00:00.000Z' }), memoir('b')])
  assert.deepEqual([outcome.added, outcome.hiddenSealed, outcome.keptSealed], [1, 2, 0])
  assert.deepEqual(recordOf(fake, 's1'), before)
  assert.equal(JSON.stringify(outcome).includes('Secret'), false)
})

// ---------------------------------------------------------------------------------------------------
// merge: tombstones

test('a copy that is not newer than a delete stays deleted, in the same restore or a later one; a newer copy is added back', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('gone', { updatedAt: '2026-05-01T10:00:00.000Z' }))
  await saved(library, memoir('stays'))
  const revision = recordOf(fake, 'gone').rev
  assert.equal((await library.remove('gone', first.updatedAt, revision)).removed, true)
  assert.equal(tombstones(fake).length, 1)

  const outcome = await library.merge([
    memoir('gone', { title: 'Same version', updatedAt: '2026-05-01T10:00:00.000Z' }),
    memoir('gone', { title: 'Older version', updatedAt: '2026-04-01T10:00:00.000Z' }),
  ])
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged, outcome.skippedDeleted], [0, 0, 0, 2])
  assert.equal(await library.load('gone'), null, 'the deleted memoir did not come back')
  assert.equal(tombstones(fake).length, 1)
  // Again, and with an instant that is the same time in another zone.
  assert.equal((await library.merge([memoir('gone', { updatedAt: '2026-05-01T12:00:00+02:00' })])).skippedDeleted, 1)
  assert.equal(await library.load('gone'), null)

  // Edited after the delete: an edit is never discarded.
  const edited = await library.merge([memoir('gone', { title: 'Edited later', updatedAt: '2026-06-01T09:00:00.000Z' })])
  assert.deepEqual([edited.added, edited.skippedDeleted], [1, 0])
  assert.equal((await library.load('gone'))?.title, 'Edited later')
  assert.equal(tombstones(fake).length, 0, 'a memoir that is back needs no tombstone')
  assertNoOrphans(fake)
})

test('a tombstone with a date nobody can read keeps the memoir deleted', async () => {
  const { fake, library } = await started()
  fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).set('gone', { id: 'gone', updatedAt: 'garbage', deletedAt: NOW })
  const outcome = await library.merge([memoir('gone', { updatedAt: '2030-01-01T00:00:00.000Z' })])
  assert.deepEqual([outcome.added, outcome.skippedDeleted], [0, 1])
})

// ---------------------------------------------------------------------------------------------------
// merge: what is carried, and what a replacement writes

test('a record that is not replaced keeps its unknown fields, writer stamp and record keys exactly; a replaced one keeps its record keys', async () => {
  const browser = createFakeBrowser()
  const stamp = { build: 'later-build', fields: ['title'] }
  const raw = { ...structuredClone(createSampleMemoir()), id: 'm1', updatedAt: '2026-05-01T00:00:00.000Z', futureField: { nested: [1, 2] }, _w: stamp }
  await seedStored(browser, raw, { futureRecordKey: 'kept' })
  await seedStored(browser, { ...structuredClone(createSampleMemoir()), id: 'm2', updatedAt: '2026-05-01T00:00:00.000Z', futureField: 'x', _w: stamp }, { futureRecordKey: 'kept too' })
  const fake = browser.idb
  const { library } = tab(browser)
  const before = structuredClone(recordOf(fake, 'm1'))

  // Same, older and equal copies: not written.
  const outcome = await library.merge([memoir('m1', { updatedAt: '2026-05-01T00:00:00.000Z' })])
  const older = await library.merge([memoir('m1', { title: 'Older', updatedAt: '2026-01-01T00:00:00.000Z' })])
  assert.deepEqual([outcome.updated, outcome.unchanged, older.updated, older.unchanged], [0, 1, 0, 1])
  assert.deepEqual(recordOf(fake, 'm1'), before)
  assert.deepEqual((recordOf(fake, 'm1').body as { _w: unknown })._w, stamp)

  // A newer copy replaces the memoir as the old restore did (written as it is, stamped by this build) and
  // the keys a later build put on the record stay.
  const replaced = await library.merge([memoir('m2', { title: 'Newer copy', updatedAt: '2026-06-01T00:00:00.000Z' })])
  assert.equal(replaced.updated, 1)
  const record = recordOf(fake, 'm2') as MemoirRecord & { futureRecordKey?: string }
  assert.equal(record.futureRecordKey, 'kept too')
  assert.equal(record.rev, 2)
  const body = record.body as { futureField?: unknown; _w?: { build: string; fields: string[] } }
  assert.equal(body.futureField, undefined, 'the copy is written as it is: a replacement has no pass-through')
  assert.equal(body._w?.build, BUILD)
  assert.deepEqual(body._w?.fields, [...KNOWN_MEMOIR_FIELDS])
  assert.notEqual(body._w?.build, 'later-build')
  assertNoOrphans(fake)
})

test('a replacement writes every asset record, releases the ones it no longer refers to, and changes same-length data under one id', async () => {
  const { fake, library } = await started()
  const stored = await saved(library, memoir('m1', {
    assets: [photo('p1', 'aaaa'), photo('p2', 'bbbb'), photo('p3', 'cccc')],
    sections: createSampleMemoir().sections.map((section, index) => ({ ...section, assetId: ['p1', 'p2', 'p3'][index] ?? 'p1' })),
    musicTrack: { kind: 'audio', name: 'Old', dataUrl: 'data:audio/mpeg;base64,AAAA' },
  }))
  assert.equal(assetRecords(fake, 'm1').length, 4)

  const copy: Memoir = {
    ...stored,
    updatedAt: '2026-07-01T00:00:00.000Z',
    // p1 keeps its data, p2 is gone, p3 has other data of the same length, p4 is new, the audio changed.
    assets: [photo('p1', 'aaaa'), photo('p3', 'zzzz'), photo('p4', 'dddd')],
    sections: stored.sections.map((section) => ({ ...section, assetId: 'p1' })),
    musicTrack: { kind: 'audio', name: 'New', dataUrl: 'data:audio/mpeg;base64,BBBB' },
  }
  const outcome = await library.merge([copy])
  assert.equal(outcome.updated, 1)
  assert.deepEqual(await library.load('m1'), copy)
  assert.deepEqual(assetRecords(fake, 'm1').map((asset) => asset.data).sort(), [
    'data:audio/mpeg;base64,BBBB', 'data:image/jpeg;base64,aaaa', 'data:image/jpeg;base64,dddd', 'data:image/jpeg;base64,zzzz',
  ])
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
})

test('every memoir of one restore is its own transaction, so a restore of many keeps each one whole', async () => {
  const { fake, library } = await started()
  const before = fake.writeCommits
  await library.merge([memoir('a'), memoir('b'), memoir('c')])
  assert.equal(fake.writeCommits - before, 3)
  assert.equal(records(fake).length, 3)
})

// ---------------------------------------------------------------------------------------------------
// merge: failures

test('a restore that runs out of quota at a commit keeps what landed, leaves no trace of the memoir that failed, and finishes when run again', async () => {
  // How many bytes one small memoir takes here.
  const probe = await started()
  const empty = probe.fake.usageBytes()
  await probe.library.merge([memoir('a')])
  const one = probe.fake.usageBytes() - empty

  const { fake, library } = await started()
  const start = fake.usageBytes()
  fake.quotaBytes = start + one + 400
  const big = `data:image/jpeg;base64,${'A'.repeat(6000)}`
  const incoming = [memoir('a'), memoir('big', { assets: [{ ...photo('p1', 'x'), dataUrl: big }], sections: [] }), memoir('c')]
  incoming[1] = { ...incoming[1], sections: [{ id: 's1', assetId: 'p1', caption: 'c', body: 'b' }] }

  await assert.rejects(library.merge(incoming), (error) => {
    // The error is the one the browser raised, so it classifies as before, and it says how far the restore got.
    assert.equal((error as { name?: string }).name, 'QuotaExceededError')
    assert.deepEqual(mergeProgressOf(error), {
      added: 1, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0,
    })
    return true
  })
  assert.deepEqual(records(fake).map(({ id }) => id), ['a'], 'a restore keeps what it wrote and never deletes')
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assert.equal(assetRecords(fake, 'big').length, 0)

  fake.quotaBytes = null
  const again = await library.merge(incoming)
  assert.deepEqual([again.added, again.unchanged], [2, 1])
  assert.deepEqual(records(fake).map(({ id }) => id), ['a', 'big', 'c'])
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
  assert.deepEqual(fake.uncaught, [])
})

test('an aborted restore stops between two memoirs with the signal reason, and keeps what it wrote', async () => {
  const { fake, library } = await started()
  const controller = new AbortController()
  const reason = new Error('Delete all started')
  let seen = 0
  fake.failOn((info) => {
    // After the first memoir has been written, the person starts Delete all.
    if (info.store === STORE_MEMOIRS && info.op === 'put') seen += 1
    if (seen === 1 && info.store === STORE_MEMOIRS && info.op === 'put') queueMicrotask(() => controller.abort(reason))
    return null
  })
  await assert.rejects(library.merge([memoir('a'), memoir('b'), memoir('c')], undefined, controller.signal), (error) => error === reason)
  assert.equal(mergeProgressOf(reason)?.added, 1, 'the reason itself carries how far the restore got')
  assert.deepEqual(records(fake).map(({ id }) => id), ['a'])
  assertNoOrphans(fake)
})

test('a crash before the commit of the second memoir loses that one and nothing else; running the restore again finishes it', async () => {
  const browser = createFakeBrowser()
  const fake = browser.idb
  const one = tab(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  const incoming = [memoir('a'), memoir('b'), memoir('c')]

  fake.crashBeforeCommit(2)
  const outcome = await fake.runUntilCrash(one.library.merge(incoming))
  assert.equal(outcome.crashed, true)
  browser.restart()
  assert.deepEqual(records(fake).map(({ id }) => id), ['a'])
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))

  const next = tab(browser)
  const again = await next.library.merge(incoming)
  assert.deepEqual([again.added, again.unchanged], [2, 1])
  assert.deepEqual((await everything(next.library)).map(({ id }) => id), ['a', 'b', 'c'])
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))
})

test('a crash after the commit of the second memoir keeps it whole, and running the restore again only adds the rest', async () => {
  const browser = createFakeBrowser()
  const fake = browser.idb
  const one = tab(browser)
  await one.library.ensure({ origin: 'fresh', authoritative: true })
  const incoming = [memoir('a'), memoir('b', { musicTrack: { kind: 'audio', name: 'S', dataUrl: 'data:audio/mpeg;base64,AAAA' } }), memoir('c')]

  fake.crashAfterCommit(2)
  const outcome = await fake.runUntilCrash(one.library.merge(incoming))
  assert.equal(outcome.crashed, true)
  browser.restart()
  assert.deepEqual(records(fake).map(({ id }) => id), ['a', 'b'])
  assert.equal(assetRecords(fake, 'b').length, 4)
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))

  const next = tab(browser)
  const again = await next.library.merge(incoming)
  assert.deepEqual([again.added, again.unchanged], [1, 2])
  assert.deepEqual(await next.library.load('b'), incoming[1])
  assertNoOrphans(fake)
})

test('a restore into a library at a newer format is refused and writes nothing', async () => {
  const { fake, library } = await started()
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 2 })
  const before = fake.snapshot()
  await assert.rejects(library.merge([memoir('a')]), LibraryReadOnlyError)
  assert.deepEqual(fake.snapshot(), before)
})

// ---------------------------------------------------------------------------------------------------
// each

test('each gives every memoir whole, one at a time, in id order, and never the notice memoir', async () => {
  const { fake, library } = await started()
  for (const id of ['c', 'a', 'b']) await saved(library, memoir(id, { updatedAt: id === 'a' ? '2030-01-01T00:00:00.000Z' : '2026-01-01T00:00:00.000Z' }))
  await saved(library, sealedMemoir('s', { musicTrack: { kind: 'audio', name: 'S', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  // The notice memoir cannot be put there by this library, but a record that is there is still never given.
  const view = fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS)
  view.set(NOTICE_MEMOIR_ID, { ...recordOf(fake, 'a'), id: NOTICE_MEMOIR_ID })
  const found = await everything(library)
  assert.deepEqual(found.map(({ id }) => id), ['a', 'b', 'c', 's'])
  assert.deepEqual(found[0], await library.load('a'))
  assert.equal(found[3].sealedUntil, '2999-01-01', 'a sealed memoir is given whole; the backup wraps it')
  assert.equal(found[3].musicTrack?.kind === 'audio' && found[3].musicTrack.dataUrl, 'data:audio/mpeg;base64,AAAA')
})

test('each reads lazily: ids first, then one memoir per step, never a whole store, and the lock is free between steps', async () => {
  const { fake, library } = await started()
  for (const id of ['m1', 'm2', 'm3', 'm4']) await saved(library, memoir(id, { assets: [photo('p1', 'A'.repeat(500)), photo('p2', 'B'.repeat(500)), photo('p3', 'C'.repeat(500))] }))

  const counts = { assetGet: 0, assetGetAll: 0, memoirGet: 0, memoirGetAll: 0, memoirGetAllKeys: 0, cursors: 0 }
  fake.failOn((info) => {
    if (info.db !== LIBRARY_DB_NAME) return null
    if (info.store === STORE_ASSETS && info.op === 'get') counts.assetGet += 1
    if (info.store === STORE_ASSETS && (info.op === 'getAll' || info.op === 'openCursor')) counts.assetGetAll += 1
    if (info.store === STORE_MEMOIRS && info.op === 'get') counts.memoirGet += 1
    if (info.store === STORE_MEMOIRS && (info.op === 'getAll' || info.op === 'openCursor')) counts.memoirGetAll += 1
    if (info.store === STORE_MEMOIRS && info.op === 'getAllKeys') counts.memoirGetAllKeys += 1
    return null
  })

  const iterator = library.each()[Symbol.asyncIterator]()
  assert.deepEqual(counts, { assetGet: 0, assetGetAll: 0, memoirGet: 0, memoirGetAll: 0, memoirGetAllKeys: 0, cursors: 0 }, 'nothing is read before the first step')
  const first = await iterator.next()
  assert.equal(first.done, false)
  assert.equal(first.value.id, 'm1')
  assert.deepEqual(counts, { assetGet: 3, assetGetAll: 0, memoirGet: 1, memoirGetAll: 0, memoirGetAllKeys: 1, cursors: 0 })

  // The lock is not held while the caller has the memoir: a save from the loop goes through (a deadlock would hang).
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('each() held the library lock between steps')), 2000) })
  try {
    await Promise.race([saved(library, memoir('m5')), guard])
  } finally {
    clearTimeout(timer)
  }
  // That save listed the library to build its report, which is not each()'s doing.
  counts.memoirGetAll = 0

  const second = await iterator.next()
  assert.equal(second.value.id, 'm2')
  assert.deepEqual([counts.assetGet, counts.memoirGet, counts.memoirGetAllKeys], [6, 3, 1], 'one more memoir, not the rest (the 3b save read one record too)')

  // Stopping early leaves nothing open.
  await iterator.return?.()
  await fake.whenIdle()
  assert.equal(counts.assetGetAll + counts.memoirGetAll, 0)
  assert.deepEqual(fake.uncaught, [])
})

test('each skips a memoir deleted since the ids were read, gives one saved since as it is now, and names what it cannot give', async () => {
  const { fake, library } = await started()
  const a = await saved(library, memoir('a'))
  for (const id of ['b', 'c', 'd', 'e', 'f']) await saved(library, memoir(id))
  // d has lost a photo record, e is not a memoir any more, f has lost every photo: all stay where they are.
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['d', 'asset-2'])
  fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).set('e', { ...recordOf(fake, 'e'), body: { id: 'e', junk: true } })
  for (const id of ['asset-1', 'asset-2', 'asset-3']) fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['f', id])

  const skipped: Array<[string, string, string[] | undefined]> = []
  const seen: Memoir[] = []
  const iterator = library.each({ onSkip: (id, reason, detail) => skipped.push([id, reason, detail]) })[Symbol.asyncIterator]()
  seen.push((await iterator.next()).value as Memoir)
  assert.deepEqual(seen[0], a)
  // While the backup is going on: b is deleted, c is edited.
  const b = await library.load('b')
  await library.remove('b', b!.updatedAt, recordOf(fake, 'b').rev)
  const c = await library.load('c')
  await library.save({ draft: { ...c!, title: 'Edited meanwhile', updatedAt: '2026-06-01T00:00:00.000Z' }, base: c })
  for (let step = await iterator.next(); !step.done; step = await iterator.next()) seen.push(step.value)
  assert.deepEqual(seen.map(({ id }) => id), ['a', 'c', 'd'])
  assert.equal(seen[1].title, 'Edited meanwhile')
  assert.deepEqual(skipped, [['d', 'missing-assets-partial', ['asset-2']], ['e', 'unreadable', undefined], ['f', 'missing-assets', ['asset-1', 'asset-2', 'asset-3']]])
  for (const id of ['d', 'e', 'f']) assert.ok(recordOf(fake, id), 'nothing was deleted')
})

test('a memoir that lost a photo is backed up without it, with its text and the photos it has, and the stored record is not touched', async () => {
  const { fake, library } = await started()
  const whole = await saved(library, memoir('d', { title: 'Keeps its words', notes: 'Notes that must survive', musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['d', 'asset-2'])
  const before = fake.snapshot()

  const notes: Array<[string, string, string[] | undefined]> = []
  const found: Memoir[] = []
  for await (const item of library.each({ onSkip: (id, reason, detail) => notes.push([id, reason, detail]) })) found.push(item)
  assert.equal(found.length, 1)
  assert.equal(found[0].title, 'Keeps its words')
  assert.equal(found[0].notes, 'Notes that must survive')
  assert.deepEqual(found[0].assets.map((asset) => asset.id), ['asset-1', 'asset-3'])
  assert.deepEqual(found[0].assets.map((asset) => asset.dataUrl), [whole.assets[0].dataUrl, whole.assets[2].dataUrl])
  assert.equal(found[0].musicTrack?.kind === 'audio' && found[0].musicTrack.dataUrl, 'data:audio/mpeg;base64,AAAA')
  assert.deepEqual(notes, [['d', 'missing-assets-partial', ['asset-2']]])
  assert.deepEqual(fake.snapshot(), before)
  // load() still refuses it: an editor must not be handed a memoir with entries cut out.
  assert.deepEqual(await library.loadResult('d'), { ok: false, reason: 'missing-assets', missing: ['asset-2'] })

  // A missing soundtrack is cut out the same way.
  const audioKey = (recordOf(fake, 'd').body.musicTrack as { dataUrl: { key: string } }).dataUrl.key
  fake.view(LIBRARY_DB_NAME, STORE_ASSETS).delete(['d', audioKey])
  const again: Memoir[] = []
  for await (const item of library.each()) again.push(item)
  assert.equal(again[0].musicTrack, undefined)
  assert.equal(again[0].title, 'Keeps its words')
})

test('each reports a key that is not an id, and carries on', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('a'))
  const skipped: string[] = []
  // The memoirs store is keyed by `id`, so a non-string key can only arrive from a record whose id is not a string.
  fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).set(42, { id: 42, junk: true })
  const found: Memoir[] = []
  for await (const item of library.each({ onSkip: (id, reason) => skipped.push(`${id}:${reason}`) })) found.push(item)
  assert.deepEqual(found.map(({ id }) => id), ['a'])
  assert.deepEqual(skipped, ['42:unreadable'])
})

test('each of a library this build cannot read rejects instead of giving an empty backup', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('a'))
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 2 })
  await assert.rejects(everything(library), LibraryReadOnlyError)
  const unclaimed = tab(createFakeBrowser())
  await assert.rejects(everything(unclaimed.library), LibraryReadOnlyError)
})

test('each with an aborted signal stops with its reason', async () => {
  const { library } = await started()
  await saved(library, memoir('a'))
  const controller = new AbortController()
  controller.abort(new Error('stop'))
  await assert.rejects(async () => {
    for await (const item of library.each({ signal: controller.signal })) void item
  }, /stop/)
})

test('a backup made from each reads back and restores into another library as the same memoirs', async () => {
  const source = await started()
  await saved(source.library, memoir('plain', { title: 'Plain', musicTrack: { kind: 'audio', name: 'S', dataUrl: 'data:audio/mpeg;base64,AAAA' } }))
  await saved(source.library, sealedMemoir('sealed', { title: 'Secret' }))
  await saved(source.library, memoir('opened', { capsuleOpenedOn: '2001-02-03' }))
  const made = await createLibraryBackup(await everything(source.library), NOW)
  assert.deepEqual(made.skipped, [])
  const read = await readLibraryBackup(made.blob)
  assert.ok(read.ok)

  const target = await started()
  const outcome = await target.library.merge(read.memoirs)
  assert.deepEqual([outcome.added, outcome.updated, outcome.unchanged], [3, 0, 0])
  for (const id of ['plain', 'sealed', 'opened']) assert.deepEqual(await target.library.load(id), await source.library.load(id))
  assertNoOrphans(target.fake)
  // And again: nothing changes.
  const before = target.fake.snapshot()
  const second = await target.library.merge(read.memoirs)
  assert.deepEqual([second.added, second.updated, second.unchanged], [0, 0, 3])
  assert.deepEqual(target.fake.snapshot(), before)
})

// ---------------------------------------------------------------------------------------------------
// salvage

test('canonical JSON and the salvage key do not depend on key order, and the plain SHA-256 agrees with WebCrypto', async () => {
  assert.equal(
    canonicalJson({ b: 1, a: [undefined, { z: undefined, y: 2 }], c: undefined }),
    '{"a":[{"$undefined":1},{"y":2,"z":{"$undefined":1}}],"b":1,"c":{"$undefined":1}}',
  )
  assert.equal(await salvageKey('unreadable-memoir', { a: 1, b: { c: 2, d: 3 } }), await salvageKey('unreadable-memoir', { b: { d: 3, c: 2 }, a: 1 }))
  assert.notEqual(await salvageKey('unreadable-memoir', { a: 1 }), await salvageKey('duplicate-id', { a: 1 }))
  assert.notEqual(await salvageKey('unreadable-memoir', { a: 1 }), await salvageKey('unreadable-memoir', { a: 2 }))
  assert.match(await salvageKey('unreadable-memoir', null), /^unreadable-memoir:[0-9a-f]{64}$/)
  const cycle: Record<string, unknown> = {}
  cycle.self = cycle
  assert.throws(() => canonicalJson(cycle), /refers to itself/)
  for (const text of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'é🙂'.repeat(100)]) {
    assert.equal(sha256Plain(new TextEncoder().encode(text)), await sha256Hex(text))
  }
  assert.equal(sha256Plain(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
})

test('salvage keeps unreadable values verbatim under a deterministic key, once, and reads them back', async () => {
  const { fake, library } = await started()
  const junk = { id: 'x', title: 'Odd one', assets: 'not a list', futureField: { deep: [1, 2, { three: 3 }] } }
  const sealedJunk = { id: 's', title: 'Secret title', sealedUntil: 'a day from a newer build', sealed: 5 }
  const archive = '{"version":3,"memoirs":['
  const items = [
    { kind: 'unreadable-memoir' as const, source: 'idb:memoir.archive' as const, reason: 'No assets', raw: junk },
    { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'A seal this build cannot read', raw: sealedJunk },
    { kind: 'unparsed-archive' as const, source: 'ls:memoir.archive.corrupt' as const, reason: 'Not JSON', raw: archive },
    { kind: 'duplicate-id' as const, source: 'idb:memoir.archive' as const, reason: 'Second memoir with an id', raw: memoir('twin') },
  ]
  const first = await library.salvage([...items, { ...items[0], source: 'inbox' as const, reason: 'again' }])
  assert.equal(first.written, 4)
  assert.equal(first.kept, 0)
  assert.equal(first.keys.length, 4, 'the same value twice in one call is one record')
  assert.equal(first.keys[0], await salvageKey('unreadable-memoir', junk))

  // Verbatim, with what could be seen of it, and a sealed memoir's title never.
  const stored = await library.readSalvage(first.keys[0])
  assert.deepEqual(stored, {
    key: first.keys[0], at: NOW, kind: 'unreadable-memoir', source: 'idb:memoir.archive', reason: 'No assets', id: 'x', title: 'Odd one', raw: junk,
  })
  assert.notEqual(stored?.raw, junk, 'a copy, as stored')
  assert.deepEqual((await library.readSalvage(first.keys[2]))?.raw, archive)
  const sealed = await library.readSalvage(first.keys[1])
  assert.equal(sealed?.id, 's')
  assert.equal(JSON.stringify(sealed?.title ?? null).includes('Secret'), false)
  assert.deepEqual((await library.readSalvage(first.keys[3]))?.raw, memoir('twin'))
  assert.equal(await library.readSalvage('unreadable-memoir:nothing'), null)

  // Repeating the import adds nothing and keeps the first copy's date and source.
  const again = await library.salvage(items.map((item) => ({ ...item, reason: 'second time' })), undefined)
  assert.deepEqual([again.written, again.kept, again.keys], [0, 4, first.keys])
  assert.equal((await library.readSalvage(first.keys[0]))?.reason, 'No assets')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, 4)

  // The list has no raw values; the report says "couldn't be read" for what that means, and never for a copy of a readable memoir.
  const listed = await library.listSalvage()
  assert.equal(listed.length, 4)
  assert.equal(listed.every((entry) => !('raw' in entry)), true)
  const report = await library.list()
  assert.deepEqual(report.unreadable.map(({ id }) => id).sort(), [null, 's', 'x'])
  assert.equal(JSON.stringify(report).includes('Secret title'), false)
})

test('the title kept for a sealed value is judged on the library clock, not the device clock', async () => {
  const browser = createFakeBrowser()
  const before = tab(browser, { today: '2029-01-01' })
  const after = tab(browser, { today: '2031-01-01' })
  await before.library.ensure({ origin: 'fresh', authoritative: true })
  const raw = { id: 's', title: 'Secret title', sealedUntil: '2030-01-01', sealed: 5 }
  const one = await before.library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', raw }])
  const two = await after.library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', raw: { ...raw, id: 't' } }])
  assert.match((await before.library.readSalvage(one.keys[0]))?.title ?? '', /^Sealed until/)
  assert.equal((await before.library.readSalvage(two.keys[0]))?.title, null)
})

test('a salvage that runs out of quota writes nothing, and a record in salvage is never touched by a save, a restore or a remove', async () => {
  const { fake, library } = await started()
  const raw = { id: 'x', note: 'y'.repeat(4000) }
  const before = fake.snapshot()
  fake.quotaBytes = fake.usageBytes() + 500
  await assert.rejects(library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', raw }]), (error) => (error as { name?: string }).name === 'QuotaExceededError')
  assert.deepEqual(fake.snapshot(), before)
  fake.quotaBytes = null
  const done = await library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', raw }])
  const kept = structuredClone(await library.readSalvage(done.keys[0]))

  // The memoir with that id arrives later, is edited, restored over and deleted. The spare copy stays.
  await saved(library, memoir('x'))
  await library.merge([memoir('x', { title: 'Newer', updatedAt: '2030-01-01T00:00:00.000Z' })])
  await library.remove('x', '2030-01-01T00:00:00.000Z', recordOf(fake, 'x').rev)
  assert.deepEqual(await library.readSalvage(done.keys[0]), kept)
})

test('salvage is refused while the library is closed to this build, and nothing is written', async () => {
  const { fake, library } = await started()
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...metaOf(fake), format: 2 })
  await assert.rejects(library.salvage([{ kind: 'unparsed-archive', source: 'pre-v4', reason: 'r', raw: 'x' }]), LibraryReadOnlyError)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, 0)
  assert.deepEqual(await library.listSalvage(), [])
  assert.equal(await library.readSalvage('anything'), null)
})

test('a crash before or after the commit of a salvage leaves it all or nothing, and the repeat is harmless', async () => {
  for (const point of ['crashBeforeCommit', 'crashAfterCommit'] as const) {
    const browser = createFakeBrowser()
    const fake = browser.idb
    const one = tab(browser)
    await one.library.ensure({ origin: 'fresh', authoritative: true })
    const items = [
      { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'r', raw: { id: 'a' } },
      { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'r', raw: { id: 'b' } },
    ]
    fake[point](1)
    assert.equal((await fake.runUntilCrash(one.library.salvage(items))).crashed, true)
    browser.restart()
    const held = (fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values() as SalvageRecord[]).length
    assert.equal(held, point === 'crashBeforeCommit' ? 0 : 2)
    const next = tab(browser)
    const again = await next.library.salvage(items)
    assert.deepEqual([again.written, again.kept], point === 'crashBeforeCommit' ? [2, 0] : [0, 2])
    assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, 2)
  }
})

// ---------------------------------------------------------------------------------------------------
// tombstones: an explicit restore brings deleted memoirs back, an automatic import does not

test('a restore the person asked for brings back what they deleted, counts it, and clears the tombstone', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('gone', { title: 'Deleted once', updatedAt: '2026-05-01T10:00:00.000Z' }))
  await library.remove('gone', first.updatedAt, recordOf(fake, 'gone').rev)
  assert.equal(tombstones(fake).length, 1)
  const copies = [
    memoir('gone', { title: 'Older copy', updatedAt: '2026-04-01T10:00:00.000Z' }),
    memoir('fine', { title: 'Never deleted' }),
  ]

  // The default respects the delete, and writes nothing for it.
  const respected = await library.merge(copies)
  assert.deepEqual([respected.added, respected.skippedDeleted, respected.restoredDeleted], [1, 1, 0])
  assert.equal(await library.load('gone'), null)
  assert.equal(tombstones(fake).length, 1)

  const asked = await library.merge(copies, { tombstones: 'ignore' })
  assert.deepEqual([asked.added, asked.unchanged, asked.skippedDeleted, asked.restoredDeleted], [1, 1, 0, 1])
  assert.equal((await library.load('gone'))?.title, 'Older copy')
  assert.equal(tombstones(fake).length, 0)
  assertNoOrphans(fake)
  assert.deepEqual(metaOf(fake).stats, countedStats(fake))

  // A second run has nothing left to bring back.
  const again = await library.merge(copies, { tombstones: 'ignore' })
  assert.deepEqual([again.added, again.unchanged, again.restoredDeleted], [0, 2, 0])
})

test('an automatic import respects a tombstone and a restore ignores it, for a copy newer than the delete too', async () => {
  const { fake, library } = await started()
  const first = await saved(library, memoir('gone', { updatedAt: '2026-05-01T10:00:00.000Z' }))
  await library.remove('gone', first.updatedAt, recordOf(fake, 'gone').rev)
  const newer = memoir('gone', { title: 'Edited after', updatedAt: '2026-06-01T09:00:00.000Z' })
  const asked = await library.merge([newer], { tombstones: 'ignore' })
  assert.deepEqual([asked.added, asked.restoredDeleted], [1, 1], 'a restore counts every deleted memoir it brings back')
  assert.equal(tombstones(fake).length, 0)
  // Nothing else of the restore rules changes: an equal copy of a stored memoir is unchanged.
  assert.equal((await library.merge([newer], { tombstones: 'ignore' })).unchanged, 1)
})

// ---------------------------------------------------------------------------------------------------
// a restore run again does not add the same copy twice

test('running a restore again does not add a second copy of a stored record that cannot be read', async () => {
  const { fake, library } = await started()
  await saved(library, memoir('m1'))
  fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).set('m1', { ...recordOf(fake, 'm1'), body: { id: 'm1', junk: true } })
  const copy = memoir('m1', { title: 'The copy', updatedAt: '2030-01-01T00:00:00.000Z' })

  const first = await library.merge([copy], { createId: ids() })
  assert.deepEqual([first.added, first.unchanged, first.renamed.length], [1, 0, 1])
  const again = await library.merge([copy], { createId: ids() })
  assert.deepEqual([again.added, again.unchanged, again.renamed.length], [0, 1, 0])
  assert.deepEqual(records(fake).map(({ id }) => id).sort(), ['fresh-1', 'm1'])
  assert.deepEqual((await library.merge([copy], { createId: ids() })).added, 0)
  // A different copy of that id is a different memoir, and is added.
  const other = await library.merge([{ ...copy, title: 'Another copy' }], { createId: ids() })
  assert.deepEqual([other.added, other.unchanged], [1, 0])
  assert.equal(records(fake).length, 3)
})

test('running a restore again does not add the second copy of a repeated id again, and a crash in between changes nothing', async () => {
  const one = memoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = memoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })
  const { fake, library } = await started()
  const first = await library.merge([one, two], { createId: ids() })
  assert.deepEqual([first.added, first.unchanged], [2, 0])
  const again = await library.merge([one, two], { createId: ids() })
  assert.deepEqual([again.added, again.unchanged, again.renamed.length], [0, 2, 0])
  assert.equal(records(fake).length, 2)

  // A restore that stopped after the renamed copy was written finds it on the next run, whatever id it is given.
  const browser = createFakeBrowser()
  const crashing = tab(browser)
  await crashing.library.ensure({ origin: 'fresh', authoritative: true })
  browser.idb.crashAfterCommit(2)
  assert.equal((await browser.idb.runUntilCrash(crashing.library.merge([one, two], { createId: ids() }))).crashed, true)
  browser.restart()
  assert.equal(records(browser.idb).length, 2)
  const next = tab(browser)
  const finished = await next.library.merge([one, two], { createId: () => 'a-different-id' })
  assert.deepEqual([finished.added, finished.unchanged], [0, 2])
  assert.equal(records(browser.idb).length, 2)
  assert.deepEqual(metaOf(browser.idb).stats, countedStats(browser.idb))
})

test('a copy that was added under a new id and has since been deleted follows the tombstone rule on the next run', async () => {
  const one = memoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = memoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })
  const { fake, library } = await started()
  await library.merge([one, two], { createId: ids() })
  const copy = await library.load('fresh-1')
  await library.remove('fresh-1', copy!.updatedAt, recordOf(fake, 'fresh-1').rev)

  const respected = await library.merge([one, two], { createId: ids() })
  assert.deepEqual([respected.added, respected.unchanged, respected.skippedDeleted], [0, 1, 1])
  assert.equal(await library.load('fresh-1'), null)
  const asked = await library.merge([one, two], { createId: ids(), tombstones: 'ignore' })
  assert.deepEqual([asked.added, asked.unchanged, asked.restoredDeleted], [1, 1, 1])
  assert.equal((await library.load('fresh-1'))?.title, 'Second twin', 'it comes back under the id it had')
  assert.equal(records(fake).length, 2)
})

// ---------------------------------------------------------------------------------------------------
// a seal put on while the restore is running

test('a copy with no seal never replaces a memoir another tab sealed between two copies of one restore', async () => {
  const browser = createFakeBrowser()
  const { fake, library } = await started(browser)
  const other = tab(browser)
  const first = await saved(library, memoir('a', { title: 'Deleted before', updatedAt: '2026-05-01T10:00:00.000Z' }))
  await library.remove('a', first.updatedAt, recordOf(fake, 'a').rev)

  // While the restore writes b (between its two copies of a), the other tab saves a again, sealed.
  let started2 = false
  fake.failOn((info) => {
    if (!started2 && info.store === STORE_MEMOIRS && info.op === 'put') {
      started2 = true
      void other.library.save({ draft: sealedMemoir('a', { title: 'Sealed meanwhile', updatedAt: '2026-06-01T00:00:00.000Z' }), base: null })
    }
    return null
  })
  const outcome = await library.merge([
    memoir('a', { title: 'Old copy', updatedAt: '2026-04-01T10:00:00.000Z' }),
    memoir('b'),
    memoir('a', { title: 'New open copy', updatedAt: '2030-01-01T00:00:00.000Z' }),
  ])
  assert.deepEqual([outcome.added, outcome.updated, outcome.skippedDeleted, outcome.keptSealed], [1, 0, 1, 1])
  const stored = await library.load('a')
  assert.equal(stored?.title, 'Sealed meanwhile')
  assert.equal(stored?.sealedUntil, '2999-01-01')
  assertNoOrphans(fake)
})

// ---------------------------------------------------------------------------------------------------
// salvage: the index, and keys that never collide

test('list never reads a salvaged value: a 10 MB archive costs the saves and the lists nothing', async () => {
  const { fake, library } = await started()
  const raw = 'x'.repeat(10 * 1024 * 1024)
  const salvaged = await library.salvage([{ kind: 'unparsed-archive', source: 'idb:memoir.archive.corrupt', reason: 'Not JSON', raw }])
  assert.equal(salvaged.written, 1)

  const requests: string[] = []
  fake.failOn((info) => {
    if (info.db === LIBRARY_DB_NAME && info.store === STORE_SALVAGE) requests.push(info.op)
    return null
  })
  const saves = await saved(library, memoir('m1'))
  const report = await library.list()
  const listed = await library.listSalvage()
  await library.save({ draft: { ...saves, title: 'Again', updatedAt: '2026-07-01T00:00:00.000Z' }, base: saves })
  await library.merge([memoir('m2')])
  assert.deepEqual(requests, [], 'no request reached the salvage store')
  assert.deepEqual(report.unreadable, [{ id: null, title: null }])
  assert.equal(listed.length, 1)
  assert.equal(listed[0].key, salvaged.keys[0])
  assert.equal(JSON.stringify(listed).length < 1000, true)

  // Repeating the import asks only whether the key is there; it does not read the 10 MB back.
  const again = await library.salvage([{ kind: 'unparsed-archive', source: 'inbox', reason: 'again', raw }])
  assert.deepEqual([again.written, again.kept], [0, 1])
  assert.deepEqual(requests, ['count', 'getKey'], 'a count and a key: the index is complete, so nothing is rebuilt')
  // Only the one deliberate read gives it back.
  requests.length = 0
  assert.equal((await library.readSalvage(salvaged.keys[0]))?.raw, raw)
  assert.deepEqual(requests, ['get'])

  // The index and the store say the same.
  const index = fake.view(LIBRARY_DB_NAME, STORE_META).get('salvage-index') as Array<{ key: string }>
  assert.deepEqual(index.map((entry) => entry.key), fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).keys())
})

test('the salvage index is written in the same transaction as the record, so a crash leaves both or neither', async () => {
  for (const point of ['crashBeforeCommit', 'crashAfterCommit'] as const) {
    const browser = createFakeBrowser()
    const one = tab(browser)
    await one.library.ensure({ origin: 'fresh', authoritative: true })
    browser.idb[point](1)
    await browser.idb.runUntilCrash(one.library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', raw: { id: 'a' } }]))
    browser.restart()
    const index = (browser.idb.view(LIBRARY_DB_NAME, STORE_META).get('salvage-index') ?? []) as unknown[]
    assert.equal(index.length, browser.idb.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, point)
    assert.equal(index.length, point === 'crashBeforeCommit' ? 0 : 1)
  }
})

test('values that differ in a way JSON hides get different canonical text, and the same value always the same', () => {
  const sparse = [1, , 3] // eslint-disable-line no-sparse-arrays
  const pairs: Array<[string, unknown, unknown]> = [
    ['undefined and null in an array', [undefined], [null]],
    ['a property that is undefined and one that is not there', { a: undefined }, {}],
    ['NaN and null', NaN, null],
    ['Infinity and null', [Infinity], [null]],
    ['Infinity and -Infinity', Infinity, -Infinity],
    ['-0 and 0', -0, 0],
    ['a Date and its string', new Date(0), '1970-01-01T00:00:00.000Z'],
    ['an invalid Date and null', new Date(NaN), null],
    ['two typed arrays of other types', new Uint8Array([1, 2]), new Int8Array([1, 2])],
    ['a typed array and a list', new Uint8Array([1, 2]), [1, 2]],
    ['a typed array and a buffer', new Uint8Array([1, 2]), new Uint8Array([1, 2]).buffer],
    ['a Map and an object', new Map([['a', 1]]), { a: 1 }],
    ['a Map and a list of pairs', new Map([['a', 1]]), [['a', 1]]],
    ['a Set and a list', new Set([1, 2]), [1, 2]],
    ['an empty Map and an empty Set', new Map(), new Set()],
    ['a hole and undefined', sparse, [1, undefined, 3]],
    ['a hole and null', sparse, [1, null, 3]],
    ['a bigint and a number', 1n, 1],
    ['a bigint and a string', 1n, '1'],
    ['an object that looks like a tag and the thing it names', [{ $undefined: 1 }], [undefined]],
    ['an object that looks like a Date tag and a Date', { $date: '1970-01-01T00:00:00.000Z' }, new Date(0)],
    ['a key with a dollar and the same key escaped', { $$a: 1 }, { $a: 1 }],
  ]
  for (const [label, left, right] of pairs) {
    const one = canonicalJson(left)
    const two = canonicalJson(right)
    assert.notEqual(one, two, label)
    // Both are valid JSON, holes included.
    assert.doesNotThrow(() => JSON.parse(one), label)
    assert.doesNotThrow(() => JSON.parse(two), label)
  }
  // And what is the same is the same, whatever the order it was built in.
  assert.equal(canonicalJson(new Map<string, unknown>([['a', 1], ['b', [2]]])), canonicalJson(new Map<string, unknown>([['b', [2]], ['a', 1]])))
  assert.equal(canonicalJson(new Set([3, 1, 2])), canonicalJson(new Set([2, 3, 1])))
  assert.equal(canonicalJson({ $x: { b: 1, a: 2 } }), canonicalJson({ $x: { a: 2, b: 1 } }))
  assert.equal(canonicalJson(new Uint16Array([1, 256])), canonicalJson(new Uint16Array([1, 256])))
  assert.equal(canonicalJson(new Date(5)), canonicalJson(new Date(5)))
  assert.equal(canonicalJson(sparse), '[1,{"$hole":1},3]')
})

test('a value that cannot be keyed gets a stable key, so a rerun finds it, and it cannot fail the rest of the batch', async () => {
  const blob = new Blob(['x'])
  const cycle: Record<string, unknown> = { id: 'c' }
  cycle.self = cycle
  const context = { source: 'pre-v4', position: 0 }
  const one = await salvageKey('unreadable-memoir', blob, context)
  assert.equal(isUnkeyedSalvageKey(one), true)
  assert.equal(await salvageKey('unreadable-memoir', new Blob(['y']), context), one, 'the same size and type, the same place')
  assert.notEqual(await salvageKey('unreadable-memoir', new Blob(['xy']), context), one, 'another size')
  assert.notEqual(await salvageKey('unreadable-memoir', new Blob(['x'], { type: 'text/plain' }), context), one, 'another type')
  assert.notEqual(await salvageKey('unreadable-memoir', blob, { source: 'pre-v4', position: 1 }), one, 'another position')
  assert.notEqual(await salvageKey('unreadable-memoir', blob, { source: 'inbox', position: 0 }), one, 'another source')
  assert.equal(isUnkeyedSalvageKey(await salvageKey('unreadable-memoir', cycle, context)), true)
  const other: Record<string, unknown> = { id: 'c' }
  other.self = other
  assert.equal(await salvageKey('unreadable-memoir', other, context), await salvageKey('unreadable-memoir', cycle, context))
  assert.notEqual(await salvageKey('unreadable-memoir', { id: 'c', self: { id: 'c' } }, context), await salvageKey('unreadable-memoir', cycle, context))
  assert.equal(isUnkeyedSalvageKey(await salvageKey('unreadable-memoir', () => 1, context)), true)
  assert.equal(isUnkeyedSalvageKey(await salvageKey('unreadable-memoir', { id: 'ok' }, context)), false)

  const { fake, library } = await started()
  const batch = () => [
    { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'a', raw: { id: 'a' } },
    { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'cycle', raw: cycle },
    { kind: 'unreadable-memoir' as const, source: 'pre-v4' as const, reason: 'blob', raw: { id: 'b', photo: new Blob(['x']) } },
  ]
  const result = await library.salvage(batch())
  assert.deepEqual([result.written, result.keys.length], [3, 3])
  assert.equal(result.keys.filter(isUnkeyedSalvageKey).length, 2)
  const cycleKey = result.keys[1]
  const kept = await library.readSalvage(cycleKey)
  assert.equal(kept?.reason, 'cycle')
  assert.equal((kept?.raw as { self: unknown }).self, kept?.raw, 'verbatim, the cycle too')

  // The same import again (a migration retry) leaves one record and one index entry each.
  const again = await library.salvage(batch())
  assert.deepEqual([again.written, again.kept], [0, 3])
  assert.deepEqual(again.keys, result.keys)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, 3)
  assert.equal((fake.view(LIBRARY_DB_NAME, STORE_META).get('salvage-index') as unknown[]).length, 3)
  assert.equal((await library.listSalvage()).length, 3)
})

test('a salvage whose index is missing, damaged or short rebuilds it from the store before it writes', async () => {
  const { fake, library } = await started()
  const first = await library.salvage([
    { kind: 'unreadable-memoir', source: 'pre-v4', reason: 'a', raw: { id: 'a', title: 'Alpha' } },
    { kind: 'unreadable-memoir', source: 'inbox', reason: 'b', raw: { id: 'b', title: 'Beta' } },
  ])
  const metaView = fake.view(LIBRARY_DB_NAME, STORE_META)
  const indexKeys = () => (metaView.get('salvage-index') as Array<{ key: string }>).map((entry) => entry.key).sort()
  const stored = [...first.keys].sort()

  // Missing.
  metaView.delete('salvage-index')
  assert.deepEqual(await library.listSalvage(), [], 'a read never rebuilds')
  const third = await library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'c', raw: { id: 'c' } }])
  assert.equal(third.written, 1)
  assert.deepEqual(indexKeys(), [...stored, ...third.keys].sort())
  const rebuilt = (await library.listSalvage()).find((entry) => entry.key === first.keys[1])
  assert.deepEqual([rebuilt?.id, rebuilt?.title, rebuilt?.source, rebuilt?.reason], ['b', 'Beta', 'inbox', 'b'])
  assert.equal('raw' in (rebuilt ?? {}), false)

  // Not a list.
  metaView.set('salvage-index', { not: 'a list' })
  await library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'c', raw: { id: 'c' } }])
  assert.equal(indexKeys().length, 3, 'rebuilt even though the new value was already stored')

  // Shorter than the store, and an entry for a record that is gone.
  const all = metaView.get('salvage-index') as Array<{ key: string }>
  metaView.set('salvage-index', [all[0], { ...all[1], key: 'unreadable-memoir:gone' }])
  await library.salvage([])
  assert.deepEqual(indexKeys(), [...stored, ...third.keys].sort(), 'the entry of a gone record is dropped, a missing one is added')
})

test('a stored record that is not in the index is listed when a salvage meets it again', async () => {
  const { fake, library } = await started()
  const raw = { id: 'a', title: 'Alpha' }
  const first = await library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'a', raw }])
  const metaView = fake.view(LIBRARY_DB_NAME, STORE_META)
  // The store holds a record the index does not list, and the counts agree (the index lists another one).
  metaView.set('salvage-index', [{ key: 'unreadable-memoir:other', at: 'x', kind: 'unreadable-memoir', source: 'pre-v4', reason: 'r', id: null, title: null }])
  const again = await library.salvage([{ kind: 'unreadable-memoir', source: 'pre-v4', reason: 'a', raw }])
  assert.deepEqual([again.written, again.kept], [0, 1])
  const keys = (metaView.get('salvage-index') as Array<{ key: string }>).map((entry) => entry.key)
  assert.ok(keys.includes(first.keys[0]), 'listed from what is stored')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values().length, 1)
})
