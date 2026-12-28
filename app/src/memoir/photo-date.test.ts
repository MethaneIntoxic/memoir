import assert from 'node:assert/strict'
import test from 'node:test'
import { PHOTO_EXIF_MAX_BYTES, PHOTO_HEAD_BYTES, readPhotoDay, readPhotoMoment } from './photo-date.ts'

const NOW = new Date(2026, 5, 15, 12)

// ---- tiny file builders ------------------------------------------------------------------------

type Order = 'II' | 'MM'

class Bytes {
  readonly out: number[] = []
  readonly little: boolean
  constructor(little: boolean) {
    this.little = little
  }
  u8(value: number) { this.out.push(value & 0xff); return this }
  u16(value: number) {
    const bytes = [value & 0xff, (value >>> 8) & 0xff]
    this.out.push(...(this.little ? bytes : bytes.reverse()))
    return this
  }
  u32(value: number) {
    const bytes = [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]
    this.out.push(...(this.little ? bytes : bytes.reverse()))
    return this
  }
  ascii(text: string) {
    for (const char of text) this.out.push(char.charCodeAt(0))
    return this
  }
  raw(bytes: ArrayLike<number>) {
    this.out.push(...Array.from(bytes))
    return this
  }
}

type TiffOptions = {
  order?: Order
  original?: string
  digitized?: string
  /** Where IFD0's Exif pointer points; defaults to the real Exif IFD. */
  exifPointer?: number
  /** IFD0's own offset in the header. */
  ifd0Offset?: number
  /** The declared entry count of the Exif IFD. */
  exifCount?: number
}

const ascii = (text: string) => `${text}\0`

function tiff(options: TiffOptions = {}): Uint8Array {
  const order = options.order ?? 'II'
  const little = order === 'II'
  const dates: Array<[number, string]> = []
  if (options.original !== undefined) dates.push([0x9003, ascii(options.original)])
  if (options.digitized !== undefined) dates.push([0x9004, ascii(options.digitized)])

  const ifd0At = options.ifd0Offset ?? 8
  const exifAt = 8 + 2 + 12 + 4
  const dataAt = exifAt + 2 + dates.length * 12 + 4

  const out = new Bytes(little)
  out.ascii(order).u16(42).u32(ifd0At)
  // IFD0: one entry, the pointer to the Exif IFD.
  out.u16(1).u16(0x8769).u16(4).u32(1).u32(options.exifPointer ?? exifAt).u32(0)
  // Exif IFD.
  out.u16(options.exifCount ?? dates.length)
  let cursor = dataAt
  for (const [tag, text] of dates) {
    out.u16(tag).u16(2).u32(text.length).u32(cursor)
    cursor += text.length
  }
  out.u32(0)
  for (const [, text] of dates) out.ascii(text)
  return Uint8Array.from(out.out)
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const joined = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    joined.set(part, at)
    at += part.length
  }
  return joined
}

function segment(marker: number, body: Uint8Array, declaredLength = body.length + 2): Uint8Array {
  return concat(Uint8Array.of(0xff, marker, declaredLength >> 8, declaredLength & 0xff), body)
}

const EXIF = Uint8Array.of(0x45, 0x78, 0x69, 0x66, 0, 0)
const SOI = Uint8Array.of(0xff, 0xd8)
const EOI = Uint8Array.of(0xff, 0xd9)
const SOS = segment(0xda, Uint8Array.of(0, 0, 0, 0))

function jpeg(tiffBytes: Uint8Array, before: Uint8Array[] = []): Uint8Array {
  return concat(SOI, ...before, segment(0xe1, concat(EXIF, tiffBytes)), SOS, Uint8Array.of(1, 2, 3, 4), EOI)
}

const jfif = segment(0xe0, Uint8Array.of(0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0))
const xmp = segment(0xe1, Uint8Array.from(Array.from('http://ns.adobe.com/xap/1.0/\0', (c) => c.charCodeAt(0))))

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(...parts)
  const out = new Bytes(false)
  out.u32(body.length + 8).ascii(type)
  return concat(Uint8Array.from(out.out), body)
}

const be = (build: (out: Bytes) => void) => {
  const out = new Bytes(false)
  build(out)
  return Uint8Array.from(out.out)
}

type HeicOptions = {
  /** Bytes of padding placed in the data box before the Exif item. */
  padding?: number
  /** The offset to the TIFF header at the start of the Exif item; 6 skips the "Exif" prefix. */
  skip?: number
  /** Replace the item's stored length. */
  length?: number
  brand?: string
}

function heic(tiffBytes: Uint8Array, options: HeicOptions = {}): Uint8Array {
  const skip = options.skip ?? 6
  const prefix = skip === 6 ? EXIF : new Uint8Array(skip)
  const payload = concat(be((out) => out.u32(skip)), prefix, tiffBytes)
  const padding = new Uint8Array(options.padding ?? 0)

  const ftyp = box('ftyp', be((out) => out.ascii(options.brand ?? 'heic').u32(0).ascii('mif1').ascii('heic')))
  const build = (itemAt: number) => {
    const infe = box('infe', be((out) => out.u8(2).u8(0).u8(0).u8(0).u16(1).u16(0).ascii('Exif').u8(0)))
    const hidden = box('infe', be((out) => out.u8(2).u8(0).u8(0).u8(0).u16(2).u16(0).ascii('hvc1').u8(0)))
    const iinf = box('iinf', be((out) => out.u32(0).u16(2)), hidden, infe)
    const iloc = box(
      'iloc',
      be((out) => {
        out.u8(1).u8(0).u8(0).u8(0).u8(0x44).u8(0x00).u16(2)
        out.u16(2).u16(0).u16(0).u16(1).u32(0).u32(10)
        out.u16(1).u16(0).u16(0).u16(1).u32(itemAt).u32(options.length ?? payload.length)
      }),
    )
    return box('meta', be((out) => out.u32(0)), iinf, iloc)
  }
  const metaLength = build(0).length
  const itemAt = ftyp.length + metaLength + 8 + padding.length
  const meta = build(itemAt)
  return concat(ftyp, meta, box('mdat', padding, payload))
}

const file = (bytes: Uint8Array, name = 'photo.jpg') => new File([bytes as BlobPart], name)

async function day(bytes: Uint8Array, now = NOW) {
  return readPhotoDay(file(bytes), now)
}

// ---- JPEG --------------------------------------------------------------------------------------

test('reads DateTimeOriginal from a JPEG in either byte order', async () => {
  assert.equal(await day(jpeg(tiff({ order: 'II', original: '2025:06:14 10:20:30' }))), '2025-06-14')
  assert.equal(await day(jpeg(tiff({ order: 'MM', original: '2024:12:31 23:59:59' }))), '2024-12-31')
})

test('prefers DateTimeOriginal, and falls back to DateTimeDigitized', async () => {
  assert.equal(
    await day(jpeg(tiff({ original: '2025:06:14 10:00:00', digitized: '2025:06:20 10:00:00' }))),
    '2025-06-14',
  )
  assert.equal(await day(jpeg(tiff({ digitized: '2025:06:20 10:00:00' }))), '2025-06-20')
  assert.equal(await day(jpeg(tiff({ order: 'MM', original: '0000:00:00 00:00:00', digitized: '2025:06:20 10:00:00' }))), '2025-06-20')
  assert.equal(await day(jpeg(tiff({ original: '2025:02:31 10:00:00', digitized: '2025:03:01 10:00:00' }))), '2025-03-01')
})

test('finds the EXIF segment after JFIF and XMP segments', async () => {
  assert.equal(await day(jpeg(tiff({ original: '2025:06:14 10:20:30' }), [jfif, xmp])), '2025-06-14')
})

test('gives no date when there is none', async () => {
  assert.equal(await day(jpeg(tiff({}))), undefined)
  assert.equal(await day(concat(SOI, SOS, EOI)), undefined)
  assert.equal(await day(new Uint8Array(0)), undefined)
  assert.equal(await day(new TextEncoder().encode('just some text that is not a photo')), undefined)
})

test('drops dates that cannot be real', async () => {
  const bad = [
    '2025:02:31 10:00:00',
    '2025:13:01 10:00:00',
    '2025:00:10 10:00:00',
    '2025:06:00 10:00:00',
    '0000:00:00 00:00:00',
    '0000:01:01 00:00:00',
    '1899:12:31 10:00:00',
    '2999:01:01 10:00:00',
    '2026:06:18 10:00:00',
    '    :  :     :  :  ',
    'abcd:ef:gh ij:kl:mn',
    '2025/06/14 10:00:00',
    '20250614T100000     ',
  ]
  for (const text of bad) {
    assert.equal(await day(jpeg(tiff({ original: text }))), undefined, text)
  }
  // Leap days are real only in leap years.
  assert.equal(await day(jpeg(tiff({ original: '2024:02:29 10:00:00' }))), '2024-02-29')
  assert.equal(await day(jpeg(tiff({ original: '2025:02:29 10:00:00' }))), undefined)
})

test('accepts today and the day after in another zone, never later', async () => {
  const now = new Date(Date.UTC(2026, 5, 15, 12))
  assert.equal(await day(jpeg(tiff({ original: '2026:06:15 08:00:00' })), now), '2026-06-15')
  assert.equal(await day(jpeg(tiff({ original: '2026:06:16 01:00:00' })), now), '2026-06-16')
  assert.equal(await day(jpeg(tiff({ original: '2026:06:17 01:00:00' })), now), undefined)
})

test('the day is the camera wall-clock day and never shifts with the time zone', async () => {
  const original = process.env.TZ
  try {
    for (const zone of ['America/Los_Angeles', 'Pacific/Honolulu', 'Pacific/Kiritimati', 'Pacific/Auckland', 'UTC']) {
      process.env.TZ = zone
      assert.equal(await day(jpeg(tiff({ original: '2025:06:14 00:30:00' }))), '2025-06-14', zone)
      assert.equal(await day(jpeg(tiff({ original: '2025:06:14 23:30:00' }))), '2025-06-14', zone)
    }
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
})

// ---- HEIC --------------------------------------------------------------------------------------

test('reads the date from a HEIC file in either byte order', async () => {
  assert.equal(await day(heic(tiff({ order: 'MM', original: '2025:06:14 10:20:30' })), NOW), '2025-06-14')
  assert.equal(await day(heic(tiff({ order: 'II', digitized: '2025:07:01 10:20:30' }))), '2025-07-01')
  assert.equal(await day(heic(tiff({ original: '2025:06:14 10:20:30' }), { skip: 0 })), '2025-06-14')
  assert.equal(await day(heic(tiff({ original: '2025:06:14 10:20:30' }), { brand: 'mif1' })), '2025-06-14')
})

test('reads a HEIC date stored beyond the first block of the file', async () => {
  const bytes = heic(tiff({ original: '2025:06:14 10:20:30' }), { padding: PHOTO_HEAD_BYTES + 5000 })
  assert.ok(bytes.length > PHOTO_HEAD_BYTES)
  assert.equal(await day(bytes), '2025-06-14')
})

function indexOfText(bytes: Uint8Array, text: string): number {
  const needle = new TextEncoder().encode(text)
  for (let at = 0; at + needle.length <= bytes.length; at += 1) {
    if (needle.every((value, index) => bytes[at + index] === value)) return at
  }
  return -1
}

test('a file with the wrong brand, or no Exif item, has no date', async () => {
  const good = heic(tiff({ original: '2025:06:14 10:20:30' }))
  assert.equal(await day(good), '2025-06-14')

  // Brands live in bytes 8 to 24 of the file type box.
  const wrongBrand = good.slice()
  wrongBrand.set(new TextEncoder().encode('abcdabcdabcdabcd'), 8)
  assert.equal(await day(wrongBrand), undefined)

  // The first "Exif" is the item type in the item info box.
  const noExif = good.slice()
  const at = indexOfText(noExif, 'Exif')
  assert.ok(at > 24 && at < 200)
  noExif.set(new TextEncoder().encode('Xmpx'), at)
  assert.equal(await day(noExif), undefined)
})

// ---- hostile input -----------------------------------------------------------------------------

test('a truncated file never throws and never gives a wrong day', async () => {
  const valid = [
    jpeg(tiff({ original: '2025:06:14 10:20:30' }), [jfif]),
    jpeg(tiff({ order: 'MM', original: '2025:06:14 10:20:30' })),
    heic(tiff({ original: '2025:06:14 10:20:30' })),
    heic(tiff({ order: 'MM', original: '2025:06:14 10:20:30' }), { skip: 0 }),
  ]
  for (const bytes of valid) {
    for (let length = 0; length <= bytes.length; length += 1) {
      const result = await day(bytes.subarray(0, length))
      assert.ok(result === undefined || result === '2025-06-14', `length ${length}: ${result}`)
    }
  }
})

test('mutated files never throw and only ever give a well-formed day', async () => {
  let seed = 12345
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 2 ** 32
  }
  const valid = [
    jpeg(tiff({ original: '2025:06:14 10:20:30', digitized: '2025:06:15 10:20:30' }), [jfif, xmp]),
    jpeg(tiff({ order: 'MM', original: '2025:06:14 10:20:30' })),
    heic(tiff({ original: '2025:06:14 10:20:30' })),
    heic(tiff({ order: 'MM', digitized: '2025:06:14 10:20:30' })),
  ]
  for (let round = 0; round < 1500; round += 1) {
    const bytes = valid[round % valid.length].slice()
    const edits = 1 + Math.floor(random() * 6)
    for (let edit = 0; edit < edits; edit += 1) {
      const at = Math.floor(random() * bytes.length)
      bytes[at] = random() < 0.4 ? [0x00, 0xff, 0x7f, 0x80][Math.floor(random() * 4)] : Math.floor(random() * 256)
    }
    const result = await day(bytes)
    assert.ok(result === undefined || /^\d{4}-\d{2}-\d{2}$/.test(result), `round ${round}: ${result}`)
  }
})

test('JPEG segments that would never advance, or run past the file, end the search', async () => {
  const exifBody = concat(EXIF, tiff({ original: '2025:06:14 10:20:30' }))
  // Segment lengths of 0 and 1 would loop forever if followed.
  assert.equal(await day(concat(SOI, Uint8Array.of(0xff, 0xe0, 0, 0), segment(0xe1, exifBody), EOI)), undefined)
  assert.equal(await day(concat(SOI, Uint8Array.of(0xff, 0xe0, 0, 1), segment(0xe1, exifBody), EOI)), undefined)
  // A very long run of fill bytes.
  assert.equal(await day(concat(SOI, new Uint8Array(5000).fill(0xff), segment(0xe1, exifBody), EOI)), undefined)
  // Many tiny segments before the EXIF one.
  const many = Array.from({ length: 500 }, () => segment(0xe0, Uint8Array.of(1)))
  assert.equal(await day(concat(SOI, ...many, segment(0xe1, exifBody), EOI)), undefined)
  // A declared length far past the end of the file.
  assert.equal(await day(concat(SOI, Uint8Array.of(0xff, 0xe0, 0xff, 0xff, 1, 2, 3))), undefined)
  // The EXIF segment itself declares more than the file holds: what is there is still read safely.
  const cut = segment(0xe1, exifBody, 0xffff)
  const result = await day(concat(SOI, cut))
  assert.ok(result === undefined || result === '2025-06-14')
})

test('a TIFF structure that points back at itself or out of bounds gives no date', async () => {
  const date = '2025:06:14 10:20:30'
  // The Exif pointer points at IFD0 (a loop) and at addresses that do not exist.
  for (const exifPointer of [8, 0, 4, 7, 0xffffffff, 0x7fffffff, 100000]) {
    assert.equal(await day(jpeg(tiff({ original: date, exifPointer }))), undefined, `pointer ${exifPointer}`)
  }
  // IFD0 inside the header, or far away.
  for (const ifd0Offset of [0, 4, 7, 0xffffffff, 100000]) {
    assert.equal(await day(jpeg(tiff({ original: date, ifd0Offset }))), undefined, `ifd0 ${ifd0Offset}`)
  }
  // An entry count far larger than the data.
  for (const exifCount of [0xffff, 0x8000, 5000]) {
    const result = await day(jpeg(tiff({ original: date, exifCount })))
    assert.ok(result === undefined || result === '2025-06-14', `count ${exifCount}`)
  }
  // A date whose text sits past the end of the data.
  const broken = tiff({ original: date })
  broken.set(Uint8Array.of(0xf0, 0xff, 0, 0), 8 + 2 + 12 + 4 + 2 + 8)
  assert.equal(await day(jpeg(broken)), undefined)
})

test('a date value that is not wholly inside the block is not used', async () => {
  const whole = tiff({ original: '2025:06:14 10:20:30' })
  assert.equal(await day(jpeg(whole)), '2025-06-14')
  // The value is declared 20 bytes long; cut it to 19, 12 and exactly the 10 bytes of the day.
  for (const cut of [1, 8, 10]) {
    assert.equal(await day(jpeg(whole.subarray(0, whole.length - cut))), undefined, `cut ${cut}`)
    assert.equal(await day(heic(whole.subarray(0, whole.length - cut))), undefined, `heic cut ${cut}`)
  }
})

test('hostile HEIC boxes end the search', async () => {
  const good = heic(tiff({ original: '2025:06:14 10:20:30' }))
  const ftyp = good.subarray(0, 24)
  const metaAt = 24

  // A meta box of size 0 (to the end of the file) still parses.
  const sizeZero = good.slice()
  sizeZero.set(Uint8Array.of(0, 0, 0, 0), metaAt)
  const zeroResult = await day(sizeZero)
  assert.ok(zeroResult === undefined || zeroResult === '2025-06-14')

  // A size smaller than its own header ends the search.
  const tiny = good.slice()
  tiny.set(Uint8Array.of(0, 0, 0, 7), metaAt)
  assert.equal(await day(tiny), undefined)

  // A size that runs past the file, or a 64-bit size taken from whatever follows: no crash, no wrong day.
  for (const size of [Uint8Array.of(0, 0, 0, 1), Uint8Array.of(0xff, 0xff, 0xff, 0xff)]) {
    const patched = good.slice()
    patched.set(size, metaAt)
    const result = await day(patched)
    assert.ok(result === undefined || result === '2025-06-14')
  }
  const huge = concat(ftyp, be((out) => out.u32(1).ascii('meta').u32(0xffffffff).u32(0xffffffff)), new Uint8Array(64))
  assert.equal(await day(huge), undefined)

  // Many boxes that each say they are only a header long.
  const spam = concat(ftyp, ...Array.from({ length: 3000 }, () => box('free')), good.subarray(24))
  const spamResult = await day(spam)
  assert.ok(spamResult === undefined || spamResult === '2025-06-14')

  // An item table that claims four billion items, and extents that claim thousands.
  const hostile = good.slice()
  const ilocAt = indexOfText(hostile, 'iloc')
  assert.ok(ilocAt > 0)
  hostile.set(Uint8Array.of(2), ilocAt + 4)
  hostile.set(Uint8Array.of(0xff, 0xff, 0xff, 0xff), ilocAt + 10)
  const hostileResult = await day(hostile)
  assert.ok(hostileResult === undefined || hostileResult === '2025-06-14')
  const extents = good.slice()
  extents.set(Uint8Array.of(0xff, 0xff), ilocAt + 18)
  assert.equal(await day(extents), undefined)
})

test('an Exif item that is too large, or lies outside the file, is not read', async () => {
  const date = tiff({ original: '2025:06:14 10:20:30' })
  assert.equal(await day(heic(date, { length: PHOTO_EXIF_MAX_BYTES + 1 })), undefined)
  assert.equal(await day(heic(date, { length: 0x7fffffff })), undefined)
  assert.equal(await day(heic(date, { length: 4 })), undefined)
  // Stored length longer than the file: the bytes are not there to read.
  assert.equal(await day(heic(date, { length: 60000 })), undefined)
})

// ---- how much is read --------------------------------------------------------------------------

class SliceLog extends Blob {
  readonly slices: Array<[number | undefined, number | undefined]> = []
  override slice(start?: number, end?: number, type?: string): Blob {
    this.slices.push([start, end])
    return super.slice(start, end, type)
  }
}

test('never reads more than the cap from a large file', async () => {
  const filler = new Uint8Array(PHOTO_HEAD_BYTES * 3)
  const late = new SliceLog([jpeg(tiff({ original: '2025:06:14 10:20:30' }), [segment(0xe0, new Uint8Array(60000)), segment(0xe0, new Uint8Array(60000))]) as BlobPart, filler as BlobPart])
  assert.equal(await readPhotoDay(late, NOW), '2025-06-14')
  assert.ok(late.slices.every(([start, end]) => (end ?? 0) - (start ?? 0) <= PHOTO_HEAD_BYTES))

  // A JPEG whose EXIF lies beyond the first block is not found, and nothing further is read.
  const beyond = new SliceLog([
    SOI as BlobPart,
    segment(0xe0, new Uint8Array(60000)) as BlobPart,
    ...Array.from({ length: 12 }, () => segment(0xe0, new Uint8Array(60000)) as BlobPart),
    segment(0xe1, concat(EXIF, tiff({ original: '2025:06:14 10:20:30' }))) as BlobPart,
  ])
  assert.equal(await readPhotoDay(beyond, NOW), undefined)
  assert.equal(beyond.slices.length, 1)

  // A HEIC Exif item further in is read with one more bounded read.
  const heicFile = new SliceLog([heic(tiff({ original: '2025:06:14 10:20:30' }), { padding: PHOTO_HEAD_BYTES + 100 }) as BlobPart])
  assert.equal(await readPhotoDay(heicFile, NOW), '2025-06-14')
  assert.equal(heicFile.slices.length, 2)
  const [second] = heicFile.slices.slice(1)
  assert.ok((second[1] ?? 0) - (second[0] ?? 0) <= PHOTO_EXIF_MAX_BYTES)
})

test('a file that cannot be read has no date and does not throw', async () => {
  const broken = {
    size: 10,
    slice() {
      throw new Error('unreadable')
    },
  } as unknown as Blob
  assert.equal(await readPhotoDay(broken, NOW), undefined)

  const rejecting = {
    size: 10,
    slice: () => ({ arrayBuffer: () => Promise.reject(new Error('unreadable')) }),
  } as unknown as Blob
  assert.equal(await readPhotoDay(rejecting, NOW), undefined)
})

test('the time comes with the day, and an unusable time leaves the day', async () => {
  const at = async (original: string) => readPhotoMoment(file(jpeg(tiff({ original }))), NOW)
  assert.deepEqual(await at('2025:06:14 09:05:07'), { day: '2025-06-14', time: '09:05:07' })
  assert.deepEqual(await at('2025:06:14 25:05:07'), { day: '2025-06-14', time: '' })
  assert.deepEqual(await at('2025:06:14'), { day: '2025-06-14', time: '' })
  assert.equal(await at('2025:06:31 09:05:07'), undefined)
})
