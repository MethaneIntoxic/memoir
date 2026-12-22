import { describeFeeling, todayDay } from '../../../packages/memoir-core/index.mjs'
import { feelingOf } from './feeling.ts'
import { ownWordsOf } from './own-words.ts'
import { namesOf } from './people-places.ts'
import type { Feeling, Memoir } from './types.ts'

/**
 * What the slideshow, the carousel images, the poster and the video say about a day besides its photos: the
 * person's own words, how the day felt, and who and where it was with. One reader for all four, so they agree,
 * except for one rule: what is shared leaves out the people (`withoutPeople`: the carousel images, the poster, the
 * video and the web page); the slideshow, which is watched on the device, keeps them (`dayDetails`).
 *
 * A sealed memoir has none of it: every field is read through the same sealed-aware readers the Library and the
 * Reader use, so a memoir that is still sealed gives back nothing, whatever it holds. (The single-memoir exports
 * also refuse a sealed memoir outright; this is the second lock.) Nothing here is sent anywhere: the words go into
 * the file or the screen the person asked for, and never to the AI.
 */

export type DayDetails = {
  /** The person's own words, kept as typed (line breaks included), or ''. */
  ownWords: string
  /** The feeling, or null when the person did not say. */
  feeling: Feeling | null
  people: string[]
  places: string[]
}

type Source = Pick<Memoir, 'ownWords' | 'feeling' | 'people' | 'places' | 'sealedUntil'>

export const NO_DETAILS: Readonly<DayDetails> = Object.freeze({ ownWords: '', feeling: null, people: [], places: [] })

/** The details of an open memoir, as the screen shows them. A sealed one (today before its seal day) has none. */
export function dayDetails(memoir: Source, today: string = todayDay()): DayDetails {
  return {
    ownWords: ownWordsOf(memoir, today),
    feeling: feelingOf(memoir, today),
    people: namesOf(memoir, 'people', today),
    places: namesOf(memoir, 'places', today),
  }
}

/**
 * The one rule for what is shared: a copy of the memoir with no people in it. Names of people do not leave the device
 * in a shared file, and neither does a count of them ("With 3 people"); the feeling, the places and the own words do.
 * The web page is rendered from this copy, and the three drawn files read their details through it. The memoir passed
 * in is not changed. The print view, the Month book and the backup files are the person's own and take the memoir as it is.
 */
export function withoutPeople<T extends Pick<Memoir, 'people'>>(memoir: T): T {
  return { ...memoir, people: [] }
}

/**
 * The details for the carousel images, the poster and the video: the same as on screen, without the people. The
 * slideshow is watched on the device and uses `dayDetails`, with the names.
 */
export function sharedFileDetails(memoir: Source, today: string = todayDay()): DayDetails {
  return dayDetails(withoutPeople(memoir), today)
}

/** True when there is anything to show. Without it an output makes no card, no line and no gap. */
export function hasDayDetails(details: DayDetails): boolean {
  return details.ownWords !== '' || details.feeling !== null || details.people.length > 0 || details.places.length > 0
}

/** True when the line under the title (the feeling, the people, the places) has something in it. */
export function hasDetailsLine(details: DayDetails): boolean {
  return detailsLine(details) !== ''
}

/** How many names a line names before it says "and 3 more". */
export const MAX_NAMES_SHOWN = 3

/**
 * "Mum, Sam", or "Mum, Sam, Jo and 4 more" when there are more than `limit`. One name over the limit is named
 * instead of counted ("and 1 more" says less than the name does).
 */
export function namesText(names: readonly string[], limit: number = MAX_NAMES_SHOWN): string {
  if (names.length <= limit + 1) return names.join(', ')
  return `${names.slice(0, limit).join(', ')} and ${names.length - limit} more`
}

/**
 * "Felt good · With Mum, Sam and 3 more · In Tokyo": the one line that says how the day felt and who and where it was
 * with. The same words the Reader and the web page use. Empty parts are left out, and '' when there is nothing.
 */
export function detailsLine(details: DayDetails, limit: number = MAX_NAMES_SHOWN): string {
  return [
    details.feeling ? describeFeeling(details.feeling) : '',
    details.people.length ? `With ${namesText(details.people, limit)}` : '',
    details.places.length ? `In ${namesText(details.places, limit)}` : '',
  ].filter(Boolean).join(' · ')
}

/** How long the slideshow shows a photo, at normal speed. The card shows at least this long. */
export const SLIDE_BASE_MS = 5600
/** The card stays longer when it has own words: this much for every character, up to CARD_MAX_MS. */
export const CARD_MS_PER_CHARACTER = 15
export const CARD_MAX_MS = 8000

/** How long the slideshow's card stays on screen before it moves on: the photo time and 15 ms per character, up to 8 s, at the speed set. */
export function cardDurationMs(ownWords: string, speed: number = 1): number {
  const characters = Array.from(ownWords).length
  return Math.round(Math.min(CARD_MAX_MS, SLIDE_BASE_MS + characters * CARD_MS_PER_CHARACTER) / speed)
}

/** How big the slideshow's card sets a line of own words: a longer line is set smaller (it scrolls only on a short screen or with large text). */
export function ownWordsSize(text: string): 'is-short' | 'is-medium' | 'is-long' {
  return text.length <= 90 ? 'is-short' : text.length <= 180 ? 'is-medium' : 'is-long'
}
