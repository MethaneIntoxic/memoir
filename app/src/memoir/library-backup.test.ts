import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPortableMemoirArchive } from '../../../packages/memoir-core/index.mjs'
import {
  LIBRARY_BACKUP_FORMAT,
  LIBRARY_BACKUP_VERSION,
  MAX_LIBRARY_BACKUP_BYTES,
  MAX_LIBRARY_BACKUP_MEMOIRS,
  buildLibraryBackupFileName,
  createLibraryBackup,
  mergeLibrary,
  readLibraryBackup,
} from './library-backup.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const encoder = new TextEncoder()

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  crcTable[n] = c >>> 0
}

function testCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function concatTestBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

function buildTestZip(entries: ReadonlyArray<{ path: string; content: Uint8Array }>): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path)
    const crc = testCrc32(entry.content)

    const local = new Uint8Array(30)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, 0, true)
    lv.setUint16(12, 33, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, entry.content.byteLength, true)
    lv.setUint32(22, entry.content.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    localParts.push(local, nameBytes, entry.content)

    const central = new Uint8Array(46)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, 0, true)
    cv.setUint16(14, 33, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, entry.content.byteLength, true)
    cv.setUint32(24, entry.content.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint32(42, offset, true)
    centralParts.push(central, nameBytes)

    offset += local.byteLength + nameBytes.byteLength + entry.content.byteLength
  }

  const centralDir = concatTestBytes(centralParts)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralDir.byteLength, true)
  ev.setUint32(16, offset, true)

  return concatTestBytes([...localParts, centralDir, eocd])
}

function makeMemoir(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Memoir ${id}`,
    ...overrides,
  }
}

test('createLibraryBackup and readLibraryBackup round-trip multiple memoirs with optional fields', () => {
  const first = makeMemoir('memoir-1', {
    accentColor: '#3a5a78',
    musicTrack: {
      kind: 'link',
      name: 'Station Piano',
      url: 'https://example.com/song',
      provider: 'web',
    },
  })
  const second = makeMemoir('memoir-2', {
    tone: 'diary',
    updatedAt: '2026-05-01T08:30:00.000Z',
  })
  const now = new Date('2026-06-14T12:00:00.000Z')

  const bytes = createLibraryBackup([first, second], now)
  const restored = readLibraryBackup(bytes)

  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.createdAt, '2026-06-14T12:00:00.000Z')
    assert.deepEqual(restored.memoirs, [first, second])
  }

  // Also works when given a slice view with a non-zero byteOffset.
  const padded = new Uint8Array(bytes.byteLength + 16)
  padded.set(bytes, 8)
  const sliceView = padded.subarray(8, 8 + bytes.byteLength)
  const fromSlice = readLibraryBackup(sliceView)
  assert.equal(fromSlice.ok, true)
  if (fromSlice.ok) {
    assert.equal(fromSlice.memoirs.length, 2)
  }
})

test('createLibraryBackup and readLibraryBackup handle an empty library cleanly', () => {
  const bytes = createLibraryBackup([], '2026-06-14T12:00:00.000Z')
  const restored = readLibraryBackup(bytes)

  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.createdAt, '2026-06-14T12:00:00.000Z')
    assert.deepEqual(restored.memoirs, [])
  }
})

test('buildLibraryBackupFileName uses the local YYYY-MM-DD date and falls back on invalid dates', () => {
  assert.equal(buildLibraryBackupFileName(new Date(2026, 5, 14)), 'memoir-library-2026-06-14.zip')
  assert.equal(buildLibraryBackupFileName('not-a-date'), 'memoir-library.zip')
})

test('readLibraryBackup rejects empty, corrupted, truncated, and single-memoir files with clear errors', () => {
  const empty = readLibraryBackup(new Uint8Array(0))
  assert.equal(empty.ok, false)
  if (!empty.ok) {
    assert.match(empty.error, /empty/i)
  }

  const garbage = readLibraryBackup(encoder.encode('not a zip archive at all'))
  assert.equal(garbage.ok, false)

  const valid = createLibraryBackup([makeMemoir('memoir-1')], '2026-06-14T12:00:00.000Z')

  const truncated = readLibraryBackup(valid.slice(0, valid.byteLength - 10))
  assert.equal(truncated.ok, false)

  const flipped = new Uint8Array(valid)
  flipped[45] ^= 0xff
  const corrupted = readLibraryBackup(flipped)
  assert.equal(corrupted.ok, false)

  const singlePortable = buildPortableMemoirArchive(makeMemoir('memoir-single'))
  const wrongFormat = readLibraryBackup(singlePortable)
  assert.equal(wrongFormat.ok, false)
  if (!wrongFormat.ok) {
    assert.match(wrongFormat.error, /single memoir/i)
  }
})

test('an unreadable or missing memoir entry fails the whole restore without returning partial data', () => {
  const goodMemoir = makeMemoir('memoir-good')
  const goodBytes = buildPortableMemoirArchive(goodMemoir)
  const badBytes = encoder.encode('not a portable memoir zip')

  const manifestWithBadEntry = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    createdAt: '2026-06-14T12:00:00.000Z',
    memoirCount: 2,
    entries: [
      {
        id: goodMemoir.id,
        path: 'memoirs/0001-memoir-good.memoir',
        updatedAt: goodMemoir.updatedAt,
        byteLength: goodBytes.byteLength,
      },
      {
        id: 'memoir-bad',
        path: 'memoirs/0002-memoir-bad.memoir',
        updatedAt: goodMemoir.updatedAt,
        byteLength: badBytes.byteLength,
      },
    ],
  }

  const corruptBackup = buildTestZip([
    { path: 'manifest.json', content: encoder.encode(JSON.stringify(manifestWithBadEntry)) },
    { path: 'memoirs/0001-memoir-good.memoir', content: goodBytes },
    { path: 'memoirs/0002-memoir-bad.memoir', content: badBytes },
  ])
  const corruptResult = readLibraryBackup(corruptBackup)
  assert.equal(corruptResult.ok, false)

  const missingEntryBackup = buildTestZip([
    { path: 'manifest.json', content: encoder.encode(JSON.stringify(manifestWithBadEntry)) },
    { path: 'memoirs/0001-memoir-good.memoir', content: goodBytes },
  ])
  const missingResult = readLibraryBackup(missingEntryBackup)
  assert.equal(missingResult.ok, false)

  const mismatchedIdManifest = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    createdAt: '2026-06-14T12:00:00.000Z',
    memoirCount: 1,
    entries: [
      {
        id: 'different-id',
        path: 'memoirs/0001-memoir-good.memoir',
        updatedAt: goodMemoir.updatedAt,
        byteLength: goodBytes.byteLength,
      },
    ],
  }
  const mismatchedBackup = buildTestZip([
    { path: 'manifest.json', content: encoder.encode(JSON.stringify(mismatchedIdManifest)) },
    { path: 'memoirs/0001-memoir-good.memoir', content: goodBytes },
  ])
  const mismatchedResult = readLibraryBackup(mismatchedBackup)
  assert.equal(mismatchedResult.ok, false)
})

test('createLibraryBackup and readLibraryBackup enforce memoir count and byte size caps', () => {
  const three = [makeMemoir('m1'), makeMemoir('m2'), makeMemoir('m3')]

  assert.throws(
    () => createLibraryBackup(three, '2026-06-14T12:00:00.000Z', { maxMemoirs: 2 }),
    /at most 2 memoirs/i,
  )

  const tooManyDefault: Memoir[] = []
  for (let index = 0; index <= MAX_LIBRARY_BACKUP_MEMOIRS; index += 1) {
    tooManyDefault.push(makeMemoir(`m-${index}`))
  }
  assert.throws(
    () => createLibraryBackup(tooManyDefault, '2026-06-14T12:00:00.000Z'),
    new RegExp(`at most ${MAX_LIBRARY_BACKUP_MEMOIRS} memoirs`, 'i'),
  )

  assert.throws(
    () => createLibraryBackup([makeMemoir('m1')], '2026-06-14T12:00:00.000Z', { maxBytes: 256 }),
    /too large/i,
  )

  const backupOfThree = createLibraryBackup(three, '2026-06-14T12:00:00.000Z')

  const overCount = readLibraryBackup(backupOfThree, { maxMemoirs: 2 })
  assert.equal(overCount.ok, false)
  if (!overCount.ok) {
    assert.match(overCount.error, /more than 2 memoirs/i)
  }

  const overBytes = readLibraryBackup(backupOfThree, { maxBytes: 512 })
  assert.equal(overBytes.ok, false)
  if (!overBytes.ok) {
    assert.match(overBytes.error, /too large/i)
  }

  // A forged ZIP local header declaring an oversized entry fails before slicing.
  const forged = new Uint8Array(64)
  const fv = new DataView(forged.buffer)
  fv.setUint32(0, 0x04034b50, true)
  fv.setUint16(4, 20, true)
  fv.setUint16(6, 0x0800, true)
  fv.setUint16(8, 0, true)
  fv.setUint32(18, MAX_LIBRARY_BACKUP_BYTES + 1, true)
  fv.setUint32(22, MAX_LIBRARY_BACKUP_BYTES + 1, true)
  const overHeader = readLibraryBackup(forged)
  assert.equal(overHeader.ok, false)
  if (!overHeader.ok) {
    assert.match(overHeader.error, /too large/i)
  }
})

test('createLibraryBackup rejects invalid memoirs, duplicate ids, and invalid dates', () => {
  const broken = { ...makeMemoir('bad'), sections: [] }
  assert.throws(() => createLibraryBackup([broken], '2026-06-14T12:00:00.000Z'))

  assert.throws(
    () => createLibraryBackup([makeMemoir('dup'), makeMemoir('dup')], '2026-06-14T12:00:00.000Z'),
    /duplicate/i,
  )

  assert.throws(
    () => createLibraryBackup([makeMemoir('m1')], 'not-a-date'),
    /valid date/i,
  )
})

test('mergeLibrary merges by id, keeps newer updatedAt, never deletes, and preserves untouched references', () => {
  const keptOnlyLocal = makeMemoir('local-only', {
    title: 'Local only',
    updatedAt: '2026-05-01T10:00:00.000Z',
  })
  const keptNewerLocal = makeMemoir('newer-local', {
    title: 'Newer local edit',
    updatedAt: '2026-05-10T10:00:00.000Z',
  })
  const keptSameTime = makeMemoir('same-time', {
    title: 'Same timestamp local',
    updatedAt: '2026-05-10T10:00:00.000Z',
  })
  const toBeUpdated = makeMemoir('older-local', {
    title: 'Old local title',
    updatedAt: '2026-05-05T12:00:00+02:00', // 10:00:00Z
  })

  const incomingOlder = makeMemoir('newer-local', {
    title: 'Stale backup copy',
    updatedAt: '2026-05-09T10:00:00.000Z',
  })
  const incomingSameTime = makeMemoir('same-time', {
    title: 'Same timestamp backup',
    updatedAt: '2026-05-10T10:00:00.000Z',
  })
  const incomingNewer = makeMemoir('older-local', {
    title: 'Newer backup title',
    updatedAt: '2026-05-05T10:00:01.000Z', // 1 second later than 12:00:00+02:00
  })
  const incomingAdded = makeMemoir('brand-new', {
    title: 'Restored from backup',
    updatedAt: '2026-05-12T10:00:00.000Z',
  })

  const existing = [keptOnlyLocal, keptNewerLocal, keptSameTime, toBeUpdated]
  const incoming = [incomingOlder, incomingSameTime, incomingNewer, incomingAdded]

  const result = mergeLibrary(existing, incoming)

  assert.equal(result.added, 1)
  assert.equal(result.updated, 1)
  assert.equal(result.unchanged, 2)
  assert.equal(result.memoirs.length, 5)

  const byId = new Map(result.memoirs.map((memoir) => [memoir.id, memoir]))
  assert.equal(byId.get('local-only'), keptOnlyLocal)
  assert.equal(byId.get('newer-local'), keptNewerLocal)
  assert.equal(byId.get('same-time'), keptSameTime)
  assert.equal(byId.get('older-local')?.title, 'Newer backup title')
  assert.equal(byId.get('brand-new')?.title, 'Restored from backup')

  // Inputs were not mutated.
  assert.equal(existing.length, 4)
  assert.equal(incoming.length, 4)
})

test('mergeLibrary rejects any invalid incoming memoir before returning and handles unparseable updatedAt safely', () => {
  const existing = [
    makeMemoir('m-invalid-date', { title: 'Old broken date', updatedAt: 'not-a-date' }),
    makeMemoir('m-valid-date', { title: 'Valid date', updatedAt: '2026-05-01T10:00:00.000Z' }),
  ]

  const merged = mergeLibrary(existing, [
    makeMemoir('m-invalid-date', { title: 'Fixed date', updatedAt: '2026-05-01T10:00:00.000Z' }),
    makeMemoir('m-valid-date', { title: 'Broken incoming date', updatedAt: 'not-a-date' }),
  ])

  assert.equal(merged.updated, 1)
  assert.equal(merged.unchanged, 1)
  assert.equal(merged.memoirs.find((m) => m.id === 'm-invalid-date')?.title, 'Fixed date')
  assert.equal(merged.memoirs.find((m) => m.id === 'm-valid-date')?.title, 'Valid date')

  const invalidIncoming = { ...makeMemoir('bad'), assets: [] }
  assert.throws(() => mergeLibrary(existing, [makeMemoir('ok'), invalidIncoming]))
  assert.equal(existing.length, 2)
})
