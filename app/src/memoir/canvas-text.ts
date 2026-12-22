/**
 * Text for the canvas outputs (the carousel images, the poster, the video): wrapping, cutting with "…", and
 * which way a line reads. Pure: every function takes the canvas context only for `measureText` (and `font`),
 * so the tests pass a ruler in its place and the rules are checked without a browser.
 */

/** The headings are drawn squeezed to this share of their width, to get the condensed look of the date numerals. */
export const CANVAS_HEADING_SCALE = 0.72

/** What these functions need from a canvas context. */
export type TextRuler = Pick<CanvasRenderingContext2D, 'measureText'>

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

/**
 * The characters as a person sees them (an accented letter written with a combining mark, a flag, an emoji with a
 * skin tone or a joined family is one), so a cut never lands inside one. Without Intl.Segmenter: code points.
 */
export function splitGraphemes(text: string): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (part) => part.segment) : Array.from(text)
}

/** `text` with "…" added, cut first (never inside a character) until the whole line fits `maxWidth`. */
export function withEllipsis(ctx: TextRuler, text: string, maxWidth: number): string {
  const kept = splitGraphemes(text)
  while (kept.length && ctx.measureText(`${kept.join('').trimEnd()}…`).width > maxWidth) {
    kept.pop()
  }
  return `${kept.join('').trimEnd()}…`
}

export type WrappedText = {
  lines: string[]
  /** True when some of the text did not fit and the last line ends in "…". */
  truncated: boolean
}

function wrapLines(context: TextRuler, text: string, maxWidth: number, maxLines: number): WrappedText {
  if (maxLines <= 0) return { lines: [], truncated: text.trim() !== '' }
  const lines: string[] = []
  let line = ''

  wrap: for (const word of text.match(/\S+/g) ?? []) {
    const candidate = line ? `${line} ${word}` : word
    if (context.measureText(candidate).width <= maxWidth) {
      line = candidate
      continue
    }

    if (line) {
      lines.push(line)
      if (lines.length === maxLines) break
      line = ''
    }

    if (context.measureText(word).width <= maxWidth) {
      line = word
      continue
    }

    for (const character of splitGraphemes(word)) {
      if (line && context.measureText(line + character).width > maxWidth) {
        lines.push(line)
        if (lines.length === maxLines) break wrap
        line = ''
      }
      line += character
    }
  }

  if (lines.length < maxLines) {
    if (line) lines.push(line)
    return { lines, truncated: false }
  }
  lines[maxLines - 1] = withEllipsis(context, lines[maxLines - 1]!, maxWidth)
  return { lines, truncated: true }
}

/**
 * Breaks `text` into lines no wider than `maxWidth` at spaces, and at most `maxLines` of them. A word wider than a
 * line is broken between characters. When the text does not fit, the last line ends in "…".
 */
export function wrapCanvasText(
  context: TextRuler,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  return wrapLines(context, text, maxWidth, maxLines).lines
}

/**
 * Like `wrapCanvasText`, for text a person typed with line breaks: each line the person began stays a line of its own
 * (blank lines are dropped, the space is worth more on an image). Cut with "…" after `maxLines`.
 */
export function wrapParagraphs(context: TextRuler, text: string, maxWidth: number, maxLines: number): WrappedText {
  const paragraphs = text.split('\n').filter((paragraph) => paragraph.trim() !== '')
  const lines: string[] = []
  for (const [index, paragraph] of paragraphs.entries()) {
    const room = maxLines - lines.length
    if (room <= 0) {
      // The lines are full and another paragraph is waiting.
      if (lines.length) lines[lines.length - 1] = withEllipsis(context, lines[lines.length - 1]!, maxWidth)
      return { lines, truncated: true }
    }
    const wrapped = wrapLines(context, paragraph, maxWidth, room)
    lines.push(...wrapped.lines)
    if (wrapped.truncated) return { lines, truncated: true }
    if (lines.length === maxLines && index < paragraphs.length - 1) {
      lines[lines.length - 1] = withEllipsis(context, lines[lines.length - 1]!, maxWidth)
      return { lines, truncated: true }
    }
  }
  return { lines, truncated: false }
}

export type FittedText = WrappedText & {
  /** The font size, in pixels, that was used. */
  size: number
  lineHeight: number
}

/**
 * Sets `text` in the largest of `sizes` (largest first) whose lines all fit in `maxHeight`. If none does, it is set in
 * the smallest and cut with "…". `fontFor` turns a size into a canvas font string, and the context's font is left set to it.
 */
export function fitText(
  context: TextRuler & { font: string },
  text: string,
  options: { sizes: readonly number[]; fontFor: (size: number) => string; lineHeightRatio: number; maxWidth: number; maxHeight: number },
): FittedText {
  let result: FittedText | null = null
  for (const size of options.sizes) {
    context.font = options.fontFor(size)
    const lineHeight = Math.round(size * options.lineHeightRatio)
    const maxLines = Math.max(1, Math.floor(options.maxHeight / lineHeight))
    const wrapped = wrapParagraphs(context, text, options.maxWidth, maxLines)
    result = { ...wrapped, size, lineHeight }
    if (!wrapped.truncated) break
  }
  return result ?? { lines: [], truncated: false, size: 0, lineHeight: 0 }
}

/**
 * Which way a line reads: "rtl" when its first letter is Hebrew, Arabic, Syriac, Thaana, N'Ko and the like, else
 * "ltr". Digits, spaces and punctuation before the first letter do not decide it.
 */
export function textDirection(text: string): 'ltr' | 'rtl' {
  for (const character of text) {
    if (/[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFE]/.test(character)) return 'rtl'
    if (/\p{L}/u.test(character)) return 'ltr'
  }
  return 'ltr'
}

/**
 * Draws lines of text in a block `width` wide whose left edge is `x`. Text that reads right to left is set from the
 * block's right edge, so it starts where a reader of that script expects. `direction` is for the whole text, not one
 * line: the lines of one paragraph all read the same way, even where one of them starts with a number or a Latin word.
 */
export function drawTextLines(
  ctx: CanvasRenderingContext2D,
  lines: readonly string[],
  x: number,
  y: number,
  lineHeight: number,
  width: number,
  direction: 'ltr' | 'rtl',
): void {
  const rtl = direction === 'rtl'
  ctx.save()
  ctx.direction = direction
  ctx.textAlign = rtl ? 'right' : 'left'
  lines.forEach((line, index) => {
    ctx.fillText(line, rtl ? x + width : x, y + index * lineHeight)
  })
  ctx.restore()
}
