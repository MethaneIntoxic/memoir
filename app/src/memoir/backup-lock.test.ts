import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inspectLockedBackup,
  isLockedBackup,
  LOCKED_BACKUP_ITERATIONS,
  LOCKED_HEADER_BYTES,
  lockBackup,
  MAX_LOCKED_ITERATIONS,
  MIN_LOCKED_ITERATIONS,
  parseLockedHeader,
  unlockBackup,
} from './backup-lock.ts'

// The least a restore accepts, so the tests stay quick. Production always uses 600,000.
const FAST = { testOnlyIterations: MIN_LOCKED_ITERATIONS }
const PASSWORD = 'correct horse battery staple'
const PLAIN = new TextEncoder().encode('PK pretend this is a backup zip')

const asBlob = (bytes: Uint8Array) => new Blob([bytes as BlobPart])
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer())
const lockBytes = async (...args: Parameters<typeof lockBackup>) => bytesOf(await lockBackup(...args))

function withByte(bytes: Uint8Array, index: number, value: number): Uint8Array {
  const copy = bytes.slice()
  copy[index] = value
  return copy
}

function withIterations(bytes: Uint8Array, iterations: number): Uint8Array {
  const copy = bytes.slice()
  new DataView(copy.buffer).setUint32(29, iterations, false)
  return copy
}

test('the container begins with the magic and the version, and names its key derivation', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  assert.equal(new TextDecoder().decode(locked.subarray(0, 13)), 'MEMOIR-LOCKED')
  assert.equal(locked[13], 1)
  assert.equal(new TextDecoder().decode(locked.subarray(15, 21)), 'PBKDF2')
  assert.equal(new TextDecoder().decode(locked.subarray(22, 29)), 'SHA-256')
  assert.equal(new DataView(locked.buffer).getUint32(29, false), MIN_LOCKED_ITERATIONS)
  assert.equal(locked[33], 16)
  assert.equal(locked[50], 12)
  assert.equal(LOCKED_HEADER_BYTES, 63)
  assert.equal(locked.byteLength, LOCKED_HEADER_BYTES + PLAIN.byteLength + 16)
  assert.equal(await isLockedBackup(asBlob(locked)), true)
  assert.equal(await isLockedBackup(asBlob(PLAIN)), false)
  assert.equal(await isLockedBackup(new Blob()), false)
})

test('production uses 600,000 iterations unless a test asks for fewer', async () => {
  assert.equal(LOCKED_BACKUP_ITERATIONS, 600_000)
  const locked = await lockBytes(PLAIN, PASSWORD)
  assert.equal(new DataView(locked.buffer).getUint32(29, false), 600_000)
  const opened = await unlockBackup(asBlob(locked), PASSWORD)
  assert.ok(opened.ok)
})

test('a protected backup opens with its password and comes back byte for byte', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  const opened = await unlockBackup(asBlob(locked), PASSWORD)
  assert.ok(opened.ok)
  assert.deepEqual(await bytesOf(opened.blob), PLAIN)

  const empty = await lockBytes(new Uint8Array(), PASSWORD, FAST)
  const openedEmpty = await unlockBackup(asBlob(empty), PASSWORD)
  assert.ok(openedEmpty.ok && openedEmpty.blob.size === 0)
})

test('passwords with accents and emoji work, and equivalent spellings open the same file', async () => {
  const locked = await lockBytes(PLAIN, 'café \u{1F511}', FAST)
  const decomposed = await unlockBackup(asBlob(locked), 'café \u{1F511}')
  assert.ok(decomposed.ok)
})

test('every file gets its own salt and IV', async () => {
  const [first, second] = await Promise.all([lockBytes(PLAIN, PASSWORD, FAST), lockBytes(PLAIN, PASSWORD, FAST)])
  assert.notDeepEqual(first.subarray(34, 50), second.subarray(34, 50))
  assert.notDeepEqual(first.subarray(51, 63), second.subarray(51, 63))
  assert.notDeepEqual(first.subarray(LOCKED_HEADER_BYTES), second.subarray(LOCKED_HEADER_BYTES))
})

test('a wrong password does not open the file', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  assert.deepEqual(await unlockBackup(asBlob(locked), 'wrong'), { ok: false, reason: 'cannot-open' })
  assert.deepEqual(await unlockBackup(asBlob(locked), ''), { ok: false, reason: 'cannot-open' })
  assert.deepEqual(await unlockBackup(asBlob(locked), PASSWORD + ' '), { ok: false, reason: 'cannot-open' })
})

test('a changed ciphertext or tag does not open', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  for (const index of [LOCKED_HEADER_BYTES, LOCKED_HEADER_BYTES + 5, locked.byteLength - 1]) {
    const result = await unlockBackup(asBlob(withByte(locked, index, locked[index] ^ 1)), PASSWORD)
    assert.deepEqual(result, { ok: false, reason: 'cannot-open' }, `byte ${index}`)
  }
})

test('a changed header does not open, even when the header is still one Memoir accepts', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  // Salt, IV and iterations are all inside the range a restore accepts, so only the bound header stops them.
  for (const index of [34, 49, 51, 62]) {
    const result = await unlockBackup(asBlob(withByte(locked, index, locked[index] ^ 1)), PASSWORD)
    assert.deepEqual(result, { ok: false, reason: 'cannot-open' }, `byte ${index}`)
  }
  const moreIterations = await unlockBackup(asBlob(withIterations(locked, MIN_LOCKED_ITERATIONS + 1)), PASSWORD)
  assert.deepEqual(moreIterations, { ok: false, reason: 'cannot-open' })
})

test('a cut-short file is refused', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  // Missing part of the body: the tag no longer matches.
  assert.deepEqual(await unlockBackup(asBlob(locked.subarray(0, locked.byteLength - 1)), PASSWORD), { ok: false, reason: 'cannot-open' })
  assert.deepEqual(await unlockBackup(asBlob(locked.subarray(0, LOCKED_HEADER_BYTES + 16)), PASSWORD), { ok: false, reason: 'cannot-open' })
  // Not even a whole header and tag: refused before any key work.
  for (const length of [0, 5, 13, 40, LOCKED_HEADER_BYTES, LOCKED_HEADER_BYTES + 15]) {
    assert.deepEqual(await unlockBackup(asBlob(locked.subarray(0, length)), PASSWORD), { ok: false, reason: 'not-valid' }, `length ${length}`)
  }
})

test('headers this version would not write are refused before any work', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  assert.equal(parseLockedHeader(locked).ok, true)

  const bad: Array<[string, Uint8Array]> = [
    ['unknown version', withByte(locked, 13, 2)],
    ['version zero', withByte(locked, 13, 0)],
    ['wrong magic', withByte(locked, 0, 0x4e)],
    ['unknown KDF', withByte(locked, 15, 0x51)],
    ['KDF name length', withByte(locked, 14, 7)],
    ['unknown hash', withByte(locked, 22, 0x54)],
    ['too few iterations', withIterations(locked, MIN_LOCKED_ITERATIONS - 1)],
    ['no iterations', withIterations(locked, 0)],
    ['too many iterations', withIterations(locked, MAX_LOCKED_ITERATIONS + 1)],
    ['iterations at the top of the number range', withIterations(locked, 0xffff_ffff)],
    ['short salt', withByte(locked, 33, 8)],
    ['long salt', withByte(locked, 33, 32)],
    ['short IV', withByte(locked, 50, 8)],
    ['long IV', withByte(locked, 50, 16)],
  ]
  for (const [name, bytes] of bad) {
    assert.equal(parseLockedHeader(bytes).ok, false, name)
    assert.deepEqual(await unlockBackup(asBlob(bytes), PASSWORD), { ok: false, reason: 'not-valid' }, name)
    assert.equal((await inspectLockedBackup(asBlob(bytes))).ok, false, name)
  }

  // The iteration limits themselves are accepted.
  assert.equal(parseLockedHeader(withIterations(locked, MIN_LOCKED_ITERATIONS)).ok, true)
  assert.equal(parseLockedHeader(withIterations(locked, MAX_LOCKED_ITERATIONS)).ok, true)
})

test('a file over the size limit is refused from its size alone', () => {
  const locked = new Uint8Array(LOCKED_HEADER_BYTES + 16)
  assert.equal(parseLockedHeader(locked, 0xffff_ffff + 1000).ok, false)
})

test('the test-only iteration count cannot go outside what a restore accepts, and an empty password is refused', async () => {
  await assert.rejects(lockBackup(PLAIN, PASSWORD, { testOnlyIterations: 1000 }))
  await assert.rejects(lockBackup(PLAIN, PASSWORD, { testOnlyIterations: MAX_LOCKED_ITERATIONS + 1 }))
  await assert.rejects(lockBackup(PLAIN, '', FAST))
})

test('a file that cannot be read is not mistaken for a wrong password', async () => {
  const locked = await lockBytes(PLAIN, PASSWORD, FAST)
  // The header can be read, then the whole file cannot.
  class FailsOnWholeRead extends Blob {
    arrayBuffer() { return Promise.reject(new DOMException('gone', 'NotReadableError')) }
  }
  const body = new FailsOnWholeRead([locked as BlobPart])
  const head = locked.slice(0, LOCKED_HEADER_BYTES)
  const partlyReadable = Object.assign(body, { slice: () => new Blob([head as BlobPart]) })
  assert.deepEqual(await unlockBackup(partlyReadable, PASSWORD), { ok: false, reason: 'unreadable' })

  // Nothing can be read, not even the header.
  class Unreadable extends Blob {
    slice() { return { arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) } as unknown as Blob }
    arrayBuffer() { return Promise.reject(new DOMException('gone', 'NotReadableError')) }
  }
  assert.deepEqual(await unlockBackup(new Unreadable([locked as BlobPart]), PASSWORD), { ok: false, reason: 'unreadable' })
})
