import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import { buildMemoirSlides } from '../../../packages/memoir-core/index.mjs'
import { assertPlainCopy } from '../test-support/copy-rules.ts'
import { dayDetails, detailsLine, type DayDetails } from './day-details.ts'
import {
  MEMOIR_SEALED,
  exportContactSheetPoster,
  exportCinemaReelVideo,
  exportInstagramSlides,
  prepareCinemaReelFile,
  prepareContactSheetPosterFile,
  prepareInstagramSlideFiles,
} from './export.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const { CinemaPlayer } = await import('./ui/CinemaPlayer.tsx')

const TODAY = '2026-12-07'
const SECRETS: Partial<Memoir> = { ownWords: 'The smell of the market, secret.', feeling: 'good', people: ['Maya Secretson'], places: ['Lisbon'] }

function make(overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id: 'm', ...overrides }
}

const noop = () => {}

function player(memoir: Memoir, details: DayDetails | undefined, initialIndex = 0): string {
  return renderToStaticMarkup(createElement(CinemaPlayer, {
    memoir,
    slides: buildMemoirSlides(memoir),
    initialIndex,
    soundOn: false,
    onToggleSound: noop,
    onClose: noop,
    details,
    dayStyle: { '--day-fill': '#ffcc00', '--day-on-fill': '#000000' } as never,
  }))
}

/* ---------- the slideshow ---------- */

test('the slideshow ends with a card that shows the words, the feeling and the people', () => {
  const memoir = make({ ...SECRETS })
  const details = dayDetails(memoir, TODAY)
  const markup = player(memoir, details, 3)
  assert.match(markup, /class="cinema-card"/)
  assert.match(markup, /In your words/)
  assert.match(markup, /The smell of the market, secret\./)
  assert.match(markup, /Felt good · With Maya Secretson · In Lisbon/)
  // The card is the fourth of four; the photos are not drawn on it.
  assert.match(markup, /Train Window Keepsake · 4 of 4/)
  assert.doesNotMatch(markup, /<img/)
  assert.doesNotMatch(markup, /cinema-subtitles/)
  // Own words and names read in the direction of their own script.
  assert.match(markup, /dir="auto"/)
  assert.match(markup, /--day-fill:#ffcc00/)
})

test('the slideshow has one more step for the card, and the photos keep theirs', () => {
  const memoir = make({ ...SECRETS })
  const withCard = player(memoir, dayDetails(memoir, TODAY))
  assert.equal((withCard.match(/class="cinema-segment"/g) ?? []).length, 4)
  assert.match(withCard, /aria-label="Go to photo 3"/)
  assert.match(withCard, /aria-label="Go to the last card"/)
  assert.match(withCard, /· 1 of 4/)
  // The first step is still a photo with its caption.
  assert.match(withCard, /<img/)
  assert.match(withCard, /cinema-subtitles/)
})

test('a memoir with none of the fields plays exactly as before: three photos, no card', () => {
  const memoir = make()
  const before = player(memoir, undefined)
  assert.equal(player(memoir, dayDetails(memoir, TODAY)), before)
  assert.equal((before.match(/class="cinema-segment"/g) ?? []).length, 3)
  assert.doesNotMatch(before, /cinema-card|Go to the last card|In your words/)
  assert.match(before, /· 1 of 3/)
})

test('a card with only a feeling or only own words leaves out what is not there', () => {
  const feelingOnly = player(make({ feeling: 'low' }), dayDetails(make({ feeling: 'low' }), TODAY), 3)
  assert.match(feelingOnly, /Felt low/)
  assert.doesNotMatch(feelingOnly, /In your words|cinema-card-words/)
  const wordsOnly = player(make({ ownWords: 'Only words' }), dayDetails(make({ ownWords: 'Only words' }), TODAY), 3)
  assert.match(wordsOnly, /Only words/)
  assert.doesNotMatch(wordsOnly, /cinema-card-line/)
})

test('own words keep their line breaks and are set smaller when long', () => {
  const long = 'word '.repeat(50).trim()
  const markup = player(make({ ownWords: long }), dayDetails(make({ ownWords: long }), TODAY), 3)
  assert.match(markup, /cinema-card-words is-long/)
  const short = player(make({ ownWords: 'Short.' }), dayDetails(make({ ownWords: 'Short.' }), TODAY), 3)
  assert.match(short, /cinema-card-words is-short/)
})

test('a start that is past the end lands on the card, not on nothing', () => {
  const memoir = make({ ownWords: 'Hi' })
  assert.match(player(memoir, dayDetails(memoir, TODAY), 99), /4 of 4/)
  const none = make()
  assert.match(player(none, dayDetails(none, TODAY), 99), /3 of 3/)
})

test('a sealed memoir shows no card and none of its words in the slideshow', () => {
  const sealed = make({ ...SECRETS, sealedUntil: '2999-01-01' })
  const markup = player(sealed, dayDetails(sealed, TODAY))
  assert.doesNotMatch(markup, /cinema-card|In your words|secret|Maya|Lisbon|Felt/)
  assert.match(markup, /· 1 of 3/)
})

test('every line the slideshow card can show follows the copy rules', () => {
  assertPlainCopy('In your words')
  assertPlainCopy('Go to the last card')
  for (const feeling of ['great', 'good', 'okay', 'low', 'rough'] as const) {
    assertPlainCopy(detailsLine(dayDetails(make({ feeling, people: ['Mum'], places: ['Tokyo'] }), TODAY)))
  }
})

/* ---------- the files: a sealed memoir is never made into one ---------- */

test('slides, poster and video all refuse a sealed memoir before touching anything', async () => {
  const sealed = make({ ...SECRETS, sealedUntil: '2999-01-01' })
  for (const run of [
    () => exportInstagramSlides(sealed),
    () => prepareInstagramSlideFiles(sealed),
    () => prepareContactSheetPosterFile(sealed),
    () => exportContactSheetPoster(sealed),
    () => prepareCinemaReelFile(sealed),
    () => exportCinemaReelVideo(sealed),
  ]) {
    await assert.rejects(run(), (error: unknown) => error instanceof Error && error.message === MEMOIR_SEALED)
  }
})

/* ---------- where the outputs get their words ---------- */

test('no output reads the stored fields itself: each goes through day-details, which hides a sealed memoir', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const stored = /\b(memoir|draft|slide)\??\.(ownWords|feeling|people|places)\b/
  for (const path of ['./export.ts', './reel-export.ts', './day-layout.ts', './ui/CinemaPlayer.tsx', '../../../packages/memoir-core/slides.mjs']) {
    assert.equal(stored.test(read(path)), false, path)
  }
  // And each of the three that draw does ask day-details.
  for (const path of ['./export.ts', './reel-export.ts', './ui/ReaderScreen.tsx']) {
    assert.match(read(path), /dayDetails\(/, path)
  }
})

test('nothing in the outputs sends the words, the feeling or the names anywhere', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  for (const path of ['./day-details.ts', './day-layout.ts', './canvas-text.ts']) {
    assert.doesNotMatch(read(path), /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|navigator\.share/, path)
  }
})
