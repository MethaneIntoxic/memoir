// Storage measurements shared by two callers, so the numbers mean the same thing in both:
//   - tools/storage-measure/measure.mjs (headless Chrome on a desktop), and
//   - the hidden in-app page at #storage-check (the device itself, phase 5d of docs/19-storage-that-grows.md).
//
// This is plain browser-safe JavaScript with no imports, no Node APIs and no globals read at import time.
// Everything that touches the browser (IndexedDB, the DOM canvas, navigator) is passed in, so the pure
// parts can be tested in Node. Nothing here knows the names of the app's real databases: callers hand in
// an `indexedDB` object, and the in-app page hands in one that refuses every name but its scratch ones.

export const MIB = 1048576

/** Value sizes the wall probe tries by default, in order. The wall seen in Chrome is 127 MiB (133,169,152 bytes). */
export const WALL_DEFAULT_STEPS_MIB = [8, 16, 32, 64, 96, 120, 128]
/** One more step, past the known wall. It needs the most memory, so a person has to ask for it. */
export const WALL_HEAVY_STEP_MIB = 160
/** Every step the probe knows. */
export const WALL_STEPS_MIB = [...WALL_DEFAULT_STEPS_MIB, WALL_HEAVY_STEP_MIB]

export const wallSteps = (includeHeavy) => (includeHeavy ? WALL_STEPS_MIB : WALL_DEFAULT_STEPS_MIB)

export class MeasureStopped extends Error {
  constructor() {
    super('stopped')
    this.name = 'MeasureStopped'
  }
}

/* ---------- small pure helpers ---------- */

export const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
export const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)]
export const roundMs = (ms) => Math.round(ms * 10) / 10
export const mb = (bytes) => (bytes == null ? 'n/a' : `${(bytes / MIB).toFixed(1)} MB`)

export function describeError(error) {
  if (error && typeof error === 'object') {
    const name = typeof error.name === 'string' && error.name ? error.name : 'Error'
    const message = typeof error.message === 'string' ? error.message : ''
    return message ? `${name}: ${message}` : name
  }
  return String(error)
}

/** The scratch database names for a prefix, so a caller can delete every one of them when it is done. */
export function scratchDatabaseNames(prefix) {
  return [
    `${prefix}.old`, `${prefix}.new`, `${prefix}.form-dataUrl`, `${prefix}.form-bytes`, `${prefix}.form-blob`, `${prefix}.wall`,
    // The listing, estimate() and library checks (5d): stand-ins for `memoir.client` and `memoir.library`, never the real ones.
    `${prefix}.listing`, `${prefix}.estimate`, `${prefix}.client`, `${prefix}.library`,
  ]
}

/* ---------- IndexedDB helpers ---------- */

export function openDatabase(indexedDB, name, upgrade) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => upgrade(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error(`opening ${name} is blocked by another connection`))
  })
}

/** Runs `work(transaction)` in one transaction (durability "strict", like the app) and resolves when it commits. */
export function transaction(db, stores, mode, work) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(stores, mode, { durability: 'strict' })
    let out
    t.oncomplete = () => resolve(out)
    t.onabort = () => reject(t.error ?? new Error('transaction aborted'))
    t.onerror = () => {}
    out = work(t)
  })
}

export const requestResult = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

/**
 * Resolves 'deleted' when the database is gone. A delete that is `blocked` (another tab still has the database
 * open) is not a failure: the request stays queued, and the browser finishes it when that tab lets go. So a block
 * is waited out, and if it lasts to the timeout the answer is 'blocked' (pending), not 'error'. 'error' is only a
 * real failure. Never rejects.
 */
export function deleteDatabase(indexedDB, name, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let settled = false
    let wasBlocked = false
    const done = (result) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
    }
    const timer = setTimeout(() => done(wasBlocked ? 'blocked' : 'timeout'), timeoutMs)
    try {
      const request = indexedDB.deleteDatabase(name)
      request.onsuccess = () => done('deleted')
      request.onerror = () => done('error')
      request.onblocked = () => { wasBlocked = true }
    } catch {
      done('error')
    }
  })
}

export function deleteDatabases(indexedDB, names) {
  return Promise.all(names.map((name) => deleteDatabase(indexedDB, name)))
}

/* ---------- fixtures: photos and memoirs shaped like the app's ---------- */

/** A photo-like JPEG data URL from the browser's own encoder at the app's settings (960 x 720, quality 0.68). */
export function makeJpegDataUrl(document, seed, noise) {
  const canvas = document.createElement('canvas')
  canvas.width = 960
  canvas.height = 720
  const c = canvas.getContext('2d')
  let s = seed * 9301 + 49297
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280)
  const g = c.createLinearGradient(0, 0, 960, 720)
  g.addColorStop(0, 'hsl(' + Math.floor(rnd() * 360) + ',50%,60%)')
  g.addColorStop(1, 'hsl(' + Math.floor(rnd() * 360) + ',50%,30%)')
  c.fillStyle = g
  c.fillRect(0, 0, 960, 720)
  for (let i = 0; i < 140; i++) {
    c.fillStyle = 'hsla(' + Math.floor(rnd() * 360) + ',60%,' + Math.floor(rnd() * 80 + 10) + '%,0.6)'
    c.beginPath()
    c.ellipse(rnd() * 960, rnd() * 720, rnd() * 120 + 5, rnd() * 90 + 5, rnd() * 3, 0, 6.3)
    c.fill()
  }
  const img = c.getImageData(0, 0, 960, 720)
  const d = img.data
  for (let i = 0; i < d.length; i += 4) {
    const n = (rnd() - 0.5) * noise
    d[i] += n
    d[i + 1] += n
    d[i + 2] += n
  }
  c.putImageData(img, 0, 0)
  return canvas.toDataURL('image/jpeg', 0.68)
}

/** A real second copy of a string, not a shared one. */
export const copyString = (s) => JSON.parse(JSON.stringify(s))

const FILLER = 'the light was low and the train ran slow past fields we did not name '

function textRecord(i) {
  const day = new Date(2024, 0, 1 + (i % 700))
  return {
    id: 'm-' + i + '-' + Math.random().toString(16).slice(2, 10),
    createdAt: day.toISOString(), updatedAt: new Date(2024, 0, 1 + (i % 700), 12).toISOString(),
    dayDate: day.toISOString().slice(0, 10),
    title: 'A day number ' + i, summary: FILLER.repeat(4).trim(), quote: FILLER.repeat(2).trim(),
    tone: 'diary', theme: 'soft-archive', notes: FILLER.repeat(3).trim(), musicCue: 'quiet piano',
    feeling: 'good', people: ['Sam', 'Mum'], places: ['Lisbon'], ownWords: FILLER.repeat(2).trim(),
    diagnostics: { backend: 'workers-ai', model: 'llama', reason: 'ok', generatedAt: new Date().toISOString() },
  }
}

/** One memoir with `photos` photos, taken from `pool` (data URL strings). */
export function buildMemoir(i, pool, photos) {
  const m = textRecord(i)
  m.assets = []
  m.sections = []
  for (let k = 0; k < photos; k++) {
    const id = m.id + '-a' + k
    m.assets.push({ id, name: 'IMG_' + k + '.jpg', width: 960, height: 720, dataUrl: copyString(pool[(i * 7 + k) % pool.length]) })
    m.sections.push({ id: m.id + '-s' + k, assetId: id, caption: 'Caption ' + k + ' on the way', body: 'The light was low. '.repeat(30) })
  }
  return m
}

/** The memoir record in the proposed layout: photos replaced by their sizes. */
export const slimMemoir = (m) => ({ ...m, assets: m.assets.map(({ dataUrl, ...a }) => ({ ...a, bytes: dataUrl.length })) })

/** The per-photo records in the proposed layout. */
export const assetRows = (m) => m.assets.map((a) => ({ id: a.id, memoirId: m.id, kind: 'photo', encoding: 'data-url', dataUrl: a.dataUrl }))

/* ---------- the library measurement (what measure.mjs always did) ---------- */

/**
 * env: { indexedDB, document, storage (navigator.storage), performance, prefix, userAgent, heap(), sleep(ms),
 *        shouldStop?(), onProgress?(text) }
 * options: { n, photos, noise, poolSize? }
 * Writes only to the databases named by scratchDatabaseNames(env.prefix) and deletes them before returning,
 * on success and on failure.
 */
export async function measureLibrary(env, options) {
  const { indexedDB, document, storage, performance } = env
  const { n: N, photos: PHOTOS, noise: NOISE, poolSize = 24 } = options
  const names = scratchDatabaseNames(env.prefix)
  const [oldName, newName] = names
  const formName = (form) => `${env.prefix}.form-${form}`
  const heap = env.heap ?? (() => null)
  const sleep = env.sleep ?? ((t) => new Promise((resolve) => setTimeout(resolve, t)))
  const progress = (text) => env.onProgress?.(text)
  const check = () => { if (env.shouldStop?.()) throw new MeasureStopped() }
  const ms = (t0) => roundMs(performance.now() - t0)
  const usage = async () => (await storage.estimate()).usage
  const open = (name, upgrade) => openDatabase(indexedDB, name, upgrade)
  const tx = transaction
  const req = requestResult
  const openDbs = []
  const track = (db) => { openDbs.push(db); return db }

  const out = { n: N, photos: PHOTOS, ua: env.userAgent }
  try {
    progress('making photos')
    const pool = []
    for (let i = 0; i < poolSize; i++) {
      pool.push(makeJpegDataUrl(document, i + 1, NOISE))
      if (i % 4 === 3) { await sleep(0); check() }
    }
    out.photoDataUrlBytesAvg = Math.round(pool.reduce((a, s) => a + s.length, 0) / pool.length)
    out.photoDataUrlBytesMin = Math.min(...pool.map((s) => s.length))
    out.photoDataUrlBytesMax = Math.max(...pool.map((s) => s.length))

    progress(`building ${N} memoirs`)
    const h0 = heap()
    const memoirs = []
    for (let i = 0; i < N; i++) {
      memoirs.push(buildMemoir(i, pool, PHOTOS))
      if (i % 50 === 0) { await sleep(0); check() }
    }
    const h1 = heap()
    // A garbage collection between the two readings can make the difference negative: that is not a measurement.
    out.heapAfterBuildBytes = h1 === null || h0 === null || h1 < h0 ? null : h1 - h0

    // ---- today: one record holding everything ----
    progress('today: one record')
    const archive = { version: 3, updatedAt: new Date().toISOString(), memoirs }
    let t0 = performance.now()
    try { out.stringifyBytes = JSON.stringify(archive).length; out.stringifyMs = ms(t0) } catch (e) { out.stringifyError = describeError(e) }
    check()
    t0 = performance.now()
    try { structuredClone(archive); out.cloneMs = ms(t0) } catch (e) { out.cloneError = describeError(e) }
    check()

    const u0 = await usage()
    const oldDb = track(await open(oldName, (db) => db.createObjectStore('archive')))
    const putOld = []
    const runs = N >= 1000 ? 2 : 3
    try {
      for (let r = 0; r < runs; r++) {
        t0 = performance.now()
        await tx(oldDb, 'archive', 'readwrite', (t) => t.objectStore('archive').put({ ...archive, updatedAt: new Date().toISOString() }, 'memoir.archive'))
        putOld.push(ms(t0))
        check()
      }
      out.oldSaveMs = median(putOld)
      out.oldSaveRuns = putOld
      t0 = performance.now()
      const got = await tx(oldDb, 'archive', 'readonly', (t) => req(t.objectStore('archive').get('memoir.archive')))
      out.oldLoadMs = ms(t0)
      void got
      await sleep(500)
      out.oldDiskBytes = (await usage()) - u0
    } catch (e) {
      if (e instanceof MeasureStopped) throw e
      out.oldError = describeError(e)
    }
    oldDb.close()
    await deleteDatabase(indexedDB, oldName)

    // ---- proposed: text records + one record per photo ----
    progress('proposed: a record per memoir and per photo')
    const u1 = await usage()
    const newDb = track(await open(newName, (db) => {
      const m = db.createObjectStore('memoirs', { keyPath: 'id' })
      m.createIndex('byUpdatedAt', 'updatedAt')
      m.createIndex('byDay', 'dayDate')
      db.createObjectStore('assets', { keyPath: 'id' }).createIndex('byMemoir', 'memoirId')
    }))
    t0 = performance.now()
    for (let i = 0; i < memoirs.length; i += 25) {
      const batch = memoirs.slice(i, i + 25)
      await tx(newDb, ['memoirs', 'assets'], 'readwrite', (t) => {
        for (const m of batch) {
          t.objectStore('memoirs').put(slimMemoir(m))
          for (const a of assetRows(m)) t.objectStore('assets').put(a)
        }
      })
      check()
    }
    out.newWriteAllMs = ms(t0)
    await sleep(500)
    out.newDiskBytes = (await usage()) - u1
    const edit = [], newOne = [], list = [], openOne = []
    for (let r = 0; r < 20; r++) {
      const m = slimMemoir(memoirs[(r * 37) % N])
      m.title = 'Edited ' + r
      m.updatedAt = new Date().toISOString()
      t0 = performance.now()
      await tx(newDb, 'memoirs', 'readwrite', (t) => t.objectStore('memoirs').put(m))
      edit.push(ms(t0))
    }
    check()
    for (let r = 0; r < 8; r++) {
      const m = buildMemoir(N + r, pool, PHOTOS)
      t0 = performance.now()
      await tx(newDb, ['memoirs', 'assets'], 'readwrite', (t) => {
        t.objectStore('memoirs').put(slimMemoir(m))
        for (const a of assetRows(m)) t.objectStore('assets').put(a)
      })
      newOne.push(ms(t0))
    }
    check()
    for (let r = 0; r < 5; r++) {
      t0 = performance.now()
      const rows = await tx(newDb, 'memoirs', 'readonly', (t) => req(t.objectStore('memoirs').getAll()))
      list.push(ms(t0))
      out.listRows = rows.length
    }
    for (let r = 0; r < 10; r++) {
      const id = memoirs[(r * 53) % N].id
      t0 = performance.now()
      await tx(newDb, ['memoirs', 'assets'], 'readonly', (t) => Promise.all([req(t.objectStore('memoirs').get(id)), req(t.objectStore('assets').index('byMemoir').getAll(id))]))
      openOne.push(ms(t0))
    }
    check()
    out.newEditSaveMs = { median: median(edit), p95: p95(edit) }
    out.newSaveWithPhotosMs = { median: median(newOne), p95: p95(newOne) }
    out.newListAllMs = median(list)
    out.newOpenOneMs = { median: median(openOne), p95: p95(openOne) }
    out.newMemoirRecordBytesAvg = Math.round(JSON.stringify(slimMemoir(memoirs[0])).length)
    newDb.close()
    await deleteDatabase(indexedDB, newName)

    // ---- photo storage forms: data-URL string, bytes, Blob (all photos of one memoir in one transaction) ----
    progress('photo storage forms')
    const rawBytes = (s) => Uint8Array.from(atob(s.slice(s.indexOf(',') + 1)), (c) => c.charCodeAt(0))
    const sample = pool.slice(0, PHOTOS).map(copyString)
    const forms = {}
    for (const form of ['dataUrl', 'bytes', 'blob']) {
      const db = track(await open(formName(form), (d) => d.createObjectStore('a', { keyPath: 'id' })))
      const times = []
      for (let r = 0; r < 6; r++) {
        const rows = sample.map((s, k) => ({ id: form + r + '-' + k, v: form === 'dataUrl' ? s : form === 'bytes' ? rawBytes(s).buffer : new Blob([rawBytes(s)], { type: 'image/jpeg' }) }))
        t0 = performance.now()
        await tx(db, 'a', 'readwrite', (t) => { for (const row of rows) t.objectStore('a').put(row) })
        times.push(ms(t0))
      }
      forms[form] = median(times)
      db.close()
      await deleteDatabase(indexedDB, formName(form))
      check()
    }
    out.photosPutMsByForm = forms

    const est = await storage.estimate()
    out.quotaBytes = est.quota
    return out
  } finally {
    for (const db of openDbs) { try { db.close() } catch { /* already closed */ } }
    await deleteDatabases(indexedDB, names)
  }
}

/** The result of measureLibrary as plain-text lines (what measure.mjs prints). */
export function formatLibraryResult(r, photos) {
  const lines = [`== ${r.n} memoirs x ${photos} photos ==`]
  if (r.error) {
    lines.push(`FAILED: ${r.error}`)
    return lines
  }
  const kb = (b) => (b / 1024).toFixed(0)
  lines.push(`photo data URL: avg ${kb(r.photoDataUrlBytesAvg)} KB (min ${kb(r.photoDataUrlBytesMin)}, max ${kb(r.photoDataUrlBytesMax)})`)
  lines.push(`today  library as JSON: ${r.stringifyBytes ? mb(r.stringifyBytes) : r.stringifyError}  stringify ${r.stringifyMs ?? 'n/a'} ms  structuredClone ${r.cloneMs ?? r.cloneError} ms`)
  lines.push(`today  every save (IndexedDB put of the whole record): ${r.oldSaveMs ?? r.oldError} ms   load: ${r.oldLoadMs ?? 'n/a'} ms   on disk: ${mb(r.oldDiskBytes)}   JS heap for the library: ${mb(r.heapAfterBuildBytes)}`)
  lines.push(`new    write everything once: ${r.newWriteAllMs} ms   on disk: ${mb(r.newDiskBytes)}   one memoir record: ${(r.newMemoirRecordBytesAvg / 1024).toFixed(1)} KB`)
  lines.push(`new    edit save (text only): median ${r.newEditSaveMs.median} ms, p95 ${r.newEditSaveMs.p95} ms   save with ${photos} new photos: median ${r.newSaveWithPhotosMs.median} ms`)
  lines.push(`new    list all (${r.listRows} text records): ${r.newListAllMs} ms   open one memoir with photos: median ${r.newOpenOneMs.median} ms, p95 ${r.newOpenOneMs.p95} ms`)
  lines.push(`photo forms, ${photos} photos in one transaction (ms): ${JSON.stringify(r.photosPutMsByForm)}   quota ${mb(r.quotaBytes)}`)
  return lines
}

/* ---------- the IndexedDB value-size wall ---------- */

/**
 * Grows one value stepwise and reports the first size that fails.
 *   attempt(bytes)  allocates, writes and frees one value of that size; it throws if anything fails.
 *   shouldStop()    checked before each step (the Stop button).
 *   onStep(step)    called before ("starting") and after ("done") each step.
 * One step at a time: `attempt` must have freed its value before it returns or throws.
 * Stops at the first failure, because larger sizes would only repeat it.
 */
export async function runValueSizeProbe({ stepsMib = WALL_STEPS_MIB, attempt, shouldStop = () => false, onStep = () => {}, now = () => Date.now(), sleep = () => Promise.resolve() }) {
  const steps = []
  let stopped = false
  for (const mib of stepsMib) {
    if (shouldStop()) { stopped = true; break }
    const bytes = mib * MIB
    onStep({ mib, bytes, phase: 'starting' })
    const t0 = now()
    let step
    try {
      await attempt(bytes)
      step = { mib, bytes, ok: true, ms: now() - t0 }
    } catch (error) {
      step = { mib, bytes, ok: false, ms: now() - t0, error: describeError(error) }
    }
    steps.push(step)
    onStep({ ...step, phase: 'done' })
    if (!step.ok) break
    await sleep()
  }
  const lastOk = [...steps].reverse().find((s) => s.ok)
  const firstFail = steps.find((s) => !s.ok)
  return {
    steps,
    stopped,
    lastOkMib: lastOk ? lastOk.mib : null,
    firstFailMib: firstFail ? firstFail.mib : null,
    verdict: wallVerdict(steps, stopped, stepsMib),
  }
}

function wallVerdict(steps, stopped, stepsMib) {
  const lastOk = [...steps].reverse().find((s) => s.ok)
  const fail = steps.find((s) => !s.ok)
  if (fail && lastOk) return `wall: ${lastOk.mib} MiB saved, ${fail.mib} MiB failed (the limit is between them)`
  if (fail) return `wall: the smallest size tried (${fail.mib} MiB) already failed`
  if (stopped) return lastOk ? `stopped: ${lastOk.mib} MiB was the largest saved before stopping` : 'stopped before the first step'
  return `no wall found up to ${stepsMib[stepsMib.length - 1]} MiB`
}

/**
 * The `attempt` for runValueSizeProbe on a real IndexedDB, in one scratch database.
 * `kind` is what one value is made of: 'string' is an ASCII string, one byte a character, which is what the app's record is made of (a
 * library is mostly photo data URLs) and so the shape the 127 MiB wall of docs/19 2.1 was measured on; 'bytes' is a typed array of the same
 * size, for comparison (an engine may store it differently).
 * Returns { attempt, finish }. `finish()` closes the database and deletes it; call it when done.
 */
export function createValueAttempt(indexedDB, databaseName, kind = 'string') {
  let db = null
  return {
    async attempt(bytes) {
      if (!db) db = await openDatabase(indexedDB, databaseName, (d) => d.createObjectStore('wall'))
      let value
      try {
        value = kind === 'bytes' ? new Uint8Array(bytes) : 'A'.repeat(bytes)
      } catch (error) {
        throw new Error(`could not allocate ${bytes} bytes (${describeError(error)})`)
      }
      try {
        await transaction(db, 'wall', 'readwrite', (t) => { t.objectStore('wall').put(value, 'probe') })
      } finally {
        value = null // free it before the next, larger value is allocated
      }
      // Free the disk too. A failure to clean up is not a failure of the size that just worked.
      try { await transaction(db, 'wall', 'readwrite', (t) => { t.objectStore('wall').clear() }) } catch { /* ignore */ }
    },
    async finish() {
      try { db?.close() } catch { /* already closed */ }
      db = null
      return deleteDatabase(indexedDB, databaseName)
    },
  }
}

/* ---------- navigator.locks ---------- */

const withTimeout = (promise, ms, label) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)
    promise.then((v) => { clearTimeout(timer); resolve(v) }, (e) => { clearTimeout(timer); reject(e) })
  })

/**
 * Does `navigator.locks` exist, and does it behave as the migration lease (docs/19, 4c) needs?
 * Uses one lock name of its own and holds nothing when it returns.
 * Returns { present, works, checks: [{ name, ok, detail }], error? }.
 */
export async function checkLocks(nav, { name = 'memoir.storage-check.probe', timeoutMs = 3000, settleMs = 50 } = {}) {
  const locks = nav && nav.locks
  if (!locks || typeof locks.request !== 'function') {
    return { present: false, works: false, checks: [{ name: 'navigator.locks', ok: false, detail: 'absent' }] }
  }
  const checks = []
  const record = (checkName, ok, detail = '') => checks.push({ name: checkName, ok, detail })
  const settle = () => new Promise((resolve) => setTimeout(resolve, settleMs))
  let releaseA = () => {}
  let releaseC = () => {}
  try {
    // Exclusive: a second ifAvailable request is refused while the first is held, shared too.
    await withTimeout(locks.request(name, { mode: 'exclusive' }, async (lock) => {
      record('exclusive lock granted', !!lock && lock.name === name, lock ? `${lock.mode}` : 'null')
      const second = await locks.request(name, { ifAvailable: true }, (l) => l)
      record('second request refused while held (ifAvailable)', second === null, second === null ? '' : 'it was granted')
      const shared = await locks.request(name, { mode: 'shared', ifAvailable: true }, (l) => l)
      record('shared request refused while exclusive is held', shared === null, shared === null ? '' : 'it was granted')
    }), timeoutMs, 'exclusive lock')

    const again = await withTimeout(locks.request(name, { ifAvailable: true }, (l) => !!l), timeoutMs, 're-acquire')
    record('granted again after release', again === true)

    // Queue: a waiting request runs only after the holder lets go.
    let startedA = () => {}
    const aStarted = new Promise((resolve) => { startedA = resolve })
    const heldA = new Promise((resolve) => { releaseA = resolve })
    const aDone = locks.request(name, async () => { startedA(); await heldA })
    await withTimeout(aStarted, timeoutMs, 'first holder')
    let bRan = false
    const bDone = locks.request(name, async () => { bRan = true })
    await settle()
    const ranWhileHeld = bRan
    releaseA()
    await withTimeout(Promise.all([aDone, bDone]), timeoutMs, 'queued request')
    record('queued request waits for the holder, then runs', !ranWhileHeld && bRan, ranWhileHeld ? 'it ran while the lock was held' : '')

    // Abort: the app passes an AbortSignal, so a waiting request must be cancellable.
    let startedC = () => {}
    const cStarted = new Promise((resolve) => { startedC = resolve })
    const heldC = new Promise((resolve) => { releaseC = resolve })
    const cDone = locks.request(name, async () => { startedC(); await heldC })
    await withTimeout(cStarted, timeoutMs, 'second holder')
    const controller = new AbortController()
    const waiting = locks.request(name, { signal: controller.signal }, async () => 'ran')
    controller.abort()
    let abortName = 'no error'
    try { await withTimeout(waiting, timeoutMs, 'aborted request') } catch (error) { abortName = error && error.name ? error.name : String(error) }
    releaseC()
    await withTimeout(cDone, timeoutMs, 'second holder release')
    record('a waiting request can be aborted with a signal', abortName === 'AbortError', `rejected with ${abortName}`)

    if (typeof locks.query === 'function') {
      const state = await withTimeout(locks.query(), timeoutMs, 'query')
      const held = Array.isArray(state && state.held) ? state.held.length : 'n/a'
      const waitingCount = Array.isArray(state && state.pending) ? state.pending.length : 'n/a'
      record('locks.query()', true, `held ${held}, pending ${waitingCount}`)
    } else {
      record('locks.query()', true, 'not available (optional)')
    }
  } catch (error) {
    releaseA() // never leave the probe lock held
    releaseC()
    record('locks check', false, describeError(error))
    return { present: true, works: false, checks, error: describeError(error) }
  }
  return { present: true, works: checks.every((c) => c.ok), checks }
}

export function formatLocksResult(r) {
  if (!r.present) return ['navigator.locks: ABSENT (the migration lease would use its fallback path)']
  const lines = [`navigator.locks: present, ${r.works ? 'WORKS' : 'DOES NOT BEHAVE AS EXPECTED'}`]
  for (const c of r.checks) lines.push(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`)
  return lines
}

/* ---------- navigator.storage ---------- */

/** estimate() and persisted(), each caught on its own. Never calls persist(), which can prompt. */
export async function readStorageReport(storage) {
  const out = { estimateAvailable: false, persistedAvailable: false }
  if (!storage) return out
  if (typeof storage.estimate === 'function') {
    out.estimateAvailable = true
    try {
      const e = await storage.estimate()
      out.usage = e.usage ?? null
      out.quota = e.quota ?? null
      if (typeof e.usage === 'number' && typeof e.quota === 'number' && e.quota > 0) {
        out.free = Math.max(0, e.quota - e.usage)
        out.percentUsed = (e.usage / e.quota) * 100
      }
      if (e.usageDetails) out.usageDetails = e.usageDetails
    } catch (error) {
      out.estimateError = describeError(error)
    }
  }
  if (typeof storage.persisted === 'function') {
    out.persistedAvailable = true
    try { out.persisted = await storage.persisted() } catch (error) { out.persistedError = describeError(error) }
  }
  return out
}

export function formatStorageReport(r) {
  const lines = []
  if (!r.estimateAvailable) lines.push('storage.estimate(): not available')
  else if (r.estimateError) lines.push(`storage.estimate(): failed (${r.estimateError})`)
  else {
    lines.push(`storage.estimate(): usage ${mb(r.usage)}, quota ${mb(r.quota)}${r.free != null ? `, free ${mb(r.free)}, used ${r.percentUsed.toFixed(2)}%` : ''}`)
    if (r.usageDetails) lines.push(`  usageDetails: ${JSON.stringify(r.usageDetails)}`)
  }
  if (!r.persistedAvailable) lines.push('storage.persisted(): not available')
  else if (r.persistedError) lines.push(`storage.persisted(): failed (${r.persistedError})`)
  else lines.push(`storage.persisted(): ${r.persisted}`)
  return lines
}

export function formatWallResult(r) {
  const lines = []
  for (const s of r.steps) lines.push(`  ${String(s.mib).padStart(4)} MiB  ${s.ok ? 'saved' : 'FAILED'}  ${Math.round(s.ms)} ms${s.ok ? '' : `  ${s.error}`}`)
  lines.push(r.verdict)
  return lines
}

/* ---------- the quick checks ---------- */

/** The line printed for a check that cannot run outside a secure context. */
export const notSecureLine = (what) => `${what}: unavailable: not a secure context (use https or localhost)`

/**
 * The locks and storage checks as report lines. Outside a secure context the browser hides both APIs, so say
 * why instead of printing "absent" and "not available", which would read as a missing feature.
 */
export async function runQuickChecks({ nav, secure }) {
  if (!secure) {
    return { locks: [notSecureLine('navigator.locks')], storage: [notSecureLine('storage.estimate() and storage.persisted()')] }
  }
  const locks = formatLocksResult(await checkLocks(nav))
  const storage = formatStorageReport(await readStorageReport(nav && nav.storage))
  return { locks, storage }
}

/* ---------- the whole report ---------- */

/** sections: [{ title, lines }] in display order. Empty sections are left out. */
export function formatReport(header, sections) {
  const out = [...header]
  for (const section of sections) {
    if (!section.lines || section.lines.length === 0) continue
    out.push('', `--- ${section.title} ---`, ...section.lines)
  }
  return out.join('\n')
}
