import { buildMemoirSlides, formatDayHeading, parseTrip, type MemoirSlide } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { formatFullDay, memoirDay, todayDay } from './day-date.ts'
import { feelingLabel, feelingOf, feelings } from './feeling.ts'
import { compareOldestFirst, countDays, isReadable, type BookSpec } from './month-book.ts'
import { collectNames, filterByName, nameKey, type NameCount } from './people-places.ts'
import type { Memoir } from './types.ts'

/**
 * Looking back: days gathered by a trip, a person, a place or a year. Nothing is stored for it but the trip's name on
 * each of its days, so a collection is always what the library holds now, and it is in every backup. A sealed memoir
 * is in no collection and no count.
 */

export type CollectionKind = 'trip' | 'people' | 'places' | 'year'
export type Collection = { kind: CollectionKind; name: string }
export const collectionKinds: readonly CollectionKind[] = ['trip', 'people', 'places', 'year']

export const COLLECTION_LABELS: Record<CollectionKind, string> = { trip: 'Trip', people: 'Person', places: 'Place', year: 'Year' }

type Tripped = Pick<Memoir, 'trip' | 'sealedUntil'>

/** The trip the day is on, or '' (always '' while it is sealed). */
export function tripOf(memoir: Tripped, today: string = todayDay()): string {
  return isSealed(memoir, today) ? '' : parseTrip(memoir.trip) ?? ''
}

/** The collection's memoirs, oldest day first. */
export function selectCollection(memoirs: ReadonlyArray<Memoir>, { kind, name }: Collection, today: string = todayDay()): Memoir[] {
  const open = memoirs.filter((memoir) => isReadable(memoir) && !isSealed(memoir, today))
  const wanted = nameKey(name.trim())
  const found = kind === 'year' ? open.filter((memoir) => memoirDay(memoir).startsWith(`${name}-`))
    : kind === 'trip' ? open.filter((memoir) => wanted !== '' && nameKey(tripOf(memoir, today)) === wanted)
      : wanted ? filterByName(open, { kind, name }, today) : []
  return found.sort(compareOldestFirst)
}

/** Every trip with the number of days on it, the latest first. The first spelling met (from the latest day) is the one shown. */
export function collectTrips(memoirs: ReadonlyArray<Memoir>, today: string = todayDay()): NameCount[] {
  const trips = new Map<string, { name: string; days: Set<string> }>()
  for (const memoir of [...memoirs].sort(compareOldestFirst).reverse()) {
    const name = tripOf(memoir, today)
    if (!name) continue
    const entry = trips.get(nameKey(name)) ?? { name, days: new Set<string>() }
    entry.days.add(memoirDay(memoir))
    trips.set(nameKey(name), entry)
  }
  return [...trips.values()].map(({ name, days }) => ({ name, days: days.size }))
}

/** Every year with an open memoir, the latest first. */
export function collectYears(memoirs: ReadonlyArray<Memoir>, today: string = todayDay()): NameCount[] {
  const years = new Map<string, Set<string>>()
  for (const memoir of memoirs) {
    const day = memoirDay(memoir)
    if (!day || isSealed(memoir, today)) continue
    years.set(day.slice(0, 4), (years.get(day.slice(0, 4)) ?? new Set()).add(day))
  }
  return [...years].map(([name, days]) => ({ name, days: days.size })).sort((a, b) => (a.name < b.name ? 1 : -1))
}

/** The name as the library writes it, for an address typed in another case. */
export function collectionTitle(memoirs: ReadonlyArray<Memoir>, { kind, name }: Collection, today: string = todayDay()): string {
  if (kind === 'year') return name
  const names = kind === 'trip' ? collectTrips(memoirs, today) : collectNames(memoirs, today)[kind]
  return names.find((entry) => nameKey(entry.name) === nameKey(name.trim()))?.name ?? name
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** "5 days · 23 photos · 12 May 2026 to 19 May 2026" */
export function describeCollection(selected: ReadonlyArray<Memoir>): string {
  const first = selected[0] && memoirDay(selected[0])
  const last = selected.length ? memoirDay(selected[selected.length - 1]!) : ''
  const photos = selected.reduce((sum, { assets }) => sum + assets.length, 0)
  const span = !first ? '' : first === last ? formatFullDay(first) : `${formatFullDay(first)} to ${formatFullDay(last)}`
  return [plural(countDays(selected), 'day'), plural(photos, 'photo'), span].filter(Boolean).join(' · ')
}

export type CollectionFigures = {
  people: NameCount[]
  places: NameCount[]
  trips: NameCount[]
  /** "Good, 4 days" for each feeling that was chosen, the best first. */
  feelings: string[]
}

const MOST = 8

/** Who, where, which trips and how it felt, over the collection's days. The collection's own name is left out. */
export function collectionFigures(selected: ReadonlyArray<Memoir>, collection: Collection, today: string = todayDay()): CollectionFigures {
  const names = collectNames(selected, today)
  const others = (list: NameCount[], kind: CollectionKind) =>
    list.filter((entry) => kind !== collection.kind || nameKey(entry.name) !== nameKey(collection.name.trim())).slice(0, MOST)
  return {
    people: others(names.people, 'people'),
    places: others(names.places, 'places'),
    trips: others(collectTrips(selected, today), 'trip'),
    feelings: feelings.flatMap((feeling) => {
      const days = countDays(selected.filter((memoir) => feelingOf(memoir, today) === feeling))
      return days ? [`${feelingLabel(feeling)}, ${plural(days, 'day')}`] : []
    }),
  }
}

export function collectionBook(title: string, selected: ReadonlyArray<Memoir>): BookSpec {
  const slug = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return { title, fileName: `memoir-${slug || 'book'}.html`, memoirs: selected }
}

/** A long year still ends: past this many photos, each day shows only its first. */
const MAX_SLIDES = 120

/**
 * The slideshow of a collection. A trip plays every photo; the others show one photo for each day. Either way the first
 * photo of a day says which day it is.
 */
export function collectionSlides(selected: ReadonlyArray<Memoir>, kind: CollectionKind): MemoirSlide[] {
  const photos = selected.reduce((sum, { sections }) => sum + sections.length, 0)
  const every = kind === 'trip' && photos <= MAX_SLIDES
  return selected.flatMap((memoir) => {
    const day = formatDayHeading(memoirDay(memoir))
    const [first, ...rest] = buildMemoirSlides(memoir)
    if (!first) return []
    const name = every ? first.rawCaption : memoir.title
    const opening = { ...first, id: `${memoir.id}:${first.id}`, rawCaption: [day, name.trim()].filter(Boolean).join(' · '), rawBody: every ? first.rawBody : memoir.summary }
    return [opening, ...(every ? rest.map((slide) => ({ ...slide, id: `${memoir.id}:${slide.id}` })) : [])]
  })
}

/* ---------- making and changing a trip ---------- */

export type TripChange = {
  /** The trip as it was, or null for a new one. */
  from: string | null
  /** Its name now, or null to end the trip. Its days stay in the library. */
  name: string | null
  /** The memoirs on it. */
  memoirIds: ReadonlySet<string>
}

/**
 * Who changes, and to what: the chosen days get the name, days taken off lose it. A sealed day on the trip is not shown to
 * the person, so it is not theirs to choose here: it follows the trip's new name, and otherwise stays as it is.
 */
export function tripUpdates(memoirs: ReadonlyArray<Memoir>, { from, name, memoirIds }: TripChange, today: string = todayDay()): Map<string, string> {
  const updates = new Map<string, string>()
  const before = from === null ? null : nameKey(from)
  for (const memoir of memoirs) {
    const now = parseTrip(memoir.trip) ?? ''
    const wasOn = before !== null && nameKey(now) === before
    const next = isSealed(memoir, today) ? (wasOn && name !== null ? name : now)
      : name !== null && memoirIds.has(memoir.id) ? name
        : wasOn ? '' : now
    if (next !== now) updates.set(memoir.id, next)
  }
  return updates
}
