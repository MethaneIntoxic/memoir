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

const HOSTED_SENTENCE =
  "Photos are sent once to write the story and aren't stored. Memoir keeps a scrambled daily count for your browser and network. It is deleted after the day ends, and Cloudflare's recovery copies last up to 30 days."

test('hosted Cloudflare runtime says photos are sent once and what the daily count keeps', () => {
  assert.equal(describePrivacyNote({ ...base, runtime: 'cloudflare-workers-ai' }), HOSTED_SENTENCE)
  // Only the hosted site keeps a count: not a local server, not a phone.
  assert.notEqual(describePrivacyNote({ ...base, runtime: 'local-http', pageHostname: 'localhost' }), HOSTED_SENTENCE)
  assert.notEqual(describePrivacyNote({ ...base, platform: 'android', runtime: 'cloudflare-workers-ai' }), HOSTED_SENTENCE)
})

test('native mobile and packaged desktop keep everything on the device', () => {
  const device = 'Everything, including the writing, happens on this device.'

  assert.equal(describePrivacyNote({ ...base, platform: 'android' }), device)
  assert.equal(describePrivacyNote({ ...base, platform: 'ios', runtime: 'native-runtime' }), device)
  assert.equal(describePrivacyNote({ ...base, platform: 'desktop', packagedDesktop: true }), device)
  assert.equal(
    describePrivacyNote({ ...base, platform: 'desktop', runtime: 'embedded-llama', pageHostname: 'localhost' }),
    device,
  )
  assert.equal(
    describePrivacyNote({ ...base, platform: 'desktop', runtime: 'embedded-llama', apiBase: 'http://127.0.0.1:8787/api', pageHostname: '' }),
    device,
  )
})

test('a remote server that reports the embedded runtime is still remote', () => {
  assert.equal(
    describePrivacyNote({ ...base, runtime: 'embedded-llama', apiBase: 'https://ai.example.org/api', pageHostname: 'localhost' }),
    'Your photos are sent to ai.example.org to write the story. Your library stays in this browser.',
  )
  assert.equal(
    describePrivacyNote({ ...base, runtime: 'embedded-llama', apiBase: 'http://192.168.1.20:8787' }),
    'Your photos are sent to 192.168.1.20:8787 to write the story. Your library stays in this browser.',
  )
  // A hosted page's own server claiming an embedded model is not on this device either.
  assert.equal(
    describePrivacyNote({ ...base, runtime: 'embedded-llama' }),
    'Your photos are sent to memoir.example.dev to write the story. Your library stays in this browser.',
  )
  // Even a packaged desktop app that was pointed at a remote server says so.
  assert.equal(
    describePrivacyNote({ ...base, platform: 'desktop', packagedDesktop: true, apiBase: 'https://ai.example.org/api' }),
    'Your photos are sent to ai.example.org to write the story. Your library stays in this browser.',
  )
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
