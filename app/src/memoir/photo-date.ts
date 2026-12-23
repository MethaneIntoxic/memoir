import { normalizeStoredDay } from '../../../packages/memoir-core/index.mjs'

/**
 * Reads the day a photo was taken from its EXIF block (JPEG and HEIC/HEIF), before the canvas
 * re-encode throws the metadata away. It reads untrusted files, so every offset and length is
 * checked against the bytes it has, how much it reads is capped, and it never throws. Anything
 * odd or impossible (31 February, year 0000, the future) gives undefined. It returns the camera's
 * own wall-clock day, so no time zone is applied and the day never shifts. Only the day is ever stored.
 * Adding many photos at once (catch-up.ts) also uses the time, in memory, to put a day's photos in order;
 * nothing reads the location or any other metadata, and never the file's modified time.
 */

/** The most of a file that is looked at to find the EXIF block. */
export const PHOTO_HEAD_BYTES = 512 * 1024
/** The largest EXIF block that is read from further into a HEIC file. */
export const PHOTO_EXIF_MAX_BYTES = 256 * 1024

const MAX_JPEG_SEGMENTS = 64
const MAX_BOXES = 256
const MAX_IFD_ENTRIES = 1024
const MAX_ITEMS = 4096
const MAX_EXTENTS = 16
const MAX_BRANDS = 32

const TAG_EXIF_IFD = 0x8769
const TAG_DATE_TIME_ORIGINAL = 0x9003
const TAG_DATE_TIME_DIGITIZED = 0x9004
const TYPE_ASCII = 2
const TYPE_LONG = 4
const ENTRY_BYTES = 12
const HEIF_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'])

function readU8(data: Uint8Array, offset: number): number {
  return Number.isSafeInteger(offset) && offset >= 0 && offset < data.length ? data[offset] : -1
}

function readU16(data: Uint8Array, offset: number, little: boolean): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 2 > data.length) return -1
  return little ? data[offset] | (data[offset + 1] << 8) : (data[offset] << 8) | data[offset + 1]
}

function readU32(data: Uint8Array, offset: number, little: boolean): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 4 > data.length) return -1
  const value = little
    ? data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)
    : (data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]
  return value >>> 0
}

/** A big-endian whole number of 0, 4 or 8 bytes; -1 for any other size, a truncated read, or an unsafe value. */
function readSized(data: Uint8Array, offset: number, size: number): number {
  if (size === 0) return 0
  if (size === 4) return readU32(data, offset, false)
  if (size === 8) {
    const high = readU32(data, offset, false)
    const low = readU32(data, offset + 4, false)
    return high < 0 || low < 0 || high > 0x1fffff ? -1 : high * 2 ** 32 + low
  }
  return -1
}

function fourcc(data: Uint8Array, offset: number): string {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 4 > data.length) return ''
  return String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3])
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39
}

/** When a photo was taken, on the camera's own clock. `time` is "HH:MM:SS", or '' when only the day is usable. */
export type PhotoMoment = { day: string; time: string }

/** " HH:MM:SS" after the day of an EXIF date, or ''. */
function parseExifTime(data: Uint8Array, offset: number): string {
  if (offset + 9 > data.length) return ''
  const match = /^[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)$/.exec(String.fromCharCode(...data.subarray(offset, offset + 9)))
  return match ? `${match[1]}:${match[2]}:${match[3]}` : ''
}

/** "YYYY:MM:DD" (or with dashes) at the start of an EXIF date, as a day; undefined for anything else. */
function parseExifDay(data: Uint8Array, offset: number, now: Date): string | undefined {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset + 10 > data.length) return undefined
  const at = (index: number) => data[offset + index]
  for (const index of [0, 1, 2, 3, 5, 6, 8, 9]) {
    if (!isDigit(at(index))) return undefined
  }
  const separators = [at(4), at(7)]
  if (!separators.every((code) => code === 0x3a || code === 0x2d)) return undefined
  const text = String.fromCharCode(...Array.from({ length: 10 }, (_, index) => at(index)))
  const day = `${text.slice(0, 4)}-${text.slice(5, 7)}-${text.slice(8, 10)}`
  return normalizeStoredDay(day, now) ?? undefined
}

type IfdEntry = { tag: number; type: number; count: number; valueAt: number }

/** The entries of one IFD that fit inside the data, at most MAX_IFD_ENTRIES. */
function readIfd(tiff: Uint8Array, offset: number, little: boolean): IfdEntry[] {
  const declared = readU16(tiff, offset, little)
  if (declared < 0) return []
  const room = Math.floor((tiff.length - offset - 2) / ENTRY_BYTES)
  const total = Math.min(declared, MAX_IFD_ENTRIES, room)
  const entries: IfdEntry[] = []
  for (let index = 0; index < total; index += 1) {
    const at = offset + 2 + index * ENTRY_BYTES
    entries.push({
      tag: readU16(tiff, at, little),
      type: readU16(tiff, at + 2, little),
      count: readU32(tiff, at + 4, little),
      valueAt: at + 8,
    })
  }
  return entries
}

function readDateEntry(tiff: Uint8Array, entry: IfdEntry, little: boolean, now: Date): PhotoMoment | undefined {
  // A date is "YYYY:MM:DD HH:MM:SS" plus a NUL, so it never fits in the 4-byte inline value.
  if (entry.type !== TYPE_ASCII || entry.count < 10) return undefined
  const location = readU32(tiff, entry.valueAt, little)
  // The whole declared value must be inside the block, not just the 10 bytes that are read.
  if (location < 8 || location + entry.count > tiff.length) return undefined
  const day = parseExifDay(tiff, location, now)
  return day ? { day, time: entry.count >= 19 ? parseExifTime(tiff, location + 10) : '' } : undefined
}

/** The capture moment from a TIFF structure (the EXIF block without its "Exif" prefix). */
function tiffMoment(tiff: Uint8Array, now: Date): PhotoMoment | undefined {
  if (tiff.length < 8) return undefined
  const little = tiff[0] === 0x49 && tiff[1] === 0x49
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d
  if (!little && !big) return undefined
  if (readU16(tiff, 2, little) !== 42) return undefined

  const ifd0 = readU32(tiff, 4, little)
  if (ifd0 < 8) return undefined
  const pointer = readIfd(tiff, ifd0, little).find((entry) => entry.tag === TAG_EXIF_IFD && entry.type === TYPE_LONG)
  if (!pointer) return undefined

  // Only this one pointer is followed, and never into a further pointer, so a looping file cannot loop.
  const exifIfd = readU32(tiff, pointer.valueAt, little)
  if (exifIfd < 8) return undefined
  const entries = readIfd(tiff, exifIfd, little)
  for (const tag of [TAG_DATE_TIME_ORIGINAL, TAG_DATE_TIME_DIGITIZED]) {
    const entry = entries.find((candidate) => candidate.tag === tag)
    const moment = entry ? readDateEntry(tiff, entry, little, now) : undefined
    if (moment) return moment
  }
  return undefined
}

function isJpeg(data: Uint8Array): boolean {
  return data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
}

const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]

/** The TIFF structure inside a JPEG's EXIF segment, or undefined. */
function jpegTiff(data: Uint8Array): Uint8Array | undefined {
  let position = 2
  for (let segments = 0; segments < MAX_JPEG_SEGMENTS && position + 2 <= data.length; segments += 1) {
    if (data[position] !== 0xff) return undefined
    const marker = readU8(data, position + 1)
    if (marker === 0xff) {
      position += 1
      continue
    }
    if (marker === 0x00) return undefined
    // Markers with no length: TEM and RSTn (and a stray SOI).
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      position += 2
      continue
    }
    // End of image, or the start of the picture data: no EXIF after this.
    if (marker === 0xd9 || marker === 0xda) return undefined

    const length = readU16(data, position + 2, false)
    if (length < 2) return undefined
    const start = position + 4
    const end = Math.min(position + 2 + length, data.length)
    if (marker === 0xe1 && end - start >= EXIF_PREFIX.length + 8 && EXIF_PREFIX.every((code, index) => data[start + index] === code)) {
      return data.subarray(start + EXIF_PREFIX.length, end)
    }
    position += 2 + length
  }
  return undefined
}

type Box = { type: string; bodyStart: number; end: number }

/** The boxes that start inside [start, end). A box that runs past `end` is cut short, and is the last one. */
function readBoxes(data: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = []
  const limit = Math.min(end, data.length)
  let position = start
  while (position + 8 <= limit && boxes.length < MAX_BOXES) {
    let size = readU32(data, position, false)
    let header = 8
    if (size === 1) {
      const high = readU32(data, position + 8, false)
      const low = readU32(data, position + 12, false)
      if (high < 0 || low < 0 || high > 0x1fffff) break
      size = high * 2 ** 32 + low
      header = 16
    } else if (size === 0) {
      size = limit - position
    }
    // A box smaller than its own header would never move forward.
    if (size < header) break
    boxes.push({ type: fourcc(data, position + 4), bodyStart: position + header, end: Math.min(position + size, limit) })
    if (position + size >= limit) break
    position += size
  }
  return boxes
}

function isHeif(data: Uint8Array): boolean {
  const ftyp = readBoxes(data, 0, data.length)[0]
  if (!ftyp || ftyp.type !== 'ftyp') return false
  if (HEIF_BRANDS.has(fourcc(data, ftyp.bodyStart))) return true
  for (let index = 0, at = ftyp.bodyStart + 8; index < MAX_BRANDS && at + 4 <= ftyp.end; index += 1, at += 4) {
    if (HEIF_BRANDS.has(fourcc(data, at))) return true
  }
  return false
}

/** The id of the item that holds the EXIF block, from the item info box. */
function findExifItemId(data: Uint8Array, iinf: Box): number {
  const version = readU8(data, iinf.bodyStart)
  const countSize = version === 0 ? 2 : 4
  const first = iinf.bodyStart + 4 + countSize
  if (version < 0 || first > iinf.end) return -1
  for (const infe of readBoxes(data, first, iinf.end)) {
    if (infe.type !== 'infe') continue
    const infeVersion = readU8(data, infe.bodyStart)
    if (infeVersion === 2 && fourcc(data, infe.bodyStart + 8) === 'Exif') return readU16(data, infe.bodyStart + 4, false)
    if (infeVersion === 3 && fourcc(data, infe.bodyStart + 10) === 'Exif') return readU32(data, infe.bodyStart + 4, false)
  }
  return -1
}

/** Where, in the file, the item with this id is stored, from the item location box. */
function findItemRange(data: Uint8Array, iloc: Box, itemId: number): { start: number; length: number } | undefined {
  const version = readU8(data, iloc.bodyStart)
  if (version < 0 || version > 2) return undefined
  const sizes = readU8(data, iloc.bodyStart + 4)
  const baseSizes = readU8(data, iloc.bodyStart + 5)
  if (sizes < 0 || baseSizes < 0) return undefined
  const offsetSize = sizes >> 4
  const lengthSize = sizes & 15
  const baseOffsetSize = baseSizes >> 4
  const indexSize = version === 0 ? 0 : baseSizes & 15

  let at = iloc.bodyStart + 6
  const itemCount = version < 2 ? readU16(data, at, false) : readU32(data, at, false)
  at += version < 2 ? 2 : 4
  if (itemCount < 0) return undefined

  for (let item = 0; item < Math.min(itemCount, MAX_ITEMS); item += 1) {
    const id = version < 2 ? readU16(data, at, false) : readU32(data, at, false)
    at += version < 2 ? 2 : 4
    let method = 0
    if (version !== 0) {
      method = readU16(data, at, false) & 0xf
      at += 2
    }
    const reference = readU16(data, at, false)
    at += 2
    const base = readSized(data, at, baseOffsetSize)
    at += baseOffsetSize
    const extentCount = readU16(data, at, false)
    at += 2
    if (id < 0 || reference < 0 || base < 0 || extentCount < 0 || extentCount > MAX_EXTENTS) return undefined

    let extent: { start: number; length: number } | undefined
    for (let index = 0; index < extentCount; index += 1) {
      at += indexSize
      const offset = readSized(data, at, offsetSize)
      at += offsetSize
      const length = readSized(data, at, lengthSize)
      at += lengthSize
      if (offset < 0 || length < 0) return undefined
      if (index === 0) extent = { start: base + offset, length }
    }
    if (at > iloc.end) return undefined

    if (id === itemId) {
      // Only one plain extent stored in the file itself.
      return method === 0 && reference === 0 && extentCount === 1 && extent ? extent : undefined
    }
  }
  return undefined
}

/** Where the HEIC file's EXIF item is stored (absolute file offsets), or undefined. */
function findHeifExifRange(data: Uint8Array): { start: number; length: number } | undefined {
  const meta = readBoxes(data, 0, data.length).find((box) => box.type === 'meta')
  if (!meta) return undefined
  const children = readBoxes(data, meta.bodyStart + 4, meta.end)
  const iinf = children.find((box) => box.type === 'iinf')
  const iloc = children.find((box) => box.type === 'iloc')
  if (!iinf || !iloc) return undefined

  const itemId = findExifItemId(data, iinf)
  if (itemId < 0) return undefined
  const range = findItemRange(data, iloc, itemId)
  // The item starts with a 4-byte header offset, then at least a TIFF header.
  if (!range || range.length < 12 || range.length > PHOTO_EXIF_MAX_BYTES || !Number.isSafeInteger(range.start + range.length)) {
    return undefined
  }
  return range
}

/** The TIFF structure inside a HEIC EXIF item: a 4-byte offset to the TIFF header, then the data. */
function heifTiff(payload: Uint8Array): Uint8Array | undefined {
  const skip = readU32(payload, 0, false)
  if (skip < 0 || 4 + skip + 8 > payload.length) return undefined
  return payload.subarray(4 + skip)
}

/**
 * The day a photo was taken, as YYYY-MM-DD, from its EXIF DateTimeOriginal, else DateTimeDigitized.
 * Undefined when there is no usable date. Never throws.
 */
export async function readPhotoDay(file: Blob, now: Date = new Date()): Promise<string | undefined> {
  return (await readPhotoMoment(file, now))?.day
}

/** The day and the time a photo was taken. Undefined when there is no usable day. Never throws. */
export async function readPhotoMoment(file: Blob, now: Date = new Date()): Promise<PhotoMoment | undefined> {
  try {
    const head = new Uint8Array(await file.slice(0, PHOTO_HEAD_BYTES).arrayBuffer())

    if (isJpeg(head)) {
      const tiff = jpegTiff(head)
      return tiff ? tiffMoment(tiff, now) : undefined
    }

    if (isHeif(head)) {
      const range = findHeifExifRange(head)
      if (!range) return undefined
      const end = range.start + range.length
      let payload: Uint8Array | undefined
      if (end <= head.length) {
        payload = head.subarray(range.start, end)
      } else if (end <= file.size) {
        payload = new Uint8Array(await file.slice(range.start, end).arrayBuffer())
      }
      const tiff = payload ? heifTiff(payload) : undefined
      return tiff ? tiffMoment(tiff, now) : undefined
    }
  } catch {
    // A file that cannot be read has no date.
  }
  return undefined
}
