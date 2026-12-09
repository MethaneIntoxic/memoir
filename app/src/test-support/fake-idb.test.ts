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
  withNodeAsync,
  type FakeIdb,
} from './fake-idb.ts'

/** Every crash test gets a deadline: a page that crashed hears nothing, so a wrong expectation would otherwise hang. */
const crashTest = { timeout: 10_000 }

/** Lets a few tasks go by, enough for anything that is going to settle to have settled. */
async function settleTasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

function watch(settled: string[], name: string, promise: Promise<unknown>): void {
  promise.then(() => settled.push(name), () => settled.push(name))
}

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

test('crashBeforeCommit loses the commit, aborts running transactions and leaves everything pending until restart', crashTest, async () => {
  const fake = createFakeBrowser().idb
  const { client, library } = await twoDatabases(fake)
  fake.crashBeforeCommit(2)

  assert.equal(await put(client, 'archive', 'one', 'a'), 'complete')
  // The page is gone: the write never reports anything, so wait for the crash instead.
  assert.deepEqual(await fake.runUntilCrash(put(library, 'memoirs', { id: 'm1' })), { crashed: true })
  await fake.whenIdle()
  assert.equal(fake.crashed, true)
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a'])
  assert.equal(fake.view('library', 'memoirs').size, 0)
  assert.throws(() => client.transaction('archive'), { name: 'InvalidStateError' })

  // An open made by the dead page neither succeeds nor fails, now or after the restart.
  const settled: string[] = []
  const deadOpen = fake.indexedDB.open('client', 1)
  deadOpen.onsuccess = () => settled.push('success')
  deadOpen.onerror = () => settled.push('error')
  deadOpen.onupgradeneeded = () => settled.push('upgradeneeded')
  await settleTasks()
  assert.deepEqual(settled, [])

  fake.restart()
  await settleTasks()
  assert.deepEqual(settled, [], 'an open of the dead page stays unsettled after the restart')
  const again = await open(fake, 'client', 1)
  assert.equal(await ask(again.transaction('archive').objectStore('archive').get('a')), 'one')
  again.close()
})

test('crashAfterCommit keeps the data but the page never hears the commit, counted across databases', crashTest, async () => {
  const fake = createFakeBrowser().idb
  const { client, library } = await twoDatabases(fake)
  const before = fake.writeCommits
  fake.crashAfterCommit(3)

  assert.equal(await put(client, 'archive', 'one', 'a'), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'm1' }), 'complete')
  assert.deepEqual(await fake.runUntilCrash(put(client, 'archive', 'two', 'b')), { crashed: true }, 'the page must not learn that the third commit landed')
  await fake.whenIdle()
  assert.equal(fake.writeCommits - before, 3)
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a', 'b'])
  assert.equal(fake.crashed, true)
})

test('a crash sweep over a two-database write visits every commit point', crashTest, async () => {
  // The migration's pattern: write the new library, then the old record, as two transactions in two databases.
  const run = async (fake: FakeIdb) => {
    // After a crash the page hears nothing, so a run that crashes simply never finishes: wait for either.
    const finished = (async () => {
      const { client, library } = await twoDatabases(fake)
      await put(library, 'memoirs', { id: 'm1' })
      await put(client, 'archive', 'sentinel', 'record')
    })()
    await fake.runUntilCrash(finished)
  }
  const dry = createFakeIdb()
  await run(dry)
  const total = dry.writeCommits
  assert.equal(total, 4)

  const seen: string[] = []
  for (let k = 1; k <= total; k += 1) {
    for (const mode of ['before', 'after'] as const) {
      const fake = createFakeBrowser().idb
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
  const victimOutcome = assert.rejects(victim, { name: 'AbortError' })
  assert.equal(await locks.request('v', { steal: true }, () => 'stolen'), 'stolen')
  await victimOutcome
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

// --- quota is enforced when the transaction commits, as in Chrome

test('by default a quota failure shows up at commit: every put succeeds, the transaction aborts, no store changes', async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 'two', 1, (upgrade) => {
    upgrade.createObjectStore('a')
    upgrade.createObjectStore('b')
  })
  fake.quotaBytes = 100
  const tx = db.transaction(['a', 'b'], 'readwrite')
  const results: string[] = []
  for (const [store, key] of [['a', 'k1'], ['b', 'k2'], ['a', 'k3']] as const) {
    const request = tx.objectStore(store).put('x'.repeat(60), key)
    request.onsuccess = () => results.push('ok')
    request.onerror = () => results.push(`error ${request.error?.name}`)
  }
  assert.equal(await outcome(tx), 'abort:QuotaExceededError')
  assert.deepEqual(results, ['ok', 'ok', 'ok'])
  assert.equal(fake.view('two', 'a').size, 0)
  assert.equal(fake.view('two', 'b').size, 0)
})

test('quotaAtCommit = false gives the per-put failure that Firefox shows', async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 'one', 1, (upgrade) => { upgrade.createObjectStore('a') })
  fake.quotaBytes = 100
  fake.quotaAtCommit = false
  const tx = db.transaction('a', 'readwrite')
  const results: string[] = []
  for (const key of ['k1', 'k2']) {
    const request = tx.objectStore('a').put('x'.repeat(60), key)
    request.onsuccess = () => results.push('ok')
    request.onerror = () => results.push(`error ${request.error?.name}`)
  }
  assert.equal(await outcome(tx), 'abort:QuotaExceededError')
  assert.deepEqual(results, ['ok', 'error QuotaExceededError'])
})

test('quotaFull fails the commit of a transaction that stored something, and lets a pure delete through', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  await put(client, 'archive', 'keep', 'k')
  fake.quotaFull = true
  const tx = client.transaction('archive', 'readwrite')
  const request = tx.objectStore('archive').put('more', 'm')
  let succeeded = false
  request.onsuccess = () => { succeeded = true }
  assert.equal(await outcome(tx), 'abort:QuotaExceededError')
  assert.equal(succeeded, true)
  const del = client.transaction('archive', 'readwrite')
  del.objectStore('archive').delete('k')
  assert.equal(await outcome(del), 'complete')
})

test('failCommit fails the nth write commit of a database and leaves the others alone', async () => {
  const fake = createFakeIdb()
  const { client, library } = await twoDatabases(fake)
  const rule = fake.failCommit({ db: 'library', nth: 2, error: 'QuotaExceededError' })
  assert.equal(await put(client, 'archive', 'x', 'k'), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'a' }), 'complete')
  assert.equal(await put(library, 'memoirs', { id: 'b' }), 'abort:QuotaExceededError')
  assert.equal(await put(library, 'memoirs', { id: 'c' }), 'complete')
  assert.deepEqual(fake.view('library', 'memoirs').keys(), ['a', 'c'])
  assert.equal(rule.fired, 1)
})

// --- a transaction is inactive across anything that waits for another task

test('a transaction cannot wait for estimate(), a lock or a timer, and can wait for promises', async (t) => {
  const { idb, navigator } = createFakeBrowser()
  t.after(installFakeNavigator(navigator))
  const db = await open(idb, 'waits', 1, (upgrade) => { upgrade.createObjectStore('s') })
  const probe = async (wait: () => Promise<unknown>) => {
    const tx = db.transaction('s', 'readwrite')
    const store = tx.objectStore('s')
    const done = outcome(tx)
    const result = await new Promise<string>((resolve) => {
      store.put(1, 'k').onsuccess = async () => {
        await wait()
        try {
          store.put(2, 'k2')
          resolve('still active')
        } catch (error) {
          resolve((error as DOMException).name)
        }
      }
    })
    await done
    return result
  }
  assert.equal(await probe(() => Promise.resolve().then(() => Promise.resolve())), 'still active')
  assert.equal(await probe(() => globalThis.navigator.storage.estimate()), 'TransactionInactiveError')
  assert.equal(await probe(() => globalThis.navigator.locks.request('x', () => 1)), 'TransactionInactiveError')
  assert.equal(await probe(() => new Promise((resolve) => setTimeout(resolve, 0))), 'TransactionInactiveError')
})

test('a transaction left unused across an await on another transaction commits by itself', async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 'idle', 1, (upgrade) => {
    upgrade.createObjectStore('a')
    upgrade.createObjectStore('b')
  })
  const idle = db.transaction('a', 'readwrite')
  const store = idle.objectStore('a')
  const done = outcome(idle)
  await ask(db.transaction('b').objectStore('b').get('k'))
  assert.throws(() => store.put(1, 'k'), { name: 'TransactionInactiveError' })
  assert.throws(() => idle.objectStore('a'), { name: 'InvalidStateError' })
  assert.equal(await done, 'complete')
})

test('locks are granted in a later task, and an ifAvailable miss is reported after request() returns', async () => {
  const locks = new FakeLocks()
  const order: string[] = []
  const granted = locks.request('a', () => { order.push('callback') })
  order.push('request returned')
  await granted
  assert.deepEqual(order, ['request returned', 'callback'])

  const holder = locks.request('b', () => new Promise<void>((resolve) => setTimeout(resolve, 5)))
  const missed = locks.request('b', { ifAvailable: true }, (lock) => { order.push(`ifAvailable ${lock}`) })
  order.push('miss returned')
  await Promise.all([holder, missed])
  assert.deepEqual(order.slice(2), ['miss returned', 'ifAvailable null'])
})

// --- a crash takes the whole page with it

test('a crash stops localStorage writes and leaves locks pending, and restart gives back what was persisted and fresh locks', crashTest, async () => {
  const browser = createFakeBrowser({ localStorage: { before: '1' } })
  const { idb, localStorage } = browser
  const db = await open(idb, 'c', 1, (upgrade) => { upgrade.createObjectStore('s') })
  const heldLocks = browser.locks
  const holder = heldLocks.request('lib', () => new Promise(() => {}))
  const waiting = heldLocks.request('lib', () => 'never')
  const settled: string[] = []
  watch(settled, 'holder', holder)
  watch(settled, 'waiting', waiting)
  await settleTasks()

  localStorage.setItem('during', '2')
  idb.crashBeforeCommit(1)
  void put(db, 's', 'x', 'k')
  await idb.whenCrashed()
  localStorage.setItem('after-crash', '3')
  localStorage.removeItem('before')
  watch(settled, 'asked after the crash', heldLocks.request('lib', () => 1))
  await settleTasks()
  assert.deepEqual(settled, [], 'the dead page hears nothing from its locks, not even an abort')
  assert.deepEqual(localStorage.dropped, ['set after-crash', 'remove before'])

  browser.restart()
  assert.notEqual(browser.locks, heldLocks)
  assert.deepEqual(browser.locks.heldNames(), [])
  assert.equal(await browser.locks.request('lib', () => 'free'), 'free')
  assert.deepEqual([...localStorage.data], [['before', '1'], ['during', '2']])
  localStorage.setItem('again', '4')
  assert.equal(localStorage.getItem('again'), '4')
})

test('after a crash-after-commit the page hears nothing, not even an abort', crashTest, async () => {
  const fake = createFakeBrowser().idb
  const { client } = await twoDatabases(fake)
  fake.crashAfterCommit(1)
  const events: string[] = []
  const tx = client.transaction('archive', 'readwrite')
  tx.oncomplete = () => events.push('complete')
  tx.onabort = () => events.push('abort')
  tx.onerror = () => events.push('error')
  tx.objectStore('archive').put('x', 'k')
  await fake.whenCrashed()
  await fake.whenIdle()
  assert.deepEqual(events, [])
  assert.deepEqual(fake.view('client', 'archive').keys(), ['k'])
})

test('crashDropsUnflushed loses commits made since the last strict one', crashTest, async () => {
  const fake = createFakeBrowser().idb
  fake.crashDropsUnflushed = true
  const db = await open(fake, 'd', 1, (upgrade) => { upgrade.createObjectStore('s') })
  const write = async (key: string, durability: IDBTransactionDurability) => {
    const tx = db.transaction('s', 'readwrite', { durability })
    tx.objectStore('s').put(key, key)
    await outcome(tx)
  }
  await write('relaxed-1', 'relaxed')
  await write('strict-1', 'strict')
  await write('relaxed-2', 'relaxed')
  await write('default-1', 'default')
  assert.equal(fake.view('d', 's').size, 4)
  fake.crash()
  assert.deepEqual(fake.view('d', 's').keys(), ['relaxed-1', 'strict-1'])
})

test('restart resets the counters, rules and crash plans, and keeps data and plain knobs', crashTest, async () => {
  const fake = createFakeBrowser().idb
  const { client } = await twoDatabases(fake)
  await put(client, 'archive', 'x', 'k')
  fake.failOn({ op: 'put' })
  fake.failCommit()
  fake.quotaBytes = 1_000_000
  fake.crashAfterCommit(5)
  assert.ok(fake.writeCommits > 0)
  assert.ok(fake.transactions > 0)
  fake.restart()
  assert.equal(fake.writeCommits, 0)
  assert.equal(fake.transactions, 0)
  assert.equal(fake.quotaBytes, 1_000_000)
  const db = await open(fake, 'client', 1)
  assert.equal(await put(db, 'archive', 'y', 'k2'), 'complete')
  assert.deepEqual(fake.view('client', 'archive').keys(), ['k', 'k2'])
})

test('the crash knobs need a fake that owns localStorage and locks', () => {
  const bare = createFakeIdb()
  assert.throws(() => bare.crash(), /createFakeBrowser/)
  assert.throws(() => bare.crashBeforeCommit(1), /createFakeBrowser/)
  assert.throws(() => bare.crashAfterCommit(1), /createFakeBrowser/)
  const browser = createFakeBrowser()
  browser.idb.crashBeforeCommit(1)
  browser.idb.crash()
  assert.equal(browser.idb.crashed, true)
})

test('runUntilCrash returns the value when nothing crashes, and passes a rejection on', crashTest, async () => {
  const fake = createFakeBrowser().idb
  assert.deepEqual(await fake.runUntilCrash(Promise.resolve(7)), { crashed: false, value: 7 })
  await assert.rejects(fake.runUntilCrash(Promise.reject(new Error('boom'))), /boom/)
  fake.crash()
  assert.deepEqual(await fake.runUntilCrash(new Promise(() => {})), { crashed: true })
})

test('localStorage afterWrite can crash the page in the middle of a sequence of writes', crashTest, async () => {
  const browser = createFakeBrowser()
  browser.localStorage.afterWrite = (entry) => { if (entry === 'set a') browser.idb.crash() }
  browser.localStorage.setItem('a', '1')
  browser.localStorage.setItem('b', '2')
  assert.deepEqual([...browser.localStorage.data], [['a', '1']])
  assert.deepEqual(browser.localStorage.dropped, ['set b'])
})

// --- the browser-like timing every app test runs with (scripts/test-setup.mjs)

test('Blob reads and crypto.subtle.digest settle in a later task, so a transaction does not survive them', crashTest, async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 't', 1, (upgrade) => { upgrade.createObjectStore('s') })
  const probe = async (wait: () => Promise<unknown>) => {
    const tx = db.transaction('s', 'readwrite')
    const store = tx.objectStore('s')
    const done = outcome(tx)
    await ask(store.put(1, 'k'))
    await wait()
    let thrown = 'no throw'
    try { store.put(2, 'k2') } catch (error) { thrown = (error as Error).name }
    await done
    return thrown
  }
  assert.equal(await probe(() => new Blob(['x']).text()), 'TransactionInactiveError')
  assert.equal(await probe(() => new Blob(['x']).arrayBuffer()), 'TransactionInactiveError')
  assert.equal(await probe(() => crypto.subtle.digest('SHA-256', new Uint8Array([1]))), 'TransactionInactiveError')
  // Node's own timing, for the rare test that needs it: the Blob read settles within the turn.
  assert.equal(await withNodeAsync(() => probe(() => new Blob(['x']).text())), 'no throw')
  assert.equal(await probe(() => new Blob(['x']).text()), 'TransactionInactiveError', 'withNodeAsync puts the patch back')
})

// --- sizes and estimates

test('Blob sizes count, and File keeps its name and lastModified through the clone', async () => {
  const fake = createFakeIdb()
  const db = await open(fake, 'blobs', 1, (upgrade) => { upgrade.createObjectStore('s') })
  const tx = db.transaction('s', 'readwrite')
  tx.objectStore('s').put(new File(['x'.repeat(500)], 'a.jpg', { type: 'image/jpeg', lastModified: 42 }), 'file')
  await outcome(tx)
  assert.ok(fake.usageBytes() >= 500)
  const read = db.transaction('s')
  const file = await ask(read.objectStore('s').get('file')) as File
  assert.equal(file.name, 'a.jpg')
  assert.equal(file.lastModified, 42)
  assert.equal(file.size, 500)
})

test('deleted bytes stay counted until compact(), the estimate can be frozen, and its quota follows quotaBytes', async () => {
  const { idb, storage } = createFakeBrowser()
  idb.deferReclaim = true
  const db = await open(idb, 'e', 1, (upgrade) => { upgrade.createObjectStore('s') })
  await put(db, 's', 'x'.repeat(1_000), 'k')
  const full = idb.usageBytes()
  const tx = db.transaction('s', 'readwrite')
  tx.objectStore('s').delete('k')
  await outcome(tx)
  assert.equal(idb.view('e', 's').size, 0)
  assert.equal(idb.usageBytes(), full, 'a browser keeps counting the deleted data for a while')
  idb.compact()
  assert.ok(idb.usageBytes() < 100)

  await put(db, 's', 'y'.repeat(1_000), 'k2')
  storage.freeze()
  const frozen = (await storage.estimate()).usage
  await put(db, 's', 'z'.repeat(1_000), 'k3')
  assert.equal((await storage.estimate()).usage, frozen, 'a stale estimate does not move')
  storage.thaw()
  assert.ok((await storage.estimate()).usage > frozen)

  idb.quotaBytes = 123_456
  assert.equal((await storage.estimate()).quota, 123_456)
})

test('whenIdle throws when a handler threw, unless told to allow it', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const tx = client.transaction('archive', 'readwrite')
  tx.objectStore('archive').put('v', 'k').onsuccess = () => { throw new Error('boom') }
  await outcome(tx)
  await assert.rejects(fake.whenIdle(), /escaped an event handler.*boom/)
  await fake.whenIdle({ allowUncaught: true })
})

test('a transaction that called commit() takes no more requests', async () => {
  const fake = createFakeIdb()
  const { client } = await twoDatabases(fake)
  const tx = client.transaction('archive', 'readwrite')
  const store = tx.objectStore('archive')
  store.put('before', 'a')
  tx.commit()
  assert.throws(() => store.put('after', 'b'), { name: 'TransactionInactiveError' })
  assert.throws(() => tx.abort(), { name: 'InvalidStateError' })
  assert.equal(await outcome(tx), 'complete')
  assert.deepEqual(fake.view('client', 'archive').keys(), ['a'])
})
