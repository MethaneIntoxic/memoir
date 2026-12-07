// Phase 3a (docs/19, 3.1 to 3.2, 3.7): the library database, the format gate, the connection handling and
// the codec between a stored body and a Memoir. Runs on the in-house fake IndexedDB, with the browser-like
// async timing every app test gets from scripts/test-setup.mjs. Nothing awaits anything but IndexedDB
// requests while a transaction is open.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser, createFakeIdb, FakeLocks } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { memoirDay } from './day-date.ts'
import {
  audioAssetKey,
  createLibraryStore,
  dehydrateBody,
  hydrateBody,
  idbRequest,
  idbTransactionDone,
  LIBRARY_DB_NAME,
  LIBRARY_FORMAT,
  LIBRARY_LAYOUT,
  libraryGate,
  LibraryOpenError,
  LibraryReadOnlyError,
  memoirFromRecord,
  newLibraryMeta,
  oldFormatRecord,
  recordFromEdit,
  recordFromStored,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  withLibraryLock,
} from './library-store.ts'
import type { AssetRecord, LibraryHandle, MemoirRecord } from './library-store.ts'
import { BUILD, KNOWN_MEMOIR_FIELDS } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir } from './validation.ts'

type Raw = Record<string, unknown>

/** Lets the fake settle: every task that is going to run, has run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function storeOn(fake: FakeIdb, extra: Parameters<typeof createLibraryStore>[0] = {}) {
  return createLibraryStore({ indexedDB: fake.indexedDB, ...extra })
}

/** A record of the old format, as an older or later build might have stored it. */
function rawRecord(extra: Raw = {}, id = 'memoir-1'): Raw {
  return { ...structuredClone(createSampleMemoir()), id, ...extra }
}

function fullRaw(extra: Raw = {}, id = 'memoir-1'): Raw {
  return rawRecord({
    dayDate: '2026-04-24',
    feeling: 'good',
    people: ['Mum', 'Dad'],
    places: ['Tokyo'],
    ownWords: 'A line of my own.',
    accentColor: '#112233',
    musicTrack: { kind: 'audio', name: 'Song', dataUrl: 'data:audio/mpeg;base64,AAAA' },
    capsuleOpenedOn: '2026-01-01',
    futureField: { nested: [1, 2, { deep: true }] },
    _w: { build: 'older-build', fields: ['id', 'title'] },
    ...extra,
  }, id)
}

function envelopeOf(body: Raw): Raw {
  return { id: body.id, createdAt: body.createdAt, updatedAt: body.updatedAt, sealedUntil: body.sealedUntil, sealed: { v: 1, memoir: body } }
}

/** Splits a stored record into library parts and loads it back, the way a read will. */
function roundTrip(raw: unknown) {
  const split = recordFromStored(raw)
  assert.ok(split, 'the record reads')
  const loaded = memoirFromRecord(split.record, split.assets)
  assert.equal(loaded.ok, true)
  return { split, loaded: loaded as Extract<typeof loaded, { ok: true }> }
}

async function writeAll(handle: LibraryHandle, record: MemoirRecord, assets: AssetRecord[]): Promise<void> {
  const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS], 'readwrite')
  tx.objectStore(STORE_MEMOIRS).put(record)
  for (const asset of assets) tx.objectStore(STORE_ASSETS).put(asset)
  await idbTransactionDone(tx)
}

// ---------------------------------------------------------------------------------------------------
// Open and upgrade

test('opening from nothing creates the database with the stores, key paths and indexes of 3.1', async () => {
  const fake = createFakeIdb()
  const store = storeOn(fake)
  const handle = await store.open()

  assert.equal(handle.created, true)
  assert.equal(handle.isOpen, true)
  assert.equal(handle.meta, null)
  assert.deepEqual(handle.gate, { writable: true })
  assert.deepEqual(fake.databaseNames(), [LIBRARY_DB_NAME])
  assert.equal(fake.version(LIBRARY_DB_NAME), 1)
  assert.deepEqual(fake.storeNames(LIBRARY_DB_NAME).sort(), ['assets', 'memoirs', 'meta', 'salvage', 'tombstones'])

  const tx = handle.begin(['meta', 'memoirs', 'assets', 'salvage', 'tombstones'])
  assert.equal(tx.objectStore('meta').keyPath, null)
  assert.equal(tx.objectStore('memoirs').keyPath, 'id')
  assert.deepEqual([...tx.objectStore('memoirs').indexNames].sort(), ['byDay', 'byUpdatedAt'])
  assert.equal(tx.objectStore('memoirs').index('byDay').keyPath, 'dayKey')
  assert.equal(tx.objectStore('memoirs').index('byUpdatedAt').keyPath, 'updatedAt')
  assert.deepEqual(tx.objectStore('assets').keyPath, ['memoirId', 'id'])
  assert.equal(tx.objectStore('salvage').keyPath, 'key')
  assert.equal(tx.objectStore('tombstones').keyPath, 'id')
  assert.equal(LIBRARY_LAYOUT.length, 5)
  await idbTransactionDone(tx)
  assert.deepEqual(fake.uncaught, [])
})

test('the connection is cached, and a second open of a database that exists is not "created"', async () => {
  const fake = createFakeIdb()
  const store = storeOn(fake)
  const [a, b] = await Promise.all([store.open(), store.open()])
  assert.equal(a, b)
  assert.equal(await store.open(), a)
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 1)

  store.close()
  assert.equal(a.isOpen, false)
  await settle()
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 0)
  const again = await store.open()
  assert.notEqual(again, a)
  assert.equal(again.created, false)
})

test('the assets key range holds exactly one memoir, and the indexes find memoirs by day and update time', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  const first = recordFromStored(fullRaw({}, 'm1'))
  const second = recordFromStored(rawRecord({ createdAt: '2026-05-01T12:00:00.000Z', updatedAt: '2026-05-02T12:00:00.000Z' }, 'm2'))
  assert.ok(first && second)
  await writeAll(handle, first.record, first.assets)
  await writeAll(handle, second.record, second.assets)

  const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS])
  const range = fake.IDBKeyRange.bound(['m1', ''], ['m1', '￿'])
  const assets = await idbRequest(tx.objectStore(STORE_ASSETS).getAll(range)) as AssetRecord[]
  assert.deepEqual(assets.map((asset) => asset.id).sort(), ['asset-1', 'asset-2', 'asset-3', 'audio:m1'])
  const byDay = await idbRequest(tx.objectStore(STORE_MEMOIRS).index('byDay').getAll('2026-04-24')) as MemoirRecord[]
  assert.deepEqual(byDay.map((record) => record.id), ['m1'])
  const byUpdated = await idbRequest(tx.objectStore(STORE_MEMOIRS).index('byUpdatedAt').getAll()) as MemoirRecord[]
  assert.deepEqual(byUpdated.map((record) => record.updatedAt), ['2026-04-25T12:00:00.000Z', '2026-05-02T12:00:00.000Z'])
  await idbTransactionDone(tx)
})

test('the same asset id in two memoirs is two records', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  for (const id of ['m1', 'm2']) {
    const split = recordFromStored(rawRecord({}, id))
    assert.ok(split)
    await writeAll(handle, split.record, split.assets)
  }
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_ASSETS).size, 6)
})

test('a later release that raises the version and adds a store keeps every record', async () => {
  const fake = createFakeIdb()
  const first = storeOn(fake)
  const handle = await first.open()
  const split = recordFromStored(fullRaw())
  assert.ok(split)
  await writeAll(handle, split.record, split.assets)
  await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true, now: '2026-01-01T00:00:00.000Z' }))
  first.close()

  const upgraded = await storeOn(fake, { version: 2 }).open()
  assert.equal(upgraded.created, false)
  assert.equal(fake.version(LIBRARY_DB_NAME), 2)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_ASSETS).size, 4)
  assert.equal(upgraded.meta?.format, 1)
  assert.deepEqual(upgraded.gate, { writable: true })
})

test('a database at a higher IndexedDB version than this build opens is reported as a newer layout', async () => {
  const fake = createFakeIdb()
  const later = storeOn(fake, { version: 2 })
  await later.open()
  later.close()

  const store = storeOn(fake)
  await assert.rejects(store.open(), (error: unknown) => error instanceof LibraryOpenError && error.reason === 'newer-version')
  // Nothing is held: a failed open is not cached.
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 0)
  await assert.rejects(store.open(), { reason: 'newer-version' })
})

test('open failures: no IndexedDB, a failing open, and a retry that works', async () => {
  await assert.rejects(createLibraryStore({ indexedDB: null }).open(), { reason: 'unavailable' })

  const fake = createFakeIdb()
  fake.failOpen = true
  const store = storeOn(fake)
  await assert.rejects(store.open(), (error: unknown) => error instanceof LibraryOpenError && error.reason === 'failed')
  fake.failOpen = false
  assert.equal((await store.open()).isOpen, true)
})

// ---------------------------------------------------------------------------------------------------
// The meta record and the format gate

test('ensureMeta writes the library record once and never replaces it', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  const made = await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true, now: '2026-01-01T00:00:00.000Z' }))
  assert.deepEqual(made, {
    format: LIBRARY_FORMAT,
    createdAt: '2026-01-01T00:00:00.000Z',
    authoritative: true,
    origin: 'fresh',
    stats: { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 },
  })
  assert.deepEqual(handle.meta, made)

  const again = await handle.ensureMeta(() => newLibraryMeta({ origin: 'migrated', authoritative: false }))
  assert.deepEqual(again, made)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('library'), made)
})

test('two tabs deciding the library is theirs: one record wins, both see it', async () => {
  const fake = createFakeIdb()
  const [a, b] = await Promise.all([storeOn(fake).open(), storeOn(fake).open()])
  const [first, second] = await Promise.all([
    a.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true, now: 'A' })),
    b.ensureMeta(() => newLibraryMeta({ origin: 'migrated', authoritative: false, now: 'B' })),
  ])
  assert.deepEqual(first, second)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_META).size, 1)
})

test('libraryGate: absent and format 1 write, a higher format and an unreadable record do not', () => {
  assert.deepEqual(libraryGate(undefined), { writable: true })
  assert.deepEqual(libraryGate(null), { writable: true })
  assert.deepEqual(libraryGate({ format: 1 }), { writable: true })
  assert.deepEqual(libraryGate({ format: 2 }), { writable: false, reason: 'newer-format', format: 2 })
  assert.deepEqual(libraryGate({ format: 99, extra: true }), { writable: false, reason: 'newer-format', format: 99 })
  for (const bad of [{}, { format: '1' }, { format: 0 }, { format: 1.5 }, { format: -1 }, { format: null }, 'x', 7, []]) {
    assert.deepEqual(libraryGate(bad), { writable: false, reason: 'unreadable-meta' }, JSON.stringify(bad))
  }
})

test('the format gate refuses a newer format: reads work, every write is refused and nothing changes', async () => {
  const fake = createFakeIdb()
  const seed = storeOn(fake)
  const seeded = await seed.open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  await writeAll(seeded, split.record, split.assets)
  seed.close()
  const newer = { format: 2, createdAt: '2030-01-01T00:00:00.000Z', authoritative: true, origin: 'migrated', stats: { memoirs: 1 }, fromTheFuture: 'keep me' }
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', newer)
  const before = JSON.stringify(fake.snapshot())

  const handle = await storeOn(fake).open()
  assert.deepEqual(handle.gate, { writable: false, reason: 'newer-format', format: 2 })
  assert.equal(handle.meta?.format as number, 2)

  // Reads are fine.
  const read = handle.begin([STORE_MEMOIRS, STORE_ASSETS], 'readonly')
  assert.equal((await idbRequest(read.objectStore(STORE_MEMOIRS).getAll())).length, 1)
  await idbTransactionDone(read)

  // Every way into a write is closed.
  assert.throws(() => handle.begin(STORE_MEMOIRS, 'readwrite'), (error: unknown) =>
    error instanceof LibraryReadOnlyError && error.gate.reason === 'newer-format' && /newer Memoir/.test(error.message))
  assert.throws(() => handle.assertWritable(), LibraryReadOnlyError)
  await assert.rejects(handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true })), LibraryReadOnlyError)

  assert.equal(JSON.stringify(fake.snapshot()), before)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('library'), newer)
})

test('a meta record this build cannot read fails closed too, and a fresh database is writable', async () => {
  const fake = createFakeIdb()
  const seed = storeOn(fake)
  await seed.open()
  seed.close()
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { format: 'one' })
  const handle = await storeOn(fake).open()
  assert.deepEqual(handle.gate, { writable: false, reason: 'unreadable-meta' })
  assert.equal(handle.meta, null)
  assert.throws(() => handle.begin(STORE_META, 'readwrite'), LibraryReadOnlyError)
  await assert.rejects(handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true })), LibraryReadOnlyError)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('library'), { format: 'one' })

  const clean = await storeOn(createFakeIdb()).open()
  assert.doesNotThrow(() => clean.begin(STORE_META, 'readwrite').abort())
})

// ---------------------------------------------------------------------------------------------------
// close, versionchange, blocked

test('versionchange closes the connection at once, so another tab can upgrade, and the next open reconnects', async () => {
  const fake = createFakeIdb()
  let changes = 0
  const store = storeOn(fake, { onVersionChange: () => { changes += 1 } })
  const handle = await store.open()

  // Another tab (a later release) asks for version 2: nothing waits for this tab.
  const upgrade = storeOn(fake, { version: 2 }).open()
  const upgraded = await upgrade
  assert.equal(changes, 1)
  assert.equal(handle.isOpen, false)
  assert.throws(() => handle.begin(STORE_META), (error: unknown) => error instanceof LibraryOpenError && error.reason === 'closed')
  assert.equal(upgraded.isOpen, true)
  assert.equal(fake.version(LIBRARY_DB_NAME), 2)

  // This tab still runs the older code: its open is refused as a newer layout, not blocked.
  await assert.rejects(store.open(), { reason: 'newer-version' })
  assert.deepEqual(fake.uncaught, [])
})

test('a versionchange that changes nothing still closes the connection, and open() gets a fresh one', async () => {
  const fake = createFakeIdb()
  let changes = 0
  const store = storeOn(fake, { onVersionChange: () => { changes += 1 } })
  const handle = await store.open()
  assert.equal(fake.sendVersionChange(LIBRARY_DB_NAME, 2), 1)
  assert.equal(changes, 1)
  assert.equal(handle.isOpen, false)
  await settle()
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 0)

  const fresh = await store.open()
  assert.notEqual(fresh, handle)
  assert.equal(fresh.isOpen, true)
  assert.doesNotThrow(() => fresh.begin(STORE_META).abort())
  // A late event from the old connection must not retire the new one.
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 1)
})

test('the browser dropping the connection (close event) is noticed and the next open reconnects', async () => {
  const fake = createFakeIdb()
  let closes = 0
  const store = storeOn(fake, { onClose: () => { closes += 1 } })
  const handle = await store.open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  await writeAll(handle, split.record, split.assets)

  assert.equal(fake.dropConnection(LIBRARY_DB_NAME), 1)
  await settle()
  assert.equal(closes, 1)
  assert.equal(handle.isOpen, false)
  assert.throws(() => handle.begin(STORE_MEMOIRS), { reason: 'closed' })

  const again = await store.open()
  assert.notEqual(again, handle)
  const tx = again.begin(STORE_MEMOIRS)
  assert.equal((await idbRequest(tx.objectStore(STORE_MEMOIRS).getAll())).length, 1)
  await idbTransactionDone(tx)
  assert.deepEqual(fake.uncaught, [])
})

test('a transaction that was running when the connection dropped aborts, and nothing half-written stays', async () => {
  const fake = createFakeIdb()
  const store = storeOn(fake)
  const handle = await store.open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS], 'readwrite')
  tx.objectStore(STORE_MEMOIRS).put(split.record)
  const done = idbTransactionDone(tx)
  fake.dropConnection(LIBRARY_DB_NAME)
  await assert.rejects(done, { name: 'AbortError' })
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)
  assert.equal((await store.open()).isOpen, true)
})

test('close() while the open is still running closes that connection when it arrives, and open() starts over', async () => {
  const fake = createFakeIdb()
  const store = storeOn(fake)
  const pending = store.open()
  const outcome = pending.then(() => 'opened', (error: unknown) => (error as LibraryOpenError).reason)
  store.close()
  assert.equal(await outcome, 'closed')
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 0)

  const handle = await store.open()
  assert.equal(handle.isOpen, true)
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 1)
})

test('close() on a store that was never opened does nothing', () => {
  const store = storeOn(createFakeIdb())
  assert.doesNotThrow(() => store.close())
})

test('a blocked open reports it, keeps waiting, and finishes the upgrade when the old tab lets go', async () => {
  const fake = createFakeIdb()
  const seed = storeOn(fake)
  const seeded = await seed.open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  await writeAll(seeded, split.record, split.assets)
  seed.close()

  // An older tab that ignores versionchange and keeps its connection.
  const holder = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = fake.indexedDB.open(LIBRARY_DB_NAME, 1)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  let blocked = 0
  let changes = 0
  holder.onversionchange = () => { changes += 1 }
  const store = storeOn(fake, { version: 2, onBlocked: () => { blocked += 1 } })
  let result: LibraryHandle | null = null
  const opening = store.open().then((handle) => { result = handle })

  await settle()
  assert.equal(blocked, 1)
  assert.equal(changes, 1)
  assert.equal(result, null, 'the open waits')
  assert.equal(fake.version(LIBRARY_DB_NAME), 1)

  holder.close()
  await opening
  assert.ok(result)
  assert.equal((result as LibraryHandle).isOpen, true)
  assert.equal(fake.version(LIBRARY_DB_NAME), 2)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
  assert.equal(blocked, 1)
  assert.deepEqual(fake.uncaught, [])
})

test('a blocked open that is closed while it waits does not leave a connection behind', async () => {
  const fake = createFakeIdb()
  const seed = storeOn(fake)
  await seed.open()
  seed.close()
  const holder = await new Promise<IDBDatabase>((resolve) => {
    const request = fake.indexedDB.open(LIBRARY_DB_NAME, 1)
    request.onsuccess = () => resolve(request.result)
  })
  let blocked = 0
  const store = storeOn(fake, { version: 2, onBlocked: () => { blocked += 1 } })
  const outcome = store.open().then(() => 'opened', (error: unknown) => (error as LibraryOpenError).reason)
  await settle()
  assert.equal(blocked, 1)
  store.close()
  holder.close()
  assert.equal(await outcome, 'closed')
  await settle()
  assert.equal(fake.connectionCount(LIBRARY_DB_NAME), 0)
})

test('an open that crashes the page stays pending, and after a restart a new store opens what had committed', async () => {
  const browser = createFakeBrowser()
  const fake = browser.idb
  const store = storeOn(fake)
  const handle = await store.open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  await writeAll(handle, split.record, split.assets)
  fake.crash()
  fake.restart()
  const reopened = await storeOn(fake).open()
  assert.equal(reopened.created, false)
  const tx = reopened.begin(STORE_MEMOIRS)
  assert.equal((await idbRequest(tx.objectStore(STORE_MEMOIRS).getAll())).length, 1)
  await idbTransactionDone(tx)
})

test('withLibraryLock takes the memoir.archive lock, one run at a time, and just runs without Web Locks', async () => {
  const locks = new FakeLocks()
  const order: string[] = []
  const slow = withLibraryLock(async () => {
    order.push('a start')
    await settle()
    order.push('a end')
    return 'a'
  }, { locks })
  const quick = withLibraryLock(() => {
    order.push('b')
    return 'b'
  }, { locks })
  assert.deepEqual(await Promise.all([slow, quick]), ['a', 'b'])
  assert.deepEqual(order, ['a start', 'a end', 'b'])
  assert.equal(locks.grants, 2)

  assert.equal(await withLibraryLock(() => 'no locks', { locks: null }), 'no locks')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(withLibraryLock(() => 'never', { locks, signal: controller.signal }))
})

// ---------------------------------------------------------------------------------------------------
// The codec

test('a stored record round-trips through the library: body, memoir and the old format are identical', () => {
  const raw = fullRaw()
  const { split, loaded } = roundTrip(raw)

  // The body is what the old format stored, with only the data strings moved out.
  assert.equal(split.record.id, 'memoir-1')
  assert.equal(split.record.v, 1)
  assert.equal(split.record.rev, 1)
  assert.equal(split.record.updatedAt, raw.updatedAt)
  assert.equal(split.record.dayKey, '2026-04-24')
  assert.equal(split.record.dayKey, memoirDay(split.memoir))
  assert.equal(split.record.cover, 'asset-1')
  const body = split.record.body as Raw & { assets: Array<Raw> }
  assert.deepEqual(body.assets[0].dataUrl, { size: 'data:image/jpeg;base64,aaaa'.length, mime: 'image/jpeg' })
  assert.deepEqual(body.musicTrack, { kind: 'audio', name: 'Song', dataUrl: { size: 'data:audio/mpeg;base64,AAAA'.length, mime: 'audio/mpeg' } })
  assert.deepEqual(body.futureField, { nested: [1, 2, { deep: true }] })
  assert.deepEqual(body._w, { build: 'older-build', fields: ['id', 'title'] })
  assert.equal(body.capsuleOpenedOn, '2026-01-01')
  assert.equal(JSON.stringify(body).includes('base64,aaaa'), false, 'no data string stays in the body')

  assert.deepEqual(split.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3', 'audio:memoir-1'])
  assert.deepEqual(split.assets[3], {
    memoirId: 'memoir-1',
    id: 'audio:memoir-1',
    kind: 'audio',
    mime: 'audio/mpeg',
    encoding: 'data-url',
    data: 'data:audio/mpeg;base64,AAAA',
    size: 'data:audio/mpeg;base64,AAAA'.length,
  })
  assert.deepEqual(split.assets[0], {
    memoirId: 'memoir-1',
    id: 'asset-1',
    kind: 'photo',
    mime: 'image/jpeg',
    encoding: 'data-url',
    data: 'data:image/jpeg;base64,aaaa',
    size: 27,
  })

  // Back: the stored body with its data restored is the stored record, byte for byte, and the memoir is the one the old reader makes.
  assert.deepEqual(loaded.raw, raw)
  assert.deepEqual(loaded.memoir, parseMemoir(raw))
  assert.deepEqual(loaded.memoir, split.memoir)
  assert.equal(loaded.memoir.feeling, 'good')
  assert.deepEqual(loaded.memoir.people, ['Mum', 'Dad'])
  assert.equal(loaded.memoir.musicTrack?.kind, 'audio')
  assert.equal(loaded.memoir.capsuleOpenedOn, '2026-01-01')
  assert.deepEqual(oldFormatRecord(loaded.raw), raw)
})

test('records with every optional field absent, and with odd stored values, keep exactly what was stored', () => {
  const bare = rawRecord()
  assert.deepEqual(roundTrip(bare).loaded.raw, bare)

  const odd = rawRecord({
    feeling: 'a feeling from a later build',
    dayDate: 'someday',
    ownWords: 42,
    people: ['a'.repeat(300), 'Mum', 7],
    musicTrack: { kind: 'link', name: 'x', url: 'https://example.com/a', provider: 'web', extra: 1 },
    diagnostics: { ...structuredClone(createSampleMemoir().diagnostics), future: true },
    unknownNull: null,
    unknownList: [],
  })
  const { split, loaded } = roundTrip(odd)
  assert.deepEqual(loaded.raw, odd)
  assert.equal(loaded.memoir.feeling, undefined)
  assert.equal(split.record.dayKey, memoirDay(split.memoir))
  // A link soundtrack has no data, so it stays in the body as it was.
  assert.deepEqual((split.record.body as Raw).musicTrack, odd.musicTrack)
  assert.deepEqual(split.assets.map((asset) => asset.kind), ['photo', 'photo', 'photo'])
})

test('a record that does not validate is not read, and is left for salvage', () => {
  assert.equal(recordFromStored(rawRecord({ assets: 'broken' })), null)
  assert.equal(recordFromStored(null), null)
  assert.equal(recordFromStored('text'), null)
  assert.equal(recordFromStored({ id: 'x' }), null)
})

test('a sealed envelope is unwrapped for the library and wrapped again on the way out', () => {
  const body = fullRaw({ sealedUntil: '2999-01-01', capsuleOpenedOn: undefined })
  delete body.capsuleOpenedOn
  const envelope = envelopeOf(body)
  const { split, loaded } = roundTrip(envelope)

  assert.equal('sealed' in split.record.body, false, 'a library keeps the plain body')
  assert.equal(split.record.body.sealedUntil, '2999-01-01')
  assert.equal(split.record.id, 'memoir-1')
  assert.equal(loaded.memoir.sealedUntil, '2999-01-01')
  assert.deepEqual(loaded.raw, body)
  assert.deepEqual(oldFormatRecord(loaded.raw), envelope)
  assert.deepEqual(split.assets.length, 4)
})

test('a plain record with a valid seal day (from before the envelope) is read, and leaves the library as an envelope', () => {
  const plain = rawRecord({ sealedUntil: '2999-01-01' })
  const { loaded } = roundTrip(plain)
  assert.equal(loaded.memoir.sealedUntil, '2999-01-01')
  assert.deepEqual(oldFormatRecord(loaded.raw), envelopeOf(plain))
})

test('a seal this build cannot read, and an envelope that does not validate, fail closed', () => {
  assert.equal(recordFromStored(rawRecord({ sealedUntil: 'a day from a later build' })), null)
  const body = rawRecord({ sealedUntil: '2999-01-01' })
  assert.equal(recordFromStored({ ...envelopeOf(body), id: 'another-id' }), null)
  assert.equal(recordFromStored({ ...envelopeOf(body), sealed: { v: 2, memoir: body } }), null)

  // A library body whose seal became unreadable is reported unreadable, not shown.
  const { split } = roundTrip(rawRecord())
  const damaged: MemoirRecord = { ...split.record, body: { ...split.record.body, sealedUntil: 'x' } }
  assert.deepEqual(memoirFromRecord(damaged, split.assets), { ok: false, reason: 'unreadable' })
})

test('a record whose asset is missing is reported with the key, and one with the wrong id is unreadable', () => {
  const { split } = roundTrip(fullRaw())
  const without = split.assets.filter((asset) => asset.id !== 'asset-2' && asset.id !== 'audio:memoir-1')
  assert.deepEqual(memoirFromRecord(split.record, without), { ok: false, reason: 'missing-assets', missing: ['asset-2', 'audio:memoir-1'] })

  // Another memoir's asset with the same id does not fill the gap.
  const stranger: AssetRecord = { ...split.assets[1], memoirId: 'someone-else' }
  assert.equal(memoirFromRecord(split.record, [...without, stranger]).ok, false)

  assert.deepEqual(memoirFromRecord({ ...split.record, id: 'other' }, split.assets), { ok: false, reason: 'missing-assets', missing: ['asset-1', 'asset-2', 'asset-3', 'audio:memoir-1'] })
  assert.deepEqual(memoirFromRecord({ ...split.record, body: 'not an object' as unknown as Raw }, split.assets), { ok: false, reason: 'unreadable' })
})

test('a memoir that repeats an asset id keeps every photo: same data is one record, different data gets its own key', () => {
  const a = 'data:image/jpeg;base64,aaaa'
  const b = 'data:image/png;base64,bbbb'
  const sample = createSampleMemoir()
  const assets = [
    { ...sample.assets[0], id: 'dup', dataUrl: a },
    { ...sample.assets[0], id: 'dup', dataUrl: a },
    { ...sample.assets[0], id: 'dup', dataUrl: b },
    { ...sample.assets[0], id: 'dup', dataUrl: b },
    { ...sample.assets[1], id: 'dup#dup1', dataUrl: 'data:image/gif;base64,cccc' },
  ]
  const raw = rawRecord({ assets, sections: [{ ...sample.sections[0], assetId: 'dup' }] })
  assert.ok(parseMemoir(raw), 'the old reader accepts it')
  const { split, loaded } = roundTrip(raw)
  assert.equal(split.assets.length, 3)
  assert.equal(new Set(split.assets.map((asset) => asset.id)).size, 3)
  assert.deepEqual(split.assets.map((asset) => asset.data).sort(), [a, b, 'data:image/gif;base64,cccc'].sort())
  assert.deepEqual(loaded.raw, raw)
  assert.deepEqual(loaded.memoir.assets.map((asset) => asset.dataUrl), assets.map((asset) => asset.dataUrl))
})

test('dehydrateBody and hydrateBody are inverses, and leave entries they cannot read alone', () => {
  const raw = fullRaw()
  const { body, assets } = dehydrateBody(raw, 'memoir-1')
  const lookup = new Map(assets.map((asset) => [asset.id, asset.data]))
  const back = hydrateBody(body, (key) => lookup.get(key))
  assert.deepEqual(back, { ok: true, raw })

  const strange = { id: 'memoir-1', assets: [null, 'text', { id: 'x' }, { id: 'y', dataUrl: 5 }], musicTrack: 'nope' }
  const split = dehydrateBody(strange, 'memoir-1')
  assert.deepEqual(split.body, strange)
  assert.deepEqual(split.assets, [])
  assert.equal(audioAssetKey('m'), 'audio:m')
})

// --- saving through the pass-through (3.9)

function baseOf(raw: Raw) {
  return roundTrip(raw).loaded
}

test('an edit keeps unknown fields, rejected values and hidden names, stamps the record and changes only what was edited', () => {
  const raw = fullRaw({ feeling: 'from a later build', people: ['Mum', ...Array.from({ length: 25 }, (_, i) => `Person ${i}`)] })
  const base = baseOf(raw)
  const edited: Memoir = { ...base.memoir, title: 'A new title', notes: 'More notes' }
  const saved = recordFromEdit(edited, base, { rev: 4 })

  assert.equal(saved.record.rev, 4)
  assert.equal(saved.record.id, 'memoir-1')
  assert.equal(saved.record.body.title, 'A new title')
  assert.equal(saved.record.body.notes, 'More notes')
  assert.equal(saved.record.body.feeling, 'from a later build')
  assert.deepEqual(saved.record.body.futureField, { nested: [1, 2, { deep: true }] })
  assert.deepEqual(saved.record.body.people, raw.people, 'hidden names survive')
  assert.deepEqual(saved.record.body._w, { build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] })
  assert.equal(saved.memoir.title, 'A new title')
  // The photos are unchanged: same refs, same records.
  assert.deepEqual((saved.record.body.assets as Raw[]).map((asset) => asset.dataUrl), (roundTrip(raw).split.record.body.assets as Raw[]).map((asset) => asset.dataUrl))
  assert.deepEqual(saved.assets, roundTrip(raw).split.assets)

  // The saved record loads back as the edited memoir, and the old reader's view of its body is the same.
  const loaded = memoirFromRecord(saved.record, saved.assets)
  assert.equal(loaded.ok, true)
  assert.deepEqual((loaded as { memoir: Memoir }).memoir, edited)
})

test('an edit that adds a photo and removes another says so through its asset records', () => {
  const base = baseOf(fullRaw())
  const added = { id: 'asset-9', name: 'new.jpg', dataUrl: 'data:image/png;base64,zzzz', width: 10, height: 10 }
  const edited: Memoir = {
    ...base.memoir,
    assets: [base.memoir.assets[0], base.memoir.assets[2], added],
    sections: base.memoir.sections.slice(0, 1),
  }
  const saved = recordFromEdit(edited, base)
  assert.deepEqual(saved.assets.map((asset) => asset.id), ['asset-1', 'asset-3', 'asset-9', 'audio:memoir-1'])
  assert.equal(saved.assets[2].mime, 'image/png')
  assert.deepEqual(saved.record.body.futureField, { nested: [1, 2, { deep: true }] })
  assert.equal(memoirFromRecord(saved.record, saved.assets).ok, true)
})

test('a new memoir and a replacement are written as they are, with no pass-through, and are stamped', () => {
  const memoir = parseMemoir(rawRecord({ sealedUntil: '2999-01-01' })) as Memoir
  const fresh = recordFromEdit(memoir, null)
  assert.equal(fresh.record.rev, 1)
  assert.equal(fresh.record.body.sealedUntil, '2999-01-01')
  assert.equal((fresh.record.body._w as { build: string }).build, BUILD)

  const base = baseOf(fullRaw())
  const replaced = recordFromEdit({ ...base.memoir, title: 'Restored' }, base, { derivedFrom: 'replace' })
  assert.equal(replaced.record.body.title, 'Restored')
  assert.equal('futureField' in replaced.record.body, false, 'a replacement is a different memoir that shares an id')
})

test('a time capsule: an edit settles a seal whose day has come to capsuleOpenedOn, a carry or replace does not, and a seal ahead stays', () => {
  const open = baseOf(rawRecord({ sealedUntil: '2000-01-01', notes: 'before' }))
  assert.equal(open.memoir.sealedUntil, '2000-01-01')

  const settled = recordFromEdit({ ...open.memoir, notes: 'after' }, open, { today: '2026-06-01' })
  assert.equal('sealedUntil' in settled.record.body, false)
  assert.equal(settled.record.body.capsuleOpenedOn, '2000-01-01')
  assert.equal(settled.record.body.updatedAt, open.memoir.updatedAt, 'updatedAt is not touched')
  assert.equal(settled.record.updatedAt, open.memoir.updatedAt)
  assert.equal(settled.memoir.capsuleOpenedOn, '2000-01-01')
  assert.equal(settled.memoir.sealedUntil, undefined)

  // A restore or import of the same copy does not open it.
  const replaced = recordFromEdit({ ...open.memoir, notes: 'after' }, open, { derivedFrom: 'replace', today: '2026-06-01' })
  assert.equal(replaced.record.body.sealedUntil, '2000-01-01')
  assert.equal('capsuleOpenedOn' in replaced.record.body, false)

  // A seal still ahead is not touched by an edit.
  const ahead = baseOf(rawRecord({ sealedUntil: '2999-01-01' }))
  const edited = recordFromEdit({ ...ahead.memoir, notes: 'after' }, ahead, { today: '2026-06-01' })
  assert.equal(edited.record.body.sealedUntil, '2999-01-01')
  assert.equal('capsuleOpenedOn' in edited.record.body, false)

  // The day the clock says decides, so a test can pin it.
  const justOpened = recordFromEdit({ ...ahead.memoir, notes: 'x' }, ahead, { today: '2999-01-01' })
  assert.equal(justOpened.record.body.capsuleOpenedOn, '2999-01-01')
})

test('opening a capsule early (the seal cleared) writes a plain body with capsuleOpenedOn, and sealing writes the day back', () => {
  const sealed = baseOf(rawRecord({ sealedUntil: '2999-01-01' }))
  const { sealedUntil: _dropped, ...rest } = sealed.memoir
  void _dropped
  const opened = recordFromEdit({ ...rest, capsuleOpenedOn: '2026-06-01' }, sealed, { today: '2026-06-01' })
  assert.equal('sealedUntil' in opened.record.body, false)
  assert.equal(opened.record.body.capsuleOpenedOn, '2026-06-01')

  const plain = baseOf(rawRecord())
  const sealing = recordFromEdit({ ...plain.memoir, sealedUntil: '2999-01-01' }, plain, { today: '2026-06-01' })
  assert.equal(sealing.record.body.sealedUntil, '2999-01-01')
  assert.deepEqual(oldFormatRecord(loadedRaw(sealing)), envelopeOf(loadedRaw(sealing)))
})

function loadedRaw(saved: ReturnType<typeof recordFromEdit>): Raw {
  const loaded = memoirFromRecord(saved.record, saved.assets)
  assert.equal(loaded.ok, true)
  return (loaded as { raw: Raw }).raw
}

test('a sealed memoir is edited inside the library the same way as inside an envelope', () => {
  const body = fullRaw({ sealedUntil: '2999-01-01' })
  delete body.capsuleOpenedOn
  const base = baseOf(envelopeOf(body))
  const saved = recordFromEdit({ ...base.memoir, title: 'Still secret' }, base)
  assert.equal(saved.record.body.sealedUntil, '2999-01-01')
  assert.equal('sealed' in saved.record.body, false)
  assert.deepEqual(saved.record.body.futureField, { nested: [1, 2, { deep: true }] })
  const out = oldFormatRecord(loadedRaw(saved)) as Raw
  assert.deepEqual(Object.keys(out).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.equal(parseMemoir(out), null, 'no shipped build can show it')
})

test('an unchanged memoir saved again keeps its stored body apart from the stamp', () => {
  const raw = fullRaw()
  const base = baseOf(raw)
  const saved = recordFromEdit(base.memoir, base, { rev: 2 })
  const { _w, ...rest } = saved.record.body
  const { _w: oldStamp, ...original } = raw
  void _w
  void oldStamp
  assert.deepEqual(rest, roundTrip(original).split.record.body)
  assert.deepEqual(saved.assets, roundTrip(raw).split.assets)
})

test('records survive being written to IndexedDB and read back through structured clone', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  const raw = fullRaw({ sealedUntil: '2999-01-01', capsuleOpenedOn: undefined })
  delete raw.capsuleOpenedOn
  const split = recordFromStored(envelopeOf(raw))
  assert.ok(split)
  await writeAll(handle, split.record, split.assets)

  const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS])
  const record = await idbRequest(tx.objectStore(STORE_MEMOIRS).get('memoir-1')) as MemoirRecord
  const assets = await idbRequest(tx.objectStore(STORE_ASSETS).getAll(fake.IDBKeyRange.bound(['memoir-1', ''], ['memoir-1', '￿']))) as AssetRecord[]
  await idbTransactionDone(tx)
  const loaded = memoirFromRecord(record, assets)
  assert.equal(loaded.ok, true)
  assert.deepEqual((loaded as { raw: Raw }).raw, raw)
  assert.deepEqual(oldFormatRecord((loaded as { raw: Raw }).raw), envelopeOf(raw))
})
