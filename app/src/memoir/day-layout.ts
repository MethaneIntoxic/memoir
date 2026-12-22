import { CANVAS_HEADING_SCALE, fitText, textDirection, wrapCanvasText, type FittedText, type TextRuler } from './canvas-text.ts'
import { detailsLine, type DayDetails } from './day-details.ts'

/**
 * Where the poster and the day card put the day's own words, feeling and people. Pure geometry: the callers
 * hand in a canvas context (or, in the tests, a ruler that stands in for one), and get back lines and positions
 * to draw. Every rule about a field that is missing, a line that is too long or a list that is too big lives here, so
 * it is checked without a browser; the drawing code only places what comes back.
 *
 * The rules, for both:
 *  - A field that is empty takes no room: no line, no label, no gap. A memoir with none of the three fields lays out
 *    exactly as it did before they were shown.
 *  - Own words are kept as typed (line breaks stay line breaks) and are set in the largest size that shows all of
 *    them. Only when even the smallest does not fit are they cut, with "…" at the end of the last line.
 *  - Names are counted past three ("Mum, Sam, Jo and 4 more"), so twenty names stay one short line.
 *  - Nothing grows the poster's photo grid below a minimum cell height; the quote, the line under the title and the
 *    own words give way first, in that order.
 */

type Font = { font: string }
export type LayoutContext = TextRuler & Font

/* ---------------------------------------------------------------- poster */

export const POSTER_WIDTH = 1080
export const POSTER_HEIGHT = 1350
const POSTER_MARGIN = 64
const POSTER_TITLE_TOP = 152
const POSTER_TITLE_LINE_HEIGHT = 64
const POSTER_META_LINE_HEIGHT = 34
const POSTER_QUOTE_LINE_HEIGHT = 46
const POSTER_QUOTE_GAP = 28
const POSTER_WORDS_GAP = 20
const POSTER_WORDS_RULE = 2
const POSTER_WORDS_PAD = 16
const POSTER_GRID_GAP = 4
/** The shortest a photo may be drawn, so the grid never shrinks to slits. */
export const POSTER_MIN_CELL_HEIGHT = 110
const POSTER_WORDS_SIZES = [34, 30, 26] as const
const POSTER_WORDS_LINE_RATIO = 1.4
const POSTER_WORDS_MAX_HEIGHT = 216

export type PosterFonts = {
  title: string
  meta: string
  quote: string
  /** The font for the own words at a size, in pixels. */
  words: (size: number) => string
}

export type PosterInput = {
  title: string
  /** "3 photos · Romantic". */
  meta: string
  /** The line of the story under the grid: the quote in quotation marks, or the summary. '' for none. */
  quote: string
  photoCount: number
  details: DayDetails
  includeStamp: boolean
}

export type PosterLayout = {
  margin: number
  contentWidth: number
  titleLines: string[]
  titleTop: number
  titleLineHeight: number
  /** The photo count and voice, then the line of feeling and names when there is one. */
  metaLines: string[]
  metaTop: number
  metaLineHeight: number
  headerHeight: number
  gridTop: number
  gridHeight: number
  cols: number
  rows: number
  gap: number
  cellWidth: number
  cellHeight: number
  /** The own words, with the size they were set in; no lines when there are none. */
  words: FittedText & { direction: 'ltr' | 'rtl'; ruleTop: number; top: number }
  quoteLines: string[]
  quoteLineHeight: number
  quoteTop: number
  quoteHeight: number
  footerTop: number
}

type Choice = { quoteLines: number; detailLines: number; wordsHeight: number }

/** What gives way, in order, when the photo grid would get too short. */
const POSTER_SQUEEZE: readonly Choice[] = [
  { quoteLines: 3, detailLines: 2, wordsHeight: POSTER_WORDS_MAX_HEIGHT },
  { quoteLines: 2, detailLines: 2, wordsHeight: POSTER_WORDS_MAX_HEIGHT },
  { quoteLines: 1, detailLines: 2, wordsHeight: POSTER_WORDS_MAX_HEIGHT },
  { quoteLines: 1, detailLines: 1, wordsHeight: POSTER_WORDS_MAX_HEIGHT },
  { quoteLines: 1, detailLines: 1, wordsHeight: 180 },
  { quoteLines: 1, detailLines: 1, wordsHeight: 144 },
  { quoteLines: 1, detailLines: 1, wordsHeight: 108 },
  { quoteLines: 1, detailLines: 1, wordsHeight: 72 },
  // Last, the quote goes altogether: the own words are the person's, the quote is the app's.
  { quoteLines: 0, detailLines: 1, wordsHeight: 72 },
]

/**
 * The line of feeling and names, wrapped. A break that falls on a " · " takes the dot with it: a line never begins or
 * ends with one.
 */
export function wrapDetailsLine(ctx: LayoutContext, line: string, width: number, maxLines: number): string[] {
  if (!line) return []
  return wrapCanvasText(ctx, line, width, maxLines)
    .map((part) => part.replace(/^·\s*/, '').replace(/\s*·$/, ''))
    .filter((part) => part !== '')
}

function posterWith(ctx: LayoutContext, input: PosterInput, fonts: PosterFonts, choice: Choice): PosterLayout {
  const { width, height } = { width: POSTER_WIDTH, height: POSTER_HEIGHT }
  const contentWidth = width - POSTER_MARGIN * 2

  ctx.font = fonts.title
  const titleLines = wrapCanvasText(ctx, input.title, contentWidth / CANVAS_HEADING_SCALE, 2)
  const metaTop = POSTER_TITLE_TOP + titleLines.length * POSTER_TITLE_LINE_HEIGHT + 12

  ctx.font = fonts.meta
  const line = detailsLine(input.details)
  const detailLines = wrapDetailsLine(ctx, line, contentWidth, choice.detailLines)
  const metaLines = [input.meta, ...detailLines]
  const headerHeight = metaTop + metaLines.length * POSTER_META_LINE_HEIGHT + 24

  ctx.font = fonts.quote
  const quoteLines = input.quote && choice.quoteLines > 0 ? wrapCanvasText(ctx, input.quote, contentWidth - 26, choice.quoteLines) : []
  const quoteHeight = quoteLines.length * POSTER_QUOTE_LINE_HEIGHT

  const words = input.details.ownWords
    ? fitText(ctx, input.details.ownWords, {
        sizes: POSTER_WORDS_SIZES,
        fontFor: fonts.words,
        lineHeightRatio: POSTER_WORDS_LINE_RATIO,
        maxWidth: contentWidth,
        maxHeight: choice.wordsHeight,
      })
    : { lines: [], truncated: false, size: 0, lineHeight: 0 }
  const wordsHeight = words.lines.length ? POSTER_WORDS_RULE + POSTER_WORDS_PAD + words.lines.length * words.lineHeight : 0

  const footerTop = height - (input.includeStamp ? 74 : 40)
  // One gap above whatever sits under the grid; one more between the own words and the quote when both are there.
  const below = wordsHeight + quoteHeight
  const gapAbove = below ? POSTER_QUOTE_GAP : 0
  const gapBetween = wordsHeight && quoteHeight ? POSTER_WORDS_GAP : 0
  const gridTop = headerHeight + 32
  const gridHeight = footerTop - 24 - gapAbove - below - gapBetween - gridTop

  const count = input.photoCount
  const cols = count <= 4 ? 2 : 3
  const rows = Math.max(1, Math.ceil(count / cols))
  const cellWidth = (contentWidth - POSTER_GRID_GAP * (cols - 1)) / cols
  const cellHeight = (gridHeight - POSTER_GRID_GAP * (rows - 1)) / rows

  const belowTop = count ? gridTop + gridHeight + gapAbove : gridTop
  const wordsRuleTop = belowTop
  return {
    margin: POSTER_MARGIN,
    contentWidth,
    titleLines,
    titleTop: POSTER_TITLE_TOP,
    titleLineHeight: POSTER_TITLE_LINE_HEIGHT,
    metaLines,
    metaTop,
    metaLineHeight: POSTER_META_LINE_HEIGHT,
    headerHeight,
    gridTop,
    gridHeight,
    cols,
    rows,
    gap: POSTER_GRID_GAP,
    cellWidth,
    cellHeight,
    words: {
      ...words,
      direction: textDirection(input.details.ownWords),
      ruleTop: wordsRuleTop,
      top: wordsRuleTop + POSTER_WORDS_RULE + POSTER_WORDS_PAD,
    },
    quoteLines,
    quoteLineHeight: POSTER_QUOTE_LINE_HEIGHT,
    quoteTop: belowTop + wordsHeight + gapBetween,
    quoteHeight,
    footerTop,
  }
}

/**
 * The poster's geometry. The layout starts with everything at full size and, only if the photo grid would end up
 * with cells shorter than POSTER_MIN_CELL_HEIGHT, gives room back: the quote loses lines, then the line under the title
 * loses one, then the own words lose lines, and last the quote goes altogether. A poster with none of the three fields
 * and a photo count the grid can hold comes out as it always did.
 *
 * The limit: past about 18 photos (own words, a feeling and a long quote, with the credit on; about 21 without the credit,
 * 24 for a poster with no fields) not even that leaves the cells their minimum, and they get smaller instead, because the
 * poster is every photo on one image. A memoir made in the app has at most a handful of photos; a `.memoir` file from
 * elsewhere has no cap.
 */
export function layoutPoster(ctx: LayoutContext, input: PosterInput, fonts: PosterFonts): PosterLayout {
  let layout = posterWith(ctx, input, fonts, POSTER_SQUEEZE[0]!)
  for (const choice of POSTER_SQUEEZE) {
    layout = posterWith(ctx, input, fonts, choice)
    const minimum = layout.rows * POSTER_MIN_CELL_HEIGHT + (layout.rows - 1) * POSTER_GRID_GAP
    if (layout.gridHeight >= minimum) break
  }
  return layout
}

/* ------------------------------------------------------------- day card */

export type DayCardSpec = {
  /** The width the text may use. */
  width: number
  /** The most height the whole block (title, words, line) may take. */
  maxHeight: number
  title: { font: string; lineHeight: number; maxLines: number; scale: number }
  words: { sizes: readonly number[]; fontFor: (size: number) => string; lineHeightRatio: number }
  details: { font: string; lineHeight: number; maxLines: number }
  /** The space between the title, the words and the line. */
  gap: number
}

export type DayCardLayout = {
  titleLines: string[]
  titleTop: number
  words: FittedText & { direction: 'ltr' | 'rtl'; top: number }
  detailLines: string[]
  detailsTop: number
  /** From the top of the title to the bottom of the last line. */
  height: number
}

/**
 * A card that closes the carousel and the video: the title, the own words as large as they fit, and one line of
 * feeling and names. The positions are from the top of the block, so each output places it where it likes. Parts that
 * are empty are not there, and neither are the gaps around them.
 */
export function layoutDayCard(ctx: LayoutContext, title: string, details: DayDetails, spec: DayCardSpec): DayCardLayout {
  ctx.font = spec.title.font
  const titleLines = title ? wrapCanvasText(ctx, title, spec.width / spec.title.scale, spec.title.maxLines) : []
  const titleHeight = titleLines.length * spec.title.lineHeight

  ctx.font = spec.details.font
  const line = detailsLine(details)
  const detailLines = wrapDetailsLine(ctx, line, spec.width, spec.details.maxLines)
  const detailsHeight = detailLines.length * spec.details.lineHeight

  // The own words take what the title and the line leave, with a gap on each side that has a neighbour.
  const wordsGapBefore = titleHeight ? spec.gap : 0
  const wordsGapAfter = detailsHeight ? spec.gap : 0
  const room = Math.max(0, spec.maxHeight - titleHeight - detailsHeight - wordsGapBefore - wordsGapAfter)
  const words = details.ownWords
    ? fitText(ctx, details.ownWords, {
        sizes: spec.words.sizes,
        fontFor: spec.words.fontFor,
        lineHeightRatio: spec.words.lineHeightRatio,
        maxWidth: spec.width,
        maxHeight: room,
      })
    : { lines: [], truncated: false, size: 0, lineHeight: 0 }
  const wordsHeight = words.lines.length * words.lineHeight

  const wordsTop = titleHeight + (words.lines.length ? wordsGapBefore : 0)
  const detailsTop = wordsTop + wordsHeight + (detailsHeight && (wordsHeight || titleHeight) ? spec.gap : 0)
  return {
    titleLines,
    titleTop: 0,
    words: { ...words, direction: textDirection(details.ownWords), top: wordsTop },
    detailLines,
    detailsTop,
    height: detailsHeight ? detailsTop + detailsHeight : wordsHeight ? wordsTop + wordsHeight : titleHeight,
  }
}
