import {
  PORTABLE_MEMOIR_FORMAT,
  buildPortableMemoirArchive,
  parseMemoir,
  parsePortableMemoirArchive,
  type Memoir,
} from '../../../packages/memoir-core/index.mjs'

export const LIBRARY_BACKUP_FORMAT = 'com.memoir.library-backup' as const
export const LIBRARY_BACKUP_VERSION = 1 as const
export const LIBRARY_BACKUP_MIME = 'application/zip' as const
export const MAX_LIBRARY_BACKUP_MEMOIRS = 500
export const MAX_LIBRARY_BACKUP_BYTES = 200 * 1024 * 1024

export type LibraryBackupLimits = {
  maxMemoirs?: number
  maxBytes?: number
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

type ZipEntryInput = {
  path: string
  content: Uint8Array
}

type ManifestEntry = {
  id: string
  path: string
  updatedAt: string
  byteLength: number
}

type LibraryBackupManifest = {
  format: typeof LIBRARY_BACKUP_FORMAT
  version: typeof LIBRARY_BACKUP_VERSION
  createdAt: string
  memoirCount: number
  entries: ManifestEntry[]
}

const LOCAL_FILE_HEADER_SIG = 0x04034b50
const CENTRAL_DIR_HEADER_SIG = 0x02014b50
const END_OF_CENTRAL_DIR_SIG = 0x06054b50
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_METHOD_STORE = 0
const MANIFEST_PATH = 'manifest.json'

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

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
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) {
    total += part.byteLength
  }
  const output = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function encodeStoreZip(entries: readonly ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.path)
    const content = entry.content
    const crc = crc32(content)

    const localHeader = new Uint8Array(30)
    const localView = new DataView(localHeader.buffer)
    localView.setUint32(0, LOCAL_FILE_HEADER_SIG, true)
    localView.setUint16(4, 20, true)
    localView.setUint16(6, ZIP_FLAG_UTF8, true)
    localView.setUint16(8, ZIP_METHOD_STORE, true)
    localView.setUint16(10, 0, true)
    localView.setUint16(12, 33, true)
    localView.setUint32(14, crc, true)
    localView.setUint32(18, content.byteLength, true)
    localView.setUint32(22, content.byteLength, true)
    localView.setUint16(26, nameBytes.byteLength, true)
    localView.setUint16(28, 0, true)

    localParts.push(localHeader, nameBytes, content)

    const centralHeader = new Uint8Array(46)
    const centralView = new DataView(centralHeader.buffer)
    centralView.setUint32(0, CENTRAL_DIR_HEADER_SIG, true)
    centralView.setUint16(4, 20, true)
    centralView.setUint16(6, 20, true)
    centralView.setUint16(8, ZIP_FLAG_UTF8, true)
    centralView.setUint16(10, ZIP_METHOD_STORE, true)
    centralView.setUint16(12, 0, true)
    centralView.setUint16(14, 33, true)
    centralView.setUint32(16, crc, true)
    centralView.setUint32(20, content.byteLength, true)
    centralView.setUint32(24, content.byteLength, true)
    centralView.setUint16(28, nameBytes.byteLength, true)
    centralView.setUint16(30, 0, true)
    centralView.setUint16(32, 0, true)
    centralView.setUint16(34, 0, true)
    centralView.setUint16(36, 0, true)
    centralView.setUint32(38, 0, true)
    centralView.setUint32(42, offset, true)
    centralParts.push(centralHeader, nameBytes)

    offset += localHeader.byteLength + nameBytes.byteLength + content.byteLength
  }

  const centralDirectory = concatBytes(centralParts)
  const end = new Uint8Array(22)
  const endView = new DataView(end.buffer)
  endView.setUint32(0, END_OF_CENTRAL_DIR_SIG, true)
  endView.setUint16(4, 0, true)
  endView.setUint16(6, 0, true)
  endView.setUint16(8, entries.length, true)
  endView.setUint16(10, entries.length, true)
  endView.setUint32(12, centralDirectory.byteLength, true)
  endView.setUint32(16, offset, true)
  endView.setUint16(20, 0, true)

  return concatBytes([...localParts, centralDirectory, end])
}

function isSafeArchivePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false
  }
  const segments = path.split('/')
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

type ZipDecodeResult =
  | { ok: true; entries: Map<string, Uint8Array> }
  | { ok: false; code: 'corrupt' | 'unsupported-compression' | 'too-many-entries' | 'too-large' }

function decodeStoreZip(
  data: Uint8Array,
  limits: { maxEntries: number; maxTotalBytes: number },
): ZipDecodeResult {
  if (data.byteLength < 22) {
    return { ok: false, code: 'corrupt' }
  }

  const entries = new Map<string, Uint8Array>()
  let offset = 0
  let totalContentBytes = 0

  while (offset + 4 <= data.byteLength) {
    const view = new DataView(data.buffer, data.byteOffset + offset, data.byteLength - offset)
    const signature = view.getUint32(0, true)
    if (signature === CENTRAL_DIR_HEADER_SIG || signature === END_OF_CENTRAL_DIR_SIG) {
      break
    }
    if (signature !== LOCAL_FILE_HEADER_SIG || offset + 30 > data.byteLength) {
      return { ok: false, code: 'corrupt' }
    }

    if (entries.size >= limits.maxEntries) {
      return { ok: false, code: 'too-many-entries' }
    }

    const flags = view.getUint16(6, true)
    const method = view.getUint16(8, true)
    if ((flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0) {
      return { ok: false, code: 'corrupt' }
    }
    if (method !== ZIP_METHOD_STORE) {
      return { ok: false, code: 'unsupported-compression' }
    }

    const expectedCrc = view.getUint32(14, true)
    const compressedSize = view.getUint32(18, true)
    const uncompressedSize = view.getUint32(22, true)
    const fileNameLength = view.getUint16(26, true)
    const extraLength = view.getUint16(28, true)

    if (compressedSize !== uncompressedSize) {
      return { ok: false, code: 'corrupt' }
    }
    if (uncompressedSize > limits.maxTotalBytes || totalContentBytes + uncompressedSize > limits.maxTotalBytes) {
      return { ok: false, code: 'too-large' }
    }

    const nameStart = offset + 30
    const contentStart = nameStart + fileNameLength + extraLength
    const contentEnd = contentStart + compressedSize
    if (contentStart > data.byteLength || contentEnd > data.byteLength) {
      return { ok: false, code: 'corrupt' }
    }

    let path: string
    try {
      path = textDecoder.decode(data.subarray(nameStart, nameStart + fileNameLength))
    } catch {
      return { ok: false, code: 'corrupt' }
    }

    if (!isSafeArchivePath(path) || entries.has(path)) {
      return { ok: false, code: 'corrupt' }
    }

    const content = data.slice(contentStart, contentEnd)
    if (crc32(content) !== expectedCrc) {
      return { ok: false, code: 'corrupt' }
    }

    entries.set(path, content)
    totalContentBytes += uncompressedSize
    offset = contentEnd
  }

  const centralDirStart = offset
  let centralEntries = 0
  while (offset + 4 <= data.byteLength) {
    const view = new DataView(data.buffer, data.byteOffset + offset, data.byteLength - offset)
    const signature = view.getUint32(0, true)
    if (signature === END_OF_CENTRAL_DIR_SIG) {
      break
    }
    if (signature !== CENTRAL_DIR_HEADER_SIG || offset + 46 > data.byteLength) {
      return { ok: false, code: 'corrupt' }
    }

    const fileNameLength = view.getUint16(28, true)
    const extraLength = view.getUint16(30, true)
    const commentLength = view.getUint16(32, true)
    const nextOffset = offset + 46 + fileNameLength + extraLength + commentLength
    if (nextOffset > data.byteLength) {
      return { ok: false, code: 'corrupt' }
    }

    centralEntries += 1
    offset = nextOffset
  }

  if (offset + 22 > data.byteLength) {
    return { ok: false, code: 'corrupt' }
  }

  const eocdView = new DataView(data.buffer, data.byteOffset + offset, data.byteLength - offset)
  if (eocdView.getUint32(0, true) !== END_OF_CENTRAL_DIR_SIG) {
    return { ok: false, code: 'corrupt' }
  }

  const eocdTotalEntries = eocdView.getUint16(10, true)
  const eocdCentralSize = eocdView.getUint32(12, true)
  const eocdCentralOffset = eocdView.getUint32(16, true)
  const eocdCommentLength = eocdView.getUint16(20, true)
  if (
    offset + 22 + eocdCommentLength !== data.byteLength
    || eocdTotalEntries !== entries.size
    || centralEntries !== entries.size
    || eocdCentralSize !== offset - centralDirStart
    || eocdCentralOffset !== centralDirStart
  ) {
    return { ok: false, code: 'corrupt' }
  }

  return { ok: true, entries }
}

function resolveLimits(limits?: LibraryBackupLimits): { maxMemoirs: number; maxBytes: number } {
  const maxMemoirs =
    typeof limits?.maxMemoirs === 'number' && Number.isFinite(limits.maxMemoirs) && limits.maxMemoirs >= 0
      ? Math.floor(limits.maxMemoirs)
      : MAX_LIBRARY_BACKUP_MEMOIRS
  const maxBytes =
    typeof limits?.maxBytes === 'number' && Number.isFinite(limits.maxBytes) && limits.maxBytes >= 0
      ? Math.floor(limits.maxBytes)
      : MAX_LIBRARY_BACKUP_BYTES
  return { maxMemoirs, maxBytes }
}

function toValidDate(value: Date | string | number): Date | null {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function safePathSegment(value: string, fallback: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 64) || fallback
  )
}

function encodeJson(value: unknown): Uint8Array {
  return textEncoder.encode(`${JSON.stringify(value, null, 2)}\n`)
}

function decodeJson(bytes: Uint8Array): unknown {
  return JSON.parse(textDecoder.decode(bytes))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseTimestampMs(value: string): number | null {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? null : parsed
}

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

export function createLibraryBackup(
  memoirs: readonly Memoir[],
  now: Date | string | number = new Date(),
  limits?: LibraryBackupLimits,
): Uint8Array {
  const resolvedLimits = resolveLimits(limits)
  const backupDate = toValidDate(now)
  if (!backupDate) {
    throw new Error('Backup time must be a valid date.')
  }
  if (!Array.isArray(memoirs)) {
    throw new Error('Memoirs list is invalid.')
  }
  if (memoirs.length > resolvedLimits.maxMemoirs) {
    throw new Error(`A backup can hold at most ${resolvedLimits.maxMemoirs} memoirs.`)
  }

  const seenIds = new Set<string>()
  const validatedMemoirs: Memoir[] = []
  for (const item of memoirs) {
    const parsed = parseMemoir(item)
    if (!parsed) {
      throw new Error("One of your memoirs is incomplete and couldn't be backed up.")
    }
    if (seenIds.has(parsed.id)) {
      throw new Error("Duplicate memoirs can't be saved in the same backup.")
    }
    seenIds.add(parsed.id)
    validatedMemoirs.push(parsed)
  }

  const packagedEntries: Array<{ meta: ManifestEntry; bytes: Uint8Array }> = []
  let runningBytes = 0

  for (let index = 0; index < validatedMemoirs.length; index += 1) {
    const memoir = validatedMemoirs[index]
    let portableBytes: Uint8Array
    try {
      portableBytes = buildPortableMemoirArchive(memoir)
    } catch {
      throw new Error(`"${memoir.title || memoir.id}" couldn't be packaged for backup.`)
    }

    runningBytes += portableBytes.byteLength
    if (runningBytes > resolvedLimits.maxBytes) {
      throw new Error('Your library is too large for a single backup file.')
    }

    const path = `memoirs/${String(index + 1).padStart(4, '0')}-${safePathSegment(memoir.id, `memoir-${index + 1}`)}.memoir`
    packagedEntries.push({
      meta: {
        id: memoir.id,
        path,
        updatedAt: memoir.updatedAt,
        byteLength: portableBytes.byteLength,
      },
      bytes: portableBytes,
    })
  }

  const manifest: LibraryBackupManifest = {
    format: LIBRARY_BACKUP_FORMAT,
    version: LIBRARY_BACKUP_VERSION,
    createdAt: backupDate.toISOString(),
    memoirCount: packagedEntries.length,
    entries: packagedEntries.map((entry) => entry.meta),
  }

  const archiveBytes = encodeStoreZip([
    { path: MANIFEST_PATH, content: encodeJson(manifest) },
    ...packagedEntries.map((entry) => ({ path: entry.meta.path, content: entry.bytes })),
  ])

  if (archiveBytes.byteLength > resolvedLimits.maxBytes) {
    throw new Error('Your library is too large for a single backup file.')
  }

  return archiveBytes
}

export function readLibraryBackup(
  bytes: ArrayBuffer | Uint8Array,
  limits?: LibraryBackupLimits,
): LibraryBackupReadResult {
  const resolvedLimits = resolveLimits(limits)
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)

  if (data.byteLength === 0) {
    return { ok: false, error: 'This backup file is empty.' }
  }
  if (data.byteLength > resolvedLimits.maxBytes) {
    return { ok: false, error: 'This backup file is too large to restore.' }
  }

  const decoded = decodeStoreZip(data, {
    maxEntries: resolvedLimits.maxMemoirs + 1,
    maxTotalBytes: resolvedLimits.maxBytes,
  })
  if (!decoded.ok) {
    if (decoded.code === 'too-large') {
      return { ok: false, error: 'This backup file is too large to restore.' }
    }
    if (decoded.code === 'too-many-entries') {
      return {
        ok: false,
        error: `This backup contains more than ${resolvedLimits.maxMemoirs} memoirs and can't be restored.`,
      }
    }
    if (decoded.code === 'unsupported-compression') {
      return { ok: false, error: "This backup file uses a format Memoir can't read." }
    }
    return { ok: false, error: "This backup file is damaged or isn't a valid Memoir library backup." }
  }

  const manifestBytes = decoded.entries.get(MANIFEST_PATH)
  if (!manifestBytes) {
    return { ok: false, error: "This file isn't a Memoir library backup." }
  }

  let manifestRaw: unknown
  try {
    manifestRaw = decodeJson(manifestBytes)
  } catch {
    return { ok: false, error: "This backup file is damaged and couldn't be read." }
  }

  if (!isRecord(manifestRaw)) {
    return { ok: false, error: "This backup file is damaged and couldn't be read." }
  }

  if (manifestRaw.format === PORTABLE_MEMOIR_FORMAT) {
    return {
      ok: false,
      error: 'This is a single memoir file, not a library backup. Use Import a .memoir file instead.',
    }
  }
  if (manifestRaw.format !== LIBRARY_BACKUP_FORMAT) {
    return { ok: false, error: "This file isn't a Memoir library backup." }
  }
  if (manifestRaw.version !== LIBRARY_BACKUP_VERSION) {
    return {
      ok: false,
      error: "This backup was made with an unsupported version of Memoir and can't be restored here.",
    }
  }
  if (typeof manifestRaw.createdAt !== 'string' || parseTimestampMs(manifestRaw.createdAt) === null) {
    return { ok: false, error: "This backup file is damaged and couldn't be read." }
  }
  if (!Array.isArray(manifestRaw.entries)) {
    return { ok: false, error: "This backup file is damaged and couldn't be read." }
  }
  if (
    manifestRaw.memoirCount !== undefined
    && manifestRaw.memoirCount !== manifestRaw.entries.length
  ) {
    return { ok: false, error: "This backup file is damaged and couldn't be read." }
  }
  if (manifestRaw.entries.length > resolvedLimits.maxMemoirs) {
    return {
      ok: false,
      error: `This backup contains more than ${resolvedLimits.maxMemoirs} memoirs and can't be restored.`,
    }
  }

  const seenPaths = new Set<string>()
  const seenIds = new Set<string>()
  const validatedMemoirs: Memoir[] = []

  for (const rawEntry of manifestRaw.entries) {
    if (!isRecord(rawEntry) || typeof rawEntry.path !== 'string' || !isSafeArchivePath(rawEntry.path)) {
      return { ok: false, error: "One of the memoirs in this backup couldn't be read. Nothing was changed." }
    }
    if (seenPaths.has(rawEntry.path)) {
      return { ok: false, error: "This backup file is damaged and couldn't be read." }
    }
    seenPaths.add(rawEntry.path)

    const entryBytes = decoded.entries.get(rawEntry.path)
    if (!entryBytes) {
      return { ok: false, error: "One of the memoirs in this backup is missing. Nothing was changed." }
    }
    if (
      rawEntry.byteLength !== undefined
      && (typeof rawEntry.byteLength !== 'number' || entryBytes.byteLength !== rawEntry.byteLength)
    ) {
      return { ok: false, error: "One of the memoirs in this backup is damaged. Nothing was changed." }
    }

    let parsedMemoir: Memoir | null
    try {
      const portable = parsePortableMemoirArchive(entryBytes)
      parsedMemoir = parseMemoir(portable.memoir)
    } catch {
      return { ok: false, error: "One of the memoirs in this backup couldn't be read. Nothing was changed." }
    }

    if (!parsedMemoir) {
      return { ok: false, error: "One of the memoirs in this backup couldn't be read. Nothing was changed." }
    }
    if (typeof rawEntry.id !== 'string' || rawEntry.id !== parsedMemoir.id) {
      return { ok: false, error: "One of the memoirs in this backup didn't match its manifest. Nothing was changed." }
    }
    if (seenIds.has(parsedMemoir.id)) {
      return { ok: false, error: "This backup contains duplicate memoirs and couldn't be restored." }
    }

    seenIds.add(parsedMemoir.id)
    validatedMemoirs.push(parsedMemoir)
  }

  return {
    ok: true,
    createdAt: manifestRaw.createdAt,
    memoirs: validatedMemoirs,
  }
}

export function mergeLibrary(
  existing: readonly Memoir[],
  incoming: readonly Memoir[],
): LibraryMergeResult {
  const validatedIncoming: Memoir[] = []
  const incomingIndexById = new Map<string, number>()

  for (const rawItem of incoming) {
    const parsed = parseMemoir(rawItem)
    if (!parsed) {
      throw new Error("One of the memoirs in this backup couldn't be read. Nothing was changed.")
    }

    const existingIncomingIndex = incomingIndexById.get(parsed.id)
    if (existingIncomingIndex === undefined) {
      incomingIndexById.set(parsed.id, validatedIncoming.length)
      validatedIncoming.push(parsed)
    } else if (isIncomingNewer(validatedIncoming[existingIncomingIndex].updatedAt, parsed.updatedAt)) {
      validatedIncoming[existingIncomingIndex] = parsed
    }
  }

  const merged: Memoir[] = []
  const indexById = new Map<string, number>()
  for (const item of existing) {
    const priorIndex = indexById.get(item.id)
    if (priorIndex === undefined) {
      indexById.set(item.id, merged.length)
      merged.push(item)
    } else if (isIncomingNewer(merged[priorIndex].updatedAt, item.updatedAt)) {
      merged[priorIndex] = item
    }
  }

  let added = 0
  let updated = 0
  let unchanged = 0

  for (const candidate of validatedIncoming) {
    const existingIndex = indexById.get(candidate.id)
    if (existingIndex === undefined) {
      indexById.set(candidate.id, merged.length)
      merged.push(candidate)
      added += 1
    } else if (isIncomingNewer(merged[existingIndex].updatedAt, candidate.updatedAt)) {
      merged[existingIndex] = candidate
      updated += 1
    } else {
      unchanged += 1
    }
  }

  return {
    memoirs: merged,
    added,
    updated,
    unchanged,
  }
}
