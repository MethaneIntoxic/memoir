/*
 * Password protection for a library backup. The finished backup ZIP is encrypted as one piece and
 * wrapped in a small container, using WebCrypto only: PBKDF2-SHA-256 turns the password into an
 * AES-256-GCM key, and the whole header is bound to the ciphertext as additional data, so changing
 * any header byte makes decryption fail.
 *
 * Container, all numbers big-endian:
 *
 *   offset  size  field
 *        0    13  magic, ASCII "MEMOIR-LOCKED"
 *       13     1  format version, 1
 *       14     1  KDF name length (6)
 *       15     6  KDF name, ASCII "PBKDF2"
 *       21     1  hash name length (7)
 *       22     7  hash name, ASCII "SHA-256"
 *       29     4  PBKDF2 iterations
 *       33     1  salt length (16)
 *       34    16  salt
 *       50     1  IV length (12)
 *       51    12  IV
 *       63     n  AES-256-GCM ciphertext followed by its 16-byte tag (n >= 16)
 *
 * The additional data is bytes 0 to 62, the header exactly as stored. The password is normalised
 * to NFKC and encoded as UTF-8 before it is used. Nothing here keeps the password.
 */

export const LOCKED_BACKUP_EXTENSION = '.memoir-locked'
export const LOCKED_BACKUP_MIME = 'application/vnd.memoir+zip'

export const LOCKED_BACKUP_VERSION = 1
export const LOCKED_BACKUP_KDF = 'PBKDF2'
export const LOCKED_BACKUP_HASH = 'SHA-256'
export const LOCKED_BACKUP_ITERATIONS = 600_000
export const MIN_LOCKED_ITERATIONS = 100_000
export const MAX_LOCKED_ITERATIONS = 10_000_000
export const LOCKED_SALT_BYTES = 16
export const LOCKED_IV_BYTES = 12
const TAG_BYTES = 16

const MAGIC = new TextEncoder().encode('MEMOIR-LOCKED')
const KDF_BYTES = new TextEncoder().encode(LOCKED_BACKUP_KDF)
const HASH_BYTES = new TextEncoder().encode(LOCKED_BACKUP_HASH)

const VERSION_OFFSET = MAGIC.length
const ITERATIONS_OFFSET = VERSION_OFFSET + 1 + 1 + KDF_BYTES.length + 1 + HASH_BYTES.length
const SALT_OFFSET = ITERATIONS_OFFSET + 4 + 1
const IV_OFFSET = SALT_OFFSET + LOCKED_SALT_BYTES + 1
export const LOCKED_HEADER_BYTES = IV_OFFSET + LOCKED_IV_BYTES

/**
 * Most a protected file may hold: the largest ZIP a backup can be (ZIP32), the header and the tag.
 * Kept here, not imported, so this module stands alone.
 */
export const MAX_LOCKED_BACKUP_BYTES = 0xffff_fffe + LOCKED_HEADER_BYTES + TAG_BYTES

export type LockedHeader = {
  version: number
  iterations: number
  salt: Uint8Array
  iv: Uint8Array
  /** The header exactly as stored; it is the additional data of the encryption. */
  raw: Uint8Array
}

export type LockedInspection =
  | { ok: true; header: LockedHeader }
  | { ok: false }

export type UnlockResult =
  | { ok: true; blob: Blob }
  /** The password is wrong, or the file was changed or cut short. They cannot be told apart. */
  | { ok: false; reason: 'cannot-open' }
  /** The header is not one this version of Memoir would have written, so no work was done. */
  | { ok: false; reason: 'not-valid' }
  /** The file could not be read, or the key could not be made. A different password would not help. */
  | { ok: false; reason: 'unreadable' }

export type LockOptions = {
  /**
   * For tests only: fewer iterations than production makes the tests quick. Still has to be inside
   * the range a restore accepts. Leave it out and the file always uses LOCKED_BACKUP_ITERATIONS.
   */
  testOnlyIterations?: number
}

function startsWithMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC.length) return false
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (bytes[index] !== MAGIC[index]) return false
  }
  return true
}

function matches(bytes: Uint8Array, offset: number, expected: Uint8Array): boolean {
  if (bytes.byteLength < offset + expected.byteLength) return false
  return expected.every((value, index) => bytes[offset + index] === value)
}

/** True when the file begins with the protected-backup magic. Reads only the first few bytes. */
export async function isLockedBackup(file: Blob): Promise<boolean> {
  if (file.size < MAGIC.length) return false
  return startsWithMagic(new Uint8Array(await file.slice(0, MAGIC.length).arrayBuffer()))
}

/**
 * Checks the header alone, with no password and no key work. Anything this version would not have
 * written is refused here.
 */
export function parseLockedHeader(bytes: Uint8Array, totalBytes = bytes.byteLength): LockedInspection {
  if (totalBytes > MAX_LOCKED_BACKUP_BYTES) return { ok: false }
  if (bytes.byteLength < LOCKED_HEADER_BYTES || totalBytes < LOCKED_HEADER_BYTES + TAG_BYTES) return { ok: false }
  if (!startsWithMagic(bytes) || bytes[VERSION_OFFSET] !== LOCKED_BACKUP_VERSION) return { ok: false }

  let offset = VERSION_OFFSET + 1
  if (bytes[offset] !== KDF_BYTES.length || !matches(bytes, offset + 1, KDF_BYTES)) return { ok: false }
  offset += 1 + KDF_BYTES.length
  if (bytes[offset] !== HASH_BYTES.length || !matches(bytes, offset + 1, HASH_BYTES)) return { ok: false }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const iterations = view.getUint32(ITERATIONS_OFFSET, false)
  if (iterations < MIN_LOCKED_ITERATIONS || iterations > MAX_LOCKED_ITERATIONS) return { ok: false }
  if (bytes[SALT_OFFSET - 1] !== LOCKED_SALT_BYTES) return { ok: false }
  if (bytes[IV_OFFSET - 1] !== LOCKED_IV_BYTES) return { ok: false }

  const raw = bytes.slice(0, LOCKED_HEADER_BYTES)
  return {
    ok: true,
    header: {
      version: LOCKED_BACKUP_VERSION,
      iterations,
      salt: raw.slice(SALT_OFFSET, SALT_OFFSET + LOCKED_SALT_BYTES),
      iv: raw.slice(IV_OFFSET, IV_OFFSET + LOCKED_IV_BYTES),
      raw,
    },
  }
}

/** Reads and checks the header of a file without reading the rest of it. */
export async function inspectLockedBackup(file: Blob): Promise<LockedInspection> {
  const head = new Uint8Array(await file.slice(0, LOCKED_HEADER_BYTES).arrayBuffer())
  return parseLockedHeader(head, file.size)
}

function buildHeader(iterations: number, salt: Uint8Array, iv: Uint8Array): Uint8Array {
  const header = new Uint8Array(LOCKED_HEADER_BYTES)
  header.set(MAGIC, 0)
  header[VERSION_OFFSET] = LOCKED_BACKUP_VERSION
  let offset = VERSION_OFFSET + 1
  header[offset] = KDF_BYTES.length
  header.set(KDF_BYTES, offset + 1)
  offset += 1 + KDF_BYTES.length
  header[offset] = HASH_BYTES.length
  header.set(HASH_BYTES, offset + 1)
  new DataView(header.buffer).setUint32(ITERATIONS_OFFSET, iterations, false)
  header[SALT_OFFSET - 1] = LOCKED_SALT_BYTES
  header.set(salt, SALT_OFFSET)
  header[IV_OFFSET - 1] = LOCKED_IV_BYTES
  header.set(iv, IV_OFFSET)
  return header
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  const secret = new TextEncoder().encode(password.normalize('NFKC'))
  try {
    const base = await crypto.subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveKey'])
    return await crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: LOCKED_BACKUP_HASH, salt: salt as BufferSource, iterations },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      [usage],
    )
  } finally {
    secret.fill(0)
  }
}

/** Encrypts the finished backup bytes. A fresh salt and IV are drawn for every call. */
export async function lockBackup(plain: Uint8Array, password: string, options: LockOptions = {}): Promise<Blob> {
  if (!password) throw new Error('backup-password-empty')
  const iterations = options.testOnlyIterations ?? LOCKED_BACKUP_ITERATIONS
  if (!Number.isInteger(iterations) || iterations < MIN_LOCKED_ITERATIONS || iterations > MAX_LOCKED_ITERATIONS) {
    throw new Error('backup-lock-iterations-out-of-range')
  }
  const salt = crypto.getRandomValues(new Uint8Array(LOCKED_SALT_BYTES))
  const iv = crypto.getRandomValues(new Uint8Array(LOCKED_IV_BYTES))
  const header = buildHeader(iterations, salt, iv)
  const key = await deriveKey(password, salt, iterations, 'encrypt')
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: header as BufferSource, tagLength: 128 },
    key,
    plain as BufferSource,
  )
  return new Blob([header as BlobPart, sealed], { type: LOCKED_BACKUP_MIME })
}

async function decryptWhole(file: Blob, password: string): Promise<{ plain: ArrayBuffer } | { reason: 'not-valid' | 'unreadable' | 'cannot-open' }> {
  let all: Uint8Array
  try {
    all = new Uint8Array(await file.arrayBuffer())
  } catch {
    return { reason: 'unreadable' }
  }
  // The file may have changed between the two reads, so the key and the additional data come from
  // the header of the bytes that are actually decrypted.
  const again = parseLockedHeader(all)
  if (!again.ok) return { reason: 'not-valid' }
  const { header } = again
  let key: CryptoKey
  try {
    key = await deriveKey(password, header.salt, header.iterations, 'decrypt')
  } catch {
    return { reason: 'unreadable' }
  }
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: header.iv as BufferSource, additionalData: header.raw as BufferSource, tagLength: 128 },
      key,
      all.subarray(LOCKED_HEADER_BYTES) as BufferSource,
    )
    return { plain }
  } catch {
    return { reason: 'cannot-open' }
  }
}

/**
 * Opens a protected backup. The header is checked before any key work. A wrong password, a changed
 * header, a changed body and a cut-short file all come back as the same 'cannot-open'; only a failed
 * decryption does, so a file that cannot be read is never mistaken for a wrong password.
 */
export async function unlockBackup(file: Blob, password: string): Promise<UnlockResult> {
  let inspected: LockedInspection
  try {
    inspected = await inspectLockedBackup(file)
  } catch {
    return { ok: false, reason: 'unreadable' }
  }
  if (!inspected.ok) return { ok: false, reason: 'not-valid' }
  // The ciphertext is only held inside decryptWhole, so it can be released before the ZIP is read.
  const opened = await decryptWhole(file, password)
  if ('reason' in opened) return { ok: false, reason: opened.reason }
  return { ok: true, blob: new Blob([opened.plain], { type: 'application/zip' }) }
}
