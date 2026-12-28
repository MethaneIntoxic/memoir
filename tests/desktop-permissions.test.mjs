import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const { allowPermission } = createRequire(import.meta.url)('../desktop/permissions.cjs')

const appUrl = 'file:///C:/Memoir/resources/app/dist/index.html'
const ask = (patch) => allowPermission({ permission: 'media', mediaTypes: ['audio'], isMainFrame: true, pageUrl: `${appUrl}#/editor`, appUrl, ...patch })

test('the desktop app lets its own page use the microphone, and nothing else use it or a camera', () => {
  assert.equal(ask({}), true)
  assert.equal(ask({ pageUrl: 'http://127.0.0.1:5173/x', appUrl: 'http://127.0.0.1:5173/' }), true)
  assert.equal(ask({ mediaTypes: ['video'] }), false)
  assert.equal(ask({ mediaTypes: ['audio', 'video'] }), false)
  assert.equal(ask({ mediaTypes: [] }), false)
  assert.equal(ask({ mediaTypes: undefined }), false)
  assert.equal(ask({ isMainFrame: false }), false)
  assert.equal(ask({ pageUrl: 'https://example.com/' }), false)
  assert.equal(ask({ pageUrl: 'file:///C:/Downloads/page.html' }), false)
  assert.equal(ask({ pageUrl: '' }), false)
  // Permissions other than media behave as before.
  assert.equal(allowPermission({ permission: 'clipboard-sanitized-write' }), true)
})

test('the window guards its session and the packaged app carries the guard', () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')
  assert.match(read('../desktop/main.cjs'), /guardPermissions\(window\.webContents\.session, window, /)
  assert.match(read('../desktop/electron-builder.config.cjs'), /'permissions\.cjs'/)
})
