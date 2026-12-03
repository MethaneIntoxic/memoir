import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeApiBase, parseGenerateMemoirPayload, parseMemoir } from './validation.ts'
import { createSampleGeneratePayload, createSampleMemoir } from './test-fixtures.ts'

test('normalizeApiBase trims whitespace and trailing slashes', () => {
  assert.equal(normalizeApiBase(' http://localhost:8787/api/// '), 'http://localhost:8787/api')
  assert.equal(normalizeApiBase('   '), '/api')
})

test('parseGenerateMemoirPayload accepts the expected draft shape and rejects malformed payloads', () => {
  const payload = createSampleGeneratePayload()

  assert.deepEqual(parseGenerateMemoirPayload(payload), payload)
  assert.equal(parseGenerateMemoirPayload({ ...payload, sections: [{ assetId: 'asset-1' }] }), null)
})

test('parseMemoir accepts valid archive entries and rejects invalid section payloads', () => {
  const memoir = createSampleMemoir()

  assert.deepEqual(parseMemoir(memoir), memoir)
  assert.equal(parseMemoir({ ...memoir, sections: [{ id: 'section-1' }] }), null)
})

test('parseMemoir repairs loaded sections that point at missing assets', () => {
  const memoir = createSampleMemoir()
  const repaired = parseMemoir({
    ...memoir,
    sections: [
      {
        ...memoir.sections[0],
        assetId: 'missing-asset',
      },
    ],
  })

  assert.equal(repaired?.sections[0]?.assetId, 'asset-1')
})

test('soundtrack link normalisation is idempotent, so a link that loads once always loads again', () => {
  const memoir = createSampleMemoir()
  const links = [
    `https://example.com/${'é'.repeat(100)}`,
    `https://example.com/${'日本語'.repeat(60)}?q=${'ü'.repeat(40)}`,
    `https://example.com/${'a'.repeat(560)}`,
    '  https://example.com/a b c  ',
    'HTTPS://EXAMPLE.COM:443/Path',
  ]
  for (const url of links) {
    const once = parseMemoir({ ...memoir, musicTrack: { kind: 'link', name: 'Song', url, provider: 'web' } })
    assert.ok(once?.musicTrack, `should accept ${url.slice(0, 40)}`)
    const twice = parseMemoir(once)
    assert.deepEqual(twice, once, `should be stable for ${url.slice(0, 40)}`)
  }
})

test('soundtrack links that were accepted before are still accepted, and unusable ones are still refused', () => {
  const memoir = createSampleMemoir()
  const withUrl = (url: string) => parseMemoir({ ...memoir, musicTrack: { kind: 'link', name: 'Song', url } })?.musicTrack
  assert.ok(withUrl(`https://example.com/${'a'.repeat(580)}`))
  assert.equal(withUrl('ftp://example.com/song'), undefined)
  assert.equal(withUrl('javascript:alert(1)'), undefined)
  assert.equal(withUrl(`https://example.com/${'a'.repeat(6000)}`), undefined)
  assert.equal(withUrl(`https://example.com/${'é'.repeat(900)}`), undefined)
})
