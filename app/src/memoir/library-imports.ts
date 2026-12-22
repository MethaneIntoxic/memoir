import { buildSentinel, CLIENT_TIMEOUT_MS, ClientTimeoutError, isSentinel, withClient } from './library-clear.ts'
import { approxBytes, fingerprintOldRecord, memoirKey, sameRaw, uuidFromHash, withId } from './library-migrate.ts'
import { createLibrary, footprint, IMPORTS_KEY, NOTICES_KEY, nextStats, SALVAGE_INDEX_KEY, SCRUB_KEY } from './library-ops.ts'
import type { SalvageInput } from './library-ops.ts'
import { isLeaseError, LibraryLeaseBusyError, selectExclusion, withExclusion } from './library-lease.ts'
import type { LeaseControl } from './library-lease.ts'
import {
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  idbRequest,
  idbTransactionDone,
  isLibraryPendingClearMarker,
  isOlderThanClear,
  LIBRARY_META_KEY,
  LIBRARY_PENDING_CLEAR_KEY,
  libraryGate,
  LibraryClearPendingError,
  LibraryCodecError,
  LibraryOpenError,
  MIGRATION_KEY,
  memoirFromRecord,
  recordFromEdit,
  recordFromStored,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type {
  AssetRecord,
  BuiltRecord,
  ImportsState,
  LibraryGate,
  LibraryHandle,
  LibraryMeta,
  LibraryStore,
  LibraryStoreName,
  LockRequester,
  MemoirRecord,
  Notice,
  SourceFingerprint,
} from './library-store.ts'
import { canonicalJson, salvageKey, sha256Hex } from './salvage-key.ts'
import { isOldPendingClearMarker, OLD_LAYOUT, storedRecords } from './storage.ts'
import {
  describeUnreadableRecord,
  KNOWN_MEMOIR_FIELDS,
  NOTICE_MEMOIR_ID,
  readStoredRecord,
  sameValue,
  unwrapStoredRecord,
} from './stored-records.ts'
import type { Memoir } from './types.ts'
import { parseMemoir } from './validation.ts'

/**
 * Phase 4b of docs/19 (storage that grows), 3.6 and 3.7: retire the old live record, collect what older builds write
 * after that (the inbox), and import it into `memoir.library` by the rules of 3.6.
 *
 *   retire     one transaction in `memoir.client` (copy the live record to `pre-v4` or a fresh inbox key, and put the
 *              sentinel), then one in `memoir.library` (`sentinelAt`, the state of `pre-v4`). Two databases cannot
 *              share a transaction, so the order is the contract: the live value is never without a copy, and a
 *              crash between the two is repaired from what is present (`sentinelAt` is the sentinel's own `v4.at`).
 *   inbox      `memoir.archive.inbox.<uuid>`: append-only, a key is never overwritten. Pending is what is present.
 *   import     per memoir, in batches, each batch one transaction, idempotent. `mergeLibrary` is not used: it throws
 *              on one bad record. The rules are 3.6 "Import rules", with the P1a pass-through (3.9) for a newer copy.
 *   N1         deletions are never inferred; an id missing from a snapshot of the old library's lineage becomes a
 *              candidate of the notice `old-removed`, never a deletion.
 *
 * **One lock.** `run`, `scrub` and the answers take the Web Lock `memoir.archive` once and everything inside is
 * lock-free (the lock is not reentrant, 3.1). `onCommitted` is the seam of the migration (4a): it runs under the
 * migration's lock, so it never takes it.
 *
 * Nothing awaits `crypto.subtle` inside a transaction: every hash a transaction needs is made first, from a read, and the
 * write transaction checks that what the plan was made from has not moved (`Replan`).
 */

// ---------------------------------------------------------------------------------------------------
// Public types

export type ImportsSkipReason =
  | 'newer-format'
  | 'unreadable-meta'
  /** No library record, or one that is not authoritative: the old record is still the library (4a). */
  | 'not-authoritative'
  | 'clear-pending'
  /** An older build's Delete all waits for its replay: retiring now would put a sentinel where it is about to wipe. */
  | 'old-clear-pending'
  /** An authoritative library that was migrated has no `imports` record: damage, never `preV4: 'none'` (4a). */
  | 'damaged'
  | 'unavailable'
  /** Another run holds the lease, or took it over from this one (4c, no Web Locks): nothing more is written; the next launch or focus tries again. */
  | 'superseded'
  /**
   * An older build wrote (or its Delete all wiped) the live record in the middle of a run, so the sentinel the run saw is gone.
   * No Delete all is pending: the operation stopped before writing on the old layout, and the next run collects the new record.
   * It means "try again" (4c review).
   */
  | 'sentinel-changed'
  /**
   * A Delete all has finished since this operation looked (a fresh sentinel is in the old record, or `clearedAt` moved): no Delete all
   * is pending, and the operation wrote nothing that the person had cleared. It means "try again": the next run finds the library as the
   * Delete all left it. Not `clear-pending`, which is a Delete all that has begun and not finished (the "Delete all not finished" screen).
   */
  | 'cleared-meanwhile'

/**
 * An answer to a notice that the imports did not give: the operation was `skipped` for `reason` (anything but `no-notice`, which is
 * "already answered"). Nothing was changed. The facade throws this so the person is told, in words that fit the reason
 * (`describeNoticeRefusal`), instead of a button that does nothing.
 */
export class ImportsAnswerSkippedError extends Error {
  readonly reason: ImportsSkipReason

  constructor(reason: ImportsSkipReason) {
    super(`The answer was not given: ${reason}.`)
    this.name = 'ImportsAnswerSkippedError'
    this.reason = reason
  }
}

export type ImportTotals = {
  added: number
  updated: number
  /** Memoirs the library already had (not older than the copy, or a match of a renamed id). */
  unchanged: number
  /** Memoirs a tombstone keeps out. */
  deleted: number
  /** Copies added under a fresh id (a renamed id with no match, a copy the library cannot take). */
  renamed: number
  /** The edited notice memoir, imported as a new memoir. */
  noticeCopies: number
  /** Memoirs held by the watermark (3.6, `old-held`). */
  held: number
  /** Values kept verbatim in salvage. */
  salvaged: number
}

export type RetireResult =
  /** The live record was a snapshot: copied and replaced by the sentinel. */
  | 'collected'
  /** There was no live record: the sentinel was installed. */
  | 'sentinel-installed'
  /** The live record is a sentinel and `sentinelAt` was there. */
  | 'already'
  /** The live record is a sentinel and `sentinelAt` was missing: it was set from the sentinel. */
  | 'repaired'
  /** No live record and a sentinel was written before: an older build's Delete all (3.11 raises that notice, not this). */
  | 'gone'
  /** The live record kept changing under the retire; the next run takes it. */
  | 'busy'

/** What `onCommitted` tells the migration: it finished, or it stopped (the retire is then still owed, and 4b's own run finishes it). */
export type ImportsHookOutcome = { result: 'done' } | { result: 'skipped'; reason: ImportsSkipReason }

export type ImportsOutcome =
  | { result: 'skipped'; reason: ImportsSkipReason }
  | {
      result: 'done'
      /** What the first look at the live record did. */
      retire: RetireResult
      /** Snapshots imported (`pre-v4` and inbox keys). */
      snapshots: number
      /** The localStorage fallback keys that were collected. */
      localCollected: number
      totals: ImportTotals
    }

export type ScrubOutcome =
  | { result: 'skipped'; reason: ImportsSkipReason }
  | { result: 'done'; ids: string[]; preV4: boolean; held: number; salvage: number }

export type AnswerOutcome =
  | { result: 'skipped'; reason: ImportsSkipReason | 'no-notice' }
  | { result: 'done'; count: number; skipped: number }

export type ContentCheckProblem = { check: 'a' | 'b' | 'b2'; detail: string }
export type ContentCheckOutcome =
  | { result: 'skipped'; reason: ImportsSkipReason }
  | { result: 'done'; ok: boolean; problems: ContentCheckProblem[] }

export type LibraryImportsOptions = {
  store: LibraryStore
  /**
   * `navigator.locks` or a stand-in. Default: the global one; **when there is none every public operation takes the lease**
   * (4c, 3.5). `null` says the caller excludes others already (`onCommitted` always does): no lock and no lease.
   */
  locks?: LockRequester | null
  /** Only with no lock manager: the lease to use (default the page's, `libraryLeaseFor(store)`, which the migration shares); `null` for none. */
  lease?: LeaseControl | null
  /** Where `memoir.client` is. Default: the global `indexedDB`, when there is one. */
  indexedDB?: IDBFactory | null
  /** For the inbox range and the asset range. Default: the global one. */
  IDBKeyRange?: typeof IDBKeyRange
  /** The localStorage with the fallback keys and the markers; `null` for none. Default: `window.localStorage`, when it can be reached. */
  localStorage?: Storage | null
  now?: () => Date
  today?: () => string
  build?: string
  /** About 25 memoirs a transaction (3.5 step 3); a test makes it small to see batches. */
  batchMemoirs?: number
  batchBytes?: number
  /** How long an open of `memoir.client` is waited for (the lock is held meanwhile). Default `CLIENT_TIMEOUT_MS`. */
  clientTimeoutMs?: number
  /**
   * Called inside every transaction of this module that writes `memoir.library` (the salvage writes and `answerOldRemoved`'s
   * removals pass it to the 3c library as `inTransaction`); throw to abort. Default: with no Web Locks, the lease's fence
   * (4c: reads `meta['lease']` in that transaction, throws unless it is this run's, and renews it); otherwise none. A lease
   * error ends the call as `skipped: 'superseded'`.
   */
  fence?: (tx: IDBTransaction, step: 'retire' | 'import' | 'scrub' | 'answer') => Promise<void> | void
  /**
   * For tests only (the migration fuzz): called with the id and the new `updatedAt` of a memoir for every replace the imports write (a
   * newer version that merges into the library's record, 3.6), inside the write transaction, just before it commits (a commit that is
   * then cut leaves the old record, which has another `updatedAt`). Nothing else calls it.
   */
  onReplace?: (id: string, updatedAt: string) => void
}

export type LibraryImports = {
  /**
   * Everything 3.6 "Every run" lists, once, under the library lock: finish what is pending (`pre-v4`, then each inbox key),
   * peek at the live record and collect it, collect the localStorage keys, and import what that produced. Safe to repeat
   * and to cut anywhere: pending is what is present.
   */
  run(options?: { signal?: AbortSignal }): Promise<ImportsOutcome>
  /**
   * The seam of the migration (`onCommitted`): the first look at the live record (retire it, or install the sentinel).
   * Runs under the migration's lock, so it never takes the lock. It imports nothing: `run` does, at launch.
   */
  onCommitted(): Promise<ImportsHookOutcome>
  /** The idle task of 3.6 "Privacy of deleted memoirs". Not called by `run`. */
  scrub(options?: { signal?: AbortSignal }): Promise<ScrubOutcome>
  /** The answer to the notice `old-held`: `add` imports what was held, `remove` drops it. */
  answerOldHeld(answer: 'add' | 'remove', options?: { signal?: AbortSignal }): Promise<AnswerOutcome>
  /** The answer to the notice `old-removed`: `remove` tombstones exactly the listed ids, `keep` remembers not to ask again. */
  answerOldRemoved(answer: 'keep' | 'remove', options?: { signal?: AbortSignal }): Promise<AnswerOutcome>
  /** Release C's checks (a), (b) and (b2) of 3.6. (c) and (d) need the backup times and the clock: C's. */
  contentCheck(options?: { signal?: AbortSignal }): Promise<ContentCheckOutcome>
}

// ---------------------------------------------------------------------------------------------------
// Tunables and names

const BATCH_MEMOIRS = 25
const BATCH_BYTES = 24 * 1024 * 1024
/** The top-level fields the step 1 build knows: the only ones a record without a writer stamp can have meant to clear (3.6). */
export const STEP1_FIELDS: readonly string[] = [
  'id', 'createdAt', 'updatedAt', 'dayDate', 'title', 'summary', 'quote', 'tone', 'theme', 'notes', 'musicCue',
  'accentColor', 'musicTrack', 'assets', 'sections', 'diagnostics',
]
const LIVE = OLD_LAYOUT.recordKey
const PRE_V4 = OLD_LAYOUT.preV4Key
const INBOX = OLD_LAYOUT.inboxPrefix
/** Rounds of "collect, then import" in one run: an old tab that writes without pause cannot keep one run busy for ever. */
const MAX_ROUNDS = 8

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** Newer wins; an unreadable time falls back to the text. */
function after(left: string, right: string): boolean {
  const a = Date.parse(left)
  const b = Date.parse(right)
  return Number.isNaN(a) || Number.isNaN(b) ? left > right : a > b
}

function sameTime(left: string, right: string): boolean {
  const a = Date.parse(left)
  const b = Date.parse(right)
  return Number.isNaN(a) || Number.isNaN(b) ? left === right : a === b
}

/** Thrown inside a transaction to stop the run without an error: the state is not what this run expects. */
class ImportsStop extends Error {
  readonly reason: ImportsSkipReason

  constructor(reason: ImportsSkipReason) {
    super(`The imports stopped: ${reason}.`)
    this.name = 'ImportsStop'
    this.reason = reason
  }
}

/** The state a plan was made from has moved (another writer got in): plan again. */
class Replan extends Error {
  constructor() {
    super('The library changed under the plan.')
    this.name = 'Replan'
  }
}

/** A value that is a normal `imports` record, with the defaults of the lists an older record may lack. */
function importsOf(value: unknown): ImportsState | null {
  if (!isRecord(value) || typeof value.preV4 !== 'string' || !isRecord(value.source)) return null
  return {
    ...(value as unknown as ImportsState),
    seen: isRecord(value.seen) ? (value.seen as ImportsState['seen']) : {},
    renamed: Array.isArray(value.renamed) ? (value.renamed as ImportsState['renamed']) : [],
    held: Array.isArray(value.held) ? (value.held as ImportsState['held']) : [],
    scrub: strings(value.scrub),
  }
}

function noticesOf(value: unknown): Notice[] {
  return Array.isArray(value) ? value.filter((entry): entry is Notice => isRecord(entry) && typeof entry.kind === 'string') : []
}

function sameFingerprint(left: SourceFingerprint, right: SourceFingerprint): boolean {
  return left.updatedAt === right.updatedAt && left.count === right.count && left.unreadable === right.unreadable && left.ids === right.ids
}

/** The writer stamp `_w.fields` of a body, or null when the record has none (a build without P1a, 3.9). */
function stampOf(body: unknown): string[] | null {
  if (!isRecord(body) || !isRecord(body._w) || !Array.isArray(body._w.fields)) return null
  return strings(body._w.fields)
}

/** The `v4.at` of a sentinel: what `sentinelAt` is set to, so that a crash between the two databases is repaired exactly. */
function sentinelTime(sentinel: unknown): string | null {
  return isRecord(sentinel) && isRecord(sentinel.v4) && typeof sentinel.v4.at === 'string' ? sentinel.v4.at : null
}

/** What `imports.declined` holds for a Keep: the id and the version of the library's copy that was kept. */
function declinedKey(id: string, updatedAt: string): string {
  return `${id}@${updatedAt}`
}

/** What a localStorage fallback value calls its revision, as `storage.ts` does (`localFallbackRevision`). */
function fallbackRevisionOf(value: unknown): string | undefined {
  if (!isRecord(value) || value.version !== 2) return undefined
  if (typeof value.fallbackRevision === 'string') return value.fallbackRevision
  return typeof value.updatedAt === 'string' ? `local-v2:${value.updatedAt}` : undefined
}

/** The notice memoir as the current build reads it, with the sentinel's own times blanked: what "unchanged" is compared with. */
const NOTICE_TEMPLATE: Memoir | null = parseMemoir(buildSentinel({ at: '2000-01-01T00:00:00.000Z', migrationId: 'template' }).memoirs[0])

/**
 * Whether the notice memoir in a snapshot is what the sentinel put there. An older build that re-saves it normalises it
 * (so it is compared parsed, not byte for byte), and one that edited it changes `updatedAt` or the content (3.6).
 */
function noticeUnchanged(memoir: Memoir): boolean {
  if (!NOTICE_TEMPLATE) return false
  if (memoir.createdAt !== memoir.updatedAt) return false
  return sameValue({ ...memoir, createdAt: '', updatedAt: '' }, { ...NOTICE_TEMPLATE, createdAt: '', updatedAt: '' })
}

/** A readable memoir of a snapshot, with the raw record and what the import rules ask about it. */
type ParsedItem = {
  raw: unknown
  /** The record as the old format stores it unsealed. */
  body: Record<string, unknown>
  memoir: Memoir
  /** Top-level field names of `body` (`imports.seen`). */
  fields: string[]
  stamp: string[] | null
  bytes: number
  /** Set on the edited notice memoir once it carries the id of its copy: the fingerprint of what was edited. */
  noticeKey?: string
}

type Snapshot = { key: string; source: 'pre-v4' | 'inbox'; value: unknown }

type Split = {
  items: ParsedItem[]
  salvage: SalvageInput[]
  /** The ids of the records of the snapshot, readable or not: a record that cannot be read is not a deletion. */
  ids: Set<string>
}

function unreadableItem(raw: unknown, source: 'pre-v4' | 'inbox'): SalvageInput {
  const sealed = isRecord(raw) && ('sealed' in raw || 'sealedUntil' in raw)
  return {
    kind: 'unreadable-memoir',
    source,
    reason: sealed ? 'A sealed record this build cannot read.' : 'Not a record this build reads as a memoir.',
    raw,
  }
}

/** The P1a reader over a snapshot (3.6 "Import rules" 1): readable memoirs, and what goes to salvage first. */
function splitSnapshot(value: unknown, source: 'pre-v4' | 'inbox'): Split {
  const items: ParsedItem[] = []
  const salvage: SalvageInput[] = []
  const ids = new Set<string>()
  const records = storedRecords(value)
  if (records === null) {
    if (value !== undefined) salvage.push({ kind: 'unparsed-archive', source, reason: 'Not a library record this build reads.', raw: value })
    return { items, salvage, ids }
  }
  for (const raw of records) {
    const item = readStoredRecord(raw)
    if (!item) {
      salvage.push(unreadableItem(raw, source))
      const id = describeUnreadableRecord(raw).id
      if (id) ids.add(id)
      continue
    }
    const body = unwrapStoredRecord(raw)
    ids.add(item.memoir.id)
    items.push({
      raw,
      body: isRecord(body) ? body : {},
      memoir: item.memoir,
      fields: isRecord(body) ? Object.keys(body) : [],
      stamp: stampOf(body),
      bytes: approxBytes(raw),
    })
  }
  return { items, salvage, ids }
}

/** Batches of about `count` memoirs or `bytes`; one id never twice in a batch, so the second is decided against the first. */
function chunk(items: readonly ParsedItem[], count: number, bytes: number): ParsedItem[][] {
  const batches: ParsedItem[][] = []
  let current: ParsedItem[] = []
  let size = 0
  let ids = new Set<string>()
  for (const item of items) {
    if (current.length > 0 && (current.length >= count || size + item.bytes > bytes || ids.has(item.memoir.id))) {
      batches.push(current)
      current = []
      size = 0
      ids = new Set()
    }
    current.push(item)
    ids.add(item.memoir.id)
    size += item.bytes
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/** What `withoutWhere` asks about a record: its id (readable or not), and the memoir when it can be read. */
type DropQuestion = (id: string | null, memoir: Memoir | null, raw: unknown) => boolean | Promise<boolean>

/** `value` without the records `drop` says to remove, in the same shape (a bare array stays one, an envelope keeps its other keys). */
async function withoutWhere(value: unknown, drop: DropQuestion): Promise<unknown> {
  const records = storedRecords(value)
  if (records === null) return value
  const kept: unknown[] = []
  for (const raw of records) {
    const item = readStoredRecord(raw)
    const id = item?.memoir.id ?? describeUnreadableRecord(raw).id
    if (!(await drop(id, item?.memoir ?? null, raw))) kept.push(raw)
  }
  if (kept.length === records.length) return value
  return Array.isArray(value) ? kept : { ...(value as Record<string, unknown>), memoirs: kept }
}

/** What a scrub knows about the deleted renamed memoirs: their entries, all the entries, and the verbatim copies kept in salvage. */
type RenamedScope = {
  /** The entries whose `newId` is being scrubbed. */
  doomed: readonly RenamedEntry[]
  /** Every entry (the keeper of a duplicate id has one with `newId: null`). */
  all: readonly RenamedEntry[]
  /** The `duplicate-id` salvage records of the doomed entries: the exact value the migration kept of each old copy. */
  verbatim: ReadonlyArray<{ oldId: string; key: string; raw: unknown }>
}

/**
 * `value` without the records of `ids`, and without the old copy a deleted renamed memoir stands for. A duplicate-id memoir
 * lives in the library under a fresh id and in the old copies under the old id, which the keeper still uses. The entry's
 * `key` is the fingerprint of what the app can see, so two old copies that differ only in a field the app does not know
 * have the same one: when salvage holds the old copy verbatim, only a record equal to it, key by key, goes; with no
 * verbatim copy the fingerprint decides, unless the keeper's own fingerprint is the same (then nothing can tell them apart,
 * and the keeper's copy is not touched).
 *
 * A build that does not know a field writes the old copy again without it, so its fingerprint is another one. The import knows that copy
 * by its time (`planBatch`), and so does this, unless an entry that is not being removed has the same time or fingerprint. The edited
 * notice memoir has the notice's id in every old copy and an id made from its `createdAt` in the library, whatever the edit.
 */
function withoutIds(value: unknown, ids: ReadonlySet<string>, scope: RenamedScope): Promise<unknown> {
  return withoutWhere(value, async (id, memoir, raw) => {
    if (id === null) return false
    if (ids.has(id)) return true
    if (!memoir) return false
    if (id === NOTICE_MEMOIR_ID && !noticeUnchanged(memoir) && ids.has(await noticeCopyId(memoir))) return true
    const entries = scope.doomed.filter((entry) => entry.oldId === id)
    if (entries.length === 0) return false
    const key = await memoirKey(memoir)
    if (!entries.some((entry) => entry.key === key)) {
      if (!entries.some((entry) => sameTime(entry.updatedAt, memoir.updatedAt))) return false
      return !scope.all.some((entry) => entry.oldId === id && !scope.doomed.includes(entry) && (entry.key === key || sameTime(entry.updatedAt, memoir.updatedAt)))
    }
    const copies = scope.verbatim.filter((copy) => copy.oldId === id && copy.key === key)
    if (copies.length > 0) return copies.some((copy) => sameRaw(copy.raw, raw))
    return !scope.all.some((entry) => entry.oldId === id && entry.newId === null && entry.key === key)
  })
}

/** Fresh id candidates are the ones the migration derives (3.5), so a second device agrees. */
async function derivedId(oldId: string, key: string, bump: number): Promise<string> {
  return uuidFromHash(await sha256Hex(`${oldId}\n${key}\n${bump}`))
}

/** The library's id for an edited notice memoir: from the notice's own lineage (its `createdAt`), so every edit of it is the same memoir. */
function noticeCopyId(memoir: Memoir): Promise<string> {
  return derivedId(NOTICE_MEMOIR_ID, memoir.createdAt, 0)
}

/** The ids a copy of `value` holds, as the library knows them: each record's own, and the one an edited notice memoir has there. */
async function idsHeldIn(split: Split): Promise<Set<string>> {
  const ids = new Set(split.ids)
  for (const { memoir } of split.items) if (memoir.id === NOTICE_MEMOIR_ID && !noticeUnchanged(memoir)) ids.add(await noticeCopyId(memoir))
  return ids
}

/**
 * `imports` with every removed memoir a kept copy holds on the scrub list, or `imports` itself when they are there already. A copy that
 * stays in `memoir.client` (a held snapshot, whole; `pre-v4`, which is never deleted) keeps the text of the removed ones too, and the
 * scrub that followed the delete may be long done, so their ids go (back) on the list whenever a copy is kept (3.6 "Privacy of deleted
 * memoirs"). A removed renamed memoir is in old copies under its old id, which the keeper still uses: its library id is what goes on the
 * list, and the scrub finds the copy through the `renamed` entry. Awaits only requests of `tx`, which must cover the tombstones.
 */
async function withBuried(tx: IDBTransaction, imports: ImportsState, ids: ReadonlySet<string>): Promise<ImportsState> {
  const tombs = tx.objectStore(STORE_TOMBSTONES)
  const asked = new Set(ids)
  for (const entry of imports.renamed) if (entry.newId !== null && ids.has(entry.oldId)) asked.add(entry.newId)
  const buried: string[] = []
  for (const id of asked) if (!imports.scrub.includes(id) && (await idbRequest(tombs.getKey(id))) !== undefined) buried.push(id)
  return buried.length > 0 ? { ...imports, scrub: [...imports.scrub, ...buried] } : imports
}

/** Every memoir but the notice memoir as the sentinel put it there: an edited one holds the person's own words. */
function isPersonsMemoir(memoir: Memoir): boolean {
  return memoir.id !== NOTICE_MEMOIR_ID || !noticeUnchanged(memoir)
}

/** Whether a memoir of a snapshot is one that a held entry waits on: the watermark's (`older-than-clear`), or any (`stale-source`). */
function isHeldMemoir(reason: 'older-than-clear' | 'stale-source', lib: LibraryMeta | null, memoir: Memoir): boolean {
  return isPersonsMemoir(memoir) && (reason === 'stale-source' || isOlderThanClear(lib, memoir.updatedAt))
}

/** The memoirs of a snapshot that are still waiting (a partly held snapshot also holds ones that were imported at once). */
function heldCount(value: unknown, reason: 'older-than-clear' | 'stale-source', lib: LibraryMeta | null): number {
  let count = 0
  for (const raw of storedRecords(value) ?? []) {
    const item = readStoredRecord(raw)
    if (item && isHeldMemoir(reason, lib, item.memoir)) count += 1
  }
  return count
}

/** The number of memoirs of a snapshot that would be new to a library: readable, not the notice memoir. */
function memoirCount(value: unknown): number {
  let count = 0
  for (const raw of storedRecords(value) ?? []) {
    const item = readStoredRecord(raw)
    if (item && isPersonsMemoir(item.memoir)) count += 1
  }
  return count
}

function emptyTotals(): ImportTotals {
  return { added: 0, updated: 0, unchanged: 0, deleted: 0, renamed: 0, noticeCopies: 0, held: 0, salvaged: 0 }
}

function addTotals(into: ImportTotals, from: Partial<ImportTotals>): void {
  for (const key of Object.keys(into) as Array<keyof ImportTotals>) into[key] += from[key] ?? 0
}

// ---------------------------------------------------------------------------------------------------
// The module

type Plan = {
  /** `meta['library'].clearedAt` as the plan saw it: a Delete all that finished since makes the plan stale (the watermark moved). */
  clearedAt: string | undefined
  /**
   * Set when the plan ignores the watermark (a held snapshot the person said to add): the watermark the answer began with. A
   * Delete all since then makes the held memoirs the person deleted, so the run stops instead of planning again (4c review).
   */
  answeredAt: { clearedAt: string | undefined } | null
  ops: Op[]
  counts: Partial<ImportTotals>
  /** Records that could not be built as a library record: kept verbatim. */
  lateSalvage: SalvageInput[]
}

type MetaChange = { library?: LibraryMeta; imports?: ImportsState; notices?: Notice[] }

type RenamedEntry = ImportsState['renamed'][number]

type Op =
  | { kind: 'add'; id: string; built: BuiltRecord; fields: string[]; entry?: RenamedEntry }
  | { kind: 'replace'; id: string; built: BuiltRecord; before: unknown; expectedRev: unknown; fields: string[] }
  | { kind: 'fresh'; id: string; built: BuiltRecord; entry: RenamedEntry | null }

type ClientView = { exists: boolean; live: unknown; corrupt: unknown; hasPreV4: boolean; inboxKeys: string[] }

type State = {
  gate: LibraryGate
  library: LibraryMeta | null
  imports: ImportsState | null
  rawImports: unknown
  migration: unknown
  notices: Notice[]
  intent: boolean
  receipt: unknown
}

export function createLibraryImports(options: LibraryImportsOptions): LibraryImports {
  const { store } = options
  const now = options.now ?? (() => new Date())
  const batchMemoirs = options.batchMemoirs ?? BATCH_MEMOIRS
  const batchBytes = options.batchBytes ?? BATCH_BYTES
  const clientTimeout = options.clientTimeoutMs ?? CLIENT_TIMEOUT_MS

  // The Web Lock when there is one, the lease only when there is not (3.1, 3.5). `onCommitted` runs under the migration's.
  const exclusion = selectExclusion({ store, ...(options.locks !== undefined ? { locks: options.locks } : {}), ...(options.lease !== undefined ? { lease: options.lease } : {}) })
  const rawFence = options.fence ?? (exclusion.kind === 'lease' ? (tx: IDBTransaction, at: string) => exclusion.lease.fence(tx, at) : undefined)
  /** `rawFence`, with a lease that is not this run's turned into the stop of a replaced run. */
  const fence = rawFence
    ? async (tx: IDBTransaction, at: 'retire' | 'import' | 'scrub' | 'answer'): Promise<void> => {
        try {
          await rawFence(tx, at)
        } catch (error) {
          if (isLeaseError(error)) throw new ImportsStop('superseded')
          throw error
        }
      }
    : undefined

  // The salvage store of 3c, lock-free: this module holds the lock already, and it is not reentrant.
  const library = createLibrary({
    store,
    locks: null,
    ...(options.IDBKeyRange ? { IDBKeyRange: options.IDBKeyRange } : {}),
    now,
    ...(options.today ? { today: options.today } : {}),
    ...(options.build ? { build: options.build } : {}),
  })

  function local(): Storage | null {
    if (options.localStorage !== undefined) return options.localStorage
    try {
      return typeof window === 'undefined' ? null : window.localStorage
    } catch {
      return null
    }
  }

  function factory(): IDBFactory | null {
    if (options.indexedDB !== undefined) return options.indexedDB
    return typeof indexedDB === 'undefined' ? null : indexedDB
  }

  function keyRange(): typeof IDBKeyRange {
    const range = options.IDBKeyRange ?? (typeof IDBKeyRange === 'undefined' ? undefined : IDBKeyRange)
    if (!range) throw new LibraryOpenError('unavailable')
    return range
  }

  function marker(key: string): string | null {
    try {
      return local()?.getItem(key) ?? null
    } catch {
      return null
    }
  }

  // --- steps on the library, each repeated once when the connection was dropped under it

  function isDropped(error: unknown): boolean {
    return (error instanceof LibraryOpenError && error.reason === 'closed') || errorName(error) === 'AbortError'
  }

  async function step<T>(run: (handle: LibraryHandle) => Promise<T>, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted()
      try {
        return await run(await store.open())
      } catch (error) {
        if (attempt === 0 && !signal?.aborted && isDropped(error)) {
          store.close()
          continue
        }
        throw error
      }
    }
  }

  async function readTx<T>(handle: LibraryHandle, stores: readonly LibraryStoreName[], run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
    const tx = handle.begin(stores)
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    try {
      const result = await run(tx)
      await done
      return result
    } catch (error) {
      try {
        tx.abort()
      } catch {
        // Already finished.
      }
      await done.catch(() => undefined)
      throw error
    }
  }

  async function readState(handle: LibraryHandle): Promise<State> {
    return readTx(handle, [STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const get = (key: string) => idbRequest(metas.get(key)) as Promise<unknown>
      const libraryRecord = await get(LIBRARY_META_KEY)
      const gate = libraryGate(libraryRecord)
      const rawImports = await get(IMPORTS_KEY)
      return {
        gate,
        library: gate.writable ? (libraryRecord as LibraryMeta) : null,
        imports: importsOf(rawImports),
        rawImports,
        migration: await get(MIGRATION_KEY),
        notices: noticesOf(await get(NOTICES_KEY)),
        intent: (await get(CLEAR_INTENT_KEY)) !== undefined,
        receipt: await get(CLEAR_RECEIPT_KEY),
      }
    })
  }

  /** Why this build must not retire or import now, or null. */
  function gateOf(state: State): ImportsSkipReason | null {
    if (!state.gate.writable) {
      if (state.gate.reason === 'newer-format') return 'newer-format'
      if (state.gate.reason === 'unreadable-meta') return 'unreadable-meta'
      return 'not-authoritative'
    }
    if (state.intent) return 'clear-pending'
    const pendingMarker = marker(LIBRARY_PENDING_CLEAR_KEY)
    if (isLibraryPendingClearMarker(pendingMarker) && !(isRecord(state.receipt) && state.receipt.marker === pendingMarker)) return 'clear-pending'
    if (!state.library?.authoritative) return 'not-authoritative'
    if (isOldPendingClearMarker(marker(OLD_LAYOUT.pendingClearKey))) return 'old-clear-pending'
    return null
  }

  /**
   * A fresh library (a first launch of this build: nothing was migrated) has no `imports` yet; one that was migrated has
   * it from the commit, and a missing record there is damage (4a). Creates it, with the ids `remove` left in `meta['scrub']`.
   */
  async function ensureImports(handle: LibraryHandle, state: State): Promise<ImportsState | null> {
    if (state.imports) return state.imports
    if (!state.library || state.library.origin !== 'fresh' || state.rawImports !== undefined) return null
    return handle.write([STORE_META], async (tx) => {
      await fence?.(tx, 'retire')
      const metas = tx.objectStore(STORE_META)
      const there = importsOf(await idbRequest(metas.get(IMPORTS_KEY)))
      if (there) return there
      const waiting = strings(await idbRequest(metas.get(SCRUB_KEY)))
      const created: ImportsState = { preV4: 'none', source: {}, seen: {}, renamed: [], held: [], scrub: [...new Set(waiting)] }
      metas.put(created, IMPORTS_KEY)
      metas.delete(SCRUB_KEY)
      return created
    })
  }

  /**
   * One small write on `meta`: `change` gets the current records and returns what to put (or nothing). It may read the stores named in
   * `also` through `tx`, and must await nothing but requests of it.
   */
  async function writeMeta(
    handle: LibraryHandle,
    stepName: 'retire' | 'import' | 'scrub' | 'answer',
    change: (current: { library: LibraryMeta; imports: ImportsState; notices: Notice[] }, tx: IDBTransaction) => MetaChange | null | Promise<MetaChange | null>,
    also: LibraryStoreName[] = [],
  ): Promise<void> {
    await handle.write([STORE_META, ...also], async (tx) => {
      await fence?.(tx, stepName)
      const metas = tx.objectStore(STORE_META)
      const lib = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      if (!lib.authoritative) throw new ImportsStop('not-authoritative')
      const imports = importsOf(await idbRequest(metas.get(IMPORTS_KEY)))
      if (!imports) throw new ImportsStop('damaged')
      const notices = noticesOf(await idbRequest(metas.get(NOTICES_KEY)))
      const next = await change({ library: lib, imports, notices }, tx)
      if (!next) return
      if (next.imports) metas.put(next.imports, IMPORTS_KEY)
      if (next.notices) metas.put(next.notices, NOTICES_KEY)
      if (next.library) metas.put(next.library, LIBRARY_META_KEY)
    })
  }

  // --- the old layout

  function openExisting(idb: IDBFactory): Promise<IDBDatabase | null> {
    return new Promise((resolve, reject) => {
      let over = false
      let missing = false
      const timer = setTimeout(() => {
        over = true
        reject(new ClientTimeoutError('open'))
      }, clientTimeout)
      let request: IDBOpenDBRequest
      try {
        request = idb.open(OLD_LAYOUT.databaseName, OLD_LAYOUT.databaseVersion)
      } catch (error) {
        clearTimeout(timer)
        reject(error)
        return
      }
      request.onupgradeneeded = () => {
        // It did not exist. Looking must not create it.
        missing = true
        try {
          request.transaction?.abort()
        } catch {
          // Already finished.
        }
      }
      request.onsuccess = () => {
        clearTimeout(timer)
        if (over) request.result.close()
        else resolve(request.result)
      }
      request.onerror = () => {
        clearTimeout(timer)
        if (over) return
        if (missing) resolve(null)
        else reject(request.error ?? new Error('Archive database open failed'))
      }
      request.onblocked = () => undefined
    })
  }

  /** A read transaction on the old store, without creating anything. `null` when `memoir.client` does not exist. */
  async function readClient<T>(run: (records: IDBObjectStore) => Promise<T>): Promise<T | null> {
    const idb = factory()
    if (!idb) throw new LibraryOpenError('unavailable')
    const db = await openExisting(idb)
    if (!db) return null
    try {
      if (!db.objectStoreNames.contains(OLD_LAYOUT.storeName)) return null
      const tx = db.transaction(OLD_LAYOUT.storeName, 'readonly')
      const done = idbTransactionDone(tx)
      done.catch(() => undefined)
      try {
        const result = await run(tx.objectStore(OLD_LAYOUT.storeName))
        await done
        return result
      } catch (error) {
        try {
          tx.abort()
        } catch {
          // Already finished.
        }
        await done.catch(() => undefined)
        throw error
      }
    } finally {
      db.close()
    }
  }

  /**
   * What this operation saw of `memoir.client` and of the clear markers before it decided anything (4c review): the `v4.at`
   * of the live sentinel (null when the live record is not one) and the `v2:` pending-clear marker. Without a Web Lock a
   * Delete all can run in the middle of an operation; it writes a fresh sentinel (and a new marker), so a transaction on
   * the old layout that finds either changed is acting on a library the person has cleared since, and stops.
   */
  let seen: { at: string | null; marker: string | null } | null = null

  async function observeClient(): Promise<void> {
    const pending = marker(LIBRARY_PENDING_CLEAR_KEY)
    const live = await readClient(async (records) => (await idbRequest(records.get(LIVE))) as unknown)
    seen = { at: sentinelTime(live ?? undefined), marker: pending }
  }

  /** Inside the transaction that is about to write: still the sentinel this operation saw, and no Delete all has marked since. */
  async function assertNotCleared(records: IDBObjectStore): Promise<void> {
    if (!seen) return
    if (isOldPendingClearMarker(marker(OLD_LAYOUT.pendingClearKey))) throw new ImportsStop('old-clear-pending')
    const pending = marker(LIBRARY_PENDING_CLEAR_KEY)
    // A marker that is there now is a Delete all that has begun; one that was there and is gone is a Delete all that has finished.
    if (pending !== seen.marker) throw new ImportsStop(pending !== null ? 'clear-pending' : 'cleared-meanwhile')
    const live = (await idbRequest(records.get(LIVE))) as unknown
    const at = sentinelTime(live)
    if (at === seen.at) return
    // A fresh sentinel is a Delete all's that has finished (or another run's retire); a record that is no sentinel any more is an older build's write.
    throw new ImportsStop(at !== null ? 'cleared-meanwhile' : 'sentinel-changed')
  }

  /**
   * A write transaction on the old store (creating the database when it is not there: only the sentinel's install needs
   * that). It first checks, in the same transaction, that no Delete all has happened since this operation looked
   * (`assertNotCleared`): the old layout cannot be fenced by the lease, so this is its fence.
   */
  function writeClient<T>(run: (records: IDBObjectStore) => Promise<T> | T): Promise<T> {
    const idb = factory()
    if (!idb) return Promise.reject(new LibraryOpenError('unavailable'))
    return withClient(idb, clientTimeout, 'readwrite', async (records) => {
      await assertNotCleared(records)
      return run(records)
    })
  }

  async function inboxKeysOf(records: IDBObjectStore): Promise<string[]> {
    const range = keyRange().bound(INBOX, `${INBOX}￿`)
    const keys = (await idbRequest(records.getAllKeys(range))) as unknown[]
    return keys.filter((key): key is string => typeof key === 'string').sort()
  }

  async function peekClient(withLive: boolean): Promise<ClientView> {
    const seen = await readClient(async (records) => ({
      live: withLive ? ((await idbRequest(records.get(LIVE))) as unknown) : undefined,
      corrupt: withLive ? ((await idbRequest(records.get(OLD_LAYOUT.corruptKey))) as unknown) : undefined,
      hasPreV4: (await idbRequest(records.getKey(PRE_V4))) !== undefined,
      inboxKeys: await inboxKeysOf(records),
    }))
    return seen === null ? { exists: false, live: undefined, corrupt: undefined, hasPreV4: false, inboxKeys: [] } : { exists: true, ...seen }
  }

  async function readClientKey(key: string): Promise<unknown> {
    return (await readClient(async (records) => (await idbRequest(records.get(key))) as unknown)) ?? undefined
  }

  /** Inbox keys are deterministic (the hash of what they hold) so a crash that repeats a collect finds its own key; a taken key goes on to the next. */
  async function inboxCandidates(label: string, text: string): Promise<string[]> {
    const keys: string[] = []
    for (let counter = 0; counter < 4; counter += 1) keys.push(`${INBOX}${uuidFromHash(await sha256Hex(`${label}\n${text}\n${counter}`))}`)
    return keys
  }

  // --- notices (3.6 "old-held", "old-removed")

  function withHeldNotice(notices: Notice[], imports: ImportsState): Notice[] {
    const count = imports.held.reduce((sum, entry) => sum + (typeof entry.count === 'number' ? entry.count : 0), 0)
    if (count <= 0) {
      // Nothing waits any more (a scrub emptied it): an open notice that asks about nothing goes.
      return notices.some((notice) => notice.kind === 'old-held' && notice.state === 'open') ? notices.filter((notice) => !(notice.kind === 'old-held' && notice.state === 'open')) : notices
    }
    const existing = notices.find((notice) => notice.kind === 'old-held')
    if (existing && existing.kind === 'old-held' && existing.state === 'open') {
      return notices.map((notice) => (notice === existing ? { ...existing, count } : notice))
    }
    return [...notices.filter((notice) => notice.kind !== 'old-held'), { kind: 'old-held', at: now().toISOString(), count, state: 'open' }]
  }

  function withRemovedNotice(notices: Notice[], ids: readonly string[]): Notice[] {
    if (ids.length === 0) return notices
    const existing = notices.find((notice) => notice.kind === 'old-removed')
    if (existing && existing.kind === 'old-removed' && existing.state === 'open') {
      const merged = [...new Set([...existing.ids, ...ids])]
      return merged.length === existing.ids.length ? notices : notices.map((notice) => (notice === existing ? { ...existing, ids: merged } : notice))
    }
    return [...notices.filter((notice) => notice.kind !== 'old-removed'), { kind: 'old-removed', at: now().toISOString(), ids: [...new Set(ids)], state: 'open' }]
  }

  // --- the retire step (3.6 "Every run" 2 and 3)

  /**
   * An inbox key that was there before this library had a sentinel and a live record is not an older build's write since:
   * with no live record the usual cause is an older build's Delete all replay, and what the person deleted must not come
   * back (3.5 table). They are held with the reason `stale-source` (`old-held`); the person decides. Written before the
   * sentinel, so a crash leaves them held.
   */
  /**
   * What was there before this library had a sentinel and is not an older build's write since: the inbox keys, and a
   * `pre-v4` that was ignored (the migration found no live record: an older build's Delete all). The person answers for
   * them, so Release C never deletes a copy nobody asked about.
   */
  function staleKeys(view: ClientView, imports: ImportsState): string[] {
    return [...(view.hasPreV4 && imports.preV4 === 'ignored' ? [PRE_V4] : []), ...view.inboxKeys]
  }

  async function holdStale(handle: LibraryHandle, keys: readonly string[]): Promise<void> {
    const entries: ImportsState['held'] = []
    const ids = new Set<string>()
    for (const key of keys) {
      const value = await readClientKey(key)
      const count = memoirCount(value)
      if (count === 0) continue
      entries.push({ inboxKey: key, reason: 'stale-source', count })
      for (const id of await idsHeldIn(splitSnapshot(value, 'inbox'))) ids.add(id)
    }
    await addHeld(handle, entries, ids)
  }

  /**
   * Adds held entries (the ones already there stay as they are) and the notice that asks about them, and puts the removed memoirs the copies
   * hold (`ids`: what is in them) on the scrub list, in the same transaction.
   */
  async function addHeld(handle: LibraryHandle, entries: ImportsState['held'], ids: ReadonlySet<string>): Promise<void> {
    if (entries.length === 0) return
    await writeMeta(handle, 'retire', async ({ imports, notices }, tx) => {
      const added = entries.filter((entry) => !imports.held.some((other) => other.inboxKey === entry.inboxKey))
      const listed = await withBuried(tx, imports, ids)
      if (added.length === 0) return listed === imports ? null : { imports: listed }
      const next = { ...listed, held: [...imports.held, ...added] }
      return { imports: next, notices: withHeldNotice(notices, next) }
    }, [STORE_TOMBSTONES])
  }

  /** `sentinelAt`, set whenever the sentinel was written (3.11, as built). It is the sentinel's own time. */
  async function setSentinelAt(handle: LibraryHandle, at: string, imports?: (current: ImportsState) => ImportsState): Promise<void> {
    await writeMeta(handle, 'retire', ({ library: lib, imports: current }) => {
      const nextLibrary = lib.sentinelAt !== undefined && !after(at, lib.sentinelAt) ? null : { ...lib, sentinelAt: at }
      const nextImports = imports ? imports(current) : current
      if (!nextLibrary && nextImports === current) return null
      return { ...(nextLibrary ? { library: nextLibrary } : {}), ...(nextImports !== current ? { imports: nextImports } : {}) }
    })
  }

  /** Every `id@updatedAt` of a snapshot is in the library (or a tombstone, or a renamed match) with `updatedAt` at least as new: nothing of it is left to import. */
  async function covered(handle: LibraryHandle, value: unknown, imports: ImportsState): Promise<{ ok: boolean; missing: string[] }> {
    const items = splitSnapshot(value, 'pre-v4').items.filter((item) => item.memoir.id !== NOTICE_MEMOIR_ID)
    return readTx(handle, [STORE_MEMOIRS, STORE_TOMBSTONES], async (tx) => {
      const memoirs = tx.objectStore(STORE_MEMOIRS)
      const tombs = tx.objectStore(STORE_TOMBSTONES)
      const missing: string[] = []
      for (const item of items) {
        const id = item.memoir.id
        const record: unknown = await idbRequest(memoirs.get(id))
        if (isRecord(record) && typeof record.updatedAt === 'string' && !after(item.memoir.updatedAt, record.updatedAt)) continue
        const tomb: unknown = await idbRequest(tombs.get(id))
        if (isRecord(tomb) && typeof tomb.updatedAt === 'string' && !after(item.memoir.updatedAt, tomb.updatedAt)) continue
        if (imports.renamed.some((entry) => entry.oldId === id && sameTime(entry.updatedAt, item.memoir.updatedAt))) continue
        missing.push(id)
      }
      return { ok: missing.length === 0, missing }
    })
  }

  /**
   * 3.6 steps 2 and 3. Peeks at the live record. A sentinel (or a missing record after a sentinel was written) is left
   * alone; no live record and no sentinel yet installs one; anything else is an older build's write: one transaction in
   * `memoir.client` copies it (to `pre-v4` when that key is free, else to a fresh inbox key) and puts the sentinel, then one
   * in the library records `sentinelAt` and whether `pre-v4` still needs importing.
   */
  async function collectLive(handle: LibraryHandle): Promise<RetireResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const state = await readState(handle)
      const imports = await ensureImports(handle, state)
      if (!state.library || !imports) return 'gone'
      const lib = state.library
      const view = await peekClient(true)

      if (view.live === undefined) {
        // An older build's Delete all removed it, or there never was one. After a sentinel was written, that is for 3.11.
        if (lib.sentinelAt !== undefined) return 'gone'
        if (view.exists) await holdStale(handle, staleKeys(view, imports))
        const at = now().toISOString()
        const done = await writeClient(async (records) => {
          if ((await idbRequest(records.get(LIVE))) !== undefined) return false
          records.put(buildSentinel({ at, migrationId: lib.migrationId ?? 'fresh' }), LIVE)
          return true
        })
        if (!done) continue
        if (seen) seen.at = at
        await setSentinelAt(handle, at)
        return 'sentinel-installed'
      }

      if (isSentinel(view.live)) {
        if (lib.sentinelAt !== undefined) return 'already'
        const at = sentinelTime(view.live)
        await setSentinelAt(handle, at ?? now().toISOString())
        return 'repaired'
      }

      // An older build's write. Everything that needs hashing is made now, before the transactions.
      const fpFull = await fingerprintOldRecord(view.live, view.corrupt)
      // `pre-v4` is the copy of the first retire only: once it is done or ignored, an older build's later write (after its own
      // Delete all wiped the key, say) is an inbox key like any other and is imported.
      const toPreV4 = !view.hasPreV4 && imports.preV4 === 'none'
      const keys = toPreV4 ? [] : await inboxCandidates('retire', `${fpFull.ids}\n${fpFull.updatedAt}\n${isRecord(view.live) && typeof view.live.updatedAt === 'string' ? view.live.updatedAt : ''}`)
      const committed = isRecord(state.migration) && state.migration.state === 'committed' && isRecord(state.migration.source)
        ? (state.migration.source as unknown as SourceFingerprint)
        : null
      // Equal to what the migration read: nothing was written since, so the copy needs no import, only a look that the library has it all.
      let verified = false
      let preFingerprint: SourceFingerprint | null = null
      if (toPreV4 && imports.preV4 === 'none' && committed && sameFingerprint(fpFull, committed)) {
        verified = (await covered(handle, view.live, imports)).ok
        if (verified) preFingerprint = await fingerprintOldRecord(view.live)
      }
      const at = now().toISOString()
      const fallbackRevision = isRecord(view.live) && typeof view.live.fallbackRevision === 'string' ? view.live.fallbackRevision : undefined
      const sentinel = buildSentinel({ at, migrationId: lib.migrationId ?? 'fresh', ...(fallbackRevision !== undefined ? { fallbackRevision } : {}) })
      // Stale inbox keys (3.5 table): held before the sentinel exists, so a crash cannot import them.
      if (lib.sentinelAt === undefined && imports.preV4 === 'ignored') await holdStale(handle, staleKeys(view, imports))

      const outcome = await writeClient(async (records) => {
        const current: unknown = await idbRequest(records.get(LIVE))
        if (!sameRaw(current, view.live)) return 'retry' as const
        if (((await idbRequest(records.getKey(PRE_V4))) !== undefined) !== view.hasPreV4) return 'retry' as const
        let target: string = PRE_V4
        if (!toPreV4) {
          let free: string | null = null
          for (const key of keys) {
            if ((await idbRequest(records.getKey(key))) === undefined) {
              free = key
              break
            }
          }
          if (free === null) return 'retry' as const
          target = free
        }
        records.put(current, target)
        records.put(sentinel, LIVE)
        return 'done' as const
      })
      if (outcome === 'retry') continue
      if (seen) seen.at = at
      await setSentinelAt(handle, at, (current) => {
        if (!toPreV4 || current.preV4 !== 'none') return current
        return verified && preFingerprint ? { ...current, preV4: 'done', preV4Fingerprint: preFingerprint } : { ...current, preV4: 'pending' }
      })
      return 'collected'
    }
    return 'busy'
  }

  // --- the localStorage keys (3.6 step 4)

  /**
   * `memoir.archive.v2` and `.v1` (a pre-A build that fell back to localStorage, or a failed reconcile in 3.5 step 1):
   * put as an inbox key while the live record is a sentinel, which gets the revision as its `fallbackRevision` in the same
   * transaction; only after that has committed is the localStorage key removed. A crash in between collects it again,
   * which finds its key (a deterministic one) and is harmless. A revision already applied (`lastFallbackRevision`) is only
   * removed.
   */
  async function collectLocal(handle: LibraryHandle): Promise<number> {
    const storage = local()
    if (!storage) return 0
    let collected = 0
    // Only the value that was read: a step 1 tab writes this key without the Web Lock, so a newer save may have replaced it since. That one
    // stays for the next round or run.
    const drop = (key: string, raw: string) => {
      try {
        if (storage.getItem(key) === raw) storage.removeItem(key)
      } catch {
        // Removed by the next run (or collected again, to the same inbox key).
      }
    }
    for (const key of [OLD_LAYOUT.localStorageKeys[0], OLD_LAYOUT.localStorageKeys[1]]) {
      let raw: string | null
      try {
        raw = storage.getItem(key)
      } catch {
        continue
      }
      if (raw === null) continue
      let value: unknown = raw
      try {
        value = JSON.parse(raw)
      } catch {
        // Kept as the text it is; the import salvages it.
      }
      const revision = fallbackRevisionOf(value)
      const state = await readState(handle)
      if (revision !== undefined && state.imports?.lastFallbackRevision === revision) {
        drop(key, raw)
        continue
      }
      const target = (await inboxCandidates('ls', `${key}\n${raw}`))[0]
      const verdict = await judgeFallback(state, value, revision)
      if (verdict === 'applied') {
        // That revision is what the old record (or the sentinel that replaced it) already carries: nothing to collect.
        drop(key, raw)
        continue
      }
      if (verdict === 'stale') {
        // Older than what was migrated (storage.ts's own rule for an unmarked v2): not a write since, so it must not come
        // back (3.5 table). It waits for the person like any stale snapshot; the key is held before it exists.
        // Only what the library does not have at that version or a newer one is a question; a copy that holds nothing the
        // person lacks is dropped, its unreadable values kept in salvage.
        const count = state.imports ? await waitingCount(handle, value, state.imports) : memoirCount(value)
        if (count > 0) {
          await addHeld(handle, [{ inboxKey: target, reason: 'stale-source', count }], await idsHeldIn(splitSnapshot(value, 'inbox')))
          await writeClient(async (records) => {
            if ((await idbRequest(records.getKey(target))) === undefined) records.put(value, target)
          })
          collected += 1
        } else {
          const unreadable = splitSnapshot(value, 'inbox').salvage
          if (unreadable.length > 0) await library.salvage(unreadable, undefined, { inTransaction: (tx) => fence?.(tx, 'import') })
        }
        drop(key, raw)
        continue
      }
      const wrote = await writeClient(async (records) => {
        const live: unknown = await idbRequest(records.get(LIVE))
        if (!isSentinel(live)) return false
        if ((await idbRequest(records.getKey(target))) === undefined) records.put(value, target)
        if (revision !== undefined) records.put({ ...(live as Record<string, unknown>), fallbackRevision: revision }, LIVE)
        return true
      })
      if (!wrote) return collected
      drop(key, raw)
      collected += 1
    }
    return collected
  }

  /** The memoirs of a stale snapshot the library lacks (not there at that version or a newer one, no tombstone, no renamed match), and the edited notice memoirs. */
  async function waitingCount(handle: LibraryHandle, value: unknown, imports: ImportsState): Promise<number> {
    const edited = splitSnapshot(value, 'inbox').items.filter((item) => item.memoir.id === NOTICE_MEMOIR_ID && !noticeUnchanged(item.memoir)).length
    return (await covered(handle, value, imports)).missing.length + edited
  }

  /** The count a held entry shows for what is in `value` now. */
  async function stillWaiting(handle: LibraryHandle, value: unknown, reason: 'older-than-clear' | 'stale-source', lib: LibraryMeta | null, imports: ImportsState): Promise<number> {
    return reason === 'stale-source' ? waitingCount(handle, value, imports) : heldCount(value, reason, lib)
  }

  /**
   * Whether a localStorage fallback is a write since the migration (`collect`), one the old record already carries
   * (`applied`: its revision is the sentinel's or `pre-v4`'s `fallbackRevision`, 3.6 step 4), or stale (`stale`). An unmarked v2
   * is stale unless it is newer than the record that was migrated, the rule `storage.ts` applies (`localFallbackRevision`);
   * a marked one is a fallback by its revision alone.
   */
  async function judgeFallback(state: State, value: unknown, revision: string | undefined): Promise<'collect' | 'applied' | 'stale'> {
    if (revision === undefined || !isRecord(value)) return 'collect'
    const live = (await peekClient(true)).live
    const preV4 = await readClientKey(PRE_V4)
    const carried = (record: unknown) => isRecord(record) && record.fallbackRevision === revision
    if (carried(live) || carried(preV4)) return 'applied'
    const marked = typeof value.fallbackRevision === 'string'
    const source = isRecord(state.migration) && state.migration.state === 'committed' && isRecord(state.migration.source) ? state.migration.source : null
    if (!marked && source && typeof source.updatedAt === 'string' && typeof value.updatedAt === 'string' && !after(value.updatedAt, source.updatedAt)) return 'stale'
    return 'collect'
  }

  // --- the import engine (3.6 "Import rules")

  type Ctx = { snapshot: Snapshot; ignoreWatermark: boolean; answeredAt: { clearedAt: string | undefined } | null; totals: ImportTotals }

  /**
   * The memoir to write over `base`: X's own fields, and for a top-level field that X does not have but `base` does, the
   * library's value unless the absence is a deliberate clear (3.6): with a writer stamp the field is in `_w.fields` (the
   * writer knew it); without one (a build without P1a) the previous old-side version had it (`imports.seen`) and it is a
   * field the step 1 build knows.
   */
  function effectiveMemoir(item: ParsedItem, base: Memoir, seen: readonly string[] | undefined): Memoir {
    const edited: Record<string, unknown> = { ...item.memoir }
    const have = item.memoir as unknown as Record<string, unknown>
    const there = base as unknown as Record<string, unknown>
    for (const field of KNOWN_MEMOIR_FIELDS) {
      if (have[field] !== undefined || there[field] === undefined) continue
      // The raw record carried the field but the reader could not use it: not a clear.
      const carried = Object.hasOwn(item.body, field) && item.body[field] !== undefined
      let cleared = false
      if (!carried) cleared = item.stamp ? item.stamp.includes(field) : seen?.includes(field) === true && STEP1_FIELDS.includes(field)
      if (!cleared) edited[field] = there[field]
    }
    return edited as unknown as Memoir
  }

  /**
   * Top-level keys X has that no field of this build covers: kept, and X's value is the one kept. X is the newer version, so a key
   * the older record R also has (the pass-through put R's value there) takes X's value, not R's (an older build that carried them knew them).
   */
  function carryUnknown(built: BuiltRecord, item: ParsedItem): void {
    const body = built.record.body
    for (const [key, value] of Object.entries(item.body)) {
      if (key === '_w' || KNOWN_MEMOIR_FIELDS.includes(key)) continue
      body[key] = value
    }
  }

  async function planBatch(handle: LibraryHandle, batch: readonly ParsedItem[], ctx: Ctx, bump: number): Promise<Plan> {
    const first = await readTx(handle, [STORE_META], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      return { library: (await idbRequest(metas.get(LIBRARY_META_KEY))) as unknown, imports: importsOf(await idbRequest(metas.get(IMPORTS_KEY))) }
    })
    const lib = first.library as LibraryMeta
    const imports = first.imports
    if (!lib.authoritative) throw new ImportsStop('not-authoritative')
    if (!imports) throw new ImportsStop('damaged')
    const counts: Partial<ImportTotals> = {}
    const bumpCount = (key: keyof ImportTotals) => {
      counts[key] = (counts[key] ?? 0) + 1
    }
    const renamedBy = new Map<string, RenamedEntry[]>()
    for (const entry of imports.renamed) renamedBy.set(entry.oldId, [...(renamedBy.get(entry.oldId) ?? []), entry])

    type Kind =
      | { kind: 'skip' }
      | { kind: 'fresh'; key: string; id: string }
      | { kind: 'normal' }
    const classes = new Map<ParsedItem, Kind>()
    // The notice memoir is ignored while it is what the sentinel put there. Once an older build edited it, the edit is a
    // memoir of the person's: it goes by the same rules as any other (watermark, tombstone, newer wins) under the id of its
    // copy, which comes from the notice's own lineage (its `createdAt`), not from its content, so a second edit of it is the
    // same memoir and a copy the person deleted stays deleted.
    const items: ParsedItem[] = []
    for (const original of batch) {
      if (original.memoir.id !== NOTICE_MEMOIR_ID) {
        items.push(original)
        continue
      }
      if (noticeUnchanged(original.memoir)) continue
      const copyId = await noticeCopyId(original.memoir)
      items.push({
        ...original,
        raw: withId(original.raw, copyId),
        body: { ...original.body, id: copyId },
        memoir: { ...original.memoir, id: copyId },
        noticeKey: await memoirKey(original.memoir),
      })
    }
    for (const item of items) {
      const id = item.memoir.id
      if (!ctx.ignoreWatermark && isOlderThanClear(lib, item.memoir.updatedAt)) {
        bumpCount('held')
        classes.set(item, { kind: 'skip' })
        continue
      }
      const entries = renamedBy.get(id)
      if (entries) {
        const key = await memoirKey(item.memoir)
        if (entries.some((entry) => sameTime(entry.updatedAt, item.memoir.updatedAt) || entry.key === key)) {
          bumpCount('unchanged')
          classes.set(item, { kind: 'skip' })
          continue
        }
        classes.set(item, { kind: 'fresh', key, id: await derivedId(id, key, bump) })
        continue
      }
      classes.set(item, { kind: 'normal' })
    }

    // What the library holds for the ids the batch is about.
    type Found = { record: unknown; tombstone: unknown; assets: AssetRecord[] | null }
    const found = new Map<string, Found>()
    const range = keyRange()
    await readTx(handle, [STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES], async (tx) => {
      const memoirs = tx.objectStore(STORE_MEMOIRS)
      const tombs = tx.objectStore(STORE_TOMBSTONES)
      const assets = tx.objectStore(STORE_ASSETS)
      for (const item of items) {
        const cls = classes.get(item)
        if (!cls || cls.kind === 'skip') continue
        const id = cls.kind === 'fresh' ? cls.id : item.memoir.id
        if (found.has(id)) continue
        const record: unknown = await idbRequest(memoirs.get(id))
        const tombstone: unknown = cls.kind === 'fresh' ? undefined : await idbRequest(tombs.get(id))
        let list: AssetRecord[] | null = null
        if (cls.kind === 'normal' && isRecord(record) && typeof record.updatedAt === 'string' && after(item.memoir.updatedAt, record.updatedAt)) {
          list = (await idbRequest(assets.getAll(range.bound([id, ''], [id, []])))) as AssetRecord[]
        }
        found.set(id, { record, tombstone, assets: list })
      }
    })

    const ops: Op[] = []
    const lateSalvage: SalvageInput[] = []
    const build = (make: () => BuiltRecord | null, item: ParsedItem): BuiltRecord | null => {
      try {
        const built = make()
        if (!built) throw new LibraryCodecError('The memoir could not be prepared.')
        return built
      } catch (error) {
        // One record that cannot be built never stops a batch: it is kept verbatim.
        if (!(error instanceof LibraryCodecError)) throw error
        lateSalvage.push({ kind: 'unreadable-memoir', source: ctx.snapshot.source, reason: 'A copy from an older build that could not be written as a library record.', raw: item.raw })
        return null
      }
    }

    for (const item of items) {
      const cls = classes.get(item)
      if (!cls || cls.kind === 'skip') continue
      const id = item.memoir.id

      if (cls.kind === 'fresh') {
        const built = build(() => recordFromStored(withId(item.raw, cls.id)), item)
        if (!built) continue
        ops.push({ kind: 'fresh', id: cls.id, built, entry: { oldId: id, newId: cls.id, updatedAt: item.memoir.updatedAt, key: cls.key } })
        bumpCount('renamed')
        continue
      }

      const there = found.get(id) as Found
      if (there.record === undefined) {
        if (isRecord(there.tombstone) && typeof there.tombstone.updatedAt === 'string' && !after(item.memoir.updatedAt, there.tombstone.updatedAt)) {
          bumpCount('deleted')
          continue
        }
        const built = build(() => recordFromStored(item.raw), item)
        if (!built) continue
        ops.push({
          kind: 'add',
          id,
          built,
          fields: item.fields,
          ...(item.noticeKey !== undefined ? { entry: { oldId: NOTICE_MEMOIR_ID, newId: id, updatedAt: item.memoir.updatedAt, key: item.noticeKey } } : {}),
        })
        bumpCount(item.noticeKey !== undefined ? 'noticeCopies' : 'added')
        continue
      }
      const record = there.record
      if (!isRecord(record) || typeof record.updatedAt !== 'string' || !after(item.memoir.updatedAt, record.updatedAt)) {
        bumpCount('unchanged')
        continue
      }
      // Newer than what the library has: replace, with the P1a recursion (X is the edited value, the library's record is R).
      const loaded = memoirFromRecord(record as unknown as MemoirRecord, there.assets ?? [])
      if (!loaded.ok) {
        // The library's record cannot be read, so nothing is replaced: the copy is added under a fresh id (3.6 "Never replace").
        const key = await memoirKey(item.memoir)
        const fresh = await derivedId(id, key, bump)
        const built = build(() => recordFromStored(withId(item.raw, fresh)), item)
        if (!built) continue
        ops.push({ kind: 'fresh', id: fresh, built, entry: { oldId: id, newId: fresh, updatedAt: item.memoir.updatedAt, key } })
        bumpCount('renamed')
        continue
      }
      const effective = effectiveMemoir(item, loaded.memoir, imports.seen[id])
      const built = build(
        () => recordFromEdit(effective, loaded, { rev: (typeof record.rev === 'number' ? record.rev : 0) + 1, today: '' }),
        item,
      )
      if (!built) continue
      carryUnknown(built, item)
      ops.push({ kind: 'replace', id, built, before: record, expectedRev: record.rev, fields: item.fields })
      bumpCount('updated')
    }
    return { clearedAt: lib.clearedAt, answeredAt: ctx.answeredAt, ops, counts, lateSalvage }
  }

  async function writeBatch(handle: LibraryHandle, plan: Plan): Promise<void> {
    await handle.write([STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES], async (tx) => {
      await fence?.(tx, 'import')
      const metas = tx.objectStore(STORE_META)
      const memoirs = tx.objectStore(STORE_MEMOIRS)
      const assets = tx.objectStore(STORE_ASSETS)
      const tombs = tx.objectStore(STORE_TOMBSTONES)
      const lib = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      if (!lib.authoritative) throw new ImportsStop('not-authoritative')
      const imports = importsOf(await idbRequest(metas.get(IMPORTS_KEY)))
      if (!imports) throw new ImportsStop('damaged')
      // The plan was made from a read: if a record is not as it was, plan again.
      // With no Web Lock a Delete all can finish between the plan and this write: what was planned against the old watermark is
      // planned again against the new one (items older than the clear are then held, not added).
      if (plan.answeredAt && lib.clearedAt !== plan.answeredAt.clearedAt) throw new ImportsStop('cleared-meanwhile')
      if (lib.clearedAt !== plan.clearedAt) throw new Replan()
      for (const op of plan.ops) {
        const there: unknown = await idbRequest(memoirs.get(op.id))
        if (op.kind === 'replace') {
          if (!isRecord(there) || there.rev !== op.expectedRev) throw new Replan()
        } else if (there !== undefined) {
          throw new Replan()
        }
      }
      let stats = lib.stats
      const seen = { ...imports.seen }
      const renamed = [...imports.renamed]
      for (const op of plan.ops) {
        memoirs.put(op.built.record)
        for (const asset of op.built.write) assets.put(asset)
        if (op.kind === 'replace') {
          options.onReplace?.(op.id, op.built.record.updatedAt)
          for (const key of op.built.release) assets.delete([op.id, key])
          stats = nextStats(stats, footprint(op.before), footprint(op.built.record))
          seen[op.id] = op.fields
        } else {
          // As in a save: a copy that is added back after a delete is a deliberate new write.
          tombs.delete(op.id)
          stats = nextStats(stats, null, footprint(op.built.record))
          if (op.kind === 'add') seen[op.id] = op.fields
          const entry = op.entry
          if (entry && !renamed.some((other) => other.oldId === entry.oldId && other.newId === entry.newId && other.key === entry.key)) renamed.push(entry)
        }
      }
      metas.put({ ...imports, seen, renamed }, IMPORTS_KEY)
      metas.put({ ...lib, stats, lastWrite: { at: now().toISOString(), build: options.build ?? 'build' } }, LIBRARY_META_KEY)
    })
  }

  async function runBatch(handle: LibraryHandle, batch: readonly ParsedItem[], ctx: Ctx): Promise<void> {
    for (let bump = 0; bump < 4; bump += 1) {
      const plan = await planBatch(handle, batch, ctx, bump)
      if (plan.ops.length > 0) {
        try {
          await writeBatch(handle, plan)
        } catch (error) {
          if (error instanceof Replan) continue
          throw error
        }
      }
      addTotals(ctx.totals, plan.counts)
      if (plan.lateSalvage.length > 0) {
        await library.salvage(plan.lateSalvage, undefined, { inTransaction: (tx) => fence?.(tx, 'import') })
        ctx.totals.salvaged += plan.lateSalvage.length
      }
      return
    }
    throw new Error('The library kept changing under an import.')
  }

  /** Lineage-safe deletion candidates (N1, 3.6 rule 3). Reads only; the caller writes the notice. */
  async function candidatesOf(tx: IDBTransaction, imports: ImportsState, split: Split): Promise<string[]> {
    // A snapshot that has the notice memoir's id came from the sentinel's lineage: an empty base, no candidates, ever.
    if (split.ids.has(NOTICE_MEMOIR_ID)) return []
    const sourceIds = Object.keys(imports.source)
    // A snapshot that shares no id with the migration source is a different lineage.
    if (!sourceIds.some((id) => split.ids.has(id))) return []
    const memoirs = tx.objectStore(STORE_MEMOIRS)
    const tombs = tx.objectStore(STORE_TOMBSTONES)
    const skip = new Set(imports.scrub)
    const declined = new Set(imports.declined ?? [])
    const found: string[] = []
    for (const id of sourceIds) {
      if (split.ids.has(id) || skip.has(id)) continue
      const record: unknown = await idbRequest(memoirs.get(id))
      if (!isRecord(record) || typeof record.updatedAt !== 'string') continue
      if (after(record.updatedAt, imports.source[id])) continue
      // A sealed memoir was an envelope in the source. An old build that cannot read one never had it in its list, and after the
      // retire it finds no record to carry it over from: its absence is not a deletion.
      if (isRecord(record.body) && record.body.sealedUntil !== undefined) continue
      if (declined.has(declinedKey(id, record.updatedAt))) continue
      if ((await idbRequest(tombs.get(id))) !== undefined) continue
      found.push(id)
    }
    return found
  }

  type SnapshotReport = { held: number; kept: boolean }

  /** One snapshot, from the salvage of what cannot be read to the last transaction that marks it done. */
  async function importSnapshot(handle: LibraryHandle, snapshot: Snapshot, answeredAt: { clearedAt: string | undefined } | null, totals: ImportTotals): Promise<SnapshotReport> {
    const split = splitSnapshot(snapshot.value, snapshot.source)
    const fingerprint = snapshot.source === 'pre-v4' ? await fingerprintOldRecord(snapshot.value) : null
    if (split.salvage.length > 0) {
      await library.salvage(split.salvage, undefined, { inTransaction: (tx) => fence?.(tx, 'import') })
      totals.salvaged += split.salvage.length
    }
    const ctx: Ctx = { snapshot, ignoreWatermark: answeredAt !== null, answeredAt, totals: emptyTotals() }
    for (const batch of chunk(split.items, batchMemoirs, batchBytes)) await runBatch(handle, batch, ctx)
    addTotals(totals, ctx.totals)
    const heldNow = ctx.totals.held
    const keptIds = await idsHeldIn(split)

    // Progress is marked in the last transaction: the state of `pre-v4`, the revision applied, the held snapshot, the notices.
    const revision = fallbackRevisionOf(snapshot.value)
    await handle.write([STORE_MEMOIRS, STORE_TOMBSTONES], async (tx) => {
      await fence?.(tx, 'import')
      const metas = tx.objectStore(STORE_META)
      const lib = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
      if (!lib.authoritative) throw new ImportsStop('not-authoritative')
      if (answeredAt && lib.clearedAt !== answeredAt.clearedAt) throw new ImportsStop('cleared-meanwhile')
      const imports = importsOf(await idbRequest(metas.get(IMPORTS_KEY)))
      if (!imports) throw new ImportsStop('damaged')
      const before = noticesOf(await idbRequest(metas.get(NOTICES_KEY)))
      let notices = before
      let next = imports
      if (heldNow > 0) {
        const held = imports.held.filter((entry) => entry.inboxKey !== snapshot.key)
        held.push({ inboxKey: snapshot.key, reason: 'older-than-clear', count: heldNow })
        next = { ...next, held }
        notices = withHeldNotice(notices, next)
      }
      if (snapshot.source === 'pre-v4' && (next.preV4 === 'none' || next.preV4 === 'pending')) {
        next = { ...next, preV4: 'done', ...(fingerprint ? { preV4Fingerprint: fingerprint } : {}) }
      }
      if (revision !== undefined && next.lastFallbackRevision !== revision) next = { ...next, lastFallbackRevision: revision }
      // This import skips the removed memoirs by their tombstone, but a copy that stays still has their text.
      if (heldNow > 0 || snapshot.source === 'pre-v4') next = await withBuried(tx, next, keptIds)
      notices = withRemovedNotice(notices, await candidatesOf(tx, next, split))
      if (next !== imports) metas.put(next, IMPORTS_KEY)
      if (notices !== before) metas.put(notices, NOTICES_KEY)
    })
    return { held: heldNow, kept: heldNow > 0 }
  }

  /** Imports `snapshot`, then removes its inbox key (only after the last transaction has committed) unless part of it is held. */
  async function importAndRelease(handle: LibraryHandle, snapshot: Snapshot, totals: ImportTotals): Promise<void> {
    const report = await importSnapshot(handle, snapshot, null, totals)
    if (snapshot.source === 'inbox' && !report.kept) await deleteInbox(snapshot.key)
  }

  async function deleteInbox(key: string): Promise<void> {
    await writeClient(async (records) => {
      records.delete(key)
    })
  }

  /** Held entries whose key is no longer in `memoir.client` (answered, wiped by an older build's Delete all): dropped. */
  async function dropDangling(handle: LibraryHandle, view: ClientView): Promise<void> {
    const state = await readState(handle)
    const present = new Set(view.inboxKeys)
    if (view.hasPreV4) present.add(PRE_V4)
    if (!state.imports || !state.imports.held.some((entry) => !present.has(entry.inboxKey))) return
    await writeMeta(handle, 'import', ({ imports, notices }) => {
      const nextImports = { ...imports, held: imports.held.filter((entry) => present.has(entry.inboxKey)) }
      return { imports: nextImports, notices: withHeldNotice(notices, nextImports) }
    })
  }

  /** 3.6 step 1: `pre-v4` if it is still owed, then every inbox key present that is not held. */
  async function finishPending(handle: LibraryHandle, totals: ImportTotals): Promise<number> {
    const view = await peekClient(false)
    await dropDangling(handle, view)
    const state = await readState(handle)
    const imports = state.imports
    if (!imports) return 0
    const held = new Set(imports.held.map((entry) => entry.inboxKey))
    let snapshots = 0
    if (view.hasPreV4 && (imports.preV4 === 'none' || imports.preV4 === 'pending') && !held.has(PRE_V4)) {
      const value = await readClientKey(PRE_V4)
      if (value !== undefined) {
        await importAndRelease(handle, { key: PRE_V4, source: 'pre-v4', value }, totals)
        snapshots += 1
      }
    } else if (!view.hasPreV4 && imports.preV4 === 'pending') {
      // The copy is gone (an older build's Delete all wiped it): nothing is left to import.
      await writeMeta(handle, 'import', ({ imports: current }) => (current.preV4 === 'pending' ? { imports: { ...current, preV4: 'done' } } : null))
    }
    for (const key of view.inboxKeys) {
      if (held.has(key)) continue
      const value = await readClientKey(key)
      if (value === undefined) continue
      await importAndRelease(handle, { key, source: 'inbox', value }, totals)
      snapshots += 1
    }
    return snapshots
  }

  // --- the API

  /**
   * Under the Web Lock, or the lease where there is no Web Lock. A lease another run holds, or took over, ends the call as
   * `skipped: 'superseded'`; so does a `ImportsStop` that no handler of the operation caught (a replaced run's first write).
   */
  async function locked<T extends { result: string }>(run: (handle: LibraryHandle) => Promise<T>, signal?: AbortSignal): Promise<T | { result: 'skipped'; reason: ImportsSkipReason }> {
    try {
      return await lockedRaw(run, signal)
    } catch (error) {
      if (error instanceof LibraryLeaseBusyError) return { result: 'skipped', reason: 'superseded' }
      if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
      // With no Web Lock a Delete all can begin in the middle of a run (with one it waits for the run): the run stops, and the
      // next launch finds the library as the Delete all left it.
      if (error instanceof LibraryClearPendingError) return { result: 'skipped', reason: 'clear-pending' }
      throw error
    }
  }

  function lockedRaw<T>(run: (handle: LibraryHandle) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withExclusion(exclusion, async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          signal?.throwIfAborted()
          return await run(await store.open())
        } catch (error) {
          if (attempt === 0 && error instanceof LibraryOpenError && error.reason === 'closed') {
            store.close()
            continue
          }
          throw error
        }
      }
    }, { ...(signal ? { signal } : {}), ...(options.locks !== undefined ? { locks: options.locks } : {}) })
  }

  /** The gate of every public operation, with `imports` created for a fresh library. */
  async function ready(handle: LibraryHandle): Promise<{ state: State; imports: ImportsState } | ImportsSkipReason> {
    if (!factory()) return 'unavailable'
    // Before anything is read that a write may rest on.
    await observeClient()
    const state = await readState(handle)
    const reason = gateOf(state)
    if (reason) return reason
    const imports = await ensureImports(handle, state)
    return imports ? { state, imports } : 'damaged'
  }

  async function runLocked(handle: LibraryHandle, signal?: AbortSignal): Promise<ImportsOutcome> {
    const gate = await ready(handle)
    if (typeof gate === 'string') return { result: 'skipped', reason: gate }
    const totals = emptyTotals()
    let snapshots = 0
    let localCollected = 0
    let retire: RetireResult | null = null
    try {
      for (let round = 0; round < MAX_ROUNDS; round += 1) {
        signal?.throwIfAborted()
        // The first look comes before any import: with no hook, the stale inbox keys of a library that was never retired are
        // held here (3.5 table), and nothing may import them before that is written.
        const live = await collectLive(handle)
        retire ??= live
        let collectedHere = live === 'collected' ? 1 : 0
        if (live !== 'gone' && live !== 'busy') {
          const fromLocal = await collectLocal(handle)
          localCollected += fromLocal
          collectedHere += fromLocal
        }
        snapshots += await finishPending(handle, totals)
        if (collectedHere === 0) break
      }
    } catch (error) {
      if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
      throw error
    }
    return { result: 'done', retire: retire ?? 'already', snapshots, localCollected, totals }
  }

  // --- scrub (3.6 "Privacy of deleted memoirs")

  /**
   * The old copies a deleted renamed memoir stands for that salvage keeps verbatim (the `duplicate-id` record of the
   * migration): their salvage keys (to delete) and their exact values (to find the same record in `pre-v4`). A record
   * under the old id that is the same memoir as the `renamed` entry, by its fingerprint. Read and matched before the
   * transaction that deletes them (the match needs hashing).
   */
  async function renamedCopies(handle: LibraryHandle, entries: readonly RenamedEntry[]): Promise<{ keys: string[]; verbatim: RenamedScope['verbatim'] }> {
    if (entries.length === 0) return { keys: [], verbatim: [] }
    const oldIds = new Set(entries.map((entry) => entry.oldId))
    const candidates = await readTx(handle, [STORE_SALVAGE], async (tx) => {
      const found: Array<{ key: string; raw: unknown; id: string }> = []
      const request = tx.objectStore(STORE_SALVAGE).openCursor()
      for (;;) {
        const cursor = await idbRequest(request)
        if (!cursor) break
        const value: unknown = cursor.value
        if (isRecord(value) && typeof value.key === 'string' && typeof value.id === 'string' && oldIds.has(value.id)) found.push({ key: value.key, raw: value.raw, id: value.id })
        cursor.continue()
      }
      return found
    })
    const keys: string[] = []
    const verbatim: Array<{ oldId: string; key: string; raw: unknown }> = []
    for (const { key, raw, id } of candidates) {
      const memoir = readStoredRecord(raw)?.memoir
      if (!memoir) continue
      const fingerprint = await memoirKey(memoir)
      if (entries.some((entry) => entry.oldId === id && entry.key === fingerprint)) {
        keys.push(key)
        verbatim.push({ oldId: id, key: fingerprint, raw })
      }
    }
    return { keys, verbatim }
  }

  async function scrubLocked(handle: LibraryHandle, signal?: AbortSignal): Promise<ScrubOutcome> {
    const gate = await ready(handle)
    if (typeof gate === 'string') return { result: 'skipped', reason: gate }
    const waiting = await readTx(handle, [STORE_META], async (tx) => strings(await idbRequest(tx.objectStore(STORE_META).get(SCRUB_KEY))))
    const ids = new Set([...gate.imports.scrub, ...waiting])
    const outcome = { ids: [...ids], preV4: false, held: 0, salvage: 0 }
    if (ids.size === 0) return { result: 'done', ...outcome }

    try {
      // `pre-v4`: rewritten in place, in one transaction (an atomic put of the same record without those ids).
      signal?.throwIfAborted()
      // The new value is made first (it needs hashing, which does not belong in a transaction); the put checks that the key is
      // still what it was made from.
      const lib = gate.state.library
      const doomedRenames = gate.imports.renamed.filter((entry) => entry.newId !== null && ids.has(entry.newId))
      const copies = await renamedCopies(handle, doomedRenames)
      const scope: RenamedScope = { doomed: doomedRenames, all: gate.imports.renamed, verbatim: copies.verbatim }
      let remaining: number | null = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const value = await readClientKey(PRE_V4)
        if (value === undefined) break
        const next = await withoutIds(value, ids, scope)
        const heldHere = gate.imports.held.find((entry) => entry.inboxKey === PRE_V4)
        remaining = heldHere ? await stillWaiting(handle, next, heldHere.reason, lib, gate.imports) : null
        if (next === value) break
        const wrote = await writeClient(async (records) => {
          if (!sameRaw(await idbRequest(records.get(PRE_V4)), value)) return false
          records.put(next, PRE_V4)
          return true
        })
        if (wrote) {
          outcome.preV4 = true
          break
        }
      }
      // A held `pre-v4` says how many memoirs wait in it: that is now fewer (and none ends the notice). Compared with what
      // the key holds, not with what this run removed, so a run that was cut after the rewrite brings it right.
      const left = remaining
      if (left !== null && gate.imports.held.some((entry) => entry.inboxKey === PRE_V4 && entry.count !== left)) {
        await writeMeta(handle, 'scrub', ({ imports, notices }) => {
          const held = imports.held.flatMap((entry) => (entry.inboxKey !== PRE_V4 ? [entry] : left > 0 ? [{ ...entry, count: left }] : []))
          const nextImports = { ...imports, held }
          return { imports: nextImports, notices: withHeldNotice(notices, nextImports) }
        })
      }

      // Held snapshots: written as a new inbox key without the ids, then the old key is deleted. Never edited in place.
      await dropDangling(handle, await peekClient(false))
      for (const entry of (await readState(handle)).imports?.held ?? []) {
        signal?.throwIfAborted()
        if (entry.inboxKey === PRE_V4) continue
        const value = await readClientKey(entry.inboxKey)
        if (value === undefined) continue
        const next = await withoutIds(value, ids, scope)
        if (next === value) continue
        const count = await stillWaiting(handle, next, entry.reason, lib, gate.imports)
        if (count === 0) {
          // Nothing readable waits in it any more, so the key goes; what could not be read must not go with it (a held snapshot
          // keeps its unreadable records in place, they were never salvaged). The same records, the same salvage keys: a repeat adds nothing.
          // This is written before `writeClient` checks that the key is still `value` (`sameRaw`), on purpose and safely: salvage is keyed by
          // content, so a pass that then finds the key gone or changed (and redoes it next run) adds the same records again as nothing, and
          // nothing is lost if the next lines never run (the key then still holds them). A Delete all cannot slip in between: it holds the
          // library lock, or with no Web Locks the lease, which `fence` reads in this very transaction (a lost lease ends the run before the write).
          const unreadable = splitSnapshot(next, 'inbox').salvage
          if (unreadable.length > 0) await library.salvage(unreadable, undefined, { inTransaction: (tx) => fence?.(tx, 'scrub') })
        }
        const target = (await inboxCandidates('scrub', `${entry.inboxKey}\n${[...ids].sort().join(',')}`))[0]
        // The new key is held before it exists and the old entry is dropped after the old key is gone: a crash anywhere
        // leaves every key that holds something either held or absent.
        await writeMeta(handle, 'scrub', ({ imports, notices }) => {
          const held = imports.held.filter((other) => other.inboxKey !== target)
          if (count > 0) held.push({ inboxKey: target, reason: entry.reason, count })
          const nextImports = { ...imports, held }
          return { imports: nextImports, notices: withHeldNotice(notices, nextImports) }
        })
        // The source is checked in the same transaction: a key that is gone (a Delete all took it) is not written back under a new name.
        const rewritten = await writeClient(async (records) => {
          if (!sameRaw(await idbRequest(records.get(entry.inboxKey)), value)) return false
          if (count > 0 && (await idbRequest(records.getKey(target))) === undefined) records.put(next, target)
          records.delete(entry.inboxKey)
          return true
        })
        // Gone or changed: nothing was written, and the entries the two steps made are dropped by the next look (dangling).
        if (!rewritten) continue
        await writeMeta(handle, 'scrub', ({ imports, notices }) => {
          const nextImports = { ...imports, held: imports.held.filter((other) => other.inboxKey !== entry.inboxKey) }
          return { imports: nextImports, notices: withHeldNotice(notices, nextImports) }
        })
        outcome.held += 1
      }

      // Salvage: the matching records and their entries in `meta['salvage-index']`, in one transaction.
      signal?.throwIfAborted()
      outcome.salvage = await handle.write([STORE_SALVAGE], async (tx) => {
        await fence?.(tx, 'scrub')
        const metas = tx.objectStore(STORE_META)
        const salvage = tx.objectStore(STORE_SALVAGE)
        const listed: unknown = await idbRequest(metas.get(SALVAGE_INDEX_KEY))
        const index = Array.isArray(listed) ? listed.filter((entry): entry is Record<string, unknown> => isRecord(entry) && typeof entry.key === 'string') : []
        const doomed = new Set<string>(copies.keys)
        for (const entry of index) if (typeof entry.id === 'string' && ids.has(entry.id)) doomed.add(entry.key as string)
        // An index that lists fewer records than the store holds (3c rebuilds it on the next salvage) must not hide one.
        const count = (await idbRequest(salvage.count())) as number
        if (!Array.isArray(listed) || index.length < count) {
          const request = salvage.openCursor()
          for (;;) {
            const cursor = await idbRequest(request)
            if (!cursor) break
            const value: unknown = cursor.value
            if (isRecord(value) && typeof value.key === 'string' && typeof value.id === 'string' && ids.has(value.id)) doomed.add(value.key)
            cursor.continue()
          }
        }
        if (doomed.size === 0) return 0
        for (const key of doomed) salvage.delete(key)
        if (Array.isArray(listed)) metas.put(index.filter((entry) => !doomed.has(entry.key as string)), SALVAGE_INDEX_KEY)
        return doomed.size
      })

      // The first retire is still owed (the migration committed, then stopped before the retire, and nothing has run it since): the live
      // record is an older build's write that holds these ids, and the retire is about to copy it whole into `pre-v4`, which this scrub
      // has not seen. The ids stay on the lists, and the scrub that follows that retire takes them out of the copy. (The salvage and
      // held snapshots above were scrubbed as usual; a repeat finds nothing more to do there.)
      const view = await peekClient(true)
      const preV4Owed = view.live !== undefined && !isSentinel(view.live) && !view.hasPreV4 && gate.imports.preV4 === 'none'
      // Done: these ids are off the lists (what stays is the tombstone, the long memory). An id added meanwhile stays.
      if (preV4Owed) return { result: 'done', ...outcome }
      await handle.write([], async (tx) => {
        await fence?.(tx, 'scrub')
        const metas = tx.objectStore(STORE_META)
        const imports = importsOf(await idbRequest(metas.get(IMPORTS_KEY)))
        if (!imports) throw new ImportsStop('damaged')
        metas.put({ ...imports, scrub: imports.scrub.filter((id) => !ids.has(id)) }, IMPORTS_KEY)
        const left = strings(await idbRequest(metas.get(SCRUB_KEY))).filter((id) => !ids.has(id))
        if (left.length > 0) metas.put(left, SCRUB_KEY)
        else metas.delete(SCRUB_KEY)
      })
    } catch (error) {
      if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
      throw error
    }
    return { result: 'done', ...outcome }
  }

  // --- answers

  /** `pre-v4` without the memoirs a held entry waits on (the ones the watermark kept out), rewritten in place in one put. */
  async function dropHeldFromPreV4(reason: 'older-than-clear' | 'stale-source', lib: LibraryMeta | null): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const value = await readClientKey(PRE_V4)
      if (value === undefined) return
      const next = await withoutWhere(value, (_id, memoir) => memoir !== null && isHeldMemoir(reason, lib, memoir))
      if (next === value) return
      const wrote = await writeClient(async (records) => {
        if (!sameRaw(await idbRequest(records.get(PRE_V4)), value)) return false
        records.put(next, PRE_V4)
        return true
      })
      if (wrote) return
    }
  }

  async function answerHeld(handle: LibraryHandle, answer: 'add' | 'remove', signal?: AbortSignal): Promise<AnswerOutcome> {
    const gate = await ready(handle)
    if (typeof gate === 'string') return { result: 'skipped', reason: gate }
    if (!gate.state.notices.some((notice) => notice.kind === 'old-held' && notice.state === 'open') && gate.imports.held.length === 0) {
      return { result: 'skipped', reason: 'no-notice' }
    }
    const totals = emptyTotals()
    let count = 0
    try {
      for (const entry of gate.imports.held) {
        signal?.throwIfAborted()
        const isPreV4 = entry.inboxKey === PRE_V4
        if (answer === 'add') {
          const value = await readClientKey(entry.inboxKey)
          if (value !== undefined) {
            await importSnapshot(handle, { key: entry.inboxKey, source: isPreV4 ? 'pre-v4' : 'inbox', value }, { clearedAt: gate.state.library?.clearedAt }, totals)
          }
          // The key goes first, then the entry: a crash between leaves an entry for a key that is gone, which is dropped.
          if (!isPreV4 && value !== undefined) await deleteInbox(entry.inboxKey)
        } else if (!isPreV4) {
          // Removing the held memoirs removes what was readable in the snapshot. What could not be read was never the person's answer
          // to give (the notice speaks of memoirs): it goes to salvage before the key goes, the same call the import and the scrub make.
          const value = await readClientKey(entry.inboxKey)
          if (value !== undefined) {
            const split = splitSnapshot(value, 'inbox')
            // A broken copy of a memoir that is being removed goes with it, as in the scrub (`withoutIds`): its title would sit in the
            // salvage index, unscrubbed, for a memoir the person said Remove to.
            const removing = new Set(split.items.map((item) => item.memoir.id))
            const unreadable = split.salvage.filter((input) => {
              const id = input.kind === 'unreadable-memoir' && isRecord(input.raw) ? describeUnreadableRecord(input.raw).id : null
              return !(id && removing.has(id))
            })
            if (unreadable.length > 0) await library.salvage(unreadable, undefined, { inTransaction: (tx) => fence?.(tx, 'answer') })
          }
          await deleteInbox(entry.inboxKey)
        } else {
          // `pre-v4` stays (it is the archive until C), but what the person removed must not stay in it: the held memoirs
          // are taken out in one put, so no title or text of them survives on disk.
          await dropHeldFromPreV4(entry.reason, gate.state.library)
        }
        await writeMeta(handle, 'answer', ({ imports }) => {
          const held = imports.held.filter((other) => other.inboxKey !== entry.inboxKey)
          // A `pre-v4` the person removed is not imported later either.
          const preV4 = isPreV4 && answer === 'remove' && (imports.preV4 === 'none' || imports.preV4 === 'pending') ? 'ignored' as const : imports.preV4
          return { imports: { ...imports, held, preV4 } }
        })
        count += 1
      }
      await writeMeta(handle, 'answer', ({ notices }) => ({
        notices: notices.map((notice) => (notice.kind === 'old-held' && notice.state === 'open' ? { ...notice, state: answer === 'add' ? 'added' as const : 'removed' as const } : notice)),
      }))
    } catch (error) {
      if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
      throw error
    }
    return { result: 'done', count, skipped: 0 }
  }

  async function answerRemoved(handle: LibraryHandle, answer: 'keep' | 'remove', signal?: AbortSignal): Promise<AnswerOutcome> {
    const gate = await ready(handle)
    if (typeof gate === 'string') return { result: 'skipped', reason: gate }
    const notice = gate.state.notices.find((entry) => entry.kind === 'old-removed' && entry.state === 'open')
    if (!notice || notice.kind !== 'old-removed') return { result: 'skipped', reason: 'no-notice' }
    let count = 0
    let skipped = 0
    try {
      if (answer === 'keep') {
        // The version that is kept: a different one (edited, restored) is a different question.
        const versions = await readTx(handle, [STORE_MEMOIRS], async (tx) => {
          const found: string[] = []
          for (const id of notice.ids) {
            const record: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(id))
            if (isRecord(record) && typeof record.updatedAt === 'string') found.push(declinedKey(id, record.updatedAt))
          }
          return found
        })
        await writeMeta(handle, 'answer', ({ imports, notices }) => ({
          imports: { ...imports, declined: [...new Set([...(imports.declined ?? []), ...versions])] },
          notices: notices.map((entry) => (entry.kind === 'old-removed' && entry.state === 'open' ? { ...entry, state: 'kept' as const } : entry)),
        }))
        return { result: 'done', count: notice.ids.length, skipped: 0 }
      }
      for (const id of notice.ids) {
        signal?.throwIfAborted()
        // Exactly the listed ids, and only a record nobody has edited since the notice was made (3.6: an edit is never discarded).
        const record = await readTx(handle, [STORE_MEMOIRS], async (tx) => (await idbRequest(tx.objectStore(STORE_MEMOIRS).get(id))) as unknown)
        if (record === undefined) continue
        const sourceTime = gate.imports.source[id]
        if (!isRecord(record) || typeof record.updatedAt !== 'string' || typeof record.rev !== 'number' || (sourceTime !== undefined && after(record.updatedAt, sourceTime))) {
          skipped += 1
          continue
        }
        const result = await library.remove(id, record.updatedAt, record.rev, signal, { inTransaction: (tx) => fence?.(tx, 'answer') })
        if (result.removed) count += 1
        else skipped += 1
      }
      await writeMeta(handle, 'answer', ({ notices }) => ({
        notices: notices.map((entry) => (entry.kind === 'old-removed' && entry.state === 'open' ? { ...entry, state: 'removed' as const } : entry)),
      }))
    } catch (error) {
      if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
      throw error
    }
    return { result: 'done', count, skipped }
  }

  // --- Release C's content check

  async function checkLocked(handle: LibraryHandle): Promise<ContentCheckOutcome> {
    const gate = await ready(handle)
    if (typeof gate === 'string') return { result: 'skipped', reason: gate }
    const problems: ContentCheckProblem[] = []
    const view = await peekClient(false)
    if (view.inboxKeys.length > 0) problems.push({ check: 'a', detail: `${view.inboxKeys.length} inbox key(s) are still there` })
    if (gate.imports.held.length > 0) problems.push({ check: 'a', detail: `${gate.imports.held.length} held snapshot(s) wait for an answer` })
    for (const notice of gate.state.notices) {
      if ((notice.kind === 'old-held' || notice.kind === 'old-removed' || notice.kind === 'old-delete-all') && notice.state === 'open') {
        problems.push({ check: 'a', detail: `the notice ${notice.kind} is open` })
      }
    }
    const value = view.hasPreV4 ? await readClientKey(PRE_V4) : undefined
    if (value !== undefined) {
      const missing = (await covered(handle, value, gate.imports)).missing
      if (missing.length > 0) problems.push({ check: 'b', detail: `not in the library: ${missing.join(', ')}` })
      const split = splitSnapshot(value, 'pre-v4')
      const salvageKeys = await readTx(handle, [STORE_SALVAGE], async (tx) => {
        const keys = (await idbRequest(tx.objectStore(STORE_SALVAGE).getAllKeys())) as unknown[]
        return new Set(keys.filter((key): key is string => typeof key === 'string'))
      })
      for (const input of split.salvage) {
        const keys = await Promise.all((['unreadable-memoir', 'unparsed-archive', 'duplicate-id'] as const).map((kind) => salvageKey(kind, input.raw)))
        if (!keys.some((key) => salvageKeys.has(key))) {
          let label = 'a value'
          try {
            label = canonicalJson(describeUnreadableRecord(input.raw)).slice(0, 80)
          } catch {
            // The label is only for the person who reads the problem.
          }
          problems.push({ check: 'b2', detail: `an unreadable value is not in salvage (${label})` })
        }
      }
    }
    return { result: 'done', ok: problems.length === 0, problems }
  }

  return {
    run({ signal } = {}) {
      return locked((handle) => runLocked(handle, signal), signal)
    },

    async onCommitted() {
      // Under the migration's lock: it must not take it again. A failure here is the migration's `retireError`, and so is a
      // stop (the lease went to another run, a Delete all began): the result says so, and the retire is still owed.
      return step<ImportsHookOutcome>(async (handle) => {
        const gate = await ready(handle)
        if (typeof gate === 'string') return { result: 'skipped', reason: gate }
        try {
          await collectLive(handle)
        } catch (error) {
          if (error instanceof ImportsStop) return { result: 'skipped', reason: error.reason }
          throw error
        }
        return { result: 'done' }
      })
    },

    scrub({ signal } = {}) {
      return locked((handle) => scrubLocked(handle, signal), signal)
    },

    answerOldHeld(answer, { signal } = {}) {
      return locked((handle) => answerHeld(handle, answer, signal), signal)
    },

    answerOldRemoved(answer, { signal } = {}) {
      return locked((handle) => answerRemoved(handle, answer, signal), signal)
    },

    contentCheck({ signal } = {}) {
      return locked((handle) => checkLocked(handle), signal)
    },
  }
}
