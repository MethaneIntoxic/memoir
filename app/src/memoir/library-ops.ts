import { todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { memoirDay } from './day-date.ts'
import { mergeDraftForSave } from './document.ts'
import {
  assetHash,
  audioAssetKey,
  hydrateBody,
  idbRequest,
  idbTransactionDone,
  isStoredAsset,
  LIBRARY_META_KEY,
  LibraryCodecError,
  libraryGate,
  LibraryOpenError,
  memoirFromRecord,
  newLibraryMeta,
  recordFromEdit,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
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
  StoredAsset,
  Tombstone,
} from './library-store.ts'
import type { UnreadableArchiveRecord } from './storage.ts'
import { BUILD, describeUnreadableRecord, readStoredRecord, SEAL_AWARE } from './stored-records.ts'
import type { Asset, Memoir } from './types.ts'

/**
 * Phase 3b of docs/19 (storage that grows): `list`, `load`, `loadAsset`, `save` and `remove` on top of the
 * library store of 3a (4.1, 4.2, 4.3), with the statistics and `lastWrite` of 3.2 and 3.12.
 *
 * Nothing in the app uses this yet. `storage.ts` and `App.tsx` are untouched and the migration switch is off;
 * 3c adds `merge` and `each`, `D` adds Delete all (and the replay of a clear intent that opens a save), 5a puts
 * a facade in front.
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
export type OpenMemoirSummary = Omit<Memoir, 'assets' | 'sections' | 'musicTrack'> & {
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
  /** The gate as read in the same transaction. `no-meta` means nobody has claimed this library yet (`ensure`). */
  gate: LibraryGate
  /** From `meta['library']`, when it can be read. */
  authoritative?: boolean
  stats?: LibraryMeta['stats']
  lastWrite?: LibraryMeta['lastWrite']
}

export type LoadResult =
  | { ok: true; memoir: Memoir; rev: number }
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
  remove(id: string, expectedUpdatedAt: string, expectedRev: number, signal?: AbortSignal): Promise<RemoveResult>
}

// ---------------------------------------------------------------------------------------------------
// Small helpers

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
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
  return refs
}

function textLength(record: unknown): number {
  try {
    return isRecord(record) ? (JSON.stringify(record.body)?.length ?? 0) : 0
  } catch {
    return 0
  }
}

/** What a stored record adds to the library's statistics. */
function footprint(record: unknown): { photoBytes: number; audioBytes: number; textBytes: number } {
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
function nextStats(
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

const NOTICES_KEY = 'notices'
const IMPORTS_KEY = 'imports'
/**
 * Ids removed before `meta['imports']` exists (4a writes it once, at migration). They wait here and 4a moves them
 * into `imports.scrub`; see docs/19 3.6.
 */
const SCRUB_KEY = 'scrub'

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
  const { assets, sections, musicTrack, ...rest } = memoir
  void sections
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

  async function loadOn(handle: LibraryHandle, id: string): Promise<LoadResult> {
    return read(handle, [STORE_META, STORE_MEMOIRS, STORE_ASSETS], async (tx) => {
      const meta: unknown = await idbRequest(tx.objectStore(STORE_META).get(LIBRARY_META_KEY))
      const gate = libraryGate(meta)
      if (!gate.writable) return { ok: false, reason: 'unavailable', gate } as const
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
      const loaded = memoirFromRecord(record as unknown as MemoirRecord, present)
      if (!loaded.ok) return loaded.reason === 'unreadable' ? { ok: false, reason: 'unreadable' } as const : { ok: false, reason: 'missing-assets', missing: loaded.missing } as const
      memos.set(loaded.memoir, memo)
      return { ok: true, memoir: loaded.memoir, rev: typeof record.rev === 'number' ? record.rev : 0 } as const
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
    const wanted = [...merged.assets.map((asset) => asset.dataUrl), ...(merged.musicTrack?.kind === 'audio' ? [merged.musicTrack.dataUrl] : [])]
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
        const record: unknown = await idbRequest(tx.objectStore(STORE_MEMOIRS).get(memoirId))
        if (!isRecord(record) || !isRecord(record.body)) return null
        const item = readStoredRecord(placeholderBody(record.body), SEAL_AWARE)
        if (!item || isSealed(item.memoir, today())) return null
        const refs = bodyRefs(record.body)
        const at = assetId === audioAssetKey(memoirId)
          ? refs.find(({ kind }) => kind === 'audio')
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
          const memoirs = tx.objectStore(STORE_MEMOIRS)
          const stored: unknown = await idbRequest(memoirs.get(input.draft.id))
          signal?.throwIfAborted()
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
        const shown = new Set([...built.memoir.assets.map((asset) => asset.dataUrl), ...(built.memoir.musicTrack?.kind === 'audio' ? [built.memoir.musicTrack.dataUrl] : [])])
        for (const asset of built.assets) {
          const hash = refs.get(asset.id)?.hash
          if (hash !== undefined && shown.has(asset.data) && (asset.kind === 'photo' || asset.kind === 'audio')) fresh.learn(asset.kind, asset.data, hash)
        }
        memos.set(built.memoir, fresh)
        return { saved: built.memoir, report: await tryReport(handle) }
      }, signal)
    },

    async remove(id, expectedUpdatedAt, expectedRev, signal) {
      return locked(async (handle) => {
        const outcome = await handle.write([STORE_META, STORE_MEMOIRS, STORE_ASSETS, STORE_TOMBSTONES], async (tx) => {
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
  }
  return library
}
