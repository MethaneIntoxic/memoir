import { carriesSeal, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed, memoirName, sealDay } from './capsule.ts'
import { memoirDay } from './day-date.ts'
import { mergeDraftForSave } from './document.ts'
import { createId } from './ids.ts'
import { isIncomingNewer, sameContent, validateIncomingMemoirs } from './library-backup.ts'
import { canonicalJson, salvageKey, sha256Hex } from './salvage-key.ts'
import type { MergeOptions, RenamedMemoir } from './library-backup.ts'
import {
  assetHash,
  audioAssetKey,
  voiceAssetKey,
  CLEAR_INTENT_KEY,
  hydrateBody,
  idbRequest,
  idbTransactionDone,
  isOlderThanClear,
  isStoredAsset,
  LIBRARY_META_KEY,
  LibraryClearPendingError,
  LibraryCodecError,
  libraryGate,
  LibraryOpenError,
  LibraryReadOnlyError,
  memoirFromRecord,
  newLibraryMeta,
  recordFromEdit,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
  storedRefs,
  withLibraryLock,
} from './library-store.ts'
import type {
  AssetRecord,
  BuiltRecord,
  HashOf,
  ImportsState,
  LibraryGate,
  LibraryHandle,
  LibraryMeta,
  LibraryStore,
  LibraryStoreName,
  LockRequester,
  MemoirRecord,
  Notice,
  SalvageRecord,
  StoredAsset,
  Tombstone,
} from './library-store.ts'
import type { UnreadableArchiveRecord } from './storage.ts'
import { BUILD, describeUnreadableRecord, NOTICE_MEMOIR_ID, readStoredRecord, SEAL_AWARE } from './stored-records.ts'
import type { Asset, Memoir } from './types.ts'

/**
 * Phase 3b of docs/19 (storage that grows): `list`, `load`, `loadAsset`, `save` and `remove` on top of the
 * library store of 3a (4.1, 4.2, 4.3), with the statistics and `lastWrite` of 3.2 and 3.12. Phase 3c adds `merge`
 * (restore, 4.2), `each` (backup, 4.2 and 4.3) and the salvage store (3.2, 3.4).
 *
 * The app reaches it only through the facade (`library-facade.ts`, 5a), and the migration switch is off;
 * Delete all (`library-clear.ts`, phase D) is a separate module; while its intent is pending every write here is
 * refused (`LibraryClearPendingError`, from `handle.write`). The facade is in front.
 *
 * Every operation takes the Web Lock `memoir.archive` (not reentrant: an operation never calls another locked
 * one) and, for a write, one `readwrite` transaction through `handle.write`, which reads `meta['library']` first
 * and refuses when the gate is closed. Inside a transaction only IndexedDB requests are awaited.
 */

// ---------------------------------------------------------------------------------------------------
// Public types

export type LibraryNoticeKind = Notice['kind']

/**
 * What a library card needs, for a memoir that is open today: the memoir without its photo and audio data
 * (4.1 `MemoirSummary`), plus a few measures.
 */
export type OpenMemoirSummary = Omit<Memoir, 'assets' | 'sections' | 'musicTrack' | 'voiceNote'> & {
  sealed: false
  rev: number
  /** `memoirDay(memoir)`. */
  day: string
  assets: Array<Omit<Asset, 'dataUrl'>>
  /** The entry id of the first photo, or null. Load it lazily with `loadAsset`. */
  coverAssetId: string | null
  photoCount: number
  hasAudio: boolean
  /** Bytes of photo and audio data (the length of the data strings). */
  bytes: number
  /** Cached day colours, when the record has them. */
  swatches?: string[]
}

/**
 * What the list shows for a memoir that is sealed today: its id, dates and seal day, and nothing of what is
 * inside. No title, summary, notes, names, feeling, cover, photo count or size, so a screen cannot show them by
 * mistake and a copy of the report cannot leak them. (`ArchiveScreen` shows the same for a sealed memoir.)
 */
export type SealedMemoirSummary = {
  sealed: true
  id: string
  createdAt: string
  updatedAt: string
  rev: number
  day: string
  dayDate?: string
  sealedUntil: string
}

export type MemoirSummary = OpenMemoirSummary | SealedMemoirSummary

export type LibraryReport = {
  /** Newest `updatedAt` first, ties by id. */
  summaries: MemoirSummary[]
  /**
   * Records that are in the library and cannot be shown: a body that no longer validates, a seal this build
   * cannot read, or a reference to an asset that is not there (3.2: reported, never deleted). Only the id and
   * the title that may be seen (never a sealed memoir's).
   */
  unreadable: UnreadableArchiveRecord[]
  notices: Notice[]
  mode: 'v4'
  /** Set when the library is closed to writes for a reason the person can act on. A newer format: "Update the app". */
  readOnly?: 'newer-format' | 'unreadable-meta'
  /**
   * A Delete all has begun and is not finished (`meta['clear-intent']`, 3.11). Everything of the library's is
   * withheld until the replay (`LibraryClear.open`) has finished it: no summaries, no unreadable titles, no notices.
   * Writes are refused meanwhile.
   */
  clearPending?: true
  /** The gate as read in the same transaction. `no-meta` means nobody has claimed this library yet (`ensure`). */
  gate: LibraryGate
  /** From `meta['library']`, when it can be read. */
  authoritative?: boolean
  stats?: LibraryMeta['stats']
  lastWrite?: LibraryMeta['lastWrite']
}

export type LoadResult =
  | {
      ok: true
      memoir: Memoir
      rev: number
      /** Only when asked for (`each`): the asset keys the record refers to that are not there, left out of `memoir`. */
      partial?: string[]
    }
  | { ok: false; reason: 'missing' }
  /** The record no longer validates, or its seal cannot be read: it stays in the store, untouched. */
  | { ok: false; reason: 'unreadable' }
  /** The record refers to an asset that is not there (damage, reported by `list`). */
  | { ok: false; reason: 'missing-assets'; missing: string[] }
  /** The gate is closed or the library has no meta record: nothing is read from it. */
  | { ok: false; reason: 'unavailable'; gate: LibraryGate }

/**
 * `report` is null only when the transaction committed and the report could not be read afterwards (the
 * connection dropped, say): the save is done, list again.
 */
export type SaveResult = { saved: Memoir; report: LibraryReport | null }

export type RemoveResult =
  | { removed: true; report: LibraryReport | null }
  /** `changed`: the memoir was saved since the person looked ("This memoir changed. Review it before deleting."). */
  | { removed: false; reason: 'changed' | 'missing'; report: LibraryReport | null }

export type LibraryMergeOptions = MergeOptions & {
  /**
   * What a tombstone (a memoir the person deleted here) does to a copy of that memoir.
   * - `'respect'` (the default, for automatic imports such as the inbox of 4b): a copy that is not newer than the
   *   delete stays deleted (`skippedDeleted`); a newer copy is an edit made after the delete and is added back.
   * - `'ignore'` (an explicit restore by the person): a deleted memoir comes back, as today's restore does. Each one
   *   counts in `restoredDeleted` and its tombstone is cleared. A person restoring their own backup expects the
   *   memoirs they deleted since to be there again; refusing would turn a restore into a recovery that loses data.
   */
  tombstones?: 'respect' | 'ignore'
  /**
   * `meta['library'].clearedAt` as the caller saw it when it checked that no Delete all was pending (`null`: never cleared). Every
   * step compares it with what is stored, so a Delete all that finished after that look and before the first step ends the restore
   * too (`LibraryClearedDuringRestoreError`). Without it the first step takes its own baseline.
   */
  expectedClearedAt?: string | null
}

/**
 * What a restore did so far: the counts `mergeLibrary` gives, and the skips the restore flow reported before. A copy
 * is left out because the stored memoir with that id is sealed here (`keptSealed`), or because that id belongs to a
 * sealed record this build cannot read (`hiddenSealed`, to be added to the backup's own `skippedSealed` for "N
 * memoirs were skipped because a newer version sealed them"). New with the library: `skippedDeleted`, a copy left out
 * because the person deleted that memoir here and the copy is not newer than the delete (only with `'respect'`), and
 * `restoredDeleted`, memoirs that were deleted here and came back (they are also in `added`).
 */
export type MergeProgress = {
  added: number
  updated: number
  unchanged: number
  /** Memoirs added under a new id because their own id belonged to a different memoir. */
  renamed: RenamedMemoir[]
  keptSealed: number
  hiddenSealed: number
  skippedDeleted: number
  restoredDeleted: number
}

/**
 * What `merge` returns. There is no `memoirs` array: holding the whole library is what 4.3 avoids; `report` lists it
 * as summaries. `report` is null only when every write committed and the report could not be read afterwards.
 */
export type MergeOutcome = MergeProgress & { report: LibraryReport | null }

function attachMergeProgress(error: unknown, progress: MergeProgress): void {
  if (typeof error !== 'object' || error === null) return
  try {
    Object.defineProperty(error, 'mergeProgress', { value: { ...progress, renamed: [...progress.renamed] }, configurable: true, writable: true, enumerable: false })
  } catch {
    // A frozen error cannot carry it; the library is still as the restore left it.
  }
}

/**
 * How far a restore got when `merge` failed (the underlying error is thrown unchanged, so `classifySaveError` works on
 * it), or null when the error carries none (it failed before it began, or it was not thrown by `merge`). What was
 * written stays: a restore never deletes, and running it again finishes it.
 */
export function mergeProgressOf(error: unknown): MergeProgress | null {
  const progress = typeof error === 'object' && error !== null ? (error as { mergeProgress?: unknown }).mergeProgress : undefined
  return isRecord(progress) && typeof progress.added === 'number' ? (progress as unknown as MergeProgress) : null
}

export type EachOptions = {
  signal?: AbortSignal
  /**
   * Called for a stored memoir that cannot be given whole: `unreadable` and `missing-assets` (not given at all; it
   * stays in the store and `list` reports it), and `missing-assets-partial` (given, without the photos or audio that
   * are not there, which are named in `detail`; called just before it is given). A key that is not an id is reported
   * as `unreadable` under its text.
   */
  onSkip?: (id: string, reason: 'unreadable' | 'missing-assets' | 'missing-assets-partial', detail?: string[]) => void
}

/** The kinds of salvage record `list` reports as "couldn't be read": a copy of a memoir with the same id (`duplicate-id`) is not one. */
const UNREADABLE_SALVAGE: ReadonlySet<SalvageRecord['kind']> = new Set(['unreadable-memoir', 'unparsed-archive'])

/** A value to keep verbatim, and where it came from. */
export type SalvageInput = Pick<SalvageRecord, 'kind' | 'source' | 'reason'> & { raw: unknown }

export type SalvageOptions = {
  inTransaction?: (tx: IDBTransaction) => Promise<void> | void
}

export type SalvageResult = {
  /** The key of each distinct input, in order (`<kind>:<sha-256 of the canonical raw JSON>`). */
  keys: string[]
  /** Records put by this call. */
  written: number
  /** Keys that were already there; the stored record is left as it is. */
  kept: number
}

/**
 * The seam of `remove`, like `SalvageOptions`: `inTransaction` runs first inside the removal's transaction with it, before
 * anything is read or written; throw to abort. 4c's lease fence goes here (the imports' `answerOldRemoved` removes through
 * this, and a stale run must not).
 */
export type RemoveOptions = {
  inTransaction?: (tx: IDBTransaction) => Promise<void> | void
}

/** A salvage record without its `raw`, which can be large. */
export type SalvageSummary = Omit<SalvageRecord, 'raw'>

/** A save or remove refused because of what is stored, not because of the draft. Nothing was written. */
export class LibraryRecordError extends Error {
  readonly reason: 'unreadable' | 'missing-assets'
  readonly id: string

  constructor(reason: 'unreadable' | 'missing-assets', id: string, detail?: string) {
    super(reason === 'unreadable'
      ? `The stored memoir ${id} cannot be read, so it is left as it is.`
      : `The stored memoir ${id} refers to an asset that is not there${detail ? ` (${detail})` : ''}, so it is left as it is.`)
    this.name = 'LibraryRecordError'
    this.reason = reason
    this.id = id
  }
}

/**
 * A save refused because the memoir it was editing was removed by Delete all (3.11): the record is gone and the
 * copy being saved is older than `clearedAt`, so it comes from a tab that opened before the Delete all. Saving it
 * would bring a deleted memoir back. Nothing was written; the facade says so and drops the draft.
 */
export class LibraryClearedBaseError extends Error {
  readonly id: string

  constructor(id: string) {
    super(`The memoir ${id} was removed by Delete all, so this copy of it is not saved.`)
    this.name = 'LibraryClearedBaseError'
    this.id = id
  }
}

/**
 * A restore that stopped because a Delete all finished while it was running (3.11, 5b): `meta['clearedAt']` is not what it
 * was when the restore began. The memoirs it had written before are gone with everything else, and writing the rest into the
 * cleared library would bring part of a deleted diary back after the person asked for all of it to go. Nothing more is
 * written; `mergeProgress` on the error says what was written before the clear (it is not in the library any more).
 */
export class LibraryClearedDuringRestoreError extends Error {
  constructor() {
    super('A Delete all finished while this restore was running, so the restore stopped.')
    this.name = 'LibraryClearedDuringRestoreError'
  }
}

/**
 * A save or a restore refused because the library is not the authoritative copy yet (a migration is still copying, or it
 * stopped): the person's memoirs are in the old layout until the migration commits, so a write here would be a second,
 * diverging copy. Nothing was written. Saves, restore and merge stay on the old layout until then (5a).
 */
export class LibraryNotAuthoritativeError extends Error {
  constructor() {
    super('The library is not the authoritative copy yet, so nothing is written to it.')
    this.name = 'LibraryNotAuthoritativeError'
  }
}

export type LibraryOptions = {
  store: LibraryStore
  /** `navigator.locks` or a stand-in; `null` runs without a lock. Default: the global one, when there is one. */
  locks?: LockRequester | null
  /** `IDBKeyRange`, for the range of one memoir's assets. Default: the global one. */
  IDBKeyRange?: typeof IDBKeyRange
  /** The clock for `lastWrite` and tombstones. */
  now?: () => Date
  /** The device's local day, for seals. */
  today?: () => string
  /** The build written to `lastWrite`. */
  build?: string
}

export type Library = {
  /** Claims the library when nobody has (creates `meta['library']`); never replaces one. Not part of 4.1: the facade decides `origin` and `authoritative`. */
  ensure(init: { origin: LibraryMeta['origin']; authoritative: boolean; migrationId?: string }): Promise<LibraryMeta>
  list(): Promise<LibraryReport>
  /** The memoir with its data strings, or null. `loadResult` says why it is null. */
  load(id: string): Promise<Memoir | null>
  loadResult(id: string): Promise<LoadResult>
  /**
   * One asset's data string. `assetId` is a photo's entry id (what `MemoirSummary.coverAssetId` holds), or
   * `audio:<memoirId>` for the audio. Returns null for a memoir that is sealed today (and for one that cannot be
   * read, so that a seal this build cannot interpret never opens): `load` is the deliberate way to read one.
   */
  loadAsset(memoirId: string, assetId: string): Promise<string | null>
  /**
   * The 4.1 transaction with the 4.2 merge. `base` is the memoir the draft was started from (what `load`
   * returned; pass that very object so its hashes are reused), `null` for a new memoir.
   *
   * A save whose transaction committed but whose report could not be read afterwards resolves with
   * `report: null`; list again.
   */
  save(input: { draft: Memoir; base: Memoir | null }, signal?: AbortSignal): Promise<SaveResult>
  /**
   * Refuses (`changed`) unless the record still has the `updatedAt` and `rev` the person looked at
   * (`MemoirSummary.rev`, `loadResult().rev`). `rev` is there because two saves can share an `updatedAt`.
   */
  remove(id: string, expectedUpdatedAt: string, expectedRev: number, signal?: AbortSignal, options?: RemoveOptions): Promise<RemoveResult>
  /**
   * Restore (4.2). `incoming` is what `readLibraryBackup` returned: every memoir is validated first (one that
   * `parseMemoir` refuses throws before anything is written), then each one is decided and written in its own
   * transaction under the library lock, so a restore that fails half way (no room, a crash) keeps what it wrote
   * and never deletes anything. Running it again finishes the rest.
   *
   * The rules are `mergeLibrary`'s, decided against the stored record: newer `updatedAt` wins (an equal or older
   * copy is unchanged), a copy with no seal never replaces a stored sealed memoir and a copy whose id belongs to
   * a sealed record this build cannot read is left out (both counted, never named), the reserved notice memoir is
   * dropped, and a copy whose id belongs to a different memoir (a second different copy with the same id in the
   * file, or a stored record this build cannot read, which stays as it is) is added under a new id and listed in
   * `renamed`. That copy is remembered (`meta['restored-copies']`, by a fingerprint of its content), so running
   * the same restore again reports it unchanged instead of adding it again. The sealed clashes are judged against
   * the library as it was when the restore began, as before, and again against the record as it is when a copy is
   * about to replace it (another tab may have sealed it in between).
   *
   * Tombstones follow `options.tombstones`: `'respect'` (the default, for automatic imports) keeps a deleted memoir
   * deleted against a copy that is not newer than the delete, `'ignore'` (what a restore the person asked for
   * passes) brings it back and counts `restoredDeleted`. A replacement is written as it is (`derivedFrom:
   * 'replace'`, every asset record written, the writer stamp fresh, the keys a later build put on the record
   * kept); a memoir that is not replaced is not written, so it keeps its unknown fields and `_w`.
   *
   * A failure is the underlying error, unchanged (a `QuotaExceededError` classifies as before), or the signal's
   * reason when `signal` aborts between two memoirs. When the restore had begun, `mergeProgressOf(error)` says how
   * far it got. Because some memoirs may have been written, the old "Nothing was changed" wording does not hold.
   */
  merge(incoming: readonly Memoir[], options?: LibraryMergeOptions, signal?: AbortSignal): Promise<MergeOutcome>
  /**
   * Every readable memoir with its data strings, one at a time, for backup (4.2, 4.3), in id order, never the
   * reserved notice memoir. The ids are a snapshot taken when iteration starts, and they are all that is read up
   * front. Each memoir is read in its own transaction under the library lock, and the lock is not held while the
   * caller works on the one it was given, so a consumer may call other library operations in its loop. A memoir
   * saved after the snapshot is not included, one deleted since is skipped, and one saved since is given as it is
   * now. A memoir that refers to an asset that is not there is given without those entries (`onSkip` says which
   * first); one left with no photo, or that cannot be read, is not given and is reported. Rejects with
   * `LibraryReadOnlyError` when the library is closed to this build: an empty backup of a library nobody could
   * read would be a lie.
   *
   * What it gives is the app's `Memoir`, as `load` does: a field this build does not know, the writer stamp, and
   * the keys a later build kept around a sealed envelope (`MemoirRecord.envelope`) do not reach a backup, the same
   * as in today's backup, which packs parsed memoirs.
   */
  each(options?: EachOptions): AsyncIterable<Memoir>
  /**
   * Keeps values that could not be read as a memoir, verbatim (3.2 "salvage"), one transaction. A key that is
   * already there is left alone, so repeating an import adds nothing. The hashing happens before the
   * transaction. The summary of each record goes into `meta['salvage-index']` in the same transaction, which is
   * all `list` and `listSalvage` read, so a large `raw` is never read by them. A value that has no canonical JSON
   * form (a Blob, a cycle) gets a random key and is kept once per call. Callers pass modest batches: the whole
   * call is one transaction. `options.inTransaction` runs first inside that transaction, with it (4a: the migration
   * checks that it is still the run that owns the copy and asks the lease there; a throw aborts the transaction).
   */
  salvage(items: readonly SalvageInput[], signal?: AbortSignal, options?: SalvageOptions): Promise<SalvageResult>
  /** The salvage records without their `raw`, by key. Reads the index in `meta`, not the salvage store. */
  listSalvage(): Promise<SalvageSummary[]>
  /** One salvage record, `raw` included. */
  readSalvage(key: string): Promise<SalvageRecord | null>
}

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The entries of `meta['salvage-index']` that are summaries (a record without its `raw`). */
function summaryOfSalvage(record: SalvageRecord): SalvageSummary {
  const { raw, ...summary } = record
  void raw
  return summary
}

/**
 * The index again from the store: the entries already listed that are still stored are kept as they are, every other
 * stored record gets one made from it, and an entry whose record is gone is dropped. One cursor pass.
 */
async function rebuildSalvageIndex(store: IDBObjectStore, current: SalvageSummary[]): Promise<SalvageSummary[]> {
  const known = new Map(current.map((entry) => [entry.key, entry]))
  const rebuilt: SalvageSummary[] = []
  const request = store.openCursor()
  for (;;) {
    const cursor = await idbRequest(request)
    if (!cursor) break
    const value: unknown = cursor.value
    if (isRecord(value) && typeof value.key === 'string') {
      rebuilt.push(known.get(value.key) ?? summaryOfSalvage(value as unknown as SalvageRecord))
    }
    cursor.continue()
  }
  return rebuilt
}

function salvageIndexEntries(value: unknown): SalvageSummary[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is SalvageSummary => isRecord(entry) && typeof entry.key === 'string' && typeof entry.kind === 'string')
    : []
}

type Kind = 'photo' | 'audio'
type BodyRef = { ref: StoredAsset; kind: Kind; entryId: string | null }

/** The references a stored body holds, with the entry each belongs to. */
function bodyRefs(body: unknown): BodyRef[] {
  const refs: BodyRef[] = []
  if (!isRecord(body)) return refs
  if (Array.isArray(body.assets)) {
    for (const entry of body.assets) {
      if (isRecord(entry) && isStoredAsset(entry.dataUrl)) {
        refs.push({ ref: entry.dataUrl, kind: 'photo', entryId: typeof entry.id === 'string' ? entry.id : null })
      }
    }
  }
  if (isRecord(body.musicTrack) && isStoredAsset(body.musicTrack.dataUrl)) {
    refs.push({ ref: body.musicTrack.dataUrl, kind: 'audio', entryId: null })
  }
  if (isRecord(body.voiceNote) && isStoredAsset(body.voiceNote.dataUrl)) {
    refs.push({ ref: body.voiceNote.dataUrl, kind: 'audio', entryId: 'voice' })
  }
  return refs
}

function textLength(record: unknown): number {
  try {
    return isRecord(record) ? (JSON.stringify(record.body)?.length ?? 0) : 0
  } catch {
    return 0
  }
}

/** What a stored record adds to the library's statistics. Exported for the migration (4a), which must write the same totals. */
export function footprint(record: unknown): { photoBytes: number; audioBytes: number; textBytes: number } {
  const seen = new Set<string>()
  let photoBytes = 0
  let audioBytes = 0
  if (isRecord(record)) {
    for (const { ref, kind } of bodyRefs(record.body)) {
      if (seen.has(ref.key)) continue
      seen.add(ref.key)
      if (kind === 'photo') photoBytes += ref.size
      else audioBytes += ref.size
    }
  }
  return { photoBytes, audioBytes, textBytes: textLength(record) }
}

/**
 * The statistics after a record changes from `before` to `after`. A count that would go below zero is clamped
 * to zero rather than refused: the numbers are our own accounting (3.12), and a drifted one must not block a
 * save. 4a (migration) must write the right totals when it copies, since nothing here repairs them.
 */
export function nextStats(
  stats: LibraryMeta['stats'],
  before: ReturnType<typeof footprint> | null,
  after: ReturnType<typeof footprint> | null,
): LibraryMeta['stats'] {
  const sum = (key: 'photoBytes' | 'audioBytes' | 'textBytes') =>
    Math.max(0, stats[key] - (before?.[key] ?? 0) + (after?.[key] ?? 0))
  return {
    memoirs: Math.max(0, stats.memoirs + (after ? 1 : 0) - (before ? 1 : 0)),
    photoBytes: sum('photoBytes'),
    audioBytes: sum('audioBytes'),
    textBytes: sum('textBytes'),
  }
}

// ---------------------------------------------------------------------------------------------------
// Hashes of data that was loaded (4.1 cost)

/**
 * Content hashes of data strings this library has read or written, so that a save hashes only data it has not
 * seen. A load fills one in from the hashes the stored body recorded, and keeps it for the `Memoir` it returned
 * (`memos`), so a save that is given that memoir as `base` finds every unchanged photo by its data string and
 * does not hash it again. A save fills the same memo for what it writes, and keeps it for the memoir it
 * returns. A string that is not in the memo is hashed (once per save), which is always correct.
 */
class HashMemo {
  private readonly photo = new Map<string, string>()
  private readonly audio = new Map<string, string>()

  private table(kind: Kind): Map<string, string> {
    return kind === 'photo' ? this.photo : this.audio
  }

  learn(kind: Kind, data: string, hash: string): void {
    this.table(kind).set(data, hash)
  }

  hash(kind: Kind, data: string): string {
    const table = this.table(kind)
    let hash = table.get(data)
    if (hash === undefined) {
      hash = assetHash(kind, data)
      table.set(data, hash)
    }
    return hash
  }

  readonly hashOf: HashOf = (kind, data) => this.hash(kind, data)
}

// ---------------------------------------------------------------------------------------------------
// Placeholders (4.2)

/**
 * The stand-in for a data string while `mergeDraftForSave` compares and merges memoirs. A photo's is a
 * non-empty string that is equal to another exactly when size and content hash are equal (the entry's own `id`
 * is a separate field, so it needs no part in it). The audio's must still pass `parseMemoir`, which only accepts
 * a base64 audio data URL, so it is one. Neither is real data, and `data:audio/x-memoir-asset` is no audio type
 * a person's file has.
 */
function placeholderFor(kind: Kind, size: number, hash: string): string {
  return kind === 'photo' ? `asset:${size}:${hash}` : `data:audio/x-memoir-asset;base64,${size}/${hash}`
}

/** Every data string a parsed memoir holds. */
function dataStrings(memoir: Memoir): string[] {
  return [
    ...memoir.assets.map((asset) => asset.dataUrl),
    ...(memoir.musicTrack?.kind === 'audio' ? [memoir.musicTrack.dataUrl] : []),
    ...(memoir.voiceNote ? [memoir.voiceNote.dataUrl] : []),
  ]
}

/** A memoir with placeholders for its data strings, and what each placeholder stands for. */
function withPlaceholders(memoir: Memoir, memo: HashMemo): { memoir: Memoir; data: Map<string, string> } {
  const data = new Map<string, string>()
  const stand = (kind: Kind, real: string): string => {
    const placeholder = placeholderFor(kind, real.length, memo.hash(kind, real))
    data.set(placeholder, real)
    return placeholder
  }
  const assets = memoir.assets.map((asset) => ({ ...asset, dataUrl: stand('photo', asset.dataUrl) }))
  const track = memoir.musicTrack
  return {
    memoir: {
      ...memoir,
      assets,
      ...(track?.kind === 'audio' ? { musicTrack: { ...track, dataUrl: stand('audio', track.dataUrl) } } : {}),
      ...(memoir.voiceNote ? { voiceNote: { ...memoir.voiceNote, dataUrl: stand('audio', memoir.voiceNote.dataUrl) } } : {}),
    },
    data,
  }
}

/** The inverse: every placeholder that `data` knows becomes its data again. */
function withData(memoir: Memoir, data: ReadonlyMap<string, string>): Memoir {
  const track = memoir.musicTrack
  return {
    ...memoir,
    assets: memoir.assets.map((asset) => ({ ...asset, dataUrl: data.get(asset.dataUrl) ?? asset.dataUrl })),
    ...(track?.kind === 'audio' ? { musicTrack: { ...track, dataUrl: data.get(track.dataUrl) ?? track.dataUrl } } : {}),
    ...(memoir.voiceNote ? { voiceNote: { ...memoir.voiceNote, dataUrl: data.get(memoir.voiceNote.dataUrl) ?? memoir.voiceNote.dataUrl } } : {}),
  }
}

/** The stored body with a placeholder wherever a stored reference is: the memoir as `parseMemoir` reads it, without any data. */
function placeholderBody(body: Record<string, unknown>): Record<string, unknown> {
  const hydrated = hydrateBody(body, (_key, ref, kind) => placeholderFor(kind, ref.size, ref.hash))
  // The lookup always answers, so nothing is ever missing.
  return hydrated.ok ? hydrated.raw : body
}

// ---------------------------------------------------------------------------------------------------
// The library

export const NOTICES_KEY = 'notices'
export const IMPORTS_KEY = 'imports'
/**
 * Ids removed before `meta['imports']` exists (4a writes it once, at migration). They wait here and 4a moves them
 * into `imports.scrub`; see docs/19 3.6.
 */
export const SCRUB_KEY = 'scrub'
/**
 * `meta['salvage-index']`: the `SalvageSummary` of every salvage record, written in the same transaction as the
 * record it describes. `list` and `listSalvage` read only this, never a `raw` value (a salvaged archive can be
 * large, and `list` runs after every save). It holds titles, so it is as private as the records: Delete all (3.11)
 * clears it together with the salvage store, a migration that stopped before it was authoritative clears it with
 * the store, and the scrub task of 3.6 must update it in the same transaction as every salvage record it removes.
 * `salvage` rebuilds it with one cursor pass when it is missing, is not an array or lists fewer records than the
 * store holds.
 */
export const SALVAGE_INDEX_KEY = 'salvage-index'
/**
 * `meta['restored-copies']`: the copies a restore added under a new id, so that running the same restore again
 * does not add them again. Not `imports.renamed`: that list means something else to the imports of 4b (an entry
 * there makes later edits of its id new memoirs). Delete all (3.11) deletes it by name, in the same
 * transaction that clears the stores, next to `meta['salvage-index']`.
 */
export const RESTORED_COPIES_KEY = 'restored-copies'

/**
 * The guard against a stand-in of the merge (4.2) being written as data: the id of the first asset whose data
 * is one of the placeholder strings `created` in this save and is not also a real value the save holds (`real`).
 * Real data that merely looks like a placeholder (a photo whose string is `asset:hello`) is not one of the strings
 * created here, and a real string that equals a created placeholder is in `real`, so neither is refused.
 */
export function findPlaceholderLeak(
  assets: ReadonlyArray<{ id: string; data: string }>,
  created: ReadonlySet<string>,
  real: ReadonlySet<string>,
): string | null {
  const leaked = assets.find((asset) => created.has(asset.data) && !real.has(asset.data))
  return leaked ? leaked.id : null
}

type SaveBuild = { built: BuiltRecord; created: Set<string>; real: Set<string> }

function summaryOf(record: MemoirRecord, memoir: Memoir, today: string): MemoirSummary {
  const rev = typeof record.rev === 'number' ? record.rev : 0
  if (isSealed(memoir, today)) {
    return {
      sealed: true,
      id: memoir.id,
      createdAt: memoir.createdAt,
      updatedAt: memoir.updatedAt,
      rev,
      day: memoirDay(memoir),
      ...(memoir.dayDate !== undefined ? { dayDate: memoir.dayDate } : {}),
      sealedUntil: memoir.sealedUntil ?? '',
    }
  }
  const refs = bodyRefs(record.body)
  const { assets, sections, musicTrack, voiceNote, ...rest } = memoir
  void sections
  void voiceNote
  const cover = typeof record.cover === 'string' ? refs.find(({ ref, kind }) => kind === 'photo' && ref.key === record.cover) : undefined
  const plain = assets.map((asset) => {
    const { dataUrl, ...kept } = asset
    void dataUrl
    return kept
  })
  return {
    ...rest,
    sealed: false,
    rev,
    day: memoirDay(memoir),
    assets: plain,
    coverAssetId: cover?.entryId ?? null,
    photoCount: refs.filter(({ kind }) => kind === 'photo').length,
    hasAudio: musicTrack?.kind === 'audio',
    bytes: refs.reduce((total, { ref }) => total + ref.size, 0),
    ...(Array.isArray(record.swatches) ? { swatches: record.swatches } : {}),
  }
}

function describeDamaged(record: unknown): UnreadableArchiveRecord {
  const body = isRecord(record) ? record.body : null
  const seen = describeUnreadableRecord(isRecord(body) ? body : null)
  const id = seen.id ?? (isRecord(record) && typeof record.id === 'string' && record.id ? record.id : null)
  return { id, title: seen.title }
}

export function createLibrary(options: LibraryOptions): Library {
  const { store } = options
  const now = options.now ?? (() => new Date())
  const today = options.today ?? (() => todayDay())
  const build = options.build ?? BUILD
  const memos = new WeakMap<Memoir, HashMemo>()

  function keyRange(): typeof IDBKeyRange {
    const range = options.IDBKeyRange ?? (typeof IDBKeyRange === 'undefined' ? undefined : IDBKeyRange)
    if (!range) throw new LibraryOpenError('unavailable')
    return range
  }

  /** Runs `run` under the library lock with an open handle; a handle that was closed before it began is replaced once. */
  function locked<T>(run: (handle: LibraryHandle) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withLibraryLock(async () => {
      for (let attempt = 0; ; attempt += 1) {
        try {
          signal?.throwIfAborted()
          return await run(await store.open())
        } catch (error) {
          if (attempt === 0 && error instanceof LibraryOpenError && error.reason === 'closed') {
            // The browser dropped the connection and has not said so yet (Safari): retire it so the retry opens a new one.
            store.close()
            continue
          }
          throw error
        }
      }
    }, { signal, ...(options.locks !== undefined ? { locks: options.locks } : {}) })
  }

  async function read<T>(handle: LibraryHandle, stores: LibraryStoreName[], run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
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

  // --- list

  async function readReport(handle: LibraryHandle): Promise<LibraryReport> {
    return read(handle, [STORE_META, STORE_MEMOIRS, STORE_ASSETS], async (tx) => {
      const metas = tx.objectStore(STORE_META)
      const meta: unknown = await idbRequest(metas.get(LIBRARY_META_KEY))
      const gate = libraryGate(meta)
      const readOnly = !gate.writable && gate.reason !== 'no-meta'
        ? (gate.reason === 'newer-format' ? 'newer-format' as const : 'unreadable-meta' as const)
        : undefined
      const libraryMeta = gate.writable ? (meta as LibraryMeta) : null
      const base = {
        mode: 'v4' as const,
        gate,
        ...(readOnly ? { readOnly } : {}),
        ...(libraryMeta ? { authoritative: libraryMeta.authoritative, stats: libraryMeta.stats, ...(libraryMeta.lastWrite ? { lastWrite: libraryMeta.lastWrite } : {}) } : {}),
      }
      // A library that is closed to this build (or not claimed yet) is not interpreted at all.
      if (!gate.writable) return { summaries: [], unreadable: [], notices: [], ...base }
      // A Delete all that has begun: nothing of the library is shown while it waits to finish.
      if ((await idbRequest(metas.get(CLEAR_INTENT_KEY))) !== undefined) {
        return { summaries: [], unreadable: [], notices: [], ...base, clearPending: true as const }
      }

      const noticeRecord: unknown = await idbRequest(metas.get(NOTICES_KEY))
      const records = (await idbRequest(tx.objectStore(STORE_MEMOIRS).getAll())) as unknown[]
      const assetKeys = (await idbRequest(tx.objectStore(STORE_ASSETS).getAllKeys())) as unknown[]
      const have = new Set<string>()
      for (const key of assetKeys) {
        if (Array.isArray(key) && typeof key[0] === 'string' && typeof key[1] === 'string') have.add(`${key[0]}\0${key[1]}`)
      }

      const todayValue = today()
      const summaries: MemoirSummary[] = []
      const unreadable: UnreadableArchiveRecord[] = []
      for (const candidate of records) {
        if (!isRecord(candidate) || typeof candidate.id !== 'string' || !isRecord(candidate.body)) {
          unreadable.push(describeDamaged(candidate))
          continue
        }
        const record = candidate as unknown as MemoirRecord
        const item = readStoredRecord(placeholderBody(record.body), SEAL_AWARE)
        if (!item || item.memoir.id !== record.id) {
          unreadable.push(describeDamaged(record))
          continue
        }
        if (bodyRefs(record.body).some(({ ref }) => !have.has(`${record.id}\0${ref.key}`))) {
          unreadable.push(describeDamaged(record))
          continue
        }
        summaries.push(summaryOf(record, item.memoir, todayValue))
      }
      // 3.4: what migration and imports kept verbatim is listed with the same words (the id and title that may be
      // seen, written when it was kept; never a sealed memoir's title). It comes from the small index in `meta`: the
      // salvage store itself is not read, because its values are the raw originals and can be large.
      for (const summary of salvageIndexEntries(await idbRequest(metas.get(SALVAGE_INDEX_KEY)))) {
        if (UNREADABLE_SALVAGE.has(summary.kind)) {
          unreadable.push({ id: typeof summary.id === 'string' ? summary.id : null, title: typeof summary.title === 'string' ? summary.title : null })
        }
      }
      summaries.sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : left.id < right.id ? -1 : 1))
      const notices = Array.isArray(noticeRecord)
        ? noticeRecord.filter((entry): entry is Notice => isRecord(entry) && typeof entry.kind === 'string')
        : []
      return { summaries, unreadable, notices, ...base }
    })
  }

  /** The report after a commit. The write is done whatever happens here, so a failure is `null`, not a rejection. */
  async function tryReport(handle: LibraryHandle): Promise<LibraryReport | null> {
    try {
      return await readReport(handle)
    } catch {
      return null
    }
  }

  // --- load

  /**
   * `partial` (for `each`, a backup): a memoir that refers to assets that are not there is given without those
   * entries and says which (`partial`), so the text and the photos it does have are not lost to a backup. The stored
   * record is not touched. `load` never asks for it: a memoir the person could edit and save must not lose the
   * entries it refers to.
   */
  async function loadOn(handle: LibraryHandle, id: string, { partial = false }: { partial?: boolean } = {}): Promise<LoadResult> {
    return read(handle, [STORE_META, STORE_MEMOIRS, STORE_ASSETS], async (tx) => {
      const meta: unknown = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
      const gate = libraryGate(meta)
      if (!gate.writable) return { ok: false, reason: 'unavailable', gate } as const
      if ((await idbRequest(tx.objectStore(STORE_META).get(CLEAR_INTENT_KEY))) !== undefined) throw new LibraryClearPendingError()
      const record: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(id))
      if (record === undefined) return { ok: false, reason: 'missing' } as const
      if (!isRecord(record) || !isRecord(record.body)) return { ok: false, reason: 'unreadable' } as const
      const refs = bodyRefs(record.body)
      const assets = tx.objectStore(STORE_ASSETS)
      const found = await Promise.all(refs.map(({ ref }) => idbRequest(assets.get([id, ref.key])) as Promise<unknown>))
      const present: AssetRecord[] = []
      const memo = new HashMemo()
      found.forEach((asset, index) => {
        if (isRecord(asset) && typeof asset.data === 'string' && typeof asset.id === 'string') {
          present.push(asset as unknown as AssetRecord)
          memo.learn(refs[index].kind, asset.data, refs[index].ref.hash)
        }
      })
      const stored = record as unknown as MemoirRecord
      const loaded = memoirFromRecord(stored, present)
      const rev = typeof record.rev === 'number' ? record.rev : 0
      if (!loaded.ok) {
        if (loaded.reason === 'unreadable') return { ok: false, reason: 'unreadable' } as const
        if (!partial) return { ok: false, reason: 'missing-assets', missing: loaded.missing } as const
        // Without the entries whose data is not there; a memoir left with no photo at all is not a memoir.
        const gone = new Set(loaded.missing)
        const isGone = (entry: unknown) => isRecord(entry) && isStoredAsset(entry.dataUrl) && gone.has(entry.dataUrl.key)
        const trimmed: Record<string, unknown> = { ...record.body }
        if (Array.isArray(trimmed.assets)) trimmed.assets = trimmed.assets.filter((entry: unknown) => !isGone(entry))
        if (isGone(trimmed.musicTrack)) delete trimmed.musicTrack
        if (isGone(trimmed.voiceNote)) delete trimmed.voiceNote
        const again = memoirFromRecord({ ...stored, body: trimmed }, present)
        if (!again.ok) return { ok: false, reason: 'missing-assets', missing: loaded.missing } as const
        memos.set(again.memoir, memo)
        return { ok: true, memoir: again.memoir, rev, partial: loaded.missing } as const
      }
      memos.set(loaded.memoir, memo)
      return { ok: true, memoir: loaded.memoir, rev } as const
    })
  }

  // --- save

  /**
   * The 4.1 transaction body: given the draft and base as placeholders, merges onto the record that is stored
   * now and builds what to write. Awaits only requests of `tx`.
   */
  async function buildSave(
    tx: IDBTransaction,
    input: { draft: Memoir; base: Memoir | null },
    placeholders: { draft: ReturnType<typeof withPlaceholders>; base: ReturnType<typeof withPlaceholders> | null },
    memo: HashMemo,
    stored: unknown,
    signal: AbortSignal | undefined,
  ): Promise<SaveBuild> {
    const { draft } = input
    const todayValue = today()
    const made = [...(placeholders.base?.data ?? []), ...placeholders.draft.data]
    if (stored === undefined) {
      // Nothing stored (a new memoir, or one deleted since: a save after a delete is a deliberate new write).
      return {
        built: recordFromEdit(draft, null, { rev: 1, today: todayValue, hashOf: memo.hashOf }),
        created: new Set(made.map(([placeholder]) => placeholder)),
        real: new Set(made.map(([, data]) => data)),
      }
    }
    if (!isRecord(stored) || !isRecord(stored.body)) throw new LibraryRecordError('unreadable', draft.id)
    const record = stored as unknown as MemoirRecord

    // 4.2: the three memoirs the merge compares carry placeholders, so no photo is read or compared byte by byte.
    const { draft: draftPh, base: basePh } = placeholders
    const known = new Map<string, string>([...(basePh?.data ?? []), ...draftPh.data])
    const current = readStoredRecord(placeholderBody(record.body), SEAL_AWARE)
    if (!current || current.memoir.id !== draft.id) throw new LibraryRecordError('unreadable', draft.id)
    const merged = mergeDraftForSave(draftPh.memoir, basePh?.memoir ?? null, current.memoir)

    // Turn placeholders back into data. The draft and the base hold the data of every photo they know. Every
    // other stored reference is read from the store here: a photo added elsewhere since the draft was loaded,
    // one the draft removed, and any data the parsed memoir cannot see (a link or an unknown kind of track that
    // carries a data string, audio the current checks refuse). The body keeps those as they were, so they need
    // their real data; a stand-in would be written in its place.
    const resolved = new Map(known)
    for (const { ref, kind } of bodyRefs(record.body)) {
      const placeholder = placeholderFor(kind, ref.size, ref.hash)
      if (resolved.has(placeholder)) continue
      const asset: unknown = await idbRequest(tx.objectStore(STORE_ASSETS).get([draft.id, ref.key]))
      if (!isRecord(asset) || typeof asset.data !== 'string') throw new LibraryRecordError('missing-assets', draft.id, ref.key)
      resolved.set(placeholder, asset.data)
      memo.learn(kind, asset.data, ref.hash)
    }
    const wanted = dataStrings(merged)
    if (wanted.some((placeholder) => !resolved.has(placeholder))) {
      throw new LibraryCodecError('The merge produced an asset that nothing stored or drafted.')
    }
    signal?.throwIfAborted()
    const edited = withData(merged, resolved)

    // The stored record as the pass-through's baseline, with the real data of every reference.
    const stand: AssetRecord[] = bodyRefs(record.body).map(({ ref, kind }) => {
      const placeholder = placeholderFor(kind, ref.size, ref.hash)
      return { memoirId: draft.id, id: ref.key, kind, mime: ref.mime, encoding: 'data-url', data: resolved.get(placeholder) ?? placeholder, size: ref.size }
    })
    const baseline = memoirFromRecord(record, stand)
    if (!baseline.ok) throw new LibraryRecordError('unreadable', draft.id)
    const rev = (typeof record.rev === 'number' ? record.rev : 0) + 1
    const created = new Set(resolved.keys())
    for (const { ref, kind } of bodyRefs(record.body)) created.add(placeholderFor(kind, ref.size, ref.hash))
    return {
      built: recordFromEdit(edited, baseline, { rev, today: todayValue, before: storedRefs(record.body), hashOf: memo.hashOf }),
      created,
      real: new Set(resolved.values()),
    }
  }

  // --- merge (restore, 4.2)

  type MergeStep = {
    kind: 'added' | 'updated' | 'unchanged' | 'kept' | 'hidden' | 'deleted' | 'renamed'
    remember: boolean
    /** For `renamed`: the id the copy has now. */
    newId?: string
    /** The memoir was deleted here (a tombstone) and this restore brought it back on purpose. */
    revived?: boolean
  }

  /** What a merge remembers between memoirs. Only changed after a step has committed, so a retried step starts from the same state. */
  type MergeState = {
    usedIds: Set<string>
    seen: Map<string, Memoir[]>
    /** Whether the id's stored memoir was sealed when the merge first met the id: the clash is judged against the library as it was, as the old restore did. */
    origin: Map<string, boolean>
    makeId: () => string
    tombstones: 'respect' | 'ignore'
    /** `meta['clearedAt']` as the first step of this restore found it (`null`: never cleared); undefined until then. A Delete all that moves it ends the restore. */
    clearedAt: string | null | undefined
  }

  /** `meta['restored-copies']` */
  type RestoredCopy = { oldId: string; updatedAt: string; key: string; newId: string }

  function restoredCopies(value: unknown): RestoredCopy[] {
    return Array.isArray(value)
      ? value.filter((entry): entry is RestoredCopy => isRecord(entry) && typeof entry.oldId === 'string' && typeof entry.key === 'string' && typeof entry.newId === 'string')
      : []
  }

  /**
   * Every data string of the memoir is hashed here, before the lock and the transaction, so the transaction only
   * looks hashes up. Returns what names this exact copy: SHA-256 of the canonical text of the memoir with each data
   * string standing as its size and content hash (never the data itself, which can be large).
   */
  async function fingerprintOf(memoir: Memoir, memo: HashMemo): Promise<string> {
    return sha256Hex(canonicalJson(withPlaceholders(memoir, memo).memoir))
  }

  /** A fresh id that no record, tombstone or incoming memoir has. Awaits only requests of `tx`. */
  async function freshMergeId(tx: IDBTransaction, state: MergeState): Promise<string> {
    const memoirs = tx.objectStore(STORE_MEMOIRS)
    const tombstones = tx.objectStore(STORE_TOMBSTONES)
    const tried = new Set<string>()
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const id = state.makeId()
      if (!id || state.usedIds.has(id) || tried.has(id)) continue
      tried.add(id)
      const taken: unknown = await idbRequest(memoirs.get(id))
      const deleted: unknown = await idbRequest(tombstones.get(id))
      if (taken === undefined && deleted === undefined) return id
    }
    throw new Error("Couldn't make a new id for a restored memoir.")
  }

  /** Puts a built record with its assets, releases what it no longer refers to, clears a tombstone and moves the statistics. */
  function putMerged(tx: IDBTransaction, meta: LibraryMeta, built: BuiltRecord, before: unknown): void {
    const id = built.record.id
    const assets = tx.objectStore(STORE_ASSETS)
    tx.objectStore(STORE_MEMOIRS).put(built.record)
    for (const asset of built.write) assets.put(asset)
    for (const key of built.release) assets.delete([id, key])
    // As in a save: a copy that is added back after a delete is a deliberate new write.
    tx.objectStore(STORE_TOMBSTONES).delete(id)
    tx.objectStore(STORE_META).put({
      ...meta,
      stats: nextStats(meta.stats, before === undefined ? null : footprint(before), footprint(built.record)),
      lastWrite: { at: now().toISOString(), build },
    }, LIBRARY_META_KEY)
  }

  /**
   * One incoming memoir, decided against what is stored now and written, in the caller's transaction. The order of
   * the rules is `runLibraryRestore` then `mergeLibrary`: the sealed clashes first, then a repeat of an earlier
   * incoming id, then the stored record. Awaits only requests of `tx`.
   */
  async function mergeStep(
    tx: IDBTransaction,
    candidate: Memoir,
    memo: HashMemo,
    fingerprint: string,
    state: MergeState,
    probe: { sealedBefore: boolean },
  ): Promise<MergeStep> {
    const metas = tx.objectStore(STORE_META)
    const tombstones = tx.objectStore(STORE_TOMBSTONES)
    const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
    if (!meta.authoritative) throw new LibraryNotAuthoritativeError()
    // A Delete all that finished since the restore began ends it (see `LibraryClearedDuringRestoreError`). The first step takes the
    // baseline; a step that is run again after a dropped connection reads the same one.
    const clearedAt = typeof meta.clearedAt === 'string' ? meta.clearedAt : null
    if (state.clearedAt === undefined) state.clearedAt = clearedAt
    else if (state.clearedAt !== clearedAt) throw new LibraryClearedDuringRestoreError()
    const stored: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(candidate.id))

    let current: { record: MemoirRecord; memoir: Memoir } | null = null
    let blocked: 'hidden' | 'taken' | null = null
    if (stored !== undefined) {
      const body = isRecord(stored) && isRecord(stored.body) ? stored.body : null
      const item = body ? readStoredRecord(placeholderBody(body), SEAL_AWARE) : null
      if (item && item.memoir.id === candidate.id) current = { record: stored as unknown as MemoirRecord, memoir: item.memoir }
      // A record this build cannot read stays as it is: one that carries a seal hides its id (a plain copy would
      // undo the seal), any other has its id taken, so the copy is added under a new one.
      else blocked = body && carriesSeal(body) ? 'hidden' : 'taken'
    }
    if (blocked === 'hidden') return { kind: 'hidden', remember: false }
    // A copy with no seal never replaces a sealed memoir that is stored: that would quietly undo the seal.
    probe.sealedBefore = state.origin.get(candidate.id) ?? (current !== null && sealDay(current.memoir) !== '')
    if (probe.sealedBefore && sealDay(candidate) === '') return { kind: 'kept', remember: false }

    /** Whether the person deleted this id here, and the restore may not bring it back. */
    const stillDeleted = async (id: string, copyUpdatedAt: string): Promise<{ deleted: boolean; revived: boolean }> => {
      const tombstone: unknown = await idbRequest(tombstones.get(id))
      if (tombstone === undefined) return { deleted: false, revived: false }
      // An explicit restore brings back what the person deleted, as the old restore did; only an automatic
      // import (4b) keeps it deleted. A copy not newer than the delete is the deleted memoir or an older version.
      if (state.tombstones === 'ignore') return { deleted: false, revived: true }
      const deletedAt = isRecord(tombstone) && typeof tombstone.updatedAt === 'string' ? Date.parse(tombstone.updatedAt) : Number.NaN
      const incomingAt = Date.parse(copyUpdatedAt)
      const stays = Number.isNaN(deletedAt) || Number.isNaN(incomingAt) || incomingAt <= deletedAt
      return { deleted: stays, revived: false }
    }

    const addUnderNewId = async (): Promise<MergeStep> => {
      // A copy this restore (or an earlier run of it) already added under a new id is not added again.
      const copies = restoredCopies(await idbRequest(metas.get(RESTORED_COPIES_KEY)))
      const known = copies.find((copy) => copy.oldId === candidate.id && copy.key === fingerprint)
      if (known) {
        const here: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(known.newId))
        if (here !== undefined) return { kind: 'unchanged', remember: true }
        // Gone from here since: deleted (a tombstone) or cleared. It follows the same rule as any other memoir.
        const gone = await stillDeleted(known.newId, candidate.updatedAt)
        if (gone.deleted) return { kind: 'deleted', remember: false }
        putMerged(tx, meta, recordFromEdit({ ...candidate, id: known.newId }, null, { rev: 1, derivedFrom: 'replace', today: today(), hashOf: memo.hashOf }), undefined)
        return { kind: 'renamed', newId: known.newId, remember: true, revived: gone.revived }
      }
      const newId = await freshMergeId(tx, state)
      const built = recordFromEdit({ ...candidate, id: newId }, null, { rev: 1, derivedFrom: 'replace', today: today(), hashOf: memo.hashOf })
      putMerged(tx, meta, built, undefined)
      metas.put([...copies, { oldId: candidate.id, updatedAt: candidate.updatedAt, key: fingerprint, newId }], RESTORED_COPIES_KEY)
      return { kind: 'renamed', newId, remember: true }
    }

    const earlier = state.seen.get(candidate.id)
    if (earlier) {
      if (earlier.some((item) => sameContent(item, candidate))) return { kind: 'unchanged', remember: false }
      return addUnderNewId()
    }
    if (blocked === 'taken') return addUnderNewId()

    if (!current) {
      // Gone from here: a copy that is not newer than the delete stays deleted when tombstones are respected; a
      // newer one was edited after the delete, and an edit is never discarded.
      const gone = await stillDeleted(candidate.id, candidate.updatedAt)
      if (gone.deleted) return { kind: 'deleted', remember: false }
      putMerged(tx, meta, recordFromEdit(candidate, null, { rev: 1, derivedFrom: 'replace', today: today(), hashOf: memo.hashOf }), undefined)
      return { kind: 'added', remember: true, revived: gone.revived }
    }

    // `sameContent` against the stored copy is not needed: equal content has an equal `updatedAt`, which is not newer.
    if (!isIncomingNewer(current.memoir.updatedAt, candidate.updatedAt)) return { kind: 'unchanged', remember: true }
    // The record as it is now, not as the restore first met it: another tab may have sealed it since (it takes the
    // lock between two memoirs of one restore), and a copy with no seal must not undo that.
    if (sealDay(current.memoir) !== '' && sealDay(candidate) === '') return { kind: 'kept', remember: false }

    // The stored record stands in as the baseline with a placeholder for each data string, so no stored photo is read:
    // the replacement carries its record-level keys and says which asset keys it no longer refers to.
    const refs = bodyRefs(current.record.body)
    const stand: AssetRecord[] = refs.map(({ ref, kind }) => ({
      memoirId: candidate.id,
      id: ref.key,
      kind,
      mime: ref.mime,
      encoding: 'data-url',
      data: placeholderFor(kind, ref.size, ref.hash),
      size: ref.size,
    }))
    const baseline = memoirFromRecord(current.record, stand)
    if (!baseline.ok) throw new LibraryRecordError('unreadable', candidate.id)
    const rev = (typeof current.record.rev === 'number' ? current.record.rev : 0) + 1
    const built = recordFromEdit(candidate, baseline, { rev, derivedFrom: 'replace', today: today(), hashOf: memo.hashOf })
    const created = new Set(stand.map((asset) => asset.data))
    const real = new Set(dataStrings(candidate))
    if (findPlaceholderLeak(built.assets, created, real) !== null) {
      throw new LibraryCodecError('The memoir holds a placeholder where photo or audio data belongs, so nothing was written.')
    }
    putMerged(tx, meta, built, current.record)
    return { kind: 'updated', remember: true }
  }

  // --- the API

  const library: Library = {
    ensure(init) {
      return locked((handle) => handle.ensureMeta(() => newLibraryMeta({ ...init, now: now().toISOString() })))
    },

    list() {
      return locked((handle) => readReport(handle))
    },

    loadResult(id) {
      return locked((handle) => loadOn(handle, id))
    },

    async load(id) {
      const result = await library.loadResult(id)
      return result.ok ? result.memoir : null
    },

    loadAsset(memoirId, assetId) {
      return locked((handle) => read(handle, [STORE_META, STORE_MEMOIRS, STORE_ASSETS], async (tx) => {
        const meta: unknown = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
        if (!libraryGate(meta).writable) return null
        if ((await idbRequest(tx.objectStore(STORE_META).get(CLEAR_INTENT_KEY))) !== undefined) throw new LibraryClearPendingError()
        const record: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(memoirId))
        if (!isRecord(record) || !isRecord(record.body)) return null
        const item = readStoredRecord(placeholderBody(record.body), SEAL_AWARE)
        if (!item || isSealed(item.memoir, today())) return null
        const refs = bodyRefs(record.body)
        const at = assetId === audioAssetKey(memoirId)
          ? refs.find(({ kind, entryId }) => kind === 'audio' && entryId === null)
          : assetId === voiceAssetKey(memoirId)
          ? refs.find(({ kind, entryId }) => kind === 'audio' && entryId === 'voice')
          : refs.find(({ kind, entryId }) => kind === 'photo' && entryId === assetId)
        if (!at) return null
        const asset: unknown = await idbRequest(tx.objectStore(STORE_ASSETS).get([memoirId, at.ref.key]))
        return isRecord(asset) && typeof asset.data === 'string' ? asset.data : null
      }))
    },

    async save(input, signal) {
      signal?.throwIfAborted()
      // Hashes of the memoir the draft came from; a base this library did not load is hashed once here.
      const memo = (input.base && memos.get(input.base)) || new HashMemo()
      // Hashing happens here, before the transaction opens, for the data that has no known hash; inside it the
      // memo answers every string again, so the transaction does no hashing of what the draft already holds.
      const placeholders = { draft: withPlaceholders(input.draft, memo), base: input.base ? withPlaceholders(input.base, memo) : null }
      return locked(async (handle) => {
        const built = await handle.write([STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES], async (tx) => {
          const metas = tx.objectStore(STORE_META)
          const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
          if (!meta.authoritative) throw new LibraryNotAuthoritativeError()
          const memoirs = tx.objectStore(STORE_MEMOIRS)
          const stored: unknown = await idbRequest(memoirs.get(input.draft.id))
          signal?.throwIfAborted()
          // A stale tab's copy of a memoir that Delete all removed must not bring it back (3.11 watermark). A copy
          // made after the Delete all is a deliberate new write and goes through, as after a single delete.
          // An id with a tombstone was deleted the ordinary way since (the single-delete rule applies, as for any
          // memoir whose record is gone): this only guards what Delete all removed, which leaves no tombstone.
          if (stored === undefined && input.base !== null && isOlderThanClear(meta, input.base.updatedAt)
            && (await idbRequest(tx.objectStore(STORE_TOMBSTONES).get(input.draft.id))) === undefined) {
            throw new LibraryClearedBaseError(input.draft.id)
          }
          const { built: result, created, real } = await buildSave(tx, input, placeholders, memo, stored, signal)
          // Fail closed: a stand-in of the merge must never be written as data. The draft is kept.
          if (findPlaceholderLeak(result.assets, created, real) !== null) {
            throw new LibraryCodecError('The memoir holds a placeholder where photo or audio data belongs, so nothing was written.')
          }
          const assets = tx.objectStore(STORE_ASSETS)
          memoirs.put(result.record)
          for (const asset of result.write) assets.put(asset)
          for (const key of result.release) assets.delete([input.draft.id, key])
          // A save after a delete is a deliberate new write, so the tombstone goes. The id stays in the scrub list
          // (3.6): the scrub task only removes old copies of it from pre-v4, the inbox and salvage, which is still right.
          tx.objectStore(STORE_TOMBSTONES).delete(input.draft.id)
          metas.put({
            ...meta,
            stats: nextStats(meta.stats, stored === undefined ? null : footprint(stored), footprint(result.record)),
            lastWrite: { at: now().toISOString(), build },
          }, LIBRARY_META_KEY)
          return result
        })
        // A memo for exactly the strings of the memoir returned: what the old base held, this save has dropped, and
        // data the parsed memoir cannot see are not kept alive by it. (A load builds its memo from the data it read.)
        const fresh = new HashMemo()
        const refs = storedRefs(built.record.body)
        const shown = new Set(dataStrings(built.memoir))
        for (const asset of built.assets) {
          const hash = refs.get(asset.id)?.hash
          if (hash !== undefined && shown.has(asset.data) && (asset.kind === 'photo' || asset.kind === 'audio')) fresh.learn(asset.kind, asset.data, hash)
        }
        memos.set(built.memoir, fresh)
        return { saved: built.memoir, report: await tryReport(handle) }
      }, signal)
    },

    async remove(id, expectedUpdatedAt, expectedRev, signal, removeOptions) {
      return locked(async (handle) => {
        const outcome = await handle.write([STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES], async (tx) => {
          await removeOptions?.inTransaction?.(tx)
          const metas = tx.objectStore(STORE_META)
          const memoirs = tx.objectStore(STORE_MEMOIRS)
          const meta = (await idbRequest(metas.get(LIBRARY_META_KEY))) as LibraryMeta
          const stored: unknown = await idbRequest(memoirs.get(id))
          if (stored === undefined) return 'missing' as const
          if (!isRecord(stored) || stored.updatedAt !== expectedUpdatedAt || stored.rev !== expectedRev) return 'changed' as const
          const imports: unknown = await idbRequest(metas.get(IMPORTS_KEY))
          const waiting: unknown = isRecord(imports) ? undefined : await idbRequest(metas.get(SCRUB_KEY))
          signal?.throwIfAborted()
          const at = now().toISOString()
          memoirs.delete(id)
          // Arrays sort after every string, so `[id, []]` closes the range over every string key.
          tx.objectStore(STORE_ASSETS).delete(keyRange().bound([id, ''], [id, []]))
          const tombstone: Tombstone = { id, updatedAt: expectedUpdatedAt, deletedAt: at }
          tx.objectStore(STORE_TOMBSTONES).put(tombstone)
          // 3.6: an id deleted here may still sit in pre-v4, the inbox or salvage; the scrub task removes it there.
          // It goes to `imports.scrub` when that record exists, else to `meta['scrub']` for 4a to merge. This never
          // creates `imports`: that record is 4a's, and an invented one (preV4, source) would be taken for its.
          const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
          if (isRecord(imports)) {
            const scrub = ids(imports.scrub)
            metas.put({ ...imports, scrub: scrub.includes(id) ? scrub : [...scrub, id] } satisfies Partial<ImportsState>, IMPORTS_KEY)
          } else {
            const scrub = ids(waiting)
            metas.put(scrub.includes(id) ? scrub : [...scrub, id], SCRUB_KEY)
          }
          metas.put({ ...meta, stats: nextStats(meta.stats, footprint(stored), null), lastWrite: { at, build } }, LIBRARY_META_KEY)
          return 'removed' as const
        })
        const report = await tryReport(handle)
        return outcome === 'removed' ? { removed: true, report } : { removed: false, reason: outcome, report }
      }, signal)
    },

    async merge(incoming, mergeOptions, signal) {
      signal?.throwIfAborted()
      // Everything is validated before the first write, so a memoir `parseMemoir` refuses cannot stop a restore half way.
      // The reserved notice memoir an older build may have backed up is never restored (3.10).
      const candidates = validateIncomingMemoirs(incoming).filter(({ id }) => id !== NOTICE_MEMOIR_ID)
      const state: MergeState = {
        usedIds: new Set(candidates.map(({ id }) => id)),
        seen: new Map(),
        origin: new Map(),
        makeId: mergeOptions?.createId ?? createId,
        tombstones: mergeOptions?.tombstones ?? 'respect',
        clearedAt: mergeOptions?.expectedClearedAt,
      }
      const outcome: MergeProgress = { added: 0, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 }
      try {
        for (const candidate of candidates) {
          signal?.throwIfAborted()
          // Hashing is done here, outside the lock and the transaction.
          const memo = new HashMemo()
          const fingerprint = await fingerprintOf(candidate, memo)
          const probe = { sealedBefore: false }
          const step = await locked((handle) => handle.write(
            [STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES],
            (tx) => mergeStep(tx, candidate, memo, fingerprint, state, probe),
          ), signal)
          // Only now that the step has committed.
          if (!state.origin.has(candidate.id)) state.origin.set(candidate.id, probe.sealedBefore)
          if (step.remember) {
            const list = state.seen.get(candidate.id)
            if (list) list.push(candidate)
            else state.seen.set(candidate.id, [candidate])
          }
          if (step.revived) outcome.restoredDeleted += 1
          if (step.kind === 'renamed') {
            state.usedIds.add(step.newId ?? '')
            outcome.renamed.push({ title: memoirName(candidate, today()), id: candidate.id, newId: step.newId ?? '' })
            outcome.added += 1
          } else if (step.kind === 'added') outcome.added += 1
          else if (step.kind === 'updated') outcome.updated += 1
          else if (step.kind === 'unchanged') outcome.unchanged += 1
          else if (step.kind === 'kept') outcome.keptSealed += 1
          else if (step.kind === 'hidden') outcome.hiddenSealed += 1
          else outcome.skippedDeleted += 1
        }
      } catch (error) {
        // What was written stays; the error says how far the restore got.
        attachMergeProgress(error, outcome)
        throw error
      }
      const report = await locked((handle) => tryReport(handle)).catch(() => null)
      return { ...outcome, report }
    },

    each(eachOptions = {}) {
      const { signal, onSkip } = eachOptions
      async function* run(): AsyncGenerator<Memoir, void, undefined> {
        // A snapshot of the ids, taken here: only they are read up front (they are small), and the memoirs themselves
        // one at a time below.
        const ids = await locked((handle) => read(handle, [STORE_META, STORE_MEMOIRS], async (tx) => {
          const meta: unknown = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
          const gate = libraryGate(meta)
          if (!gate.writable) throw new LibraryReadOnlyError(gate)
          if ((await idbRequest(tx.objectStore(STORE_META).get(CLEAR_INTENT_KEY))) !== undefined) throw new LibraryClearPendingError()
          return (await idbRequest(tx.objectStore(STORE_MEMOIRS).getAllKeys())) as unknown[]
        }), signal)
        for (const id of ids) {
          if (typeof id !== 'string') {
            // Not a key this library writes: left where it is, and said.
            onSkip?.(String(id), 'unreadable')
            continue
          }
          if (id === NOTICE_MEMOIR_ID) continue
          signal?.throwIfAborted()
          // The lock is taken for this one read and released before the caller gets the memoir.
          const result = await locked((handle) => loadOn(handle, id, { partial: true }), signal)
          if (result.ok) {
            // Said first, so a caller that gets the memoir already knows what is missing from it.
            if (result.partial) onSkip?.(id, 'missing-assets-partial', result.partial)
            yield result.memoir
          } else if (result.reason === 'unavailable') {
            if (!result.gate.writable) throw new LibraryReadOnlyError(result.gate)
          } else if (result.reason !== 'missing') {
            onSkip?.(id, result.reason, result.reason === 'missing-assets' ? result.missing : undefined)
          }
        }
      }
      return run()
    },

    async salvage(items, signal, options) {
      signal?.throwIfAborted()
      // The keys are SHA-256 of the canonical JSON: asynchronous, so computed before the transaction.
      const prepared = new Map<string, SalvageRecord>()
      const at = now().toISOString()
      let position = 0
      for (const item of items) {
        const key = await salvageKey(item.kind, item.raw, { source: item.source, position })
        position += 1
        if (prepared.has(key)) continue
        const seen = describeUnreadableRecord(item.raw, SEAL_AWARE, today())
        prepared.set(key, { key, at, kind: item.kind, source: item.source, reason: item.reason, id: seen.id, title: seen.title, raw: item.raw })
      }
      signal?.throwIfAborted()
      return locked((handle) => handle.write([STORE_SALVAGE], async (tx) => {
        await options?.inTransaction?.(tx)
        const store = tx.objectStore(STORE_SALVAGE)
        const metas = tx.objectStore(STORE_META)
        const stored: unknown = await idbRequest(metas.get(SALVAGE_INDEX_KEY))
        let index = salvageIndexEntries(stored)
        let changed = false
        // An index that is missing, is not a list or lists fewer records than the store holds is rebuilt first, in
        // this transaction: one pass over the store (the one place that reads every raw value, and only when
        // something has gone wrong).
        const count = (await idbRequest(store.count())) as number
        if (!Array.isArray(stored) || index.length < count) {
          index = await rebuildSalvageIndex(store, index)
          changed = true
        }
        const listed = new Set(index.map((entry) => entry.key))
        let written = 0
        for (const record of prepared.values()) {
          // A key that is there holds the same value (the key is its hash), and keeps its own date and source.
          // Only the key is asked for: the value may be large.
          const held: unknown = await idbRequest(store.getKey(record.key))
          if (held === undefined) {
            store.put(record)
            written += 1
            if (!listed.has(record.key)) {
              index.push(summaryOfSalvage(record))
              listed.add(record.key)
              changed = true
            }
          } else if (!listed.has(record.key)) {
            // Held but not listed: the index is out of step with the store. List it from what is stored.
            const stored: unknown = await idbRequest(store.get(record.key))
            if (isRecord(stored) && typeof stored.key === 'string') index.push(summaryOfSalvage(stored as unknown as SalvageRecord))
            listed.add(record.key)
            changed = true
          }
        }
        if (changed) metas.put(index, SALVAGE_INDEX_KEY)
        return { keys: [...prepared.keys()], written, kept: prepared.size - written }
      }), signal)
    },

    listSalvage() {
      return locked((handle) => read(handle, [STORE_META], async (tx) => {
        const metas = tx.objectStore(STORE_META)
        const meta: unknown = await idbRequest(metas.get(LIBRARY_META_KEY))
        if (!libraryGate(meta).writable) return []
        // Titles of what a Delete all is about to remove are not listed (as `list` does not).
        if ((await idbRequest(metas.get(CLEAR_INTENT_KEY))) !== undefined) return []
        return salvageIndexEntries(await idbRequest(metas.get(SALVAGE_INDEX_KEY)))
      }))
    },

    readSalvage(key) {
      return locked((handle) => read(handle, [STORE_META, STORE_SALVAGE], async (tx) => {
        const meta: unknown = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
        if (!libraryGate(meta).writable) return null
        if ((await idbRequest(tx.objectStore(STORE_META).get(CLEAR_INTENT_KEY))) !== undefined) throw new LibraryClearPendingError()
        const record: unknown = await idbRequest(tx.objectStore(STORE_SALVAGE).get(key))
        return isRecord(record) && typeof record.key === 'string' ? (record as unknown as SalvageRecord) : null
      }))
    },
  }
  return library
}
