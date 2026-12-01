import assert from 'node:assert/strict'
import test from 'node:test'
import { deriveDayColour, NEUTRAL_DAY } from './day-colour.ts'
import { swatchCacheKey } from './ui/useDayColour.ts'

const a = { id: 'a', dataUrl: 'data:image/jpeg;base64,aaaa' }
const b = { id: 'b', dataUrl: 'data:image/jpeg;base64,bbbbbb' }

test('the swatch cache key ignores photo order', () => {
  assert.equal(swatchCacheKey([a, b]), swatchCacheKey([b, a]))
})

test('the swatch cache key changes when a photo or its data changes', () => {
  assert.notEqual(swatchCacheKey([a, b]), swatchCacheKey([a]))
  assert.notEqual(swatchCacheKey([a]), swatchCacheKey([{ ...a, dataUrl: `${a.dataUrl}zz` }]))
})

test('an empty day with no preferred colour is neutral, and a saved accent shows before photos load', () => {
  assert.deepEqual(deriveDayColour([]), NEUTRAL_DAY)
  const accented = deriveDayColour([], '#c0392b')
  assert.notEqual(accented.fill, NEUTRAL_DAY.fill)
  assert.deepEqual(accented.swatches, [])
})
