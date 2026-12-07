import type { Memoir } from './types.ts'
import { carriesSeal, parseMemoir } from './validation.ts'

/**
 * The storage path's view of a stored record (docs/19, 3.9).
 *
 * This is used only by `storage.ts`. It is deliberately not part of the shared `parseMemoir`, which also
 * feeds `.memoir` import and export, slides, the HTML export and `mergeLibrary`, where unknown data must
 * be dropped. Here the opposite holds: a save never drops anything it did not change, and a record this
 * build cannot judge is never shown.
 */

/**
 * Selects the form of this module. `false` is the step 2 form: there is no seal support, so a record that
 * carries a seal fails closed (S1). The seal-aware form belongs to the later feature batch.
 */
export const SEAL_AWARE: boolean = false

/**
 * The build id, written into every record this build edits and into the envelope as `w` (docs/19 3.8).
 * Vite defines `__MEMOIR_BUILD__` (git short sha, else the package version). Node tests have no define.
 */
export const BUILD: string = typeof __MEMOIR_BUILD__ === 'undefined' ? 'dev' : __MEMOIR_BUILD__

/** Every top-level field of `Memoir`. The record type makes the compiler reject a missing or extra key. */
const memoirFields: Record<keyof Memoir, true> = {
  id: true,
  createdAt: true,
  updatedAt: true,
  dayDate: true,
  feeling: true,
  sealedUntil: true,
  people: true,
  places: true,
  ownWords: true,
  title: true,
  summary: true,
  quote: true,
  tone: true,
  theme: true,
  notes: true,
  musicCue: true,
  accentColor: true,
  musicTrack: true,
  assets: true,
  sections: true,
  diagnostics: true,
}

export const KNOWN_MEMOIR_FIELDS: readonly string[] = Object.keys(memoirFields)

const assetFields = ['id', 'name', 'dataUrl', 'width', 'height', 'takenAt']
const sectionFields = ['id', 'assetId', 'caption', 'body']
const musicTrackFields = ['kind', 'name', 'dataUrl', 'url', 'provider']

/** What a build writes into `_w` on a record it edited. */
export type WriterStamp = { build: string; fields: string[] }

/** A memoir that was read from a stored record, with that record exactly as it was stored. */
export type StoredMemoir = { memoir: Memoir; raw: unknown }

export type DerivedFrom = 'edit' | 'replace'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

/**
 * Reads one stored record. Returns `null` when it cannot be shown as a memoir.
 *
 * Step 2 form: a record with a `sealed` or a top-level `sealedUntil` key was written by a later build.
 * This build has no seal support (its `parseMemoir` would drop the field and show the memoir), so the
 * record fails closed: it is unreadable and callers keep it verbatim. Otherwise the readable set is
 * exactly what `parseMemoir` accepts.
 */
export function readStoredRecord(raw: unknown): StoredMemoir | null {
  if (!SEAL_AWARE && carriesSeal(raw)) return null
  const memoir = parseMemoir(raw)
  return memoir ? { memoir, raw } : null
}

export function splitStoredRecords(records: readonly unknown[]): { items: StoredMemoir[]; unreadable: unknown[] } {
  const items: StoredMemoir[] = []
  const unreadable: unknown[] = []
  for (const record of records) {
    const item = readStoredRecord(record)
    if (item) items.push(item)
    else unreadable.push(record)
  }
  return { items, unreadable }
}

/** The ids of the unreadable records that carry a seal. Restores and imports must not add a plain copy of these. */
export function sealedRecordIds(unreadable: readonly unknown[]): Set<string> {
  const ids = new Set<string>()
  for (const record of unreadable) {
    if (isRecord(record) && carriesSeal(record) && typeof record.id === 'string') ids.add(record.id)
  }
  return ids
}

/** The id and title that may be shown for a record that could not be read. A sealed record shows neither title. */
export function describeUnreadableRecord(record: unknown): { id: string | null; title: string | null } {
  if (!isRecord(record)) return { id: null, title: null }
  return {
    id: typeof record.id === 'string' && record.id ? record.id : null,
    title: !carriesSeal(record) && typeof record.title === 'string' && record.title.trim() ? record.title : null,
  }
}

// ---------------------------------------------------------------------------------------------------
// Writing

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((entry, index) => sameValue(entry, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left).filter((key) => left[key] !== undefined)
    const other = Object.keys(right).filter((key) => right[key] !== undefined)
    return keys.length === other.length && keys.every((key) => has(right, key) && sameValue(left[key], right[key]))
  }
  return false
}

function hasRepeatedId(list: unknown): boolean {
  if (!Array.isArray(list)) return false
  const seen = new Set<unknown>()
  for (const entry of list) {
    const id = isRecord(entry) ? entry.id : undefined
    if (seen.has(id)) return true
    seen.add(id)
  }
  return false
}

type Merger = (field: string, edited: unknown, baseline: unknown, raw: unknown) => unknown

/**
 * One level of the pass-through rule. A known field takes the edited value only when it differs from the
 * baseline, is deleted when the edit cleared it, and otherwise stays exactly as it was stored. Keys this
 * build does not know are kept from the raw object.
 */
function mergeObject(
  edited: Record<string, unknown>,
  baseline: Record<string, unknown>,
  raw: Record<string, unknown>,
  known: readonly string[],
  merge?: Merger,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw }
  for (const field of known) {
    const value = edited[field]
    if (sameValue(value, baseline[field])) continue
    if (value === undefined) {
      delete out[field]
    } else {
      out[field] = merge ? merge(field, value, baseline[field], raw[field]) : value
    }
  }
  return out
}

/**
 * A list of entries that have an id (assets, sections). An entry is merged into its stored counterpart only
 * when it has the same identity as a baseline entry and `sameIdentity` says it is still that entry. A list
 * with a repeated id anywhere is written as is, because the pairing would be ambiguous.
 */
function mergeList(
  edited: unknown,
  baseline: unknown,
  raw: unknown,
  known: readonly string[],
  sameIdentity: (edited: Record<string, unknown>, baseline: Record<string, unknown>) => boolean,
  finish: (merged: Record<string, unknown>, edited: Record<string, unknown>) => Record<string, unknown> = (merged) => merged,
): unknown {
  if (!Array.isArray(edited) || !Array.isArray(baseline) || !Array.isArray(raw) || raw.length !== baseline.length) return edited
  if (hasRepeatedId(edited) || hasRepeatedId(baseline) || hasRepeatedId(raw)) return edited
  const baselineIndex = new Map<unknown, number>()
  baseline.forEach((entry, index) => {
    if (isRecord(entry)) baselineIndex.set(entry.id, index)
  })
  return edited.map((entry) => {
    if (!isRecord(entry)) return entry
    const index = baselineIndex.get(entry.id)
    const before = index === undefined ? undefined : baseline[index]
    const stored = index === undefined ? undefined : raw[index]
    if (!isRecord(before) || !isRecord(stored) || !sameIdentity(entry, before)) return entry
    return finish(mergeObject(entry, before, stored, known), entry)
  })
}

function mergeMemoirField(field: string, edited: unknown, baseline: unknown, raw: unknown): unknown {
  switch (field) {
    case 'assets':
      return mergeList(edited, baseline, raw, assetFields, (left, right) => left.dataUrl === right.dataUrl)
    case 'sections':
      // parseMemoir repairs an orphan assetId by position, so the repaired value is what was shown and
      // what must be stored: a stale raw id would be repaired against a different position next time.
      return mergeList(edited, baseline, raw, sectionFields, () => true, (merged, entry) => ({ ...merged, assetId: entry.assetId }))
    case 'musicTrack':
      if (isRecord(edited) && isRecord(baseline) && isRecord(raw)
        && edited.kind === baseline.kind && edited.url === baseline.url && edited.dataUrl === baseline.dataUrl) {
        return mergeObject(edited, baseline, raw, musicTrackFields)
      }
      return edited
    default:
      // `diagnostics` is replaced whole when it changed. When it did not, it never reaches this function.
      return edited
  }
}

/**
 * The stored form of an edited memoir `edited`, which was derived from the record `raw`; `baseline` is
 * what this build made of `raw` when it read it. Stamps the record with the writer.
 */
export function toStoredRecord(edited: Memoir, baseline: Memoir, raw: unknown): Record<string, unknown> {
  const stamp: WriterStamp = { build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] }
  if (!isRecord(raw)) return { ...edited, _w: stamp }
  const merged = mergeObject(
    edited as unknown as Record<string, unknown>,
    baseline as unknown as Record<string, unknown>,
    raw,
    KNOWN_MEMOIR_FIELDS,
    mergeMemoirField,
  )
  // Sections whose assetId was repaired against the old photos must be stored against the edited ones.
  if (!sameValue(edited.assets, baseline.assets) && sameValue(edited.sections, baseline.sections)) {
    merged.sections = mergeMemoirField('sections', edited.sections, baseline.sections, raw.sections)
  }
  return { ...merged, _w: stamp }
}

/**
 * Builds the array to store from the memoirs a transform returned. `items` are the memoirs read from the
 * stored records in the same transaction.
 *
 * - A memoir that is the very object read is untouched and is written as its raw record, byte for byte.
 * - In `'edit'` mode a memoir with the id of a read memoir is an edit of the first such one (each raw
 *   record is used once) and goes through the pass-through rule.
 * - In `'replace'` mode only identity pairs. Everything else, and every memoir with no raw, is written as is.
 * - Every record that is not carried untouched gets the writer stamp.
 */
export function toStoredRecords(next: readonly Memoir[], items: readonly StoredMemoir[], derivedFrom: DerivedFrom = 'edit'): unknown[] {
  const byIdentity = new Map<Memoir, StoredMemoir>()
  for (const item of items) byIdentity.set(item.memoir, item)

  const firstById = new Map<string, StoredMemoir>()
  for (const item of items) {
    if (!firstById.has(item.memoir.id)) firstById.set(item.memoir.id, item)
  }

  const claimed = new Set<StoredMemoir>()
  for (const memoir of next) {
    const item = byIdentity.get(memoir)
    if (item) claimed.add(item)
  }

  return next.map((memoir) => {
    const same = byIdentity.get(memoir)
    if (same) return same.raw

    const paired = firstById.get(memoir.id)
    if (paired && !claimed.has(paired) && derivedFrom === 'replace') {
      // A replacement that is the same memoir (a re-imported file) changes nothing, so the stored
      // record, with whatever a later build added to it, stays exactly as it was.
      if (sameValue(memoir, paired.memoir)) {
        claimed.add(paired)
        return paired.raw
      }
      return toStoredRecord(memoir, memoir, undefined)
    }
    if (paired && !claimed.has(paired)) {
      claimed.add(paired)
      return toStoredRecord(memoir, paired.memoir, paired.raw)
    }
    return toStoredRecord(memoir, memoir, undefined)
  })
}
