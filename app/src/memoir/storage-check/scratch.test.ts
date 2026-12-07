import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { measureLibrary, scratchDatabaseNames, MeasureStopped } from './measure-core.mjs'
import { createFakeIdb } from './fake-scratch-idb.ts'
import {
  guardScratchIndexedDB,
  isScratchDatabaseName,
  isStorageCheckHash,
  PROTECTED_DATABASES,
  SCRATCH_PREFIX,
  ScratchGuardError,
} from './scratch.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

test('only scratch names are allowed, and the real databases never are', () => {
  assert.equal(SCRATCH_PREFIX, 'memoir.storage-check')
  for (const ok of ['memoir.storage-check', 'memoir.storage-check.wall', 'memoir.storage-check.form-dataUrl']) {
    assert.equal(isScratchDatabaseName(ok), true, ok)
  }
  for (const bad of ['memoir.client', 'memoir.library', 'memoir.storage-checkX', 'memoir.storage-check.', 'memoir.storage-check/../memoir.client', 'memoir', '', 'bench.old', null, undefined, 3]) {
    assert.equal(isScratchDatabaseName(bad), false, String(bad))
  }
  assert.deepEqual([...PROTECTED_DATABASES], ['memoir.client', 'memoir.library'])
})

test('every scratch name measure-core uses is one the guard allows', () => {
  for (const name of scratchDatabaseNames(SCRATCH_PREFIX)) assert.equal(isScratchDatabaseName(name), true, name)
})

test('the guard refuses to open or delete memoir.client and memoir.library before the browser is asked', () => {
  const fake = createFakeIdb()
  const guarded = guardScratchIndexedDB(fake)
  for (const name of PROTECTED_DATABASES) {
    assert.throws(() => guarded.open(name), ScratchGuardError)
    assert.throws(() => guarded.open(name, 3), ScratchGuardError)
    assert.throws(() => guarded.deleteDatabase(name), ScratchGuardError)
  }
  assert.deepEqual(fake.log, [], 'the real factory was never called')
  guarded.open('memoir.storage-check.wall', 1)
  guarded.deleteDatabase('memoir.storage-check.wall')
  assert.deepEqual(fake.log, ['open:memoir.storage-check.wall', 'delete:memoir.storage-check.wall'])
})

test('the page address is #storage-check and nothing else', () => {
  assert.equal(isStorageCheckHash('#storage-check'), true)
  assert.equal(isStorageCheckHash('#Storage-Check/'), true)
  for (const hash of ['', '#', '#settings', '#new', '#storage-check/x', '#m/storage-check', '#storage-checks']) {
    assert.equal(isStorageCheckHash(hash), false, hash)
  }
})

/** A browser document that can make the photos measureLibrary asks for. */
function fakeDocument(): Document {
  const context = {
    createLinearGradient: () => ({ addColorStop() {} }),
    fillRect() {}, beginPath() {}, ellipse() {}, fill() {}, putImageData() {},
    getImageData: () => ({ data: new Uint8ClampedArray(960 * 720 * 4) }),
    fillStyle: '',
  }
  return { createElement: () => ({ width: 0, height: 0, getContext: () => context, toDataURL: () => 'data:image/jpeg;base64,' + 'QUJD'.repeat(200) }) } as unknown as Document
}

function libraryEnv(indexedDB: ReturnType<typeof createFakeIdb>, extra: object = {}) {
  return {
    indexedDB: guardScratchIndexedDB(indexedDB),
    document: fakeDocument(),
    storage: { estimate: async () => ({ usage: 1, quota: 2 }) },
    performance,
    prefix: SCRATCH_PREFIX,
    sleep: async () => {},
    ...extra,
  }
}

test('measureLibrary opens only scratch databases and leaves none behind', async () => {
  const fake = createFakeIdb()
  const result = await measureLibrary(libraryEnv(fake), { n: 3, photos: 2, noise: 20, poolSize: 2 })
  assert.equal(result.listRows, 3 + 8, 'it really ran the measurements against the fake')
  const opened = new Set(fake.opened())
  assert.ok(opened.size >= 5)
  for (const name of opened) assert.equal(isScratchDatabaseName(name), true, name)
  for (const name of PROTECTED_DATABASES) assert.equal(opened.has(name), false)
  assert.equal(fake.databases.size, 0, 'every scratch database was deleted')
})

test('measureLibrary deletes its scratch databases when a measurement fails or is stopped', async () => {
  const failing = createFakeIdb()
  failing.failEveryPut = true
  await assert.rejects(measureLibrary(libraryEnv(failing), { n: 2, photos: 1, noise: 20, poolSize: 1 }), /put failed/)
  assert.equal(failing.databases.size, 0)

  const stopped = createFakeIdb()
  let calls = 0
  await assert.rejects(
    measureLibrary(libraryEnv(stopped, { shouldStop: () => ++calls > 4 }), { n: 3, photos: 1, noise: 20, poolSize: 1 }),
    MeasureStopped,
  )
  assert.equal(stopped.databases.size, 0)
  for (const name of stopped.opened()) assert.equal(isScratchDatabaseName(name), true, name)
})

test('measureLibrary cannot be pointed at a real database, even by mistake', async () => {
  for (const prefix of ['memoir.client', 'memoir.library']) {
    const fake = createFakeIdb()
    await assert.rejects(measureLibrary(libraryEnv(fake, { prefix }), { n: 1, photos: 1, noise: 20, poolSize: 1 }), ScratchGuardError)
    assert.deepEqual(fake.log, [], `${prefix} was never opened or deleted`)
  }
})

test('the storage-check source never names or imports the real storage', () => {
  const files = readdirSync(here).filter((f) => !f.endsWith('.test.ts') && /\.(ts|tsx|mjs|mts)$/.test(f))
  assert.ok(files.includes('StorageCheckPage.tsx') && files.includes('measure-core.mjs'))
  for (const file of files) {
    const source = readFileSync(path.join(here, file), 'utf8')
    if (file !== 'scratch.ts') {
      assert.doesNotMatch(source, /memoir\.client|memoir\.library/, `${file} names a real database`)
    }
    assert.doesNotMatch(source, /from ['"]\.\.\/(storage|backup|library|document)/, `${file} imports real storage code`)
    assert.doesNotMatch(source, /from ['"]\.\.\/\.\.\/App/, `${file} imports the app`)
  }
  const page = readFileSync(path.join(here, 'StorageCheckPage.tsx'), 'utf8')
  const core = readFileSync(path.join(here, 'measure-core.mjs'), 'utf8')
  assert.match(page, /guardScratchIndexedDB\(window\.indexedDB\)/)
  const uses = page.split('\n').filter((line) => /indexedDB/.test(line) && !/^\s*(\/\/|\*)/.test(line))
  assert.deepEqual(uses.map((line) => line.trim()), ['const [scratch] = useState(() => guardScratchIndexedDB(window.indexedDB))', 'indexedDB: scratch,'], 'the page uses IndexedDB only through the guard')
  assert.doesNotMatch(core, /globalThis\.indexedDB|window\.indexedDB|[^.\w]indexedDB\s*=/, 'the core takes IndexedDB as an argument')
})

test('the page is its own chunk, loaded only for #storage-check', () => {
  const main = readFileSync(path.join(here, '..', '..', 'main.tsx'), 'utf8')
  const entry = readFileSync(path.join(here, 'StorageCheckEntry.tsx'), 'utf8')
  assert.match(entry, /lazy\(\(\) => import\('\.\/StorageCheckPage\.tsx'\)\)/)
  assert.doesNotMatch(entry + main, /^import .*StorageCheckPage/m, 'no static import of the page')
  // Nothing else in the app mentions it: no link, no menu entry.
  const src = path.join(here, '..', '..')
  for (const file of readdirSync(src, { recursive: true }).map(String)) {
    const full = path.join(src, file)
    if (!/\.(ts|tsx)$/.test(file) || full.startsWith(here) || file === 'main.tsx') continue
    assert.doesNotMatch(readFileSync(full, 'utf8'), /storage-check/i, `${file} mentions the hidden page`)
  }
})
