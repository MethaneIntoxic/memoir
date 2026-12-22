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

/** Creates a backup and asserts that nothing had to be skipped. */
async function backup(
  memoirs: readonly Memoir[],
  now: Date | string | number,
  limits?: Parameters<typeof createLibraryBackup>[2],
): Promise<Blob> {
  const result = await createLibraryBackup(memoirs, now, limits)
  assert.deepEqual(result.skipped, [])
  return result.blob
}

async function smallBackup(): Promise<Blob> {
  return backup([makeMemoir('only')], NOW)
}

/* ---------- round trip ---------- */

test('every memoir field survives a round trip, including optional and audio fields', async () => {
  const audioBytes = seededBytes(5000, 7)
  const full = makeMemoir('full', {
    accentColor: '#3a5a78',
    dayDate: '2026-05-01',
    musicCue: 'Slow piano',
    musicTrack: { kind: 'audio', name: 'Hum', dataUrl: dataUrl('audio/mpeg', audioBytes) },
    assets: [
      { id: 'a1', name: 'one.png', dataUrl: dataUrl('image/png', seededBytes(900, 1)), width: 640, height: 480, takenAt: '2026-04-30' },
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

  const blob = await backup(input, new Date(NOW))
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
  const blob = await backup([memoir], NOW)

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
  const blob = await backup([], NOW)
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
  const blob = await backup([makeMemoir('f1'), makeMemoir('f2')], NOW)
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
  const blob = await backup([memoir], NOW)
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

test('duplicate ids: two memoirs with the same id survive create and read, and merge keeps both', async () => {
  const one = makeMemoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = makeMemoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })

  const blob = await backup([one, two], NOW)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (!restored.ok) {
    return
  }
  assert.deepEqual(restored.memoirs, [one, two])

  // Into an empty library: both arrive, the second under a new id, and the person can be told.
  const intoEmpty = mergeLibrary([], restored.memoirs)
  assert.equal(intoEmpty.memoirs.length, 2)
  assert.equal(intoEmpty.added, 2)
  assert.equal(intoEmpty.unchanged, 0)
  assert.deepEqual(intoEmpty.memoirs[0], restored.memoirs[0])
  assert.equal(intoEmpty.memoirs[0].id, 'twin')
  assert.notEqual(intoEmpty.memoirs[1].id, 'twin')
  assert.deepEqual({ ...intoEmpty.memoirs[1], id: 'twin' }, two)
  assert.equal(intoEmpty.renamed.length, 1)
  assert.equal(intoEmpty.renamed[0].title, 'Second twin')
  assert.equal(intoEmpty.renamed[0].id, 'twin')
  assert.equal(intoEmpty.renamed[0].newId, intoEmpty.memoirs[1].id)

  // Into a library that already holds one of them: that one is unchanged, the other still arrives.
  const existingOne = makeMemoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const populated = mergeLibrary([existingOne, makeMemoir('other')], restored.memoirs)
  assert.equal(populated.memoirs.length, 3)
  assert.equal(populated.memoirs[0], existingOne)
  assert.equal(populated.unchanged, 1)
  assert.equal(populated.added, 1)
  assert.equal(populated.updated, 0)
  assert.equal(new Set(populated.memoirs.map((memoir) => memoir.id)).size, 3)
  assert.equal(populated.memoirs.some((memoir) => memoir.title === 'Second twin'), true)

  // Restoring the same backup again into the merged library adds nothing it already holds.
  const again = mergeLibrary(intoEmpty.memoirs, restored.memoirs)
  assert.equal(again.unchanged, 1)
  assert.equal(again.added, 1)
})

test('duplicate ids already in the library are never dropped, and a different incoming copy is kept under a new id', () => {
  const one = makeMemoir('twin', { title: 'First twin', updatedAt: '2026-05-01T10:00:00.000Z' })
  const two = makeMemoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })
  const other = makeMemoir('other')
  const existing = [one, other, two]

  const emptyRestore = mergeLibrary(existing, [])
  assert.equal(emptyRestore.memoirs.length, 3)
  existing.forEach((item, index) => assert.equal(emptyRestore.memoirs[index], item))

  const identical = mergeLibrary(existing, [makeMemoir('twin', { title: 'Second twin', updatedAt: '2026-05-02T10:00:00.000Z' })])
  assert.equal(identical.unchanged, 1)
  assert.equal(identical.memoirs.length, 3)

  const newer = makeMemoir('twin', { title: 'Newer', updatedAt: '2026-06-01T10:00:00.000Z' })
  const merged = mergeLibrary(existing, [newer])
  assert.equal(merged.memoirs.length, 4)
  assert.equal(merged.memoirs[0], one)
  assert.equal(merged.memoirs[1], other)
  assert.equal(merged.memoirs[2], two)
  assert.equal(merged.added, 1)
  assert.equal(merged.unchanged, 0)
  assert.equal(merged.memoirs[3].title, 'Newer')
  assert.notEqual(merged.memoirs[3].id, 'twin')
  assert.equal(merged.renamed[0].title, 'Newer')
})

test('two incoming memoirs with one id: identical copies merge, different ones both arrive', () => {
  const a = makeMemoir('x', { title: 'A' })
  const aAgain = makeMemoir('x', { title: 'A' })
  const b = makeMemoir('x', { title: 'B' })
  const c = makeMemoir('x', { title: 'C' })

  const same = mergeLibrary([], [a, aAgain])
  assert.equal(same.memoirs.length, 1)
  assert.deepEqual([same.added, same.unchanged, same.renamed.length], [1, 1, 0])

  const different = mergeLibrary([makeMemoir('keep')], [a, b, c, aAgain])
  assert.equal(different.memoirs.length, 4)
  assert.deepEqual([different.added, different.unchanged, different.updated], [3, 1, 0])
  assert.equal(new Set(different.memoirs.map((memoir) => memoir.id)).size, 4)
  assert.deepEqual(different.renamed.map((item) => item.title), ['B', 'C'])
  assert.deepEqual(different.memoirs.map((memoir) => memoir.title).sort(), ['A', 'B', 'C', 'Memoir keep'])
})

test('a new id never collides with an id already in the library or the backup', () => {
  const ids = ['fresh-1', 'x', 'fresh-2']
  const result = mergeLibrary(
    [makeMemoir('fresh-1')],
    [makeMemoir('x', { title: 'A' }), makeMemoir('x', { title: 'B' })],
    { createId: () => ids.shift() ?? 'fresh-3' },
  )
  assert.equal(result.memoirs[2].id, 'fresh-2')
})

test('finding 3: remote image URLs and inline data are refused when creating and when restoring', async () => {
  const remote = makeMemoir('remote', {
    title: 'Remote',
    assets: [{ id: 'r1', name: 'r.jpg', dataUrl: 'https://example.com/r.jpg', width: 10, height: 10 }],
    sections: [{ id: 's1', assetId: 'r1', caption: 'c', body: 'b' }],
  })
  const svg = makeMemoir('svg', {
    title: 'Svg',
    assets: [{ id: 'v1', name: 'v.svg', dataUrl: dataUrl('image/svg+xml', seededBytes(40, 1)), width: 10, height: 10 }],
    sections: [{ id: 's1', assetId: 'v1', caption: 'c', body: 'b' }],
  })
  const html = makeMemoir('html', {
    title: 'Html',
    assets: [{ id: 'h1', name: 'h.png', dataUrl: dataUrl('text/html', seededBytes(40, 1)), width: 10, height: 10 }],
    sections: [{ id: 's1', assetId: 'h1', caption: 'c', body: 'b' }],
  })
  const remoteAudio = makeMemoir('remote-audio', { title: 'Remote audio', musicTrack: { kind: 'audio', name: 'x', dataUrl: 'https://example.com/a.mp3' } })
  await assert.rejects(createLibraryBackup([remote], NOW), /Remote/)
  await assert.rejects(createLibraryBackup([svg, html, remoteAudio], NOW), /Svg.*Html.*Remote audio/s)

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

  const audioBlob = await backup(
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

test('finding 5: files missing from the manifest, extra files, and mismatched metadata fail the whole restore', async () => {
  const good = await backup([makeMemoir('one'), makeMemoir('two')], NOW)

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
  const good = await bytesOf(await backup([makeMemoir('one'), makeMemoir('two')], NOW))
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
  const blob = await backup(memoirs, NOW)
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
    blob = await backup(memoirs, NOW)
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
  const blob = await backup(memoirs, NOW)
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
  const fits = await backup(three, NOW, { maxEntries: 13 })

  await assert.rejects(createLibraryBackup(three, NOW, { maxBytes: 256 }), /too large for one backup file/i)
  await assert.rejects(createLibraryBackup(three, NOW, { maxBytes: fits.size - 1 }), /too large for one backup file/i)
  assert.equal((await backup(three, NOW, { maxBytes: fits.size })).size, fits.size)

  await expectRejected(fits, /more files than Memoir can restore/i, { maxEntries: 12 })
  await expectRejected(fits, /too large to restore/i, { maxBytes: fits.size - 1 })
  assert.equal((await readLibraryBackup(fits, { maxEntries: 13, maxBytes: fits.size })).ok, true)

  // Limits can never be raised above ZIP32.
  assert.equal((await readLibraryBackup(fits, { maxEntries: 10_000_000, maxBytes: 2 ** 40 })).ok, true)
})

test('creating rejects invalid dates and a list that is not a list', async () => {
  await assert.rejects(createLibraryBackup([makeMemoir('m1')], 'not-a-date'), /valid date/i)
  await assert.rejects(createLibraryBackup('nope' as unknown as Memoir[], NOW))
})

async function* streamOf(memoirs: readonly Memoir[], seen?: string[]): AsyncGenerator<Memoir> {
  for (const memoir of memoirs) {
    seen?.push(memoir.id)
    yield memoir
  }
}

test('creating from a stream gives the same bytes as creating from a list', async () => {
  const memoirs = [makePhotoMemoir('a', 400, 2, 1), makeMemoir('b'), makePhotoMemoir('c', 300, 1, 9)]
  const fromList = await createLibraryBackup(memoirs, NOW)
  const fromStream = await createLibraryBackup(streamOf(memoirs), NOW)
  assert.deepEqual(fromStream.skipped, fromList.skipped)
  assert.equal(fromStream.blob.size, fromList.blob.size)
  assert.deepEqual(await bytesOf(fromStream.blob), await bytesOf(fromList.blob))
  const read = await readLibraryBackup(fromStream.blob)
  assert.equal(read.ok, true)
  if (read.ok) assert.deepEqual(read.memoirs.map((memoir) => memoir.id), ['a', 'b', 'c'])
})

test('creating from a stream takes memoirs one at a time and closes the stream when it fails', async () => {
  const seen: string[] = []
  let closed = false
  async function* failing(): AsyncGenerator<Memoir> {
    try {
      seen.push('a')
      yield makeMemoir('a')
      throw new Error('the library stopped answering')
    } finally {
      closed = true
    }
  }
  await assert.rejects(createLibraryBackup(failing(), NOW), /stopped answering/)
  assert.deepEqual(seen, ['a'])
  assert.equal(closed, true)
})

test('creating from a stream skips a bad memoir and keeps counting the rest', async () => {
  const broken = makeMemoir('bad', {
    title: 'Damaged',
    assets: [{ id: 'd1', name: 'd.jpg', dataUrl: 'data:image/jpeg;base64,@@@@@', width: 1, height: 1 }],
    sections: [{ id: 's1', assetId: 'd1', caption: 'c', body: 'b' }],
  })
  const result = await createLibraryBackup(streamOf([makeMemoir('a'), broken, makeMemoir('c')]), NOW)
  const listResult = await createLibraryBackup([makeMemoir('a'), broken, makeMemoir('c')], NOW)
  assert.deepEqual(result.skipped.map((item) => item.title), ['Damaged'])
  assert.deepEqual(result.skipped, listResult.skipped)
  assert.deepEqual(await bytesOf(result.blob), await bytesOf(listResult.blob))
})

test('creating from an empty stream makes the same valid empty backup as an empty list', async () => {
  const fromStream = await createLibraryBackup(streamOf([]), NOW)
  const fromList = await createLibraryBackup([], NOW)
  assert.deepEqual(await bytesOf(fromStream.blob), await bytesOf(fromList.blob))
  assert.deepEqual(fromStream.skipped, [])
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

/* ---------- skipping, media types, budgets ---------- */

test('dates survive: dayDate on the memoir and takenAt on each photo', async () => {
  const memoir = makeMemoir('dated', { dayDate: '2026-03-09' })
  memoir.assets = memoir.assets.map((asset, index) => ({ ...asset, takenAt: `2026-03-0${index + 1}` }))
  assert.deepEqual(parseMemoir(memoir), memoir)
  const restored = await readLibraryBackup(await backup([memoir], NOW))
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [memoir])
  }
})

test('one odd memoir never stops the rest: it is skipped, named by title, and the others are backed up', async () => {
  const good1 = makeMemoir('good-1', { title: 'Good one' })
  const good2 = makeMemoir('good-2', { title: 'Good two' })
  const noPhotoData = { ...makeMemoir('broken-1', { title: 'Beach day' }), assets: [{ id: 'a1', name: 'wave.jpg', width: 1, height: 1 }] }
  const remote = makeMemoir('remote', {
    title: 'Garden',
    assets: [
      { id: 'r0', name: 'ok.jpg', dataUrl: dataUrl('image/jpeg', seededBytes(20, 1)), width: 1, height: 1 },
      { id: 'r1', name: 'far.jpg', dataUrl: 'https://example.com/far.jpg', width: 1, height: 1 },
    ],
    sections: [{ id: 's1', assetId: 'r0', caption: 'c', body: 'b' }],
  })
  const svg = makeMemoir('svg', {
    title: 'Drawing',
    assets: [{ id: 'v1', name: 'logo.svg', dataUrl: dataUrl('image/svg+xml', seededBytes(40, 1)), width: 1, height: 1 }],
    sections: [{ id: 's1', assetId: 'v1', caption: 'c', body: 'b' }],
  })
  const html = makeMemoir('html', {
    title: 'Notes',
    assets: [{ id: 'h1', name: 'h.png', dataUrl: dataUrl('text/html', seededBytes(40, 1)), width: 1, height: 1 }],
    sections: [{ id: 's1', assetId: 'h1', caption: 'c', body: 'b' }],
  })
  const badAudio = makeMemoir('audio', { title: 'Song day', musicTrack: { kind: 'audio', name: 'Hum', dataUrl: 'https://example.com/a.mp3' } })
  const badBase64 = makeMemoir('b64', {
    title: 'Damaged',
    assets: [{ id: 'd1', name: 'd.jpg', dataUrl: 'data:image/jpeg;base64,@@@@@', width: 1, height: 1 }],
    sections: [{ id: 's1', assetId: 'd1', caption: 'c', body: 'b' }],
  })
  const untitled = { id: 'no-title', nonsense: true }

  const result = await createLibraryBackup(
    [good1, noPhotoData as unknown as Memoir, remote, svg, html, badAudio, badBase64, untitled as unknown as Memoir, good2],
    NOW,
  )
  assert.deepEqual(result.skipped.map((item) => item.title), ['Beach day', 'Garden', 'Drawing', 'Notes', 'Song day', 'Damaged', 'no-title'])
  const reason = (title: string) => result.skipped.find((item) => item.title === title)?.reason ?? ''
  assert.match(reason('Beach day'), /photo 1/i)
  assert.match(reason('Beach day'), /wave\.jpg/)
  assert.match(reason('Garden'), /photo 2/i)
  assert.match(reason('Garden'), /far\.jpg/)
  assert.match(reason('Garden'), /link/i)
  assert.match(reason('Drawing'), /logo\.svg/)
  assert.match(reason('Drawing'), /svg/i)
  assert.match(reason('Notes'), /text\/html/)
  assert.match(reason('Song day'), /audio/i)
  assert.match(reason('Damaged'), /photo 1/i)

  const restored = await readLibraryBackup(result.blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [good1, good2])
  }
  // Nothing in the archive refers to a skipped memoir.
  const paths = unzip(await bytesOf(result.blob)).map((entry) => entry.path)
  assert.equal(paths.filter((path) => path.startsWith('memoirs/')).length, 2)
})

test('when every memoir fails, creating throws and names them', async () => {
  const a = { ...makeMemoir('a', { title: 'Alpha' }), assets: [{ id: 'a1', name: 'a.jpg', width: 1, height: 1 }] }
  await assert.rejects(createLibraryBackup([a as unknown as Memoir], NOW), /Alpha/)
  // An empty library is not a failure.
  const empty = await createLibraryBackup([], NOW)
  assert.deepEqual(empty.skipped, [])
})

test('any image or audio type the app loaded is packed, and the restored data URL keeps its type', async () => {
  const memoir = makeMemoir('types', {
    assets: [
      { id: 'a1', name: 'a.bmp', dataUrl: dataUrl('image/bmp', seededBytes(60, 1)), width: 1, height: 1 },
      { id: 'a2', name: 'a.heic', dataUrl: dataUrl('image/heic', seededBytes(60, 2)), width: 1, height: 1 },
      { id: 'a3', name: 'a.tiff', dataUrl: dataUrl('image/x-tiff+weird', seededBytes(60, 3)), width: 1, height: 1 },
    ],
    sections: [{ id: 's1', assetId: 'a1', caption: 'c', body: 'b' }],
    musicTrack: { kind: 'audio', name: 'AIFF', dataUrl: dataUrl('audio/x-aiff', seededBytes(60, 4)) },
  })
  const blob = await backup([memoir], NOW)
  const restored = await readLibraryBackup(blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [memoir])
    for (const item of restored.memoirs[0].assets) {
      assert.match(item.dataUrl, /^data:image\/[a-z0-9.+-]+;base64,/)
    }
    const track = restored.memoirs[0].musicTrack
    assert.ok(track && track.kind === 'audio' && track.dataUrl.startsWith('data:audio/'))
  }
})

test('restored bytes only ever become an image or audio data URL', async () => {
  const good = await backup(
    [makeMemoir('au', { musicTrack: { kind: 'audio', name: 'a', dataUrl: dataUrl('audio/mpeg', seededBytes(50, 3)) } })],
    NOW,
  )
  const types = ['text/html', 'application/javascript', 'image/svg+xml', 'image/svg', 'IMAGE/PNG', 'image/png; charset=x', 'image/', 'image', '../image/png', 'data:image/png']
  for (const mimeType of types) {
    const asPhoto = await tamper(good, ({ json, setJson }) => {
      const memoir = json('memoirs/000001.json')
      ;(memoir.assets as Json[])[0].mimeType = mimeType
      setJson('memoirs/000001.json', memoir)
    })
    await expectRejected(asPhoto)
    const asAudio = await tamper(good, ({ json, setJson }) => {
      const memoir = json('memoirs/000001.json')
      ;(memoir.musicTrack as Json).mimeType = mimeType
      setJson('memoirs/000001.json', memoir)
    })
    await expectRejected(asAudio)
  }
  // A photo that carries an audio type is refused too.
  const swapped = await tamper(good, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    ;(memoir.assets as Json[])[0].mimeType = 'audio/mpeg'
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(swapped)
})

test('a broken photo comes back as it was: image bytes are not inspected', async () => {
  const memoir = makeMemoir('broken-bytes', {
    assets: [{ id: 'a1', name: 'a.png', dataUrl: dataUrl('image/png', encoder.encode('this is not a png')), width: 99999, height: 99999 }],
    sections: [{ id: 's1', assetId: 'a1', caption: 'c', body: 'b' }],
  })
  const restored = await readLibraryBackup(await backup([memoir], NOW))
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [memoir])
  }
})

test('soundtrack links: a long non-ASCII link keeps its track through backup and restore', async () => {
  const url = `https://example.com/${'é'.repeat(100)}`
  const memoir = parseMemoir({ ...makeMemoir('link'), musicTrack: { kind: 'link', name: 'Long', url, provider: 'web' } }) as Memoir
  assert.equal(memoir.musicTrack?.kind, 'link')
  const restored = await readLibraryBackup(await backup([memoir], NOW))
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [memoir])
  }
})

test('a restore that would drop a soundtrack link or audio is refused', async () => {
  const withLink = await backup([makeMemoir('l', { musicTrack: { kind: 'link', name: 'S', url: 'https://example.com/s', provider: 'web' } })], NOW)
  for (const track of [
    { kind: 'link', name: 'S', url: 'ftp://example.com/s' },
    { kind: 'link', name: 'S', url: 'not a url' },
    { kind: 'link', name: 'S' },
  ]) {
    const dropped = await tamper(withLink, ({ json, setJson }) => {
      const memoir = json('memoirs/000001.json')
      memoir.musicTrack = track
      setJson('memoirs/000001.json', memoir)
    })
    await expectRejected(dropped)
  }

  const withAudio = await backup([makeMemoir('a', { musicTrack: { kind: 'audio', name: 'A', dataUrl: dataUrl('audio/mpeg', seededBytes(30, 1)) } })], NOW)
  const unknownKind = await tamper(withAudio, ({ json, setJson }) => {
    const memoir = json('memoirs/000001.json')
    ;(memoir.musicTrack as Json).kind = 'cassette'
    setJson('memoirs/000001.json', memoir)
  })
  await expectRejected(unknownKind)
})

test('an unreadable soundtrack skips only its memoir when creating', async () => {
  const bad = { ...makeMemoir('bad', { title: 'Bad song' }), musicTrack: { kind: 'link', name: 'x', url: 'ftp://nope' } }
  const result = await createLibraryBackup([bad as unknown as Memoir, makeMemoir('fine', { title: 'Fine' })], NOW)
  assert.deepEqual(result.skipped.map((item) => item.title), ['Bad song'])
  assert.match(result.skipped[0].reason, /soundtrack/i)
})

function spyOn(blob: Blob, reads: number[]): Blob {
  return {
    size: blob.size,
    slice(start?: number, end?: number) {
      const part = blob.slice(start, end)
      return {
        arrayBuffer: () => {
          reads.push(part.size)
          return part.arrayBuffer()
        },
      }
    },
  } as unknown as Blob
}

test('reading charges its budget before reading, decoding or parsing an entry', async () => {
  const blob = await backup([makePhotoMemoir('budget', 20_000, 3)], NOW)
  const reads: number[] = []

  const error = await expectRejected(spyOn(blob, reads), /more data than its file size allows/i, { maxDecodedBytes: 3000 })
  assert.ok(error)
  // Only the end record and the directory were read; the 60 KB of photos and the manifest were not.
  assert.ok(Math.max(...reads) < 3000, `largest read ${Math.max(...reads)}`)
  assert.ok(reads.reduce((sum, value) => sum + value, 0) < 5000)
})

test('the decoded budget counts what is retained: the smallest budget that works covers every data URL', async () => {
  const memoirs = [makePhotoMemoir('r1', 3000, 2, 1), makePhotoMemoir('r2', 5000, 1, 2)]
  const blob = await backup(memoirs, NOW)
  const retained = memoirs.reduce((sum, memoir) => sum + memoir.assets.reduce((inner, asset) => inner + asset.dataUrl.length, 0), 0)

  let low = 0
  let high = blob.size * 2
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    const result = await readLibraryBackup(blob, { maxDecodedBytes: mid })
    if (result.ok) {
      high = mid
    } else {
      low = mid + 1
    }
  }
  assert.ok(low >= retained, `minimum budget ${low} must cover ${retained} retained characters`)
  assert.ok(low < retained * 1.5)
  assert.equal((await readLibraryBackup(blob, { maxDecodedBytes: low - 1 })).ok, false)

  // Creating applies the same rule: whatever it writes within a limit can be read within that limit.
  for (const limit of [0, 500, Math.floor(low * 0.7), low - 1, low, low + 10, blob.size * 3]) {
    const created = await createLibraryBackup(memoirs, NOW, { maxDecodedBytes: limit }).catch(() => null)
    if (created) {
      const restored = await readLibraryBackup(created.blob, { maxDecodedBytes: limit })
      assert.equal(restored.ok, true, `limit ${limit}`)
      if (restored.ok) {
        assert.equal(restored.memoirs.length + created.skipped.length, memoirs.length)
      }
    }
  }
  await assert.rejects(createLibraryBackup(memoirs, NOW, { maxDecodedBytes: low - 1 }))
  assert.equal((await createLibraryBackup(memoirs, NOW, { maxDecodedBytes: low })).skipped.length, 0)
})

test('a memoir that does not fit the decoded budget is skipped with a reason, the rest still back up', async () => {
  const small = makeMemoir('small', { title: 'Small' })
  const big = makePhotoMemoir('big', 40_000, 2)
  const smallOnly = await backup([small], NOW)
  const readsFine = await readLibraryBackup(smallOnly, { maxDecodedBytes: smallOnly.size * 2 })
  assert.equal(readsFine.ok, true)

  const result = await createLibraryBackup([small, { ...big, title: 'Big' }], NOW, { maxDecodedBytes: smallOnly.size * 2 })
  assert.deepEqual(result.skipped.map((item) => item.title), ['Big'])
  assert.match(result.skipped[0].reason, /too large/i)
  const restored = await readLibraryBackup(result.blob, { maxDecodedBytes: smallOnly.size * 2 })
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [small])
  }
})

test('manifest and memoir JSON are capped at 16 MiB and never read when larger', async () => {
  const good = await smallBackup()
  const padding = 'a'.repeat(17 * 1024 * 1024)
  for (const target of ['manifest', 'memoir'] as const) {
    const huge = await tamper(good, ({ manifest, json, setJson }) => {
      if (target === 'manifest') {
        manifest.padding = padding
      } else {
        const memoir = json('memoirs/000001.json')
        memoir.padding = padding
        setJson('memoirs/000001.json', memoir)
      }
    })
    const reads: number[] = []
    await expectRejected(spyOn(huge, reads))
    assert.ok(Math.max(...reads) < 1024 * 1024, `${target}: largest read ${Math.max(...reads)}`)
  }
})

/* ---------- sealed memoirs: the envelope and manifest version 2 (docs/19 3.10) ---------- */

const SEALED_DAY = '2031-01-01'

function sealedMemoir(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return makeMemoir(id, { title: `Secret ${id}`, sealedUntil: SEALED_DAY, ...overrides })
}

async function unpack(blob: Blob) {
  const entries = unzip(await bytesOf(blob))
  const manifest = JSON.parse(decoder.decode(entries[entries.length - 1].content)) as Json
  const file = (path: string) => JSON.parse(decoder.decode(entries.find((entry) => entry.path === path)!.content)) as Json
  return { entries, manifest, file }
}

test('a sealed memoir is written as the envelope, with its photos and audio replaced inside it', async () => {
  const withAudio = sealedMemoir('s', { musicTrack: { kind: 'audio', name: 'Hum', dataUrl: dataUrl('audio/mpeg', seededBytes(900, 5)) } })
  const { manifest, file, entries } = await unpack(await backup([withAudio], NOW))

  assert.equal(manifest.version, 2)
  const envelope = file('memoirs/000001.json')
  assert.deepEqual(Object.keys(envelope).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.equal(envelope.sealedUntil, SEALED_DAY)
  const sealed = envelope.sealed as { v: number; memoir: Json }
  assert.equal(sealed.v, 1)
  assert.equal(sealed.memoir.title, 'Secret s')
  assert.equal(sealed.memoir.sealedUntil, SEALED_DAY)
  const photos = sealed.memoir.assets as Json[]
  assert.equal(photos.length, withAudio.assets.length)
  for (const photo of photos) {
    assert.match(String(photo.file), /^blobs\/000001-photo-\d{4}\./)
    assert.equal('dataUrl' in photo, false)
  }
  assert.equal((sealed.memoir.musicTrack as Json).file, 'blobs/000001-audio.mp3')
  assert.deepEqual(
    (manifest.memoirs as Json[])[0].blobs,
    entries.filter((entry) => entry.path.startsWith('blobs/')).map((entry) => entry.path),
  )
  // Nothing outside the envelope names the memoir, and no build that only knows plain memoirs accepts the file.
  assert.equal(parseMemoir(envelope), null)
  assert.equal(JSON.stringify(Object.fromEntries(Object.entries(envelope).filter(([key]) => key !== 'sealed'))).includes('Secret'), false)
})

test('a library with no sealed memoir stays manifest version 1 and writes no envelope', async () => {
  const { manifest, file } = await unpack(await backup([makeMemoir('a'), makeMemoir('b')], NOW))
  assert.equal(manifest.version, LIBRARY_BACKUP_VERSION)
  assert.equal(LIBRARY_BACKUP_VERSION, 1)
  assert.equal('sealed' in file('memoirs/000001.json'), false)
  assert.equal('sealedUntil' in file('memoirs/000001.json'), false)
})

test('one sealed memoir makes the whole file version 2, and a memoir that is sealed no longer keeps a plain seal date', async () => {
  const { manifest, file } = await unpack(await backup([makeMemoir('open'), sealedMemoir('closed')], NOW))
  assert.equal(manifest.version, 2)
  assert.equal('sealed' in file('memoirs/000001.json'), false)
  assert.equal('sealed' in file('memoirs/000002.json'), true)
  // Every file is either a plain memoir without a seal key, or an envelope. Never a plain memoir with a seal date.
  for (const path of ['memoirs/000001.json', 'memoirs/000002.json']) {
    const json = file(path)
    assert.equal('sealed' in json || !('sealedUntil' in json), true, path)
  }
})

test('a sealed memoir round-trips out of the envelope as a plain memoir, with its photos and seal', async () => {
  const memoirs = [makePhotoMemoir('p', 600, 2), sealedMemoir('s', { feeling: 'good', people: ['Mum'] }), sealedMemoir('past', { sealedUntil: '2000-01-01' })]
  const result = await readLibraryBackup(await backup(memoirs, NOW))
  assert.ok(result.ok)
  assert.equal('skippedSealed' in result, false)
  // The one whose day has come is still written as an envelope: a backup never settles a capsule.
  assert.deepEqual(result.memoirs, [parseMemoir(memoirs[0]), parseMemoir(memoirs[1]), parseMemoir(memoirs[2])])
  assert.equal(result.memoirs[2].sealedUntil, '2000-01-01')
  assert.equal('capsuleOpenedOn' in result.memoirs[2], false)
  assert.equal(result.memoirs.every((memoir) => !('sealed' in memoir)), true)
  assert.equal(result.memoirs[1].sealedUntil, SEALED_DAY)
})

test('the reader accepts versions 1 and 2 and refuses anything above 2', async () => {
  const sealed = await backup([sealedMemoir('s')], NOW)
  assert.ok((await readLibraryBackup(sealed)).ok)
  const asOne = await tamper(sealed, ({ manifest }) => { manifest.version = 1 })
  assert.ok((await readLibraryBackup(asOne)).ok, 'an envelope is read whatever version the file says')
  const plainAsTwo = await tamper(await smallBackup(), ({ manifest }) => { manifest.version = 2 })
  assert.ok((await readLibraryBackup(plainAsTwo)).ok)
  for (const version of [3, 99]) {
    const tooNew = await tamper(sealed, ({ manifest }) => { manifest.version = version })
    await expectRejected(tooNew, /different version/i)
  }
})

test('a backup that an older build wrote with a plain seal date is still read, and the seal kept', async () => {
  const blob = await backup([makeMemoir('first'), makeMemoir('second')], NOW)
  const old = await tamper(blob, ({ json, setJson }) => {
    setJson('memoirs/000001.json', { ...json('memoirs/000001.json'), sealedUntil: SEALED_DAY })
  })
  const result = await readLibraryBackup(old)
  assert.ok(result.ok)
  assert.deepEqual(result.memoirs.map(({ id, sealedUntil }) => [id, sealedUntil]), [['first', SEALED_DAY], ['second', undefined]])
  assert.equal('skippedSealed' in result, false)
})

test('a record whose seal this build cannot read is skipped and counted, and the others are restored', async () => {
  const blob = await backup([makeMemoir('first'), makeMemoir('second'), sealedMemoir('third'), sealedMemoir('fourth')], NOW)
  const damaged = await tamper(blob, ({ json, setJson }) => {
    // 1: a day this build cannot interpret. 3: an envelope of a later format.
    setJson('memoirs/000001.json', { ...json('memoirs/000001.json'), sealedUntil: 'a value from the future' })
    const later = json('memoirs/000003.json') as { sealed: Json }
    setJson('memoirs/000003.json', { ...later, sealed: { ...later.sealed, v: 2 } })
  })
  const result = await readLibraryBackup(damaged)
  assert.ok(result.ok)
  assert.deepEqual(result.memoirs.map(({ id }) => id), ['second', 'fourth'])
  assert.equal(result.skippedSealed, 2)
})

test('an envelope that does not match the memoir inside it is skipped and counted, never opened', async () => {
  const blob = await backup([sealedMemoir('a'), sealedMemoir('b'), sealedMemoir('c'), makeMemoir('d')], NOW)
  const tampered = await tamper(blob, ({ json, setJson }) => {
    setJson('memoirs/000001.json', { ...json('memoirs/000001.json'), sealedUntil: '2040-01-01' })
    const second = json('memoirs/000002.json') as { sealed: { memoir: Json } }
    setJson('memoirs/000002.json', { ...second, sealed: { v: 1, memoir: { ...second.sealed.memoir, sealedUntil: undefined } } })
    const third = json('memoirs/000003.json') as { sealed: Json }
    setJson('memoirs/000003.json', { ...third, sealed: { v: 1 } })
  })
  const result = await readLibraryBackup(tampered)
  assert.ok(result.ok)
  assert.deepEqual(result.memoirs.map(({ id }) => id), ['d'])
  // A damaged envelope is counted on its own, not as one a newer Memoir sealed.
  assert.equal(result.skippedUnreadable, 3)
  assert.equal('skippedSealed' in result, false)
})

test('an envelope whose photo is missing from the file is a damaged backup, not a skipped record', async () => {
  const blob = await backup([sealedMemoir('a')], NOW)
  const damaged = await tamper(blob, ({ json, setJson }) => {
    const envelope = json('memoirs/000001.json') as { sealed: { memoir: { assets: Json[] } } }
    envelope.sealed.memoir.assets[0].file = 'blobs/999999-missing.jpg'
    setJson('memoirs/000001.json', envelope)
  })
  await expectRejected(damaged)
})

test('creating a backup skips a record whose seal it cannot read, without naming it', async () => {
  const unreadable = { ...makeMemoir('sealed', { title: 'Secret title' }), sealedUntil: 'a value from the future' }
  const inEnvelope = { id: 'env', title: 'Other secret', sealed: { v: 1, memoir: {} } }
  const result = await createLibraryBackup([unreadable as unknown as Memoir, inEnvelope as unknown as Memoir, makeMemoir('plain')], NOW)

  assert.equal(result.skipped.length, 2)
  assert.equal(JSON.stringify(result.skipped).includes('secret'), false)
  assert.equal(JSON.stringify(result.skipped).includes('Secret'), false)
  const back = await readLibraryBackup(result.blob)
  assert.ok(back.ok)
  assert.deepEqual(back.memoirs.map(({ id }) => id), ['plain'])
})

test('mergeLibrary still refuses an incoming envelope, and takes a plain memoir with a seal', () => {
  const existing = [makeMemoir('a')]
  const envelope = { id: 'b', createdAt: 'x', updatedAt: 'y', sealedUntil: SEALED_DAY, sealed: { v: 1, memoir: {} } } as unknown as Memoir
  assert.throws(() => mergeLibrary(existing, [envelope]), /couldn't be read/)
  const merged = mergeLibrary(existing, [sealedMemoir('b')])
  assert.deepEqual(merged.memoirs.map(({ id }) => id), ['a', 'b'])
  assert.equal(merged.memoirs[1].sealedUntil, SEALED_DAY)
})

test('a library whose capsules have all been opened is a version 1 file again; an unsettled envelope past its day keeps version 2', async () => {
  const opened = makeMemoir('opened', { capsuleOpenedOn: '2000-01-01' })
  const alreadyPlain = makeMemoir('plain', { capsuleOpenedOn: '2001-02-03' })
  const { manifest, file } = await unpack(await backup([opened, alreadyPlain], NOW))
  assert.equal(manifest.version, 1)
  const json = file('memoirs/000001.json')
  assert.equal('sealed' in json, false)
  assert.equal('sealedUntil' in json, false)
  assert.equal(json.capsuleOpenedOn, '2000-01-01')
  assert.equal(file('memoirs/000002.json').capsuleOpenedOn, '2001-02-03')
  // A capsule whose day has come but that was never opened is written as the envelope it is stored as.
  const past = await unpack(await backup([opened, sealedMemoir('past', { sealedUntil: '2000-01-01' })], NOW))
  assert.equal(past.manifest.version, 2)
  assert.equal('sealed' in past.file('memoirs/000002.json'), true)
  assert.equal('capsuleOpenedOn' in past.file('memoirs/000002.json'), false)
  // And one still ahead does the same.
  const { manifest: mixed } = await unpack(await backup([opened, sealedMemoir('closed')], NOW))
  assert.equal(mixed.version, 2)
})

test('an envelope whose inner memoir has another id is damaged: counted on its own, never restored', async () => {
  const blob = await backup([sealedMemoir('a'), makeMemoir('b')], NOW)
  const tampered = await tamper(blob, ({ json, setJson }) => {
    const envelope = json('memoirs/000001.json') as { sealed: { memoir: Json } }
    setJson('memoirs/000001.json', { ...envelope, sealed: { v: 1, memoir: { ...envelope.sealed.memoir, id: 'another' } } })
  })
  const result = await readLibraryBackup(tampered)
  assert.ok(result.ok)
  assert.deepEqual(result.memoirs.map(({ id }) => id), ['b'])
  assert.equal(result.skippedUnreadable, 1)
})

test('mergeLibrary does not let a copy with no seal replace a stored sealed memoir, however new', () => {
  const stored = sealedMemoir('a', { updatedAt: '2026-01-01T00:00:00.000Z' })
  const copy = makeMemoir('a', { title: 'Newer and open', updatedAt: '2027-01-01T00:00:00.000Z' })
  const merged = mergeLibrary([stored], [copy])
  assert.equal(merged.updated, 0)
  assert.equal(merged.unchanged, 1)
  assert.equal(merged.memoirs[0], stored)
  const sealedCopy = sealedMemoir('a', { title: 'Newer and sealed', updatedAt: '2027-01-01T00:00:00.000Z' })
  assert.equal(mergeLibrary([stored], [sealedCopy]).updated, 1)
})
