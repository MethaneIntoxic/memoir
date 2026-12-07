#!/usr/bin/env node
// Measures what the Memoir library costs to store and save, today and in the per-memoir layout
// proposed in docs/19-storage-that-grows.md. It touches no real data. The measurements are in
// app/src/memoir/storage-check/measure-core.mjs, which the in-app page at #storage-check also runs.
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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatLibraryResult } from '../../app/src/memoir/storage-check/measure-core.mjs'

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

// The measurements themselves live in the app's shared module, which the in-app page at #storage-check
// (phase 5d) runs on the device. This script serves that same file to the headless browser.
const CORE_URL = new URL('../../app/src/memoir/storage-check/measure-core.mjs', import.meta.url)
const CORE_SOURCE = readFileSync(CORE_URL, 'utf8')

const PAGE = String.raw`<!doctype html><meta charset=utf-8><body><script type=module>
import { measureLibrary, describeError } from '/core.mjs'
const q = new URLSearchParams(location.search)
const N = Number(q.get('n')), PHOTOS = Number(q.get('photos')), NOISE = Number(q.get('noise'))
const env = {
  indexedDB, document, storage: navigator.storage, performance, prefix: 'bench', userAgent: navigator.userAgent,
  heap: () => (performance.memory ? performance.memory.usedJSHeapSize : null),
}
measureLibrary(env, { n: N, photos: PHOTOS, noise: NOISE }).then(
  (r) => fetch('/result', { method: 'POST', body: JSON.stringify(r) }),
  (e) => fetch('/result', { method: 'POST', body: JSON.stringify({ n: N, error: String((e && e.stack) || describeError(e)) }) }),
)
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
      if (request.url === '/core.mjs') {
        response.setHeader('content-type', 'text/javascript')
        response.end(CORE_SOURCE)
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
  for (const r of results) {
    console.log('')
    console.log(formatLibraryResult(r, photos).join('\n'))
  }
}
