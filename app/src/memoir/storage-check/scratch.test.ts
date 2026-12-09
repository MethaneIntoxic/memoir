import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { measureLibrary, scratchDatabaseNames, MeasureStopped } from './measure-core.mjs'
import { createFakeIdb } from './fake-scratch-idb.ts'
import {
  cleanScratchDatabases,
  guardScratchIndexedDB,
  isScratchDatabaseName,
  PROTECTED_DATABASES,
  SCRATCH_PREFIX,
  ScratchGuardError,
} from './scratch.ts'
import { isStorageCheckHash, routeForHash, shouldLeaveStorageCheck } from './route.ts'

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

test('main.tsx picks the page from the hash alone: only #storage-check, only on load', () => {
  assert.equal(routeForHash('#storage-check'), 'storage-check')
  assert.equal(routeForHash('#Storage-Check/'), 'storage-check')
  for (const hash of ['', '#', '#new', '#settings', '#m/abc', '#m/abc/edit', '#storage-check/extra']) {
    assert.equal(routeForHash(hash), 'app', hash)
  }
  // On the page, Back or a typed address moves the hash away: leave. A hash that still matches stays.
  assert.equal(shouldLeaveStorageCheck(''), true)
  assert.equal(shouldLeaveStorageCheck('#settings'), true)
  assert.equal(shouldLeaveStorageCheck('#storage-check'), false)
  const main = readFileSync(path.join(here, '..', '..', 'main.tsx'), 'utf8')
  assert.match(main, /routeForHash\(window\.location\.hash\) === 'storage-check'/)
  assert.match(main, /addEventListener\('popstate', leaveIfMoved\)/)
  assert.match(main, /addEventListener\('hashchange', leaveIfMoved\)/)
  assert.doesNotMatch(main, /stopImmediatePropagation/, 'the running app is never reloaded into the page')
  const app = main.slice(main.indexOf('} else {'))
  assert.doesNotMatch(app, /addEventListener/, 'the app branch registers nothing')
})

test('cleanScratchDatabases removes leftovers from a killed tab and leaves the real databases alone', async () => {
  const fake = createFakeIdb()
  for (const name of ['memoir.storage-check.wall', 'memoir.storage-check.old', 'memoir.client', 'memoir.library']) {
    fake.databases.set(name, { stores: new Map(), version: 1 })
  }
  const result = await cleanScratchDatabases(guardScratchIndexedDB(fake))
  assert.deepEqual([...fake.databases.keys()].sort(), ['memoir.client', 'memoir.library'])
  assert.deepEqual({ total: result.total, removed: result.removed, pending: result.pending, failed: result.failed }, { total: 6, removed: 6, pending: 0, failed: 0 })
  assert.equal(result.line, 'scratch databases removed: 6 of 6')
  assert.deepEqual(fake.deleted().filter((n) => !isScratchDatabaseName(n)), [], 'only scratch names were asked to be deleted')
})

test('a delete blocked by another tab is pending, not a failure, and finishes when that tab lets go', async () => {
  const fake = createFakeIdb()
  fake.databases.set('memoir.storage-check.wall', { stores: new Map(), version: 1 })
  fake.blocked.add('memoir.storage-check.wall')
  const result = await cleanScratchDatabases(guardScratchIndexedDB(fake), 40)
  assert.equal(result.removed, 5)
  assert.equal(result.pending, 1)
  assert.equal(result.failed, 0)
  assert.match(result.line, /removed: 5 of 6, 1 still pending/)
  assert.doesNotMatch(result.line, /could not/)
  fake.unblock('memoir.storage-check.wall')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(fake.databases.size, 0, 'the browser finishes the delete once the other tab closes it')
})

test('the page clears leftovers on mount and keeps every button but Stop disabled until that is done', () => {
  const page = readFileSync(path.join(here, 'StorageCheckPage.tsx'), 'utf8')
  assert.match(page, /useEffect\(\(\) => \{[\s\S]*?cleanScratchDatabases\(scratch\)\.then\([\s\S]*?setSection\('cleanup', \[result\.line\]\)[\s\S]*?setReady\(true\)/)
  assert.match(page, /const \[ready, setReady\] = useState\(false\)/)
  assert.match(page, /const locked = busy !== null \|\| !ready/)
  const buttons = page.split('\n').filter((line) => line.includes('<button'))
  assert.equal(buttons.length, 5)
  for (const button of buttons) {
    if (button.includes('>Stop<')) continue
    assert.match(button, /disabled=\{(locked|!ready)\}/, button)
  }
  assert.match(page, /<input type="checkbox"[^\n]*disabled=\{locked\}/)
  assert.match(page, /const \[heavy, setHeavy\] = useState\(false\)/, 'the 160 MiB step is off by default')
  assert.match(page, /add <code>#storage-check<\/code> to the address and reload/)
  assert.match(page, /location\.hash='#storage-check'; location\.reload\(\)/)
  assert.match(page, /one step at a time/)
})

test('main.tsx pulls in only the tiny route module, so the measurement code stays out of the main bundle', () => {
  const main = readFileSync(path.join(here, '..', '..', 'main.tsx'), 'utf8')
  const imports = [...main.matchAll(/^import .* from '(.+storage-check.+)'$/gm)].map((m) => m[1])
  assert.deepEqual(imports.sort(), ['./memoir/storage-check/StorageCheckEntry.tsx', './memoir/storage-check/route.ts'])
  assert.doesNotMatch(readFileSync(path.join(here, 'route.ts'), 'utf8'), /^import /m)
  assert.doesNotMatch(readFileSync(path.join(here, 'StorageCheckEntry.tsx'), 'utf8'), /measure-core|scratch/)
})
