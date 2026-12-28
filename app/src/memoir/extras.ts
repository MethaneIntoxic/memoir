import { createId } from './ids.ts'
import { contentHash, idbRequest, idbTransactionDone } from './library-store.ts'
import type { Asset, Memoir, MemoirMusicTrack, Tone } from './types.ts'
import { parseMemoir } from './validation.ts'

/*
 * What Memoir keeps beside the library, in a database of its own (docs/21):
 *
 *   draft     an open memoir with changes that are not saved yet, so a crash or a closed tab loses nothing
 *   compose   the photos and words of a New memoir that has no story yet
 *   version   an earlier text of a saved memoir
 *   trash     a deleted memoir, for 30 days
 *
 * It is a separate database so that neither layout of the library (docs/19) has to know about it, and nothing here can stop a save:
 * every caller treats a failure as "there is no copy". Photos and recordings are stored once for each memoir and shared by its records;
 * a data string that no record of the memoir uses any more is removed in the same transaction as the record.
 */

export const EXTRAS_DATABASE = 'memoir.extras'
const RECORDS = 'records'
const BLOBS = 'blobs'
const OPEN_TIMEOUT_MS = 5000

/** Days a deleted memoir can be put back. */
export const TRASH_DAYS = 30
/** Earlier versions kept for one memoir, and how many memoirs keep them (the ones edited last). */
export const MAX_VERSIONS = 10
export const MAX_VERSIONED_MEMOIRS = 60
const DAY_MS = 24 * 60 * 60 * 1000
/** Data strings shorter than this stay in the record. */
const MIN_BLOB_LENGTH = 256
const REF = 'memoir-ref:'

export type ComposeWork = {
  assets: Asset[]
  tone: Tone
  notes: string
  ownWords: string
  musicCue: string
  musicTrack: MemoirMusicTrack | null
  typedDay: string | null
  /** The memoir the story is being written for, when it is one that has none yet. */
  target?: Memoir | null
}

export type UnfinishedWork =
  | { kind: 'draft'; at: string; memoir: Memoir; base: Memoir | null }
  | { kind: 'compose'; at: string; work: ComposeWork }

export type MemoirVersion = { at: string; memoir: Memoir }
export type DeletedMemoir = { deletedAt: string; memoir: Memoir }

type ExtraRecord = { kind: 'draft' | 'compose' | 'version' | 'trash'; owner: string; at: string; tab?: string; refs: string[]; data: unknown }

type LocksLike = Pick<LockManager, 'request' | 'query'>

export type ExtrasOptions = {
  indexedDB?: IDBFactory | null
  /** For tests. Default: the global one. */
  IDBKeyRange?: typeof IDBKeyRange
  locks?: LocksLike | null
  now?: () => Date
  /** Names this page, so that another open page's work is not taken for work left by a crash. */
  tab: string
  /** How long to wait before asking again whether a page is really still open (a reload lets go of its lock a moment late). */
  settleMs?: number
}

export type Extras = ReturnType<typeof createExtras>

// ---------------------------------------------------------------------------------------------------
// Data strings out of a record, and back in

/** Replaces every long data string by a reference. The value itself is not changed. */
export function packData(value: unknown, blobs: Map<string, string>): unknown {
  if (typeof value === 'string') {
    // Text someone typed that looks like a reference is stored as one too, so it can't be taken for one on the way back.
    if (!value.startsWith(REF) && (value.length < MIN_BLOB_LENGTH || !value.startsWith('data:'))) return value
    const ref = `${contentHash(value)}-${value.length}`
    blobs.set(ref, value)
    return `${REF}${ref}`
  }
  if (Array.isArray(value)) return value.map((item) => packData(item, blobs))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, packData(item, blobs)]))
  }
  return value
}

export function unpackData(value: unknown, blobs: ReadonlyMap<string, string>): unknown {
  if (typeof value === 'string') return value.startsWith(REF) ? blobs.get(value.slice(REF.length)) ?? '' : value
  if (Array.isArray(value)) return value.map((item) => unpackData(item, blobs))
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpackData(item, blobs)]))
  }
  return value
}

// ---------------------------------------------------------------------------------------------------
// Decisions, without a database

const NOT_CONTENT: ReadonlySet<string> = new Set(['updatedAt', 'sealedUntil', 'capsuleOpenedOn'])

/** True when two copies of a memoir say and show the same. When it was saved, and its seal, are not part of that. */
export function sameContent(a: Memoir, b: Memoir): boolean {
  if (a === b) return true
  const keys = new Set([...Object.keys(a), ...Object.keys(b)] as Array<keyof Memoir>)
  for (const key of keys) {
    if (NOT_CONTENT.has(key) || Object.is(a[key], b[key])) continue
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false
  }
  return true
}

/** The stored copies that `after` replaced with something else: what becomes an earlier version. */
export function replacedCopies(before: readonly Memoir[], after: readonly Memoir[]): Memoir[] {
  const next = new Map(after.map((memoir) => [memoir.id, memoir]))
  return before.filter((memoir) => {
    const now = next.get(memoir.id)
    return now !== undefined && now !== memoir && !sameContent(memoir, now)
  })
}

/**
 * Which versions stay when there are more than `limit`. The first and the newest always do. Of the rest, the one that lies closest in time
 * to its neighbours goes first, so ten saves in an hour of editing do not push out last month's text. Takes and returns ISO times, oldest first.
 */
export function versionsToKeep(times: readonly string[], limit = MAX_VERSIONS): string[] {
  const kept = [...times].sort()
  while (kept.length > Math.max(2, limit)) {
    let drop = 1
    let closest = Infinity
    for (let index = 1; index < kept.length - 1; index += 1) {
      const gap = Date.parse(kept[index + 1]!) - Date.parse(kept[index - 1]!)
      if (gap < closest) { closest = gap; drop = index }
    }
    kept.splice(drop, 1)
  }
  return kept
}

/** Whole days left before a deleted memoir is gone, from 30 down to 0. */
export function trashDaysLeft(deletedAt: string, now: Date): number {
  const gone = Date.parse(deletedAt)
  if (Number.isNaN(gone)) return 0
  // A clock set back since must not keep it longer than promised.
  const passed = Math.max(0, now.getTime() - gone)
  return Math.max(0, TRASH_DAYS - Math.floor(passed / DAY_MS))
}

const part = (text: string) => encodeURIComponent(text)
const keyOf = {
  drafts: (id: string) => `draft|${part(id)}|`,
  /** One for each page: two pages can have the same memoir open, each with changes of its own. */
  draft: (id: string, tab: string) => `draft|${part(id)}|${part(tab)}`,
  compose: (tab: string) => `compose|${part(tab)}`,
  trash: (id: string) => `trash|${part(id)}`,
  versions: (id: string) => `version|${part(id)}|`,
  version: (id: string, at: string) => `version|${part(id)}|${at}`,
}
const blobPrefix = (owner: string) => `${part(owner)}|`

// ---------------------------------------------------------------------------------------------------
// The store

export function createExtras(options: ExtrasOptions) {
  const now = options.now ?? (() => new Date())
  const lockName = (tab: string) => `memoir.open-page.${tab}`
  const prefixRange = (prefix: string) => (options.IDBKeyRange ?? IDBKeyRange).bound(prefix, `${prefix}\uffff`)
  let queue: Promise<unknown> = Promise.resolve()
  let holding: Promise<void> | null = null

  /** One at a time and in order, so "drop" never overtakes the "save" before it. */
  function inOrder<T>(run: () => Promise<T>): Promise<T> {
    const next = queue.then(run, run)
    queue = next.catch(() => undefined)
    return next
  }

  function open(): Promise<IDBDatabase> {
    const factory = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB
    if (!factory) return Promise.reject(new Error('IndexedDB is not available'))
    return new Promise((resolve, reject) => {
      const request = factory.open(EXTRAS_DATABASE, 1)
      let late = false
      const timer = setTimeout(() => { late = true; reject(new Error('The extras database did not open in time')) }, OPEN_TIMEOUT_MS)
      request.onupgradeneeded = () => {
        for (const name of [RECORDS, BLOBS]) {
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name)
        }
      }
      request.onsuccess = () => {
        clearTimeout(timer)
        const db = request.result
        if (late) { db.close(); return }
        db.onversionchange = () => db.close()
        resolve(db)
      }
      request.onerror = () => { clearTimeout(timer); reject(request.error ?? new Error('The extras database could not be opened')) }
    })
  }

  type Stores = { records: IDBObjectStore; blobs: IDBObjectStore }

  function transact<T>(mode: IDBTransactionMode, run: (stores: Stores) => Promise<T>): Promise<T> {
    return inOrder(async () => {
      const db = await open()
      try {
        const tx = db.transaction([RECORDS, BLOBS], mode)
        const done = idbTransactionDone(tx)
        done.catch(() => undefined)
        try {
          const result = await run({ records: tx.objectStore(RECORDS), blobs: tx.objectStore(BLOBS) })
          await done
          return result
        } catch (error) {
          try { tx.abort() } catch { /* Already finished. */ }
          await done.catch(() => undefined)
          throw error
        }
      } finally {
        db.close()
      }
    })
  }

  async function put({ records, blobs }: Stores, key: string, record: Omit<ExtraRecord, 'refs'>): Promise<void> {
    const found = new Map<string, string>()
    const data = packData(record.data, found)
    // Asked of the database each time: another page's Delete all may have removed what this page wrote earlier.
    const prefix = blobPrefix(record.owner)
    const held = new Set((await idbRequest(blobs.getAllKeys(prefixRange(prefix)))).map(String))
    for (const [ref, text] of found) {
      if (!held.has(prefix + ref)) blobs.put(text, prefix + ref)
    }
    await idbRequest(records.put({ ...record, refs: [...found.keys()], data } satisfies ExtraRecord, key))
  }

  async function recordsOf({ records }: Stores, owner: string): Promise<ExtraRecord[]> {
    const single = [keyOf.trash(owner), keyOf.compose(owner)].map((key) => idbRequest(records.get(key)))
    const many = [keyOf.versions(owner), keyOf.drafts(owner)].map((prefix) => idbRequest(records.getAll(prefixRange(prefix))))
    return [...await Promise.all(single), ...(await Promise.all(many)).flat()].filter(Boolean) as ExtraRecord[]
  }

  /** Removes the photos of `owner` that none of its records use. */
  async function sweep(stores: Stores, owner: string): Promise<void> {
    const used = new Set((await recordsOf(stores, owner)).flatMap((record) => record.refs))
    const prefix = blobPrefix(owner)
    for (const key of await idbRequest(stores.blobs.getAllKeys(prefixRange(prefix)))) {
      if (!used.has(String(key).slice(prefix.length))) stores.blobs.delete(key)
    }
  }

  async function unpack({ blobs }: Stores, record: ExtraRecord): Promise<unknown> {
    const found = new Map<string, string>()
    await Promise.all(record.refs.map(async (ref) => {
      const text = await idbRequest(blobs.get(blobPrefix(record.owner) + ref)) as string | undefined
      if (text !== undefined) found.set(ref, text)
    }))
    // Without one of its photos a record is not what the person made.
    return found.size === record.refs.length ? unpackData(record.data, found) : null
  }

  async function forgetOwner(stores: Stores, owner: string): Promise<void> {
    stores.records.delete(prefixRange(keyOf.drafts(owner)))
    stores.records.delete(keyOf.trash(owner))
    stores.records.delete(prefixRange(keyOf.versions(owner)))
    stores.blobs.delete(prefixRange(blobPrefix(owner)))
  }

  async function addVersionTo(stores: Stores, memoir: Memoir): Promise<void> {
    await put(stores, keyOf.version(memoir.id, memoir.updatedAt), { kind: 'version', owner: memoir.id, at: memoir.updatedAt, data: memoir })
    const prefix = keyOf.versions(memoir.id)
    const times = (await idbRequest(stores.records.getAllKeys(prefixRange(prefix)))).map((key) => String(key).slice(prefix.length))
    const keep = new Set(versionsToKeep(times))
    for (const at of times) if (!keep.has(at)) stores.records.delete(prefix + at)
    if (keep.size < times.length) await sweep(stores, memoir.id)

    const latest = new Map<string, string>()
    for (const key of await idbRequest(stores.records.getAllKeys(prefixRange('version|')))) {
      const [, owner, at] = String(key).split('|') as [string, string, string]
      if ((latest.get(owner) ?? '') < at) latest.set(owner, at)
    }
    const owners = [...latest].sort(([, a], [, b]) => (a < b ? 1 : -1)).slice(MAX_VERSIONED_MEMOIRS)
    for (const [owner] of owners) {
      const id = decodeURIComponent(owner)
      stores.records.delete(prefixRange(keyOf.versions(id)))
      await sweep(stores, id)
    }
  }

  /** For a deleted memoir that is in the library again some other way: the deleted copy may hold newer words. */
  async function trashToVersion(stores: Stores, record: ExtraRecord): Promise<void> {
    const at = String((record.data as { updatedAt?: unknown }).updatedAt ?? record.at)
    await idbRequest(stores.records.put({ ...record, kind: 'version', at }, keyOf.version(record.owner, at)))
    stores.records.delete(keyOf.trash(record.owner))
    await sweep(stores, record.owner)
  }

  /** Holds a lock for as long as this page is open. Its absence is how another page knows that this one is gone. */
  function holdPage(): Promise<void> {
    holding ??= new Promise((resolve) => {
      if (!options.locks) { resolve(); return }
      options.locks.request(lockName(options.tab), () => {
        resolve()
        return new Promise<void>(() => undefined)
      }).catch(() => resolve())
    })
    return holding
  }

  async function openPages(): Promise<Set<string>> {
    try {
      const state = await options.locks?.query()
      return new Set((state?.held ?? []).map((lock) => lock.name ?? ''))
    } catch {
      return new Set()
    }
  }

  async function saveUnfinished(key: string, owner: string, kind: 'draft' | 'compose', data: unknown): Promise<void> {
    await holdPage()
    await transact('readwrite', async (stores) => {
      await put(stores, key, { kind, owner, at: now().toISOString(), tab: options.tab, data })
      await sweep(stores, owner)
    })
  }

  return {
    saveDraft(memoir: Memoir, base: Memoir | null): Promise<void> {
      return saveUnfinished(keyOf.draft(memoir.id, options.tab), memoir.id, 'draft', { memoir, base })
    },

    saveCompose(work: ComposeWork): Promise<void> {
      return saveUnfinished(keyOf.compose(options.tab), options.tab, 'compose', work)
    },

    dropDraft(memoirId: string): Promise<void> {
      return transact('readwrite', async (stores) => {
        stores.records.delete(keyOf.draft(memoirId, options.tab))
        await sweep(stores, memoirId)
      })
    },

    dropCompose(): Promise<void> {
      return transact('readwrite', async (stores) => {
        stores.records.delete(keyOf.compose(options.tab))
        await sweep(stores, options.tab)
      })
    },

    /**
     * The newest work a page left behind without saving it, now this page's own. Work of a page that is still open is left alone.
     * `isStale` says when a draft has nothing to offer any more; it is removed.
     */
    async takeUnfinished(isStale: (memoir: Memoir) => boolean): Promise<UnfinishedWork | null> {
      const list = (stores: Stores) => Promise.all(['draft|', 'compose|'].map((prefix) => idbRequest(stores.records.getAll(prefixRange(prefix))) as Promise<ExtraRecord[]>))
      const waiting = (await transact('readonly', list)).flat()
      if (!waiting.length) return null
      let alive = await openPages()
      if (waiting.some((record) => alive.has(lockName(record.tab ?? '')))) {
        await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? 400))
        alive = await openPages()
      }
      await holdPage()
      return transact('readwrite', async (stores) => {
        const left = (await list(stores)).flat()
          .filter((record) => record.tab === options.tab || !alive.has(lockName(record.tab ?? '')))
          .sort((a, b) => (a.at < b.at ? 1 : -1))
        for (const record of left) {
          const key = record.kind === 'draft' ? keyOf.draft(record.owner, record.tab ?? '') : keyOf.compose(record.owner)
          const data = await unpack(stores, record) as Record<string, unknown> | null
          const memoir = record.kind === 'draft' && data ? parseMemoir(data.memoir) : null
          if (memoir && !isStale(memoir)) {
            stores.records.delete(key)
            await idbRequest(stores.records.put({ ...record, tab: options.tab }, keyOf.draft(record.owner, options.tab)))
            return { kind: 'draft', at: record.at, memoir, base: parseMemoir(data?.base) }
          }
          stores.records.delete(key)
          if (record.kind === 'compose' && data && Array.isArray(data.assets)) {
            const target = parseMemoir(data.target)
            const work = { ...data, ...('target' in data ? { target } : {}) } as ComposeWork
            await put(stores, keyOf.compose(options.tab), { kind: 'compose', owner: options.tab, at: record.at, tab: options.tab, data: work })
            await sweep(stores, record.owner)
            return { kind: 'compose', at: record.at, work }
          }
          await sweep(stores, record.owner)
        }
        return null
      })
    },

    addVersions(memoirs: readonly Memoir[]): Promise<void> {
      if (!memoirs.length) return Promise.resolve()
      return transact('readwrite', async (stores) => {
        for (const memoir of memoirs) await addVersionTo(stores, memoir)
      })
    },

    /** Earlier versions of one memoir, newest first. */
    listVersions(memoirId: string): Promise<MemoirVersion[]> {
      return transact('readonly', async (stores) => {
        const records = await idbRequest(stores.records.getAll(prefixRange(keyOf.versions(memoirId)))) as ExtraRecord[]
        const versions: MemoirVersion[] = []
        for (const record of records.reverse()) {
          const memoir = parseMemoir(await unpack(stores, record))
          if (memoir) versions.push({ at: record.at, memoir })
        }
        return versions
      })
    },

    /** Lets go of every earlier version, to make room for a save that did not fit. Returns whether there were any. */
    dropVersions(): Promise<boolean> {
      return transact('readwrite', async (stores) => {
        const keys = await idbRequest(stores.records.getAllKeys(prefixRange('version|')))
        const owners = new Set(keys.map((key) => decodeURIComponent(String(key).split('|')[1] ?? '')))
        stores.records.delete(prefixRange('version|'))
        for (const owner of owners) await sweep(stores, owner)
        return keys.length > 0
      })
    },

    /** Its earlier versions stay with it, so putting it back brings those back too. */
    putInTrash(memoir: Memoir): Promise<void> {
      return transact('readwrite', async (stores) => {
        await put(stores, keyOf.trash(memoir.id), { kind: 'trash', owner: memoir.id, at: now().toISOString(), data: memoir })
        stores.records.delete(prefixRange(keyOf.drafts(memoir.id)))
        await sweep(stores, memoir.id)
      })
    },

    /** Deleted memoirs, newest first. One whose time is up is not among them. */
    listTrash(): Promise<DeletedMemoir[]> {
      return transact('readonly', async (stores) => {
        const records = await idbRequest(stores.records.getAll(prefixRange('trash|'))) as ExtraRecord[]
        const list: DeletedMemoir[] = []
        for (const record of records.sort((a, b) => (a.at < b.at ? 1 : -1))) {
          if (trashDaysLeft(record.at, now()) === 0) continue
          const memoir = parseMemoir(await unpack(stores, record))
          if (memoir) list.push({ deletedAt: record.at, memoir })
        }
        return list
      })
    },

    /** The memoir is in the library again: only its place in the trash goes. */
    leaveTrash(memoirId: string): Promise<void> {
      return transact('readwrite', async (stores) => {
        stores.records.delete(keyOf.trash(memoirId))
        await sweep(stores, memoirId)
      })
    },

    /** The memoir was put back, but the library already has it: the deleted copy stays as an earlier version. */
    keepAsVersion(memoirId: string): Promise<void> {
      return transact('readwrite', async (stores) => {
        const record = await idbRequest(stores.records.get(keyOf.trash(memoirId))) as ExtraRecord | undefined
        if (record) await trashToVersion(stores, record)
      })
    },

    /** Everything kept about these memoirs, for good. */
    forget(memoirIds: readonly string[]): Promise<void> {
      return transact('readwrite', async (stores) => {
        for (const id of memoirIds) await forgetOwner(stores, id)
      })
    },

    /**
     * Run once the library has been read: trash whose time is up goes, and so do the versions of a memoir that is neither in the library nor
     * in the trash (deleted by an older Memoir, which does not know about them). A deleted memoir that is back in the library (imported or
     * restored) leaves the trash and stays as an earlier version, in case it held newer words.
     */
    tidy(libraryIds: readonly string[]): Promise<void> {
      return transact('readwrite', async (stores) => {
        const inLibrary = new Set(libraryIds)
        const trash = await idbRequest(stores.records.getAll(prefixRange('trash|'))) as ExtraRecord[]
        const kept = new Set<string>()
        for (const record of trash) {
          if (inLibrary.has(record.owner)) {
            await trashToVersion(stores, record)
          } else if (trashDaysLeft(record.at, now()) === 0) {
            await forgetOwner(stores, record.owner)
          } else {
            kept.add(record.owner)
          }
        }
        const owners = new Set((await idbRequest(stores.records.getAllKeys(prefixRange('version|')))).map((key) => decodeURIComponent(String(key).split('|')[1] ?? '')))
        for (const owner of owners) {
          if (inLibrary.has(owner) || kept.has(owner)) continue
          stores.records.delete(prefixRange(keyOf.versions(owner)))
          await sweep(stores, owner)
        }
      })
    },

    /** Delete all. */
    clear(): Promise<void> {
      return transact('readwrite', async ({ records, blobs }) => {
        records.clear()
        await idbRequest(blobs.clear())
      })
    },
  }
}

let shared: Extras | undefined

/** The one the app uses. */
export function getExtras(): Extras {
  shared ??= createExtras({
    tab: createId(),
    locks: typeof navigator === 'undefined' ? null : navigator.locks ?? null,
  })
  return shared
}
