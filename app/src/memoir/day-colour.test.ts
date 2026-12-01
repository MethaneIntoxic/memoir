import assert from 'node:assert/strict'
import test from 'node:test'
import { contrastRatio, deriveDayColour, NEUTRAL_DAY } from './day-colour.ts'

const palettes = [
  ['#f08a4b', '#1d2236', '#ffd9a0', '#8a3b3a', '#2b3a55'],
  ['#b7f0df', '#3e8f8a', '#0d1a22', '#1d3e4b', '#ffffff'],
  ['#fff6c2', '#ffe680', '#fffbe8', '#f2f2f2', '#ffffff'],
  ['#0b0b0b', '#111111', '#1a1a1a', '#050505', '#202020'],
  ['#ff2d55', '#ffcc00', '#34c759', '#5ac8fa', '#af52de'],
]

test('every derived day colour is readable as a block, as ink on white and as ink on black', () => {
  for (const swatches of palettes) {
    const colour = deriveDayColour(swatches)
    assert.ok(contrastRatio(colour.fill, colour.onFill) >= 4.5, `fill/onFill ${colour.fill}/${colour.onFill}`)
    assert.ok(contrastRatio(colour.ink, '#ffffff') >= 4.5, `ink ${colour.ink}`)
    assert.ok(contrastRatio(colour.inkDark, '#0e0e0e') >= 4.5, `inkDark ${colour.inkDark}`)
    assert.deepEqual(colour.swatches, swatches)
  }
})

test('a chosen swatch wins over the automatic pick', () => {
  const colour = deriveDayColour(palettes[0], '#2b3a55')
  assert.equal(colour.fill, '#2b3a55')
})

test('no photos falls back to a neutral day', () => {
  const colour = deriveDayColour([])
  assert.equal(colour.fill, NEUTRAL_DAY.fill)
  assert.equal(colour.onFill, NEUTRAL_DAY.onFill)
})

test('the automatic pick prefers a vivid colour over near-black or near-white', () => {
  const colour = deriveDayColour(['#0b0b0b', '#f7f7f7', '#d0421f'])
  assert.equal(colour.fill, '#d0421f')
})
