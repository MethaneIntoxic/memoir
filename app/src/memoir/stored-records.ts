import { normalizeDay, todayDay } from '../../../packages/memoir-core/index.mjs'
import { sealedLine } from './capsule.ts'
import { mergeNameLists, nameKey, parseNames } from './people-places.ts'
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
 * carries a seal fails closed (S1). `true` is the feature batch form (docs/19 3.9 S2 and 3.10): a memoir
 * with a seal is stored as a sealed envelope that no shipped build can show, and read back unwrapped.
 * The step 2 form stays reachable through the `sealAware` argument of the functions below, so a test can
 * stand in for an older build.
 */
export const SEAL_AWARE: boolean = true

/**
 * The reserved id of the notice memoir that a later release leaves in the old record for older builds
 * (docs/19 3.6). A restore or a `.memoir` import never adds it to the library.
 */
export const NOTICE_MEMOIR_ID = 'memoir.reserved.update-notice'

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
  capsuleOpenedOn: true,
  people: true,
  places: true,
  ownWords: true,
  trip: true,
  title: true,
  summary: true,
  quote: true,
  tone: true,
  theme: true,
  notes: true,
  musicCue: true,
  accentColor: true,
  musicTrack: true,
  voiceNote: true,
  assets: true,
  sections: true,
  diagnostics: true,
}

export const KNOWN_MEMOIR_FIELDS: readonly string[] = Object.keys(memoirFields)

const assetFields = ['id', 'name', 'dataUrl', 'width', 'height', 'takenAt']
const sectionFields = ['id', 'assetId', 'caption', 'body']
const musicTrackFields = ['kind', 'name', 'dataUrl', 'url', 'provider']
const voiceNoteFields = ['dataUrl', 'seconds', 'recordedAt']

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

/** The stored envelope of a sealed memoir (docs/19 3.10). `memoir` is the complete memoir as it is stored unsealed. */
export type SealedEnvelope = {
  id: string
  createdAt: string
  updatedAt: string
  sealedUntil: string
  sealed: { v: 1; memoir: Record<string, unknown> }
}

/** True for a record that has the envelope's `sealed` key, whether or not it is a valid envelope. */
export function hasSealedKey(raw: unknown): raw is Record<string, unknown> {
  return isRecord(raw) && has(raw, 'sealed')
}

/**
 * The memoir inside a valid envelope, or null. Valid means (3.10): `sealed.v === 1`, the inner memoir
 * parses, and its id, createdAt, updatedAt and sealedUntil equal the top-level ones. An outer record that
 * would parse as a memoir by itself is refused too, because an older build would show it.
 */
function readEnvelope(raw: Record<string, unknown>): Memoir | null {
  const sealed = raw.sealed
  if (!isRecord(sealed) || sealed.v !== 1 || !isRecord(sealed.memoir)) return null
  const memoir = parseMemoir(sealed.memoir)
  if (!memoir) return null
  if (
    memoir.id !== raw.id
    || memoir.createdAt !== raw.createdAt
    || memoir.updatedAt !== raw.updatedAt
    || memoir.sealedUntil === undefined
    || memoir.sealedUntil !== raw.sealedUntil
  ) {
    return null
  }
  return parseMemoir(raw) === null ? memoir : null
}

/** The record as the old format stores it unsealed: the inside of a valid envelope, else the record itself. */
export function unwrapStoredRecord(raw: unknown): unknown {
  return hasSealedKey(raw) && readEnvelope(raw) ? (raw.sealed as { memoir: unknown }).memoir : raw
}

/**
 * Reads one stored record. Returns `null` when it cannot be shown as a memoir.
 *
 * Seal-aware form (docs/19 3.9 and 3.10):
 * - A `sealed` key means a sealed envelope. It is read only when it validates; anything else is
 *   unreadable and callers keep it verbatim. The memoir returned is the unwrapped one.
 * - A top-level `sealedUntil` on a plain record is read normally (it is upgraded on the next write), unless
 *   the value is not a day this build can interpret. A seal written by a newer build fails closed.
 * - Otherwise the readable set is exactly what `parseMemoir` accepts.
 *
 * Step 2 form (`sealAware` false): a record with a `sealed` or a top-level `sealedUntil` key was written by
 * a later build. This build has no seal support (its `parseMemoir` would drop the field and show the
 * memoir), so the record fails closed.
 */
export function readStoredRecord(raw: unknown, sealAware: boolean = SEAL_AWARE): StoredMemoir | null {
  if (!sealAware) {
    if (carriesSeal(raw)) return null
    const memoir = parseMemoir(raw)
    return memoir ? { memoir, raw } : null
  }
  if (isRecord(raw)) {
    if (has(raw, 'sealed')) {
      const memoir = readEnvelope(raw)
      return memoir ? { memoir, raw } : null
    }
    if (has(raw, 'sealedUntil') && normalizeDay(raw.sealedUntil) === null) return null
  }
  const memoir = parseMemoir(raw)
  return memoir ? { memoir, raw } : null
}

export function splitStoredRecords(
  records: readonly unknown[],
  sealAware: boolean = SEAL_AWARE,
): { items: StoredMemoir[]; unreadable: unknown[] } {
  const items: StoredMemoir[] = []
  const unreadable: unknown[] = []
  for (const record of records) {
    const item = readStoredRecord(record, sealAware)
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

/**
 * The id and title that may be shown for a record that could not be read. A record that carries a seal
 * never shows its title: in the seal-aware form it is named by its seal while the day is still ahead.
 */
export function describeUnreadableRecord(
  record: unknown,
  sealAware: boolean = SEAL_AWARE,
  today: string = todayDay(),
): { id: string | null; title: string | null } {
  if (!isRecord(record)) return { id: null, title: null }
  const sealed = carriesSeal(record)
  return {
    id: typeof record.id === 'string' && record.id ? record.id : null,
    title: sealed
      ? (sealAware ? sealedLine(record as { sealedUntil?: string }, today) || null : null)
      : typeof record.title === 'string' && record.title.trim() ? record.title : null,
  }
}

// ---------------------------------------------------------------------------------------------------
// Writing

/** Deep equality as the pass-through compares values (a key that is undefined does not count). */
export function sameValue(left: unknown, right: unknown): boolean {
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
    case 'voiceNote':
      // A new recording is a new note: nothing of the old one carries over.
      return isRecord(edited) && isRecord(baseline) && isRecord(raw) && edited.dataUrl === baseline.dataUrl
        ? mergeObject(edited, baseline, raw, voiceNoteFields)
        : edited
    default:
      // `diagnostics` is replaced whole when it changed. When it did not, it never reaches this function.
      return edited
  }
}

/**
 * What a list of names becomes when this edit changes it (docs/19 3.9). The visible names are merged with
 * `mergeNameLists`. Entries the reader dropped (past the cap, not text) are appended verbatim, so hidden
 * names survive, and a name whose text was cut keeps its full stored text for as long as it stays.
 */
function storedNames(edited: unknown, baseline: unknown, raw: unknown): unknown[] {
  const names = (value: unknown) => (Array.isArray(value) ? (value as string[]) : undefined)
  const shown = parseNames(raw) ?? []
  const visible = mergeNameLists(names(baseline), names(edited), shown)
  if (!Array.isArray(raw)) return visible

  const shownKeys = new Set(shown.map(nameKey))
  const hidden: unknown[] = []
  const uncut = new Map<string, string>()
  for (const entry of raw) {
    const cleaned = typeof entry === 'string' ? parseNames([entry])?.[0] : undefined
    if (typeof entry !== 'string' || cleaned === undefined || !shownKeys.has(nameKey(cleaned))) {
      hidden.push(entry)
      continue
    }
    const full = entry.normalize('NFC').replace(/\s+/g, ' ').trim()
    if (full !== cleaned && !uncut.has(nameKey(cleaned))) uncut.set(nameKey(cleaned), full)
  }
  const restored = visible.map((name) => {
    const full = uncut.get(nameKey(name))
    return full !== undefined && parseNames([full])?.[0] === name ? full : name
  })
  return [...restored, ...hidden]
}

/**
 * Wraps a record, as the old format stores it unsealed, in the sealed envelope (docs/19 3.10), or returns
 * null when it holds no valid seal or the envelope would not validate. `outer` is the envelope it replaces,
 * so keys a later build added around the memoir are kept.
 */
function wrapSealed(body: Record<string, unknown>, outer?: Record<string, unknown>): Record<string, unknown> | null {
  const until = normalizeDay(body.sealedUntil)
  if (!until) return null
  const inner = outer && isRecord(outer.sealed) ? outer.sealed : {}
  const envelope = {
    ...(outer ?? {}),
    id: body.id,
    createdAt: body.createdAt,
    updatedAt: body.updatedAt,
    sealedUntil: until,
    sealed: { ...inner, v: 1, memoir: body },
  }
  return readEnvelope(envelope) ? envelope : null
}

/**
 * `body` (a record as the old format stores it unsealed) wrapped in the sealed envelope, or null when it has
 * no valid seal. `outer` is an earlier envelope of the same memoir whose extra keys are kept. For callers
 * that must put a library body back into the old layout (docs/19 3.10).
 */
export function wrapStoredBody(body: Record<string, unknown>, outer?: Record<string, unknown>): Record<string, unknown> | null {
  return wrapSealed(body, outer)
}

/**
 * A memoir whose seal day has come is written plain when it is edited (docs/19 3.10): the day moves from
 * `sealedUntil` to `capsuleOpenedOn`, so older builds, which cannot show an envelope, show it again and a
 * backup that holds it needs no manifest version 2. A seal in the future is left alone. Only an edit or
 * save of that memoir settles it, never a write that merely carries the record: a clock that is wrong must
 * not open a capsule for good. Changes `body` and returns it.
 */
function settleSeal(body: Record<string, unknown>, today: string): Record<string, unknown> {
  const until = normalizeDay(body.sealedUntil)
  if (until === null || until > today) return body
  delete body.sealedUntil
  body.capsuleOpenedOn = normalizeDay(body.capsuleOpenedOn) ?? until
  return body
}

/**
 * The record to write for a memoir body (the old format, unsealed). A seal that is still ahead makes it an
 * envelope; no seal, or one whose day has come, makes it plain, which is how unsealing and opening write.
 * A seal this build cannot read is never written.
 */
function finishRecord(body: Record<string, unknown>, raw: unknown, sealAware: boolean, today: string): Record<string, unknown> {
  if (!sealAware) return body
  if (has(body, 'sealedUntil') && normalizeDay(body.sealedUntil) === null) delete body.sealedUntil
  settleSeal(body, today)
  if (normalizeDay(body.sealedUntil) === null) return body
  const envelope = wrapSealed(body, hasSealedKey(raw) ? raw : undefined)
  if (envelope) return envelope
  // The body is not a readable memoir, so no build would show it either way. A readable one must never be written plain.
  if (parseMemoir(body)) throw new Error('A sealed memoir could not be prepared for storage.')
  return body
}

/**
 * A record that is carried untouched is written back exactly as it was, an envelope included, whatever
 * the day. The one change: a plain record with a valid `sealedUntil` (written before the envelope existed)
 * becomes an envelope with unchanged content, so no plain seal date survives a write.
 */
function carryRecord(raw: unknown, sealAware: boolean): unknown {
  if (!sealAware || !isRecord(raw) || has(raw, 'sealed') || normalizeDay(raw.sealedUntil) === null) return raw
  return wrapSealed({ ...raw }) ?? raw
}

/**
 * The stored form of an edited memoir `edited`, which was derived from the record `raw`; `baseline` is
 * what this build made of `raw` when it read it. Stamps the record with the writer. For a sealed envelope
 * the pass-through runs inside `sealed.memoir`, and the result is an envelope again while the edited
 * memoir has a valid seal; a memoir whose seal was cleared is written plain.
 */
export function toStoredRecord(
  edited: Memoir,
  baseline: Memoir,
  raw: unknown,
  sealAware: boolean = SEAL_AWARE,
  today: string = todayDay(),
): Record<string, unknown> {
  const stamp: WriterStamp = { build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] }
  const stored = sealAware ? unwrapStoredRecord(raw) : raw
  if (!isRecord(stored)) return finishRecord({ ...edited, _w: stamp }, undefined, sealAware, today)
  const merged = mergeObject(
    edited as unknown as Record<string, unknown>,
    baseline as unknown as Record<string, unknown>,
    stored,
    KNOWN_MEMOIR_FIELDS,
    mergeMemoirField,
  )
  // Sections whose assetId was repaired against the old photos must be stored against the edited ones.
  if (!sameValue(edited.assets, baseline.assets) && sameValue(edited.sections, baseline.sections)) {
    merged.sections = mergeMemoirField('sections', edited.sections, baseline.sections, stored.sections)
  }
  // Names are lists: they merge, and what the reader hid stays.
  for (const kind of ['people', 'places'] as const) {
    if (sameValue(edited[kind], baseline[kind])) continue
    const names = storedNames(edited[kind], baseline[kind], stored[kind])
    if (names.length) merged[kind] = names
    else delete merged[kind]
  }
  return finishRecord({ ...merged, _w: stamp }, raw, sealAware, today)
}

/**
 * Builds the array to store from the memoirs a transform returned. `items` are the memoirs read from the
 * stored records in the same transaction.
 *
 * - A memoir that is the very object read is untouched and is written as its raw record, byte for byte
 *   (a plain record with a valid seal is upgraded to the envelope, its content unchanged).
 * - In `'edit'` mode a memoir with the id of a read memoir is an edit of the first such one (each raw
 *   record is used once) and goes through the pass-through rule.
 * - In `'replace'` mode only identity pairs. Everything else, and every memoir with no raw, is written as is.
 * - Every record that is not carried untouched gets the writer stamp.
 * - A memoir with a valid seal is always written as an envelope, one without a seal always plain.
 */
export function toStoredRecords(
  next: readonly Memoir[],
  items: readonly StoredMemoir[],
  derivedFrom: DerivedFrom = 'edit',
  sealAware: boolean = SEAL_AWARE,
  today: string = todayDay(),
): unknown[] {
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

  // Only an edit or a save settles a capsule whose day has come. A replacement (a restore, a re-import)
  // writes the seal as it came, so a clock that is wrong cannot open a capsule by restoring it.
  const settleOn = derivedFrom === 'edit' ? today : ''
  return next.map((memoir) => {
    const same = byIdentity.get(memoir)
    if (same) return carryRecord(same.raw, sealAware)

    const paired = firstById.get(memoir.id)
    if (paired && !claimed.has(paired) && derivedFrom === 'replace') {
      // A replacement that is the same memoir (a re-imported file) changes nothing, so the stored
      // record, with whatever a later build added to it, stays exactly as it was.
      if (sameValue(memoir, paired.memoir)) {
        claimed.add(paired)
        return carryRecord(paired.raw, sealAware)
      }
      return toStoredRecord(memoir, memoir, undefined, sealAware, settleOn)
    }
    if (paired && !claimed.has(paired)) {
      claimed.add(paired)
      return toStoredRecord(memoir, paired.memoir, paired.raw, sealAware, settleOn)
    }
    return toStoredRecord(memoir, memoir, undefined, sealAware, settleOn)
  })
}

/**
 * The stored form of memoirs that are not read from anywhere (a fresh library, test fixtures): sealed ones
 * become envelopes. Nothing is stamped. A memoir that cannot be wrapped is returned as it is.
 */
export function toStorableMemoirs(memoirs: readonly Memoir[], sealAware: boolean = SEAL_AWARE): unknown[] {
  return memoirs.map((memoir) => (sealAware ? wrapSealed({ ...memoir }) ?? memoir : memoir))
}

/**
 * `source` written back without a transform (a fallback copied into the library): every readable record goes
 * through the same carry rule as an untouched record in any other write, unreadable ones stay verbatim.
 */
export function carryStoredItems(
  source: readonly unknown[],
  items: readonly StoredMemoir[],
  sealAware: boolean = SEAL_AWARE,
): unknown[] {
  const readable = new Set(items.map(({ raw }) => raw))
  return source.map((record) => (readable.has(record) ? carryRecord(record, sealAware) : record))
}
