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
      let aborted = abort
      const transaction = {
        oncomplete: () => {},
        onabort: () => {},
        abort: () => { aborted = true },
        objectStore: () => ({
          get(key: string) {
            const request = { result: structuredClone(snapshot.get(key)), onsuccess: () => {} }
            queueMicrotask(() => request.onsuccess())
            return request
          },
          put: (value: unknown, key: string) => snapshot.set(key, structuredClone(value)),
          delete: (key: string) => snapshot.delete(key),
          clear: () => snapshot.clear(),
        }),
      }
      setImmediate(() => {
        if (mode === 'readwrite') {
          beforeCommit()
          if (aborted) {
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

function reopenInStepTwo({ records, local }: ReturnType<typeof fakeBrowser>) {
  const marker = local.get(pendingClearKey)
  if (marker && /^v1:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(marker)) {
    if (records.get(pendingClearKey) !== marker) {
      records.delete(archiveKey)
      records.delete(corruptKey)
      records.set(pendingClearKey, marker)
    }
    local.delete(pendingClearKey)
  }
  return { archive: records.get(archiveKey), corrupt: records.get(corruptKey) }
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
  browser.local.set(corruptKey, 'local damage')

  await writeArchive(await readArchive())

  assert.partialDeepStrictEqual(browser.records.get(archiveKey), { version: 3, fallbackRevision: 'fallback-1' })
  assert.equal(browser.records.get(corruptKey), corrupt)
  assert.equal(browser.local.get(corruptKey), 'local damage')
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

test('an IndexedDB save applies a pending clear in the same transaction', async (t) => {
  const browser = fakeBrowser(t, {
    beforeCommit: () => assert.equal(browser.local.get(pendingClearKey), pendingClear),
  })
  browser.local.set(pendingClearKey, pendingClear)
  const memoir = createSampleMemoir()
  browser.records.set(archiveKey, archive([{ id: 'deleted-damaged-memoir' }]))
  browser.records.set(corruptKey, ['deleted-damage'])

  await writeArchive([memoir])

  assert.equal(browser.local.has(pendingClearKey), false)
  assert.equal(browser.records.get(pendingClearKey), pendingClear)
  assert.partialDeepStrictEqual(reopenInStepTwo(browser), { archive: { memoirs: [memoir] }, corrupt: undefined })
})

test('loading applies a pending clear before migrating a newer local memoir', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  browser.records.set(archiveKey, archive([{ ...memoir, id: 'deleted' }]))
  browser.records.set(corruptKey, ['deleted-damage'])
  browser.local.set(pendingClearKey, pendingClear)
  browser.local.set(localArchiveKey, JSON.stringify({ ...archive([memoir]), version: 2 }))

  assert.deepEqual(await readArchive(), [memoir])
  assert.equal(browser.records.get(pendingClearKey), pendingClear)
  assert.equal(browser.local.has(pendingClearKey), false)
  assert.equal(browser.local.has(localArchiveKey), false)

  const saved = { ...memoir, title: 'Saved after the clear' }
  await writeArchive([saved])
  // A cleanup failure can leave the same marker behind for step 2 to replay.
  browser.local.set(pendingClearKey, pendingClear)
  assert.partialDeepStrictEqual(reopenInStepTwo(browser), { archive: { memoirs: [saved] }, corrupt: undefined })
})

test('a failed IndexedDB save preserves the pending clear during a fallback write', async (t) => {
  const browser = fakeBrowser(t, {
    abort: true,
    beforeCommit: () => assert.equal(browser.local.get(pendingClearKey), pendingClear),
  })
  browser.local.set(pendingClearKey, pendingClear)
  const memoir = createSampleMemoir()
  browser.records.set(archiveKey, archive([{ ...memoir, id: 'deleted' }]))
  browser.records.set(corruptKey, ['deleted-damage'])

  await writeArchive([memoir])

  assert.equal(browser.local.get(pendingClearKey), pendingClear)
  assert.equal(browser.records.has(pendingClearKey), false)
  assert.equal(browser.records.has(corruptKey), true)
  assert.partialDeepStrictEqual(JSON.parse(browser.local.get(localArchiveKey) ?? 'null'), { memoirs: [memoir] })
})

test('a malformed marker leaves both IndexedDB records alone', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  browser.local.set(pendingClearKey, 'v1:invalid')
  browser.records.set(archiveKey, archive([memoir]))
  browser.records.set(corruptKey, ['damage'])

  assert.deepEqual(await readArchive(), [memoir])
  await writeArchive([memoir])

  assert.equal(browser.local.get(pendingClearKey), 'v1:invalid')
  assert.equal(browser.records.has(pendingClearKey), false)
  assert.deepEqual(browser.records.get(corruptKey), ['damage'])
})

test('a matching receipt lets step 1 reopen newer memoirs and damage', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  browser.local.set(pendingClearKey, pendingClear)
  browser.records.set(pendingClearKey, pendingClear)
  browser.records.set(archiveKey, archive([memoir]))
  browser.records.set(corruptKey, ['new damage'])

  assert.deepEqual(await readArchive(), [memoir])
  assert.equal(browser.local.has(pendingClearKey), false)
  assert.deepEqual(browser.records.get(corruptKey), ['new damage'])
})

test('Delete all clears damage in both stores and leaves a receipt for step 2', async (t) => {
  const browser = fakeBrowser(t)
  const memoir = createSampleMemoir()
  browser.records.set(archiveKey, archive([memoir]))
  browser.records.set(corruptKey, ['indexed damage'])
  browser.local.set(corruptKey, 'local damage')
  browser.local.set(localArchiveKey, JSON.stringify(archive([memoir])))
  browser.local.set(pendingClearKey, pendingClear)

  await clearArchiveStorage()

  assert.equal(browser.records.has(archiveKey), false)
  assert.equal(browser.records.has(corruptKey), false)
  assert.equal(browser.local.has(corruptKey), false)
  assert.equal(browser.local.has(localArchiveKey), false)
  assert.equal(browser.local.has(pendingClearKey), false)
  assert.equal(browser.records.get(pendingClearKey), pendingClear)

  await writeArchive([memoir])
  browser.local.set(pendingClearKey, pendingClear)
  assert.partialDeepStrictEqual(reopenInStepTwo(browser), { archive: { memoirs: [memoir] }, corrupt: undefined })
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
