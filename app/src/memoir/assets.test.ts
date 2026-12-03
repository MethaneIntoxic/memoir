import assert from 'node:assert/strict'
import test from 'node:test'
import { sanitizeImage } from './assets.ts'
import { createJpegWithExifDate } from './test-fixtures.ts'

type Encoded = { width: number; height: number; type: string; quality: number }

/** Replaces the browser image and canvas with stand-ins; returns what was encoded and a restore function. */
function mockImagePipeline() {
  const originalImage = globalThis.Image
  const originalDocument = globalThis.document
  const originalCreateObjectUrl = URL.createObjectURL
  const originalRevokeObjectUrl = URL.revokeObjectURL
  const state: { encoded: Encoded | null } = { encoded: null }

  globalThis.Image = class {
    width = 4000
    height = 3000
    onload: null | (() => void) = null
    onerror: null | (() => void) = null

    set src(_value: string) {
      this.onload?.()
    }
  } as unknown as typeof Image
  globalThis.document = {
    createElement() {
      return {
        width: 0,
        height: 0,
        getContext() {
          return { drawImage() {} }
        },
        toDataURL(type: string, quality: number) {
          state.encoded = { width: this.width, height: this.height, type, quality }
          return 'data:image/jpeg;base64,small'
        },
      }
    },
  } as unknown as Document
  URL.createObjectURL = () => 'blob://photo'
  URL.revokeObjectURL = () => {}

  return {
    state,
    restore() {
      globalThis.Image = originalImage
      globalThis.document = originalDocument
      URL.createObjectURL = originalCreateObjectUrl
      URL.revokeObjectURL = originalRevokeObjectUrl
    },
  }
}

test('sanitizeImage uses mobile-friendly size and quality defaults', async () => {
  const { state, restore } = mockImagePipeline()

  try {
    const asset = await sanitizeImage(new File(['x'], 'photo.png', { type: 'image/png' }))

    assert.equal(asset.width, 960)
    assert.equal(asset.height, 720)
    assert.deepEqual(state.encoded, { width: 960, height: 720, type: 'image/jpeg', quality: 0.68 })
    assert.equal('takenAt' in asset, false)
  } finally {
    restore()
  }
})

test('sanitizeImage keeps only the capture day from the photo metadata', async () => {
  const { restore } = mockImagePipeline()

  try {
    const dated = await sanitizeImage(
      new File([createJpegWithExifDate('2025:06:14 23:59:58') as BlobPart], 'IMG_0001.jpg', { type: 'image/jpeg', lastModified: Date.UTC(2020, 0, 1) }),
    )
    assert.equal(dated.takenAt, '2025-06-14')
    assert.deepEqual(Object.keys(dated).sort(), ['dataUrl', 'height', 'id', 'name', 'takenAt', 'width'])

    // A date that cannot be real is left out. The file's modified time is never used instead.
    const impossible = await sanitizeImage(
      new File([createJpegWithExifDate('2025:02:31 10:00:00') as BlobPart], 'IMG_0002.jpg', { type: 'image/jpeg', lastModified: Date.UTC(2021, 4, 5) }),
    )
    assert.equal('takenAt' in impossible, false)
  } finally {
    restore()
  }
})
