import { feelings, parseFeeling, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { ownWordsMatchText } from './own-words.ts'
import { filterByName, nameMatchesText, type NameFilter } from './people-places.ts'
import type { Feeling, Memoir } from './types.ts'

export { feelings }

/** The feeling filter: one feeling, or '' for all of them. */
export type FeelingFilter = Feeling | ''

/**
 * The memoir's feeling when it holds one of the known words, else null. A sealed memoir keeps its
 * feeling to itself: while it is sealed it reads as having none.
 */
export function feelingOf(memoir: Pick<Memoir, 'feeling' | 'sealedUntil'>, today: string = todayDay()): Feeling | null {
  return isSealed(memoir, today) ? null : parseFeeling(memoir.feeling)
}

/** True when at least one memoir has a feeling. The filters only show then. */
export function hasAnyFeeling(
  memoirs: ReadonlyArray<Pick<Memoir, 'feeling' | 'sealedUntil'>>,
  today: string = todayDay(),
): boolean {
  return memoirs.some((memoir) => feelingOf(memoir, today) !== null)
}

/** The memoirs with this feeling. No filter ('' or an unknown word) keeps them all. */
export function filterByFeeling<T extends Pick<Memoir, 'feeling' | 'sealedUntil'>>(
  memoirs: ReadonlyArray<T>,
  filter: string,
  today: string = todayDay(),
): T[] {
  const wanted = parseFeeling(filter)
  return wanted ? memoirs.filter((memoir) => feelingOf(memoir, today) === wanted) : [...memoirs]
}

/**
 * The memoirs whose title, summary, note, people, places or own words contain the text (ignoring case). Blank text
 * keeps them all. A sealed memoir never matches text: its words and names are hidden until it opens.
 */
export function filterBySearch<T extends Pick<Memoir, 'title' | 'summary' | 'notes' | 'sealedUntil'> & Partial<Pick<Memoir, 'people' | 'places' | 'ownWords'>>>(
  memoirs: ReadonlyArray<T>,
  query: string,
  today: string = todayDay(),
): T[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...memoirs]
  // Names fold the raw text themselves (lower-casing first would turn "İ" into two characters).
  const rawQuery = query.trim()
  return memoirs.filter((memoir) =>
    !isSealed(memoir, today)
    && (memoir.title.toLowerCase().includes(needle)
      || memoir.summary.toLowerCase().includes(needle)
      || memoir.notes.toLowerCase().includes(needle)
      || nameMatchesText(memoir, rawQuery, today)
      || ownWordsMatchText(memoir, needle, today)),
  )
}

/** The Library list: search, feeling filter and person or place filter together. */
export function filterLibrary<T extends Pick<Memoir, 'title' | 'summary' | 'notes' | 'feeling' | 'sealedUntil'> & Partial<Pick<Memoir, 'people' | 'places' | 'ownWords'>>>(
  memoirs: ReadonlyArray<T>,
  query: string,
  feeling: string,
  today: string = todayDay(),
  name: NameFilter | null = null,
): T[] {
  return filterByName(filterByFeeling(filterBySearch(memoirs, query, today), feeling, today), name, today)
}

/** "felt good" for screen readers, or '' when no feeling is set. */
export function feelingPhrase(feeling: string | null | undefined): string {
  const known = parseFeeling(feeling)
  return known ? `felt ${known}` : ''
}

/** The phrase for a day's memoirs: "felt good" when they all share one feeling, else ''. A sealed memoir counts as having none. */
export function sharedFeelingPhrase(
  memoirs: ReadonlyArray<Pick<Memoir, 'feeling' | 'sealedUntil'>>,
  today: string = todayDay(),
): string {
  const phrases = new Set(memoirs.map((memoir) => feelingPhrase(feelingOf(memoir, today))))
  return phrases.size === 1 ? [...phrases][0]! : ''
}

/** "Great", "Good" … for buttons and options. */
export function feelingLabel(feeling: Feeling): string {
  return feeling.charAt(0).toUpperCase() + feeling.slice(1)
}
