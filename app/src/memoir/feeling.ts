import { feelings, parseFeeling } from '../../../packages/memoir-core/index.mjs'
import type { Feeling, Memoir } from './types.ts'

export { feelings }

/** The feeling filter: one feeling, or '' for all of them. */
export type FeelingFilter = Feeling | ''

/** The memoir's feeling when it holds one of the known words, else null. */
export function feelingOf(memoir: Pick<Memoir, 'feeling'>): Feeling | null {
  return parseFeeling(memoir.feeling)
}

/** True when at least one memoir has a feeling. The filters only show then. */
export function hasAnyFeeling(memoirs: ReadonlyArray<Pick<Memoir, 'feeling'>>): boolean {
  return memoirs.some((memoir) => feelingOf(memoir) !== null)
}

/** The memoirs with this feeling. No filter ('' or an unknown word) keeps them all. */
export function filterByFeeling<T extends Pick<Memoir, 'feeling'>>(memoirs: ReadonlyArray<T>, filter: string): T[] {
  const wanted = parseFeeling(filter)
  return wanted ? memoirs.filter((memoir) => feelingOf(memoir) === wanted) : [...memoirs]
}

/** The memoirs whose title, summary or note contains the text (ignoring case). Blank text keeps them all. */
export function filterBySearch<T extends Pick<Memoir, 'title' | 'summary' | 'notes'>>(
  memoirs: ReadonlyArray<T>,
  query: string,
): T[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...memoirs]
  return memoirs.filter((memoir) =>
    memoir.title.toLowerCase().includes(needle)
    || memoir.summary.toLowerCase().includes(needle)
    || memoir.notes.toLowerCase().includes(needle),
  )
}

/** The Library list: search and feeling filter together. */
export function filterLibrary<T extends Pick<Memoir, 'title' | 'summary' | 'notes' | 'feeling'>>(
  memoirs: ReadonlyArray<T>,
  query: string,
  feeling: string,
): T[] {
  return filterByFeeling(filterBySearch(memoirs, query), feeling)
}

/** "felt good" for screen readers, or '' when no feeling is set. */
export function feelingPhrase(feeling: string | null | undefined): string {
  const known = parseFeeling(feeling)
  return known ? `felt ${known}` : ''
}

/** The phrase for a day's memoirs: "felt good" when they all share one feeling, else ''. */
export function sharedFeelingPhrase(memoirs: ReadonlyArray<Pick<Memoir, 'feeling'>>): string {
  const phrases = new Set(memoirs.map((memoir) => feelingPhrase(memoir.feeling)))
  return phrases.size === 1 ? [...phrases][0]! : ''
}

/** "Great", "Good" … for buttons and options. */
export function feelingLabel(feeling: Feeling): string {
  return feeling.charAt(0).toUpperCase() + feeling.slice(1)
}
