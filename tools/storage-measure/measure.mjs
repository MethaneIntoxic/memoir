#!/usr/bin/env node
// Measures what the Memoir library costs to store and save, today and in the per-memoir layout
// proposed in docs/19-storage-that-grows.md. Nothing here touches app code or real data.
//
//   node tools/storage-measure/measure.mjs                 # 50, 365 and 1000 memoirs, 10 photos each
//   node tools/storage-measure/measure.mjs --sizes 50,365  # other sizes
//   node tools/storage-measure/measure.mjs --photos 4      # photos per memoir
//   node tools/storage-measure/measure.mjs --chrome /path  # browser to use (default: google-chrome)
//   node tools/storage-measure/measure.mjs --json          # machine-readable output
//   node tools/storage-measure/measure.mjs --noise 20     # photo grain: higher means bigger JPEGs (20 is about 100 KB)
//
// It serves one small page on 127.0.0.1, opens it in headless Chrome with a throw-away profile, and
// runs the numbers against real IndexedDB (durability "strict", like the app). Photos are made with
// the browser's own JPEG encoder at the app's settings (960 px longest side, quality 0.68), so sizes
// are realistic for photo-like content. Real photos vary, so scale the photo numbers linearly.
// Each size runs in its own browser so one that runs out of memory is reported, not fatal.

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? args[at + 1] : fallback
}
const sizes = String(flag('sizes', '50,365,1000')).split(',').map(Number)
const photos = Number(flag('photos', 10))
const noise = Number(flag('noise', 20))
const chrome = flag('chrome', 'google-chrome')
const asJson = args.includes('--json')

const PAGE = String.raw`<!doctype html><meta charset=utf-8><body><script>
const q = new URLSearchParams(location.search)
const N = Number(q.get('n')), PHOTOS = Number(q.get('photos')), NOISE = Number(q.get('noise'))
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const p95 = (xs) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.ceil(xs.length * 0.95) - 1)]
const ms = (t0) => Math.round((performance.now() - t0) * 10) / 10
const heap = () => performance.memory ? performance.memory.usedJSHeapSize : null
const sleep = (t) => new Promise((r) => setTimeout(r, t))

function jpeg(seed) {
  const canvas = document.createElement('canvas')
  canvas.width = 960; canvas.height = 720
  const c = canvas.getContext('2d')
  let s = seed * 9301 + 49297
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280)
  const g = c.createLinearGradient(0, 0, 960, 720)
  g.addColorStop(0, 'hsl(' + Math.floor(rnd() * 360) + ',50%,60%)'); g.addColorStop(1, 'hsl(' + Math.floor(rnd() * 360) + ',50%,30%)')
  c.fillStyle = g; c.fillRect(0, 0, 960, 720)
  for (let i = 0; i < 140; i++) {
    c.fillStyle = 'hsla(' + Math.floor(rnd() * 360) + ',60%,' + Math.floor(rnd() * 80 + 10) + '%,0.6)'
    c.beginPath(); c.ellipse(rnd() * 960, rnd() * 720, rnd() * 120 + 5, rnd() * 90 + 5, rnd() * 3, 0, 6.3); c.fill()
  }
  const img = c.getImageData(0, 0, 960, 720), d = img.data
  for (let i = 0; i < d.length; i += 4) { const n = (rnd() - 0.5) * NOISE; d[i] += n; d[i + 1] += n; d[i + 2] += n }
  c.putImageData(img, 0, 0)
  return canvas.toDataURL('image/jpeg', 0.68)
}
const copy = (s) => JSON.parse(JSON.stringify(s)) // a real second copy, not a shared string

const filler = 'the light was low and the train ran slow past fields we did not name '
function text(i) {
  return {
    id: 'm-' + i + '-' + Math.random().toString(16).slice(2, 10),
    createdAt: new Date(2024, 0, 1 + (i % 700)).toISOString(), updatedAt: new Date(2024, 0, 1 + (i % 700), 12).toISOString(),
    dayDate: new Date(2024, 0, 1 + (i % 700)).toISOString().slice(0, 10),
    title: 'A day number ' + i, summary: filler.repeat(4).trim(), quote: filler.repeat(2).trim(),
    tone: 'diary', theme: 'soft-archive', notes: filler.repeat(3).trim(), musicCue: 'quiet piano',
    feeling: 'good', people: ['Sam', 'Mum'], places: ['Lisbon'], ownWords: filler.repeat(2).trim(),
    diagnostics: { backend: 'workers-ai', model: 'llama', reason: 'ok', generatedAt: new Date().toISOString() },
  }
}
function build(i, pool) {
  const m = text(i); m.assets = []; m.sections = []
  for (let k = 0; k < PHOTOS; k++) {
    const id = m.id + '-a' + k
    m.assets.push({ id, name: 'IMG_' + k + '.jpg', width: 960, height: 720, dataUrl: copy(pool[(i * 7 + k) % pool.length]) })
    m.sections.push({ id: m.id + '-s' + k, assetId: id, caption: 'Caption ' + k + ' on the way', body: 'The light was low. '.repeat(30) })
  }
  return m
}

function open(name, upgrade) {
  return new Promise((res, rej) => {
    const r = indexedDB.open(name, 1)
    r.onupgradeneeded = () => upgrade(r.result)
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
  })
}
function tx(db, stores, mode, work) {
  return new Promise((res, rej) => {
    const t = db.transaction(stores, mode, { durability: 'strict' })
    let out
    t.oncomplete = () => res(out); t.onabort = () => rej(t.error); t.onerror = () => {}
    out = work(t)
  })
}
const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
const usage = async () => (await navigator.storage.estimate()).usage

async function main() {
  const out = { n: N, photos: PHOTOS, ua: navigator.userAgent }
  const pool = Array.from({ length: 24 }, (_, i) => jpeg(i + 1))
  out.photoDataUrlBytesAvg = Math.round(pool.reduce((a, s) => a + s.length, 0) / pool.length)
  out.photoDataUrlBytesMin = Math.min(...pool.map((s) => s.length)); out.photoDataUrlBytesMax = Math.max(...pool.map((s) => s.length))

  const h0 = heap()
  const memoirs = []
  for (let i = 0; i < N; i++) { memoirs.push(build(i, pool)); if (i % 50 === 0) await sleep(0) }
  out.heapAfterBuildBytes = heap() === null ? null : heap() - h0

  // ---- today: one record holding everything ----
  const archive = { version: 3, updatedAt: new Date().toISOString(), memoirs }
  let t0 = performance.now()
  try { out.stringifyBytes = JSON.stringify(archive).length; out.stringifyMs = ms(t0) } catch (e) { out.stringifyError = String(e.message || e) }
  t0 = performance.now(); try { structuredClone(archive); out.cloneMs = ms(t0) } catch (e) { out.cloneError = String(e.message || e) }

  const u0 = await usage()
  const oldDb = await open('bench-old', (db) => db.createObjectStore('archive'))
  const putOld = []
  const runs = N >= 1000 ? 2 : 3
  try {
    for (let r = 0; r < runs; r++) {
      t0 = performance.now()
      await tx(oldDb, 'archive', 'readwrite', (t) => t.objectStore('archive').put({ ...archive, updatedAt: new Date().toISOString() }, 'memoir.archive'))
      putOld.push(ms(t0))
    }
    out.oldSaveMs = median(putOld); out.oldSaveRuns = putOld
    t0 = performance.now()
    const got = await tx(oldDb, 'archive', 'readonly', (t) => req(t.objectStore('archive').get('memoir.archive')))
    out.oldLoadMs = ms(t0); void got
    await sleep(500)
    out.oldDiskBytes = (await usage()) - u0
  } catch (e) { out.oldError = String(e.name + ': ' + (e.message || e)) }
  oldDb.close()

  // ---- proposed: text records + one record per photo ----
  const u1 = await usage()
  const newDb = await open('bench-new', (db) => {
    const m = db.createObjectStore('memoirs', { keyPath: 'id' })
    m.createIndex('byUpdatedAt', 'updatedAt'); m.createIndex('byDay', 'dayDate')
    db.createObjectStore('assets', { keyPath: 'id' }).createIndex('byMemoir', 'memoirId')
  })
  const slim = (m) => ({ ...m, assets: m.assets.map(({ dataUrl, ...a }) => ({ ...a, bytes: dataUrl.length })) })
  const assetRows = (m) => m.assets.map((a) => ({ id: a.id, memoirId: m.id, kind: 'photo', encoding: 'data-url', dataUrl: a.dataUrl }))
  t0 = performance.now()
  for (let i = 0; i < memoirs.length; i += 25) {
    const batch = memoirs.slice(i, i + 25)
    await tx(newDb, ['memoirs', 'assets'], 'readwrite', (t) => {
      for (const m of batch) { t.objectStore('memoirs').put(slim(m)); for (const a of assetRows(m)) t.objectStore('assets').put(a) }
    })
  }
  out.newWriteAllMs = ms(t0)
  await sleep(500)
  out.newDiskBytes = (await usage()) - u1
  const edit = [], newOne = [], list = [], openOne = []
  for (let r = 0; r < 20; r++) {
    const m = slim(memoirs[(r * 37) % N]); m.title = 'Edited ' + r; m.updatedAt = new Date().toISOString()
    t0 = performance.now()
    await tx(newDb, 'memoirs', 'readwrite', (t) => t.objectStore('memoirs').put(m))
    edit.push(ms(t0))
  }
  for (let r = 0; r < 8; r++) {
    const m = build(N + r, pool)
    t0 = performance.now()
    await tx(newDb, ['memoirs', 'assets'], 'readwrite', (t) => { t.objectStore('memoirs').put(slim(m)); for (const a of assetRows(m)) t.objectStore('assets').put(a) })
    newOne.push(ms(t0))
  }
  for (let r = 0; r < 5; r++) {
    t0 = performance.now()
    const rows = await tx(newDb, 'memoirs', 'readonly', (t) => req(t.objectStore('memoirs').getAll()))
    list.push(ms(t0)); out.listRows = rows.length
  }
  for (let r = 0; r < 10; r++) {
    const id = memoirs[(r * 53) % N].id
    t0 = performance.now()
    await tx(newDb, ['memoirs', 'assets'], 'readonly', (t) => Promise.all([req(t.objectStore('memoirs').get(id)), req(t.objectStore('assets').index('byMemoir').getAll(id))]))
    openOne.push(ms(t0))
  }
  out.newEditSaveMs = { median: median(edit), p95: p95(edit) }
  out.newSaveWithPhotosMs = { median: median(newOne), p95: p95(newOne) }
  out.newListAllMs = median(list)
  out.newOpenOneMs = { median: median(openOne), p95: p95(openOne) }
  out.newMemoirRecordBytesAvg = Math.round(JSON.stringify(slim(memoirs[0])).length)
  newDb.close()

  // ---- photo storage forms: data-URL string, bytes, Blob (all photos of one memoir in one transaction) ----
  const rawBytes = (s) => Uint8Array.from(atob(s.slice(s.indexOf(',') + 1)), (c) => c.charCodeAt(0))
  const sample = pool.slice(0, PHOTOS).map(copy)
  const forms = {}
  for (const form of ['dataUrl', 'bytes', 'blob']) {
    const db = await open('bench-form-' + form, (d) => d.createObjectStore('a', { keyPath: 'id' }))
    const times = []
    for (let r = 0; r < 6; r++) {
      const rows = sample.map((s, k) => ({ id: form + r + '-' + k, v: form === 'dataUrl' ? s : form === 'bytes' ? rawBytes(s).buffer : new Blob([rawBytes(s)], { type: 'image/jpeg' }) }))
      t0 = performance.now()
      await tx(db, 'a', 'readwrite', (t) => { for (const row of rows) t.objectStore('a').put(row) })
      times.push(ms(t0))
    }
    forms[form] = median(times); db.close()
  }
  out.photosPutMsByForm = forms

  const est = await navigator.storage.estimate()
  out.quotaBytes = est.quota
  for (const n of ['bench-old', 'bench-new', 'bench-form-dataUrl', 'bench-form-bytes', 'bench-form-blob']) indexedDB.deleteDatabase(n)
  return out
}
main().then((r) => fetch('/result', { method: 'POST', body: JSON.stringify(r) }), (e) => fetch('/result', { method: 'POST', body: JSON.stringify({ n: N, error: String((e && e.stack) || e) }) }))
</script>`

function runBrowser(n) {
  return new Promise((resolve) => {
    const profile = mkdtempSync(join(tmpdir(), 'memoir-measure-'))
    let child
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      child?.kill('SIGKILL')
      server.close()
      setTimeout(() => rmSync(profile, { recursive: true, force: true }), 500)
      resolve(value)
    }
    const server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/result') {
        let body = ''
        request.on('data', (chunk) => { body += chunk })
        request.on('end', () => { response.end('ok'); finish(JSON.parse(body)) })
        return
      }
      response.setHeader('content-type', 'text/html')
      response.end(PAGE)
    })
    const timer = setTimeout(() => finish({ n, error: 'timed out after 20 minutes' }), 20 * 60_000)
    server.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}/?n=${n}&photos=${photos}&noise=${noise}`
      child = spawn(chrome, [
        '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${profile}`,
        '--enable-precise-memory-info', '--js-flags=--max-old-space-size=12000', url,
      ], { stdio: 'ignore' })
      child.on('error', () => finish({ n, error: `could not start ${chrome}` }))
      child.on('exit', () => setTimeout(() => finish({ n, error: 'the browser exited before it reported (probably out of memory)' }), 1500))
    })
  })
}

const results = []
for (const n of sizes) {
  console.error(`measuring ${n} memoirs x ${photos} photos ...`)
  results.push(await runBrowser(n))
}

if (asJson) {
  console.log(JSON.stringify(results, null, 2))
} else {
  const mb = (b) => (b == null ? 'n/a' : `${(b / 1048576).toFixed(1)} MB`)
  for (const r of results) {
    console.log(`\n== ${r.n} memoirs x ${photos} photos ==`)
    if (r.error) { console.log('FAILED:', r.error); continue }
    console.log(`photo data URL: avg ${(r.photoDataUrlBytesAvg / 1024).toFixed(0)} KB (min ${(r.photoDataUrlBytesMin / 1024).toFixed(0)}, max ${(r.photoDataUrlBytesMax / 1024).toFixed(0)})`)
    console.log(`today  library as JSON: ${r.stringifyBytes ? mb(r.stringifyBytes) : r.stringifyError}  stringify ${r.stringifyMs ?? 'n/a'} ms  structuredClone ${r.cloneMs ?? r.cloneError} ms`)
    console.log(`today  every save (IndexedDB put of the whole record): ${r.oldSaveMs ?? r.oldError} ms   load: ${r.oldLoadMs ?? 'n/a'} ms   on disk: ${mb(r.oldDiskBytes)}   JS heap for the library: ${mb(r.heapAfterBuildBytes)}`)
    console.log(`new    write everything once: ${r.newWriteAllMs} ms   on disk: ${mb(r.newDiskBytes)}   one memoir record: ${(r.newMemoirRecordBytesAvg / 1024).toFixed(1)} KB`)
    console.log(`new    edit save (text only): median ${r.newEditSaveMs.median} ms, p95 ${r.newEditSaveMs.p95} ms   save with ${photos} new photos: median ${r.newSaveWithPhotosMs.median} ms`)
    console.log(`new    list all (${r.listRows} text records): ${r.newListAllMs} ms   open one memoir with photos: median ${r.newOpenOneMs.median} ms, p95 ${r.newOpenOneMs.p95} ms`)
    console.log(`photo forms, ${photos} photos in one transaction (ms):`, JSON.stringify(r.photosPutMsByForm), `  quota ${mb(r.quotaBytes)}`)
  }
}
