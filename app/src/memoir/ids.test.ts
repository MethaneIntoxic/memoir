import assert from 'node:assert/strict'
import test from 'node:test'
import { createId } from './ids.ts'

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('createId returns distinct uuid-shaped ids', () => {
  const first = createId()
  const second = createId()

  assert.match(first, UUID_V4)
  assert.notEqual(first, second)
})

test('createId still works when crypto.randomUUID is unavailable (non-secure origins)', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  const fake = {
    getRandomValues: (bytes: Uint8Array) => {
      for (let index = 0; index < bytes.length; index += 1) {
        bytes[index] = (index * 37 + 11) % 256
      }
      return bytes
    },
  }

  try {
    Object.defineProperty(globalThis, 'crypto', { value: fake, configurable: true })
    assert.match(createId(), UUID_V4)

    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true })
    assert.match(createId(), UUID_V4)
  } finally {
    if (original) {
      Object.defineProperty(globalThis, 'crypto', original)
    }
  }
})
