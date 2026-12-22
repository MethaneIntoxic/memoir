import { MAX_OWN_WORDS_LENGTH, parseOwnWords, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import type { Memoir } from './types.ts'

/**
 * The person's own words: one optional line, "What do you want to remember about this day?", kept
 * exactly as typed. It is never sent to the AI (not in compose, not in rewrite). It goes into the files the
 * person asks for (the web page, the slideshow's last card, the carousel's last image, the poster and the video's
 * closing frame; see day-details.ts). While a memoir is sealed (time capsule) it reads as empty, so it
 * never reaches a search, a screen or a file.
 */

export { MAX_OWN_WORDS_LENGTH, parseOwnWords }

type Worded = Pick<Memoir, 'ownWords' | 'sealedUntil'>

/** The memoir's own words, cleaned, or '' when there are none or the memoir is sealed. */
export function ownWordsOf(memoir: Worded, today: string = todayDay()): string {
  if (isSealed(memoir, today)) return ''
  return parseOwnWords(memoir.ownWords) ?? ''
}

/** True when the own words of this memoir (open now) contain the text. `needle` is already trimmed and lower case. */
export function ownWordsMatchText(memoir: Worded, needle: string, today: string = todayDay()): boolean {
  return needle !== '' && ownWordsOf(memoir, today).toLowerCase().includes(needle)
}

/**
 * What the Editor keeps while the person is typing. Line endings are made "\n" and the text is cut to the
 * limit (never between the two halves of a pair), but the ends are not trimmed yet: a space typed after a
 * word must stay so the next word can follow it. Text with nothing but blanks is no text (null).
 * Saving cleans it fully (parseOwnWords).
 */
export function typedOwnWords(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  let text = value.replace(/\r\n?/g, '\n')
  if (text.length > MAX_OWN_WORDS_LENGTH) {
    text = text.slice(0, MAX_OWN_WORDS_LENGTH)
    if (/[\ud800-\udbff]/.test(text.at(-1) ?? '')) text = text.slice(0, -1)
  }
  return text
}
