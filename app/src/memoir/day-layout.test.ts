import assert from 'node:assert/strict'
import test from 'node:test'
import { NO_DETAILS, dayDetails, detailsLine, type DayDetails } from './day-details.ts'
import {
  POSTER_HEIGHT,
  POSTER_MIN_CELL_HEIGHT,
  POSTER_WIDTH,
  layoutDayCard,
  layoutPoster,
  type DayCardSpec,
  type LayoutContext,
  type PosterFonts,
  type PosterInput,
} from './day-layout.ts'
import { posterFonts, posterMetaText, posterQuoteText, slideCardSpec } from './export.ts'
import { layoutReelOutro, reelOutroSeconds, reelOutroSpec, REEL_HEIGHT, REEL_OUTRO_MAX_SECONDS } from './reel-export.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

/** A ruler that reads the pixel size out of the font: every character is half its size wide. No browser, no fonts. */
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

const FONTS: PosterFonts = posterFonts()
const TODAY = '2026-12-07'

function details(overrides: Partial<DayDetails> = {}): DayDetails {
  return { ...NO_DETAILS, people: [], places: [], ...overrides }
}

function poster(overrides: Partial<PosterInput> = {}): PosterInput {
  return {
    title: 'A day by the water',
    meta: '3 photos · Romantic',
    quote: '“Nobody checked the time.”',
    photoCount: 3,
    details: details(),
    includeStamp: false,
    ...overrides,
  }
}

function make(overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id: 'm', ...overrides }
}

const LONG_WORDS = 'We walked the harbour in the last light and bought plums from the woman with the blue scarf. Mum laughed at the gulls. '.repeat(3).trim().slice(0, 280)

/* ---------- the poster, with none of the fields: exactly as before ---------- */

/** The poster's old arithmetic, written out again here so a change to the layout cannot also change what it is compared with. */
function oldPoster(titleLines: number, quoteLines: number, count: number, includeStamp: boolean) {
  const titleTop = 152
  const metaTop = titleTop + titleLines * 64 + 12
  const headerHeight = metaTop + 58
  const quoteHeight = quoteLines * 46
  const quoteGap = quoteLines ? 28 : 0
  const footerTop = 1350 - (includeStamp ? 74 : 40)
  const gridTop = headerHeight + 32
  const gridHeight = footerTop - 24 - quoteGap - quoteHeight - gridTop
  return { metaTop, headerHeight, gridTop, gridHeight, footerTop, quoteTop: gridTop + gridHeight + quoteGap, cols: count <= 4 ? 2 : 3 }
}

test('with none of the three fields, the poster lays out as it did before they were shown', () => {
  for (const [title, quote, count, stamp] of [
    ['A day by the water', '“Nobody checked the time.”', 3, false],
    ['A day by the water and a very long walk home along the whole of the harbour front', '“Short.”', 7, true],
    ['One', '', 10, false],
    ['One', 'We walked the harbour and ate by the market and then we talked until the last tram had gone and the lights were out along the whole front of the town.', 4, true],
  ] as const) {
    const layout = layoutPoster(ruler(), poster({ title, quote, photoCount: count, includeStamp: stamp }), FONTS)
    const old = oldPoster(layout.titleLines.length, layout.quoteLines.length, count, stamp)
    assert.equal(layout.metaLines.length, 1)
    assert.equal(layout.metaTop, old.metaTop)
    assert.equal(layout.headerHeight, old.headerHeight)
    assert.equal(layout.gridTop, old.gridTop)
    assert.equal(layout.gridHeight, old.gridHeight)
    assert.equal(layout.quoteTop, old.quoteTop)
    assert.equal(layout.footerTop, old.footerTop)
    assert.equal(layout.cols, old.cols)
    assert.equal(layout.words.lines.length, 0)
  }
})

/* ---------- the poster, with the fields ---------- */

test('the line of feeling and names sits under the voice line and pushes the grid down by exactly its height', () => {
  const plain = layoutPoster(ruler(), poster(), FONTS)
  const felt = layoutPoster(ruler(), poster({ details: details({ feeling: 'good', people: ['Maya', 'Sam'] }) }), FONTS)
  assert.deepEqual(felt.metaLines, ['3 photos · Romantic', 'Felt good · With Maya, Sam'])
  assert.equal(felt.headerHeight, plain.headerHeight + 34)
  assert.equal(felt.gridTop, plain.gridTop + 34)
  assert.equal(felt.gridHeight, plain.gridHeight - 34)
})

test('own words take a ruled block between the grid and the quote, with a gap only where there is a neighbour', () => {
  const words = 'The smell of the market.'
  const both = layoutPoster(ruler(), poster({ details: details({ ownWords: words }) }), FONTS)
  assert.deepEqual(both.words.lines, [words])
  assert.equal(both.words.truncated, false)
  assert.ok(both.words.ruleTop >= both.gridTop + both.gridHeight)
  assert.ok(both.words.top > both.words.ruleTop)
  assert.ok(both.quoteTop >= both.words.top + both.words.lines.length * both.words.lineHeight, 'the quote is under the words')

  // No quote: the words are the only block under the grid, and there is no gap for a quote that is not there.
  const alone = layoutPoster(ruler(), poster({ quote: '', details: details({ ownWords: words }) }), FONTS)
  assert.equal(alone.quoteLines.length, 0)
  assert.equal(alone.quoteHeight, 0)
  const wordsBlock = 2 + 16 + alone.words.lines.length * alone.words.lineHeight
  assert.equal(alone.gridTop + alone.gridHeight + 28 + wordsBlock + 24, alone.footerTop)
})

test('no empty labels or gaps: a missing field adds no line, no space and no block', () => {
  const none = layoutPoster(ruler(), poster(), FONTS)
  const onlyWords = layoutPoster(ruler(), poster({ details: details({ ownWords: 'Hello' }) }), FONTS)
  // Own words alone leave the header exactly as it was: there is no line under the voice line.
  assert.deepEqual(onlyWords.metaLines, ['3 photos · Romantic'])
  assert.equal(onlyWords.headerHeight, none.headerHeight)
  const onlyFeeling = layoutPoster(ruler(), poster({ details: details({ feeling: 'low' }) }), FONTS)
  // A feeling alone adds no own-words block.
  assert.equal(onlyFeeling.words.lines.length, 0)
  assert.equal(onlyFeeling.quoteTop, none.quoteTop, 'the quote stays at the bottom, where it was')
  assert.equal(onlyFeeling.gridHeight, none.gridHeight - 34)
  // Blank own words are none.
  const blank = layoutPoster(ruler(), poster({ details: details({ ownWords: '' }) }), FONTS)
  assert.deepEqual(blank, none)
})

test('twenty people are counted, not listed: the line stays short', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person number ${index + 1}`)
  const layout = layoutPoster(ruler(), poster({ details: details({ feeling: 'great', people, places: ['Lisbon', 'Porto'] }) }), FONTS)
  // The voice line and at most two lines of this.
  assert.ok(layout.metaLines.length <= 3, layout.metaLines.join(' | '))
  assert.match(layout.metaLines.slice(1).join(' '), /^Felt great · With Person number 1, Person number 2, Person number 3 and 17 more In Lisbon, Porto$/)
  assert.doesNotMatch(layout.metaLines.join(' '), /Person number 4\b/)
  // A break on a dot takes the dot with it.
  for (const line of layout.metaLines.slice(1)) assert.doesNotMatch(line, /^·|·$/, line)
})

test('a very long line of names is cut after two lines, with an ellipsis, and never runs off the edge', () => {
  const people = [`${'W'.repeat(60)}`, `${'X'.repeat(60)}`, `${'Y'.repeat(60)}`]
  const layout = layoutPoster(ruler(), poster({ details: details({ feeling: 'good', people, places: [`${'Z'.repeat(60)}`] }) }), FONTS)
  const lines = layout.metaLines.slice(1)
  assert.ok(lines.length <= 2)
  assert.ok(lines.at(-1)!.endsWith('…'))
  const measure = ruler()
  measure.font = FONTS.meta
  for (const line of lines) assert.ok(measure.measureText(line).width <= layout.contentWidth, line)
})

test('own words are kept as typed: line breaks stay, the whole text is shown when it fits', () => {
  const words = 'First line\nSecond line\n\nThird line'
  const layout = layoutPoster(ruler(), poster({ details: details({ ownWords: words }) }), FONTS)
  assert.deepEqual(layout.words.lines, ['First line', 'Second line', 'Third line'])
  assert.equal(layout.words.truncated, false)
})

test('own words as long as they may be are shown whole, in a smaller size, rather than cut', () => {
  const layout = layoutPoster(ruler(), poster({ details: details({ ownWords: LONG_WORDS }) }), FONTS)
  assert.equal(layout.words.truncated, false)
  assert.equal(layout.words.lines.join(' ').replace(/\s+/g, ' '), LONG_WORDS.replace(/\s+/g, ' '))
  assert.ok(layout.words.size <= 30, `size ${layout.words.size}`)
})

test('a short line of own words is set larger than a long one', () => {
  const short = layoutPoster(ruler(), poster({ details: details({ ownWords: 'Mum laughed.' }) }), FONTS)
  const long = layoutPoster(ruler(), poster({ details: details({ ownWords: LONG_WORDS }) }), FONTS)
  assert.ok(short.words.size > long.words.size, `${short.words.size} vs ${long.words.size}`)
})

test('one very long word in the own words is broken to fit, and the text is still within the width', () => {
  const layout = layoutPoster(ruler(), poster({ details: details({ ownWords: `${'Supercalifragilistic'.repeat(14)}` }) }), FONTS)
  const measure = ruler()
  measure.font = FONTS.words(layout.words.size)
  assert.ok(layout.words.lines.length > 1)
  for (const line of layout.words.lines) assert.ok(measure.measureText(line).width <= layout.contentWidth, line)
})

test('right to left own words read from the right edge, and the poster keeps its layout', () => {
  const hebrew = 'ריח השוק בבוקר, והים שמאחוריו'
  const layout = layoutPoster(ruler(), poster({ details: details({ ownWords: hebrew }) }), FONTS)
  assert.equal(layout.words.direction, 'rtl')
  assert.deepEqual(layout.words.lines, [hebrew])
  const english = layoutPoster(ruler(), poster({ details: details({ ownWords: 'The market.' }) }), FONTS)
  assert.equal(english.words.direction, 'ltr')
  // A line that starts with a number, in a text that starts in Hebrew, is still a right to left text.
  assert.equal(layoutPoster(ruler(), poster({ details: details({ ownWords: `${hebrew}\n2 קילו` }) }), FONTS).words.direction, 'rtl')
})

test('the busiest poster still has a grid of readable photos and nothing below the footer rule', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`)
  const input = poster({
    title: 'A very long title for a long day that goes on and on along the whole of the harbour front and past the fort',
    quote: '“We walked the harbour and ate by the market and then we talked until the last tram had gone and the lights were out along the whole front of the town.”',
    photoCount: 10,
    includeStamp: true,
    details: details({ ownWords: LONG_WORDS, feeling: 'great', people, places: ['Lisbon', 'Porto', 'Sintra', 'Évora', 'Faro'] }),
  })
  const layout = layoutPoster(ruler(), input, FONTS)
  const gaps = (layout.rows - 1) * layout.gap
  assert.ok(layout.cellHeight >= POSTER_MIN_CELL_HEIGHT - gaps / layout.rows, `cell ${layout.cellHeight}`)
  assert.ok(layout.gridHeight >= layout.rows * POSTER_MIN_CELL_HEIGHT + gaps)
  // Everything under the grid ends above the footer rule, and the grid starts below the header.
  const lastBottom = Math.max(
    layout.quoteLines.length ? layout.quoteTop + layout.quoteHeight : 0,
    layout.words.lines.length ? layout.words.top + layout.words.lines.length * layout.words.lineHeight : 0,
  )
  assert.ok(lastBottom <= layout.footerTop - 24 + 0.5, `${lastBottom} vs ${layout.footerTop}`)
  assert.ok(layout.gridTop >= layout.headerHeight)
  assert.ok(layout.footerTop < POSTER_HEIGHT)
  assert.ok(layout.headerHeight < POSTER_HEIGHT / 2)
  assert.ok(layout.margin * 2 + layout.contentWidth === POSTER_WIDTH)
})

test('when the grid gets too short, the quote gives way first, then the line under the title, then the words', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`)
  const base = poster({
    title: 'A very long title for a long day that goes on and on along the whole of the harbour front and past the fort',
    quote: '“We walked the harbour and ate by the market and then we talked until the last tram had gone and the lights were out along the whole front of the town.”',
    photoCount: 10,
    includeStamp: true,
    details: details({ ownWords: LONG_WORDS, feeling: 'great', people, places: ['Lisbon'] }),
  })
  const busy = layoutPoster(ruler(), base, FONTS)
  const calm = layoutPoster(ruler(), { ...base, photoCount: 3 }, FONTS)
  assert.ok(busy.quoteLines.length <= calm.quoteLines.length)
  // The words are given up last: with room they are whole.
  assert.equal(calm.words.truncated, false)
})

test('every photo count from 3 to 10 gets a grid that fits the page, with and without fields', () => {
  const full = details({ ownWords: LONG_WORDS, feeling: 'good', people: ['Maya', 'Sam'], places: ['Lisbon'] })
  for (let count = 3; count <= 10; count += 1) {
    for (const withFields of [false, true]) {
      for (const includeStamp of [false, true]) {
        const layout = layoutPoster(ruler(), poster({ photoCount: count, includeStamp, details: withFields ? full : details() }), FONTS)
        assert.ok(layout.cellHeight >= POSTER_MIN_CELL_HEIGHT, `${count} photos, fields ${withFields}, stamp ${includeStamp}: cell ${layout.cellHeight}`)
        assert.ok(layout.gridTop + layout.gridHeight <= layout.footerTop, `${count}`)
      }
    }
  }
})

test('with twenty photos the quote goes altogether, so the cells keep their minimum and the own words stay', () => {
  const people = ['Maya', 'Sam']
  const input = poster({
    quote: '“We walked the harbour and ate by the market and then we talked until the last tram had gone and the lights were out along the whole front of the town.”',
    photoCount: 20,
    includeStamp: false,
    details: details({ ownWords: LONG_WORDS, feeling: 'great', people, places: ['Lisbon'] }),
  })
  const layout = layoutPoster(ruler(), input, FONTS)
  assert.equal(layout.quoteLines.length, 0, 'the quote is the last thing to give way, and it has')
  assert.ok(layout.words.lines.length > 0, 'the own words are still there')
  assert.ok(layout.cellHeight >= POSTER_MIN_CELL_HEIGHT, `cell ${layout.cellHeight}`)
  assert.ok(layout.words.top + layout.words.lines.length * layout.words.lineHeight <= layout.footerTop - 24 + 0.5)
  // With room for the quote, it is kept.
  assert.ok(layoutPoster(ruler(), { ...input, photoCount: 6 }, FONTS).quoteLines.length > 0)
})

test('with far more photos than the poster can hold at its minimum, it still lays out inside the page, with smaller cells', () => {
  const full = details({ ownWords: LONG_WORDS, feeling: 'good', people: ['Maya'], places: ['Lisbon'] })
  for (const count of [25, 40, 200]) {
    const layout = layoutPoster(ruler(), poster({ photoCount: count, includeStamp: true, details: full }), FONTS)
    assert.ok(layout.cellHeight > 0, `${count} photos: cell ${layout.cellHeight}`)
    assert.ok(layout.cellHeight < POSTER_MIN_CELL_HEIGHT, `${count} photos: the floor is the documented limit`)
    assert.equal(layout.quoteLines.length, 0)
    assert.ok(layout.words.lines.length > 0)
    assert.ok(layout.gridTop + layout.gridHeight <= layout.footerTop, `${count}`)
  }
})

test('the poster text comes from the memoir through the same readers as everything else, and a sealed memoir has no fields', () => {
  const sealed = make({ ownWords: 'Secret words', feeling: 'good', people: ['Maya'], places: ['Lisbon'], sealedUntil: '2999-01-01' })
  const layout = layoutPoster(ruler(), poster({ details: dayDetails(sealed, TODAY) }), FONTS)
  assert.deepEqual(layout.metaLines, ['3 photos · Romantic'])
  assert.equal(layout.words.lines.length, 0)
  assert.equal(JSON.stringify(layout).includes('Secret'), false)
  assert.equal(JSON.stringify(layout).includes('Maya'), false)

  const open = make({ ownWords: 'Open words', feeling: 'good', people: ['Maya'] })
  const shown = layoutPoster(ruler(), poster({ details: dayDetails(open, TODAY) }), FONTS)
  assert.deepEqual(shown.metaLines, ['3 photos · Romantic', 'Felt good · With Maya'])
  assert.deepEqual(shown.words.lines, ['Open words'])
})

test('the poster’s own lines are the ones it always had', () => {
  const memoir = make({ quote: 'Nobody checked the time.', summary: 'Summary.' })
  assert.equal(posterQuoteText(memoir), '“Nobody checked the time.”')
  assert.equal(posterQuoteText({ ...memoir, quote: '' }), 'Summary.')
  assert.equal(posterMetaText(make()), '3 photos · Romantic')
  assert.equal(posterMetaText({ ...make(), assets: [make().assets[0]!] }), '1 photo · Romantic')
})

/* ---------- the day card (the carousel's last image, the video's last frame) ---------- */

const CARD_SPEC: DayCardSpec = slideCardSpec(952, 700)

test('a card with only a title is just the title: no words, no line, no gap', () => {
  const card = layoutDayCard(ruler(), 'A day by the water', details(), CARD_SPEC)
  assert.equal(card.titleLines.length, 1)
  assert.equal(card.words.lines.length, 0)
  assert.equal(card.detailLines.length, 0)
  assert.equal(card.height, CARD_SPEC.title.lineHeight)
})

test('a card with words and a line has the title, then the words, then the line, one gap apart', () => {
  const card = layoutDayCard(ruler(), 'A day by the water', details({ ownWords: 'Mum laughed at the gulls.', feeling: 'good', people: ['Maya'] }), CARD_SPEC)
  const titleHeight = card.titleLines.length * CARD_SPEC.title.lineHeight
  assert.equal(card.words.top, titleHeight + CARD_SPEC.gap)
  assert.equal(card.detailsTop, card.words.top + card.words.lines.length * card.words.lineHeight + CARD_SPEC.gap)
  assert.deepEqual(card.detailLines, ['Felt good · With Maya'])
  assert.equal(card.height, card.detailsTop + CARD_SPEC.details.lineHeight)
  assert.ok(card.height <= CARD_SPEC.maxHeight)
})

test('a card with only a line has no words block and no extra gap; with only words, no line block', () => {
  const lineOnly = layoutDayCard(ruler(), 'Title', details({ feeling: 'low' }), CARD_SPEC)
  assert.equal(lineOnly.words.lines.length, 0)
  assert.equal(lineOnly.detailsTop, CARD_SPEC.title.lineHeight + CARD_SPEC.gap)
  const wordsOnly = layoutDayCard(ruler(), 'Title', details({ ownWords: 'Hello there' }), CARD_SPEC)
  assert.equal(wordsOnly.detailLines.length, 0)
  assert.equal(wordsOnly.height, wordsOnly.words.top + wordsOnly.words.lines.length * wordsOnly.words.lineHeight)
  // Without a title the first block starts at the top.
  const noTitle = layoutDayCard(ruler(), '', details({ ownWords: 'Hello there' }), CARD_SPEC)
  assert.equal(noTitle.words.top, 0)
})

test('the card sets long own words as large as they fit and never taller than the room', () => {
  const words = layoutDayCard(ruler(), 'A day by the water', details({ ownWords: LONG_WORDS, feeling: 'good', people: ['Maya', 'Sam'] }), CARD_SPEC)
  assert.equal(words.words.truncated, false)
  assert.ok(words.height <= CARD_SPEC.maxHeight, `${words.height}`)
  const short = layoutDayCard(ruler(), 'A day by the water', details({ ownWords: 'Mum laughed.' }), CARD_SPEC)
  assert.ok(short.words.size > words.words.size)
  // With very little room, the words are cut with an ellipsis rather than overflow.
  const tight = layoutDayCard(ruler(), 'A day by the water', details({ ownWords: LONG_WORDS }), { ...CARD_SPEC, maxHeight: 200 })
  assert.equal(tight.words.truncated, true)
  assert.ok(tight.words.lines.at(-1)!.endsWith('…'))
})

test('a long title and many names share the card without overflowing it', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`)
  const card = layoutDayCard(ruler(), 'A very long title for a long day that goes on and on along the whole of the harbour front and past the fort', details({ ownWords: LONG_WORDS, people, places: ['Lisbon'], feeling: 'great' }), CARD_SPEC)
  assert.ok(card.titleLines.length <= CARD_SPEC.title.maxLines)
  assert.ok(card.detailLines.length <= CARD_SPEC.details.maxLines)
  assert.ok(card.height <= CARD_SPEC.maxHeight + CARD_SPEC.details.lineHeight, `${card.height}`)
  assert.match(card.detailLines.join(' '), /and 17 more/)
})

test('right to left words on the card read from the right', () => {
  const card = layoutDayCard(ruler(), 'Title', details({ ownWords: 'ריח השוק' }), CARD_SPEC)
  assert.equal(card.words.direction, 'rtl')
})

/* ---------- the video's last frame ---------- */

test('the video’s last frame with none of the fields is the date and title, centred where they always were', () => {
  for (const title of ['A day by the water', 'A very long title for a long day that goes on and on along the whole of the harbour front and past the fort and the market and the old square']) {
    const outro = layoutReelOutro(ruler(), title, details())
    const lines = outro.card.titleLines.length
    assert.equal(outro.dateTop, Math.round((900 - 106 - lines * 58) / 2))
    assert.equal(outro.cardTop, outro.dateTop + 106)
    assert.equal(outro.card.words.lines.length, 0)
    assert.equal(outro.card.detailLines.length, 0)
  }
})

test('the video’s last frame centres the whole block and keeps clear of the top and the credit line', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`)
  for (const fields of [
    details({ ownWords: 'Mum laughed at the gulls.' }),
    details({ ownWords: LONG_WORDS, feeling: 'good', people, places: ['Lisbon'] }),
    details({ feeling: 'okay' }),
  ]) {
    const outro = layoutReelOutro(ruler(), 'A day by the water and a long walk home along the front', fields)
    const bottom = outro.cardTop + outro.card.height
    assert.ok(outro.dateTop >= 96 - 1, `top ${outro.dateTop}`)
    assert.ok(bottom <= REEL_HEIGHT - 96 + 1, `bottom ${bottom}`)
    assert.ok(Math.abs(outro.dateTop - (REEL_HEIGHT - bottom)) <= 1, 'centred')
  }
  assert.equal(reelOutroSpec().width, 720 - 96)
})

test('the video and the carousel say the same words in the same order', () => {
  const fields = details({ ownWords: 'Mum laughed at the gulls.', feeling: 'good', people: ['Maya', 'Sam'], places: ['Lisbon'] })
  const reel = layoutReelOutro(ruler(), 'A day by the water', fields).card
  const slide = layoutDayCard(ruler(), 'A day by the water', fields, CARD_SPEC)
  assert.deepEqual(reel.detailLines, slide.detailLines)
  assert.deepEqual(reel.words.lines.join(' ').replace(/\s+/g, ' '), slide.words.lines.join(' ').replace(/\s+/g, ' '))
  assert.equal(reel.detailLines.join(' '), detailsLine(fields))
})

test('the video’s closing frame stays two seconds without words, longer with them, and never past six', () => {
  assert.equal(reelOutroSeconds(''), 2)
  // Two seconds and 15 ms for every character.
  assert.ok(Math.abs(reelOutroSeconds('x'.repeat(100)) - 3.5) < 1e-9)
  assert.ok(Math.abs(reelOutroSeconds('x'.repeat(136)) - 4.04) < 1e-9)
  let last = 0
  for (const length of [0, 1, 20, 80, 200, 266, 500, 5000]) {
    const seconds = reelOutroSeconds('x'.repeat(length))
    assert.ok(seconds >= last, `${length} is not shorter than the one before`)
    assert.ok(seconds <= REEL_OUTRO_MAX_SECONDS, `${length} is capped`)
    last = seconds
  }
  assert.equal(reelOutroSeconds('x'.repeat(5000)), 6)
})
