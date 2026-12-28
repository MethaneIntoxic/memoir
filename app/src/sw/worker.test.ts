// The built sw.js, run against a stand-in for the browser's cache and network.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { serviceWorkerSource } from '../../vite-plugin-offline.ts'

const scope = 'https://memoir.example/'
const dist = mkdtempSync(path.join(tmpdir(), 'memoir-sw-'))
after(() => rmSync(dist, { recursive: true, force: true }))
mkdirSync(path.join(dist, 'assets'))
writeFileSync(path.join(dist, 'index.html'), '<script src="./assets/index-a.js"></script>')
writeFileSync(path.join(dist, 'assets/index-a.js'), 'one')

type Served = { status?: number; type?: string; body?: string }
const html = 'text/html'
const site = (): Record<string, Served> => ({
  '/': { type: html, body: '<script src="./assets/index-a.js"></script>' },
  '/assets/index-a.js': { type: 'text/javascript', body: 'one' },
  '/sw.js': { type: 'text/javascript' },
})

function fakeBrowser(source: string, stores = new Map<string, Map<string, Response>>()) {
  const state = { files: site(), offline: false, hang: false, unregistered: false, windows: [] as unknown[], afterKeys: () => {} }
  const listeners: Record<string, (event: unknown) => void> = {}
  const caches = {
    keys: async () => {
      const names = [...stores.keys()]
      state.afterKeys()
      return names
    },
    match: async (url: string, { cacheName }: { cacheName: string }) => stores.get(cacheName)?.get(url)?.clone(),
    delete: async (name: string) => stores.delete(name),
    open: async (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>()
      stores.set(name, store)
      return {
        match: async (url: string) => store.get(url)?.clone(),
        put: async (url: string, response: Response) => { store.set(url, response) },
      }
    },
  }
  const fetch = async (input: string | { url: string }) => {
    if (state.offline) throw new TypeError('offline')
    if (state.hang) return new Promise<Response>(() => {})
    const file = state.files[new URL(typeof input === 'string' ? input : input.url).pathname]
    return new Response(file?.body ?? '', {
      status: file ? file.status ?? 200 : 404,
      headers: { 'content-type': file?.type ?? 'text/plain' },
    })
  }
  const self = {
    registration: { scope, installing: null, unregister: async () => { state.unregistered = true; return true } },
    clients: { matchAll: async () => state.windows, claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener },
  }
  new Function('self', 'caches', 'fetch', source)(self, caches, fetch)

  async function emit(type: 'install' | 'activate') {
    let work: Promise<unknown> = Promise.resolve()
    listeners[type]({ waitUntil: (promise: Promise<unknown>) => { work = promise } })
    await work
  }
  /** What the worker answers with, or null when it leaves the request to the browser. */
  async function request(pathname: string, mode = 'cors') {
    let answer: Promise<Response> | null = null
    const background: Promise<unknown>[] = []
    listeners.fetch({
      request: { url: new URL(pathname, scope).href, method: 'GET', mode },
      respondWith: (response: Promise<Response>) => { answer = response },
      waitUntil: (work: Promise<unknown>) => { background.push(work) },
    })
    const response = answer ? await (answer as Promise<Response>) : null
    if (!state.hang) await Promise.all(background)
    return response ? response.text() : null
  }
  return { state, stores, emit, request }
}

test('after installing, the app loads with no connection and /api is left to the browser', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  await browser.emit('install')
  await browser.emit('activate')
  browser.state.offline = true
  assert.match(await browser.request('/', 'navigate') ?? '', /index-a/)
  assert.equal(await browser.request('/assets/index-a.js'), 'one')
  assert.equal(await browser.request('/api/health'), null)
  const saved = [...browser.stores.values()].flatMap((store) => [...store.keys()])
  assert.equal(saved.some((url) => url.includes('/api')), false)
})

test('a page load takes the network copy when there is one, and the saved one for a server error', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  await browser.emit('install')
  browser.state.files['/'] = { type: html, body: 'a newer page' }
  assert.equal(await browser.request('/', 'navigate'), 'a newer page')
  browser.state.files['/'] = { type: html, body: 'oops', status: 503 }
  assert.match(await browser.request('/', 'navigate') ?? '', /index-a/)
})

test('a slow connection shows the saved page after a short wait', async (t) => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  await browser.emit('install')
  // A network that never answers.
  browser.state.hang = true
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = browser.request('/', 'navigate')
  // Let the worker read its cache and start the wait before the clock is moved.
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(3000)
  assert.match(await page ?? '', /index-a/)
})

test('an install that cannot save every file keeps nothing', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  browser.state.files['/assets/index-a.js'] = { type: html, body: 'the page, served for a missing file' }
  await assert.rejects(browser.emit('install'))
  assert.equal(browser.stores.size, 0)
})

test('an install is refused when the page belongs to another build', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  browser.state.files['/'] = { type: html, body: '<script src="./assets/index-b.js"></script>' }
  await assert.rejects(browser.emit('install'), /index-b/)
  assert.equal(browser.stores.size, 0)
})

for (const [name, served] of [['not found', undefined], ['the page in its place', { type: html, body: '<html>' }]] as const) {
  test(`a rollback to a site with no worker (sw.js ${name}) removes it and its caches`, async () => {
    const browser = fakeBrowser(await serviceWorkerSource(dist))
    await browser.emit('install')
    if (served) browser.state.files['/sw.js'] = served
    else delete browser.state.files['/sw.js']
    await browser.request('/', 'navigate')
    assert.equal(browser.state.unregistered, true)
    assert.equal(browser.stores.size, 0)
  })
}

test('a cache that turns up again after the worker has left is removed too, and no other', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  await browser.emit('install')
  const [name] = browser.stores.keys()
  delete browser.state.files['/sw.js']
  const leaving = browser.request('/', 'navigate')
  while (!browser.state.unregistered) await new Promise((resolve) => setTimeout(resolve, 1))
  browser.stores.set(name!, new Map())
  browser.stores.set('memoir-shell-of-a-build-deployed-since', new Map())
  await leaving
  assert.deepEqual([...browser.stores.keys()], ['memoir-shell-of-a-build-deployed-since'])
})

test('a file asked for while the caches are being deleted does not bring one back, empty', async () => {
  const browser = fakeBrowser(await serviceWorkerSource(dist))
  await browser.emit('install')
  for (const [pathname, mode] of [['/assets/index-a.js', 'cors'], ['/', 'navigate']] as const) {
    browser.state.afterKeys = () => browser.stores.clear()
    await browser.request(pathname, mode)
    assert.deepEqual([...browser.stores.keys()], [], pathname)
    browser.state.afterKeys = () => {}
    await browser.emit('install')
  }
})

test('the kill switch worker removes the caches and itself, and answers nothing', async () => {
  const stores = new Map([['memoir-shell-old', new Map<string, Response>()], ['other', new Map<string, Response>()]])
  const browser = fakeBrowser(await serviceWorkerSource(dist, { off: true }), stores)
  await browser.emit('install')
  await browser.emit('activate')
  assert.equal(browser.state.unregistered, true)
  assert.deepEqual([...stores.keys()], ['other'])
})
