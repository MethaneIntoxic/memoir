import assert from 'node:assert/strict'
import test from 'node:test'
import { copyReport } from './report-copy.ts'

test('copyReport uses the Clipboard API when there is one', async () => {
  let written = ''
  const outcome = await copyReport('hello', { clipboard: { writeText: async (t) => { written = t } } }, () => assert.fail('no fallback needed'))
  assert.equal(outcome, 'copied')
  assert.equal(written, 'hello')
})

test('copyReport does not crash where navigator.clipboard is missing (plain http, old WebView)', async () => {
  for (const nav of [{}, { clipboard: undefined }, { clipboard: null }, { clipboard: {} }, undefined, null]) {
    let selected = 0
    const outcome = await copyReport('x', nav, () => { selected += 1; return false })
    assert.equal(outcome, 'selected')
    assert.equal(selected, 1, 'the text was selected for a hand copy')
  }
})

test('copyReport falls back to the selection copy when writeText rejects or throws', async () => {
  assert.equal(await copyReport('x', { clipboard: { writeText: async () => { throw new DOMException('no', 'NotAllowedError') } } }, () => true), 'copied')
  assert.equal(await copyReport('x', { clipboard: { writeText: () => { throw new TypeError('sync') } } }, () => false), 'selected')
})

test('copyReport survives a selection copy that throws', async () => {
  assert.equal(await copyReport('x', {}, () => { throw new Error('execCommand') }), 'selected')
})
