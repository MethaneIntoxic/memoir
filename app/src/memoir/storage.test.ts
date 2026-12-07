import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { clashesWithSealedMemoir, readArchiveWithUnsavedMemoir, runLibraryBackup, runLibraryRestore } from './backup-flow.ts'
import { settleCapsule, upsertMemoirInArchive } from './document.ts'
import { clearArchiveStorage, parseArchiveMemoirs, parseArchiveReport, readArchive, readArchiveWithReport, updateArchive, writeArchive } from './storage.ts'
import { classifySaveError } from './save-problem.ts'
import { BUILD, describeUnreadableRecord, KNOWN_MEMOIR_FIELDS, splitStoredRecords, toStoredRecords } from './stored-records.ts'
import { parseMemoir } from './validation.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const archiveKey = 'memoir.archive.v2'
const legacyKey = 'memoir.archive.v1'
const corruptKey = 'memoir.archive.corrupt'
const recordKey = 'memoir.archive'
const unreadableValue = { id: null, title: null }

/** A record this build wrote from a memoir it edited or created: the memoir plus the writer stamp. */
function stamped<T extends object>(memoir: T) {
  return { ...memoir, _w: { build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] } }
}

test('a backup fails when IndexedDB cannot open, even when the library screen has a fallback', async () => {
  for (const fallback of [[], [createSampleMemoir()]]) {
    const { indexedDB, env } = memoryIndexedDb()
    env.failOpen = true
    installLocalStorage({ [archiveKey]: JSON.stringify(fallback) }, indexedDB)
    const visible = await readArchiveWithReport()
    assert.equal(visible.indexedDbUnavailable, true)
    assert.deepEqual(visible.memoirs.map(({ id }) => id), fallback.map(({ id }) => id))
    const effects: string[] = []
    const outcome = await runLibraryBackup({
      deliver: async () => { effects.push('file'); return 'download' },
      recordBackup: () => { effects.push('time'); return null },
    })
    assert.deepEqual(outcome, { ok: false, error: "Couldn't read your library. Try again." })
    assert.deepEqual(effects, [])
  }
})

type FakeWindow = { localStorage: Storage; indexedDB?: IDBFactory }

function installLocalStorage(initial: Record<string, string>, indexedDB?: IDBFactory) {
  const data = new Map(Object.entries(initial))
  const writes: string[] = []
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(`set ${key}`)
      data.set(key, value)
    },
    removeItem: (key: string) => {
      writes.push(`remove ${key}`)
      data.delete(key)
    },
  } as unknown as Storage
  ;(globalThis as unknown as { window: FakeWindow }).window = { localStorage: storage, indexedDB }
  return { data, writes }
}

function memoryIndexedDb(initial?: unknown) {
  let data = new Map<string, unknown>()
  if (initial !== undefined) data.set(recordKey, structuredClone(initial))
  let queued = Promise.resolve()
  const env = {
    read: () => data,
    transactions: 0,
    failOpen: false,
    failReadKey: null as string | null,
    failNextWrite: false,
    abortNextWrite: false,
    /** Like Chrome: a value above this size is refused when the transaction writes it. */
    maxValueBytes: null as number | null,
    /** Chrome often refuses an oversized value when put() is called, with DataError, not later. */
    maxValueThrows: false,
    /** Like a full disk: any write is refused with QuotaExceededError. */
    quotaFull: false,
  }

  const database = {
    close() {},
    transaction(_store: string, mode: IDBTransactionMode) {
      env.transactions += 1
      const operations: Array<() => void> = []
      const transaction = { error: null as Error | null, oncomplete() {}, onabort() {}, onerror() {}, abort, objectStore }
      let pending: Map<string, unknown>
      let aborted = false

      function abort() {
        aborted = true
      }

      function request(run: () => unknown, writes = false, readKey?: string, size = 0) {
        const result: {
          result: unknown
          error: Error | null
          onsuccess: () => void
          onerror: (event: Event) => void
        } = { result: undefined, error: null, onsuccess() {}, onerror() {} }
        operations.push(() => {
          let error: Error | undefined
          if (writes && env.failNextWrite) {
            env.failNextWrite = false
            error = new Error('Write failed')
          } else if (writes && env.quotaFull) {
            error = new DOMException('The quota has been exceeded.', 'QuotaExceededError')
          } else if (writes && env.maxValueBytes !== null && size > env.maxValueBytes) {
            error = new DOMException(`The serialized keys and/or value are too large (size=${size} bytes, max=${env.maxValueBytes} bytes).`, 'UnknownError')
          } else if (readKey === env.failReadKey) {
            error = new Error(`Read failed: ${readKey}`)
          }
          if (error) {
            result.error = error
            const event = new Event('error', { cancelable: true, bubbles: true })
            result.onerror(event)
            if (!event.cancelBubble) transaction.onerror()
            if (!event.defaultPrevented) {
              transaction.error = error
              abort()
            }
          } else {
            result.result = run()
            result.onsuccess()
          }
        })
        return result
      }

      function objectStore() {
        return {
          get: (key: string) => request(() => structuredClone(pending.get(key)), false, key),
          put: (value: unknown, key: string) => {
            const copy = structuredClone(value)
            if (env.maxValueThrows && env.maxValueBytes !== null && (JSON.stringify(copy)?.length ?? 0) > env.maxValueBytes) {
              throw new DOMException('Data provided to an operation does not meet requirements.', 'DataError')
            }
            return request(() => pending.set(key, copy), true, undefined, JSON.stringify(copy)?.length ?? 0)
          },
          delete: (key: string) => request(() => pending.delete(key), true),
          clear: () => request(() => pending.clear(), true),
        }
      }

      queued = queued.then(() => {
        pending = new Map(data)
        for (const operation of operations) {
          if (aborted) break
          operation()
        }
        if (mode === 'readwrite' && env.abortNextWrite) {
          env.abortNextWrite = false
          abort()
        }
        if (aborted) {
          transaction.onabort()
        } else {
          if (mode === 'readwrite') data = pending
          transaction.oncomplete()
        }
      })
      return transaction
    },
  }

  const indexedDB = {
    open() {
      const request = { result: database, error: new Error('Open failed'), onsuccess() {}, onerror() {} }
      queueMicrotask(() => env.failOpen ? request.onerror() : request.onsuccess())
      return request
    },
  } as unknown as IDBFactory

  return { env, indexedDB }
}

function savedRecords(data: Map<string, unknown>): unknown[] {
  const value = data.get(recordKey) as { memoirs: unknown[] }
  return value.memoirs
}

afterEach(() => {
  delete (globalThis as unknown as { window?: FakeWindow }).window
})

function brokenRecords() {
  const good = createSampleMemoir()
  const missingPhoto = {
    ...createSampleMemoir(),
    id: 'broken-1',
    title: 'Beach day',
    assets: [{ id: 'a1', name: 'a.jpg', width: 1, height: 1 }],
  }
  return { good, missingPhoto, records: [good, missingPhoto, 'junk', { title: 'No id' }, null] }
}

test('an unreadable corrupt copy is reported without hiding the library on load', async () => {
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([good])
  env.read().set(corruptKey, ['old damage', 'more damage'])
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)

  assert.deepEqual(await readArchiveWithReport({ migrateLegacy: true }), {
    memoirs: [good],
    unreadable: [unreadableValue],
  })
})

test('backup includes the healthy library when only the corrupt copy is unreadable', async () => {
  const { env, indexedDB } = memoryIndexedDb([createSampleMemoir()])
  env.read().set(corruptKey, ['old damage'])
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)

  const outcome = await runLibraryBackup({
    deliver: async () => 'download',
    recordBackup: () => null,
  })

  assert.ok(outcome.ok)
  assert.equal(outcome.savedCount, 1)
  assert.deepEqual(outcome.unreadable, [unreadableValue])
})

test('a save succeeds and preserves the unreadable corrupt copy', async () => {
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([good])
  const corrupt = ['old damage']
  env.read().set(corruptKey, corrupt)
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)
  const edited = { ...good, title: 'Edited title' }

  assert.deepEqual(await updateArchive(() => [edited]), { memoirs: [edited], unreadable: [unreadableValue] })
  assert.deepEqual(savedRecords(env.read()), [stamped(edited)])
  assert.equal(env.read().get(corruptKey), corrupt)
})

test('an unchanged update reports the unreadable corrupt copy without writing', async () => {
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([good])
  const corrupt = ['old damage']
  env.read().set(corruptKey, corrupt)
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)
  const archive = env.read().get(recordKey)

  assert.deepEqual(await updateArchive((memoirs) => memoirs), { memoirs: [good], unreadable: [unreadableValue] })
  assert.equal(env.read().get(recordKey), archive)
  assert.equal(env.read().get(corruptKey), corrupt)
})

test('a save aborts when it needs to preserve new damage alongside an unreadable corrupt copy', async () => {
  const archive = { version: 99, future: ['new damage'] }
  const { env, indexedDB } = memoryIndexedDb(archive)
  const corrupt = ['old damage']
  env.read().set(corruptKey, corrupt)
  env.failReadKey = corruptKey
  const raw = JSON.stringify([createSampleMemoir()])
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)

  await assert.rejects(writeArchive([createSampleMemoir()]), /Read failed: memoir\.archive\.corrupt/)
  assert.deepEqual(env.read().get(recordKey), archive)
  assert.equal(env.read().get(corruptKey), corrupt)
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(local.writes, [])
})

test('a synchronous write error still aborts after the corrupt copy read fails', async () => {
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([good])
  const corrupt = ['old damage']
  env.read().set(corruptKey, corrupt)
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)
  const uncloneable = { ...good, extra: () => {} }

  await assert.rejects(writeArchive([uncloneable]), { name: 'DataCloneError' })
  assert.deepEqual(env.read().get(recordKey), [good])
  assert.equal(env.read().get(corruptKey), corrupt)
})

test('Delete all clears the library and an unreadable corrupt copy', async () => {
  const { env, indexedDB } = memoryIndexedDb([createSampleMemoir()])
  env.read().set(corruptKey, ['old damage'])
  env.failReadKey = corruptKey
  installLocalStorage({}, indexedDB)

  await clearArchiveStorage()

  assert.equal(env.read().size, 0)
})

test('an archive read error still falls back on load and rejects strict reads and saves', async () => {
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([good])
  env.failReadKey = recordKey
  const fallback = { ...good, id: 'local-fallback' }
  const local = installLocalStorage({ [archiveKey]: JSON.stringify([fallback]) }, indexedDB)

  assert.deepEqual(await readArchiveWithReport(), { memoirs: [fallback], unreadable: [], indexedDbUnavailable: true })
  await assert.rejects(readArchiveWithReport({ strict: true }), /Read failed: memoir\.archive$/)
  await assert.rejects(writeArchive([]), /Read failed: memoir\.archive$/)
  assert.deepEqual(env.read().get(recordKey), [good])
  assert.deepEqual(local.writes, [])
})

test('Delete all defers an unavailable IndexedDB clear, and the next read finishes it', async () => {
  const { good, records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb(records)
  env.failOpen = true
  const local = installLocalStorage({
    [archiveKey]: JSON.stringify(records),
    [legacyKey]: JSON.stringify(records),
    [corruptKey]: '{broken',
  }, indexedDB)

  await clearArchiveStorage()

  assert.equal(local.data.has(archiveKey), false)
  assert.equal(local.data.has(legacyKey), false)
  assert.equal(local.data.has(corruptKey), false)
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: [], indexedDbUnavailable: true })
  env.failOpen = false
  const saved = { ...good, id: 'saved-after-delete' }
  const [, firstRead, secondRead] = await Promise.all([writeArchive([saved]), readArchiveWithReport(), readArchive()])
  assert.deepEqual(firstRead, { memoirs: [saved], unreadable: [] })
  assert.deepEqual(secondRead, [saved])
  assert.deepEqual(await readArchive(), [saved])
  assert.equal(local.data.size, 0)
})

test('reopening IndexedDB after a deferred delete does not read the old library', async () => {
  const { records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb(records)
  env.failOpen = true
  const local = installLocalStorage({}, indexedDB)
  await clearArchiveStorage()
  env.failOpen = false
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: [] })
  assert.equal(local.data.size, 0)
})

test('a deferred clear whose marker cleanup failed does not replay over a later save', async () => {
  const { good, records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb(records)
  env.failOpen = true
  const local = installLocalStorage({}, indexedDB)
  await clearArchiveStorage()
  const remove = window.localStorage.removeItem
  window.localStorage.removeItem = () => { throw new Error('Storage unavailable') }
  env.failOpen = false
  await writeArchive([good])
  assert.equal(local.data.size, 1)
  window.localStorage.removeItem = remove
  assert.deepEqual(await readArchive(), [good])
  assert.equal(local.data.size, 0)
})

test('the app load reports a library with only kept-aside corrupt records', async () => {
  const { indexedDB } = memoryIndexedDb()
  installLocalStorage({ [archiveKey]: '{damaged' }, indexedDB)
  assert.deepEqual(await readArchiveWithReport({ migrateLegacy: true }), { memoirs: [], unreadable: [unreadableValue] })
  assert.deepEqual(await readArchiveWithReport({ migrateLegacy: true }), { memoirs: [], unreadable: [unreadableValue] })
  await clearArchiveStorage()
  assert.deepEqual(await readArchiveWithReport({ migrateLegacy: true }), { memoirs: [], unreadable: [] })
})

test('a malformed deferred delete marker leaves the IndexedDB library alone', async () => {
  const { good } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb([good])
  env.failOpen = true
  const local = installLocalStorage({}, indexedDB)
  await clearArchiveStorage()
  assert.equal(local.data.size, 1)
  const [key] = local.data.keys()
  local.data.set(key, 'broken')
  env.failOpen = false
  assert.deepEqual(await readArchive(), [good])
})

test('Delete all fails when IndexedDB is unavailable and the marker cannot be written', async () => {
  const { env, indexedDB } = memoryIndexedDb()
  env.failOpen = true
  installLocalStorage({}, indexedDB)
  window.localStorage.setItem = () => { throw new Error('Quota exceeded') }
  await assert.rejects(clearArchiveStorage(), /Quota exceeded/)
})

test('Delete all removes readable, unreadable and kept-aside records from both stores', async () => {
  const { good, records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb({ version: 99, archive: records })
  const local = installLocalStorage({ [legacyKey]: JSON.stringify(records) }, indexedDB)
  await writeArchive([good])
  assert.ok(env.read().has(corruptKey))
  local.data.set(archiveKey, JSON.stringify(records))
  local.data.set(legacyKey, JSON.stringify(records))
  local.data.set(corruptKey, '{broken')
  local.data.set('memoir.api-base.v1', '/api')

  await clearArchiveStorage()

  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: [] })
  assert.equal(env.read().size, 0)
  assert.deepEqual([...local.data], [['memoir.api-base.v1', '/api']])
})

test('Delete all reports a failed IndexedDB clear and leaves the fallback intact', async () => {
  const { records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb(records)
  const raw = JSON.stringify(records)
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)
  env.failNextWrite = true

  await assert.rejects(clearArchiveStorage(), /Write failed/)

  assert.deepEqual(env.read().get(recordKey), records)
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(local.writes, [])
})

test('parseArchiveReport lists stored records that could not be read, without changing what loads', () => {
  const { good, records } = brokenRecords()
  for (const stored of [records, { version: 2, updatedAt: 'x', memoirs: records }, { version: 3, updatedAt: 'x', memoirs: records }]) {
    const report = parseArchiveReport(stored)
    assert.deepEqual(report.memoirs, [good])
    assert.deepEqual(report.memoirs, parseArchiveMemoirs(stored))
    assert.deepEqual(report.unreadable, [
      { id: 'broken-1', title: 'Beach day' },
      { id: null, title: null },
      { id: null, title: 'No id' },
      { id: null, title: null },
    ])
  }
  assert.deepEqual(parseArchiveReport({ nothing: true }), { memoirs: [], unreadable: [] })
})

test('readArchiveWithReport reports unreadable records, readArchive still returns only the readable ones, and nothing is written', async () => {
  const { good, records } = brokenRecords()
  const stored = JSON.stringify({ version: 2, updatedAt: '2026-06-14T00:00:00.000Z', memoirs: records })
  const env = installLocalStorage({ 'memoir.archive.v2': stored })

  const report = await readArchiveWithReport()
  assert.deepEqual(report.memoirs, [good])
  assert.equal(report.unreadable.length, 4)
  assert.deepEqual(await readArchive(), [good])
  assert.deepEqual(env.writes, [])
})

test('readArchiveWithReport reads the legacy store without migrating or deleting it', async () => {
  const { good, records } = brokenRecords()
  const env = installLocalStorage({ 'memoir.archive.v1': JSON.stringify(records) })
  const report = await readArchiveWithReport()
  assert.deepEqual(report.memoirs, [good])
  assert.equal(report.unreadable.length, 4)
  assert.deepEqual(env.writes, [])
})

test('saving keeps raw unreadable records with the same id, without restoring readable deletions or adding copies', async () => {
  const { good, missingPhoto, records } = brokenRecords()
  const replacement = { ...good, id: missingPhoto.id }
  const { env, indexedDB } = memoryIndexedDb(records)
  installLocalStorage({}, indexedDB)

  await writeArchive([replacement])
  await writeArchive(await readArchive())

  assert.deepEqual(savedRecords(env.read()), [stamped(replacement), ...records.slice(1)])
  assert.deepEqual(await readArchiveWithReport(), {
    memoirs: [replacement],
    unreadable: parseArchiveReport(records).unreadable,
  })
})

test('migration stores the unparsed local records before removing the legacy copy', async () => {
  const { good, records } = brokenRecords()
  const raw = JSON.stringify(records)
  const { env, indexedDB } = memoryIndexedDb()
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)

  assert.deepEqual(await readArchiveWithReport(), parseArchiveReport(records))
  assert.equal(env.read().size, 0)
  assert.equal(local.data.get(legacyKey), raw)

  assert.deepEqual(await readArchive(), [good])
  assert.deepEqual(savedRecords(env.read()), records)
  assert.equal(local.data.has(legacyKey), false)
  assert.deepEqual(await readArchiveWithReport(), parseArchiveReport(records))
})

test('a failed IndexedDB write leaves the stored archive and legacy copy intact', async () => {
  const { good, records } = brokenRecords()
  const raw = JSON.stringify(records)
  const { env, indexedDB } = memoryIndexedDb(records)
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)
  env.failNextWrite = true

  await assert.rejects(writeArchive([good]))
  assert.deepEqual(env.read().get(recordKey), records)
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(local.writes, [])
})

test('migration can retry after an abort following a successful put', async () => {
  const { good, records } = brokenRecords()
  const raw = JSON.stringify(records)
  const { env, indexedDB } = memoryIndexedDb()
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)
  env.abortNextWrite = true

  assert.deepEqual(await readArchive(), [good])
  assert.equal(env.read().size, 0)
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(local.writes, [])

  assert.deepEqual(await readArchive(), [good])
  assert.deepEqual(savedRecords(env.read()), records)
  assert.equal(local.data.has(legacyKey), false)
})

test('overlapping saves carry forward an unreadable record written by the first save', async () => {
  const { good } = brokenRecords()
  const missingPhotos = { ...good, assets: [] }
  const { env, indexedDB } = memoryIndexedDb()
  installLocalStorage({}, indexedDB)

  await Promise.all([writeArchive([missingPhotos]), writeArchive([good])])

  assert.deepEqual(savedRecords(env.read()), [stamped(good), stamped(missingPhotos)])
  assert.deepEqual((await readArchiveWithReport()).unreadable, [{ id: good.id, title: good.title }])
})

test('local-only saves preserve raw unreadable records and respect readable deletions', async () => {
  const { good, records } = brokenRecords()
  const local = installLocalStorage({ [legacyKey]: JSON.stringify(records) })

  await writeArchive([good])
  await writeArchive([])

  assert.deepEqual(JSON.parse(local.data.get(archiveKey)!).memoirs, records.slice(1))
  assert.equal(local.data.has(legacyKey), false)
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: parseArchiveReport(records).unreadable })
})

test('corrupt IndexedDB archives are reported, saved separately on replacement, and kept when all readable memoirs are deleted', async () => {
  const { good, records } = brokenRecords()
  const corrupt = { version: 99, future: [1, 2, 3] }
  const { env, indexedDB } = memoryIndexedDb(corrupt)
  const local = installLocalStorage({ [legacyKey]: JSON.stringify(records) }, indexedDB)

  const report = await readArchiveWithReport()
  assert.deepEqual(report.unreadable, [...parseArchiveReport(records).unreadable, unreadableValue])
  assert.equal(env.read().size, 1)
  assert.deepEqual(local.writes, [])

  await readArchive()
  await writeArchive([good])
  const kept = [...env.read()].filter(([key]) => key !== recordKey)
  assert.ok(kept.some(([, value]) => JSON.stringify(value).includes(JSON.stringify(corrupt))))
  assert.deepEqual((await readArchiveWithReport()).unreadable, report.unreadable)

  await updateArchive(() => [])
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: report.unreadable })
})

test('a malformed local archive is saved separately verbatim and kept when all readable memoirs are deleted', async () => {
  const { good } = brokenRecords()
  const malformed = ' {"unfinished": '
  const local = installLocalStorage({ [archiveKey]: malformed })

  assert.deepEqual((await readArchiveWithReport()).unreadable, [unreadableValue])
  await writeArchive([good])
  await writeArchive(await readArchive())

  const kept = [...local.data].filter(([key]) => key !== archiveKey)
  assert.ok(kept.some(([, value]) => value === malformed || JSON.stringify(JSON.parse(value)).includes(JSON.stringify(malformed))))
  assert.deepEqual((await readArchiveWithReport()).unreadable, [unreadableValue])

  await updateArchive(() => [])
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: [unreadableValue] })
})

test('a malformed current local archive does not hide or destroy an older readable archive during migration', async () => {
  const { good, records } = brokenRecords()
  const malformed = '{broken'
  const { env, indexedDB } = memoryIndexedDb()
  const local = installLocalStorage({ [archiveKey]: malformed, [legacyKey]: JSON.stringify(records) }, indexedDB)

  assert.deepEqual(await readArchive(), [good])
  assert.deepEqual(savedRecords(env.read()), records)
  assert.equal(local.data.size, 0)
  assert.deepEqual((await readArchiveWithReport()).unreadable, [...parseArchiveReport(records).unreadable, unreadableValue])
})

test('a save leaves an independent legacy copy intact and deleting all readable memoirs preserves the independent legacy copy', async () => {
  const { good, records } = brokenRecords()
  const raw = JSON.stringify(records)
  const { indexedDB } = memoryIndexedDb([good])
  const local = installLocalStorage({ [legacyKey]: raw }, indexedDB)

  await writeArchive([])
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: parseArchiveReport(records).unreadable })

  await updateArchive(() => [])
  assert.equal(local.data.get(legacyKey), raw)
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: parseArchiveReport(records).unreadable })
})

test('two tabs transform the same archive without losing either save', async () => {
  const { good, records } = brokenRecords()
  const a = { ...good, id: 'tab-a' }
  const b = { ...good, id: 'tab-b' }
  const { indexedDB } = memoryIndexedDb(records)
  installLocalStorage({}, indexedDB)

  const first = updateArchive((stored) => [a, ...stored])
  const second = updateArchive((stored) => [b, ...stored])
  const firstResult = await first
  const secondResult = await second
  assert.deepEqual(firstResult.memoirs.map(({ id }) => id), [a.id, good.id])
  assert.deepEqual(secondResult.memoirs.map(({ id }) => id), [b.id, a.id, good.id])
  assert.deepEqual(firstResult.unreadable, parseArchiveReport(records).unreadable)
  assert.deepEqual(secondResult.unreadable, firstResult.unreadable)
  await updateArchive(() => [])
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [], unreadable: parseArchiveReport(records).unreadable })
})

test('an update reports damage in IndexedDB and local storage using one transaction', async () => {
  const { good, records } = brokenRecords()
  const { env, indexedDB } = memoryIndexedDb({ version: 99 })
  installLocalStorage({
    [archiveKey]: JSON.stringify(records),
    [legacyKey]: '{"broken"',
    [corruptKey]: '["older damage"]',
  }, indexedDB)

  assert.deepEqual(await updateArchive(() => [good]), {
    memoirs: [good],
    unreadable: [...parseArchiveReport(records).unreadable, unreadableValue, unreadableValue, unreadableValue],
  })
  assert.equal(env.transactions, 1)
  assert.deepEqual((await updateArchive((memoirs) => memoirs)).unreadable, (await readArchiveWithReport()).unreadable)
})

test('a local update includes existing damage and counts a migrated corrupt value once', async () => {
  const { good, records } = brokenRecords()
  const malformed = '{"broken"'
  installLocalStorage({
    [archiveKey]: malformed,
    [legacyKey]: JSON.stringify(records),
    [corruptKey]: JSON.stringify([malformed]),
  })

  assert.deepEqual(await updateArchive(() => [good]), {
    memoirs: [good],
    unreadable: [...parseArchiveReport(records).unreadable, unreadableValue],
  })
})

test('cancelling a pending archive lock rejects before the lock is released', async (t) => {
  const controller = new AbortController()
  const reason = new Error('Library deleted')
  let release!: () => void
  const held = new Promise<void>((resolve) => { release = resolve })
  const navigator = {
    locks: {
      async request(_name: string, options: LockOptions | (() => Promise<unknown>), callback?: () => Promise<unknown>) {
        if (typeof options === 'function') {
          await held
          return options()
        }
        await new Promise<void>((resolve, reject) => {
          const signal = options.signal
          const abort = () => reject(signal?.reason)
          signal?.addEventListener('abort', abort, { once: true })
          void held.then(() => {
            signal?.removeEventListener('abort', abort)
            resolve()
          })
        })
        return callback?.()
      },
    },
  }
  t.mock.getter(globalThis, 'navigator', () => navigator as unknown as Navigator)
  installLocalStorage({})
  try {
    const pending = updateArchive(() => assert.fail('cancelled operation must not run'), controller.signal)
    controller.abort(reason)
    const outcome = await Promise.race([
      pending.catch((error: unknown) => error),
      new Promise((resolve) => setImmediate(resolve, 'still waiting')),
    ])
    assert.equal(outcome, reason)
  } finally {
    release()
  }
})

test('cancelling a restore before the IndexedDB transaction commits leaves the archive unchanged', async () => {
  const { good } = brokenRecords()
  const { indexedDB } = memoryIndexedDb([good])
  installLocalStorage({}, indexedDB)
  const controller = new AbortController()
  const reason = new Error('Library deleted')
  const pending = updateArchive((memoirs) => {
    controller.abort(reason)
    return [...memoirs, { ...good, id: 'restored-too-late' }]
  }, controller.signal)
  await assert.rejects(pending, (error) => error === reason)
  assert.deepEqual(await readArchive(), [good])
})

test('a fallback write is authoritative when IndexedDB returns', async () => {
  const { good } = brokenRecords()
  const { indexedDB } = memoryIndexedDb([good])
  const local = installLocalStorage({})
  await updateArchive(() => [{ ...good, title: 'Fallback edit' }])

  installLocalStorage(Object.fromEntries(local.data), indexedDB)
  assert.equal((await readArchive())[0].title, 'Fallback edit')
  assert.equal((await readArchive())[0].title, 'Fallback edit')
})

test('a newer fallback written by the previous app version survives reload', async () => {
  const { good, records } = brokenRecords()
  const { indexedDB } = memoryIndexedDb({ version: 3, updatedAt: '2026-06-14T10:00:00Z', memoirs: records })
  const fallback = { ...good, title: 'Edit from the previous app version' }
  installLocalStorage({
    [archiveKey]: JSON.stringify({ version: 2, updatedAt: '2026-06-14T11:00:00Z', memoirs: [fallback] }),
  }, indexedDB)

  assert.deepEqual(await readArchive(), [fallback])
  assert.deepEqual(await readArchiveWithReport(), { memoirs: [fallback], unreadable: parseArchiveReport(records).unreadable })
})

test('an unavailable IndexedDB leaves the local archive untouched when setting the marker is forbidden', async () => {
  const { env, indexedDB } = memoryIndexedDb()
  env.failOpen = true
  const initial = { [archiveKey]: '[]', [legacyKey]: '[]', [corruptKey]: 'broken' }
  const { data, writes } = installLocalStorage(initial, indexedDB)
  window.localStorage.setItem = () => { throw new DOMException('Denied', 'SecurityError') }
  await assert.rejects(clearArchiveStorage(), { name: 'SecurityError' })
  assert.deepEqual(Object.fromEntries(data), initial)
  assert.deepEqual(writes, [])
})

test('a full fallback can make room for the deferred marker by removing archive keys', async () => {
  const { env, indexedDB } = memoryIndexedDb([createSampleMemoir()])
  env.failOpen = true
  const { data } = installLocalStorage({ [archiveKey]: '[]' }, indexedDB)
  const set = window.localStorage.setItem
  window.localStorage.setItem = (key, value) => {
    if (data.has(archiveKey)) throw new DOMException('Full', 'QuotaExceededError')
    set(key, value)
  }
  await clearArchiveStorage()
  assert.equal(data.has(archiveKey), false)
  env.failOpen = false
  assert.deepEqual(await readArchive(), [])
})

test('a deferred clear that removes records and still cannot set its marker reports a partial clear', async () => {
  const { env, indexedDB } = memoryIndexedDb()
  env.failOpen = true
  const { data } = installLocalStorage({ [archiveKey]: '[]' }, indexedDB)
  window.localStorage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError') }
  await assert.rejects(clearArchiveStorage(), { name: 'PartialArchiveClearError' })
  assert.equal(data.has(archiveKey), false)
})

test('a committed IndexedDB clear followed by failed local cleanup reports a partial clear', async () => {
  const { env, indexedDB } = memoryIndexedDb([createSampleMemoir()])
  const { data } = installLocalStorage({ [archiveKey]: '[]' }, indexedDB)
  window.localStorage.removeItem = () => { throw new DOMException('Denied', 'SecurityError') }
  await assert.rejects(clearArchiveStorage(), { name: 'PartialArchiveClearError' })
  assert.equal(env.read().has(recordKey), false)
  assert.equal(data.has(archiveKey), true)
})

function bigMemoir(id: string, bytes: number): Memoir {
  const memoir = createSampleMemoir()
  return { ...memoir, id, assets: [{ ...memoir.assets[0], id: `${id}-photo`, dataUrl: `data:image/jpeg;base64,${'A'.repeat(bytes)}` }] }
}

test('a save above the value size limit fails with an error that reads as too large, and changes nothing', async () => {
  const kept = bigMemoir('kept', 1_000)
  const { env, indexedDB } = memoryIndexedDb({ version: 3, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [kept] })
  installLocalStorage({}, indexedDB)
  env.maxValueBytes = 5_000
  const before = structuredClone(env.read().get(recordKey))

  const failure = await updateArchive((current) => [bigMemoir('new', 10_000), ...current]).then(() => null, (error: unknown) => error)

  assert.ok(failure instanceof DOMException)
  assert.equal(classifySaveError(failure), 'too-large')
  assert.deepEqual(env.read().get(recordKey), before)
  assert.deepEqual((await readArchive()).map(({ id }) => id), ['kept'])

  // A save that fits still works afterwards.
  await updateArchive((current) => [bigMemoir('small', 100), ...current])
  assert.deepEqual((await readArchive()).map(({ id }) => id).sort(), ['kept', 'small'])
})

test('a value refused by put() itself, as Chrome does, also reads as too large and changes nothing', async () => {
  const { env, indexedDB } = memoryIndexedDb({ version: 3, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [bigMemoir('kept', 1_000)] })
  installLocalStorage({}, indexedDB)
  env.maxValueBytes = 5_000
  env.maxValueThrows = true
  const before = structuredClone(env.read().get(recordKey))

  const failure = await updateArchive((current) => [bigMemoir('new', 10_000), ...current]).then(() => null, (error: unknown) => error)

  assert.ok(failure instanceof DOMException)
  assert.equal(failure.name, 'DataError')
  assert.equal(classifySaveError(failure), 'too-large')
  assert.deepEqual(env.read().get(recordKey), before)
})

test('a full device is told apart from a library that is too large', async () => {
  const { env, indexedDB } = memoryIndexedDb({ version: 3, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [createSampleMemoir()] })
  installLocalStorage({}, indexedDB)
  env.quotaFull = true

  const failure = await updateArchive((current) => [bigMemoir('new', 100), ...current]).then(() => null, (error: unknown) => error)

  assert.equal(classifySaveError(failure), 'quota')
  assert.equal(env.read().get(recordKey) !== undefined, true)
})

test('the backup file made after a failed save holds the unsaved edit as well as the stored library', async () => {
  const stored = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb({ version: 3, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [stored] })
  installLocalStorage({}, indexedDB)
  env.maxValueBytes = 5_000
  const edit = { ...bigMemoir(stored.id, 10_000), title: 'Edited while the library was full' }
  await assert.rejects(updateArchive((current) => current.map((entry) => (entry.id === edit.id ? edit : entry))))
  const other = bigMemoir('other', 100)
  await updateArchive((current) => [other, ...current])

  let file: Uint8Array | null = null
  const outcome = await runLibraryBackup({
    readArchive: readArchiveWithUnsavedMemoir({ memoir: edit, base: null }),
    deliver: async (_name, content) => { file = content; return 'download' },
    recordBackup: () => null,
  })

  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error)
  assert.equal(outcome.ok && outcome.savedCount, 2)
  let restored: Memoir[] = []
  const result = await runLibraryRestore({ file: new Blob([file as unknown as BlobPart]), update: async (transform) => (restored = transform([])) })
  assert.equal(result.ok, true)
  assert.deepEqual(restored.map(({ title }) => title).sort(), ['Edited while the library was full', other.title].sort())
})

function recordWithLaterFields(extra: Record<string, unknown> = {}, id = 'memoir-1') {
  return { ...structuredClone(createSampleMemoir()), id, feeling: 'a word from a later build', ...extra }
}

test('a save through IndexedDB keeps what it did not change, stamps edited records and tags the envelope', async () => {
  const edited = recordWithLaterFields({}, 'edited')
  const carried = recordWithLaterFields({ people: ['Ana'] }, 'carried')
  const { env, indexedDB } = memoryIndexedDb([edited, carried])
  installLocalStorage({}, indexedDB)

  await updateArchive((memoirs) => memoirs.map((memoir) => (memoir.id === 'edited' ? { ...memoir, title: 'New title' } : memoir)))

  const envelope = env.read().get(recordKey) as { version: number; w: string }
  assert.equal(envelope.version, 3)
  assert.equal(envelope.w, BUILD)
  const [first, second] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.equal(first.title, 'New title')
  assert.equal(first.feeling, 'a word from a later build')
  assert.deepEqual(first._w, { build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] })
  assert.deepEqual(second, carried)
  assert.equal('_w' in second, false)
})

test('a save in replace mode writes the memoir as is and keeps untouched records', async () => {
  const stored = recordWithLaterFields({}, 'a')
  const other = recordWithLaterFields({}, 'b')
  const { env, indexedDB } = memoryIndexedDb([stored, other])
  installLocalStorage({}, indexedDB)
  const restored = { ...createSampleMemoir(), id: 'a', title: 'Restored' }

  await updateArchive((memoirs) => [restored, ...memoirs.slice(1)], undefined, { derivedFrom: 'replace' })

  assert.deepEqual(savedRecords(env.read()), [stamped(restored), other])
})

/** A sealed envelope as docs/19 3.10 writes it. */
function envelopeRecord(extra: Record<string, unknown> = {}, id = 'env') {
  const memoir = { ...createSampleMemoir(), id, sealedUntil: '2031-01-01', ...extra }
  return { id, createdAt: memoir.createdAt, updatedAt: memoir.updatedAt, sealedUntil: memoir.sealedUntil, sealed: { v: 1, memoir } }
}

test('a seal this build cannot read is reported as damaged without its title and kept through saves and deletions', async () => {
  const futureSeal = recordWithLaterFields({ title: 'Secret title', sealedUntil: 'a day from a later build' }, 'sealed')
  const badEnvelope = { ...envelopeRecord({}, 'env'), sealed: { v: 2, memoir: { title: 'Another secret' } } }
  const good = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([futureSeal, good, badEnvelope])
  installLocalStorage({}, indexedDB)

  const report = await readArchiveWithReport()
  assert.deepEqual(report.memoirs.map(({ id }) => id), [good.id])
  // An unreadable record is named by its seal while the day is ahead, and never by its title.
  assert.equal(report.unreadable[0].title, null)
  assert.match(report.unreadable[1].title ?? '', /^Sealed until .*2031/)
  assert.equal(JSON.stringify(report.unreadable).includes('secret'), false)
  assert.equal(JSON.stringify(report.unreadable).includes('Secret'), false)

  await updateArchive((memoirs) => memoirs.map((memoir) => ({ ...memoir, title: 'Edited' })))
  await updateArchive(() => [])
  assert.deepEqual(savedRecords(env.read()), [futureSeal, badEnvelope])
})

test('a seal this build cannot read survives a save on the local fallback, and the plain memoir keeps its later fields', async () => {
  const sealed = recordWithLaterFields({ sealedUntil: 'a day from a later build' }, 'sealed')
  const local = installLocalStorage({
    [archiveKey]: JSON.stringify({ version: 2, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [sealed, recordWithLaterFields({}, 'plain')] }),
  })

  const report = await updateArchive((memoirs) => memoirs.map((memoir) => ({ ...memoir, title: 'Edited' })))
  assert.deepEqual(report.memoirs.map(({ title }) => title), ['Edited'])
  assert.deepEqual(report.unreadable, [{ id: 'sealed', title: null }])

  const saved = JSON.parse(local.data.get(archiveKey)!) as { memoirs: Array<Record<string, unknown>> }
  assert.equal(saved.memoirs.length, 2)
  assert.equal(saved.memoirs[0].feeling, 'a word from a later build')
  assert.equal(saved.memoirs[0].title, 'Edited')
  assert.deepEqual(saved.memoirs[1], sealed)
})

test('sealing writes the envelope and opening writes the plain record, in IndexedDB and in the local fallback', async () => {
  for (const where of ['indexeddb', 'local'] as const) {
    const stored = recordWithLaterFields({}, 'a')
    let read: () => unknown[]
    if (where === 'indexeddb') {
      const { env, indexedDB } = memoryIndexedDb([stored])
      installLocalStorage({}, indexedDB)
      read = () => savedRecords(env.read())
    } else {
      const local = installLocalStorage({ [archiveKey]: JSON.stringify({ version: 2, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [stored] }) })
      read = () => (JSON.parse(local.data.get(archiveKey)!) as { memoirs: unknown[] }).memoirs
    }

    await updateArchive((memoirs) => memoirs.map((memoir) => ({ ...memoir, sealedUntil: '2031-01-01' })))
    const [envelope] = read() as Array<Record<string, unknown>>
    assert.deepEqual(Object.keys(envelope).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'], where)
    assert.equal(parseArchiveReport([envelope]).memoirs.length, 1)
    assert.equal(((envelope.sealed as { memoir: Record<string, unknown> }).memoir).feeling, 'a word from a later build')
    const shown = await readArchiveWithReport()
    assert.deepEqual(shown.memoirs.map(({ id, sealedUntil }) => [id, sealedUntil]), [['a', '2031-01-01']])
    assert.deepEqual(shown.unreadable, [])

    await updateArchive((memoirs) => memoirs.map(({ sealedUntil, ...open }) => (void sealedUntil, open)))
    const [plain] = read() as Array<Record<string, unknown>>
    assert.equal('sealed' in plain, false, where)
    assert.equal('sealedUntil' in plain, false, where)
    assert.equal(plain.feeling, 'a word from a later build')
    assert.equal(plain.id, 'a')
  }
})

test('a plain record with a seal date, as the feature batch wrote it, is upgraded to the envelope on the next write', async () => {
  const old = recordWithLaterFields({ sealedUntil: '2031-01-01', title: 'Written before the envelope' }, 'old')
  const other = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([old, other])
  installLocalStorage({}, indexedDB)

  // Read as it is, and nothing is written by reading.
  assert.deepEqual((await readArchiveWithReport()).memoirs.map(({ id, sealedUntil }) => [id, sealedUntil]), [['old', '2031-01-01'], [other.id, undefined]])
  assert.deepEqual(env.read().get(recordKey), [old, other])

  await updateArchive((memoirs) => memoirs.filter(({ id }) => id !== other.id))
  const [upgraded] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.deepEqual(Object.keys(upgraded).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.deepEqual((upgraded.sealed as { memoir: unknown }).memoir, old)
  assert.equal(JSON.stringify(Object.fromEntries(Object.entries(upgraded).filter(([key]) => key !== 'sealed'))).includes('Written before'), false)
})

test('no write path leaves a plain top-level seal date behind: saves, replacements, rewrites and the fallback', async () => {
  const sealed = { ...createSampleMemoir(), id: 'new', sealedUntil: '2031-01-01' }
  const plainWithSeal = recordWithLaterFields({ sealedUntil: '2031-01-01' }, 'old')
  const { env, indexedDB } = memoryIndexedDb([plainWithSeal])
  installLocalStorage({}, indexedDB)

  await updateArchive((memoirs) => [sealed, ...memoirs], undefined, { derivedFrom: 'replace' })
  await updateArchive((memoirs) => memoirs.map((memoir) => ({ ...memoir, title: `Edited ${memoir.id}` })))
  await writeArchive(await readArchive())
  const indexed = savedRecords(env.read()) as Array<Record<string, unknown>>

  const local = installLocalStorage({})
  await updateArchive(() => [sealed])
  const fallback = (JSON.parse(local.data.get(archiveKey)!) as { memoirs: Array<Record<string, unknown>> }).memoirs

  assert.equal(indexed.length + fallback.length, 3)
  for (const record of [...indexed, ...fallback]) {
    assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  }
})

test('a step 2 build with the pass-through sees a sealed memoir as unreadable and leaves it alone', async () => {
  const { env, indexedDB } = memoryIndexedDb([recordWithLaterFields({}, 'a'), recordWithLaterFields({}, 'b')])
  installLocalStorage({}, indexedDB)
  await updateArchive((memoirs) => memoirs.map((memoir) => (memoir.id === 'a' ? { ...memoir, sealedUntil: '2031-01-01' } : memoir)))
  const stored = savedRecords(env.read())
  const sealed = stored[0]

  // What the step 2 form of the reader and writer does with this library.
  const { items, unreadable } = splitStoredRecords(stored, false)
  assert.deepEqual(items.map(({ memoir }) => memoir.id), ['b'])
  assert.deepEqual(unreadable, [sealed])
  assert.deepEqual(unreadable.map((record) => describeUnreadableRecord(record, false)), [{ id: 'a', title: null }])
  const rewritten = [...toStoredRecords(items.map(({ memoir }) => ({ ...memoir, title: 'Edited by step 2' })), items, 'edit', false), ...unreadable]
  assert.equal(rewritten[1], sealed)
  // A build older than that shows nothing of it either: its parser has no way to accept the record.
  assert.deepEqual(parseArchiveMemoirs({ version: 3, updatedAt: 'x', memoirs: [sealed] }).map(({ id }) => id), ['a'], 'this build still reads it')
  assert.equal(parseMemoir(sealed), null)
})

test('a library written by this build is read in full by a build that has no pass-through', async () => {
  const { env, indexedDB } = memoryIndexedDb([recordWithLaterFields({}, 'a'), recordWithLaterFields({}, 'b')])
  installLocalStorage({}, indexedDB)

  await updateArchive((memoirs) => memoirs.map((memoir) => ({ ...memoir, title: `Edited ${memoir.id}` })))

  const older = parseArchiveReport(env.read().get(recordKey))
  assert.deepEqual(older.memoirs.map(({ title }) => title), ['Edited a', 'Edited b'])
  assert.deepEqual(older.unreadable, [])
})

test('a transform is told which ids belong to hidden sealed records, on both storage paths', async () => {
  const sealed = recordWithLaterFields({ sealedUntil: 'a day from a later build' }, 'sealed')
  const good = createSampleMemoir()

  const { indexedDB } = memoryIndexedDb([sealed, good, { id: 'broken' }])
  installLocalStorage({}, indexedDB)
  let seen: string[] = []
  await updateArchive((memoirs, context) => {
    seen = [...(context?.sealedIds ?? [])]
    return memoirs
  })
  assert.deepEqual(seen, ['sealed'])

  installLocalStorage({ [archiveKey]: JSON.stringify({ version: 2, updatedAt: '2026-01-01T00:00:00.000Z', memoirs: [sealed, good] }) })
  seen = []
  await updateArchive((memoirs, context) => {
    seen = [...(context?.sealedIds ?? [])]
    return memoirs
  })
  assert.deepEqual(seen, ['sealed'])
})

test('the local fallback envelope carries the build tag too', async () => {
  const local = installLocalStorage({})

  await updateArchive(() => [createSampleMemoir()])

  const saved = JSON.parse(local.data.get(archiveKey)!) as { version: number; w: string }
  assert.equal(saved.version, 2)
  assert.equal(saved.w, BUILD)
})

test('importing or restoring a plain copy over a stored sealed memoir leaves the envelope intact', async () => {
  const envelope = envelopeRecord({ title: 'Secret', sealedUntil: '2999-01-01' }, 'sealed')
  const other = createSampleMemoir()
  const { env, indexedDB } = memoryIndexedDb([envelope, other])
  installLocalStorage({}, indexedDB)
  // A write first, so the stored record is the library envelope (the seeded value is a bare array).
  await updateArchive((memoirs) => [...memoirs])
  await updateArchive((memoirs) => memoirs.filter(({ id }) => id !== other.id))
  const before = savedRecords(env.read())
  assert.deepEqual(before, [envelope])

  // An import (App's transform): a copy of the same id, plain and newer.
  const copy = { ...createSampleMemoir(), id: 'sealed', title: 'Plain copy', updatedAt: '2030-01-01T00:00:00.000Z' }
  let clash = false
  await updateArchive((current, context) => {
    clash = clashesWithSealedMemoir(copy, current, context)
    return clash ? current : upsertMemoirInArchive(current, copy)
  }, undefined, { derivedFrom: 'replace' })
  assert.equal(clash, true)
  assert.deepEqual(savedRecords(env.read()), before)

  // A restore of a backup that holds the same copy.
  let file: Uint8Array | null = null
  await runLibraryBackup({
    readArchive: async () => ({ memoirs: [copy, { ...createSampleMemoir(), id: 'fresh' }], unreadable: [] }),
    deliver: async (_name, content) => { file = content; return 'download' },
    recordBackup: () => null,
  })
  const outcome = await runLibraryRestore({
    file: new Blob([file as unknown as BlobPart]),
    update: (transform) => updateArchive(transform, undefined, { derivedFrom: 'replace' }).then(({ memoirs }) => memoirs),
  })
  assert.ok(outcome.ok)
  assert.equal(outcome.added, 1)
  assert.equal(outcome.keptSealed, 1)
  assert.equal(outcome.sealedSkipped, undefined)
  const after = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.deepEqual(after.find(({ id }) => id === 'sealed'), envelope)
  assert.equal(after.length, 2)
})

test('a memoir whose seal day has come stays an envelope when another memoir is written, and is stored plain when that memoir is edited', async () => {
  const lapsed = envelopeRecord({ title: 'Lapsed', sealedUntil: '2000-01-01' }, 'lapsed')
  const lapsedPlain = recordWithLaterFields({ sealedUntil: '2000-01-01' }, 'lapsed-plain')
  const { env, indexedDB } = memoryIndexedDb([lapsed, lapsedPlain, envelopeRecord({ sealedUntil: '2999-01-01' }, 'ahead')])
  installLocalStorage({}, indexedDB)

  // A write of the array that only carries the lapsed ones leaves them sealed: the clock may be wrong.
  await updateArchive((memoirs) => memoirs.map((memoir) => (memoir.id === 'ahead' ? { ...memoir, title: 'Touched' } : memoir)))
  const [first, second, third] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.deepEqual(first, lapsed, 'an envelope past its day is carried exactly as stored')
  assert.equal('sealed' in second, true, 'a plain record with a seal becomes an envelope, content unchanged')
  assert.equal(second.feeling, undefined)
  assert.equal('capsuleOpenedOn' in second, false)
  assert.equal('sealed' in third, true)
  assert.deepEqual(splitStoredRecords([first, second], false).items, [], 'a step 2 build still fails closed on them')

  // Editing that very memoir on or after its day writes it plain, with the day as capsuleOpenedOn.
  await updateArchive((memoirs) => memoirs.map((memoir) => (memoir.id === 'lapsed' ? { ...memoir, title: 'Edited' } : memoir)))
  const [opened, stillSealed] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.equal('sealed' in opened, false)
  assert.equal('sealedUntil' in opened, false)
  assert.equal(opened.capsuleOpenedOn, '2000-01-01')
  assert.equal(opened.title, 'Edited')
  assert.equal('sealed' in stillSealed, true)
  assert.deepEqual(splitStoredRecords([opened], false).items.map(({ memoir }) => memoir.id), ['lapsed'])
  const shown = await readArchiveWithReport()
  assert.equal(shown.memoirs.find(({ id }) => id === 'lapsed')?.capsuleOpenedOn, '2000-01-01')
})

test('opening a capsule in the Reader on or after its day settles it through the normal save path, and only that memoir', async () => {
  const lapsed = envelopeRecord({ title: 'Lapsed', sealedUntil: '2000-01-01', future: 1 }, 'lapsed')
  const other = envelopeRecord({ title: 'Other', sealedUntil: '2000-02-02' }, 'other')
  const { env, indexedDB } = memoryIndexedDb([lapsed, other])
  installLocalStorage({}, indexedDB)

  // The Reader's write (App.tsx): settle the memoir that was opened, leave every other one alone.
  await updateArchive((memoirs) => memoirs.map((memoir) => (memoir.id === 'lapsed' ? settleCapsule(memoir) : memoir)))
  const [opened, untouched] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.equal('sealed' in opened, false)
  assert.equal('sealedUntil' in opened, false)
  assert.equal(opened.capsuleOpenedOn, '2000-01-01')
  assert.equal(opened.title, 'Lapsed')
  assert.equal(opened.future, 1, 'fields a later build added are kept')
  assert.equal(opened.updatedAt, (lapsed as Record<string, unknown>).updatedAt, 'settling is not an edit')
  assert.deepEqual(untouched, other, 'the other capsule is carried exactly as stored')
})

test('a fallback copied into IndexedDB goes through the same seal rules, and no plain seal date survives', async () => {
  const ahead = recordWithLaterFields({ sealedUntil: '2999-01-01' }, 'ahead')
  const lapsed = recordWithLaterFields({ sealedUntil: '2000-01-01' }, 'lapsed')
  const broken = recordWithLaterFields({ sealedUntil: '2999-01-01', assets: 'broken' }, 'broken')
  const { env, indexedDB } = memoryIndexedDb()
  installLocalStorage({
    [archiveKey]: JSON.stringify({ version: 2, updatedAt: '2026-01-01T00:00:00.000Z', fallbackRevision: 'local-1', memoirs: [ahead, lapsed, broken] }),
  }, indexedDB)

  const memoirs = await readArchive()
  assert.deepEqual(memoirs.map(({ id }) => id), ['ahead', 'lapsed'])

  const [wroteAhead, wroteLapsed, wroteBroken] = savedRecords(env.read()) as Array<Record<string, unknown>>
  assert.deepEqual(Object.keys(wroteAhead).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.deepEqual(Object.keys(wroteLapsed).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'], 'a lapsed seal is carried as an envelope too')
  assert.deepEqual(wroteBroken, broken, 'an unreadable record is copied verbatim')
})
