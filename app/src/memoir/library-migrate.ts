import { createId } from './ids.ts'
import { CLIENT_TIMEOUT_MS, ClientTimeoutError, isSentinel, MIGRATION_ATTEMPTS_KEY, MIGRATION_BLOCKED_KEY } from './library-clear.ts'
import {
  createLibrary,
  footprint,
  IMPORTS_KEY,
  NOTICES_KEY,
  RESTORED_COPIES_KEY,
  SALVAGE_INDEX_KEY,
  SCRUB_KEY,
} from './library-ops.ts'
import type { SalvageInput } from './library-ops.ts'
import { isLeaseError, LibraryLeaseBusyError, selectExclusion, withExclusion } from './library-lease.ts'
import type { LeaseControl } from './library-lease.ts'
import {
  assetHash,
  CLEAR_INTENT_KEY,
  CLEAR_RECEIPT_KEY,
  hydrateBody,
  idbRequest,
  idbTransactionDone,
  isLibraryPendingClearMarker,
  LIBRARY_META_KEY,
  LIBRARY_PENDING_CLEAR_KEY,
  libraryGate,
  LibraryClearPendingError,
  LibraryOpenError,
  LibraryReadOnlyError,
  MIGRATION_KEY,
  newLibraryMeta,
  oldFormatRecord,
  recordFromStored,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  storedRefs,
} from './library-store.ts'
import type {
  BuiltRecord,
  ImportsState,
  LibraryGate,
  LibraryHandle,
  LibraryMeta,
  LibraryStore,
  LibraryStoreName,
  LockRequester,
  MemoirRecord,
  MigrationState,
  Notice,
  SalvageRecord,
  SourceFingerprint,
} from './library-store.ts'
import { canonicalJson, sha256Hex } from './salvage-key.ts'
import { isOldPendingClearMarker, OLD_LAYOUT, storedRecords, updateArchiveLockHeld } from './storage.ts'
import { BUILD, hasSealedKey, NOTICE_MEMOIR_ID, readStoredRecord, unwrapStoredRecord } from './stored-records.ts'
import type { Memoir } from './types.ts'

/**
 * Phase 4a of docs/19 (storage that grows), 3.5: the migration that copies the old library (`memoir.client`) into
 * `memoir.library`, verifies it, and commits it, so the new library becomes authoritative.
 *
 *   gates -> attempt (counted and persisted) -> source -> plan -> quota check -> salvage -> batches (each written,
 *   then read back and compared raw against raw, then released) -> final verify -> one commit transaction
 *
 * Everything before the commit is a copy that can be thrown away; the old record is never written by this module
 * except through today's own reconcile pass (3.5 step 1). The commit is one transaction in `memoir.library`. What
 * follows it, retiring the old record (3.5 step 6, 3.6), is 4b: `onCommitted` is the seam, and the sentinel and
 * `sentinelAt` are written there, not here.
 *
 * **One lock.** The whole run takes the Web Lock `memoir.archive` once (`withLibraryLock`) and never again: Web Locks
 * are not reentrant (3.1). The old layout is touched through lock-free reads (`readOld`) and
 * `updateArchiveLockHeld`; the salvage store goes through a `Library` made with `locks: null`. Without
 * `navigator.locks` it runs under the lease of 4c (`library-lease.ts`): `fence` is the lease's fence unless the caller gave one,
 * a run that finds another holder reports `skipped: 'superseded'`, and so does one that was taken over from.
 */

// ---------------------------------------------------------------------------------------------------
// Tunables

/** A batch is about 25 memoirs or 24 MB, whichever comes first (3.5 step 3). */
export const BATCH_MEMOIRS = 25
export const BATCH_BYTES = 24 * 1024 * 1024
/** Unfinished attempts after which the next try waits (3.5): 1 day after 2, 3 days after 3, and a stop after 4. */
export const BACKOFF_DAYS: Readonly<Record<number, number>> = { 2: 1, 3: 3 }
export const MAX_ATTEMPTS = 4
/** `quota - usage` must be at least this many times the old record: the new copy, then `pre-v4` (3.5). */
export const QUOTA_FACTOR = 2.2
const DAY_MS = 86_400_000

export { MIGRATION_ATTEMPTS_KEY, MIGRATION_BLOCKED_KEY }

// ---------------------------------------------------------------------------------------------------
// Public types

type SalvageSource = SalvageRecord['source']

export type MigrationSkipReason =
  /** The library is already authoritative: not a migration (3.6 takes over). */
  | 'authoritative'
  /** A Delete all of the new layout has begun and is not finished (3.11): never migrate meanwhile. */
  | 'clear-pending'
  /** An older build's Delete all is waiting for its replay in `memoir.client`: copying now would bring the library back. */
  | 'old-clear-pending'
  | 'newer-format'
  | 'unreadable-meta'
  /** No IndexedDB, or `memoir.library` cannot be opened here. A device without IndexedDB never migrates. */
  | 'unavailable'
  /** Another run changed the state under this one (a tab without Web Locks): it stopped without writing more. */
  | 'superseded'

export type MigrationOutcome =
  | {
      result: 'committed'
      migrationId: string
      origin: LibraryMeta['origin']
      /** Where the data came from: the live record, a sentinel's `pre-v4` and inbox keys, or nothing (an empty library). */
      sourceKind: 'live' | 'sentinel' | 'missing'
      source: SourceFingerprint
      /** Memoir records written to the library. */
      copied: number
      /** Later memoirs of a repeated id that went under a fresh id. */
      renamed: number
      /** Values kept verbatim in `salvage` (unreadable records, spare-copy values, the originals of renamed memoirs). */
      salvaged: number
      stats: LibraryMeta['stats']
      notices: Array<'library-rebuilt' | 'library-not-found'>
      /** The localStorage fallback keys that are still there: 4b collects them (3.6 step 4). */
      localFallbackKeys: string[]
      /**
       * `onCommitted` ran and finished. False when there was no hook or it failed (the commit stands either way; the
       * error is swallowed). 5a reads it: a library that is authoritative with `retired: false` still owes the retire step.
       */
      retired: boolean
      /** The name of the error `onCommitted` ended with, when it did. */
      retireError?: string
    }
  | { result: 'skipped'; reason: MigrationSkipReason }
  /** Too soon after the last unfinished attempt (3.5 back-off). */
  | { result: 'waiting'; attempts: number; retryAfter: string }
  | { result: 'blocked'; reason: 'quota' | 'memory' | 'verify-failed' | 'error'; attempts: number; detail?: string; retryAfter?: string }

export type MigrationStatus = {
  gate: LibraryGate
  /** `meta['library'].authoritative`; null when there is no readable record. */
  authoritative: boolean | null
  migration: MigrationState | null
  /** Unfinished attempts, from the state and the localStorage mirror (the larger). */
  attempts: number
  /** When the back-off allows the next attempt, or null. */
  nextAttemptAt: string | null
  /** `memoir.migration.blocked.v1` is set. */
  blockedFlag: boolean
}

export type CommittedInfo = {
  migrationId: string
  source: SourceFingerprint
  sourceKind: 'live' | 'sentinel' | 'missing'
  origin: LibraryMeta['origin']
}

export type MigrationProgress = { phase: 'reading' | 'copying' | 'verifying' | 'committing'; copied: number; total: number }

export type LibraryMigrationOptions = {
  store: LibraryStore
  /**
   * `navigator.locks` or a stand-in. Default: the global one; **when there is none the run takes the lease** (4c, 3.5).
   * `null` says the caller excludes others already: no lock and no lease.
   */
  locks?: LockRequester | null
  /** Only with no lock manager: the lease to use (default the page's, `libraryLeaseFor(store)`); `null` for none. A test gives one with its own clock. */
  lease?: LeaseControl | null
  /** Where `memoir.client` is. Default: the global `indexedDB`, when there is one. */
  indexedDB?: IDBFactory | null
  /** For the inbox keys of `memoir.client` and the asset range. Default: the global one. */
  IDBKeyRange?: typeof IDBKeyRange
  /** The localStorage of the mirrors and markers; `null` for none. Default: `window.localStorage`, when it can be reached. */
  localStorage?: Storage | null
  /** `navigator.storage.estimate`; `null` or missing means the quota check is skipped (older iOS WebViews). Default: the global one. */
  estimate?: (() => Promise<{ usage?: number; quota?: number }>) | null
  now?: () => Date
  today?: () => string
  createId?: () => string
  build?: string
  batchMemoirs?: number
  batchBytes?: number
  /** How long an open of `memoir.client` is waited for (the lock is held meanwhile). Default `CLIENT_TIMEOUT_MS`. */
  clientTimeoutMs?: number
  /**
   * Step 1 of 3.5: folds a newer localStorage fallback into the old record. Default: today's own `updateArchive`
   * identity pass, lock-held variant. A failure never stops the migration (the keys stay for 4b).
   */
  reconcile?: (() => Promise<unknown>) | null
  /**
   * Called inside every transaction that writes the library for this run (start, each batch and each salvage write as
   * `'batch'`, the block-and-clear as `'block'`, the commit, and the take-back of an attempt); throw to abort. Default: with
   * no Web Locks, the lease's fence (4c: reads `meta['lease']` in that transaction, throws unless it is this run's, and
   * renews it); otherwise none. A lease error ends the run as `skipped: 'superseded'`; any other throw counts as an
   * unfinished attempt and rejects the run.
   */
  fence?: (tx: IDBTransaction, step: 'start' | 'batch' | 'commit' | 'block') => Promise<void> | void
  /** Runs under the library lock, like everything in a run: it must not call anything that takes the lock (not reentrant). */
  onProgress?: (progress: MigrationProgress) => Promise<void> | void
  /**
   * The seam for 4b: runs under the same lock, right after the commit and the removal of the mirrors, so the retire
   * step can run without asking for the lock again. It must write the sentinel with `sentinelAt` (3.11, as built).
   * Like `onProgress` it runs under the lock and must not take it again. An error here is swallowed: the commit is
   * durable and 4b's own run finishes the retire; the result says so (`retired: false`, `retireError`). A hook that stopped
   * without an error (the imports' `onCommitted` does: the lease went to another run, a Delete all began) says so by
   * returning `{ result: 'skipped', reason }`: that too is `retired: false`, with the reason as `retireError`.
   */
  onCommitted?: (info: CommittedInfo) => Promise<CommittedHookResult | void> | CommittedHookResult | void
}

/** What a `onCommitted` hook may return: a stop that is not an error. Anything else (nothing, or `{ result: 'done' }`) is finished. */
export type CommittedHookResult = { result: 'done' } | { result: 'skipped'; reason: string }

export type LibraryMigration = {
  /**
   * Runs the migration once, under the library lock. `retry` is the "Try again" button of a blocked migration: it
   * clears the block and the attempt count. Resolves with an outcome for everything expected (skipped, waiting,
   * blocked, committed); rejects for what is not (a failed read, a connection that keeps dropping), and that run
   * stays counted as unfinished.
   */
  migrate(options?: { retry?: boolean; signal?: AbortSignal }): Promise<MigrationOutcome>
  /** For Settings and the banner. Reads without the lock. */
  status(): Promise<MigrationStatus>
}

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
}

function isQuotaError(error: unknown): boolean {
  for (let depth = 0; depth < 5 && typeof error === 'object' && error !== null; depth += 1) {
    if (errorName(error) === 'QuotaExceededError') return true
    error = (error as { cause?: unknown }).cause
  }
  return false
}

/** An error that says the connection went away under a step: the step is repeated once on a new connection. */
function isDropped(error: unknown): boolean {
  return (error instanceof LibraryOpenError && error.reason === 'closed') || errorName(error) === 'AbortError'
}

/** Thrown inside a transaction to stop the run without an error: the state is not what this run expects. */
class MigrationStop extends Error {
  readonly reason: 'authoritative' | 'superseded'

  constructor(reason: 'authoritative' | 'superseded') {
    super(`The migration stopped: ${reason}.`)
    this.name = 'MigrationStop'
    this.reason = reason
  }
}

/** Raw against raw, as 3.5 step 4 asks: every key and every value, no `parseMemoir` in between. */
export function sameRaw(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => sameRaw(entry, right[index]))
  }
  const plain = (value: object) => {
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }
  if (!plain(left) || !plain(right)) {
    // A Date, a typed array or the like (nothing the app writes): compare by the canonical text, or not equal.
    try {
      return canonicalJson(left) === canonicalJson(right)
    } catch {
      return false
    }
  }
  const a = left as Record<string, unknown>
  const b = right as Record<string, unknown>
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameRaw(a[key], b[key]))
}

/** About how many bytes a value takes: the length of every string, plus a little for each node. Cheap: no serialising. */
export function approxBytes(value: unknown): number {
  let total = 0
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const item = stack.pop()
    if (typeof item === 'string') total += item.length
    else if (typeof item === 'number' || typeof item === 'boolean' || typeof item === 'bigint') total += 8
    else if (Array.isArray(item)) {
      total += 8
      for (const entry of item) stack.push(entry)
    } else if (typeof item === 'object' && item !== null) {
      total += 16
      for (const [key, entry] of Object.entries(item)) {
        total += key.length
        stack.push(entry)
      }
    }
  }
  return total
}

function parseTime(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN
}

/** Newer wins; an unreadable time falls back to the text; a tie goes to `later`. */
function isNewer(candidate: string, current: string): boolean {
  const left = Date.parse(candidate)
  const right = Date.parse(current)
  if (Number.isNaN(left) || Number.isNaN(right)) return candidate >= current
  return left >= right
}

function sameTime(left: string, right: string): boolean {
  const a = Date.parse(left)
  const b = Date.parse(right)
  return Number.isNaN(a) || Number.isNaN(b) ? left === right : a === b
}

/**
 * The old data does not add up against its own plan: a bug or a source that changed under the run, never a state of the
 * device. Retrying cannot help, so the run blocks (`'error'`, the copy cleared) instead of counting as an unfinished attempt.
 */
export class MigrationInconsistentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationInconsistentError'
  }
}

/** A v4-shaped id from a hash, so a renamed memoir gets the same id on every attempt (a resume must find its own copy). */
export function uuidFromHash(hash: string): string {
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

export function withId(raw: unknown, id: string): unknown {
  if (!isRecord(raw)) return raw
  if (hasSealedKey(raw) && isRecord(raw.sealed) && isRecord(raw.sealed.memoir)) {
    return { ...raw, id, sealed: { ...raw.sealed, memoir: { ...raw.sealed.memoir, id } } }
  }
  return { ...raw, id }
}

/**
 * What names a memoir by what the app can see of it: SHA-256 of the canonical text of the parsed memoir, each data
 * string standing as its size and content hash (never the data). The `key` of `imports.renamed` (3.2).
 */
export async function memoirKey(memoir: Memoir): Promise<string> {
  const stand = { ...memoir, assets: memoir.assets.map((asset) => ({ ...asset, dataUrl: `asset:${asset.dataUrl.length}:${assetHash('photo', asset.dataUrl)}` })) }
  if (memoir.musicTrack?.kind === 'audio') {
    Object.assign(stand, { musicTrack: { ...memoir.musicTrack, dataUrl: `audio:${memoir.musicTrack.dataUrl.length}:${assetHash('audio', memoir.musicTrack.dataUrl)}` } })
  }
  if (memoir.voiceNote) {
    Object.assign(stand, { voiceNote: { ...memoir.voiceNote, dataUrl: `audio:${memoir.voiceNote.dataUrl.length}:${assetHash('audio', memoir.voiceNote.dataUrl)}` } })
  }
  return sha256Hex(canonicalJson(stand))
}

/** The values of the spare copy `memoir.archive.corrupt`: an array is its values, anything else is one value. */
function corruptValues(corrupt: unknown): unknown[] {
  return corrupt === undefined ? [] : Array.isArray(corrupt) ? [...corrupt] : [corrupt]
}

/** A spare-copy value as a line of the `ids` hash: a changed, added or removed value changes the fingerprint. */
async function corruptLine(value: unknown): Promise<string> {
  try {
    return `corrupt@${await sha256Hex(canonicalJson(value))}`
  } catch {
    return 'corrupt@unhashable'
  }
}

/**
 * The `SourceFingerprint` of an old-layout record (a version 2 or 3 envelope or a bare array): the newest
 * `updatedAt`, the number of readable and of unreadable records, and a hash of the sorted `id@updatedAt` lines of
 * the readable ones, the reserved notice memoir included. `corrupt` is the raw value of `memoir.archive.corrupt`
 * (the old build's spare copy), when there is one: each of its values counts as unreadable and adds a
 * `corrupt@<hash of the value>` line, so a spare copy that changed is a change. 4b computes the same for the live
 * record at retire (3.6 "Re-check at retire"): equal to the migration's means nothing was written since.
 */
export async function fingerprintOldRecord(value: unknown, corrupt?: unknown): Promise<SourceFingerprint> {
  const records = storedRecords(value) ?? []
  const lines: string[] = []
  let unreadable = 0
  for (const raw of records) {
    const item = readStoredRecord(raw)
    if (item) lines.push(`${item.memoir.id}@${item.memoir.updatedAt}`)
    else unreadable += 1
  }
  if (storedRecords(value) === null && value !== undefined) unreadable += 1
  const spare = corruptValues(corrupt)
  const extra = await Promise.all(spare.map(corruptLine))
  return {
    updatedAt: isRecord(value) && typeof value.updatedAt === 'string' ? value.updatedAt : '',
    count: lines.length,
    unreadable: unreadable + spare.length,
    ids: await sha256Hex([...lines, ...extra].sort().join('\n')),
  }
}

const PLACEHOLDER_FINGERPRINT: SourceFingerprint = { updatedAt: '', count: 0, unreadable: 0, ids: '' }

function sameFingerprint(left: SourceFingerprint, right: SourceFingerprint): boolean {
  return left.updatedAt === right.updatedAt && left.count === right.count && left.unreadable === right.unreadable && left.ids === right.ids
}

type Copying = Extract<MigrationState, { state: 'copying' }>

function isCopying(value: unknown): value is Copying {
  return isRecord(value) && value.state === 'copying' && typeof value.id === 'string'
    && typeof value.attempts === 'number' && isRecord(value.source) && typeof value.source.ids === 'string'
}

// ---------------------------------------------------------------------------------------------------
// The plan: what the old record holds, decided before anything is copied (3.5 step 2)

/** One record of an old-layout container, found by its place so it can be let go of once it is copied. */
type Slot = { list: unknown[]; index: number }

type Light = {
  slot: Slot
  origin: SalvageSource
  id: string
  updatedAt: string
  /** Top-level field names of the unwrapped record (`imports.seen`). */
  fields: string[]
  bytes: number
}

type PlanEntry = Light & {
  /** The id in the library. */
  libraryId: string
  kind: 'keeper' | 'renamed'
}

type Container = { origin: SalvageSource; value: unknown; records: unknown[] | null }

type Plan = {
  entries: PlanEntry[]
  salvage: SalvageInput[]
  fingerprint: SourceFingerprint
  source: Record<string, string>
  seen: Record<string, string[]>
  renamed: ImportsState['renamed']
  /** The readable records of the old data in all: `notice + identical + entries + superseded`. */
  accounting: { readable: number; notice: number; identical: number; superseded: number }
  bytes: number
}

function unreadableItem(raw: unknown, source: SalvageSource): SalvageInput {
  const sealed = isRecord(raw) && ('sealed' in raw || 'sealedUntil' in raw)
  return {
    kind: 'unreadable-memoir',
    source,
    reason: sealed ? 'A sealed record this build cannot read.' : 'Not a record this build reads as a memoir.',
    raw,
  }
}

async function buildPlan(containers: readonly Container[], corrupt: readonly unknown[]): Promise<Plan> {
  const salvage: SalvageInput[] = []
  const lines: string[] = []
  const perContainer: Light[][] = []
  let unreadable = 0
  let updatedAt = ''

  for (const container of containers) {
    const lights: Light[] = []
    perContainer.push(lights)
    if (isRecord(container.value) && typeof container.value.updatedAt === 'string' && isNewer(container.value.updatedAt, updatedAt)) {
      updatedAt = container.value.updatedAt
    }
    if (container.records === null) {
      // A value that is neither an array nor a version 2 or 3 envelope: kept verbatim, as the old build kept it.
      if (container.value !== undefined) {
        salvage.push({ kind: 'unparsed-archive', source: container.origin, reason: 'Not a library record this build reads.', raw: container.value })
        unreadable += 1
      }
      continue
    }
    const records = container.records
    for (let index = 0; index < records.length; index += 1) {
      const raw = records[index]
      const item = readStoredRecord(raw)
      if (!item) {
        salvage.push(unreadableItem(raw, container.origin))
        unreadable += 1
        records[index] = undefined
        continue
      }
      const body = unwrapStoredRecord(raw)
      lines.push(`${item.memoir.id}@${item.memoir.updatedAt}`)
      lights.push({
        slot: { list: records, index },
        origin: container.origin,
        id: item.memoir.id,
        updatedAt: item.memoir.updatedAt,
        fields: isRecord(body) ? Object.keys(body) : [],
        bytes: approxBytes(raw),
      })
    }
  }
  const spareLines: string[] = []
  for (const value of corrupt) {
    salvage.push({ kind: 'unparsed-archive', source: 'idb:memoir.archive.corrupt', reason: 'A value the old build kept as a spare copy.', raw: value })
    spareLines.push(await corruptLine(value))
    unreadable += 1
  }

  const everyId = new Set<string>(perContainer.flatMap((lights) => lights.map(({ id }) => id)))
  const derived = new Map<string, string>()
  const winners = new Map<string, PlanEntry>()
  const renamed: ImportsState['renamed'] = []
  const renamedSeen = new Set<string>()
  const accounting = { readable: lines.length, notice: 0, identical: 0, superseded: 0 }

  const consider = (entry: PlanEntry) => {
    const held = winners.get(entry.libraryId)
    accounting.superseded += held ? 1 : 0
    if (!held) {
      winners.set(entry.libraryId, entry)
      return
    }
    // The newer version of one id wins, a tie goes to the later container; the other is an older copy of the same memoir.
    // An older copy is dropped. A tie with different content is two versions nobody can order: the loser is kept verbatim.
    const wins = isNewer(entry.updatedAt, held.updatedAt)
    if (sameTime(entry.updatedAt, held.updatedAt)) {
      const heldRaw = held.slot.list[held.slot.index]
      const entryRaw = entry.slot.list[entry.slot.index]
      if (!sameRaw(heldRaw, entryRaw)) {
        const loser = wins ? held : entry
        salvage.push({
          kind: 'duplicate-id',
          source: loser.origin,
          reason: 'Two copies of this memoir had the same time but differ; the other one is in the library.',
          raw: wins ? heldRaw : entryRaw,
        })
      }
    }
    if (wins) winners.set(entry.libraryId, entry)
  }

  for (const lights of perContainer) {
    const first = new Map<string, Light>()
    const distinct = new Map<string, Light[]>()
    const keeperKeys = new Map<string, string>()
    for (const light of lights) {
      if (light.id === NOTICE_MEMOIR_ID) {
        // Never a memoir of the library (merge and each refuse it too). It stays in the fingerprint, so an old build
        // editing it shows at retire (4b), and the old record itself is not touched by 4a.
        accounting.notice += 1
        continue
      }
      const earlier = first.get(light.id)
      if (!earlier) {
        first.set(light.id, light)
        distinct.set(light.id, [light])
        consider({ ...light, libraryId: light.id, kind: 'keeper' })
        continue
      }
      // A later record with an id already taken (`mergeLibrary` can meet them): nothing is dropped. The original raw goes
      // to salvage; a copy that differs from every earlier one is also added under a fresh id (3.4).
      const raw = light.slot.list[light.slot.index]
      salvage.push({ kind: 'duplicate-id', source: light.origin, reason: 'Another memoir in the old library had this id.', raw })
      const seenBefore = distinct.get(light.id) ?? []
      if (seenBefore.some((other) => sameRaw(other.slot.list[other.slot.index], raw))) {
        accounting.identical += 1
        light.slot.list[light.slot.index] = undefined
        continue
      }
      seenBefore.push(light)
      distinct.set(light.id, seenBefore)
      const memoir = readStoredRecord(raw)?.memoir
      if (!memoir) throw new MigrationInconsistentError('A record that read as a memoir a moment ago no longer does.')
      const key = await memoirKey(memoir)
      if (!keeperKeys.has(light.id)) {
        const keeper = readStoredRecord(earlier.slot.list[earlier.slot.index])?.memoir
        if (!keeper) throw new MigrationInconsistentError('A record that read as a memoir a moment ago no longer does.')
        const keeperKey = await memoirKey(keeper)
        keeperKeys.set(light.id, keeperKey)
        const marker = `${light.id}\n${keeperKey}\n`
        if (!renamedSeen.has(marker)) {
          renamedSeen.add(marker)
          renamed.push({ oldId: light.id, newId: null, updatedAt: earlier.updatedAt, key: keeperKey })
        }
      }
      const memo = `${light.id}\n${key}`
      let libraryId = derived.get(memo)
      if (!libraryId) {
        for (let counter = 0; ; counter += 1) {
          const candidate = uuidFromHash(await sha256Hex(`${memo}\n${counter}`))
          if (!everyId.has(candidate)) {
            libraryId = candidate
            break
          }
        }
        derived.set(memo, libraryId)
        everyId.add(libraryId)
      }
      const marker = `${light.id}\n${libraryId}\n${key}`
      if (!renamedSeen.has(marker)) {
        renamedSeen.add(marker)
        renamed.push({ oldId: light.id, newId: libraryId, updatedAt: light.updatedAt, key })
      }
      consider({ ...light, libraryId, kind: 'renamed' })
    }
  }

  const entries = [...winners.values()]
  // What will not be copied is let go of now (an older version of an id, the notice memoir); the rest, as each batch is done.
  const kept = new Set(entries.map((entry) => entry.slot))
  for (const light of perContainer.flat()) {
    if (!kept.has(light.slot)) light.slot.list[light.slot.index] = undefined
  }
  const source: Record<string, string> = {}
  const seen: Record<string, string[]> = {}
  for (const entry of entries) {
    if (entry.kind !== 'keeper') continue
    source[entry.libraryId] = entry.updatedAt
    seen[entry.libraryId] = entry.fields
  }
  return {
    entries,
    salvage,
    fingerprint: {
      updatedAt,
      count: lines.length,
      unreadable,
      ids: await sha256Hex([...lines, ...spareLines].sort().join('\n')),
    },
    source,
    seen,
    renamed,
    accounting,
    bytes: entries.reduce((total, entry) => total + entry.bytes, 0) + salvage.reduce((total, item) => total + approxBytes(item.raw), 0),
  }
}

// ---------------------------------------------------------------------------------------------------
// The old layout, read without a lock and without creating anything

type OldRead = {
  /** `memoir.client` exists (an open that would create it is aborted). */
  exists: boolean
  live: unknown
  corrupt: unknown
  /** The key of `memoir.archive.pre-v4` is present. */
  hasPreV4: boolean
  /** Read when there is a live record (a sentinel or not); with no live record `pre-v4` is not a source (3.5 source table). */
  preV4: unknown
  inbox: Array<{ key: string; value: unknown }>
}

const NOTHING_OLD: OldRead = { exists: false, live: undefined, corrupt: undefined, hasPreV4: false, preV4: undefined, inbox: [] }

// ---------------------------------------------------------------------------------------------------
// The migration

export function createLibraryMigration(options: LibraryMigrationOptions): LibraryMigration {
  const { store } = options
  const now = options.now ?? (() => new Date())
  const newId = options.createId ?? createId
  const build = options.build ?? BUILD
  const batchMemoirs = options.batchMemoirs ?? BATCH_MEMOIRS
  const batchBytes = options.batchBytes ?? BATCH_BYTES
  const clientTimeout = options.clientTimeoutMs ?? CLIENT_TIMEOUT_MS

  // The Web Lock when there is one, the lease only when there is not (3.1, 3.5).
  const exclusion = selectExclusion({ store, ...(options.locks !== undefined ? { locks: options.locks } : {}), ...(options.lease !== undefined ? { lease: options.lease } : {}) })
  const rawFence = options.fence ?? (exclusion.kind === 'lease' ? (tx: IDBTransaction, at: string) => exclusion.lease.fence(tx, at) : undefined)
  /** `rawFence`, with a lease that is not this run's turned into the stop of a replaced run. */
  const fence = rawFence
    ? async (tx: IDBTransaction, at: 'start' | 'batch' | 'commit' | 'block'): Promise<void> => {
        try {
          await rawFence(tx, at)
        } catch (error) {
          if (isLeaseError(error)) throw new MigrationStop('superseded')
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
    build,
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

  // --- the localStorage mirrors (3.5: in case the new database is what is broken)

  type Mirror = { attempts: number; at: string | null; id: string | null }

  function readMirror(): Mirror | null {
    let raw: string | null
    try {
      raw = local()?.getItem(MIGRATION_ATTEMPTS_KEY) ?? null
    } catch {
      return null
    }
    if (raw === null) return null
    let parsed: unknown = raw
    try {
      parsed = JSON.parse(raw)
    } catch {
      // A bare number is read too.
    }
    if (typeof parsed === 'number' && Number.isFinite(parsed)) return { attempts: Math.max(0, Math.floor(parsed)), at: null, id: null }
    if (isRecord(parsed) && typeof parsed.attempts === 'number' && Number.isFinite(parsed.attempts)) {
      return {
        attempts: Math.max(0, Math.floor(parsed.attempts)),
        at: typeof parsed.at === 'string' ? parsed.at : null,
        id: typeof parsed.id === 'string' ? parsed.id : null,
      }
    }
    return null
  }

  function writeMirror(mirror: { attempts: number; at: string; id: string }): void {
    try {
      local()?.setItem(MIGRATION_ATTEMPTS_KEY, JSON.stringify({ v: 1, ...mirror }))
    } catch {
      // The attempt is also counted in `meta['migration']`.
    }
  }

  function removeMirrors({ attempts = true, blocked = true } = {}): void {
    for (const [wanted, key] of [[attempts, MIGRATION_ATTEMPTS_KEY], [blocked, MIGRATION_BLOCKED_KEY]] as const) {
      if (!wanted) continue
      try {
        if (local()?.getItem(key) !== null) local()?.removeItem(key)
      } catch {
        // Nothing here may stop a migration, and a stale mirror is removed again by the next run.
      }
    }
  }

  function blockedFlag(): boolean {
    try {
      return local()?.getItem(MIGRATION_BLOCKED_KEY) != null
    } catch {
      return false
    }
  }

  /** The flag as stored (null when there is none or it cannot be read). */
  function blockedFlagRaw(): string | null {
    try {
      return local()?.getItem(MIGRATION_BLOCKED_KEY) ?? null
    } catch {
      return null
    }
  }

  /** The nonce of the run that set the flag (`id`), or null for one that carries none (an older build's, or a bare mark). */
  function blockedFlagId(raw: string | null): string | null {
    if (raw === null) return null
    try {
      const value: unknown = JSON.parse(raw)
      return isRecord(value) && typeof value.id === 'string' ? value.id : null
    } catch {
      return null
    }
  }

  /** The flag carries a nonce of the run that set it, so that only that run takes it back (4c review). */
  function setBlockedFlag(reason: string, id: string): void {
    try {
      local()?.setItem(MIGRATION_BLOCKED_KEY, JSON.stringify({ v: 1, reason, at: now().toISOString(), id }))
    } catch {
      // The meta record says it too, when it can be written.
    }
  }

  /** Takes back a flag this run set, and only that: one that another run has put since (a different id) is theirs. Puts back what it replaced. */
  function dropBlockedFlag(id: string, before: string | null): void {
    if (blockedFlagId(blockedFlagRaw()) !== id) return
    try {
      if (before !== null) local()?.setItem(MIGRATION_BLOCKED_KEY, before)
      else local()?.removeItem(MIGRATION_BLOCKED_KEY)
    } catch {
      // A stale flag is dealt with by the next run.
    }
  }

  function newMarker(): string | null {
    try {
      const value = local()?.getItem(LIBRARY_PENDING_CLEAR_KEY) ?? null
      return isLibraryPendingClearMarker(value) ? value : null
    } catch {
      return null
    }
  }

  function oldMarker(): string | null {
    try {
      const value = local()?.getItem(OLD_LAYOUT.pendingClearKey) ?? null
      return isOldPendingClearMarker(value) ? value : null
    } catch {
      return null
    }
  }

  function fallbackKeys(): string[] {
    const found: string[] = []
    for (const key of [OLD_LAYOUT.localStorageKeys[0], OLD_LAYOUT.localStorageKeys[1]]) {
      try {
        if (local()?.getItem(key) != null) found.push(key)
      } catch {
        // Unknown; not counted.
      }
    }
    return found
  }

  // --- steps on the library, each repeated once when the connection was dropped under it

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

  /** One read transaction over `meta`: the values of `keys`. */
  async function readMeta(handle: LibraryHandle, keys: readonly string[]): Promise<Record<string, unknown>> {
    const tx = handle.begin(STORE_META)
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    try {
      const store = tx.objectStore(STORE_META)
      const found = await Promise.all(keys.map((key) => idbRequest(store.get(key)) as Promise<unknown>))
      await done
      return Object.fromEntries(keys.map((key, index) => [key, found[index]]))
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

  /** What every transaction of the run checks first: still not authoritative, still this migration, and the lease (4c). */
  async function guard(tx: IDBTransaction, id: string | null, at: 'start' | 'batch' | 'commit'): Promise<{ lib: LibraryMeta; migration: unknown }> {
    const metas = tx.objectStore(STORE_META)
    const lib = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
    if (lib.authoritative) throw new MigrationStop('authoritative')
    const migration: unknown = await idbRequest(metas.get(MIGRATION_KEY))
    if (id !== null && !(isCopying(migration) && migration.id === id)) throw new MigrationStop('superseded')
    await fence?.(tx, at)
    return { lib, migration }
  }

  /** Empties the copy: the stores that hold it and the small records that describe it. Only ever in a library that is not authoritative. */
  function clearCopy(tx: IDBTransaction): void {
    for (const name of [STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE] as const) tx.objectStore(name).clear()
    tx.objectStore(STORE_META).delete(SALVAGE_INDEX_KEY)
    tx.objectStore(STORE_META).delete(RESTORED_COPIES_KEY)
  }

  const COPY_STORES: readonly LibraryStoreName[] = [STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE]

  /**
   * "Quota runs out" and every other stop that must leave nothing behind (3.5): in one new transaction, read
   * `meta['library']`; when it is **not** authoritative, empty the copy and put the blocked state. A copy that has
   * meanwhile become authoritative is never cleared. The localStorage flag is written first, in case the meta write
   * itself fails (a transaction that stores anything can hit the same quota).
   */
  /** A random id per block: no two runs share one, even on the same migration id (a run that takes over continues it). */
  function newNonce(): string {
    const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID
    return typeof random === 'function' ? random.call(globalThis.crypto) : `${now().getTime()}-${Math.random().toString(36).slice(2)}`
  }

  async function block(
    reason: 'quota' | 'memory' | 'verify-failed' | 'error',
    attempts: number,
    detail: string | undefined,
    /** The migration this block belongs to (`null`: none was running when the state was read). A stale run must not clear a live run's copy. */
    owner: string | null,
  ): Promise<'blocked' | 'authoritative' | 'superseded'> {
    // A run that turns out not to be the owner must leave no flag behind: the next run would take it for its own and block. It
    // takes back only the flag it set (tagged with a nonce of its own, not the migration id: a run that took over continues the
    // same migration), and puts back the one it replaced: a live run's flag, set after this one's, stays.
    const flagId = newNonce()
    const before = blockedFlagRaw()
    const dropFlag = () => {
      if (reason === 'quota') dropBlockedFlag(flagId, before)
    }
    if (reason === 'quota') setBlockedFlag(reason, flagId)
    let outcome: 'blocked' | 'authoritative' | 'superseded' = 'blocked'
    const refused = { is: false }
    try {
      outcome = await step(async (handle) => handle.write(COPY_STORES, async (tx) => {
        const metas = tx.objectStore(STORE_META)
        const lib = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
        if (lib.authoritative) return 'authoritative' as const
        const current: unknown = await idbRequest(metas.get(MIGRATION_KEY))
        const held = isRecord(current) && typeof current.id === 'string' ? current.id : null
        // Another run took over (or the state was replaced): this one has no say over the copy any more.
        if (held !== owner) return 'superseded' as const
        try {
          await fence?.(tx, 'block')
        } catch (error) {
          refused.is = true
          throw error
        }
        clearCopy(tx)
        metas.put({
          state: 'blocked', id: held ?? 'unknown', reason, at: now().toISOString(), attempts,
          ...(detail !== undefined ? { detail } : {}),
        } satisfies MigrationState, MIGRATION_KEY)
        return 'blocked' as const
      }))
    } catch (error) {
      // A lease that is not ours is not "no room": the run is stale, and it says so.
      if (refused.is) {
        dropFlag()
        throw error
      }
      // Even this can be refused (no room for a few bytes). The localStorage flag stands, and the next run does it again.
    }
    if (outcome === 'superseded') {
      dropFlag()
      return outcome
    }
    if (outcome === 'authoritative') {
      // The copy became the library while this ran (a tab without Web Locks): nothing is blocked, and nothing was cleared.
      removeMirrors()
      return outcome
    }
    // The count of unfinished attempts means something else once the migration has stopped on purpose; 'memory' keeps its.
    if (reason !== 'memory') removeMirrors({ attempts: true, blocked: false })
    return outcome
  }

  /** `block`, as the outcome of a run. */
  async function blockOutcome(
    reason: 'quota' | 'memory' | 'verify-failed' | 'error',
    attempts: number,
    detail: string | undefined,
    owner: string | null,
  ): Promise<MigrationOutcome> {
    const done = await block(reason, attempts, detail, owner)
    if (done === 'authoritative') return { result: 'skipped', reason: 'authoritative' }
    if (done === 'superseded') return { result: 'skipped', reason: 'superseded' }
    return { result: 'blocked', reason, attempts, ...(detail !== undefined ? { detail } : {}) }
  }

  // --- the old layout

  function openOld(idb: IDBFactory): Promise<IDBDatabase | null> {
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

  /** The old pending-clear receipt, alone (a tiny read), for the check before an attempt is counted. */
  async function oldReceipt(): Promise<unknown> {
    const idb = factory()
    if (!idb) return undefined
    const db = await openOld(idb)
    if (!db) return undefined
    try {
      if (!db.objectStoreNames.contains(OLD_LAYOUT.storeName)) return undefined
      const tx = db.transaction(OLD_LAYOUT.storeName, 'readonly')
      const done = idbTransactionDone(tx)
      done.catch(() => undefined)
      const value: unknown = await idbRequest(tx.objectStore(OLD_LAYOUT.storeName).get(OLD_LAYOUT.pendingClearKey))
      await done
      return value
    } finally {
      db.close()
    }
  }

  async function readOld(): Promise<OldRead> {
    const idb = factory()
    if (!idb) throw new LibraryOpenError('unavailable')
    const db = await openOld(idb)
    if (!db || !db.objectStoreNames.contains(OLD_LAYOUT.storeName)) {
      db?.close()
      return NOTHING_OLD
    }
    try {
      const tx = db.transaction(OLD_LAYOUT.storeName, 'readonly')
      const done = idbTransactionDone(tx)
      done.catch(() => undefined)
      try {
        const records = tx.objectStore(OLD_LAYOUT.storeName)
        const live: unknown = await idbRequest(records.get(OLD_LAYOUT.recordKey))
        const corrupt: unknown = await idbRequest(records.get(OLD_LAYOUT.corruptKey))
        const hasPreV4 = (await idbRequest(records.getKey(OLD_LAYOUT.preV4Key))) !== undefined
        let preV4: unknown
        const inbox: OldRead['inbox'] = []
        if (live !== undefined) {
          // A sentinel is never the source (3.5): `pre-v4` and every inbox key are. A live record that is not one (an old
          // build saved over the sentinel) is the newest of them, so they are read as well. With no live record at all
          // (an old build's Delete all removed it) they are not a source: what was deleted must not come back.
          if (hasPreV4) preV4 = await idbRequest(records.get(OLD_LAYOUT.preV4Key))
          const range = keyRange().bound(OLD_LAYOUT.inboxPrefix, `${OLD_LAYOUT.inboxPrefix}￿`)
          const keys = (await idbRequest(records.getAllKeys(range))) as unknown[]
          for (const key of keys) {
            if (typeof key === 'string') inbox.push({ key, value: await idbRequest(records.get(key)) })
          }
        }
        await done
        return { exists: true, live, corrupt, hasPreV4, preV4, inbox }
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

  /** The containers the source is made of, and the spare copy's values (3.5 source table). */
  function containersOf(old: OldRead): {
    kind: 'live' | 'sentinel' | 'missing'
    containers: Container[]
    corrupt: unknown[]
    preV4Date: string | null
    /** `pre-v4` is one of the containers. */
    usesPreV4: boolean
  } {
    const corrupt = corruptValues(old.corrupt)
    if (old.live === undefined) return { kind: 'missing', containers: [], corrupt, preV4Date: null, usesPreV4: false }
    const containers: Container[] = []
    let preV4Date: string | null = null
    if (old.hasPreV4) {
      containers.push({ origin: 'pre-v4', value: old.preV4, records: storedRecords(old.preV4) })
      if (isRecord(old.preV4) && typeof old.preV4.updatedAt === 'string') preV4Date = old.preV4.updatedAt
    }
    // Oldest snapshot first, so a newer one wins an id (a tie goes to the later container).
    const snapshots = [...old.inbox].sort((left, right) => {
      const a = isRecord(left.value) && typeof left.value.updatedAt === 'string' ? left.value.updatedAt : ''
      const b = isRecord(right.value) && typeof right.value.updatedAt === 'string' ? right.value.updatedAt : ''
      return a === b ? (left.key < right.key ? -1 : 1) : isNewer(a, b) ? 1 : -1
    })
    for (const snapshot of snapshots) containers.push({ origin: 'inbox', value: snapshot.value, records: storedRecords(snapshot.value) })
    if (isSentinel(old.live)) return { kind: 'sentinel', containers, corrupt, preV4Date, usesPreV4: old.hasPreV4 }
    // A live record that is not a sentinel (an old build saved over it) is the newest version of everything: last, so it wins a tie.
    containers.push({ origin: 'idb:memoir.archive', value: old.live, records: storedRecords(old.live) })
    return { kind: 'live', containers, corrupt, preV4Date, usesPreV4: old.hasPreV4 }
  }

  // --- the quota check (3.5)

  async function quotaShort(bytes: number): Promise<boolean> {
    let estimate = options.estimate
    if (estimate === undefined) {
      estimate = typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function'
        ? () => navigator.storage.estimate()
        : null
    }
    if (!estimate) return false
    try {
      const { usage, quota } = await estimate()
      if (typeof usage !== 'number' || typeof quota !== 'number' || !Number.isFinite(usage) || !Number.isFinite(quota)) return false
      return quota - usage < QUOTA_FACTOR * bytes
    } catch {
      return false
    }
  }

  // --- the pieces of a run

  type Known = { attempts: number; lastAt: string | null; migration: unknown }

  function known(migration: unknown): Known {
    const mirror = readMirror()
    const fromState = isCopying(migration) ? migration.attempts : 0
    const attempts = Math.max(fromState, mirror?.attempts ?? 0)
    const lastAt = (isCopying(migration) && migration.lastAttemptAt) || mirror?.at || (isCopying(migration) ? migration.startedAt : null) || null
    return { attempts, lastAt, migration }
  }

  function retryAfterOf(attempts: number, lastAt: string | null): string | null {
    const days = BACKOFF_DAYS[attempts]
    const last = parseTime(lastAt)
    return days !== undefined && !Number.isNaN(last) ? new Date(last + days * DAY_MS).toISOString() : null
  }

  function blockedOutcome(migration: Record<string, unknown>): MigrationOutcome {
    const reason = migration.reason === 'quota' || migration.reason === 'memory' || migration.reason === 'verify-failed' ? migration.reason : 'error'
    return {
      result: 'blocked',
      reason,
      attempts: typeof migration.attempts === 'number' ? migration.attempts : 0,
      ...(typeof migration.detail === 'string' ? { detail: migration.detail } : {}),
      ...(typeof migration.retryAfter === 'string' ? { retryAfter: migration.retryAfter } : {}),
    }
  }

  /** The attempt is counted and persisted (the mirror first) before the source is read (3.5). */
  async function startAttempt(migration: unknown, attempts: number, signal?: AbortSignal): Promise<{ id: string; attempts: number }> {
    const at = now().toISOString()
    const continuing = isCopying(migration) ? migration : null
    const id = continuing?.id ?? newId()
    const counted = attempts + 1
    writeMirror({ id, attempts: counted, at })
    await step((handle) => handle.write(COPY_STORES, async (tx) => {
      const { migration: current } = await guard(tx, null, 'start')
      const same = isCopying(current) && current.id === id
      // Anything in the stores that is not this migration's own copy is only a copy of something: it goes.
      if (!same) clearCopy(tx)
      tx.objectStore(STORE_META).put({
        state: 'copying',
        id,
        startedAt: same ? current.startedAt : at,
        attempts: counted,
        source: same ? current.source : PLACEHOLDER_FINGERPRINT,
        copied: same ? current.copied : 0,
        total: same ? current.total : 0,
        lastAttemptAt: at,
      } satisfies MigrationState, MIGRATION_KEY)
    }), signal)
    return { id, attempts: counted }
  }

  async function reconcile(): Promise<'clear-pending' | null> {
    if (options.reconcile === null) return null
    try {
      await (options.reconcile ? options.reconcile() : updateArchiveLockHeld((memoirs) => memoirs))
    } catch (error) {
      if (errorName(error) === 'LibraryClearPendingError') return 'clear-pending'
      // 3.5 step 1: do not stop. The localStorage keys stay where they are and 4b collects them.
    }
    return null
  }

  async function runLocked(retry: boolean, signal?: AbortSignal): Promise<MigrationOutcome> {
    // --- gates: nothing is written until they pass
    let first: Record<string, unknown>
    try {
      first = await step((handle) => readMeta(handle, [LIBRARY_META_KEY, CLEAR_INTENT_KEY, CLEAR_RECEIPT_KEY, MIGRATION_KEY]), signal)
    } catch (error) {
      if (error instanceof LibraryOpenError && (error.reason === 'unavailable' || error.reason === 'newer-version')) {
        return { result: 'skipped', reason: error.reason === 'unavailable' ? 'unavailable' : 'newer-format' }
      }
      throw error
    }
    const marker = newMarker()
    if (first[CLEAR_INTENT_KEY] !== undefined || (marker !== null && first[CLEAR_RECEIPT_KEY] === undefined)) {
      return { result: 'skipped', reason: 'clear-pending' }
    }
    const gate = libraryGate(first[LIBRARY_META_KEY])
    if (!gate.writable) {
      if (gate.reason === 'newer-format') return { result: 'skipped', reason: 'newer-format' }
      if (gate.reason === 'unreadable-meta') return { result: 'skipped', reason: 'unreadable-meta' }
      try {
        // Nobody has claimed it: not authoritative, until the commit says otherwise.
        await step((handle) => handle.ensureMeta(() => newLibraryMeta({ origin: 'migrated', authoritative: false, now: now().toISOString() })), signal)
      } catch (error) {
        if (error instanceof LibraryReadOnlyError) return { result: 'skipped', reason: error.gate.reason === 'newer-format' ? 'newer-format' : 'unreadable-meta' }
        throw error
      }
    } else if ((first[LIBRARY_META_KEY] as LibraryMeta).authoritative) {
      // A finished migration: what it left in localStorage is stale, and 3.6 takes over.
      removeMirrors()
      return { result: 'skipped', reason: 'authoritative' }
    }
    const pendingOld = oldMarker()
    if (pendingOld !== null && (await oldReceipt()) !== pendingOld) return { result: 'skipped', reason: 'old-clear-pending' }

    // --- attempts and back-off
    let migration = first[MIGRATION_KEY]
    if (retry) {
      removeMirrors()
      migration = { state: 'idle' }
    }
    if (isRecord(migration) && migration.state === 'blocked') return blockedOutcome(migration)
    // Whatever state was read here is the one a block may replace: another run that started meanwhile has the say.
    const stored = first[MIGRATION_KEY]
    const readOwner = isRecord(stored) && typeof stored.id === 'string' ? stored.id : null
    if (!retry && blockedFlag()) {
      // The flag outlived a meta write that never happened: do the block now, so the copy is cleared and the state says so.
      return blockOutcome('quota', known(migration).attempts, undefined, readOwner)
    }
    const prior = known(migration)
    if (prior.attempts >= MAX_ATTEMPTS) {
      return blockOutcome('memory', prior.attempts, 'Memoir could not finish in four tries.', readOwner)
    }
    const retryAfter = retryAfterOf(prior.attempts, prior.lastAt)
    if (retryAfter !== null && now().getTime() < Date.parse(retryAfter)) {
      return { result: 'waiting', attempts: prior.attempts, retryAfter }
    }

    signal?.throwIfAborted()
    let counted = prior.attempts + 1
    let attemptId: string | null = null
    try {
      const attempt = await startAttempt(migration, prior.attempts, signal)
      attemptId = attempt.id
      counted = attempt.attempts
      return await copyAndCommit(attempt.id, attempt.attempts, signal)
    } catch (error) {
      if (error instanceof MigrationStop) return { result: 'skipped', reason: error.reason }
      if (signal?.aborted || error instanceof ClientTimeoutError) {
        // The caller gave up, or `memoir.client` did not answer in time: neither says the run was killed or the storage
        // failed, so neither moves the person toward "couldn't finish". The copy so far stays and a later run resumes it.
        await forgiveAttempt(prior, attemptId)
        throw error
      }
      if (error instanceof MigrationInconsistentError) {
        // The old data does not add up against its own plan. Another try reads the same data: say so now, with the copy cleared.
        return blockOutcome('error', counted, error.message, attemptId ?? readOwner)
      }
      if (isQuotaError(error)) return blockOutcome('quota', counted, undefined, attemptId ?? readOwner)
      // Anything else leaves the state `copying`: the attempt stays counted, and the next launch resumes or backs off.
      throw error
    }
  }

  /** Takes back the attempt a run counted before it began (best effort: if this cannot be written either, the attempt simply stays counted). */
  async function forgiveAttempt(prior: Known, id: string | null): Promise<void> {
    if (prior.attempts <= 0) removeMirrors({ attempts: true, blocked: false })
    else writeMirror({ id: readMirror()?.id ?? id ?? '', attempts: prior.attempts, at: prior.lastAt ?? now().toISOString() })
    if (id === null) return
    try {
      await step((handle) => handle.write([STORE_META], async (tx) => {
        await fence?.(tx, 'batch')
        const metas = tx.objectStore(STORE_META)
        const current: unknown = await idbRequest(metas.get(MIGRATION_KEY))
        if (isCopying(current) && current.id === id) {
          // The back-off counts from the last attempt that was not forgiven, so the time of the one taken back goes too.
          const next: Copying = { ...current, attempts: Math.max(0, current.attempts - 1) }
          if (prior.lastAt !== null) next.lastAttemptAt = prior.lastAt
          else delete next.lastAttemptAt
          metas.put(next satisfies MigrationState, MIGRATION_KEY)
        }
      }))
    } catch {
      // Counted, then. Nothing may hide the error that ended the run.
    }
  }

  async function progress(phase: MigrationProgress['phase'], copied: number, total: number): Promise<void> {
    await options.onProgress?.({ phase, copied, total })
  }

  async function copyAndCommit(id: string, attempts: number, signal?: AbortSignal): Promise<MigrationOutcome> {
    await progress('reading', 0, 0)
    // --- 1. reconcile, 2. read
    const read = { old: await readOld() }
    if (!isSentinel(read.old.live) && (fallbackKeys().length > 0 || oldMarker() !== null)) {
      read.old = NOTHING_OLD // let go of the first read before the reconcile writes the record again
      if ((await reconcile()) === 'clear-pending') return { result: 'skipped', reason: 'clear-pending' }
      read.old = await readOld()
    }
    const { kind, containers, corrupt, preV4Date, usesPreV4 } = containersOf(read.old)
    const hasPreV4 = read.old.hasPreV4
    // What 4b compares the live record with at retire is the live record alone, spare copy included. With nothing but the
    // live record in the source that is the plan's own fingerprint; with `pre-v4` or inbox keys beside it, it is computed
    // here, before planning lets go of the records. `pre-v4`'s own is kept when it is a source (`imports.preV4Fingerprint`).
    const liveFingerprint = kind === 'live' && containers.length > 1 ? await fingerprintOldRecord(read.old.live, read.old.corrupt) : null
    const preV4Fingerprint = usesPreV4 ? await fingerprintOldRecord(read.old.preV4) : null
    read.old = NOTHING_OLD // the containers hold the records from here; the batches release them slot by slot
    const plan = await buildPlan(containers, corrupt)
    corrupt.length = 0 // the plan's salvage list holds them now, and lets go of each as it is written
    const total = plan.entries.length
    const reported = liveFingerprint ?? plan.fingerprint
    signal?.throwIfAborted()

    // --- the state this run resumes: what an earlier attempt of the same plan has already put in the library
    const resumed = await step((handle) => readMeta(handle, [MIGRATION_KEY]), signal)
    const earlier = resumed[MIGRATION_KEY]
    const recorded = isCopying(earlier) && earlier.id === id && earlier.source.ids !== ''
    const sameCopy = recorded && sameFingerprint(earlier.source, plan.fingerprint)
    if (recorded && !sameCopy) {
      // The old data changed since the earlier attempt: that copy is stale and goes now, not at the next write, so the
      // quota check below sees the room it will really have (the stale copy is in `usage`).
      await step((handle) => handle.write(COPY_STORES, async (tx) => {
        const { migration } = await guard(tx, id, 'start')
        clearCopy(tx)
        tx.objectStore(STORE_META).put({ ...(migration as Copying), source: PLACEHOLDER_FINGERPRINT, copied: 0, total: 0 } satisfies MigrationState, MIGRATION_KEY)
      }), signal)
    }
    let copiedBytes = 0
    if (sameCopy && earlier.copied > 0) {
      for (const entry of plan.entries.slice(0, earlier.copied)) copiedBytes += entry.bytes
      // The verbatim copies are written before the first batch, so with a batch done they are done.
      for (const item of plan.salvage) copiedBytes += approxBytes(item.raw)
    }

    // --- quota pre-flight: the new copy, then pre-v4 (3.5). What a resumed run has written is in `usage` already.
    if (await quotaShort(Math.max(0, plan.bytes - copiedBytes))) {
      return blockOutcome('quota', attempts, undefined, id)
    }

    // --- record the plan: a copy of a source that has changed since is thrown away, never mixed in
    await step((handle) => handle.write(COPY_STORES, async (tx) => {
      const { migration } = await guard(tx, id, 'start')
      const current = migration as Copying
      const same = current.source.ids !== '' && sameFingerprint(current.source, plan.fingerprint)
      if (current.source.ids !== '' && !same) clearCopy(tx)
      // `copied` is a high-water mark of this plan: what is in the library stays counted when a later attempt is cut short.
      tx.objectStore(STORE_META).put({ ...current, source: plan.fingerprint, copied: same ? current.copied : 0, total } satisfies MigrationState, MIGRATION_KEY)
    }), signal)

    // --- verbatim copies first: unreadable records, the spare copy, the originals of renamed memoirs. Each write checks, in
    // its own transaction, that this run still owns the copy and that the lease (4c) is still ours, like every batch.
    const salvageGuard = async (tx: IDBTransaction): Promise<void> => {
      await guard(tx, id, 'batch')
    }
    let salvaged = 0
    const wanted = new Set<string>()
    for (let from = 0; from < plan.salvage.length;) {
      const chunk: SalvageInput[] = []
      let weight = 0
      while (from < plan.salvage.length && chunk.length < batchMemoirs && (chunk.length === 0 || weight < batchBytes)) {
        const item = plan.salvage[from]
        chunk.push(item)
        weight += approxBytes(item.raw)
        from += 1
      }
      const result = await step(() => library.salvage(chunk, signal, { inTransaction: salvageGuard }), signal)
      for (const key of result.keys) wanted.add(key)
      salvaged += chunk.length
      for (let index = from - chunk.length; index < from; index += 1) plan.salvage[index] = { ...plan.salvage[index], raw: undefined }
    }

    // --- 3. copy in batches, each written, read back and released
    let copied = 0
    let lateSalvage = 0
    const stats: LibraryMeta['stats'] = { memoirs: 0, photoBytes: 0, audioBytes: 0, textBytes: 0 }
    const expectedIds = new Map<string, string>()
    const expectedAssets = new Set<string>()
    for (let from = 0; from < plan.entries.length;) {
      const batch: PlanEntry[] = []
      let weight = 0
      while (from < plan.entries.length && batch.length < batchMemoirs && (batch.length === 0 || weight + plan.entries[from].bytes <= batchBytes)) {
        batch.push(plan.entries[from])
        weight += plan.entries[from].bytes
        from += 1
      }
      signal?.throwIfAborted()
      const items: Array<{ entry: PlanEntry; raw: unknown; built: BuiltRecord }> = []
      const late: SalvageInput[] = []
      for (const entry of batch) {
        const original = entry.slot.list[entry.slot.index]
        if (original === undefined) throw new MigrationInconsistentError('A source record was released before it was copied.')
        const raw = entry.kind === 'renamed' ? withId(original, entry.libraryId) : original
        const built = recordFromStored(raw)
        if (!built || built.record.id !== entry.libraryId) {
          // Readable, but its assets cannot be given distinct keys: kept verbatim, like any record that cannot be stored.
          late.push({ kind: 'unreadable-memoir', source: entry.origin, reason: 'The assets of this memoir cannot be stored under distinct keys.', raw: original })
          continue
        }
        items.push({ entry, raw, built })
      }
      if (late.length > 0) {
        const result = await step(() => library.salvage(late, signal, { inTransaction: salvageGuard }), signal)
        for (const key of result.keys) wanted.add(key)
        lateSalvage += late.length
        salvaged += late.length
      }

      await step((handle) => handle.write([STORE_MEMOIRS, STORE_ASSETS], async (tx) => {
        const { migration } = await guard(tx, id, 'batch')
        const memoirs = tx.objectStore(STORE_MEMOIRS)
        const assets = tx.objectStore(STORE_ASSETS)
        for (const { built } of items) {
          const held: unknown = await idbRequest(memoirs.get(built.record.id))
          // A resumed run finds its own copy: the same record is not written again (it is read back below either way).
          if (held !== undefined && sameRaw(held, built.record)) continue
          memoirs.put(built.record)
          for (const asset of built.write) assets.put(asset)
        }
        tx.objectStore(STORE_META).put({ ...(migration as Copying), copied: Math.max(from, (migration as Copying).copied) } satisfies MigrationState, MIGRATION_KEY)
      }), signal)

      await progress('verifying', from, total)
      const wrong = await step((handle) => verifyBatch(handle, items), signal)
      if (wrong !== null) {
        return blockOutcome('verify-failed', attempts, `The copy of the memoir ${wrong} does not match the original.`, id)
      }

      for (const { built } of items) {
        const part = footprint(built.record)
        stats.memoirs += 1
        stats.photoBytes += part.photoBytes
        stats.audioBytes += part.audioBytes
        stats.textBytes += part.textBytes
        expectedIds.set(built.record.id, built.record.updatedAt)
        for (const asset of built.assets) expectedAssets.add(`${built.record.id}\0${asset.id}`)
      }
      copied += items.length
      // Let go of what has been copied and checked: the peak is one copy of the source, shrinking as it goes (iOS).
      for (const entry of batch) entry.slot.list[entry.slot.index] = undefined
      items.length = 0
      await progress('copying', from, total)
    }

    // --- 4. verify (final): counts, the ids, and the keys of what was written
    const accounted = plan.accounting.notice + plan.accounting.identical + plan.accounting.superseded + copied + lateSalvage
    if (accounted !== plan.accounting.readable || copied + lateSalvage !== total) throw new MigrationInconsistentError('The records of the old library were not all accounted for.')
    const problem = await step((handle) => verifyFinal(handle, expectedIds, expectedAssets, wanted), signal)
    if (problem !== null) return blockOutcome('verify-failed', attempts, problem, id)

    // --- 5. commit: one transaction
    await progress('committing', copied, total)
    // A library rebuilt from the retired copy says so (3.5 source table); one with nothing to rebuild from says that.
    // A live record that was merged with `pre-v4` or inbox keys is a rebuild too: the person should know it holds older data.
    const notices: Array<'library-rebuilt' | 'library-not-found'> = kind === 'sentinel'
      ? [containers.length > 0 ? 'library-rebuilt' : 'library-not-found']
      : kind === 'live' && containers.length > 1 ? ['library-rebuilt'] : []
    const origin: LibraryMeta['origin'] = kind === 'missing' ? 'fresh' : 'migrated'
    const at = now().toISOString()
    const rebuiltFrom = preV4Date ?? plan.fingerprint.updatedAt
    // `pre-v4` was read, copied and verified as part of the source: nothing of it is left to import. With no live record it
    // is not a source (what was deleted must not come back) and is ignored; the retire step (4b) makes `pre-v4` otherwise.
    const preV4State: Pick<ImportsState, 'preV4' | 'preV4Fingerprint'> = usesPreV4 && preV4Fingerprint !== null
      ? { preV4: 'done', preV4Fingerprint }
      : { preV4: hasPreV4 ? 'ignored' : 'none' }
    const committing = step((handle) => handle.write([STORE_META], async (tx) => {
      const { lib } = await guard(tx, id, 'commit')
      const metas = tx.objectStore(STORE_META)
      const priorImports: unknown = await idbRequest(metas.get(IMPORTS_KEY))
      const waiting: unknown = await idbRequest(metas.get(SCRUB_KEY))
      const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
      // `remove` put ids here while there was no `imports` (3.6 "Where remove puts the id"): they move over, in this transaction.
      const scrub = [...new Set([...(isRecord(priorImports) ? list(priorImports.scrub) : []), ...list(waiting)])]
      const imports: ImportsState = {
        ...preV4State,
        source: plan.source,
        seen: plan.seen,
        renamed: plan.renamed,
        held: [],
        scrub,
      }
      metas.put(imports, IMPORTS_KEY)
      metas.delete(SCRUB_KEY)
      const priorNotices: unknown = await idbRequest(metas.get(NOTICES_KEY))
      if (notices.length > 0) {
        const kept = Array.isArray(priorNotices)
          ? priorNotices.filter((entry): entry is Notice => isRecord(entry) && typeof entry.kind === 'string' && !notices.includes(entry.kind as 'library-rebuilt'))
          : []
        const added: Notice[] = notices.map((name) => (name === 'library-rebuilt' ? { kind: 'library-rebuilt' as const, at, from: rebuiltFrom } : { kind: 'library-not-found' as const, at }))
        metas.put([...kept, ...added], NOTICES_KEY)
      }
      const next: LibraryMeta = { ...lib, authoritative: true, origin, migrationId: id, stats }
      metas.put(next, LIBRARY_META_KEY)
      metas.put({ state: 'committed', id, at, source: reported } satisfies MigrationState, MIGRATION_KEY)
    }), signal)
    try {
      await committing
    } catch (error) {
      // A connection dropped under the commit after it had landed: the step was repeated and found the library
      // authoritative. When it is this run's own commit (`migrationId`), this run committed; anything else is another run's.
      if (!(error instanceof MigrationStop) || error.reason !== 'authoritative') throw error
      const found = await step((handle) => readMeta(handle, [LIBRARY_META_KEY]), signal)
      const lib = found[LIBRARY_META_KEY]
      if (!(isRecord(lib) && lib.authoritative === true && lib.migrationId === id)) throw error
    }

    // Committed. What follows cannot undo it.
    removeMirrors()
    const info: CommittedInfo = { migrationId: id, source: reported, sourceKind: kind, origin }
    let retired = false
    let retireError: string | undefined
    if (options.onCommitted) {
      try {
        const hook = await options.onCommitted(info)
        if (hook && hook.result === 'skipped') retireError = hook.reason
        else retired = true
      } catch (error) {
        // 4b's own run finishes the retire; the result says it is still owed.
        retireError = errorName(error) || 'Error'
      }
    }
    return {
      result: 'committed',
      migrationId: id,
      origin,
      sourceKind: kind,
      source: reported,
      copied,
      renamed: plan.entries.filter((entry) => entry.kind === 'renamed').length,
      salvaged,
      stats,
      notices,
      localFallbackKeys: fallbackKeys(),
      retired,
      ...(retireError !== undefined ? { retireError } : {}),
    }
  }

  /** Reads a batch back and compares it with the source, raw against raw. Returns the id of the first memoir that differs. */
  async function verifyBatch(handle: LibraryHandle, items: ReadonlyArray<{ entry: PlanEntry; raw: unknown; built: BuiltRecord }>): Promise<string | null> {
    const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS])
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    try {
      const memoirs = tx.objectStore(STORE_MEMOIRS)
      const assets = tx.objectStore(STORE_ASSETS)
      for (const { raw, built } of items) {
        const id = built.record.id
        const stored: unknown = await idbRequest(memoirs.get(id))
        if (!isRecord(stored) || !isRecord(stored.body) || !sameRaw(stored, built.record)) return id
        const refs = [...storedRefs(stored.body).keys()]
        const found = await Promise.all(refs.map((key) => idbRequest(assets.get([id, key])) as Promise<unknown>))
        const data = new Map<string, string>()
        for (const asset of found) {
          if (!isRecord(asset) || typeof asset.data !== 'string' || typeof asset.id !== 'string') return id
          if (asset.size !== asset.data.length || asset.memoirId !== id) return id
          data.set(asset.id, asset.data)
        }
        // Every asset record this memoir's codec made is there, byte for byte.
        for (const expected of built.assets) {
          const there = found.find((asset) => isRecord(asset) && asset.id === expected.id)
          if (!sameRaw(there, expected)) return id
        }
        const hydrated = hydrateBody(stored.body, (key) => data.get(key))
        if (!hydrated.ok) return id
        // `unwrap(source)` against the rebuilt body (3.5 step 3), and the envelope itself for a sealed one (3.10).
        if (!sameRaw(hydrated.raw, unwrapStoredRecord(raw))) return id
        if (hasSealedKey(raw) && !sameRaw(oldFormatRecord(hydrated.raw, stored.envelope as MemoirRecord['envelope']), raw)) return id
      }
      await done
      return null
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

  /** Step 4's end: what the library holds is exactly what was copied (ids and `updatedAt`, asset keys, salvage keys). */
  async function verifyFinal(
    handle: LibraryHandle,
    expectedIds: ReadonlyMap<string, string>,
    expectedAssets: ReadonlySet<string>,
    salvageKeys: ReadonlySet<string>,
  ): Promise<string | null> {
    const tx = handle.begin([STORE_MEMOIRS, STORE_ASSETS, STORE_SALVAGE])
    const done = idbTransactionDone(tx)
    done.catch(() => undefined)
    try {
      const records = (await idbRequest(tx.objectStore(STORE_MEMOIRS).getAll())) as unknown[]
      if (records.length !== expectedIds.size) return 'The library holds a different number of memoirs than were copied.'
      for (const record of records) {
        if (!isRecord(record) || typeof record.id !== 'string' || expectedIds.get(record.id) !== record.updatedAt) {
          return `The memoir ${isRecord(record) && typeof record.id === 'string' ? record.id : '?'} is not one that was copied.`
        }
      }
      const keys = (await idbRequest(tx.objectStore(STORE_ASSETS).getAllKeys())) as unknown[]
      if (keys.length !== expectedAssets.size) return 'The library holds a different number of photo and audio records than were copied.'
      for (const key of keys) {
        if (!Array.isArray(key) || !expectedAssets.has(`${String(key[0])}\0${String(key[1])}`)) return 'The library holds a photo or audio record that was not copied.'
      }
      const salvage = tx.objectStore(STORE_SALVAGE)
      for (const key of salvageKeys) {
        if ((await idbRequest(salvage.getKey(key))) === undefined) return 'A value kept verbatim is missing.'
      }
      await done
      return null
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

  // --- the API

  return {
    async migrate({ retry = false, signal } = {}) {
      signal?.throwIfAborted()
      try {
        return await withExclusion(exclusion, () => runLocked(retry, signal), {
          ...(signal ? { signal } : {}),
          ...(options.locks !== undefined ? { locks: options.locks } : {}),
        })
      } catch (error) {
        // Another run holds the lease, or took it over: this one writes nothing more and says so. A stop thrown where
        // no handler of the run caught it (the block-and-clear of a replaced run) ends the same way.
        if (error instanceof LibraryLeaseBusyError) return { result: 'skipped', reason: 'superseded' }
        if (error instanceof MigrationStop) return { result: 'skipped', reason: error.reason }
        // With no Web Lock a Delete all can begin in the middle of a run (with one it waits for the run).
        if (error instanceof LibraryClearPendingError) return { result: 'skipped', reason: 'clear-pending' }
        throw error
      }
    },

    async status() {
      const handle = await store.open()
      const values = await readMeta(handle, [LIBRARY_META_KEY, MIGRATION_KEY])
      const gate = libraryGate(values[LIBRARY_META_KEY])
      const migration = isRecord(values[MIGRATION_KEY]) && typeof values[MIGRATION_KEY].state === 'string' ? (values[MIGRATION_KEY] as MigrationState) : null
      const prior = known(values[MIGRATION_KEY])
      return {
        gate,
        authoritative: gate.writable ? (values[LIBRARY_META_KEY] as LibraryMeta).authoritative : null,
        migration,
        attempts: prior.attempts,
        nextAttemptAt: retryAfterOf(prior.attempts, prior.lastAt),
        blockedFlag: blockedFlag(),
      }
    },
  }
}
