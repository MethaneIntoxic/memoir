// The cleanup the app does after a launch for what a killed storage-check left behind (leftovers.ts): it removes the listed scratch
// databases and nothing else, never opens a database, never guesses a name, and leaves a running check alone.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createFakeBrowser } from '../../test-support/fake-idb.ts'
import { LIBRARY_DB_NAME } from '../library-store.ts'
import { OLD_LAYOUT } from '../storage.ts'
import { PAGE_LOCK_NAME, removeScratchLeftovers, scheduleScratchLeftovers } from './leftovers.ts'
import { holdPageLock } from './scratch-env.ts'

const REAL = [OLD_LAYOUT.databaseName, LIBRARY_DB_NAME]

type Call = { op: string; name?: string }

function page(options: { databases?: boolean; extra?: string[]; failListing?: boolean } = {}) {
  const browser = createFakeBrowser({ locks: true })
  for (const name of [...REAL, 'memoir.storage-check.wall', 'memoir.storage-check.library', 'memoir.storage-check', ...(options.extra ?? [])]) {
    browser.idb.defineDatabase({ name, version: 1, stores: [{ name: 'x' }] })
  }
  const calls: Call[] = []
  const real = browser.idb.indexedDB
  const factory = {
    open: (name: string, version?: number) => { calls.push({ op: 'open', name }); return version === undefined ? real.open(name) : real.open(name, version) },
    deleteDatabase: (name: string) => { calls.push({ op: 'deleteDatabase', name }); return real.deleteDatabase(name) },
    cmp: real.cmp.bind(real),
    ...(options.databases === false ? {} : { databases: () => { calls.push({ op: 'databases' }); return options.failListing ? Promise.reject(new Error('no listing')) : real.databases() } }),
  } as unknown as IDBFactory
  const names = () => browser.idb.snapshot().databases.map((db) => db.name).sort()
  return { browser, factory, calls, names }
}

test('it deletes the listed scratch databases and leaves every other database alone, the real two included', async () => {
  // A name that only looks like a scratch one is not one.
  const p = page({ extra: ['memoir.storage-checkpoint', 'other.app', 'memoir.storage-check.has space'] })
  const asked = await removeScratchLeftovers({ indexedDB: p.factory, locks: p.browser.navigator.locks as never })
  assert.equal(asked, 3)
  assert.deepEqual(p.names(), [...REAL, 'memoir.storage-checkpoint', 'memoir.storage-check.has space', 'other.app'].sort())
  assert.deepEqual(p.calls.filter((c) => c.op === 'deleteDatabase').map((c) => c.name).sort(), ['memoir.storage-check', 'memoir.storage-check.library', 'memoir.storage-check.wall'])
  assert.deepEqual(p.calls.filter((c) => c.op === 'open'), [], 'it never opens a database')
})

test('it refuses a real name even if the listing and the guard were wrong about it', async () => {
  // A listing that names the real databases as if they were leftovers: the guard drops them before anything is deleted.
  const p = page()
  const lying = { ...p.factory, databases: async () => [{ name: OLD_LAYOUT.databaseName, version: 1 }, { name: LIBRARY_DB_NAME, version: 1 }, { name: 'memoir.storage-check.wall', version: 1 }] } as unknown as IDBFactory
  const asked = await removeScratchLeftovers({ indexedDB: lying })
  assert.equal(asked, 1)
  assert.deepEqual(p.calls.filter((c) => c.op === 'deleteDatabase').map((c) => c.name), ['memoir.storage-check.wall'])
  assert.ok(p.names().includes(OLD_LAYOUT.databaseName) && p.names().includes(LIBRARY_DB_NAME))
})

test('where the browser has no databases() it does nothing at all: no open, no delete, no guess', async () => {
  const p = page({ databases: false })
  const asked = await removeScratchLeftovers({ indexedDB: p.factory, locks: p.browser.navigator.locks as never })
  assert.equal(asked, 0)
  assert.deepEqual(p.calls, [])
  assert.equal(p.names().length, 5)
})

test('a listing that fails, or no IndexedDB at all, is nothing: it returns and never throws', async () => {
  const p = page({ failListing: true })
  assert.equal(await removeScratchLeftovers({ indexedDB: p.factory }), 0)
  assert.equal(await removeScratchLeftovers({ indexedDB: null }), 0)
  assert.equal(await removeScratchLeftovers({}), 0)
  assert.deepEqual(p.calls.filter((c) => c.op === 'deleteDatabase'), [])
})

test('while a storage-check page is open, in this tab or another, it leaves the scratch databases alone', async () => {
  const p = page()
  const locks = p.browser.navigator.locks as never
  const letGo = holdPageLock(locks)
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(await removeScratchLeftovers({ indexedDB: p.factory, locks }), 0)
  assert.deepEqual(p.calls.filter((c) => c.op === 'deleteDatabase'), [])
  letGo()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(await removeScratchLeftovers({ indexedDB: p.factory, locks }), 3)
  assert.equal(PAGE_LOCK_NAME, 'memoir.storage-check.page-open')
})

test('it holds the page lock until the databases are gone, so a check that opens meanwhile does not get it in between', async () => {
  const p = page()
  const order: string[] = []
  const locks = {
    request: async (_name: string, _options: unknown, callback: (lock: unknown) => unknown) => {
      const result = await callback({})
      order.push(`released with ${p.names().filter((name) => !REAL.includes(name)).length} left`)
      return result
    },
  }
  assert.equal(await removeScratchLeftovers({ indexedDB: p.factory, locks }), 3)
  assert.deepEqual(order, ['released with 0 left'])
})

test('it is scheduled for later, in an idle callback, and does nothing at launch', async () => {
  const p = page()
  const timers: Array<{ run: () => void; ms: number }> = []
  const idle: Array<() => void> = []
  scheduleScratchLeftovers(
    { indexedDB: p.factory, setTimeout: (run, ms) => { timers.push({ run, ms }) }, requestIdleCallback: (run) => { idle.push(run) } },
    { locks: p.browser.navigator.locks as never },
  )
  assert.deepEqual(p.calls, [], 'nothing at launch')
  assert.equal(timers.length, 1)
  assert.ok(timers[0].ms >= 5000, `${timers[0].ms} ms`)
  timers[0].run()
  assert.deepEqual(p.calls, [], 'a timer is not enough: it waits for the browser to be idle')
  assert.equal(idle.length, 1)
  idle[0]()
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(p.names(), [...REAL].sort())
})

test('a browser that throws on its globals costs nothing', () => {
  const timers: Array<() => void> = []
  const hostile = { get indexedDB(): never { throw new Error('denied') }, setTimeout: (run: () => void) => { timers.push(run) } }
  scheduleScratchLeftovers(hostile, {})
  assert.doesNotThrow(() => timers[0]())
})
