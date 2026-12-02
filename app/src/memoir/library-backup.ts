import { PORTABLE_MEMOIR_FORMAT, parseMemoir, type Memoir } from '../../../packages/memoir-core/index.mjs'

/*
 * Library backup: one stored (uncompressed) ZIP32 file.
 *
 *   memoirs/000001.json            memoir 1, photos and audio replaced by references
 *   blobs/000001-photo-0001.jpg    each photo or audio file, stored once, named by position
 *   blobs/000001-audio.mp3
 *   memoirs/000002.json
 *   ...
 *   manifest.json                  always last; lists every other file with its size and CRC
 *
 * Writing builds one Blob per memoir and joins the Blobs, so about one memoir of bytes is
 * held at a time. Reading slices the file entry by entry. The manifest, the local headers and
 * the central directory must all describe exactly the same files, laid out end to end.
 */

export const LIBRARY_BACKUP_FORMAT = 'com.memoir.library-backup' as const
export const LIBRARY_BACKUP_VERSION = 1 as const
export const LIBRARY_BACKUP_MIME = 'application/zip' as const

/** ZIP32 holds at most 65,535 entries (the manifest is one) and files under 4 GiB. */
export const ZIP32_MAX_ENTRIES = 0xffff
export const ZIP32_MAX_BYTES = 0xfffffffe
/** No single file inside a backup may be larger than this. */
export const MAX_BACKUP_ENTRY_BYTES = 256 * 1024 * 1024

export type LibraryBackupLimits = {
  /** Most entries in the archive, manifest included. Never more than ZIP32_MAX_ENTRIES. */
  maxEntries?: number
  /** Largest archive in bytes. Never more than ZIP32_MAX_BYTES. */
  maxBytes?: number
  /** Most decoded characters reading may produce. Defaults to a multiple of the file's real size. */
  maxDecodedBytes?: number
}

export type LibraryBackupReadResult =
  | {
      ok: true
      createdAt: string
      memoirs: Memoir[]
    }
  | {
      ok: false
      error: string
    }

export type LibraryMergeResult = {
  memoirs: Memoir[]
  added: number
  updated: number
  unchanged: number
}

type ManifestFile = {
  path: string
  size: number
  crc32: number
}

type ManifestMemoir = {
  id: string
  updatedAt: string
  path: string
  blobs: string[]
}

type LibraryBackupManifest = {
  format: typeof LIBRARY_BACKUP_FORMAT
  version: typeof LIBRARY_BACKUP_VERSION
  createdAt: string
  memoirCount: number
  memoirs: ManifestMemoir[]
  files: ManifestFile[]
}

type CentralEntry = {
  path: string
  nameBytes: Uint8Array
  crc: number
  size: number
  offset: number
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const END_OF_CENTRAL_DIR_SIG = 0x06054b50
const ZIP_VERSION = 20
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const ZIP_TIME = 0
const ZIP_DATE = 33
const LOCAL_HEADER_BYTES = 30
const CENTRAL_HEADER_BYTES = 46
const END_RECORD_BYTES = 22
const MAX_NAME_BYTES = 255
const MANIFEST_PATH = 'manifest.json'
const MEMOIR_DIR = 'memoirs/'
const BLOB_DIR = 'blobs/'

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}

const AUDIO_TYPES: Readonly<Record<string, string>> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
}

const MSG_DAMAGED = "This backup file is damaged or isn't a valid Memoir library backup. Nothing was changed."
const MSG_TOO_LARGE_TO_READ = 'This backup file is too large to restore. Nothing was changed.'
const MSG_TOO_LARGE_TO_WRITE =
  'Your library is too large for one backup file (the limit is just under 4 GiB). Nothing was saved.'
const MSG_TOO_MANY_TO_WRITE =
  'Your library has too many photos and memoirs for one backup file (the limit is 65,535 files). Nothing was saved.'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

class BackupError extends Error {}

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n += 1) {
  let c = n
  for (let k = 0; k < 8; k += 1) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  }
  crcTable[n] = c >>> 0
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crcTable[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toValidDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function parseTimestampMs(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

function resolveLimits(limits?: LibraryBackupLimits): { maxEntries: number; maxBytes: number; maxDecodedBytes: number | null } {
  const pick = (value: unknown, ceiling: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.floor(value), ceiling) : ceiling
  return {
    maxEntries: pick(limits?.maxEntries, ZIP32_MAX_ENTRIES),
    maxBytes: pick(limits?.maxBytes, ZIP32_MAX_BYTES),
    maxDecodedBytes:
      typeof limits?.maxDecodedBytes === 'number' && Number.isFinite(limits.maxDecodedBytes) && limits.maxDecodedBytes >= 0
        ? Math.floor(limits.maxDecodedBytes)
        : null,
  }
}

function isSafeArchivePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function lookupType(types: Readonly<Record<string, string>>, mimeType: string): string | undefined {
  return Object.hasOwn(types, mimeType) ? types[mimeType] : undefined
}

function omitKeys(record: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)))
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, '0')
}

/* ---------- base64 ---------- */

function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    return null
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  // A multiple of three bytes per chunk means no padding appears before the last chunk.
  const chunkBytes = 3 * 8192
  const pieces: string[] = []
  for (let start = 0; start < bytes.length; start += chunkBytes) {
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(start, start + chunkBytes))))
  }
  return pieces.join('')
}

type PackagedBlob = { mimeType: string; extension: string; bytes: Uint8Array }

function packageDataUrl(
  dataUrl: unknown,
  allowed: Readonly<Record<string, string>>,
): PackagedBlob | null {
  if (typeof dataUrl !== 'string') {
    return null
  }
  const split = dataUrl.indexOf(';base64,')
  if (!dataUrl.startsWith('data:') || split < 0) {
    return null
  }
  const mimeType = dataUrl.slice(5, split).toLowerCase()
  const extension = lookupType(allowed, mimeType)
  if (!extension) {
    return null
  }
  const bytes = base64ToBytes(dataUrl.slice(split + 8))
  if (!bytes || bytes.byteLength === 0) {
    return null
  }
  return { mimeType, extension, bytes }
}

/* ---------- writing ---------- */

type WriterState = {
  offset: number
  entryCount: number
  central: Uint8Array[]
  files: ManifestFile[]
  maxEntries: number
  maxBytes: number
}

function addEntry(state: WriterState, sink: Uint8Array[], path: string, content: Uint8Array, isManifest = false): void {
  if (content.byteLength > MAX_BACKUP_ENTRY_BYTES) {
    throw new Error('One photo or memoir is too large to include in a backup. Nothing was saved.')
  }
  if (state.entryCount + 1 > state.maxEntries) {
    throw new Error(MSG_TOO_MANY_TO_WRITE)
  }
  const nameBytes = textEncoder.encode(path)
  const crc = crc32(content)

  const local = new Uint8Array(LOCAL_HEADER_BYTES)
  const lv = new DataView(local.buffer)
  lv.setUint32(0, LOCAL_FILE_HEADER_SIG, true)
  lv.setUint16(4, ZIP_VERSION, true)
  lv.setUint16(6, ZIP_FLAG_UTF8, true)
  lv.setUint16(8, ZIP_METHOD_STORE, true)
  lv.setUint16(10, ZIP_TIME, true)
  lv.setUint16(12, ZIP_DATE, true)
  lv.setUint32(14, crc, true)
  lv.setUint32(18, content.byteLength, true)
  lv.setUint32(22, content.byteLength, true)
  lv.setUint16(26, nameBytes.byteLength, true)
  lv.setUint16(28, 0, true)

  const central = new Uint8Array(CENTRAL_HEADER_BYTES)
  const cv = new DataView(central.buffer)
  cv.setUint32(0, CENTRAL_DIR_HEADER_SIG, true)
  cv.setUint16(4, ZIP_VERSION, true)
  cv.setUint16(6, ZIP_VERSION, true)
  cv.setUint16(8, ZIP_FLAG_UTF8, true)
  cv.setUint16(10, ZIP_METHOD_STORE, true)
  cv.setUint16(12, ZIP_TIME, true)
  cv.setUint16(14, ZIP_DATE, true)
  cv.setUint32(16, crc, true)
  cv.setUint32(20, content.byteLength, true)
  cv.setUint32(24, content.byteLength, true)
  cv.setUint16(28, nameBytes.byteLength, true)
  cv.setUint32(42, state.offset, true)
  state.central.push(central, nameBytes)

  sink.push(local, nameBytes, content)
  state.offset += LOCAL_HEADER_BYTES + nameBytes.byteLength + content.byteLength
  state.entryCount += 1
  if (!isManifest) {
    state.files.push({ path, size: content.byteLength, crc32: crc })
  }
  if (state.offset > state.maxBytes) {
    throw new Error(MSG_TOO_LARGE_TO_WRITE)
  }
}

let lastYield = 0

async function yieldToBrowser(): Promise<void> {
  const now = Date.now()
  if (now - lastYield < 16) {
    return
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  lastYield = Date.now()
}

export function buildLibraryBackupFileName(now: Date | string | number = new Date()): string {
  const date = toValidDate(now)
  if (!date) {
    return 'memoir-library.zip'
  }
  const year = String(date.getFullYear()).padStart(4, '0')
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `memoir-library-${year}-${month}-${day}.zip`
}

export async function createLibraryBackup(
  memoirs: readonly Memoir[],
  now: Date | string | number = new Date(),
  limits?: LibraryBackupLimits,
): Promise<Blob> {
  const resolved = resolveLimits(limits)
  const backupDate = toValidDate(now)
  if (!backupDate) {
    throw new Error('Backup time must be a valid date.')
  }
  if (!Array.isArray(memoirs)) {
    throw new Error('Memoirs list is invalid.')
  }

  const state: WriterState = {
    offset: 0,
    entryCount: 0,
    central: [],
    files: [],
    maxEntries: resolved.maxEntries,
    maxBytes: resolved.maxBytes,
  }
  const pieces: Blob[] = []
  const manifestMemoirs: ManifestMemoir[] = []

  for (let index = 0; index < memoirs.length; index += 1) {
    const parsed = parseMemoir(memoirs[index])
    if (!parsed) {
      throw new Error("One of your memoirs is incomplete and couldn't be backed up. Nothing was saved.")
    }
    const label = parsed.title || parsed.id
    if (isRecord(memoirs[index]) && memoirs[index].musicTrack != null && !parsed.musicTrack) {
      throw new Error(`The soundtrack in "${label}" isn't valid, so it can't be backed up. Nothing was saved.`)
    }
    const number = pad(index + 1, 6)

    const blobs: Array<{ path: string; bytes: Uint8Array }> = []
    const assets = parsed.assets.map((asset, assetIndex) => {
      const packaged = packageDataUrl(asset.dataUrl, IMAGE_TYPES)
      if (!packaged) {
        throw new Error(
          `A photo in "${label}" isn't saved inside the memoir (or isn't a supported image), so it can't be backed up. Nothing was saved.`,
        )
      }
      const path = `${BLOB_DIR}${number}-photo-${pad(assetIndex + 1, 4)}.${packaged.extension}`
      blobs.push({ path, bytes: packaged.bytes })
      return { id: asset.id, name: asset.name, width: asset.width, height: asset.height, file: path, mimeType: packaged.mimeType }
    })

    let musicTrack: unknown = parsed.musicTrack
    if (parsed.musicTrack?.kind === 'audio') {
      const packaged = packageDataUrl(parsed.musicTrack.dataUrl, AUDIO_TYPES)
      if (!packaged) {
        throw new Error(
          `The audio in "${label}" isn't saved inside the memoir (or isn't a supported type), so it can't be backed up. Nothing was saved.`,
        )
      }
      const path = `${BLOB_DIR}${number}-audio.${packaged.extension}`
      blobs.push({ path, bytes: packaged.bytes })
      musicTrack = { kind: 'audio', name: parsed.musicTrack.name, file: path, mimeType: packaged.mimeType }
    }

    const memoirPath = `${MEMOIR_DIR}${number}.json`
    const memoirJson: Record<string, unknown> = { ...parsed, assets }
    if (musicTrack !== undefined) {
      memoirJson.musicTrack = musicTrack
    }

    const sink: Uint8Array[] = []
    addEntry(state, sink, memoirPath, textEncoder.encode(`${JSON.stringify(memoirJson)}\n`))
    for (const blob of blobs) {
      addEntry(state, sink, blob.path, blob.bytes)
    }
    // Hand the bytes to the Blob now so they can be released before the next memoir.
    pieces.push(new Blob(sink as BlobPart[]))

    manifestMemoirs.push({
      id: parsed.id,
      updatedAt: parsed.updatedAt,
      path: memoirPath,
      blobs: blobs.map((blob) => blob.path),
    })
    await yieldToBrowser()
  }

  const manifest: LibraryBackupManifest = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    createdAt: backupDate.toISOString(),
    memoirCount: manifestMemoirs.length,
    memoirs: manifestMemoirs,
    files: state.files,
  }
  const tail: Uint8Array[] = []
  addEntry(state, tail, MANIFEST_PATH, textEncoder.encode(`${JSON.stringify(manifest)}\n`), true)

  const centralOffset = state.offset
  let centralSize = 0
  for (const part of state.central) {
    centralSize += part.byteLength
  }
  if (centralOffset + centralSize + END_RECORD_BYTES > resolved.maxBytes) {
    throw new Error(MSG_TOO_LARGE_TO_WRITE)
  }

  const end = new Uint8Array(END_RECORD_BYTES)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, END_OF_CENTRAL_DIR_SIG, true)
  ev.setUint16(8, state.entryCount, true)
  ev.setUint16(10, state.entryCount, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, centralOffset, true)

  return new Blob([...pieces, ...(tail as BlobPart[]), ...(state.central as BlobPart[]), end as BlobPart], {
    type: LIBRARY_BACKUP_MIME,
  })
}

/* ---------- reading ---------- */

async function readRange(file: Blob, start: number, end: number): Promise<Uint8Array> {
  const buffer = await file.slice(start, end).arrayBuffer()
  if (buffer.byteLength !== end - start) {
    throw new BackupError(MSG_DAMAGED)
  }
  return new Uint8Array(buffer)
}

function parseEndRecord(bytes: Uint8Array, fileSize: number, maxEntries: number): { count: number; centralSize: number; centralOffset: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(10, true)
  const centralSize = view.getUint32(12, true)
  const centralOffset = view.getUint32(16, true)
  if (
    view.getUint32(0, true) !== END_OF_CENTRAL_DIR_SIG
    || view.getUint16(4, true) !== 0
    || view.getUint16(6, true) !== 0
    || view.getUint16(8, true) !== count
    || view.getUint16(20, true) !== 0
    || count < 1
    || centralOffset + centralSize + END_RECORD_BYTES !== fileSize
  ) {
    throw new BackupError(MSG_DAMAGED)
  }
  if (count > maxEntries) {
    throw new BackupError(
      `This backup has more files than Memoir can restore (${count.toLocaleString('en-US')}). Nothing was changed.`,
    )
  }
  if (centralSize < count * CENTRAL_HEADER_BYTES || centralSize > count * (CENTRAL_HEADER_BYTES + MAX_NAME_BYTES)) {
    throw new BackupError(MSG_DAMAGED)
  }
  return { count, centralSize, centralOffset }
}

function parseCentralDirectory(bytes: Uint8Array, count: number, centralOffset: number): CentralEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries: CentralEntry[] = []
  const names = new Set<string>()
  let position = 0
  let expectedOffset = 0

  for (let index = 0; index < count; index += 1) {
    if (position + CENTRAL_HEADER_BYTES > bytes.byteLength) {
      throw new BackupError(MSG_DAMAGED)
    }
    const nameLength = view.getUint16(position + 28, true)
    const size = view.getUint32(position + 24, true)
    const offset = view.getUint32(position + 42, true)
    if (
      view.getUint32(position, true) !== CENTRAL_DIR_HEADER_SIG
      || view.getUint16(position + 4, true) !== ZIP_VERSION
      || view.getUint16(position + 6, true) !== ZIP_VERSION
      || view.getUint16(position + 8, true) !== ZIP_FLAG_UTF8
      || view.getUint16(position + 10, true) !== ZIP_METHOD_STORE
      || view.getUint16(position + 12, true) !== ZIP_TIME
      || view.getUint16(position + 14, true) !== ZIP_DATE
      || view.getUint32(position + 20, true) !== size
      || view.getUint16(position + 30, true) !== 0
      || view.getUint16(position + 32, true) !== 0
      || view.getUint16(position + 34, true) !== 0
      || view.getUint16(position + 36, true) !== 0
      || view.getUint32(position + 38, true) !== 0
      || nameLength === 0
      || nameLength > MAX_NAME_BYTES
      || position + CENTRAL_HEADER_BYTES + nameLength > bytes.byteLength
      || size > MAX_BACKUP_ENTRY_BYTES
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
    const nameBytes = bytes.slice(position + CENTRAL_HEADER_BYTES, position + CENTRAL_HEADER_BYTES + nameLength)
    let path: string
    try {
      path = textDecoder.decode(nameBytes)
    } catch {
      throw new BackupError(MSG_DAMAGED)
    }
    if (!isSafeArchivePath(path) || names.has(path)) {
      throw new BackupError(MSG_DAMAGED)
    }
    names.add(path)

    // Entries sit end to end from byte 0 to the central directory: no gaps, no overlap.
    if (offset !== expectedOffset) {
      throw new BackupError(MSG_DAMAGED)
    }
    expectedOffset += LOCAL_HEADER_BYTES + nameLength + size
    entries.push({ path, nameBytes, crc: view.getUint32(position + 16, true), size, offset })
    position += CENTRAL_HEADER_BYTES + nameLength
  }

  if (position !== bytes.byteLength || expectedOffset !== centralOffset) {
    throw new BackupError(MSG_DAMAGED)
  }
  return entries
}

async function readEntry(file: Blob, entry: CentralEntry): Promise<Uint8Array> {
  const headerBytes = LOCAL_HEADER_BYTES + entry.nameBytes.byteLength
  const bytes = await readRange(file, entry.offset, entry.offset + headerBytes + entry.size)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    view.getUint32(0, true) !== LOCAL_FILE_HEADER_SIG
    || view.getUint16(4, true) !== ZIP_VERSION
    || view.getUint16(6, true) !== ZIP_FLAG_UTF8
    || view.getUint16(8, true) !== ZIP_METHOD_STORE
    || view.getUint16(10, true) !== ZIP_TIME
    || view.getUint16(12, true) !== ZIP_DATE
    || view.getUint32(14, true) !== entry.crc
    || view.getUint32(18, true) !== entry.size
    || view.getUint32(22, true) !== entry.size
    || view.getUint16(26, true) !== entry.nameBytes.byteLength
    || view.getUint16(28, true) !== 0
  ) {
    throw new BackupError(MSG_DAMAGED)
  }
  for (let index = 0; index < entry.nameBytes.byteLength; index += 1) {
    if (bytes[LOCAL_HEADER_BYTES + index] !== entry.nameBytes[index]) {
      throw new BackupError(MSG_DAMAGED)
    }
  }
  const data = bytes.subarray(headerBytes)
  if (crc32(data) !== entry.crc) {
    throw new BackupError(MSG_DAMAGED)
  }
  return data
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(textDecoder.decode(bytes))
  } catch {
    throw new BackupError(MSG_DAMAGED)
  }
}

function readManifest(value: unknown): LibraryBackupManifest {
  if (!isRecord(value)) {
    throw new BackupError(MSG_DAMAGED)
  }
  if (value.format === PORTABLE_MEMOIR_FORMAT) {
    throw new BackupError('This is a single memoir file, not a library backup. Use Import a .memoir file instead.')
  }
  if (value.format !== LIBRARY_BACKUP_FORMAT) {
    throw new BackupError("This file isn't a Memoir library backup.")
  }
  if (value.version !== LIBRARY_BACKUP_VERSION) {
    throw new BackupError("This backup was made with a different version of Memoir and can't be restored here.")
  }
  if (
    typeof value.createdAt !== 'string'
    || parseTimestampMs(value.createdAt) === null
    || !Array.isArray(value.memoirs)
    || !Array.isArray(value.files)
    || value.memoirCount !== value.memoirs.length
  ) {
    throw new BackupError(MSG_DAMAGED)
  }

  const memoirs: ManifestMemoir[] = value.memoirs.map((item: unknown) => {
    if (
      !isRecord(item)
      || typeof item.id !== 'string'
      || !item.id
      || typeof item.updatedAt !== 'string'
      || typeof item.path !== 'string'
      || !item.path.startsWith(MEMOIR_DIR)
      || !Array.isArray(item.blobs)
      || !item.blobs.every((blob: unknown) => typeof blob === 'string' && blob.startsWith(BLOB_DIR))
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
    return { id: item.id, updatedAt: item.updatedAt, path: item.path, blobs: [...(item.blobs as string[])] }
  })

  const files: ManifestFile[] = value.files.map((item: unknown) => {
    if (
      !isRecord(item)
      || typeof item.path !== 'string'
      || typeof item.size !== 'number'
      || typeof item.crc32 !== 'number'
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
    return { path: item.path, size: item.size, crc32: item.crc32 }
  })

  return {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    createdAt: value.createdAt,
    memoirCount: memoirs.length,
    memoirs,
    files,
  }
}

function describeMemoirBlobs(json: Record<string, unknown>): Array<{ target: Record<string, unknown>; types: Readonly<Record<string, string>> }> {
  const targets: Array<{ target: Record<string, unknown>; types: Readonly<Record<string, string>> }> = []
  if (!Array.isArray(json.assets)) {
    throw new BackupError(MSG_DAMAGED)
  }
  for (const asset of json.assets) {
    if (!isRecord(asset)) {
      throw new BackupError(MSG_DAMAGED)
    }
    targets.push({ target: asset, types: IMAGE_TYPES })
  }
  if (isRecord(json.musicTrack) && json.musicTrack.kind === 'audio') {
    targets.push({ target: json.musicTrack, types: AUDIO_TYPES })
  }
  return targets
}

async function readLibraryBackupOrThrow(
  file: Blob,
  limits?: LibraryBackupLimits,
): Promise<{ createdAt: string; memoirs: Memoir[] }> {
  const resolved = resolveLimits(limits)
  const size = file.size
  if (size === 0) {
    throw new BackupError('This backup file is empty.')
  }
  if (size > resolved.maxBytes) {
    throw new BackupError(MSG_TOO_LARGE_TO_READ)
  }
  if (size < END_RECORD_BYTES) {
    throw new BackupError(MSG_DAMAGED)
  }

  let decodedLeft = resolved.maxDecodedBytes ?? Math.ceil(size * 1.5) + 65_536
  const spend = (amount: number): void => {
    decodedLeft -= amount
    if (decodedLeft < 0) {
      throw new BackupError("This backup expands to more data than its file size allows, so it can't be restored.")
    }
  }

  const end = parseEndRecord(await readRange(file, size - END_RECORD_BYTES, size), size, resolved.maxEntries)
  const entries = parseCentralDirectory(
    await readRange(file, end.centralOffset, end.centralOffset + end.centralSize),
    end.count,
    end.centralOffset,
  )

  // The manifest is found by name first, so other kinds of Memoir files get a clear message.
  const manifestEntry = entries.find((entry) => entry.path === MANIFEST_PATH)
  if (!manifestEntry) {
    throw new BackupError("This file isn't a Memoir library backup.")
  }
  const manifestBytes = await readEntry(file, manifestEntry)
  spend(manifestBytes.byteLength)
  const manifest = readManifest(parseJson(manifestBytes))
  if (manifestEntry !== entries[entries.length - 1]) {
    throw new BackupError(MSG_DAMAGED)
  }

  // Manifest, local headers and central directory must name the same files in the same order.
  const expectedPaths: string[] = []
  const memoirIds = new Set<string>()
  for (const item of manifest.memoirs) {
    expectedPaths.push(item.path, ...item.blobs)
    memoirIds.add(item.id)
  }
  const stored = entries.slice(0, -1)
  if (expectedPaths.length !== stored.length || manifest.files.length !== stored.length) {
    throw new BackupError(MSG_DAMAGED)
  }
  for (let index = 0; index < stored.length; index += 1) {
    const entry = stored[index]
    const listed = manifest.files[index]
    if (
      entry.path !== expectedPaths[index]
      || listed.path !== entry.path
      || listed.size !== entry.size
      || listed.crc32 !== entry.crc
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
  }

  const byPath = new Map(stored.map((entry) => [entry.path, entry]))
  const memoirs: Memoir[] = []
  const usedBlobs = new Set<string>()

  for (const item of manifest.memoirs) {
    const memoirEntry = byPath.get(item.path)
    if (!memoirEntry) {
      throw new BackupError(MSG_DAMAGED)
    }
    const memoirBytes = await readEntry(file, memoirEntry)
    spend(memoirBytes.byteLength)
    const raw = parseJson(memoirBytes)
    if (!isRecord(raw) || raw.id !== item.id || raw.updatedAt !== item.updatedAt) {
      throw new BackupError(MSG_DAMAGED)
    }

    const targets = describeMemoirBlobs(raw)
    const refs = targets.map(({ target }) => target.file)
    if (refs.length !== item.blobs.length || refs.some((ref, index) => ref !== item.blobs[index])) {
      throw new BackupError(MSG_DAMAGED)
    }

    // Photos and audio must be packaged bytes of an allowed type: no inline or remote URLs.
    const filled: Array<{ target: Record<string, unknown>; dataUrl: string }> = []
    for (const { target, types } of targets) {
      const path = target.file
      const mimeType = target.mimeType
      if (
        typeof path !== 'string'
        || typeof mimeType !== 'string'
        || !lookupType(types, mimeType)
        || 'dataUrl' in target
        || usedBlobs.has(path)
      ) {
        throw new BackupError(MSG_DAMAGED)
      }
      usedBlobs.add(path)
      const blobEntry = byPath.get(path)
      if (!blobEntry || blobEntry.size === 0) {
        throw new BackupError(MSG_DAMAGED)
      }
      const blobBytes = await readEntry(file, blobEntry)
      const dataUrl = `data:${mimeType};base64,${bytesToBase64(blobBytes)}`
      spend(dataUrl.length)
      filled.push({ target, dataUrl })
    }

    const filledByTarget = new Map(filled.map(({ target, dataUrl }) => [target, dataUrl]))
    const assets = (raw.assets as Record<string, unknown>[]).map((asset) => {
      return { ...omitKeys(asset, ['file', 'mimeType']), dataUrl: filledByTarget.get(asset) }
    })
    const candidate: Record<string, unknown> = { ...raw, assets }
    if (isRecord(raw.musicTrack) && filledByTarget.has(raw.musicTrack)) {
      candidate.musicTrack = {
        ...omitKeys(raw.musicTrack, ['file', 'mimeType']),
        dataUrl: filledByTarget.get(raw.musicTrack),
      }
    }

    const parsed = parseMemoir(candidate)
    if (
      !parsed
      || parsed.id !== item.id
      || parsed.assets.length !== assets.length
      || (filledByTarget.size > assets.length && parsed.musicTrack?.kind !== 'audio')
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
    memoirs.push(parsed)
  }

  return { createdAt: manifest.createdAt, memoirs }
}

export async function readLibraryBackup(file: Blob, limits?: LibraryBackupLimits): Promise<LibraryBackupReadResult> {
  try {
    const result = await readLibraryBackupOrThrow(file, limits)
    return { ok: true, createdAt: result.createdAt, memoirs: result.memoirs }
  } catch (error) {
    return { ok: false, error: error instanceof BackupError ? error.message : MSG_DAMAGED }
  }
}

/* ---------- merging ---------- */

function isIncomingNewer(existingUpdatedAt: string, incomingUpdatedAt: string): boolean {
  const existingMs = parseTimestampMs(existingUpdatedAt)
  const incomingMs = parseTimestampMs(incomingUpdatedAt)
  if (incomingMs === null) {
    return false
  }
  if (existingMs === null) {
    return true
  }
  return incomingMs > existingMs
}

/**
 * Adds backup memoirs to the library. Never removes anything: every existing record is kept as the
 * same object, even when two share an id. A newer incoming copy replaces an existing one only when
 * exactly one existing record has that id. Throws before returning if the backup is invalid.
 */
export function mergeLibrary(existing: readonly Memoir[], incoming: readonly Memoir[]): LibraryMergeResult {
  const validatedIncoming: Memoir[] = []
  const incomingIds = new Set<string>()
  for (const rawItem of incoming) {
    const parsed = parseMemoir(rawItem)
    if (!parsed) {
      throw new Error("One of the memoirs in this backup couldn't be read. Nothing was changed.")
    }
    if (incomingIds.has(parsed.id)) {
      throw new Error('This backup has two memoirs with the same id, so it was not restored. Nothing was changed.')
    }
    incomingIds.add(parsed.id)
    validatedIncoming.push(parsed)
  }

  const merged = [...existing]
  const indexesById = new Map<string, number[]>()
  merged.forEach((item, index) => {
    const indexes = indexesById.get(item.id)
    if (indexes) {
      indexes.push(index)
    } else {
      indexesById.set(item.id, [index])
    }
  })

  let added = 0
  let updated = 0
  let unchanged = 0
  for (const candidate of validatedIncoming) {
    const indexes = indexesById.get(candidate.id)
    if (!indexes) {
      merged.push(candidate)
      added += 1
    } else if (indexes.length === 1 && isIncomingNewer(merged[indexes[0]].updatedAt, candidate.updatedAt)) {
      merged[indexes[0]] = candidate
      updated += 1
    } else {
      unchanged += 1
    }
  }

  return { memoirs: merged, added, updated, unchanged }
}
