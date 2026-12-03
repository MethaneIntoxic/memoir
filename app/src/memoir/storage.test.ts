import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { updateMemoirSection, upsertMemoirInArchive } from './document.ts'
import { clearArchiveStorage, readArchive, writeArchive } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'

const archiveKey = 'memoir.archive'
const localArchiveKey = 'memoir.archive.v2'
const corruptKey = 'memoir.archive.corrupt'
const pendingClearKey = 'memoir.archive.pending-clear'
const pendingClear = 'v1:00000000-0000-4000-8000-000000000001'

function fakeBrowser(t: TestContext, { indexed = true, abort = false, failLocalWrite = false, beforeCommit = () => {} } = {}) {
  const records = new Map<string, unknown>()
  const local = new Map<string, string>()
  const localStorage = {
    getItem: (key: string) => local.get(key) ?? null,
    setItem(key: string, value: string) {
      if (failLocalWrite) throw new Error('Local storage write failed')
      local.set(key, value)
    },
    removeItem: (key: string) => local.delete(key),
  }
  const database = {
    close() {},
    transaction(_name: string, mode: string) {
      const snapshot = new Map(records)
      const transaction = {
        oncomplete: () => {},
        onabort: () => {},
        objectStore: () => ({
          get(key: string) {
            const request = { result: structuredClone(snapshot.get(key)), onsuccess: () => {} }
            queueMicrotask(() => request.onsuccess())
            return request
          },
          put: (value: unknown, key: string) => snapshot.set(key, structuredClone(value)),
          delete: (key: string) => snapshot.delete(key),
        }),
      }
      setImmediate(() => {
        if (mode === 'readwrite') {
          beforeCommit()
          if (abort) {
            transaction.onabort()
            return
          }
          records.clear()
          for (const [key, value] of snapshot) records.set(key, value)
        }
        transaction.oncomplete()
      })
      return transaction
    },
  }
  const indexedDB = indexed ? {
    open() {
      const request = { result: database, onsuccess: () => {} }
      queueMicrotask(() => request.onsuccess())
      return request
    },
  } : undefined
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { indexedDB, localStorage } })
  t.after(() => { Reflect.deleteProperty(globalThis, 'window') })
  return { records, local }
}

function archive(memoirs: unknown[]) {
  return { version: 3, updatedAt: '2026-04-25T12:00:00.000Z', memoirs }
}

test('a loaded memoir keeps its date and photo dates after editing, saving and reloading', async (t) => {
  const browser = fakeBrowser(t)
  const sample = createSampleMemoir()
  const memoir = {
    ...sample,
    dayDate: '2026-04-24',
    assets: sample.assets.map((asset) => ({ ...asset, takenAt: '2026-04-23' })),
  }
  browser.records.set(archiveKey, archive([memoir]))

  const loaded = await readArchive()
  assert.ok(loaded[0])
  const edited = updateMemoirSection(loaded[0], 'section-1', 'caption', 'Edited caption')
  await writeArchive(upsertMemoirInArchive(loaded, edited))

  const [reloaded] = await readArchive()
  assert.equal(reloaded?.sections[0]?.caption, 'Edited caption')
  assert.equal(reloaded?.dayDate, memoir.dayDate)
  assert.deepEqual(reloaded?.assets.map((asset) => asset.takenAt), sample.assets.map(() => '2026-04-23'))
})

test('saving retains unreadable records and deletes omitted readable memoirs', async (t) => {
  const browser = fakeBrowser(t)
  const kept = createSampleMemoir()
  const deleted = { ...kept, id: 'deleted' }
  const unreadable = [{ id: 'future-memoir', data: { future: true } }, null]
  browser.records.set(archiveKey, archive([kept, deleted, ...unreadable]))

  const loaded = await readArchive()
  assert.deepEqual(loaded, [kept, deleted])
  await writeArchive(loaded.filter((memoir) => memoir.id !== deleted.id))

  assert.deepEqual(await readArchive(), [kept])
  assert.partialDeepStrictEqual(browser.records.get(archiveKey), { memoirs: [kept, ...unreadable] })

  await clearArchiveStorage()
  assert.equal(browser.records.has(archiveKey), false)
  assert.deepEqual(await readArchive(), [])
})

test('saving keeps the v3 fallback revision and the separate corrupt record', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  const corrupt = [{ raw: 'unreadable' }]
  browser.records.set(archiveKey, { ...archive([memoir]), fallbackRevision: 'fallback-1' })
  browser.records.set(corruptKey, corrupt)

  await writeArchive(await readArchive())

  assert.partialDeepStrictEqual(browser.records.get(archiveKey), { version: 3, fallbackRevision: 'fallback-1' })
  assert.equal(browser.records.get(corruptKey), corrupt)
})

test('saving a local archive keeps unreadable records', async (t) => {
  const browser = fakeBrowser(t, { indexed: false })
  const memoir = createSampleMemoir()
  const unreadable = { id: 'future-memoir', data: { future: true } }
  browser.local.set(localArchiveKey, JSON.stringify({ ...archive([memoir, unreadable]), version: 2 }))

  await writeArchive(await readArchive())

  assert.partialDeepStrictEqual(JSON.parse(browser.local.get(localArchiveKey) ?? 'null'), {
    memoirs: [memoir, unreadable],
  })
})

test('migrating a local archive keeps unreadable records', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  const unreadable = { id: 'future-memoir', data: { future: true } }
  browser.local.set(localArchiveKey, JSON.stringify({ ...archive([memoir, unreadable]), version: 2 }))

  assert.deepEqual(await readArchive(), [memoir])
  assert.equal(browser.local.has(localArchiveKey), false)
  assert.partialDeepStrictEqual(browser.records.get(archiveKey), { memoirs: [memoir, unreadable] })
})

test('an IndexedDB save cancels a pending clear after commit', async (t) => {
  const browser = fakeBrowser(t, {
    beforeCommit: () => assert.equal(browser.local.get(pendingClearKey), pendingClear),
  })
  browser.local.set(pendingClearKey, pendingClear)
  const memoir = createSampleMemoir()

  await readArchive()
  assert.equal(browser.local.get(pendingClearKey), pendingClear)
  await writeArchive([memoir])

  assert.equal(browser.local.has(pendingClearKey), false)
  assert.deepEqual(await readArchive(), [memoir])
})

test('a failed IndexedDB save can cancel a pending clear with a successful fallback write', async (t) => {
  const browser = fakeBrowser(t, {
    abort: true,
    beforeCommit: () => assert.equal(browser.local.get(pendingClearKey), pendingClear),
  })
  browser.local.set(pendingClearKey, pendingClear)
  const memoir = createSampleMemoir()

  await writeArchive([memoir])

  assert.equal(browser.local.has(pendingClearKey), false)
  assert.partialDeepStrictEqual(JSON.parse(browser.local.get(localArchiveKey) ?? 'null'), { memoirs: [memoir] })
})

test('a save that fails in both stores leaves the pending clear in place', async (t) => {
  const browser = fakeBrowser(t, { abort: true, failLocalWrite: true })
  browser.local.set(pendingClearKey, pendingClear)

  await assert.rejects(writeArchive([createSampleMemoir()]), /Local storage write failed/)
  assert.equal(browser.local.get(pendingClearKey), pendingClear)
})

test('a save leaves a newer pending clear in place', async (t) => {
  const laterClear = 'v1:00000000-0000-4000-8000-000000000002'
  const browser = fakeBrowser(t, {
    beforeCommit: () => browser.local.set(pendingClearKey, laterClear),
  })
  browser.local.set(pendingClearKey, pendingClear)

  await writeArchive([createSampleMemoir()])

  assert.equal(browser.local.get(pendingClearKey), laterClear)
})
