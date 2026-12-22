import { carriesSeal, carriesUnreadableSeal, normalizeDay, PORTABLE_MEMOIR_FORMAT, parseMemoir, type Memoir } from '../../../packages/memoir-core/index.mjs'
import { memoirName, sealDay, sealedLine } from './capsule.ts'
import { createId } from './ids.ts'
import { SEAL_AWARE } from './stored-records.ts'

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
/** The manifest version of a backup with no sealed memoir in it. Every build that has a backup reads it. */
export const LIBRARY_BACKUP_VERSION = 1 as const
/**
 * The manifest version of a backup that holds a sealed memoir as an envelope (docs/19 3.10). Readers that
 * only know version 1 refuse it, which is the point: they cannot show a sealed memoir. Readers accept 1
 * and 2 and refuse anything above 2.
 */
export const LIBRARY_BACKUP_SEALED_VERSION = 2 as const
export const LIBRARY_BACKUP_MIME = 'application/zip' as const

/** ZIP32 holds at most 65,535 entries (the manifest is one) and files under 4 GiB. */
export const ZIP32_MAX_ENTRIES = 0xffff
export const ZIP32_MAX_BYTES = 0xfffffffe
/** No photo or audio file inside a backup may be larger than this. */
export const MAX_BACKUP_ENTRY_BYTES = 128 * 1024 * 1024
/** The manifest and each memoir's JSON are capped much lower, so parsing them stays cheap. */
export const MAX_BACKUP_JSON_BYTES = 16 * 1024 * 1024

export type LibraryBackupLimits = {
  /** Most entries in the archive, manifest included. Never more than ZIP32_MAX_ENTRIES. */
  maxEntries?: number
  /** Largest archive in bytes. Never more than ZIP32_MAX_BYTES. */
  maxBytes?: number
  /**
   * Most data a restore may hold: the manifest, each memoir's JSON and every photo or audio data URL.
   * Creating and reading use the same count. Defaults to a multiple of the file's real size.
   */
  maxDecodedBytes?: number
}

/** A memoir left out of a backup, named by title, with the plain-words reason. */
export type SkippedMemoir = { title: string; reason: string }

export type LibraryBackupResult = {
  blob: Blob
  skipped: SkippedMemoir[]
}

/** A memoir that was added under a new id because its own id was already taken by a different memoir. */
export type RenamedMemoir = { title: string; id: string; newId: string }

export type LibraryBackupReadResult =
  | {
      ok: true
      createdAt: string
      memoirs: Memoir[]
      /** Records left out because they carry a seal this build cannot read. Only present when above zero. */
      skippedSealed?: number
      /** Sealed envelopes that are damaged (they do not match the memoir inside). Only present when above zero. */
      skippedUnreadable?: number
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
  renamed: RenamedMemoir[]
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
  version: typeof LIBRARY_BACKUP_VERSION | typeof LIBRARY_BACKUP_SEALED_VERSION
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

type MediaKind = 'image' | 'audio'

const KNOWN_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/tiff': 'tiff',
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
  'audio/x-aiff': 'aiff',
  'audio/aiff': 'aiff',
}

// Lower-case type and subtype, no parameters. Only these are ever turned back into a data URL.
const MEDIA_TYPE = /^(image|audio)\/[a-z0-9][a-z0-9.+-]{0,99}$/

function isSvg(mimeType: string): boolean {
  return mimeType === 'image/svg' || mimeType.startsWith('image/svg+') || mimeType.startsWith('image/svg-')
}

function isAllowedMediaType(kind: MediaKind, mimeType: string): boolean {
  return MEDIA_TYPE.test(mimeType) && mimeType.startsWith(`${kind}/`) && !isSvg(mimeType)
}

function extensionFor(mimeType: string): string {
  return Object.hasOwn(KNOWN_EXTENSIONS, mimeType) ? KNOWN_EXTENSIONS[mimeType] : 'bin'
}

function maxEntryBytes(path: string): number {
  return path === MANIFEST_PATH || path.startsWith(MEMOIR_DIR) ? MAX_BACKUP_JSON_BYTES : MAX_BACKUP_ENTRY_BYTES
}

/** Length of the data URL a stored blob becomes when it is restored. */
function dataUrlLength(mimeType: string, byteLength: number): number {
  return 'data:'.length + mimeType.length + ';base64,'.length + 4 * Math.ceil(byteLength / 3)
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

/** The whole archive hit a ZIP32 limit, as opposed to one memoir being unfit. */
class LimitError extends Error {}

/** One memoir cannot be packaged; the rest of the library carries on. */
class SkipError extends Error {}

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

type PackageResult = { ok: true; packaged: PackagedBlob } | { ok: false; problem: string }

function packageDataUrl(dataUrl: unknown, kind: MediaKind): PackageResult {
  const noun = kind === 'image' ? 'picture' : 'audio'
  if (typeof dataUrl !== 'string' || !dataUrl) {
    return { ok: false, problem: `has no ${noun} data` }
  }
  if (!dataUrl.startsWith('data:')) {
    return {
      ok: false,
      problem: /^(https?:)?\/\//i.test(dataUrl)
        ? `is a web link, not ${kind === 'image' ? 'a picture' : 'audio'} saved in the memoir`
        : `isn't ${kind === 'image' ? 'a picture' : 'audio'} saved in the memoir`,
    }
  }
  const split = dataUrl.indexOf(';base64,')
  if (split < 0) {
    return { ok: false, problem: `isn't stored as base64 ${noun} data` }
  }
  const mimeType = dataUrl.slice(5, split).toLowerCase()
  if (!MEDIA_TYPE.test(mimeType) || !mimeType.startsWith(`${kind}/`)) {
    return { ok: false, problem: `is ${mimeType.slice(0, 60) || 'an unknown type'}, not ${kind === 'image' ? 'an image' : 'audio'}` }
  }
  if (isSvg(mimeType)) {
    return { ok: false, problem: "is an SVG image, which can't be backed up safely" }
  }
  const bytes = base64ToBytes(dataUrl.slice(split + 8))
  if (!bytes) {
    return { ok: false, problem: `has damaged ${noun} data` }
  }
  if (bytes.byteLength === 0) {
    return { ok: false, problem: 'is empty' }
  }
  if (bytes.byteLength > MAX_BACKUP_ENTRY_BYTES) {
    return { ok: false, problem: `is larger than ${MAX_BACKUP_ENTRY_BYTES / 1024 / 1024} MiB` }
  }
  return { ok: true, packaged: { mimeType, extension: extensionFor(mimeType), bytes } }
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
  if (content.byteLength > maxEntryBytes(path)) {
    throw new LimitError(MSG_TOO_LARGE_TO_WRITE)
  }
  if (state.entryCount + 1 > state.maxEntries) {
    throw new LimitError(MSG_TOO_MANY_TO_WRITE)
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
    throw new LimitError(MSG_TOO_LARGE_TO_WRITE)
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

function memoirTitle(raw: unknown, index: number): string {
  if (isRecord(raw)) {
    // A sealed memoir is named by its seal in messages, never by its title.
    const sealed = sealedLine(raw as { sealedUntil?: string })
    if (sealed) return sealed
    if (typeof raw.title === 'string' && raw.title.trim()) {
      return raw.title.trim()
    }
    if (typeof raw.id === 'string' && raw.id) {
      return raw.id
    }
  }
  return `Memoir ${index + 1}`
}

function photoLabel(asset: unknown, index: number): string {
  const name = isRecord(asset) && typeof asset.name === 'string' && asset.name.trim() ? asset.name.trim().slice(0, 60) : ''
  return name ? `photo ${index + 1} (${name})` : `photo ${index + 1}`
}

function explainUnreadable(raw: unknown): string {
  if (!isRecord(raw)) {
    return "it isn't a complete memoir"
  }
  if (!Array.isArray(raw.assets) || raw.assets.length === 0) {
    return 'it has no photos'
  }
  for (let index = 0; index < raw.assets.length; index += 1) {
    const asset: unknown = raw.assets[index]
    if (!isRecord(asset) || typeof asset.dataUrl !== 'string' || !asset.dataUrl) {
      return `${photoLabel(asset, index)} has no picture data`
    }
    if (typeof asset.id !== 'string' || !asset.id || typeof asset.name !== 'string' || !asset.name) {
      return `${photoLabel(asset, index)} is incomplete`
    }
  }
  return 'it is missing information Memoir needs'
}

type PackagedMemoir = {
  id: string
  updatedAt: string
  /** The memoirs/<n>.json file is a sealed envelope. */
  sealed: boolean
  path: string
  entries: Array<{ path: string; bytes: Uint8Array }>
  cost: number
}

/** Packs one memoir, or throws SkipError saying why it can't be. Touches no shared state. */
function packageMemoir(raw: unknown, number: string): PackagedMemoir {
  const skip = (reason: string): never => {
    throw new SkipError(reason)
  }

  if (!SEAL_AWARE && carriesSeal(raw)) {
    return skip('a newer version of Memoir has sealed it')
  }
  if (carriesUnreadableSeal(raw)) {
    // A record in an envelope, or with a seal this build cannot read, is not a memoir to write plainly.
    return skip('it carries a seal this version of Memoir cannot read')
  }
  const parsed = parseMemoir(raw)
  if (!parsed) {
    return skip(explainUnreadable(raw))
  }
  const rawTrack = isRecord(raw) ? raw.musicTrack : undefined
  if (rawTrack !== undefined && rawTrack !== null && !parsed.musicTrack) {
    return skip(
      `its soundtrack${isRecord(rawTrack) && typeof rawTrack.name === 'string' && rawTrack.name ? ` ("${rawTrack.name.slice(0, 60)}")` : ''} isn't valid: a link needs an http or https address, and audio has to be saved inside the memoir`,
    )
  }

  const blobs: Array<{ path: string; bytes: Uint8Array }> = []
  let cost = 0

  const assets = parsed.assets.map((asset, assetIndex) => {
    const result = packageDataUrl(asset.dataUrl, 'image')
    if (!result.ok) {
      return skip(`${photoLabel(asset, assetIndex)} ${result.problem}`)
    }
    const { packaged } = result
    const path = `${BLOB_DIR}${number}-photo-${pad(assetIndex + 1, 4)}.${packaged.extension}`
    blobs.push({ path, bytes: packaged.bytes })
    cost += dataUrlLength(packaged.mimeType, packaged.bytes.byteLength)
    return { ...omitKeys(asset as unknown as Record<string, unknown>, ['dataUrl']), file: path, mimeType: packaged.mimeType }
  })

  const memoirJson: Record<string, unknown> = { ...parsed, assets }
  if (parsed.musicTrack?.kind === 'audio') {
    const result = packageDataUrl(parsed.musicTrack.dataUrl, 'audio')
    if (!result.ok) {
      return skip(`its audio ("${parsed.musicTrack.name.slice(0, 60)}") ${result.problem}`)
    }
    const { packaged } = result
    const path = `${BLOB_DIR}${number}-audio.${packaged.extension}`
    blobs.push({ path, bytes: packaged.bytes })
    cost += dataUrlLength(packaged.mimeType, packaged.bytes.byteLength)
    memoirJson.musicTrack = {
      ...omitKeys(parsed.musicTrack as unknown as Record<string, unknown>, ['dataUrl']),
      file: path,
      mimeType: packaged.mimeType,
    }
  }

  const memoirPath = `${MEMOIR_DIR}${number}.json`
  // A memoir that still has a seal is written as the envelope, with the photos replaced inside it, so that no
  // older reader can open it as a plain memoir, whatever the day: the backup never settles a capsule. One that
  // was settled (it carries `capsuleOpenedOn`, no seal) is plain, so a library with none left is version 1.
  const sealed = SEAL_AWARE && parsed.sealedUntil !== undefined
  const fileJson: Record<string, unknown> = sealed
    ? {
        id: parsed.id,
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        sealedUntil: parsed.sealedUntil,
        sealed: { v: 1, memoir: memoirJson },
      }
    : memoirJson
  const json = textEncoder.encode(`${JSON.stringify(fileJson)}\n`)
  if (json.byteLength > MAX_BACKUP_JSON_BYTES) {
    return skip(`its text is larger than ${MAX_BACKUP_JSON_BYTES / 1024 / 1024} MiB`)
  }
  cost += json.byteLength

  return {
    id: parsed.id,
    updatedAt: parsed.updatedAt,
    sealed,
    path: memoirPath,
    entries: [{ path: memoirPath, bytes: json }, ...blobs],
    cost,
  }
}

function defaultDecodedBudget(fileSize: number): number {
  return Math.ceil(fileSize * 1.5) + 65_536
}

/** What `createLibraryBackup` packs: a list, or a stream that gives one memoir at a time (`Library.each`, docs/19 4.2). */
export type BackupMemoirs = readonly Memoir[] | AsyncIterable<Memoir>

function isMemoirStream(value: unknown): value is AsyncIterable<Memoir> {
  return typeof value === 'object' && value !== null && typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
}

/**
 * Packs the library into one ZIP Blob. A memoir that cannot be packed is left out and reported by
 * title; the rest are still backed up. Throws if the library is empty of usable memoirs, or if the
 * whole archive would break a ZIP32 limit.
 *
 * `memoirs` may be an async iterable (docs/19 4.2): each memoir is packed into its own Blob as it arrives and
 * is let go before the next one is asked for, so a library of any size is held one memoir at a time (plus the
 * finished file, which the browser may keep outside the page's memory). A stream that throws ends the backup with
 * that error; nothing is returned. The file is the same bytes whether the memoirs come as a list or a stream.
 */
export async function createLibraryBackup(
  memoirs: BackupMemoirs,
  now: Date | string | number = new Date(),
  limits?: LibraryBackupLimits,
): Promise<LibraryBackupResult> {
  const resolved = resolveLimits(limits)
  const backupDate = toValidDate(now)
  if (!backupDate) {
    throw new Error('Backup time must be a valid date.')
  }
  if (!Array.isArray(memoirs) && !isMemoirStream(memoirs)) {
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
  const skipped: SkippedMemoir[] = []
  let decodedCost = 0
  let holdsSealed = false
  let considered = 0

  for await (const item of memoirs as AsyncIterable<Memoir> | readonly Memoir[]) {
    const raw: unknown = item
    const index = considered
    considered += 1
    // A memoir that is sealed is named by its seal, never by its title. A record whose seal cannot be read is not named at all.
    let title = memoirTitle(raw, index)
    if (SEAL_AWARE ? carriesUnreadableSeal(raw) : carriesSeal(raw)) title = `Memoir ${index + 1}`
    let packaged: PackagedMemoir
    try {
      packaged = packageMemoir(raw, pad(pieces.length + 1, 6))
    } catch (error) {
      if (error instanceof SkipError) {
        skipped.push({ title, reason: `${error.message}.` })
        continue
      }
      throw error
    }
    if (resolved.maxDecodedBytes !== null && decodedCost + packaged.cost > resolved.maxDecodedBytes) {
      skipped.push({ title, reason: "it is too large to restore within the size limit." })
      continue
    }

    const sink: Uint8Array[] = []
    try {
      for (const entry of packaged.entries) {
        addEntry(state, sink, entry.path, entry.bytes)
      }
    } catch (error) {
      throw error instanceof LimitError ? new Error(`${error.message} The limit was reached at "${title}".`) : error
    }
    decodedCost += packaged.cost
    holdsSealed ||= packaged.sealed
    // Hand the bytes to the Blob now so they can be released before the next memoir.
    pieces.push(new Blob(sink as BlobPart[]))
    manifestMemoirs.push({
      id: packaged.id,
      updatedAt: packaged.updatedAt,
      path: packaged.path,
      blobs: packaged.entries.slice(1).map((entry) => entry.path),
    })
    await yieldToBrowser()
  }

  if (considered > 0 && manifestMemoirs.length === 0) {
    const shown = skipped.slice(0, 3).map((item) => `"${item.title}": ${item.reason}`).join(' ')
    const more = skipped.length > 3 ? ` And ${skipped.length - 3} more.` : ''
    throw new Error(`None of your memoirs could be backed up. ${shown}${more}`)
  }

  const manifest: LibraryBackupManifest = {
    format: LIBRARY_BACKUP_FORMAT,
    // Only a file that holds an envelope needs a reader that understands it.
    version: holdsSealed ? LIBRARY_BACKUP_SEALED_VERSION : LIBRARY_BACKUP_VERSION,
    createdAt: backupDate.toISOString(),
    memoirCount: manifestMemoirs.length,
    memoirs: manifestMemoirs,
    files: state.files,
  }
  const manifestBytes = textEncoder.encode(`${JSON.stringify(manifest)}\n`)
  const tail: Uint8Array[] = []
  try {
    addEntry(state, tail, MANIFEST_PATH, manifestBytes, true)
  } catch (error) {
    throw error instanceof LimitError ? new Error(error.message) : error
  }

  const centralOffset = state.offset
  let centralSize = 0
  for (const part of state.central) {
    centralSize += part.byteLength
  }
  const totalSize = centralOffset + centralSize + END_RECORD_BYTES
  if (totalSize > resolved.maxBytes) {
    throw new Error(MSG_TOO_LARGE_TO_WRITE)
  }
  // The same count reading uses: manifest, memoir JSON and data URLs.
  if (decodedCost + manifestBytes.byteLength > (resolved.maxDecodedBytes ?? defaultDecodedBudget(totalSize))) {
    throw new Error(MSG_TOO_LARGE_TO_WRITE)
  }

  const end = new Uint8Array(END_RECORD_BYTES)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, END_OF_CENTRAL_DIR_SIG, true)
  ev.setUint16(8, state.entryCount, true)
  ev.setUint16(10, state.entryCount, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, centralOffset, true)

  const blob = new Blob([...pieces, ...(tail as BlobPart[]), ...(state.central as BlobPart[]), end as BlobPart], {
    type: LIBRARY_BACKUP_MIME,
  })
  return { blob, skipped }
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
    if (!isSafeArchivePath(path) || names.has(path) || size > maxEntryBytes(path)) {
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
  if (value.version !== LIBRARY_BACKUP_VERSION && value.version !== LIBRARY_BACKUP_SEALED_VERSION) {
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
    version: value.version,
    createdAt: value.createdAt,
    memoirCount: memoirs.length,
    memoirs,
    files,
  }
}

type BlobTarget = { target: Record<string, unknown>; kind: MediaKind }

function describeMemoirBlobs(json: Record<string, unknown>): BlobTarget[] {
  const targets: BlobTarget[] = []
  if (!Array.isArray(json.assets)) {
    throw new BackupError(MSG_DAMAGED)
  }
  for (const asset of json.assets) {
    if (!isRecord(asset)) {
      throw new BackupError(MSG_DAMAGED)
    }
    targets.push({ target: asset, kind: 'image' })
  }
  if (isRecord(json.musicTrack) && json.musicTrack.kind === 'audio') {
    targets.push({ target: json.musicTrack, kind: 'audio' })
  }
  return targets
}

async function readLibraryBackupOrThrow(
  file: Blob,
  limits?: LibraryBackupLimits,
): Promise<{ createdAt: string; memoirs: Memoir[]; skippedSealed: number; skippedUnreadable: number }> {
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

  let decodedLeft = resolved.maxDecodedBytes ?? defaultDecodedBudget(size)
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
  spend(manifestEntry.size)
  const manifestBytes = await readEntry(file, manifestEntry)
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
  let skippedSealed = 0
  let skippedUnreadable = 0

  for (const item of manifest.memoirs) {
    const memoirEntry = byPath.get(item.path)
    if (!memoirEntry) {
      throw new BackupError(MSG_DAMAGED)
    }
    spend(memoirEntry.size)
    const memoirBytes = await readEntry(file, memoirEntry)
    const raw = parseJson(memoirBytes)
    if (!isRecord(raw) || raw.id !== item.id || raw.updatedAt !== item.updatedAt) {
      throw new BackupError(MSG_DAMAGED)
    }

    // The memoir itself: the envelope's `sealed.memoir` when the file is an envelope, else the file.
    const envelope = SEAL_AWARE && Object.hasOwn(raw, 'sealed') ? raw : null
    const sealedPart = envelope && isRecord(envelope.sealed) ? envelope.sealed : null
    const body: Record<string, unknown> | null = envelope
      ? (sealedPart && sealedPart.v === 1 && isRecord(sealedPart.memoir) ? sealedPart.memoir : null)
      : raw
    // A record that carries a seal this build cannot read is skipped, never opened as plain content. A later
    // envelope format, or a day this build cannot interpret, is one a newer Memoir wrote; an envelope that is
    // not shaped like one is damaged.
    let leftOut: 'newer' | 'damaged' | null = null
    if (envelope) {
      if (body === null) leftOut = typeof sealedPart?.v === 'number' && sealedPart.v > 1 ? 'newer' : 'damaged'
    } else if (SEAL_AWARE ? Object.hasOwn(raw, 'sealedUntil') && normalizeDay(raw.sealedUntil) === null : carriesSeal(raw)) {
      leftOut = 'newer'
    }
    if (leftOut !== null || body === null) {
      if (leftOut === 'damaged') skippedUnreadable += 1
      else skippedSealed += 1
      for (const blob of item.blobs) usedBlobs.add(blob)
      continue
    }

    const targets = describeMemoirBlobs(body)
    const refs = targets.map(({ target }) => target.file)
    if (refs.length !== item.blobs.length || refs.some((ref, index) => ref !== item.blobs[index])) {
      throw new BackupError(MSG_DAMAGED)
    }

    // Photos and audio must be packaged bytes of an allowed type: no inline or remote URLs.
    const filled: Array<{ target: Record<string, unknown>; dataUrl: string }> = []
    for (const { target, kind } of targets) {
      const path = target.file
      const mimeType = target.mimeType
      if (
        typeof path !== 'string'
        || typeof mimeType !== 'string'
        || !isAllowedMediaType(kind, mimeType)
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
      // Charged before the bytes are read, and again as the data URL it becomes.
      spend(dataUrlLength(mimeType, blobEntry.size))
      const blobBytes = await readEntry(file, blobEntry)
      filled.push({ target, dataUrl: `data:${mimeType};base64,${bytesToBase64(blobBytes)}` })
    }

    const filledByTarget = new Map(filled.map(({ target, dataUrl }) => [target, dataUrl]))
    const assets = (body.assets as Record<string, unknown>[]).map((asset) => {
      return { ...omitKeys(asset, ['file', 'mimeType']), dataUrl: filledByTarget.get(asset) }
    })
    const candidate: Record<string, unknown> = { ...body, assets }
    if (isRecord(body.musicTrack) && filledByTarget.has(body.musicTrack)) {
      candidate.musicTrack = {
        ...omitKeys(body.musicTrack, ['file', 'mimeType']),
        dataUrl: filledByTarget.get(body.musicTrack),
      }
    }

    const parsed = parseMemoir(candidate)
    // The envelope is checked against the memoir inside it, then dropped: from here on it is a plain memoir.
    // One that does not match is damaged and left out, never opened.
    if (envelope && (
      !parsed
      || parsed.id !== envelope.id
      || parsed.createdAt !== envelope.createdAt
      || parsed.updatedAt !== envelope.updatedAt
      || parsed.sealedUntil === undefined
      || parsed.sealedUntil !== envelope.sealedUntil
    )) {
      skippedUnreadable += 1
      continue
    }
    if (!parsed || parsed.id !== item.id || parsed.assets.length !== assets.length) {
      throw new BackupError(MSG_DAMAGED)
    }
    // A soundtrack that was in the file must still be there after parsing, never silently dropped.
    if (body.musicTrack !== undefined && body.musicTrack !== null) {
      const rawKind = isRecord(body.musicTrack) ? body.musicTrack.kind : undefined
      if (!parsed.musicTrack || parsed.musicTrack.kind !== rawKind) {
        throw new BackupError(`The soundtrack of "${memoirName(parsed) || parsed.id}" couldn't be read, so nothing was restored.`)
      }
    }
    // Bytes only ever become an image or audio data URL.
    if (
      !parsed.assets.every((asset) => asset.dataUrl.startsWith('data:image/'))
      || (parsed.musicTrack?.kind === 'audio' && !parsed.musicTrack.dataUrl.startsWith('data:audio/'))
    ) {
      throw new BackupError(MSG_DAMAGED)
    }
    memoirs.push(parsed)
  }

  return { createdAt: manifest.createdAt, memoirs, skippedSealed, skippedUnreadable }
}

export async function readLibraryBackup(file: Blob, limits?: LibraryBackupLimits): Promise<LibraryBackupReadResult> {
  try {
    const result = await readLibraryBackupOrThrow(file, limits)
    return {
      ok: true,
      createdAt: result.createdAt,
      memoirs: result.memoirs,
      ...(result.skippedSealed > 0 ? { skippedSealed: result.skippedSealed } : {}),
      ...(result.skippedUnreadable > 0 ? { skippedUnreadable: result.skippedUnreadable } : {}),
    }
  } catch (error) {
    return { ok: false, error: error instanceof BackupError ? error.message : MSG_DAMAGED }
  }
}

/* ---------- merging ---------- */

/** True when the incoming copy is strictly newer than the stored one, by instant. An unreadable incoming time is never newer. */
export function isIncomingNewer(existingUpdatedAt: string, incomingUpdatedAt: string): boolean {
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

/** Deep equality of two memoirs (or any plain values), key order aside. */
export function sameContent(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => sameContent(item, b[index]))
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameContent(a[key], b[key]))
  }
  return false
}

/**
 * Every incoming memoir as `parseMemoir` reads it. Throws before returning if one is invalid, so a caller that
 * validates first never fails half way (`mergeLibrary` and the library's own `merge`).
 */
export function validateIncomingMemoirs(incoming: readonly Memoir[]): Memoir[] {
  const validated: Memoir[] = []
  for (const rawItem of incoming) {
    const parsed = !SEAL_AWARE && carriesSeal(rawItem) ? null : parseMemoir(rawItem)
    if (!parsed) {
      throw new Error("One of the memoirs in this backup couldn't be read. Nothing was changed.")
    }
    validated.push(parsed)
  }
  return validated
}

export type MergeOptions = {
  /** Makes the new id for a memoir whose own id is taken. Defaults to createId. */
  createId?: () => string
}

/**
 * Adds backup memoirs to the library. Never removes or overwrites anything it can't tell apart:
 * every existing record is kept as the same object, even when two share an id.
 *
 * - The same id with a newer updatedAt replaces the one existing copy (updated); older or equal is unchanged.
 * - Identical content is unchanged.
 * - A memoir whose id belongs to a different memoir (ids that repeat in the library, or a second
 *   different memoir with the same id in the backup) is added under a new id and listed in `renamed`.
 *
 * Throws before returning if an incoming memoir is invalid.
 */
export function mergeLibrary(
  existing: readonly Memoir[],
  incoming: readonly Memoir[],
  options?: MergeOptions,
): LibraryMergeResult {
  const validatedIncoming = validateIncomingMemoirs(incoming)

  const merged = [...existing]
  const indexesById = new Map<string, number[]>()
  const usedIds = new Set<string>()
  merged.forEach((item, index) => {
    usedIds.add(item.id)
    const indexes = indexesById.get(item.id)
    if (indexes) {
      indexes.push(index)
    } else {
      indexesById.set(item.id, [index])
    }
  })
  for (const candidate of validatedIncoming) {
    usedIds.add(candidate.id)
  }

  const makeId = options?.createId ?? createId
  const freshId = (): string => {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const id = makeId()
      if (id && !usedIds.has(id)) {
        usedIds.add(id)
        return id
      }
    }
    throw new Error("Couldn't make a new id for a restored memoir. Nothing was changed.")
  }

  let added = 0
  let updated = 0
  let unchanged = 0
  const renamed: RenamedMemoir[] = []
  const seenIncoming = new Map<string, Memoir[]>()

  const addUnderNewId = (candidate: Memoir): void => {
    const newId = freshId()
    merged.push({ ...candidate, id: newId })
    renamed.push({ title: memoirName(candidate), id: candidate.id, newId })
    added += 1
  }

  for (const candidate of validatedIncoming) {
    const earlier = seenIncoming.get(candidate.id)
    if (earlier) {
      if (earlier.some((item) => sameContent(item, candidate))) {
        unchanged += 1
      } else {
        earlier.push(candidate)
        addUnderNewId(candidate)
      }
      continue
    }
    seenIncoming.set(candidate.id, [candidate])

    const indexes = indexesById.get(candidate.id)
    if (!indexes) {
      indexesById.set(candidate.id, [merged.length])
      merged.push(candidate)
      added += 1
    } else if (indexes.some((index) => sameContent(merged[index], candidate))) {
      unchanged += 1
    } else if (indexes.length === 1) {
      // A copy with no seal never replaces a sealed memoir that is stored: that would quietly undo the seal.
      const wouldUnseal = sealDay(merged[indexes[0]]) !== '' && sealDay(candidate) === ''
      if (!wouldUnseal && isIncomingNewer(merged[indexes[0]].updatedAt, candidate.updatedAt)) {
        merged[indexes[0]] = candidate
        updated += 1
      } else {
        unchanged += 1
      }
    } else {
      addUnderNewId(candidate)
    }
  }

  return { memoirs: merged, added, updated, unchanged, renamed }
}
