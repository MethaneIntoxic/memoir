// Tests of the fake itself: the failure knobs (docs/19, 5.1) and the helpers around them. The structural
// behaviour is covered by the conformance cases, which also run against fake-indexeddb and Chrome.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  FakeLocalStorage,
  FakeLocks,
  createFakeBrowser,
  createFakeIdb,
  createFakeNavigator,
  installFakeNavigator,
  type FakeIdb,
} from './fake-idb.ts'

function ask<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function outcome(tx: IDBTransaction): Promise<string> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve('complete')
    tx.onabort = () => resolve(`abort:${tx.error?.name ?? 'none'}`)
  })
}

function open(fake: FakeIdb, name: string, version: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = fake.indexedDB.open(name, version)
    request.onupgradeneeded = () => upgrade?.(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

/** Two databases, as the migration will have: `client` (old layout) and `library` (new). */
async function twoDatabases(fake: FakeIdb) {
  const client = await open(fake, 'client', 1, (db) => { db.createObjectStore('archive') })
  const library = await open(fake, 'library', 1, (db) => { db.createObjectStore('memoirs', { keyPath: 'id' }) })
  return { client, library }
}

async function put(db: IDBDatabase, store: string, value: unknown, key?: IDBValidKey): Promise<string> {
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).put(value, key)
  return outcome(tx)
}

test('quotaBytes fails the put that crosses it, aborts that transaction, and counts every database', async () => {
  const fake = createFakeIdb()
  const { client, library } = await twoDatabases(fake)
  fake.quotaBytes = 100

  assert.equal(await put(client, 'archive', 'x'.repeat(40), 'a'), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'm1', body: 'y'.repeat(30) }), 'complete')
  const usedBefore = fake.usageBytes()

  // 40 more bytes cross the 100 byte budget, which both databases share.
  assert.equal(await put(client, 'archive', 'z'.repeat(40), 'b'), 'abort:QuotaExceededError')
  assert.equal(fake.usageBytes(), usedBefore)
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a'])

  // Deletes free room, and the same write then fits.
  const tx = client.transaction('archive', 'readwrite')
  tx.objectStore('archive').delete('a')
  await outcome(tx)
  assert.equal(await put(client, 'archive', 'z'.repeat(40), 'b'), 'complete')
})

test('quotaBytes can fail at commit instead of at the put', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  fake.quotaBytes = 10
  fake.quotaAtCommit = true
  const tx = client.transaction('archive', 'readwrite')
  const request = tx.objectStore('archive').put('x'.repeat(50), 'a')
  let requestFailed = false
  request.onerror = () => { requestFailed = true }
  assert.equal(await outcome(tx), 'abort:QuotaExceededError')
  assert.equal(requestFailed, false)
  assert.equal(fake.view('client', 'archive').size, 0)
})

test('quotaFull refuses writes that store data but not deletes', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  await put(client, 'archive', 'keep', 'k')
  fake.quotaFull = true
  assert.equal(await put(client, 'archive', 'more', 'm'), 'abort:QuotaExceededError')
  const tx = client.transaction('archive', 'readwrite')
  tx.objectStore('archive').delete('k')
  assert.equal(await outcome(tx), 'complete')
})

test('maxValueBytes fails asynchronously with UnknownError, and maxValueThrows fails put() itself with DataError', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  fake.maxValueBytes = 100

  const tx = client.transaction('archive', 'readwrite')
  const request = tx.objectStore('archive').put('x'.repeat(500), 'big')
  let thrownAtPut: unknown = null
  request.onerror = () => { thrownAtPut = request.error }
  assert.equal(await outcome(tx), 'abort:UnknownError')
  assert.match((thrownAtPut as DOMException).message, /too large/)
  assert.equal(fake.view('client', 'archive').size, 0)

  fake.maxValueThrows = true
  const second = client.transaction('archive', 'readwrite')
  assert.throws(() => second.objectStore('archive').put('x'.repeat(500), 'big'), { name: 'DataError' })
  // The transaction is still usable for values that fit, and commits.
  second.objectStore('archive').put('small', 'ok')
  assert.equal(await outcome(second), 'complete')
})

test('crashBeforeCommit loses the commit, aborts running transactions and fails everything until restart', async () => {
  const fake = createFakeIdb()
  const { client, library } = await twoDatabases(fake)
  fake.crashBeforeCommit(2)

  assert.equal(await put(client, 'archive', 'one', 'a'), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'm1' }), 'abort:AbortError')
  assert.equal(fake.crashed, true)
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a'])
  assert.equal(fake.view('library', 'memoirs').size, 0)
  assert.throws(() => client.transaction('archive'), { name: 'InvalidStateError' })
  await assert.rejects(open(fake, 'client', 1), { name: 'UnknownError' })

  fake.restart()
  const again = await open(fake, 'client', 1)
  assert.equal(await ask(again.transaction('archive').objectStore('archive').get('a')), 'one')
  again.close()
})

test('crashAfterCommit keeps the data but the page never hears the commit, counted across databases', async () => {
  const fake = createFakeIdb()
  const { client, library } = await twoDatabases(fake)
  const before = fake.writeCommits
  fake.crashAfterCommit(3)

  assert.equal(await put(client, 'archive', 'one', 'a'), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'm1' }), 'complete')
  assert.equal(await put(client, 'archive', 'two', 'b'), 'abort:AbortError')
  assert.equal(fake.writeCommits - before, 3)
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a', 'b'])
  assert.equal(fake.crashed, true)
})

test('a crash sweep over a two-database write visits every commit point', async () => {
  // The migration's pattern: write the new library, then the old record, as two transactions in two databases.
  const run = async (fake: FakeIdb) => {
    try {
      const { client, library } = await twoDatabases(fake)
      await put(library, 'memoirs', { id: 'm1' })
      await put(client, 'archive', 'sentinel', 'record')
    } catch {
      // A crash while a database was being created: the sweep only looks at what is left on disk.
    }
  }
  const dry = createFakeIdb()
  await run(dry)
  const total = dry.writeCommits
  assert.equal(total, 4)

  const seen: string[] = []
  for (let k = 1; k <= total; k += 1) {
    for (const mode of ['before', 'after'] as const) {
      const fake = createFakeIdb()
      if (mode === 'before') fake.crashBeforeCommit(k)
      else fake.crashAfterCommit(k)
      await run(fake)
      await fake.whenIdle()
      fake.restart()
      seen.push(`${mode}${k}:${fake.databaseNames().join('+') || '-'}:${fake.crashed}`)
    }
  }
  // A crash during the first version change leaves no database; later ones leave what had committed.
  assert.equal(seen.length, 8)
  assert.equal(seen[0], 'before1:-:false')
  assert.equal(seen[1], 'after1:client:false')
})

test('dropConnection aborts running transactions and fires close, and the app can reopen', async () => {
  const fake = createFakeIdb()
  const { client, library } = await twoDatabases(fake)
  const events: string[] = []
  client.onclose = () => events.push('client close')
  library.onclose = () => events.push('library close')
  const tx = client.transaction('archive', 'readwrite')
  tx.objectStore('archive').put('x', 'k')
  const ended = outcome(tx)

  assert.equal(fake.dropConnection('client'), 1)
  assert.equal(await ended, 'abort:AbortError')
  await fake.whenIdle()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(events, ['client close'])
  assert.throws(() => client.transaction('archive'), { name: 'InvalidStateError' })
  assert.equal(fake.view('client', 'archive').size, 0)
  assert.equal(fake.connectionCount('client'), 0)
  assert.equal(fake.connectionCount('library'), 1)

  const reopened = await open(fake, 'client', 1)
  assert.equal(await put(reopened, 'archive', 'y', 'k'), 'complete')
})

test('sendVersionChange reaches live connections, and an upgrade waits for them to close', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const events: string[] = []
  client.onversionchange = (event) => {
    events.push(`versionchange ${event.oldVersion}->${event.newVersion}`)
    client.close()
  }
  assert.equal(fake.sendVersionChange('client', 2), 1)
  assert.deepEqual(events, ['versionchange 1->2'])
  assert.throws(() => client.transaction('archive'), { name: 'InvalidStateError' })

  const upgraded = await open(fake, 'client', 2, (db) => { db.createObjectStore('extra') })
  assert.deepEqual([...upgraded.objectStoreNames], ['archive', 'extra'])
})

test('failOpen can pick databases by name', async () => {
  const fake = createFakeIdb()
  fake.failOpen = (name) => name === 'library'
  await open(fake, 'client', 1)
  await assert.rejects(open(fake, 'library', 1), { name: 'UnknownError' })
  fake.failOpen = false
  await open(fake, 'library', 1)
})

test('failOpen, failReadKey, failNextWrite and abortNextWrite keep their meaning', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  await put(client, 'archive', 'v', 'k')

  fake.failReadKey = 'k'
  const read = client.transaction('archive')
  const get = read.objectStore('archive').get('k')
  get.onerror = () => {}
  assert.equal(await outcome(read), 'abort:Error')
  fake.failReadKey = null

  fake.failNextWrite = true
  assert.equal(await put(client, 'archive', 'v2', 'k'), 'abort:Error')
  assert.equal(await put(client, 'archive', 'v2', 'k'), 'complete')

  fake.abortNextWrite = true
  assert.equal(await put(client, 'archive', 'v3', 'k'), 'abort:none')
  assert.equal(fake.view('client', 'archive').get('k'), 'v2')
  assert.equal(fake.abortNextWrite, false)
})

test('failOn fails the nth matching request, and the page decides whether the transaction survives', async () => {
  const fake = createFakeIdb()
  const { library } = await twoDatabases(fake)

  const rule = fake.failOn({ db: 'library', store: 'memoirs', op: 'put', nth: 2, error: 'QuotaExceededError' })
  let tx = library.transaction('memoirs', 'readwrite')
  const store = tx.objectStore('memoirs')
  const results: string[] = []
  for (const id of ['a', 'b', 'c']) {
    const request = store.put({ id })
    request.onsuccess = () => results.push(`${id} ok`)
    request.onerror = () => results.push(`${id} ${request.error?.name}`)
  }
  assert.equal(await outcome(tx), 'abort:QuotaExceededError')
  assert.deepEqual(results, ['a ok', 'b QuotaExceededError', 'c AbortError'])
  assert.equal(fake.view('library', 'memoirs').size, 0)
  assert.equal(rule.fired, 1)
  assert.equal(rule.matches, 2)

  // With preventDefault the failed request is skipped and the transaction commits the rest.
  fake.failOn({ op: 'put', nth: 1, count: 1, error: new DOMException('disk', 'NotReadableError') })
  tx = library.transaction('memoirs', 'readwrite')
  const failing = tx.objectStore('memoirs').put({ id: 'x' })
  failing.onerror = (event) => event.preventDefault()
  tx.objectStore('memoirs').put({ id: 'y' })
  assert.equal(await outcome(tx), 'complete')
  assert.deepEqual(fake.view('library', 'memoirs').keys(), ['y'])
})

test('failOn takes a hook that sees every request, and a rule can be removed', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const seen: string[] = []
  const hook = fake.failOn((info) => {
    seen.push(`${info.db}/${info.store}/${info.op}#${info.nth}`)
    return info.op === 'delete' ? 'InvalidStateError' : undefined
  })
  const tx = client.transaction('archive', 'readwrite')
  tx.objectStore('archive').put('a', 'k')
  tx.objectStore('archive').delete('k')
  assert.equal(await outcome(tx), 'abort:InvalidStateError')
  assert.deepEqual(seen, ['client/archive/put#1', 'client/archive/delete#1'])
  hook.remove()
  const again = client.transaction('archive', 'readwrite')
  again.objectStore('archive').delete('k')
  assert.equal(await outcome(again), 'complete')
})

test('a transaction aborts atomically across stores, and a later transaction sees only committed data', async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 'two-stores', 1, (upgrade) => {
    upgrade.createObjectStore('a')
    upgrade.createObjectStore('b')
  })
  const tx = db.transaction(['a', 'b'], 'readwrite')
  tx.objectStore('a').put(1, 'k')
  tx.objectStore('b').put(2, 'k')
  fake.failOn({ store: 'b', op: 'put' })
  assert.equal(await outcome(tx), 'abort:UnknownError')
  assert.equal(fake.view('two-stores', 'a').size, 0)
  assert.equal(fake.view('two-stores', 'b').size, 0)
})

test('a transaction is not usable after the page awaits something unrelated, as in a browser', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const tx = client.transaction('archive', 'readwrite')
  const store = tx.objectStore('archive')
  await new Promise((resolve) => setTimeout(resolve, 1))
  assert.throws(() => store.put('late', 'k'), { name: 'TransactionInactiveError' })
})

test('handler exceptions abort the transaction and are kept in fake.uncaught', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const tx = client.transaction('archive', 'readwrite')
  const request = tx.objectStore('archive').put('v', 'k')
  request.onsuccess = () => { throw new Error('boom') }
  assert.equal(await outcome(tx), 'abort:AbortError')
  assert.equal(fake.uncaught.length, 1)
  assert.equal(fake.view('client', 'archive').size, 0)
})

test('a fresh database is created through upgradeneeded, and an older build cannot open a newer one', async () => {
  const fake = createFakeIdb()
  const events: string[] = []
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = fake.indexedDB.open('memoir.library', 2)
    request.onupgradeneeded = (event) => {
      events.push(`created ${event.oldVersion === 0}`)
      request.result.createObjectStore('meta')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  db.close()
  assert.deepEqual(events, ['created true'])
  await assert.rejects(open(fake, 'memoir.library', 1), { name: 'VersionError' })
})

test('defineDatabase, snapshot and restore round-trip, and views read and write committed data', async () => {
  const fake = createFakeIdb()
  fake.defineDatabase({
    name: 'seeded',
    version: 3,
    stores: [
      { name: 'rows', keyPath: 'id', indexes: [{ name: 'byDay', keyPath: 'day' }], records: [{ value: { id: 'a', day: 2 } }, { value: { id: 'b', day: 1 } }] },
      { name: 'meta', records: [{ key: 'library', value: { format: 1 } }] },
    ],
  })
  const copy = createFakeIdb({ snapshot: fake.snapshot() })
  const db = await open(copy, 'seeded', 3)
  const rows = db.transaction('rows').objectStore('rows')
  assert.deepEqual(await ask(rows.index('byDay').getAllKeys()), ['b', 'a'])
  db.close()
  copy.view('seeded', 'meta').set('library', { format: 2 })
  assert.deepEqual(fake.view('seeded', 'meta').get('library'), { format: 1 })
  assert.deepEqual(copy.view('seeded', 'meta').get('library'), { format: 2 })
})

test('fake navigator.locks: exclusive and shared modes, ifAvailable, steal, abort', async () => {
  const locks = new FakeLocks()
  const order: string[] = []
  let release!: () => void
  const first = locks.request('lib', async () => {
    order.push('first')
    await new Promise<void>((resolve) => { release = resolve })
    order.push('first done')
  })
  const second = locks.request('lib', async () => { order.push('second') })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(order, ['first'])
  assert.deepEqual((await locks.query()).pending.map((lock) => lock.name), ['lib'])

  assert.equal(await locks.request('lib', { ifAvailable: true }, (lock) => lock === null), true)

  const controller = new AbortController()
  const aborted = locks.request('lib', { signal: controller.signal }, () => 'never')
  controller.abort()
  await assert.rejects(aborted, { name: 'AbortError' })

  release()
  await Promise.all([first, second])
  assert.deepEqual(order, ['first', 'first done', 'second'])

  const shared: string[] = []
  await Promise.all([
    locks.request('s', { mode: 'shared' }, async () => { shared.push('a'); await new Promise((resolve) => setImmediate(resolve)); shared.push('a end') }),
    locks.request('s', { mode: 'shared' }, async () => { shared.push('b') }),
  ])
  assert.deepEqual(shared, ['a', 'b', 'a end'])

  const victim = locks.request('v', () => new Promise(() => {}))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await locks.request('v', { steal: true }, () => 'stolen'), 'stolen')
  await assert.rejects(victim, { name: 'AbortError' })
  assert.deepEqual(locks.heldNames(), [])
})

test('fake navigator: locks and estimate can be absent, and estimate follows the fake database', async (t) => {
  const { idb, navigator, storage } = createFakeBrowser()
  t.after(installFakeNavigator(navigator))
  const db = await open(idb, 'sized', 1, (upgrade) => { upgrade.createObjectStore('s') })
  await put(db, 's', 'x'.repeat(1_000), 'k')
  storage.quota = 5_000
  storage.usageOffset = 200
  const estimate = await globalThis.navigator.storage.estimate()
  assert.equal(estimate.quota, 5_000)
  assert.equal(estimate.usage, 200 + idb.usageBytes())
  assert.ok(estimate.usage! >= 1_200)
  storage.failing = true
  await assert.rejects(globalThis.navigator.storage.estimate(), { name: 'UnknownError' })

  const noLocks = createFakeNavigator({ locks: false, estimate: false })
  t.after(installFakeNavigator(noLocks))
  assert.equal(globalThis.navigator.locks, undefined)
  assert.equal(globalThis.navigator.storage.estimate, undefined)
})

test('fake localStorage records writes and can refuse setItem', () => {
  const local = new FakeLocalStorage({ a: '1' })
  local.setItem('b', '2')
  local.failSetItem = (key) => key === 'full'
  assert.throws(() => local.setItem('full', 'x'), { name: 'QuotaExceededError' })
  local.removeItem('a')
  assert.deepEqual(local.writes, ['set b', 'remove a'])
  assert.deepEqual([...local.data], [['b', '2']])
  const { setItem } = local
  setItem('c', '3')
  assert.equal(local.getItem('c'), '3')
})
