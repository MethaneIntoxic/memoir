import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { OFFLINE_WRITING_NOTE, offlineWritingNote } from '../memoir/ui/useOnline.ts'
import { SHELL_FILES, precacheList } from './precache.ts'
import { shouldRegister } from './register.ts'
import { cachesToDelete, mayStore, newestCache, routeRequest, workerIsGone } from './routing.ts'

const scope = 'https://memoir.example/'
const precached = ['manifest.webmanifest', 'assets/index-a.js']
const route = (path: string, mode = 'cors', method = 'GET') =>
  routeRequest({ method, mode, url: new URL(path, scope).href }, scope, precached)

test('the writing service, writes, other sites and the worker itself are left alone', () => {
  assert.equal(route('api/health'), 'bypass')
  assert.equal(route('api/usage', 'navigate'), 'bypass')
  assert.equal(route('api'), 'bypass')
  assert.equal(route('', 'navigate', 'POST'), 'bypass')
  assert.equal(route('assets/index-a.js', 'cors', 'HEAD'), 'bypass')
  assert.equal(route('https://other.example/assets/index-a.js'), 'bypass')
  assert.equal(route('sw.js'), 'bypass')
  assert.equal(route('unknown.json'), 'bypass')
})

test('the app page, hashed files and shell files each have their own route', () => {
  assert.equal(route('', 'navigate'), 'page')
  assert.equal(route('index.html', 'navigate'), 'page')
  assert.equal(route('?from=shortcut', 'navigate'), 'page')
  assert.equal(route('anywhere/else', 'navigate'), 'page')
  assert.equal(route('og-card.png', 'navigate'), 'bypass')
  assert.equal(route('assets/index-a.js'), 'asset')
  // A file of an earlier build is not in this build's list, and may still be saved.
  assert.equal(route('assets/SettingsScreen-old.js'), 'asset')
  assert.equal(route('manifest.webmanifest'), 'shell')
})

test('errors, redirects to nowhere and the page served for a missing file are never saved', () => {
  assert.equal(mayStore('assets/a.js', { status: 200, type: 'basic' }, 'text/javascript'), true)
  assert.equal(mayStore('./', { status: 200, type: 'basic' }, 'text/html; charset=utf-8'), true)
  assert.equal(mayStore('assets/a.js', { status: 200, type: 'basic' }, 'text/html'), false)
  assert.equal(mayStore('assets/a.js', { status: 404, type: 'basic' }, 'text/javascript'), false)
  assert.equal(mayStore('assets/a.js', { status: 206, type: 'basic' }, 'text/javascript'), false)
  assert.equal(mayStore('./', { status: 0, type: 'opaqueredirect' }, 'text/html'), false)
})

test('only a missing sw.js, or the page in its place, means the worker is gone', () => {
  assert.equal(workerIsGone(404, 'text/plain'), true)
  assert.equal(workerIsGone(200, 'text/html; charset=utf-8'), true)
  assert.equal(workerIsGone(200, 'text/javascript'), false)
  assert.equal(workerIsGone(500, 'text/html'), false)
  assert.equal(workerIsGone(304, null), false)
})

test('the newest complete cache gives the saved page', () => {
  assert.equal(newestCache([{ name: 'b', savedAt: 5 }, { name: 'a', savedAt: 9 }, { name: 'c', savedAt: null }]), 'a')
  assert.equal(newestCache([{ name: 'c', savedAt: null }]), null)
})

test('old caches go; while a window is open the build before stays', () => {
  const caches = [
    { name: 'memoir-shell-1', savedAt: 1 },
    { name: 'memoir-shell-2', savedAt: 2 },
    { name: 'memoir-shell-3', savedAt: 3 },
    { name: 'memoir-shell-4', savedAt: 4 },
    { name: 'memoir-shell-half', savedAt: null },
    { name: 'someone-else', savedAt: null },
  ]
  const run = (windowsOpen: boolean, installing = false) =>
    cachesToDelete(caches, 'memoir-shell-3', { windowsOpen, installing })
  assert.deepEqual(run(false), ['memoir-shell-1', 'memoir-shell-2', 'memoir-shell-half'])
  assert.deepEqual(run(true), ['memoir-shell-1', 'memoir-shell-half'])
  assert.deepEqual(run(false, true), ['memoir-shell-1', 'memoir-shell-2'])
})

test('the saved files are everything under assets and the shell files, nothing else', () => {
  const built = [
    'index.html', 'sw.js', '_headers', 'og-card.png', 'icons.svg', 'icons/memoir-icon-1024.png',
    'assets/index-a.js', 'assets/index-a.js.map', 'assets/Settings-b.js', 'assets/archivo-c.woff2', ...SHELL_FILES,
  ]
  assert.deepEqual(precacheList(built), ['assets/Settings-b.js', 'assets/archivo-c.woff2', 'assets/index-a.js', ...SHELL_FILES].sort())
})

test('every icon the manifest names is saved, and the manifest can be installed', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../public/manifest.webmanifest', import.meta.url), 'utf8'))
  for (const key of ['name', 'short_name', 'id', 'start_url', 'scope']) assert.ok(manifest[key], key)
  assert.equal(manifest.display, 'standalone')
  assert.ok(manifest.icons.some((icon: { purpose?: string }) => icon.purpose === 'maskable'))
  assert.equal(manifest.shortcuts[0].url, './#/new')
  for (const icon of manifest.icons) assert.ok(SHELL_FILES.includes(icon.src), icon.src)
})

test('the worker is registered only for the built website over a safe address', () => {
  const web = { built: true, platform: 'web', protocol: 'https:', hostname: 'memoir.example', supported: true }
  assert.equal(shouldRegister(web), true)
  assert.equal(shouldRegister({ ...web, protocol: 'http:', hostname: 'localhost' }), true)
  assert.equal(shouldRegister({ ...web, protocol: 'http:' }), false)
  assert.equal(shouldRegister({ ...web, built: false }), false)
  assert.equal(shouldRegister({ ...web, supported: false }), false)
  for (const platform of ['desktop', 'android', 'ios']) assert.equal(shouldRegister({ ...web, platform }), false)
})

test('the offline note is for the hosted website only', () => {
  const hosted = { platform: 'web', packagedDesktop: false, runtime: 'cloudflare-workers-ai', apiBase: '/api' }
  assert.equal(offlineWritingNote(false, hosted), OFFLINE_WRITING_NOTE)
  assert.equal(offlineWritingNote(false, { ...hosted, runtime: '' }), OFFLINE_WRITING_NOTE)
  assert.equal(offlineWritingNote(true, hosted), null)
  assert.equal(offlineWritingNote(false, { ...hosted, runtime: 'local-http' }), null)
  assert.equal(offlineWritingNote(false, { ...hosted, apiBase: 'http://127.0.0.1:8787/api' }), null)
  assert.equal(offlineWritingNote(false, { ...hosted, platform: 'android' }), null)
  assert.equal(offlineWritingNote(false, { ...hosted, packagedDesktop: true }), null)
})
