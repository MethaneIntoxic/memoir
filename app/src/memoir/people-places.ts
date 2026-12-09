import { MAX_NAME_COUNT, MAX_NAME_LENGTH, describeCompany, nameKey, parseNames, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { memoirDay } from './day-date.ts'
import type { Memoir } from './types.ts'

/**
 * People and places. The person types names for a day ("Mum", "Tokyo") and can browse by them. The
 * names are plain text kept on the device: nothing is looked up, recognised or located. While a memoir
 * is sealed (time capsule) its names read as none, so they never reach a row, a search, a filter, a
 * suggestion or a count.
 */

export { MAX_NAME_COUNT, MAX_NAME_LENGTH, nameKey, parseNames }

export type NameKind = 'people' | 'places'

type Named = Pick<Memoir, 'people' | 'places' | 'sealedUntil'>
type Dated = Pick<Memoir, 'dayDate' | 'createdAt'>

/** One name to browse by. `kind` says which list it belongs to; the same word can be both a person and a place. */
export type NameFilter = { kind: NameKind; name: string }

/** A name used somewhere in the library, with how many days it appears on. */
export type NameCount = { name: string; days: number }

export type LibraryNames = { people: NameCount[]; places: NameCount[] }

/** The memoir's names of this kind, cleaned. A sealed memoir keeps its names to itself: it reads as having none. */
export function namesOf(memoir: Named, kind: NameKind, today: string = todayDay()): string[] {
  if (isSealed(memoir, today)) return []
  return parseNames(memoir[kind]) ?? []
}

/** "With Mum, Sam · In Tokyo", or '' when none are set or the memoir is sealed. */
export function companyLine(memoir: Named, today: string = todayDay()): string {
  return isSealed(memoir, today) ? '' : describeCompany(memoir)
}

/** The memoir's own names of this kind, cleaned, with no sealed check: for the Editor, which never opens a sealed memoir. */
export function ownNames(memoir: Pick<Memoir, 'people' | 'places'>, kind: NameKind): string[] {
  return parseNames(memoir[kind]) ?? []
}

/** True when the memoir (open now) carries this name, ignoring case. */
export function hasName(memoir: Named, filter: NameFilter, today: string = todayDay()): boolean {
  const wanted = nameKey(filter.name.trim())
  return namesOf(memoir, filter.kind, today).some((name) => nameKey(name) === wanted)
}

/** True when at least one open memoir has a name. The filter only shows then. */
export function hasAnyNames(memoirs: ReadonlyArray<Named>, today: string = todayDay()): boolean {
  return memoirs.some((memoir) => namesOf(memoir, 'people', today).length > 0 || namesOf(memoir, 'places', today).length > 0)
}

/** True when a name of this memoir (open now) contains the text, ignoring case and how accents are composed. */
export function nameMatchesText(memoir: Named, text: string, today: string = todayDay()): boolean {
  const needle = nameKey(text.trim())
  if (!needle) return false
  return (['people', 'places'] as const).some((kind) =>
    namesOf(memoir, kind, today).some((name) => nameKey(name).includes(needle)),
  )
}

/** The memoirs with this name. No filter (null, or a blank name) keeps them all. */
export function filterByName<T extends Named>(
  memoirs: ReadonlyArray<T>,
  filter: NameFilter | null | undefined,
  today: string = todayDay(),
): T[] {
  const name = filter?.name.trim()
  if (!filter || !name) return [...memoirs]
  return memoirs.filter((memoir) => hasName(memoir, { kind: filter.kind, name }, today))
}

function countNames(memoirs: ReadonlyArray<Named & Dated>, kind: NameKind, today: string): NameCount[] {
  // key -> the first spelling seen, and the days it appears on.
  const found = new Map<string, { name: string; days: Set<string> }>()
  for (const memoir of memoirs) {
    const day = memoirDay(memoir)
    for (const name of namesOf(memoir, kind, today)) {
      const key = nameKey(name)
      const entry = found.get(key) ?? { name, days: new Set<string>() }
      entry.days.add(day)
      found.set(key, entry)
    }
  }
  return [...found.values()]
    .map(({ name, days }) => ({ name, days: days.size }))
    .sort((a, b) => b.days - a.days || a.name.localeCompare(b.name))
}

/** Every name used in the library, each with the number of days it is on. Sealed memoirs add nothing. */
export function collectNames(memoirs: ReadonlyArray<Named & Dated>, today: string = todayDay()): LibraryNames {
  return { people: countNames(memoirs, 'people', today), places: countNames(memoirs, 'places', today) }
}

/**
 * Names to offer while typing: every name already used in the library for this kind, alphabetical,
 * leaving out those the memoir being edited already has.
 */
export function suggestNames(
  memoirs: ReadonlyArray<Named & Dated>,
  kind: NameKind,
  have: ReadonlyArray<string> = [],
  today: string = todayDay(),
): string[] {
  const taken = new Set(have.map(nameKey))
  return countNames(memoirs, kind, today)
    .map(({ name }) => name)
    .filter((name) => !taken.has(nameKey(name)))
    .sort((a, b) => a.localeCompare(b))
}

/** The filter as a select value ("people:Mum"), and back. '' is no filter. */
export function nameFilterValue(filter: NameFilter | null): string {
  return filter ? `${filter.kind}:${filter.name}` : ''
}

export function parseNameFilterValue(value: string): NameFilter | null {
  const match = /^(people|places):(.+)$/s.exec(value)
  const name = match?.[2]?.trim()
  return match && name ? { kind: match[1] as NameKind, name } : null
}

/**
 * Adds a name to a list. The same names come back when the name is empty after cleaning, is already
 * there (ignoring case) or the list is full, so a rejected entry is not an edit.
 */
export function addName(list: ReadonlyArray<string> | undefined, name: string): string[] {
  const current = parseNames(list) ?? []
  const added = parseNames([name])?.[0]
  if (!added || current.length >= MAX_NAME_COUNT) return current
  return current.some((have) => nameKey(have) === nameKey(added)) ? current : [...current, added]
}

/** Takes a name out of a list, ignoring case. */
export function removeName(list: ReadonlyArray<string> | undefined, name: string): string[] {
  const gone = nameKey(name.trim())
  return (parseNames(list) ?? []).filter((have) => nameKey(have) !== gone)
}

/**
 * Merges one list of names edited in this tab with the copy another tab saved meanwhile: what the other
 * tab has, plus names this tab added, minus names this tab removed. Names compare by nameKey. Returns
 * the cleaned list (empty when nothing is left).
 */
export function mergeNameLists(
  base: ReadonlyArray<string> | undefined,
  draft: ReadonlyArray<string> | undefined,
  stored: ReadonlyArray<string> | undefined,
): string[] {
  const spellings = (list: ReadonlyArray<string> | undefined) => new Map((parseNames(list) ?? []).map((name) => [nameKey(name), name]))
  const before = spellings(base)
  const now = spellings(draft)
  const added = [...now].filter(([key]) => !before.has(key)).map(([, name]) => name)
  const kept = (parseNames(stored) ?? [])
    .filter((name) => before.has(nameKey(name)) ? now.has(nameKey(name)) : true)
    // This tab re-cased a name ("mum" to "Mum") and the other tab still has the old spelling: use the new one.
    .map((name) => {
      const key = nameKey(name)
      const wasEdited = before.has(key) && now.has(key) && before.get(key) !== now.get(key)
      return wasEdited && name === before.get(key) ? now.get(key)! : name
    })
  // If another tab already filled the day to the limit, an added name is cut by parseNames; that is rare and not worth more.
  return parseNames([...kept, ...added]) ?? []
}
