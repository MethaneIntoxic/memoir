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
 * A JSON text for `raw` that does not depend on key order and that two different values never share. Plain values
 * are written as JSON does, with object keys sorted. What JSON cannot tell apart is written as a one-key tag
 * object: `undefined` (in an object or an array: `{a: undefined}` is not `{}` after a structured clone),
 * `NaN`, `Infinity`, `-Infinity` and `-0`, a bigint, a `Date` (never its string), a hole in a sparse array,
 * every typed array with its type and bytes, an `ArrayBuffer`, and a `Map` or `Set` as entries sorted by their own
 * text. A key of a plain object that starts with `$` gets one more `$`, so no object a person's data holds can look
 * like a tag. Throws `SalvageKeyError` for a value this cannot write the same way twice: a cycle, a function, a
 * symbol, a `Blob` or any other object that is not plain.
 */
export function canonicalJson(raw: unknown): string {
  return writeCanonical(raw, false)
}

/**
 * A description of a value that `canonicalJson` cannot write, for the stable fallback key: the same shape as
 * `canonicalJson`, but what it would refuse is described instead. A `Blob` by its size and type (a `File` by its name
 * too), a cycle by how far up it points, a function or symbol by its kind, any other object by its type and own
 * enumerable properties. Never throws.
 */
export function describeStructure(raw: unknown): string {
  return writeCanonical(raw, true)
}

function writeCanonical(raw: unknown, lenient: boolean): string {
  const path: object[] = []
  const tag = (name: string, text: string): string => `{"$${name}":${text}}`
  const keyText = (key: string): string => JSON.stringify(key.startsWith('$') ? `$${key}` : key)
  const write = (value: unknown): string => {
    if (value === null) return 'null'
    switch (typeof value) {
      case 'string':
        return JSON.stringify(value)
      case 'number':
        if (Number.isNaN(value)) return tag('num', '"NaN"')
        if (value === Infinity) return tag('num', '"Infinity"')
        if (value === -Infinity) return tag('num', '"-Infinity"')
        return Object.is(value, -0) ? tag('num', '"-0"') : JSON.stringify(value)
      case 'boolean':
        return value ? 'true' : 'false'
      case 'undefined':
        return tag('undefined', '1')
      case 'bigint':
        return tag('bigint', JSON.stringify(String(value)))
      case 'function':
        if (lenient) return tag('function', '1')
        throw new SalvageKeyError('A function or a symbol cannot be keyed.')
      case 'symbol':
        if (lenient) return tag('symbol', JSON.stringify(value.description ?? ''))
        throw new SalvageKeyError('A function or a symbol cannot be keyed.')
      default:
        break
    }
    const object = value as object
    const up = path.indexOf(object)
    if (up !== -1) {
      if (lenient) return tag('cycle', String(path.length - up))
      throw new SalvageKeyError('A value that refers to itself cannot be keyed.')
    }
    path.push(object)
    try {
      if (object instanceof Date) {
        const time = object.getTime()
        return tag('date', Number.isNaN(time) ? '"invalid"' : JSON.stringify(new Date(time).toISOString()))
      }
      if (object instanceof ArrayBuffer) return tag('buffer', `"${hex(new Uint8Array(object))}"`)
      if (ArrayBuffer.isView(object)) {
        const bytes = new Uint8Array(object.buffer, object.byteOffset, object.byteLength)
        return tag('typed', `{"type":${JSON.stringify(Object.prototype.toString.call(object))},"hex":"${hex(bytes)}"}`)
      }
      if (Array.isArray(object)) {
        const parts: string[] = []
        for (let index = 0; index < object.length; index += 1) parts.push(index in object ? write(object[index]) : tag('hole', '1'))
        return `[${parts.join(',')}]`
      }
      if (object instanceof Map) {
        const entries = [...object].map(([key, entry]) => `[${write(key)},${write(entry)}]`).sort()
        return tag('map', `[${entries.join(',')}]`)
      }
      if (object instanceof Set) {
        return tag('set', `[${[...object].map((entry) => write(entry)).sort().join(',')}]`)
      }
      if (!isPlainObject(object)) {
        if (!lenient) throw new SalvageKeyError('A value of this kind cannot be written as JSON.')
        if (typeof Blob !== 'undefined' && object instanceof Blob) {
          const name = (object as { name?: unknown }).name
          return tag('blob', `{"size":${object.size},"type":${JSON.stringify(object.type)}${typeof name === 'string' ? `,"name":${JSON.stringify(name)}` : ''}}`)
        }
        return tag('object', `{"type":${JSON.stringify(Object.prototype.toString.call(object))},"value":${writeProperties(object as Record<string, unknown>)}}`)
      }
      return writeProperties(object as Record<string, unknown>)
    } finally {
      path.pop()
    }
  }
  const writeProperties = (record: Record<string, unknown>): string => {
    const parts: string[] = []
    for (const key of Object.keys(record).sort()) {
      let entry: string
      try {
        entry = write(record[key])
      } catch (error) {
        // A getter that throws is described, never refused, and only in the description.
        if (!lenient) throw error
        entry = tag('unreadable', '1')
      }
      parts.push(`${keyText(key)}:${entry}`)
    }
    return `{${parts.join(',')}}`
  }
  return write(raw)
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
const UNKEYED_PREFIX = 'unkeyed-'

/**
 * Where a value came from, for the fallback key of a value that cannot be keyed: the `source` it was found in and
 * its `position` among the values of that import.
 */
export type SalvageKeyContext = { source: string; position: number }

/**
 * `<kind>:<sha-256 of the canonical JSON of raw>`. A value that cannot be keyed (a `Blob`, a cycle) gets
 * `<kind>:unkeyed-<sha-256 of source, position and a description of its structure>` instead, so one such value
 * cannot fail a whole batch, and the same import run again (a migration retry) finds the record it stored the
 * first time instead of storing another. Two values of the same source, position and shape are one record: for a value
 * that cannot be compared that is the best that can be said. Without a `context` the key is made from the
 * description alone.
 */
export async function salvageKey(kind: string, raw: unknown, context?: SalvageKeyContext): Promise<string> {
  let text: string
  try {
    text = canonicalJson(raw)
  } catch (error) {
    if (error instanceof SalvageKeyError) {
      const described = JSON.stringify({ source: context?.source ?? null, position: context?.position ?? null, shape: describeStructure(raw) })
      return `${kind}:${UNKEYED_PREFIX}${await sha256Hex(described)}`
    }
    throw error
  }
  return `${kind}:${await sha256Hex(text)}`
}

/** True for a key `salvageKey` made for a value it could not key. */
export function isUnkeyedSalvageKey(key: string): boolean {
  return key.includes(`:${UNKEYED_PREFIX}`)
}
