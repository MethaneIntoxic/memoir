import { memoirDay } from './day-date.ts'
import { formatDay } from '../../../packages/memoir-core/index.mjs'
import { nameMatchesText } from './people-places.ts'
import type { Memoir } from './types.ts'

/*
 * What "Search your memoirs" finds. The text is split into words, and a memoir matches when it holds every one of them, in any order and
 * any field: title, summary, quote, chapters, note, own words, people, places, or the date. Case and accents do not matter ("cafe" finds
 * "café"). A word matches the date when it is the year ("2025"), the day ("14", "14th"), the start of the month or weekday name in the
 * person's language ("jun", "Saturday"), or the start of the ISO date ("2025-06").
 *
 * Whoever calls this leaves sealed memoirs out first: nothing here knows about seals.
 */

export type Searchable = Pick<Memoir, 'title' | 'summary' | 'notes' | 'sealedUntil'>
  & Partial<Pick<Memoir, 'quote' | 'sections' | 'people' | 'places' | 'ownWords' | 'trip' | 'dayDate' | 'createdAt'>>

/** Lower case, without the accents of Latin, Greek and Cyrillic letters. Marks that make another letter in other scripts are left. */
export function foldText(text: string): string {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase()
}

/** The words of a search, as typed (names fold them in their own way). */
export function searchWords(query: string): string[] {
  return query.split(/\s+/).filter((word) => word !== '')
}

type Prepared = { text: string; day: string; dateWords: string[] }

// A memoir is never changed in place, so what was worked out for one stays true while it exists. Typing then costs a lookup per memoir.
const prepared = new WeakMap<object, Prepared>()

function prepare(memoir: Searchable): Prepared {
  const known = prepared.get(memoir)
  if (known) return known
  const day = memoir.dayDate || memoir.createdAt ? memoirDay({ dayDate: memoir.dayDate, createdAt: memoir.createdAt ?? '' }) : ''
  const fields = [
    memoir.title, memoir.summary, memoir.quote, memoir.notes, memoir.ownWords, memoir.trip,
    // Names are matched by `nameMatchesText` too, which knows "ß"; here so that "zoe" finds Zoë.
    ...(memoir.people ?? []), ...(memoir.places ?? []),
    ...(memoir.sections ?? []).flatMap((section) => [section.caption, section.body]),
  ]
  const made = {
    // A line break between fields, so a word cannot match across two of them.
    text: foldText(fields.filter(Boolean).join('\n')),
    day,
    dateWords: day ? [formatDay(day, undefined, { month: 'long' }), formatDay(day, undefined, { weekday: 'long' })].map(foldText).filter(Boolean) : [],
  }
  prepared.set(memoir, made)
  return made
}

function matchesDate({ day, dateWords }: Prepared, word: string): boolean {
  if (!day) return false
  const bare = word.replace(/[,.]+$/, '')
  const dayNumber = /^(\d{1,2})(?:st|nd|rd|th)?$/.exec(bare)
  if (dayNumber) return Number(dayNumber[1]) === Number(day.slice(8))
  if (/^\d{4}(?:-\d{2}){0,2}$/.test(bare)) return day.startsWith(bare)
  // Under three letters a prefix says too little ("m" is March, May and Monday), except for a whole name ("6月").
  return dateWords.some((name) => name === bare || (bare.length >= 3 && name.startsWith(bare)))
}

/** Whether the memoir holds every word. */
export function matchesSearch(memoir: Searchable, words: readonly string[], today: string): boolean {
  const known = prepare(memoir)
  return words.every((raw) => {
    const word = foldText(raw)
    return known.text.includes(word) || matchesDate(known, word) || nameMatchesText(memoir, raw, today)
  })
}
