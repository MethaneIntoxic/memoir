import assert from 'node:assert/strict'
import test from 'node:test'
import { describePrivacyNote, type PrivacyNoteInput } from './privacy.ts'

const base: PrivacyNoteInput = {
  runtime: '',
  platform: 'web',
  packagedDesktop: false,
  apiBase: '/api',
  pageHostname: 'memoir.example.dev',
}

test('hosted Cloudflare runtime says photos are sent once and not stored', () => {
  assert.equal(
    describePrivacyNote({ ...base, runtime: 'cloudflare-workers-ai' }),
    "Photos are sent once to write the story and aren't stored. Your library stays in this browser.",
  )
})

test('native mobile and packaged desktop keep everything on the device', () => {
  const device = 'Everything, including the writing, happens on this device.'

  assert.equal(describePrivacyNote({ ...base, platform: 'android' }), device)
  assert.equal(describePrivacyNote({ ...base, platform: 'ios', runtime: 'native-runtime' }), device)
  assert.equal(describePrivacyNote({ ...base, platform: 'desktop', packagedDesktop: true }), device)
  assert.equal(describePrivacyNote({ ...base, platform: 'desktop', runtime: 'embedded-llama' }), device)
})

test('a dev server on this computer is described as local', () => {
  const local = 'Stories are written by an AI server on this computer. Your library stays in this browser.'

  assert.equal(describePrivacyNote({ ...base, pageHostname: 'localhost', runtime: 'local-http' }), local)
  assert.equal(describePrivacyNote({ ...base, pageHostname: '127.0.0.1' }), local)
  assert.equal(describePrivacyNote({ ...base, apiBase: 'http://localhost:8787/api' }), local)
  assert.equal(describePrivacyNote({ ...base, apiBase: 'http://[::1]:8787/api' }), local)
})

test('any other remote API base names the host the photos are sent to', () => {
  assert.equal(
    describePrivacyNote({ ...base, apiBase: 'https://ai.example.org:8443/api', runtime: 'local-http' }),
    'Your photos are sent to ai.example.org:8443 to write the story. Your library stays in this browser.',
  )
  assert.equal(
    describePrivacyNote({ ...base, apiBase: 'http://192.168.1.20:8787' }),
    'Your photos are sent to 192.168.1.20:8787 to write the story. Your library stays in this browser.',
  )
  assert.equal(
    describePrivacyNote({ ...base, runtime: 'local-http', pageHostname: '192.168.1.20' }),
    'Your photos are sent to 192.168.1.20 to write the story. Your library stays in this browser.',
  )
})

test('stays neutral while the hosted runtime is still unknown', () => {
  assert.equal(describePrivacyNote(base), 'Your library stays in this browser.')
})
