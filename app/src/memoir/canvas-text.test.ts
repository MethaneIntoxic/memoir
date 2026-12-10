import assert from 'node:assert/strict'
import test from 'node:test'
import {
  drawTextLines,
  fitText,
  splitGraphemes,
  textDirection,
  withEllipsis,
  wrapCanvasText,
  wrapParagraphs,
} from './canvas-text.ts'

/** A ruler: every character is 10 wide, whatever the font. A flag or a family is one character to a person but several to the code. */
const ruler = { measureText: (text: string) => ({ width: splitGraphemes(text).length * 10 }) } as unknown as CanvasRenderingContext2D

/**
 * A ruler that adds up code points, as a font does that has no single glyph for a sequence: an emoji or a letter is 10 wide, a joiner
 * nothing, an accent 5. A cut that lands inside a sequence then shows up as a different line.
 */
const shaped = {
  measureText: (text: string) => ({
    width: [...text].reduce((sum, character) => sum + (character === '\u200D' ? 0 : character === '\u0301' ? 5 : 10), 0),
  }),
} as unknown as CanvasRenderingContext2D

/** A ruler for fitText: the font's pixel size sets the width, half a size per character. */
function sizedRuler() {
  const context = {
    font: '400 20px sans-serif',
    measureText(text: string) {
      const size = Number(/(\d+)px/.exec(this.font)?.[1] ?? 10)
      return { width: [...text].length * size * 0.5 }
    },
  }
  return context as unknown as CanvasRenderingContext2D
}

const widest = (lines: string[]) => Math.max(0, ...lines.map((line) => ruler.measureText(line).width))

test('text that fits is one line, and the words keep their order', () => {
  assert.deepEqual(wrapCanvasText(ruler, 'a day by the water', 1000, 3), ['a day by the water'])
  assert.deepEqual(wrapCanvasText(ruler, 'one two three four', 90, 5), ['one two', 'three', 'four'])
})

test('text that is empty or only blanks has no lines, and a limit of no lines gives none', () => {
  assert.deepEqual(wrapCanvasText(ruler, '', 100, 3), [])
  assert.deepEqual(wrapCanvasText(ruler, '   \n  ', 100, 3), [])
  assert.deepEqual(wrapCanvasText(ruler, 'text', 100, 0), [])
})

test('text that does not fit is cut with an ellipsis on the last allowed line, and every line fits', () => {
  const lines = wrapCanvasText(ruler, 'alpha beta gamma delta epsilon zeta eta theta', 100, 2)
  assert.equal(lines.length, 2)
  assert.ok(lines[1]!.endsWith('…'))
  assert.ok(widest(lines) <= 100, lines.join('|'))
})

test('a word wider than the line is broken between characters, never inside one', () => {
  const lines = wrapCanvasText(ruler, 'x'.repeat(25), 100, 5)
  assert.deepEqual(lines, ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])

  // A letter with a combining accent, a flag and a joined family are one character each: a cut never lands inside one.
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  const flag = '\u{1F1F5}\u{1F1F9}'
  const accented = 'e\u0301'
  const word = `${family}${flag}${accented}`.repeat(6)
  const broken = wrapCanvasText(shaped, word, 40, 30)
  assert.equal(broken.join(''), word)
  for (const line of broken) {
    for (const part of splitGraphemes(line)) assert.ok([family, flag, accented].includes(part), JSON.stringify(part))
  }
  assert.ok(Math.max(...broken.map((line) => shaped.measureText(line).width)) <= 40)
})

test('the ellipsis never cuts a character in two either', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
  // Each family is 30 wide here (three emoji, two joiners): two of them and the ellipsis make 70.
  assert.equal(withEllipsis(shaped, family.repeat(5), 70), `${family.repeat(2)}…`)
  // Room for two families, the ellipsis and half of the next one is still not a cut inside it.
  assert.equal(withEllipsis(shaped, family.repeat(5), 85), `${family.repeat(2)}…`)
  // An accented letter written as a base and a mark stays whole: with room for two of them, the ellipsis and the next base letter,
  // the cut still keeps the whole accented letters and not a bare "e".
  assert.equal(withEllipsis(shaped, 'e\u0301'.repeat(5), 50), `${'e\u0301'.repeat(2)}…`)
  // An ellipsis that is wider than the room is still just the ellipsis.
  assert.equal(withEllipsis(ruler, 'word', 5), '…')
})

test('paragraphs: each line the person began stays a line, blank lines are dropped', () => {
  const result = wrapParagraphs(ruler, 'First line\n\n\nSecond line\nThird', 1000, 10)
  assert.deepEqual(result, { lines: ['First line', 'Second line', 'Third'], truncated: false })
  assert.deepEqual(wrapParagraphs(ruler, '\n \n', 100, 3), { lines: [], truncated: false })
})

test('paragraphs: too many lines are cut with an ellipsis, wherever the cut falls', () => {
  // The lines run out in the middle of a paragraph.
  const inside = wrapParagraphs(ruler, 'alpha beta gamma delta epsilon zeta', 80, 2)
  assert.equal(inside.truncated, true)
  assert.equal(inside.lines.length, 2)
  assert.ok(inside.lines[1]!.endsWith('…'))
  // The lines are full exactly at the end of a paragraph, and another paragraph is waiting.
  const between = wrapParagraphs(ruler, 'one\ntwo\nthree', 1000, 2)
  assert.deepEqual(between, { lines: ['one', 'two…'], truncated: true })
  // Exactly full and nothing waiting is not a cut.
  assert.deepEqual(wrapParagraphs(ruler, 'one\ntwo', 1000, 2), { lines: ['one', 'two'], truncated: false })
  // Text that happens to end in an ellipsis is not reported as cut.
  assert.equal(wrapParagraphs(ruler, 'And then…', 1000, 2).truncated, false)
})

test('fitText: the largest size that shows everything wins; the smallest cuts', () => {
  const context = sizedRuler()
  const options = { sizes: [40, 30, 20], fontFor: (size: number) => `400 ${size}px sans-serif`, lineHeightRatio: 1.5, maxWidth: 300 }

  const short = fitText(context, 'a short line', { ...options, maxHeight: 200 })
  assert.equal(short.size, 40)
  assert.equal(short.truncated, false)

  // 60 characters: 15 per line at 40px (20 wide each), so 4 lines of 60 > room; at 30px it is two lines of 20 chars, which fit.
  const medium = fitText(context, 'abcd efgh ijkl mnop qrst uvwx yzab cdef ghij klmn opqr stuv', { ...options, maxHeight: 200 })
  assert.ok(medium.size < 40 && medium.size >= 20, String(medium.size))
  assert.equal(medium.truncated, false)
  assert.ok(medium.lines.length * medium.lineHeight <= 200)

  const huge = fitText(context, 'word '.repeat(200), { ...options, maxHeight: 90 })
  assert.equal(huge.size, 20)
  assert.equal(huge.truncated, true)
  assert.ok(huge.lines.at(-1)!.endsWith('…'))
  assert.ok(huge.lines.length * huge.lineHeight <= 90)

  // The context's font is left at the size that was used.
  assert.equal(context.font, '400 20px sans-serif')
})

test('fitText: with no room at all it keeps one line of the smallest size', () => {
  const result = fitText(sizedRuler(), 'something to say that is long enough to need more than one line', { sizes: [30, 20], fontFor: (size) => `${size}px x`, lineHeightRatio: 1.5, maxWidth: 400, maxHeight: 0 })
  assert.equal(result.lines.length, 1)
  assert.equal(result.size, 20)
  assert.equal(result.truncated, true)
})

test('textDirection follows the first letter, not digits or punctuation', () => {
  assert.equal(textDirection('Hello'), 'ltr')
  assert.equal(textDirection('שלום עולם'), 'rtl')
  assert.equal(textDirection('مرحبا بالعالم'), 'rtl')
  assert.equal(textDirection('ܫܠܡܐ'), 'rtl')
  assert.equal(textDirection('12 - שלום'), 'rtl')
  assert.equal(textDirection('“שלום” hello'), 'rtl')
  assert.equal(textDirection('Hello שלום'), 'ltr')
  assert.equal(textDirection('日本語のテキスト'), 'ltr')
  assert.equal(textDirection(''), 'ltr')
  assert.equal(textDirection('1234 …'), 'ltr')
})

type Call = { kind: 'text'; text: string; x: number; y: number; align: string; direction: string } | { kind: 'save' } | { kind: 'restore' }

function recordingContext() {
  const calls: Call[] = []
  const state = { textAlign: 'start', direction: 'inherit' }
  const context = {
    save: () => calls.push({ kind: 'save' }),
    restore: () => calls.push({ kind: 'restore' }),
    set textAlign(value: string) { state.textAlign = value },
    get textAlign() { return state.textAlign },
    set direction(value: string) { state.direction = value },
    get direction() { return state.direction },
    fillText: (text: string, x: number, y: number) => calls.push({ kind: 'text', text, x, y, align: state.textAlign, direction: state.direction }),
  }
  return { context: context as unknown as CanvasRenderingContext2D, calls }
}

test('drawTextLines: left to right text starts at the left edge', () => {
  const { context, calls } = recordingContext()
  drawTextLines(context, ['one', 'two'], 64, 100, 40, 952, 'ltr')
  const texts = calls.filter((call) => call.kind === 'text')
  assert.deepEqual(texts, [
    { kind: 'text', text: 'one', x: 64, y: 100, align: 'left', direction: 'ltr' },
    { kind: 'text', text: 'two', x: 64, y: 140, align: 'left', direction: 'ltr' },
  ])
})

test('drawTextLines: right to left text starts at the right edge of the block, and the context is put back', () => {
  const { context, calls } = recordingContext()
  drawTextLines(context, ['שלום', 'עולם'], 64, 100, 40, 952, 'rtl')
  const texts = calls.filter((call) => call.kind === 'text')
  assert.deepEqual(texts, [
    { kind: 'text', text: 'שלום', x: 64 + 952, y: 100, align: 'right', direction: 'rtl' },
    { kind: 'text', text: 'עולם', x: 64 + 952, y: 140, align: 'right', direction: 'rtl' },
  ])
  assert.deepEqual(calls.filter((call) => call.kind !== 'text').map((call) => call.kind), ['save', 'restore'])
})
