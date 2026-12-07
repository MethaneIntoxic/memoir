// Phase 3a (docs/19, 3.1 to 3.2, 3.7): the library database, the format gate, the connection handling and
// the codec between a stored body and a Memoir. Runs on the in-house fake IndexedDB, with the browser-like
// async timing every app test gets from scripts/test-setup.mjs. Nothing awaits anything but IndexedDB
// requests while a transaction is open.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createFakeBrowser, createFakeIdb, FakeLocks } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { memoirDay } from './day-date.ts'
import { ARCHIVE_LOCK_NAME } from './archive-lock.ts'
import {
  audioAssetKey,
  createLibraryStore,
  dehydrateBody,
  hydrateBody,
  idbRequest,
  idbTransactionDone,
  LIBRARY_DB_NAME,
  LIBRARY_FORMAT,
  LIBRARY_LOCK_NAME,
  LIBRARY_LAYOUT,
  LibraryCodecError,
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
  storedRefs,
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

const NOW = '2026-01-01T00:00:00.000Z'

/** Claims the library if nobody has, then writes one memoir record and the given asset records in one transaction. */
async function writeAll(handle: LibraryHandle, record: MemoirRecord, assets: AssetRecord[], release: string[] = []): Promise<void> {
  await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true, now: NOW }))
  await handle.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => {
    tx.objectStore(STORE_MEMOIRS).put(record)
    for (const asset of assets) tx.objectStore(STORE_ASSETS).put(asset)
    for (const key of release) tx.objectStore(STORE_ASSETS).delete([record.id, key])
  })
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
  assert.deepEqual(handle.gate, { writable: false, reason: 'no-meta' })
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
  assert.deepEqual(assets.map((asset) => asset.id).sort().map((id) => id.replace(/#.*/, '')), ['asset-1', 'asset-2', 'asset-3', 'audio:m1'])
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

test('libraryGate: only a valid format 1 record writes; none, a higher format and an unreadable record do not', () => {
  assert.deepEqual(libraryGate(undefined), { writable: false, reason: 'no-meta' })
  assert.deepEqual(libraryGate(null), { writable: false, reason: 'no-meta' })
  assert.deepEqual(libraryGate(newLibraryMeta({ origin: 'fresh', authoritative: false })), { writable: true })
  assert.deepEqual(libraryGate({ format: 2 }), { writable: false, reason: 'newer-format', format: 2 })
  assert.deepEqual(libraryGate({ format: 99, extra: true }), { writable: false, reason: 'newer-format', format: 99 })
  for (const bad of [{}, { format: '1' }, { format: 0 }, { format: 1.5 }, { format: -1 }, { format: null }, 'x', 7, [],
    { format: 1 }, { format: 1, createdAt: 'x', authoritative: true, origin: 'fresh' },
    { ...newLibraryMeta({ origin: 'fresh', authoritative: true }), stats: { memoirs: 1 } },
    { ...newLibraryMeta({ origin: 'fresh', authoritative: true }), origin: 'elsewhere' }]) {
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
  const read = handle.begin([STORE_MEMOIRS, STORE_ASSETS])
  assert.equal((await idbRequest(read.objectStore(STORE_MEMOIRS).getAll())).length, 1)
  await idbTransactionDone(read)

  // Every way into a write is closed.
  await assert.rejects(handle.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put({ id: 'x' }) }), (error: unknown) =>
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
  await assert.rejects(handle.write(STORE_META, () => undefined), LibraryReadOnlyError)
  await assert.rejects(handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true })), LibraryReadOnlyError)
  assert.deepEqual(fake.view(LIBRARY_DB_NAME, STORE_META).get('library'), { format: 'one' })

  // A database that no build has claimed yet takes nothing but the library record.
  const clean = await storeOn(createFakeIdb()).open()
  assert.deepEqual(clean.gate, { writable: false, reason: 'no-meta' })
  await assert.rejects(clean.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put({ id: 'x' }) }), (error: unknown) =>
    error instanceof LibraryReadOnlyError && error.gate.reason === 'no-meta')
  await clean.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true }))
  assert.deepEqual(clean.gate, { writable: true })
  await clean.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put({ id: 'x', dayKey: '', updatedAt: '' }) })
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
  await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true }))
  const writing = handle.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => {
    tx.objectStore(STORE_MEMOIRS).put(split.record)
  })
  fake.dropConnection(LIBRARY_DB_NAME)
  await assert.rejects(writing, { name: 'AbortError' })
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
  const audioKey = split.assets[3].id
  assert.match(audioKey, /^audio:memoir-1#[0-9a-f]{16}:27$/, 'the audio has a content key')
  const photoRef = body.assets[0].dataUrl as { hash: string }
  assert.deepEqual(photoRef, { size: 'data:image/jpeg;base64,aaaa'.length, mime: 'image/jpeg', key: 'asset-1', hash: photoRef.hash })
  assert.match(photoRef.hash, /^[0-9a-f]{16}$/)
  assert.deepEqual(body.musicTrack, { kind: 'audio', name: 'Song', dataUrl: { size: 'data:audio/mpeg;base64,AAAA'.length, mime: 'audio/mpeg', key: audioKey, hash: audioKey.split('#')[1].split(':')[0] } })
  assert.deepEqual(body.futureField, { nested: [1, 2, { deep: true }] })
  assert.deepEqual(body._w, { build: 'older-build', fields: ['id', 'title'] })
  assert.equal(body.capsuleOpenedOn, '2026-01-01')
  assert.equal(JSON.stringify(body).includes('base64,aaaa'), false, 'no data string stays in the body')

  assert.deepEqual(split.assets.map((asset) => asset.id), ['asset-1', 'asset-2', 'asset-3', audioKey])
  assert.deepEqual(split.assets[3], {
    memoirId: 'memoir-1',
    id: audioKey,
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
  const audioKey = split.assets[3].id
  const without = split.assets.filter((asset) => asset.id !== 'asset-2' && asset.id !== audioKey)
  assert.deepEqual(memoirFromRecord(split.record, without), { ok: false, reason: 'missing-assets', missing: ['asset-2', audioKey] })

  // Another memoir's asset with the same id does not fill the gap.
  const stranger: AssetRecord = { ...split.assets[1], memoirId: 'someone-else' }
  assert.equal(memoirFromRecord(split.record, [...without, stranger]).ok, false)

  assert.deepEqual(memoirFromRecord({ ...split.record, id: 'other' }, split.assets), { ok: false, reason: 'missing-assets', missing: ['asset-1', 'asset-2', 'asset-3', audioKey] })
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
  // No entry that repeats an id uses the plain id: every one of its keys names its content.
  assert.equal(split.assets.some((asset) => asset.id === 'dup'), false)
  assert.ok(split.assets.filter((asset) => asset.id.startsWith('dup#')).every((asset) => /^dup#[0-9a-f]{16}:\d+$/.test(asset.id) || asset.id === 'dup#dup1'))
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
  assert.deepEqual(saved.assets.map((asset) => asset.id.replace(/#.*/, '')), ['asset-1', 'asset-3', 'asset-9', 'audio:memoir-1'])
  assert.deepEqual(saved.write.map((asset) => asset.id), ['asset-9'], 'only the new photo is written')
  assert.deepEqual(saved.release, ['asset-2'])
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

// ---------------------------------------------------------------------------------------------------
// Review fixes: content-stable asset keys, the gate inside every write, references versus literals,
// envelope extras, record extras, replacements

const D1 = 'data:image/jpeg;base64,aaaa'
const D2 = 'data:image/jpeg;base64,bbbb'

/** A memoir whose photos are exactly `data`: [id, data url] pairs, ids may repeat. */
function withPhotos(data: Array<[string, string]>, extra: Raw = {}): Raw {
  const sample = createSampleMemoir()
  const assets = data.map(([id, dataUrl]) => ({ ...sample.assets[0], id, dataUrl }))
  return rawRecord({ assets, sections: [{ ...sample.sections[0], assetId: data[0][0] }], ...extra })
}

/** What the library holds for memoir `id`, read back through a real transaction. */
async function loadFrom(fake: FakeIdb, handle: LibraryHandle, id: string) {
  const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS])
  const record = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(id)) as MemoirRecord
  const assets = await idbRequest(tx.objectStore(STORE_ASSETS).getAll(fake.IDBKeyRange.bound([id, ''], [id, '￿']))) as AssetRecord[]
  await idbTransactionDone(tx)
  return { record, assets, loaded: memoirFromRecord(record, assets) }
}

test('a key never holds different data from one save to the next: removing the first of two photos that share an id keeps the second', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  const first = recordFromStored(withPhotos([['a', D1], ['a', D2]]))
  assert.ok(first)
  assert.equal(D1.length, D2.length, 'the same size, so size alone cannot tell them apart')
  assert.equal(first.assets.length, 2)
  assert.ok(first.assets.every((asset) => /^a#[0-9a-f]{16}:27$/.test(asset.id)), first.assets.map((asset) => asset.id).join())
  await writeAll(handle, first.record, first.write)

  // The person removes the first photo: the body is [a: D2].
  const stored = await loadFrom(fake, handle, 'memoir-1')
  assert.equal(stored.loaded.ok, true)
  const base = stored.loaded as Extract<typeof stored.loaded, { ok: true }>
  const edited: Memoir = { ...base.memoir, assets: [base.memoir.assets[1]] }
  const saved = recordFromEdit(edited, base, { rev: 2 })
  assert.deepEqual(saved.assets.map((asset) => [asset.id, asset.data]), [['a', D2]])
  assert.deepEqual(saved.write.map((asset) => asset.id), ['a'], 'the plain key is new, so it is written')
  assert.deepEqual([...saved.release].sort(), first.assets.map((asset) => asset.id).sort())
  await writeAll(handle, saved.record, saved.write, saved.release)

  const after = await loadFrom(fake, handle, 'memoir-1')
  assert.equal(after.loaded.ok, true)
  assert.deepEqual((after.loaded as { memoir: Memoir }).memoir.assets.map((asset) => asset.dataUrl), [D2])
  assert.deepEqual(after.assets.map((asset) => asset.id), ['a'])
})

test('an untouched photo is not written again, a new one is, and a second use of an id moves both to content keys', () => {
  const base = roundTrip(withPhotos([['a', D1], ['b', D2]])).loaded
  const same = recordFromEdit({ ...base.memoir, title: 'x' }, base)
  assert.deepEqual(same.write, [])
  assert.deepEqual(same.release, [])
  const added = recordFromEdit({ ...base.memoir, assets: [...base.memoir.assets, { ...base.memoir.assets[0], id: 'c', dataUrl: 'data:image/png;base64,cc' }] }, base)
  assert.deepEqual(added.write.map((asset) => asset.id), ['c'])

  // The second photo takes the first one's id with different data.
  const clash = recordFromEdit({ ...base.memoir, assets: [base.memoir.assets[0], { ...base.memoir.assets[1], id: 'a' }] }, base)
  assert.equal(clash.assets.length, 2)
  assert.equal(clash.assets.some((asset) => asset.id === 'a'), false)
  assert.deepEqual(clash.write.map((asset) => asset.id).sort(), clash.assets.map((asset) => asset.id).sort())
  assert.deepEqual([...clash.release].sort(), ['a', 'b'])
})

test('a restore that reuses an id with different data writes the new data under the key, whatever its size', () => {
  const base = roundTrip(withPhotos([['a', D1]])).loaded
  const other = parseMemoir(withPhotos([['a', D2]])) as Memoir
  const replaced = recordFromEdit(other, base, { derivedFrom: 'replace', rev: 3 })
  assert.deepEqual(replaced.write.map((asset) => [asset.id, asset.data]), [['a', D2]])
  assert.equal(replaced.record.rev, 3)
  // The same photo id with data of the same length and type, in an edit: the content hash tells.
  const edited = recordFromEdit({ ...base.memoir, assets: other.assets }, base)
  assert.deepEqual(edited.write.map((asset) => [asset.id, asset.data]), [['a', D2]])
  // And an untouched photo is still not written.
  assert.deepEqual(recordFromEdit({ ...base.memoir, title: 'x' }, base).write, [])
})

test('replacing the audio with data of the same length and type is written, under a new key, and the old one is released', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  const track = (data: string) => ({ kind: 'audio', name: 'Song', dataUrl: data })
  const first = recordFromStored(rawRecord({ musicTrack: track('data:audio/mpeg;base64,AAAA') }))
  assert.ok(first)
  await writeAll(handle, first.record, first.write)

  const stored = await loadFrom(fake, handle, 'memoir-1')
  assert.equal(stored.loaded.ok, true)
  const base = stored.loaded as Extract<typeof stored.loaded, { ok: true }>
  const edited = { ...base.memoir, musicTrack: { kind: 'audio' as const, name: 'Song', dataUrl: 'data:audio/mpeg;base64,BBBB' } }
  const saved = recordFromEdit(edited, base, { rev: 2 })
  const oldKey = first.assets.find((asset) => asset.kind === 'audio')?.id as string
  assert.deepEqual(saved.write.map((asset) => [asset.kind, asset.data]), [['audio', 'data:audio/mpeg;base64,BBBB']])
  assert.notEqual(saved.write[0].id, oldKey)
  assert.deepEqual(saved.release, [oldKey])
  await writeAll(handle, saved.record, saved.write, saved.release)

  const after = await loadFrom(fake, handle, 'memoir-1')
  const loadedTrack = (after.loaded as { memoir: Memoir }).memoir.musicTrack
  assert.equal(loadedTrack?.kind === 'audio' ? loadedTrack.dataUrl : null, 'data:audio/mpeg;base64,BBBB')
  assert.equal(after.assets.filter((asset) => asset.kind === 'audio').length, 1)
})

test('write and release are measured against the record stored at save time, not the one the draft loaded', () => {
  const loaded = roundTrip(withPhotos([['a', D1], ['b', D2]])).loaded
  // Another tab added photo x after this draft was loaded.
  const current = roundTrip(withPhotos([['a', D1], ['b', D2], ['x', 'data:image/png;base64,xx']]))
  const saved = recordFromEdit({ ...loaded.memoir, title: 'Mine' }, loaded, { before: storedRefs(current.split.record.body) })
  assert.deepEqual(saved.assets.map((asset) => asset.id), ['a', 'b'], 'the merge dropped x')
  assert.deepEqual(saved.release, ['x'])
  assert.deepEqual(saved.write, [])
  // Against what the draft loaded, nothing would have been released.
  assert.deepEqual(recordFromEdit({ ...loaded.memoir, title: 'Mine' }, loaded).release, [])
})

test('two different assets that would share a key are salvaged by a migration and refused by a save', () => {
  // Craft a collision: a photo whose own id is exactly the content key another photo with the same id gets.
  const probe = recordFromStored(withPhotos([['a', D1], ['a', D2]]))
  assert.ok(probe)
  const contentKey = probe.assets[0].id
  const raw = withPhotos([['a', D1], ['a', D2], [contentKey, 'data:image/png;base64,other']])
  assert.ok(parseMemoir(raw), 'the old reader accepts it')
  assert.equal(recordFromStored(raw), null, 'one record cannot stop a batch: it goes to salvage')
  assert.throws(() => recordFromEdit(parseMemoir(raw) as Memoir, null), (error: unknown) => error instanceof LibraryCodecError)
})

test('the same memoir replaced by a copy of itself carries the stored body, only rev moves', () => {
  const raw = fullRaw()
  const { split, loaded } = roundTrip(raw)
  const replaced = recordFromEdit(structuredClone(loaded.memoir), loaded, { derivedFrom: 'replace', rev: 7 })
  assert.equal(replaced.record.rev, 7)
  assert.deepEqual(replaced.record.body, split.record.body)
  assert.deepEqual((replaced.record.body as Raw)._w, { build: 'older-build', fields: ['id', 'title'] })
  assert.deepEqual(replaced.record.body.futureField, { nested: [1, 2, { deep: true }] })
  assert.equal(replaced.write.length, 4, 'a replacement writes every asset record')
  // A different copy is written as it is.
  const different = recordFromEdit({ ...loaded.memoir, title: 'Other' }, loaded, { derivedFrom: 'replace' })
  assert.equal('futureField' in different.record.body, false)
})

test('every write re-reads the format inside its own transaction: a newer build raising it closes the door on an open tab', async () => {
  const fake = createFakeIdb()
  const a = await storeOn(fake).open()
  const b = await storeOn(fake).open()
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  // Nothing is written into a library that has no record yet, by either tab.
  await assert.rejects(b.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put(split.record) }), (error: unknown) =>
    error instanceof LibraryReadOnlyError && error.gate.reason === 'no-meta')
  await a.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true, now: NOW }))
  assert.equal(b.meta, null, 'b has not looked again yet')

  // b's cached copy is stale, and its write still works, because the record is read inside it.
  await b.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put(split.record) })
  assert.deepEqual(b.gate, { writable: true })
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)

  // A newer build raises the format without anything this tab could see through its connection.
  fake.view(LIBRARY_DB_NAME, STORE_META).set('library', { ...newLibraryMeta({ origin: 'fresh', authoritative: true }), format: 2 })
  assert.deepEqual(b.gate, { writable: true }, 'the cached copy has not noticed yet')
  const before = JSON.stringify(fake.snapshot())
  await assert.rejects(b.write([STORE_MEMOIRS, STORE_ASSETS], (tx) => { tx.objectStore(STORE_MEMOIRS).delete('memoir-1') }), (error: unknown) =>
    error instanceof LibraryReadOnlyError && error.gate.reason === 'newer-format')
  assert.deepEqual(b.gate, { writable: false, reason: 'newer-format', format: 2 })
  await assert.rejects(a.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).clear() }), LibraryReadOnlyError)
  assert.equal(JSON.stringify(fake.snapshot()), before)
})

test('a write whose body throws is aborted and writes nothing; a handled request error does not end the transaction', async () => {
  const fake = createFakeIdb()
  const handle = await storeOn(fake).open()
  await handle.ensureMeta(() => newLibraryMeta({ origin: 'fresh', authoritative: true }))
  const split = recordFromStored(rawRecord())
  assert.ok(split)
  await assert.rejects(handle.write(STORE_MEMOIRS, (tx) => {
    tx.objectStore(STORE_MEMOIRS).put(split.record)
    throw new Error('stop')
  }), /stop/)
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 0)

  await handle.write(STORE_MEMOIRS, (tx) => { tx.objectStore(STORE_MEMOIRS).put(split.record) })
  // Adding the same key again is a request error; handled, the transaction goes on and commits.
  const outcome = await handle.write(STORE_MEMOIRS, (tx) => new Promise<string>((resolve) => {
    const request = tx.objectStore(STORE_MEMOIRS).add(split.record)
    request.onerror = (event) => {
      event.preventDefault()
      resolve(request.error?.name ?? 'error')
    }
  }))
  assert.equal(outcome, 'ConstraintError')
  assert.equal(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).size, 1)
})

test('only a reference the codec wrote is a reference: an object that was already there round-trips as itself', () => {
  const lookalike = { size: 3, mime: 'x', key: 'audio:memoir-1', hash: 'h' }
  for (const dataUrl of [lookalike, { literal: 1 }, { literal: lookalike }, {}, { size: 1 }]) {
    const raw = rawRecord({ musicTrack: { kind: 'link', name: 'x', url: 'https://example.com/a', provider: 'web', dataUrl } })
    const { split, loaded } = roundTrip(raw)
    assert.deepEqual(loaded.raw, raw, JSON.stringify(dataUrl))
    assert.equal(split.assets.every((asset) => asset.kind === 'photo'), true)
    assert.equal(memoirFromRecord(split.record, split.assets).ok, true)
  }
  // A body whose reference points nowhere is damage, not a literal.
  const { split } = roundTrip(rawRecord())
  assert.equal(memoirFromRecord(split.record, []).ok, false)
})

test('what a later build kept around a sealed envelope is kept, and comes back when the memoir leaves the library', () => {
  const body = rawRecord({ sealedUntil: '2999-01-01' })
  const envelope = { ...envelopeOf(body), laterOuter: { a: 1 }, sealed: { v: 1, memoir: body, laterInner: [1, 2] } }
  const { split, loaded } = roundTrip(envelope)
  assert.deepEqual(split.record.envelope, { outer: { laterOuter: { a: 1 } }, inner: { laterInner: [1, 2] } })
  assert.deepEqual(loaded.envelope, split.record.envelope)
  assert.deepEqual(oldFormatRecord(loaded.raw, loaded.envelope), envelope)
  assert.deepEqual(oldFormatRecord(loaded.raw), envelopeOf(body), 'without it, only the plain envelope')

  // An edit keeps them.
  const saved = recordFromEdit({ ...loaded.memoir, title: 'Edited' }, loaded)
  assert.deepEqual(saved.record.envelope, split.record.envelope)
  // Opening the capsule early unwraps it for good.
  const { sealedUntil: _day, ...rest } = loaded.memoir
  void _day
  const opened = recordFromEdit({ ...rest, capsuleOpenedOn: '2026-06-01' }, loaded, { today: '2026-06-01' })
  assert.equal('envelope' in opened.record, false)
  // A plain record has none.
  assert.equal('envelope' in roundTrip(rawRecord()).split.record, false)
})

test('keys a later build added to the memoir record itself are carried by every write; derived ones are dropped', () => {
  const { split } = roundTrip(fullRaw())
  const record = { ...split.record, laterKey: { x: 1 }, swatches: ['#fff'] } as MemoirRecord
  const loaded = memoirFromRecord(record, split.assets)
  assert.equal(loaded.ok, true)
  const base = loaded as Extract<typeof loaded, { ok: true }>
  assert.deepEqual(base.extra, { laterKey: { x: 1 } })
  for (const derivedFrom of ['edit', 'replace'] as const) {
    const saved = recordFromEdit({ ...base.memoir, title: 'Changed' }, base, { derivedFrom, rev: 9 })
    assert.deepEqual((saved.record as unknown as Raw).laterKey, { x: 1 }, derivedFrom)
    assert.equal('swatches' in saved.record, false)
    assert.equal(saved.record.rev, 9)
  }
})

test('the Web Lock has one name for the old record and the library', () => {
  assert.equal(LIBRARY_LOCK_NAME, ARCHIVE_LOCK_NAME)
  const source = readFileSync(new URL('./storage.ts', import.meta.url), 'utf8')
  assert.match(source, new RegExp(`const archiveRecordKey = '${ARCHIVE_LOCK_NAME}'`))
})
