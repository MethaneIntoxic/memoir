import { deflateSync } from 'node:zlib'

// A tiny PNG writer, so the tests carry no image files: a flat colour with a lighter band, which is enough for the app to
// read a size and pick a day colour from.

const crcTable = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(bytes: Buffer): number {
  let c = 0xffffffff
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

/** A solid-colour PNG with a lighter stripe across the middle. `rgb` is [red, green, blue], 0 to 255. */
export function makePng(rgb: readonly [number, number, number], width = 96, height = 64): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // truecolour
  const rows: Buffer[] = []
  for (let y = 0; y < height; y += 1) {
    const stripe = y > height * 0.4 && y < height * 0.6
    const row = Buffer.alloc(1 + width * 3)
    for (let x = 0; x < width; x += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        row[1 + x * 3 + channel] = stripe ? Math.min(255, rgb[channel] + 70) : rgb[channel]
      }
    }
    rows.push(row)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Three different photos for the tests to choose. */
export function samplePhotos(): Array<{ name: string; mimeType: 'image/png'; buffer: Buffer }> {
  return ([
    ['harbour.png', [196, 108, 92]],
    ['market.png', [60, 110, 150]],
    ['evening.png', [120, 90, 160]],
  ] as const).map(([name, rgb]) => ({ name, mimeType: 'image/png' as const, buffer: makePng(rgb) }))
}
