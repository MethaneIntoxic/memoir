// Runs the structural cases in idb-conformance-cases.ts against the in-house fake and `fake-indexeddb`.
//  - The in-house fake must match what real Chrome did: the observations are committed in
//    idb-conformance.chrome.golden.json, written by `node scripts/idb-conformance-chrome.mjs --write-golden`
//    (docs/19, 5.1: "Anything the in-house fake does differently from Chrome is a bug in the fake").
//  - `fake-indexeddb` is compared with the in-house fake, case by case, except where it is known to differ
//    from Chrome (listed below with the reason).
// The Chrome leg itself needs a browser and so is not part of `npm test`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { IDBFactory as LibraryFactory, IDBKeyRange as LibraryKeyRange } from 'fake-indexeddb'
import { createFakeIdb, createFakeNavigator } from './fake-idb.ts'
import { conformanceCases, expectedOfFake, type ConformanceCase, type ConformanceEnv } from './idb-conformance-cases.ts'

const golden = JSON.parse(readFileSync(new URL('./idb-conformance.chrome.golden.json', import.meta.url), 'utf8')) as Record<string, unknown>

/** Cases where `fake-indexeddb` is known to differ from Chrome, so it is not held to the in-house fake's result. */
const libraryDiffers: Record<string, string> = {
  // fake-indexeddb schedules everything on its own queue, so a transaction survives a wait on any other task.
  // Chrome (and the in-house fake) make it inactive. Code that passes against fake-indexeddb can still fail in Chrome.
  'a transaction stays usable through microtasks and not through other tasks': 'fake-indexeddb is more lenient than Chrome',
  // fake-indexeddb keeps a transaction without requests alive for the whole task, where Chrome treats it as finished.
  'a transaction made after another one is gone once the earlier one answers': 'fake-indexeddb is more lenient than Chrome',
  // fake-indexeddb has no quota, so the case has nothing to observe there.
  'a write over the quota aborts the transaction at commit and changes nothing': 'fake-indexeddb has no quota',
  // fake-indexeddb hands a File back as a plain Blob, losing its name and lastModified.
  'Blob and File values keep their size, type, name and contents': 'fake-indexeddb loses File',
}

// Blob reads settle in a later task here as in Chrome because scripts/test-setup.mjs installs
// installBrowserLikeAsync() for every app test. crypto.subtle.digest() is deliberately stricter than Chrome:
// see knownChromeLeniency in idb-conformance-cases.ts, which expectedOfFake() applies to the golden file.

function inHouse(): ConformanceEnv {
  const fake = createFakeIdb()
  return {
    indexedDB: fake.indexedDB,
    IDBKeyRange: fake.IDBKeyRange,
    navigator: createFakeNavigator() as ConformanceEnv['navigator'],
    setQuota: async (bytes) => { fake.quotaBytes = bytes },
  }
}

function library(): ConformanceEnv {
  return { indexedDB: new LibraryFactory(), IDBKeyRange: LibraryKeyRange as unknown as typeof IDBKeyRange, navigator: createFakeNavigator() as ConformanceEnv['navigator'] }
}

async function observe(make: () => ConformanceEnv, run: ConformanceCase['run']) {
  try {
    return JSON.parse(JSON.stringify(await run(make()))) as unknown
  } catch (error) {
    return { thrown: String(error) }
  }
}

function threw(observation: unknown): boolean {
  return typeof observation === 'object' && observation !== null && 'thrown' in observation
}

test('the golden file has exactly the cases that exist', () => {
  assert.deepEqual(Object.keys(golden).sort(), conformanceCases.map(({ name }) => name).sort(), 'regenerate it with: node scripts/idb-conformance-chrome.mjs --write-golden')
})

for (const { name, run, expectsThrow } of conformanceCases) {
  test(`conformance: ${name}`, async () => {
    const ours = await observe(inHouse, run)
    assert.equal(threw(ours), expectsThrow === true, `the case ${expectsThrow ? 'should have' : 'must not have'} thrown: ${JSON.stringify(ours)}`)
    assert.deepEqual(ours, expectedOfFake(name, golden[name]), 'the in-house fake differs from Chrome (beyond the known leniency)')

    if (name in libraryDiffers) return
    const other = await observe(library, run)
    assert.equal(threw(other), expectsThrow === true, `fake-indexeddb threw: ${JSON.stringify(other)}`)
    assert.deepEqual(other, ours, 'fake-indexeddb differs from the in-house fake')
  })
}
