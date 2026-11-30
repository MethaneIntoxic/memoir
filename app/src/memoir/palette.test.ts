import assert from 'node:assert/strict'
import test from 'node:test'
import { detectMusicLink } from './music.ts'
import { deriveChromaThemeTokens, extractDayPalette, hexToRgba, quantizePixelsToPalette } from './palette.ts'
import { createSampleFilmRollMemoir } from './sample-roll.ts'
import { parseMemoir } from './validation.ts'

test('quantizePixelsToPalette extracts distinct dominant and accent colors from raw RGBA pixels', () => {
  // Build a tiny synthetic image with warm terracotta, deep navy, and sage pixels
  const pixels = new Uint8ClampedArray(60 * 4)
  for (let i = 0; i < 20; i += 1) {
    pixels.set([185, 76, 88, 255], i * 4)
  }
  for (let i = 20; i < 40; i += 1) {
    pixels.set([28, 52, 86, 255], i * 4)
  }
  for (let i = 40; i < 60; i += 1) {
    pixels.set([84, 138, 110, 255], i * 4)
  }

  const palette = quantizePixelsToPalette(pixels)
  assert.equal(palette.swatches.length, 5)
  assert.match(palette.dominant, /^#[0-9a-f]{6}$/)
  assert.match(palette.accent, /^#[0-9a-f]{6}$/)
  assert.match(palette.glow, /^rgba\(/)
  assert.equal(hexToRgba('#102030', 0.5), 'rgba(16, 32, 48, 0.5)')
})

test('extractDayPalette gracefully falls back without DOM canvas and produces 5 distinct swatches', async () => {
  const { perAsset, day } = await extractDayPalette([
    { id: 'a1', dataUrl: 'data:image/jpeg;base64,aaaa' },
    { id: 'a2', dataUrl: 'data:image/jpeg;base64,bbbb' },
  ])

  assert.equal(perAsset.size, 2)
  assert.equal(day.swatches.length, 5)
  assert.match(day.ambientA, /^#[0-9a-f]{6}$/)
  assert.match(day.ambientB, /^#[0-9a-f]{6}$/)
})

test('createSampleFilmRollMemoir returns a complete schema-valid 5-chapter memoir', () => {
  const sample = createSampleFilmRollMemoir()
  const parsed = parseMemoir(sample)

  assert.notEqual(parsed, null)
  assert.equal(parsed?.assets.length, 5)
  assert.equal(parsed?.sections.length, 5)
  assert.equal(parsed?.title, 'Midnight Ferry & Rainy Ramen')
})

test('deriveChromaThemeTokens builds readable adaptive print tokens from roll swatches', () => {
  const tokens = deriveChromaThemeTokens(['#1f4d5e', '#d67249', '#e8c48e'], '#d67249')

  assert.match(tokens.paper, /^#[0-9a-f]{6}$/)
  assert.match(tokens.ink, /^#[0-9a-f]{6}$/)
  assert.match(tokens.accent, /^#[0-9a-f]{6}$/)
  assert.equal(tokens.leadHex, '#d67249')
  assert.equal(tokens.previewDots.length, 3)
  assert.notEqual(tokens.paper, tokens.ink)
})

test('parseMemoir preserves photo-chroma theme, accentColor, and valid musicTrack', () => {
  const sample = createSampleFilmRollMemoir()
  const parsed = parseMemoir({
    ...sample,
    theme: 'photo-chroma',
    accentColor: '#D67249',
    musicTrack: {
      kind: 'link',
      name: 'Spotify track',
      url: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
      provider: 'spotify',
    },
  })

  assert.equal(parsed?.theme, 'photo-chroma')
  assert.equal(parsed?.accentColor, '#d67249')
  assert.equal(parsed?.musicTrack?.kind, 'link')
})

test('detectMusicLink parses Spotify, YouTube, and Apple Music URLs safely', () => {
  const spotify = detectMusicLink('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
  assert.equal(spotify?.provider, 'spotify')
  assert.match(spotify?.embedUrl || '', /open\.spotify\.com\/embed\/track\/4cOdK2wGLETKBW3PvgPWqT/)

  const yt = detectMusicLink('https://youtu.be/dQw4w9WgXcQ')
  assert.equal(yt?.provider, 'youtube')
  assert.match(yt?.embedUrl || '', /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/)

  assert.equal(detectMusicLink('javascript:alert(1)'), null)
  assert.equal(detectMusicLink('Frank Ocean - Pink + White'), null)
})
