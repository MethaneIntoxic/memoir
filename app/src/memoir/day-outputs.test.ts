import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import { buildMemoirSlides, renderMemoirHtml } from '../../../packages/memoir-core/index.mjs'
import { assertPlainCopy } from '../test-support/copy-rules.ts'
import { storedFieldReads } from '../test-support/stored-field-reads.ts'
import { dayDetails, detailsLine, sharedFileDetails, withoutPeople, type DayDetails } from './day-details.ts'
import {
  MEMOIR_SEALED,
  exportContactSheetPoster,
  exportCinemaReelVideo,
  exportInstagramSlides,
  prepareCinemaReelFile,
  prepareContactSheetPosterFile,
  prepareInstagramSlideFiles,
} from './export.ts'
import { POSTER_HEIGHT, layoutDayCard, layoutPoster, type LayoutContext } from './day-layout.ts'
import { layoutReelOutro, reelOutroSpec } from './reel-export.ts'
import { posterFonts, posterMetaText, posterQuoteText, slideCardSpec } from './export.ts'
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
  for (const path of ['./export.ts', './reel-export.ts', './day-layout.ts', './ui/CinemaPlayer.tsx', '../../../packages/memoir-core/slides.mjs']) {
    assert.deepEqual(storedFieldReads(read(path)), [], path)
  }
  // And each of the three that draw does ask day-details (the files through sharedFileDetails, the slideshow through dayDetails).
  for (const path of ['./export.ts', './reel-export.ts', './ui/ReaderScreen.tsx']) {
    assert.match(read(path), /(sharedFileDetails|dayDetails)\(/, path)
  }
})

test('nothing in the outputs sends the words, the feeling or the names anywhere', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  for (const path of ['./day-details.ts', './day-layout.ts', './canvas-text.ts']) {
    assert.doesNotMatch(read(path), /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|navigator\.share/, path)
  }
})

/* ---------- people's names stay out of the files, and stay in the slideshow ---------- */

function ruler(): LayoutContext {
  const context = {
    font: '400 20px sans-serif',
    measureText(text: string) {
      const size = Number(/(\d+(?:\.\d+)?)px/.exec(this.font)?.[1] ?? 10)
      return { width: [...text].length * size * 0.5 }
    },
  }
  return context as unknown as LayoutContext
}

const PEOPLE = ['Maya Secretson', 'Samir Nameless', 'Jo', 'Al', 'Bo', 'Cy']
const NAMES = /Secretson|Nameless|\bJo\b|\bAl\b|\bBo\b|\bCy\b|\bWith\b|\bmore\b|people/

test('the poster, the carousel card and the video\u2019s closing frame are laid out without any person\u2019s name', () => {
  const memoir = make({ ownWords: 'Dinner by the water.', feeling: 'good', places: ['Lisbon'], people: PEOPLE })
  const details = sharedFileDetails(memoir, TODAY)
  const poster = layoutPoster(ruler(), {
    title: memoir.title, meta: posterMetaText(memoir), quote: posterQuoteText(memoir), photoCount: 3, details, includeStamp: true,
  }, posterFonts())
  const card = layoutDayCard(ruler(), memoir.title, details, slideCardSpec(952, 700))
  const reel = layoutReelOutro(ruler(), memoir.title, details)
  for (const [name, layout] of [['poster', poster], ['carousel card', card], ['video', reel]] as const) {
    const text = JSON.stringify(layout)
    assert.doesNotMatch(text, NAMES, name)
    // The rest of the day is there.
    assert.match(text, /Felt good · In Lisbon/, name)
    assert.match(text, /Dinner by the water\./, name)
  }
  assert.ok(poster.footerTop < POSTER_HEIGHT && reelOutroSpec().width > 0)
})

test('the slideshow, which is watched on the device, still shows the names', () => {
  const memoir = make({ ownWords: 'Dinner.', feeling: 'good', places: ['Lisbon'], people: ['Maya Secretson', 'Samir Nameless'] })
  const markup = player(memoir, dayDetails(memoir, TODAY), 3)
  assert.match(markup, /Felt good · With Maya Secretson, Samir Nameless · In Lisbon/)
})

test('a memoir with only people makes no card and no line in a file, and a card in the slideshow', () => {
  const memoir = make({ people: ['Maya Secretson'] })
  const layout = layoutDayCard(ruler(), memoir.title, sharedFileDetails(memoir, TODAY), slideCardSpec(952, 700))
  assert.equal(layout.detailLines.length, 0)
  assert.equal(layout.words.lines.length, 0)
  assert.doesNotMatch(JSON.stringify(layout), /Secretson/)
  assert.match(player(memoir, dayDetails(memoir, TODAY), 3), /With Maya Secretson/)
})

test('the web page is rendered without any name or count of people, and with the rest of the day', () => {
  const memoir = make({ ownWords: 'Dinner by the water.', feeling: 'good', places: ['Lisbon'], people: PEOPLE })
  const stored = structuredClone(memoir)
  const page = renderMemoirHtml(withoutPeople(memoir))
  // The styles and the photos' base64 are not words anyone wrote.
  assert.doesNotMatch(page.replace(/<style>[\s\S]*?<\/style>|data:[^"]*/g, ''), /Secretson|Nameless|\b(Jo|Al|Bo|Cy|With)\b|\d more\b/)
  assert.match(page, /Felt good/)
  assert.match(page, /In Lisbon/)
  assert.match(page, /Dinner by the water\./)
  assert.deepEqual(memoir, stored, 'the memoir passed in is left as it was')
  // The print view and the Month book render the memoir itself, names and all.
  assert.match(renderMemoirHtml(memoir), /With Maya Secretson, Samir Nameless, Jo, Al, Bo, Cy · In Lisbon/)
})

test('a memoir whose only field is people makes the same web page as one with none of the fields', () => {
  assert.equal(renderMemoirHtml(withoutPeople(make({ people: PEOPLE }))), renderMemoirHtml(make({})))
})

test('only the web page is rendered without the people: the print view takes the memoir as it is', () => {
  const source = readFileSync(new URL('./export.ts', import.meta.url), 'utf8')
  const body = (name: string) => new RegExp(`export async function ${name}\\b[\\s\\S]*?\\n}\\n`).exec(source)?.[0] ?? ''
  assert.match(body('exportMemoirHtml'), /renderMemoirHtml\(withoutPeople\(memoir\),/)
  assert.match(body('openMemoirPrintPreview'), /renderMemoirHtml\(memoir,/)
})

test('each file reads its details through sharedFileDetails, and only the slideshow reads them with the people', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  for (const path of ['./export.ts', './reel-export.ts']) {
    assert.match(read(path), /sharedFileDetails\(memoir\)/, path)
    assert.doesNotMatch(read(path), /\bdayDetails\(/, path)
    // Not even the list of people is asked for.
    assert.doesNotMatch(read(path), /\.people\b|namesOf\(/, path)
  }
  assert.match(read('./ui/ReaderScreen.tsx'), /\bdayDetails\(draft, today\)/)
})
