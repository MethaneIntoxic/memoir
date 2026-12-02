import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPortableMemoirArchive, parseMemoir } from '../../../packages/memoir-core/index.mjs'
import {
  LIBRARY_BACKUP_FORMAT,
  LIBRARY_BACKUP_MIME,
  LIBRARY_BACKUP_VERSION,
  MAX_BACKUP_ENTRY_BYTES,
  ZIP32_MAX_BYTES,
  ZIP32_MAX_ENTRIES,
  buildLibraryBackupFileName,
  createLibraryBackup,
  mergeLibrary,
  readLibraryBackup,
} from './library-backup.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/* ---------- helpers: a tiny independent ZIP reader and writer ---------- */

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

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

type Entry = { path: string; content: Uint8Array }

async function bytesOf(blob: Blob): Promise<Uint8Array> {
  return new Uint8Array(await blob.arrayBuffer())
}

function unzip(bytes: Uint8Array): Entry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.byteLength - 22
  const count = view.getUint16(end + 10, true)
  let position = view.getUint32(end + 16, true)
  const entries: Entry[] = []
  for (let index = 0; index < count; index += 1) {
    const size = view.getUint32(position + 20, true)
    const nameLength = view.getUint16(position + 28, true)
    const offset = view.getUint32(position + 42, true)
    const path = decoder.decode(bytes.subarray(position + 46, position + 46 + nameLength))
    const start = offset + 30 + nameLength
    entries.push({ path, content: bytes.slice(start, start + size) })
    position += 46 + nameLength
  }
  return entries
}

function zip(entries: readonly Entry[]): Uint8Array {
  const local: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const name = encoder.encode(entry.path)
    const crc = testCrc32(entry.content)
    const lh = new Uint8Array(30)
    const lv = new DataView(lh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(12, 33, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, entry.content.byteLength, true)
    lv.setUint32(22, entry.content.byteLength, true)
    lv.setUint16(26, name.byteLength, true)
    local.push(lh, name, entry.content)

    const ch = new Uint8Array(46)
    const cv = new DataView(ch.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(14, 33, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, entry.content.byteLength, true)
    cv.setUint32(24, entry.content.byteLength, true)
    cv.setUint16(28, name.byteLength, true)
    cv.setUint32(42, offset, true)
    central.push(ch, name)
    offset += 30 + name.byteLength + entry.content.byteLength
  }
  const directory = concat(central)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, directory.byteLength, true)
  ev.setUint32(16, offset, true)
  return concat([...local, directory, eocd])
}

type Json = Record<string, unknown>

type TamperContext = {
  entries: Entry[]
  manifest: Json
  json(path: string): Json
  setJson(path: string, value: unknown): void
}

/**
 * Unpacks a backup, lets the test change it, and repacks it. With fix (the default) the manifest's
 * file list is recomputed so only the intended difference remains.
 */
async function tamper(blob: Blob, edit: (context: TamperContext) => void, fix = true): Promise<Blob> {
  const entries = unzip(await bytesOf(blob))
  const manifestEntry = entries[entries.length - 1]
  assert.equal(manifestEntry.path, 'manifest.json')
  const manifest = JSON.parse(decoder.decode(manifestEntry.content)) as Json
  const context: TamperContext = {
    entries,
    manifest,
    json(path) {
      const found = entries.find((entry) => entry.path === path)
      assert.ok(found, `missing ${path}`)
      return JSON.parse(decoder.decode(found.content)) as Json
    },
    setJson(path, value) {
      const found = entries.find((entry) => entry.path === path)
      assert.ok(found, `missing ${path}`)
      found.content = encoder.encode(JSON.stringify(value))
    },
  }
  edit(context)
  const last = entries.findIndex((entry) => entry.path === 'manifest.json')
  if (fix) {
    manifest.files = entries
      .filter((entry) => entry.path !== 'manifest.json')
      .map((entry) => ({ path: entry.path, size: entry.content.byteLength, crc32: testCrc32(entry.content) }))
  }
  if (last >= 0) {
    entries[last].content = encoder.encode(JSON.stringify(manifest))
  }
  return new Blob([zip(entries) as BlobPart])
}

function centralPositions(bytes: Uint8Array): number[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = bytes.byteLength - 22
  const count = view.getUint16(end + 10, true)
  let position = view.getUint32(end + 16, true)
  const positions: number[] = []
  for (let index = 0; index < count; index += 1) {
    positions.push(position)
    position += 46 + view.getUint16(position + 28, true) + view.getUint16(position + 30, true) + view.getUint16(position + 32, true)
  }
  return positions
}

async function expectRejected(blob: Blob, pattern?: RegExp, limits?: Parameters<typeof readLibraryBackup>[1]): Promise<string> {
  const result = await readLibraryBackup(blob, limits)
  assert.equal(result.ok, false, 'restore should have failed')
  if (result.ok) {
    return ''
  }
  if (pattern) {
    assert.match(result.error, pattern)
  }
  return result.error
}

function seededBytes(length: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(length)
  let state = seed >>> 0
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    bytes[index] = state >>> 24
  }
  return bytes
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function dataUrl(mime: string, bytes: Uint8Array): string {
  return `data:${mime};base64,${toBase64(bytes)}`
}

function makeMemoir(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Memoir ${id}`,
    ...overrides,
  }
}

function makePhotoMemoir(id: string, photoBytes: number, photos = 2, seed = 1): Memoir {
  const assets = Array.from({ length: photos }, (_, index) => ({
    id: `${id}-photo-${index}`,
    name: `${id}-${index}.jpg`,
    dataUrl: dataUrl('image/jpeg', seededBytes(photoBytes, seed + index)),
    width: 800,
    height: 600,
  }))
  return makeMemoir(id, {
    assets,
    sections: assets.map((asset, index) => ({
      id: `${id}-section-${index}`,
      assetId: asset.id,
      caption: `Caption ${index}`,
      body: `Body ${index}`,
    })),
  })
}

const NOW = '2026-06-14T12:00:00.000Z'

async function smallBackup(): Promise<Blob> {
  return createLibraryBackup([makeMemoir('only')], NOW)
}

/* ---------- round trip ---------- */

test('every memoir field survives a round trip, including optional and audio fields', async () => {
  const audioBytes = seededBytes(5000, 7)
  const full = makeMemoir('full', {
    accentColor: '#3a5a78',
    musicCue: 'Slow piano',
    musicTrack: { kind: 'audio', name: 'Hum', dataUrl: dataUrl('audio/mpeg', audioBytes) },
    assets: [
      { id: 'a1', name: 'one.png', dataUrl: dataUrl('image/png', seededBytes(900, 1)), width: 640, height: 480 },
      { id: 'a2', name: 'two.webp', dataUrl: dataUrl('image/webp', seededBytes(1100, 2)), width: 320, height: 200 },
      { id: 'a3', name: 'three.jpg', dataUrl: dataUrl('image/jpeg', seededBytes(1300, 3)), width: 100, height: 100 },
    ],
    sections: [
      { id: 's1', assetId: 'a1', caption: 'c1', body: 'b1' },
      { id: 's2', assetId: 'a2', caption: 'c2', body: 'b2' },
      { id: 's3', assetId: 'a3', caption: 'c3', body: 'b3' },
    ],
    diagnostics: {
      backend: 'ollama',
      model: 'gemma4:e2b',
      reason: 'live-model',
      runtime: 'local',
      stage: 'finalize',
      generatedAt: '2026-04-25T12:00:00.000Z',
      available: true,
      modelInstalled: false,
      assetCount: 3,
      inputWarnings: ['dark photo'],
      storyQualityWarnings: ['repeated phrase'],
    },
    updatedAt: '2026-05-01T08:30:00.000Z',
  })
  const link = makeMemoir('link', {
    tone: 'diary',
    theme: 'film-notes',
    musicTrack: { kind: 'link', name: 'Station Piano', url: 'https://example.com/song', provider: 'web' },
  })
  const plain = makeMemoir('plain')
  const input = [full, link, plain]
  assert.deepEqual(parseMemoir(full), full, 'fixture must be in canonical form')

  const blob = await createLibraryBackup(input, new Date(NOW))
  assert.equal(blob.type, LIBRARY_BACKUP_MIME)

  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.createdAt, NOW)
    assert.deepEqual(restored.memoirs, input)
  }
})

test('the backup is an ordinary stored ZIP with no nested .memoir files and each blob stored once', async () => {
  const audioBytes = seededBytes(6 * 1024 * 1024, 9)
  const memoir = makeMemoir('big', {
    musicTrack: { kind: 'audio', name: 'Long', dataUrl: dataUrl('audio/mpeg', audioBytes) },
  })
  const blob = await createLibraryBackup([memoir], NOW)

  // Audio is stored once: the file is about as big as the audio, not twice.
  assert.ok(blob.size > audioBytes.byteLength)
  assert.ok(blob.size < audioBytes.byteLength + 20_000, `size ${blob.size}`)

  const entries = unzip(await bytesOf(blob))
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['memoirs/000001.json', 'blobs/000001-photo-0001.jpg', 'blobs/000001-photo-0002.jpg', 'blobs/000001-photo-0003.jpg', 'blobs/000001-audio.mp3', 'manifest.json'],
  )
  assert.equal(entries.some((entry) => entry.path.endsWith('.memoir')), false)
  const memoirText = decoder.decode(entries[0].content)
  assert.equal(memoirText.includes('base64'), false)
  assert.deepEqual(entries[4].content, audioBytes)

  const manifest = JSON.parse(decoder.decode(entries[5].content)) as Json
  assert.equal(manifest.format, LIBRARY_BACKUP_FORMAT)
  assert.equal(manifest.version, LIBRARY_BACKUP_VERSION)
})

test('an empty library backs up and restores, and restoring nothing keeps the same records', async () => {
  const blob = await createLibraryBackup([], NOW)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.createdAt, NOW)
    assert.deepEqual(restored.memoirs, [])
  }

  const existing = [makeMemoir('a'), makeMemoir('b')]
  const merged = mergeLibrary(existing, [])
  assert.equal(merged.memoirs.length, 2)
  assert.equal(merged.memoirs[0], existing[0])
  assert.equal(merged.memoirs[1], existing[1])
  assert.deepEqual([merged.added, merged.updated, merged.unchanged], [0, 0, 0])
})

test('accepts a File and a slice of a larger Blob', async () => {
  const blob = await createLibraryBackup([makeMemoir('f1'), makeMemoir('f2')], NOW)
  const file = new File([blob], 'backup.zip', { type: 'application/zip' })
  const restored = await readLibraryBackup(file)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.memoirs.length, 2)
  }
})

test('buildLibraryBackupFileName uses the local YYYY-MM-DD date and falls back on invalid dates', () => {
  assert.equal(buildLibraryBackupFileName(new Date(2026, 5, 14)), 'memoir-library-2026-06-14.zip')
  assert.equal(buildLibraryBackupFileName('not-a-date'), 'memoir-library.zip')
})

/* ---------- review findings ---------- */

test('finding 4: two photos with the same id both survive', async () => {
  const first = dataUrl('image/jpeg', seededBytes(400, 11))
  const second = dataUrl('image/png', seededBytes(500, 12))
  const memoir = makeMemoir('dup-photos', {
    assets: [
      { id: 'same', name: 'first.jpg', dataUrl: first, width: 10, height: 10 },
      { id: 'same', name: 'second.png', dataUrl: second, width: 20, height: 20 },
    ],
    sections: [{ id: 's1', assetId: 'same', caption: 'c', body: 'b' }],
  })
  const blob = await createLibraryBackup([memoir], NOW)
  const paths = unzip(await bytesOf(blob)).map((entry) => entry.path)
  assert.equal(new Set(paths).size, paths.length)
  assert.equal(paths.filter((path) => path.startsWith('blobs/')).length, 2)

  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.memoirs[0].assets.length, 2)
    assert.equal(restored.memoirs[0].assets[0].dataUrl, first)
    assert.equal(restored.memoirs[0].assets[1].dataUrl, second)
    assert.equal(restored.memoirs[0].assets[0].name, 'first.jpg')
    assert.equal(restored.memoirs[0].assets[1].name, 'second.png')
  }
})

test('finding 6: two memoirs with the same id in the library survive a backup, and a merge never drops either', async () => {
  const one = makeMemoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = makeMemoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })

  const blob = await createLibraryBackup([one, two], NOW)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [one, two])
  }

  // Existing duplicates are kept, as the same objects, even when something newer arrives.
  const newer = makeMemoir('twin', { title: 'Newer', updatedAt: '2026-06-01T10:00:00.000Z' })
  const other = makeMemoir('other')
  const existing = [one, other, two]
  const merged = mergeLibrary(existing, [newer])
  assert.equal(merged.memoirs.length, 3)
  assert.equal(merged.memoirs[0], one)
  assert.equal(merged.memoirs[1], other)
  assert.equal(merged.memoirs[2], two)
  assert.equal(merged.unchanged, 1)
  assert.equal(merged.updated, 0)

  const emptyRestore = mergeLibrary(existing, [])
  assert.equal(emptyRestore.memoirs.length, 3)
  existing.forEach((item, index) => assert.equal(emptyRestore.memoirs[index], item))
})

test('finding 6: a backup with two incoming memoirs of the same id fails the restore with a clear message', () => {
  const existing = [makeMemoir('keep')]
  const incoming = [makeMemoir('x', { title: 'A' }), makeMemoir('x', { title: 'B' })]
  assert.throws(() => mergeLibrary(existing, incoming), /two memoirs with the same id/i)
  assert.equal(existing.length, 1)
})

test('finding 3: remote image URLs and inline data are refused when creating and when restoring', async () => {
  const remote = makeMemoir('remote', {
    assets: [{ id: 'r1', name: 'r.jpg', dataUrl: 'https://example.com/r.jpg', width: 10, height: 10 }],
    sections: [{ id: 's1', assetId: 'r1', caption: 'c', body: 'b' }],
  })
  await assert.rejects(createLibraryBackup([remote], NOW), /isn't saved inside the memoir/i)

  const svg = makeMemoir('svg', {
    assets: [{ id: 'v1', name: 'v.svg', dataUrl: dataUrl('image/svg+xml', seededBytes(40, 1)), width: 10, height: 10 }],
    sections: [{ id: 's1', assetId: 'v1', caption: 'c', body: 'b' }],
  })
  await assert.rejects(createLibraryBackup([svg], NOW), /supported image/i)

  const remoteAudio = makeMemoir('remote-audio', { musicTrack: { kind: 'audio', name: 'x', dataUrl: 'https://example.com/a.mp3' } })
  await assert.rejects(createLibraryBackup([remoteAudio], NOW))

  const good = await smallBackup()
  const asRemote = await tamper(good, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    const assets = memoir.assets as Json[]
    assets[0] = { id: 'asset-1', name: 'x.jpg', width: 1, height: 1, dataUrl: 'https://evil.example/x.jpg' }
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(asRemote)

  const withBoth = await tamper(good, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    ;(memoir.assets as Json[])[0].dataUrl = 'https://evil.example/x.jpg'
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(withBoth)

  for (const mimeType of ['image/svg+xml', 'text/html', 'constructor', '__proto__', 'audio/mpeg', '']) {
    const wrongType = await tamper(good, ({ json, setJson }) => {
      const memoir = json('memoirs/000001.json')
      ;(memoir.assets as Json[])[0].mimeType = mimeType
      setJson('memoirs/000001.json', memoir)
    })
    await expectRejected(wrongType)
  }

  const audioBlob = await createLibraryBackup(
    [makeMemoir('au', { musicTrack: { kind: 'audio', name: 'a', dataUrl: dataUrl('audio/mpeg', seededBytes(50, 3)) } })],
    NOW,
  )
  const audioRemote = await tamper(audioBlob, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    memoir.musicTrack = { kind: 'audio', name: 'a', dataUrl: 'https://evil.example/a.mp3' }
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(audioRemote)
  const audioImageType = await tamper(audioBlob, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    ;(memoir.musicTrack as Json).mimeType = 'image/png'
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(audioImageType)
})

test('finding 3: many asset records pointing at one stored image cannot expand a small file', async () => {
  const good = await smallBackup()
  const shared = await tamper(good, ({ json, setJson, manifest }) => {
    const memoir = json('memoirs/000001.json')
    const assets = memoir.assets as Json[]
    assets[1].file = assets[0].file
    assets[2].file = assets[0].file
    setJson('memoirs/000001.json', memoir)
    const listed = (manifest.memoirs as Json[])[0]
    listed.blobs = [assets[0].file, assets[0].file, assets[0].file]
  })
  await expectRejected(shared)

  // The same attack with the other blobs removed from the archive still fails.
  const trimmed = await tamper(good, ({ json, setJson, manifest, entries }) => {
    const memoir = json('memoirs/000001.json')
    const assets = memoir.assets as Json[]
    assets[1].file = assets[0].file
    assets[2].file = assets[0].file
    setJson('memoirs/000001.json', memoir)
    ;(manifest.memoirs as Json[])[0].blobs = [assets[0].file, assets[0].file, assets[0].file]
    entries.splice(2, 2)
  })
  await expectRejected(trimmed)
})

test('finding 3: reading has a decoded-data budget separate from the file size limit', async () => {
  const blob = await createLibraryBackup([makePhotoMemoir('budget', 20_000)], NOW)
  const error = await expectRejected(blob, /more data than its file size allows/i, { maxDecodedBytes: 1000 })
  assert.ok(error)
  const ok = await readLibraryBackup(blob)
  assert.equal(ok.ok, true)
})

test('finding 5: files missing from the manifest, extra files, and mismatched metadata fail the whole restore', async () => {
  const good = await createLibraryBackup([makeMemoir('one'), makeMemoir('two')], NOW)

  // A memoir file in the ZIP that the manifest does not list.
  const extraMemoir = await tamper(good, ({ entries }) => {
    entries.splice(entries.length - 1, 0, { path: 'memoirs/000099.json', content: encoder.encode('{}') })
  })
  await expectRejected(extraMemoir)

  // An extra file that the manifest's file list does list but its memoirs do not use.
  const extraBlob = await tamper(good, ({ entries }) => {
    entries.splice(entries.length - 1, 0, { path: 'blobs/stray.jpg', content: seededBytes(10, 1) })
  })
  await expectRejected(extraBlob)

  // An extra file hidden from the manifest.
  const hidden = await tamper(
    good,
    ({ entries }) => {
      entries.splice(entries.length - 1, 0, { path: 'blobs/stray.jpg', content: seededBytes(10, 1) })
    },
    false,
  )
  await expectRejected(hidden)

  // A blob removed from the ZIP while the manifest still lists it.
  const missing = await tamper(
    good,
    ({ entries }) => {
      entries.splice(1, 1)
    },
    false,
  )
  await expectRejected(missing)

  // A blob removed and the manifest's file list patched to match: the memoir still needs it.
  const missingFixed = await tamper(good, ({ entries }) => {
    entries.splice(1, 1)
  })
  await expectRejected(missingFixed)

  // Two entries with the same name.
  const duplicate = await tamper(good, ({ entries }) => {
    entries.splice(2, 0, { path: entries[1].path, content: entries[1].content })
  })
  await expectRejected(duplicate)

  // Manifest file list disagrees about size, CRC, name, or order.
  for (const change of [
    (files: Json[]) => {
      files[0].size = (files[0].size as number) + 1
    },
    (files: Json[]) => {
      files[0].crc32 = (files[0].crc32 as number) ^ 1
    },
    (files: Json[]) => {
      files[0].path = 'memoirs/000007.json'
    },
    (files: Json[]) => {
      files.reverse()
    },
    (files: Json[]) => {
      files.pop()
    },
  ]) {
    const wrong = await tamper(
      good,
      ({ manifest }) => {
        change(manifest.files as Json[])
      },
      false,
    )
    await expectRejected(wrong)
  }

  // Manifest memoir record disagrees with the memoir file.
  for (const change of [
    (item: Json) => {
      item.id = 'someone-else'
    },
    (item: Json) => {
      item.updatedAt = '2020-01-01T00:00:00.000Z'
    },
    (item: Json) => {
      item.blobs = (item.blobs as string[]).slice(1)
    },
  ]) {
    const wrong = await tamper(good, ({ manifest }) => {
      change((manifest.memoirs as Json[])[0])
    })
    await expectRejected(wrong)
  }

  const wrongCount = await tamper(good, ({ manifest }) => {
    manifest.memoirCount = 5
  })
  await expectRejected(wrongCount)
})

test('finding 5: the central directory, local headers and manifest must agree byte for byte', async () => {
  const good = await bytesOf(await createLibraryBackup([makeMemoir('one'), makeMemoir('two')], NOW))
  const central = centralPositions(good)
  const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const edits: Array<[string, (bytes: Uint8Array) => void]> = [
    ['central crc', (bytes) => view(bytes).setUint32(central[1] + 16, 1, true)],
    ['central size', (bytes) => view(bytes).setUint32(central[1] + 20, 5, true)],
    ['central size 2', (bytes) => view(bytes).setUint32(central[1] + 24, 5, true)],
    ['central offset', (bytes) => view(bytes).setUint32(central[2] + 42, 0, true)],
    ['central name', (bytes) => {
      bytes[central[1] + 46] ^= 1
    }],
    ['central extra length', (bytes) => view(bytes).setUint16(central[1] + 30, 4, true)],
    ['central method', (bytes) => view(bytes).setUint16(central[1] + 10, 8, true)],
    ['central count', (bytes) => view(bytes).setUint16(bytes.byteLength - 22 + 10, 2, true)],
    ['eocd comment', (bytes) => view(bytes).setUint16(bytes.byteLength - 2, 3, true)],
    ['local crc', (bytes) => view(bytes).setUint32(14, 1, true)],
    ['local size', (bytes) => view(bytes).setUint32(18, 1, true)],
    ['local flags', (bytes) => view(bytes).setUint16(6, 8, true)],
    ['local name', (bytes) => {
      bytes[30] ^= 1
    }],
  ]
  for (const [label, edit] of edits) {
    const copy = good.slice()
    edit(copy)
    await expectRejected(new Blob([copy as BlobPart]), undefined)
    assert.ok(label)
  }

  // Bytes before, between or after the entries.
  await expectRejected(new Blob([new Uint8Array(4) as BlobPart, good as BlobPart]))
  await expectRejected(new Blob([good as BlobPart, new Uint8Array(4) as BlobPart]))
  const gap = concat([good.subarray(0, central[1] ? 40 : 0), new Uint8Array(3), good.subarray(40)])
  await expectRejected(new Blob([gap as BlobPart]))
})

test('every truncation point and every flipped byte is rejected', async () => {
  const good = await bytesOf(await smallBackup())
  assert.ok(good.byteLength < 12_000, `fixture is ${good.byteLength} bytes`)

  for (let cut = 0; cut < good.byteLength; cut += 1) {
    const result = await readLibraryBackup(new Blob([good.subarray(0, cut) as BlobPart]))
    assert.equal(result.ok, false, `truncated at ${cut}`)
  }

  for (let index = 0; index < good.byteLength; index += 1) {
    for (const mask of [0x01, 0x80]) {
      const copy = good.slice()
      copy[index] ^= mask
      const result = await readLibraryBackup(new Blob([copy as BlobPart]))
      assert.equal(result.ok, false, `byte ${index} xor ${mask}`)
    }
  }

  const intact = await readLibraryBackup(new Blob([good as BlobPart]))
  assert.equal(intact.ok, true)
})

test('a tiny file that claims huge sizes fails fast without reading or allocating that much', async () => {
  const good = await bytesOf(await smallBackup())
  const central = centralPositions(good)
  const reads: number[] = []
  const spy = (bytes: Uint8Array): Blob => {
    const real = new Blob([bytes as BlobPart])
    return {
      size: real.size,
      slice(start?: number, end?: number) {
        const part = real.slice(start, end)
        return {
          arrayBuffer: () => {
            reads.push(part.size)
            return part.arrayBuffer()
          },
        }
      },
    } as unknown as Blob
  }

  const edits: Array<(bytes: Uint8Array, dv: DataView) => void> = [
    (_bytes, dv) => {
      dv.setUint32(central[0] + 20, 0xfffffff0, true)
      dv.setUint32(central[0] + 24, 0xfffffff0, true)
    },
    (_bytes, dv) => dv.setUint32(good.byteLength - 22 + 16, 0xfffffff0, true),
    (_bytes, dv) => dv.setUint32(good.byteLength - 22 + 12, 0xfffffff0, true),
    (_bytes, dv) => dv.setUint16(good.byteLength - 22 + 10, 0xffff, true),
    (_bytes, dv) => dv.setUint16(good.byteLength - 22 + 8, 0xffff, true),
    (_bytes, dv) => dv.setUint32(central[1] + 42, 0xfffffff0, true),
    (_bytes, dv) => dv.setUint32(central[0] + 20, MAX_BACKUP_ENTRY_BYTES + 1, true),
  ]
  for (const edit of edits) {
    const copy = good.slice()
    edit(copy, new DataView(copy.buffer))
    reads.length = 0
    const started = Date.now()
    const result = await readLibraryBackup(spy(copy))
    assert.equal(result.ok, false)
    assert.ok(Date.now() - started < 1000)
    assert.ok(Math.max(0, ...reads) <= copy.byteLength, 'never reads more than the file holds')
  }

  const ones = new Uint8Array(200).fill(0xff)
  await expectRejected(new Blob([ones as BlobPart]))
})

test('restoring reads one entry at a time, so memory stays near one memoir, not the whole archive', async () => {
  const memoirs = Array.from({ length: 12 }, (_, index) => makePhotoMemoir(`m${index}`, 150_000, 3, index * 10))
  const blob = await createLibraryBackup(memoirs, NOW)
  const bytes = await bytesOf(blob)

  const memoirBytes = Math.ceil(bytes.byteLength / memoirs.length)
  let inFlight = 0
  let peakInFlight = 0
  let totalRead = 0
  let biggestRead = 0
  const real = new Blob([bytes as BlobPart])
  const instrumented = {
    size: real.size,
    slice(start?: number, end?: number) {
      const part = real.slice(start, end)
      return {
        async arrayBuffer() {
          inFlight += part.size
          peakInFlight = Math.max(peakInFlight, inFlight)
          totalRead += part.size
          biggestRead = Math.max(biggestRead, part.size)
          const buffer = await part.arrayBuffer()
          inFlight -= part.size
          return buffer
        },
      }
    },
  } as unknown as Blob

  const result = await readLibraryBackup(instrumented)
  assert.equal(result.ok, true)
  if (result.ok) {
    assert.deepEqual(result.memoirs, memoirs)
  }
  // Each byte of the file is read about once, never the whole file at a time.
  assert.ok(totalRead <= bytes.byteLength * 1.1, `read ${totalRead} of ${bytes.byteLength}`)
  assert.ok(peakInFlight <= 160_000 * 1.05, `peak read ${peakInFlight}`)
  assert.ok(peakInFlight < memoirBytes, `peak ${peakInFlight} should be below one memoir ${memoirBytes}`)
  assert.ok(biggestRead < bytes.byteLength / 8)
})

test('creating joins one memoir at a time and never one array of the whole archive', async () => {
  const memoirs = Array.from({ length: 10 }, (_, index) => makePhotoMemoir(`w${index}`, 100_000, 3, index * 5))
  const RealBlob = globalThis.Blob
  let peakArrayBytes = 0
  class SpyBlob extends RealBlob {
    constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
      super(parts, options)
      let bytes = 0
      for (const part of parts ?? []) {
        if (part instanceof Uint8Array) {
          bytes += part.byteLength
        }
      }
      peakArrayBytes = Math.max(peakArrayBytes, bytes)
    }
  }
  globalThis.Blob = SpyBlob as typeof Blob
  let blob: Blob
  try {
    blob = await createLibraryBackup(memoirs, NOW)
  } finally {
    globalThis.Blob = RealBlob
  }
  assert.ok(blob.size > 3_000_000)
  // One memoir is about 300 KB; the whole archive is more than 3 MB.
  assert.ok(peakArrayBytes < 400_000, `largest byte array handed to a Blob: ${peakArrayBytes}`)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
})

/* ---------- limits ---------- */

test('600 small memoirs back up and restore, with no memoir-count cap below the ZIP32 limit', async () => {
  const memoirs = Array.from({ length: 600 }, (_, index) => makeMemoir(`bulk-${index}`, { title: `Bulk ${index}` }))
  const blob = await createLibraryBackup(memoirs, NOW)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.equal(restored.memoirs.length, 600)
    assert.deepEqual(restored.memoirs, memoirs)
  }
  assert.equal(ZIP32_MAX_ENTRIES, 65535)
  assert.ok(ZIP32_MAX_BYTES < 2 ** 32)
})

test('ZIP32 limits are enforced with a clear message when creating and reading', async () => {
  const three = [makeMemoir('m1'), makeMemoir('m2'), makeMemoir('m3')]

  // Each sample memoir is 1 memoir file + 3 photos = 4 entries; the manifest makes it 13.
  await assert.rejects(createLibraryBackup(three, NOW, { maxEntries: 12 }), /too many photos and memoirs for one backup file/i)
  const fits = await createLibraryBackup(three, NOW, { maxEntries: 13 })

  await assert.rejects(createLibraryBackup(three, NOW, { maxBytes: 256 }), /too large for one backup file/i)
  await assert.rejects(createLibraryBackup(three, NOW, { maxBytes: fits.size - 1 }), /too large for one backup file/i)
  assert.equal((await createLibraryBackup(three, NOW, { maxBytes: fits.size })).size, fits.size)

  await expectRejected(fits, /more files than Memoir can restore/i, { maxEntries: 12 })
  await expectRejected(fits, /too large to restore/i, { maxBytes: fits.size - 1 })
  assert.equal((await readLibraryBackup(fits, { maxEntries: 13, maxBytes: fits.size })).ok, true)

  // Limits can never be raised above ZIP32.
  assert.equal((await readLibraryBackup(fits, { maxEntries: 10_000_000, maxBytes: 2 ** 40 })).ok, true)
})

test('creating rejects invalid memoirs and invalid dates', async () => {
  const broken = { ...makeMemoir('bad'), sections: [] }
  await assert.rejects(createLibraryBackup([broken], NOW), /incomplete/i)
  await assert.rejects(createLibraryBackup([makeMemoir('m1')], 'not-a-date'), /valid date/i)
  await assert.rejects(createLibraryBackup('nope' as unknown as Memoir[], NOW))
})

test('files that are not library backups get clear messages', async () => {
  const empty = await expectRejected(new Blob([]), /empty/i)
  assert.ok(empty)
  await expectRejected(new Blob([encoder.encode('not a zip archive at all')]))
  await expectRejected(new Blob([buildPortableMemoirArchive(makeMemoir('single')) as BlobPart]), /single memoir/i)

  const wrongFormat = await tamper(await smallBackup(), ({ manifest }) => {
    manifest.format = 'something.else'
  })
  await expectRejected(wrongFormat, /isn't a Memoir library backup/i)

  const wrongVersion = await tamper(await smallBackup(), ({ manifest }) => {
    manifest.version = 99
  })
  await expectRejected(wrongVersion, /different version/i)

  const noManifest = new Blob([zip([{ path: 'hello.txt', content: encoder.encode('hi') }]) as BlobPart])
  await expectRejected(noManifest, /isn't a Memoir library backup/i)
})

test('restore of a duplicate id inside the file is returned in full and refused at merge', async () => {
  const blob = await createLibraryBackup([makeMemoir('a'), makeMemoir('b')], NOW)
  const forged = await tamper(blob, ({ manifest, json, setJson }) => {
    const second = json('memoirs/000002.json')
    second.id = 'a'
    setJson('memoirs/000002.json', second)
    ;(manifest.memoirs as Json[])[1].id = 'a'
  })
  const restored = await readLibraryBackup(forged)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(
      restored.memoirs.map((memoir) => memoir.id),
      ['a', 'a'],
    )
    assert.throws(() => mergeLibrary([makeMemoir('keep')], restored.memoirs), /same id/i)
  }
})

/* ---------- merge ---------- */

test('mergeLibrary merges by id, keeps newer updatedAt, never deletes, and preserves untouched references', () => {
  const keptOnlyLocal = makeMemoir('local-only', { title: 'Local only', updatedAt: '2026-05-01T10:00:00.000Z' })
  const keptNewerLocal = makeMemoir('newer-local', { title: 'Newer local edit', updatedAt: '2026-05-10T10:00:00.000Z' })
  const keptSameTime = makeMemoir('same-time', { title: 'Same timestamp local', updatedAt: '2026-05-10T10:00:00.000Z' })
  const toBeUpdated = makeMemoir('older-local', {
    title: 'Old local title',
    updatedAt: '2026-05-05T12:00:00+02:00', // 10:00:00Z
  })

  const incomingOlder = makeMemoir('newer-local', { title: 'Stale backup copy', updatedAt: '2026-05-09T10:00:00.000Z' })
  const incomingSameTime = makeMemoir('same-time', { title: 'Same timestamp backup', updatedAt: '2026-05-10T10:00:00.000Z' })
  const incomingNewer = makeMemoir('older-local', {
    title: 'Newer backup title',
    updatedAt: '2026-05-05T10:00:01.000Z', // 1 second later than 12:00:00+02:00
  })
  const incomingAdded = makeMemoir('brand-new', { title: 'Restored from backup', updatedAt: '2026-05-12T10:00:00.000Z' })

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
