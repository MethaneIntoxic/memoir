/**
 * The deterministic key of a salvage record (docs/19 3.1, 3.2): `<kind>:<sha-256 of the canonical raw JSON>`,
 * so that repeating an import cannot add a second copy of the same unreadable value.
 *
 * SHA-256 comes from `crypto.subtle` when the page has it. A page served over plain HTTP (a LAN address) has no
 * `crypto.subtle`, so there is a plain implementation with the same output: the key must not depend on where it
 * was computed. Hashing is asynchronous and must happen outside any IndexedDB transaction.
 */

export class SalvageKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SalvageKeyError'
  }
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * A JSON text for `raw` that does not depend on key order: object keys sorted, `undefined` left out of objects
 * and `null` in arrays (as `JSON.stringify` does), `toJSON` honoured, typed arrays and buffers written as tagged
 * hex. Throws `SalvageKeyError` for a value that cannot be written the same way twice (a cycle, a function, a
 * bigint, a Blob).
 */
export function canonicalJson(raw: unknown): string {
  const path = new Set<object>()
  const write = (value: unknown, inArray: boolean): string | undefined => {
    if (value === null) return 'null'
    switch (typeof value) {
      case 'string':
        return JSON.stringify(value)
      case 'number':
        return Number.isFinite(value) ? JSON.stringify(Object.is(value, -0) ? 0 : value) : 'null'
      case 'boolean':
        return value ? 'true' : 'false'
      case 'undefined':
        return inArray ? 'null' : undefined
      case 'function':
      case 'symbol':
        return inArray ? 'null' : undefined
      case 'bigint':
        throw new SalvageKeyError('A bigint cannot be written as JSON.')
      default:
        break
    }
    const object = value as object
    if (path.has(object)) throw new SalvageKeyError('A value that refers to itself cannot be keyed.')
    path.add(object)
    try {
      const withJson = object as { toJSON?: unknown }
      if (typeof withJson.toJSON === 'function') {
        const converted: unknown = (withJson.toJSON as () => unknown).call(object)
        return converted === object ? undefined : write(converted, inArray)
      }
      if (ArrayBuffer.isView(object) || object instanceof ArrayBuffer) {
        const bytes = object instanceof ArrayBuffer ? new Uint8Array(object) : new Uint8Array(object.buffer, object.byteOffset, object.byteLength)
        return `{"$bytes":"${hex(bytes)}"}`
      }
      if (Array.isArray(object)) {
        return `[${object.map((entry) => write(entry, true)).join(',')}]`
      }
      if (!isPlainObject(object)) throw new SalvageKeyError('A value of this kind cannot be written as JSON.')
      const record = object as Record<string, unknown>
      const parts: string[] = []
      for (const key of Object.keys(record).sort()) {
        const text = write(record[key], false)
        if (text !== undefined) parts.push(`${JSON.stringify(key)}:${text}`)
      }
      return `{${parts.join(',')}}`
    } finally {
      path.delete(object)
    }
  }
  return write(raw, false) ?? 'null'
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** SHA-256 in plain code, for pages without `crypto.subtle`. */
export function sha256Plain(bytes: Uint8Array): string {
  const length = bytes.length
  const padded = new Uint8Array(((length + 9 + 63) >> 6) << 6)
  padded.set(bytes)
  padded[length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor(length / 0x20000000), false)
  view.setUint32(padded.length - 4, (length << 3) >>> 0, false)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits))
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) w[index] = view.getUint32(offset + index * 4, false)
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^ (w[index - 15] >>> 3)
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^ (w[index - 2] >>> 10)
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = h
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const choose = (e & f) ^ (~e & g)
      const t1 = (hh + s1 + choose + K[index] + w[index]) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + majority) >>> 0
      hh = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h[0] = (h[0] + a) >>> 0
    h[1] = (h[1] + b) >>> 0
    h[2] = (h[2] + c) >>> 0
    h[3] = (h[3] + d) >>> 0
    h[4] = (h[4] + e) >>> 0
    h[5] = (h[5] + f) >>> 0
    h[6] = (h[6] + g) >>> 0
    h[7] = (h[7] + hh) >>> 0
  }
  return Array.from(h, (word) => word.toString(16).padStart(8, '0')).join('')
}

/** SHA-256 of the UTF-8 bytes of `text`, as 64 hex digits. */
export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const subtle = typeof globalThis.crypto === 'undefined' ? undefined : globalThis.crypto.subtle
  if (subtle) {
    try {
      return hex(new Uint8Array(await subtle.digest('SHA-256', bytes)))
    } catch {
      // Fall back to the plain one, which gives the same answer.
    }
  }
  return sha256Plain(bytes)
}

/** `<kind>:<sha-256 of the canonical JSON of raw>`. */
export async function salvageKey(kind: string, raw: unknown): Promise<string> {
  return `${kind}:${await sha256Hex(canonicalJson(raw))}`
}
