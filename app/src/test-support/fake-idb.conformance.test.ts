// Runs the structural cases in idb-conformance-cases.ts against the in-house fake and `fake-indexeddb`
// and requires identical observations (docs/19, 5.1). The Chrome leg is scripts/idb-conformance-chrome.mjs,
// which needs a browser and so is not part of `npm test`.
import assert from 'node:assert/strict'
import test from 'node:test'
import { IDBFactory as LibraryFactory, IDBKeyRange as LibraryKeyRange } from 'fake-indexeddb'
import { createFakeIdb } from './fake-idb.ts'
import { conformanceCases, type ConformanceEnv } from './idb-conformance-cases.ts'

const implementations: Array<{ name: string; make: () => ConformanceEnv }> = [
  {
    name: 'in-house fake',
    make: () => {
      const fake = createFakeIdb()
      return { indexedDB: fake.indexedDB, IDBKeyRange: fake.IDBKeyRange }
    },
  },
  {
    name: 'fake-indexeddb',
    make: () => ({ indexedDB: new LibraryFactory(), IDBKeyRange: LibraryKeyRange as unknown as typeof IDBKeyRange }),
  },
]

async function observe(make: () => ConformanceEnv, run: (env: ConformanceEnv) => Promise<unknown>) {
  try {
    return JSON.parse(JSON.stringify(await run(make()))) as unknown
  } catch (error) {
    return { thrown: String(error) }
  }
}

for (const { name, run } of conformanceCases) {
  test(`conformance: ${name}`, async () => {
    const [ours, library] = await Promise.all(implementations.map((implementation) => observe(implementation.make, run)))
    assert.deepEqual(ours, library)
  })
}
