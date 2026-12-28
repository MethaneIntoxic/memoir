import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../test-support/fake-idb.ts'
import { createMemoirDraft, updateMemoir } from './document.ts'
import { createExtras, EXTRAS_DATABASE, MAX_VERSIONED_MEMOIRS, MAX_VERSIONS, packData, replacedCopies, sameContent, trashDaysLeft, unpackData, versionsToKeep, type ComposeWork } from './extras.ts'
import { createSampleAssets, createSampleGeneratePayload } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const photo = (letter: string) => `data:image/jpeg;base64,${letter.repeat(400)}`

function memoirOf(id: string, letter = 'a', patch: Partial<Memoir> = {}): Memoir {
  const assets = createSampleAssets().map((asset, index) => ({ ...asset, dataUrl: photo(letter + index) }))
  const memoir = createMemoirDraft({ assets, tone: 'diary', theme: 'soft-archive', notes: '', musicCue: '', payload: createSampleGeneratePayload() })
  return { ...memoir, id, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z', ...patch }
}

function setup(start = '2026-05-14T12:00:00.000Z') {
  const browser = createFakeBrowser()
  let time = Date.parse(start)
  const open = (tab: string) => createExtras({
    tab,
    indexedDB: browser.idb.indexedDB,
    IDBKeyRange: browser.idb.IDBKeyRange,
    locks: browser.locks as unknown as LockManager,
    now: () => new Date(time),
    settleMs: 1,
  })
  const blobKeys = () => browser.idb.view(EXTRAS_DATABASE, 'blobs').keys().map(String)
  return { browser, open, blobKeys, pass: (days: number) => { time += days * 86_400_000 } }
}

const notStale = () => false

test('a long data string is taken out once and put back; short text is left alone', () => {
  const blobs = new Map<string, string>()
  const value = { a: photo('x'), list: [photo('x'), 'data:short'], n: 1, none: null }
  const packed = packData(value, blobs)
  assert.equal(blobs.size, 1)
  assert.ok(JSON.stringify(packed).length < 250)
  assert.deepEqual(unpackData(packed, blobs), value)
})

test('the same content is told from a change; when it was saved and its seal do not count', () => {
  const memoir = memoirOf('m')
  assert.equal(sameContent(memoir, { ...memoir, updatedAt: '2027-01-01T00:00:00.000Z', sealedUntil: '2027-01-01' }), true)
  assert.equal(sameContent(memoir, { ...memoir, title: 'Other' }), false)
  assert.equal(sameContent(memoir, { ...memoir, feeling: 'good' }), false)
  const changed = { ...memoir, title: 'Other' }
  const other = memoirOf('o')
  assert.deepEqual(replacedCopies([memoir, other], [changed, { ...other }]), [memoir])
  assert.deepEqual(replacedCopies([memoir], []), [], 'a deleted memoir is not a new version')
})

test('versions: the first and newest stay, and a burst of saves is thinned before old ones', () => {
  const times = ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-05-01T10:00:00.000Z', '2026-05-01T10:01:00.000Z', '2026-05-01T10:02:00.000Z', '2026-05-01T10:03:00.000Z']
  const kept = versionsToKeep(times, 4)
  assert.equal(kept.length, 4)
  assert.equal(kept[0], times[0])
  assert.ok(kept.includes(times[1]!))
  assert.equal(kept.at(-1), times.at(-1))
})

test('days left in the trash', () => {
  const at = '2026-05-01T00:00:00.000Z'
  assert.equal(trashDaysLeft(at, new Date('2026-05-01T05:00:00Z')), 30)
  assert.equal(trashDaysLeft(at, new Date('2026-05-30T05:00:00Z')), 1)
  assert.equal(trashDaysLeft(at, new Date('2026-05-31T00:00:00Z')), 0)
  assert.equal(trashDaysLeft(at, new Date('2026-04-01T00:00:00Z')), 30, 'a clock set back')
  assert.equal(trashDaysLeft('nonsense', new Date()), 0)
})

test('unsaved changes left by a page that is gone are taken over by the next page', async () => {
  const { browser, open, blobKeys } = setup()
  const base = memoirOf('m')
  const draft = updateMemoir(base, { title: 'Changed' })
  const first = open('one')
  await first.saveDraft(draft, base)
  assert.equal(blobKeys().length, 3, 'photos are stored once for the draft and its base')

  // Still open: another page must not take its work.
  assert.equal(await open('two').takeUnfinished(notStale), null)

  browser.idb.crash()
  browser.restart()
  const found = await open('three').takeUnfinished(notStale)
  assert.equal(found?.kind, 'draft')
  assert.ok(found?.kind === 'draft')
  assert.deepEqual(found.memoir, draft)
  assert.deepEqual(found.base, base)
})

test('work that has nothing to offer any more is removed, and its photos with it', async () => {
  const { open, blobKeys } = setup()
  const extras = open('one')
  await extras.saveDraft(memoirOf('m'), null)
  assert.equal(await extras.takeUnfinished(() => true), null)
  assert.deepEqual(blobKeys(), [])
})

test('a page only drops its own unsaved work', async () => {
  const { open } = setup()
  const one = open('one')
  await one.saveDraft(memoirOf('m'), null)
  await open('two').dropDraft('m')
  assert.ok(await one.takeUnfinished(notStale))
  await one.dropDraft('m')
  assert.equal(await one.takeUnfinished(notStale), null)
})

test('a New memoir that was not written yet comes back whole, once', async () => {
  const { browser, open, blobKeys } = setup()
  const work: ComposeWork = { assets: memoirOf('m').assets, tone: 'playful', notes: 'Rain', ownWords: '', musicCue: '', musicTrack: null, typedDay: '2026-05-02' }
  await open('one').saveCompose(work)
  browser.idb.crash()
  browser.restart()
  const next = open('two')
  const found = await next.takeUnfinished(notStale)
  assert.ok(found?.kind === 'compose')
  assert.deepEqual(found.work, work)
  assert.ok(blobKeys().every((key) => key.startsWith('two|')))
  await next.dropCompose()
  assert.equal(await next.takeUnfinished(notStale), null)
  assert.deepEqual(blobKeys(), [])
})

test('a draft with a missing photo is not offered', async () => {
  const { browser, open } = setup()
  const extras = open('one')
  await extras.saveDraft(memoirOf('m'), null)
  const blobs = browser.idb.view(EXTRAS_DATABASE, 'blobs')
  blobs.delete(blobs.keys()[0]!)
  assert.equal(await extras.takeUnfinished(notStale), null)
})

test('earlier versions: newest first, no more than the limit, photos shared', async () => {
  const { open, blobKeys } = setup()
  const extras = open('one')
  for (let index = 0; index < MAX_VERSIONS + 5; index += 1) {
    await extras.addVersions([memoirOf('m', 'a', { title: `Text ${index}`, updatedAt: new Date(Date.UTC(2026, 4, 1, 0, index)).toISOString() })])
  }
  const versions = await extras.listVersions('m')
  assert.equal(versions.length, MAX_VERSIONS)
  assert.equal(versions[0]!.memoir.title, `Text ${MAX_VERSIONS + 4}`)
  assert.equal(versions.at(-1)!.memoir.title, 'Text 0')
  assert.equal(blobKeys().length, 3)
  assert.equal(await extras.dropVersions(), true)
  assert.deepEqual(await extras.listVersions('m'), [])
  assert.deepEqual(blobKeys(), [])
  assert.equal(await extras.dropVersions(), false)
})

test('only the memoirs edited last keep versions', async () => {
  const { open } = setup()
  const extras = open('one')
  const count = MAX_VERSIONED_MEMOIRS + 2
  await extras.addVersions(Array.from({ length: count }, (_, index) => memoirOf(`m${index}`, 'a', { updatedAt: new Date(Date.UTC(2026, 4, 1, 0, index)).toISOString() })))
  assert.equal((await extras.listVersions('m0')).length, 0)
  assert.equal((await extras.listVersions('m1')).length, 0)
  assert.equal((await extras.listVersions('m2')).length, 1)
})

test('trash: kept for 30 days with its versions, then gone for good', async () => {
  const { browser, open, pass } = setup()
  const extras = open('one')
  await extras.addVersions([memoirOf('m', 'a', { title: 'Before' })])
  const memoir = memoirOf('m', 'b')
  await extras.putInTrash(memoir)
  assert.deepEqual((await extras.listTrash()).map((item) => item.memoir), [memoir])
  pass(29)
  await extras.tidy([])
  assert.equal((await extras.listTrash()).length, 1)
  assert.equal((await extras.listVersions('m')).length, 1)
  pass(1)
  assert.equal((await extras.listTrash()).length, 0)
  await extras.tidy([])
  assert.deepEqual(browser.idb.view(EXTRAS_DATABASE, 'records').keys(), [])
  assert.deepEqual(browser.idb.view(EXTRAS_DATABASE, 'blobs').keys(), [])
})

test('a deleted memoir that is back in the library leaves the trash and stays as a version', async () => {
  const { open } = setup()
  const extras = open('one')
  await extras.putInTrash(memoirOf('m', 'b', { title: 'Newer words' }))
  await extras.tidy(['m'])
  assert.deepEqual(await extras.listTrash(), [])
  assert.equal((await extras.listVersions('m'))[0]?.memoir.title, 'Newer words')
})

test('versions of a memoir that an older Memoir deleted are removed', async () => {
  const { open, blobKeys } = setup()
  const extras = open('one')
  await extras.addVersions([memoirOf('gone'), memoirOf('here')])
  await extras.tidy(['here'])
  assert.deepEqual(await extras.listVersions('gone'), [])
  assert.equal((await extras.listVersions('here')).length, 1)
  assert.ok(blobKeys().every((key) => key.startsWith('here|')))
})

test('forget and Delete all leave nothing behind', async () => {
  const { browser, open } = setup()
  const extras = open('one')
  await extras.addVersions([memoirOf('m'), memoirOf('n')])
  await extras.putInTrash(memoirOf('m'))
  await extras.saveDraft(memoirOf('n'), null)
  await extras.forget(['m'])
  assert.deepEqual(await extras.listTrash(), [])
  assert.deepEqual(await extras.listVersions('m'), [])
  await extras.clear()
  assert.deepEqual(browser.idb.view(EXTRAS_DATABASE, 'records').keys(), [])
  assert.deepEqual(browser.idb.view(EXTRAS_DATABASE, 'blobs').keys(), [])
})

test('without a database everything fails quietly to the caller, and later calls still run', async () => {
  const extras = createExtras({ tab: 'one', indexedDB: null, locks: null })
  await assert.rejects(extras.putInTrash(memoirOf('m')))
  await assert.rejects(extras.listTrash())
})

test('two pages editing the same memoir each keep their own copy', async () => {
  const { browser, open, blobKeys } = setup()
  const base = memoirOf('m')
  const [one, two] = [open('one'), open('two')]
  await one.saveDraft(updateMemoir(base, { title: 'From one' }), base)
  await two.saveDraft(updateMemoir(base, { title: 'From two' }), base)
  await two.dropDraft('m')
  assert.ok(blobKeys().length > 0, "the first page's photos stay")
  const taken = await createExtras({ tab: 'three', indexedDB: browser.idb.indexedDB, IDBKeyRange: browser.idb.IDBKeyRange, locks: null, settleMs: 1 }).takeUnfinished(notStale)
  assert.equal(taken?.kind === 'draft' && taken.memoir.title, 'From one')
})

test('work of two closed pages on one memoir is offered one after the other', async () => {
  const { browser, open } = setup()
  const later = (tab: string) => createExtras({ tab, indexedDB: browser.idb.indexedDB, IDBKeyRange: browser.idb.IDBKeyRange, locks: null, settleMs: 1 })
  const base = memoirOf('m')
  await open('one').saveDraft(updateMemoir(base, { title: 'From one' }), base)
  await open('two').saveDraft(updateMemoir(base, { title: 'From two' }), base)
  const third = later('three')
  const first = await third.takeUnfinished(notStale)
  await third.dropDraft('m')
  const second = await later('four').takeUnfinished(notStale)
  const titles = [first, second].map((work) => (work?.kind === 'draft' ? work.memoir.title : null)).sort()
  assert.deepEqual(titles, ['From one', 'From two'])
  await later('five').forget(['m'])
  assert.equal(await later('six').takeUnfinished(notStale), null)
})

test('text that looks like a photo reference comes back as it was typed', async () => {
  const { open } = setup()
  const extras = open('one')
  const notes = 'memoir-ref:the reference I want to remember'
  await extras.putInTrash(memoirOf('m', 'a', { notes }))
  assert.equal((await extras.listTrash())[0]?.memoir.notes, notes)
})

test('a deleted copy of a memoir that is in the library again becomes an earlier version', async () => {
  const { open } = setup()
  const extras = open('one')
  await extras.putInTrash(memoirOf('m', 'a', { title: 'Newer words' }))
  await extras.keepAsVersion('m')
  assert.deepEqual(await extras.listTrash(), [])
  assert.deepEqual((await extras.listVersions('m')).map(({ memoir }) => memoir.title), ['Newer words'])
})
