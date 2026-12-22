// Phase 4d (docs/19 5.3): the migration fuzz. A seeded scenario (`library-fuzz-gen.ts`) is run against the real storage code on the
// in-house fake browser: the three old builds (the current `storage.ts`, and the vendored step 2 and step 1), the migration, the
// imports, Delete all and the library, with crashes at random commits, quota pressure and failed commits. After every action the
// world is read back and checked against the invariants below; at the end the run is settled (everything that is pending is
// finished) and checked again.
//
// What is checked, and how, in one place (the docs/19 "As built (4d)" block lists the same):
//  * custody: every readable memoir and every unreadable value that is held somewhere (the library, the old live record, a
//    localStorage fallback, `pre-v4`, an inbox key, a held snapshot) is still held after every action of the new build, in the
//    same or a newer version, or under another id with the same content (a renamed duplicate), unless the person removed it
//    (a tombstone, Delete all, a Remove answer). This is "no memoir lost" and, for the unreadable values, "every unreadable
//    value is in salvage or the old key".
//  * no resurrection: what a tombstone, Delete all or an answer removed is never in the library again (a newer edit is not that
//    memoir), unless the person said Add.
//  * nothing from nowhere: every memoir in the library has the content of something an old build wrote or the person saved.
//  * no field stripped: every key and value of the record an old build wrote is in the library's body (the library may hold more
//    keys: it keeps what a stripping build dropped), and a key that goes away did so by a writer's stamp or the step 1 set.
//  * sealed memoirs are never exposed: no secret of a sealed memoir is in the list, the salvage index, the notices or the
//    salvage listing, and `loadAsset` of one is null.
//  * the library is whole: no unreadable record, no orphan asset, the salvage index equals the salvage store, the statistics
//    equal the records.
//  * old builds: they never write the library, and they read one notice memoir once the sentinel is in.
//  * the migration's own oracle (5.3): with a live source, the old loader's readable memoirs equal the library's, raw against raw.
//  * Delete all leaves nothing; settling converges; a further run of everything changes nothing.
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { createFakeBrowser, installFakeNavigator } from '../test-support/fake-idb.ts'
import type { FakeIdb } from '../test-support/fake-idb.ts'
import { createLibraryClear, buildSentinel, isSentinel } from './library-clear.ts'
import { createLibraryImports, STEP1_FIELDS } from './library-imports.ts'
import { createLibraryLease } from './library-lease.ts'
import { createLibraryMigration, sameRaw, uuidFromHash } from './library-migrate.ts'
import type { MigrationOutcome } from './library-migrate.ts'
import { createLibrary } from './library-ops.ts'
import {
  createLibraryStore,
  LIBRARY_DB_NAME,
  LIBRARY_PENDING_CLEAR_KEY,
  memoirFromRecord,
  STORE_ASSETS,
  STORE_MEMOIRS,
  STORE_META,
  STORE_SALVAGE,
  STORE_TOMBSTONES,
} from './library-store.ts'
import type { AssetRecord, ImportsState, LibraryMeta, MemoirRecord, Notice, SalvageRecord } from './library-store.ts'
import * as step1 from './old-builds/step1/storage.ts'
import * as step2 from './old-builds/step2/storage.ts'
import { OLD_LAYOUT, parseArchiveReport, readArchiveWithReport, readArchive as p1aRead, storedRecords, updateArchive, updateArchiveLockHeld, writeArchive as p1aWrite, clearArchiveStorage as p1aClear } from './storage.ts'
import { NOTICE_MEMOIR_ID, readStoredRecord, splitStoredRecords, sameValue, unwrapStoredRecord } from './stored-records.ts'
import { parseMemoir } from './validation.ts'
import type { Memoir } from './types.ts'
import { genMemoir, createRng, isoAt, START_MS, TODAY } from './library-fuzz-gen.ts'
import type { Action, Build, Scenario, OldRecordSpec } from './library-fuzz-gen.ts'

type Browser = ReturnType<typeof createFakeBrowser>
type Dict = Record<string, unknown>

const CLIENT = 'memoir.client'
/** Real time an action may take before the run says it is stuck (an action takes a few milliseconds). */
const STUCK_MS = 20_000
const ARCHIVE = 'archive'
const LIVE = OLD_LAYOUT.recordKey
const PRE_V4 = OLD_LAYOUT.preV4Key
const INBOX = OLD_LAYOUT.inboxPrefix
const CORRUPT = OLD_LAYOUT.corruptKey
const LS_V2 = 'memoir.archive.v2'
const LS_V1 = 'memoir.archive.v1'
const LS_CORRUPT = 'memoir.archive.corrupt'

export class FuzzViolation extends Error {
  readonly invariant: string
  readonly detail: string

  constructor(invariant: string, detail: string) {
    super(`${invariant}: ${detail}`)
    this.name = 'FuzzViolation'
    this.invariant = invariant
    this.detail = detail
  }
}

function violate(invariant: string, detail: string): never {
  throw new FuzzViolation(invariant, detail)
}

function isRecord(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** JSON with sorted keys, so two equal values give one string. */
function canon(value: unknown): string {
  const seen = new WeakSet<object>()
  const walk = (input: unknown): unknown => {
    if (typeof input !== 'object' || input === null) return input === undefined ? null : input
    if (seen.has(input)) return '[cycle]'
    seen.add(input)
    if (Array.isArray(input)) return input.map(walk)
    return Object.fromEntries(Object.entries(input as Dict).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, walk(v)]))
  }
  return JSON.stringify(walk(value))
}

function atMs(value: string): number {
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

function newerOrSame(a: string, b: string): boolean {
  const x = atMs(a)
  const y = atMs(b)
  return Number.isNaN(x) || Number.isNaN(y) ? a >= b : x >= y
}

// ---------------------------------------------------------------------------------------------------
// Facts: what the world holds, read straight from the fake

type Fact = {
  tier: 'L' | 'O'
  where: string
  id: string
  updatedAt: string
  /** The record as the old format stores it, unsealed, data strings in place. */
  raw: Dict
  /** The content of the memoir without its id. */
  key: string
  notice: boolean
  sealed: boolean
  /** A leftover copy of what the live record or `pre-v4` already carries (see snapshotOf). */
  redundant?: boolean
}

type Junk = { tier: 'L' | 'O'; where: string; key: string; raw: unknown; id: string | null }

type Snapshot = {
  /** What the person has, by the old loader's rules while the old layout is the library. */
  facts: Fact[]
  /** Every container's records, for the ledger. */
  seen: Fact[]
  junk: Junk[]
  authoritative: boolean
  pending: boolean
  meta: LibraryMeta | null
  tombstones: Array<{ id: string; updatedAt: string }>
  held: Set<string>
  live: unknown
  liveIsSentinel: boolean
  localKeys: string[]
  notices: Notice[]
  imports: ImportsState | null
  /** Library records that cannot be read back as memoirs. */
  badLibrary: string[]
}

const NOTICE_TEMPLATE_KEY = (() => {
  const notice = buildSentinel({ at: 'x', migrationId: 'x' }).memoirs[0] as unknown as Dict
  return canon({ ...notice, createdAt: undefined, updatedAt: undefined })
})()

function isUnchangedNotice(raw: Dict): boolean {
  return raw.id === NOTICE_MEMOIR_ID && raw.createdAt === raw.updatedAt && canon({ ...raw, createdAt: undefined, updatedAt: undefined, _w: undefined }) === NOTICE_TEMPLATE_KEY
}

function sealedAt(raw: Dict): boolean {
  const day = raw.sealedUntil
  return typeof day === 'string' && day > TODAY
}

function factOf(tier: 'L' | 'O', where: string, stored: unknown): Fact | null {
  const item = readStoredRecord(stored)
  if (!item) return null
  const raw = unwrapStoredRecord(item.raw) as Dict
  const { id: _id, ...content } = item.memoir
  void _id
  return { tier, where, id: item.memoir.id, updatedAt: item.memoir.updatedAt, raw, key: canon(content), notice: item.memoir.id === NOTICE_MEMOIR_ID && isUnchangedNotice(raw), sealed: sealedAt(raw) }
}

/** The id the library knows `fact` by: its own, or for an edited notice memoir the one the imports make from its `createdAt` (3.6, `noticeCopyId`). */
function libraryId(fact: Fact): string {
  if (fact.id !== NOTICE_MEMOIR_ID) return fact.id
  return uuidFromHash(createHash('sha256').update(`${NOTICE_MEMOIR_ID}\n${String(fact.raw.createdAt)}\n0`).digest('hex'))
}

function containerFacts(tier: 'L' | 'O', where: string, value: unknown, facts: Fact[], junk: Junk[]): void {
  if (value === undefined) return
  const records = storedRecords(value)
  if (records === null) {
    junk.push({ tier, where, key: canon(value), raw: value, id: null })
    return
  }
  const { items, unreadable } = splitStoredRecords(records)
  for (const item of items) {
    const fact = factOf(tier, where, item.raw)
    if (fact) facts.push(fact)
  }
  for (const raw of unreadable) junk.push({ tier, where, key: canon(raw), raw, id: isRecord(raw) && typeof raw.id === 'string' ? raw.id : null })
}

function parseLocal(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export async function snapshotOf(browser: Browser): Promise<Snapshot> {
  const fake = browser.idb
  const facts: Fact[] = []
  const junk: Junk[] = []
  const held = new Set<string>()
  const badLibrary: string[] = []
  const names = fake.databaseNames()
  const hasLibrary = names.includes(LIBRARY_DB_NAME) && fake.storeNames(LIBRARY_DB_NAME).includes(STORE_META)
  const meta = hasLibrary ? (fake.view(LIBRARY_DB_NAME, STORE_META).get('library') as LibraryMeta | undefined) ?? null : null
  const metaOf = <T>(key: string) => (hasLibrary ? (fake.view(LIBRARY_DB_NAME, STORE_META).get(key) as T | undefined) : undefined)
  const authoritative = Boolean(meta?.authoritative)
  const marker = browser.localStorage.getItem(LIBRARY_PENDING_CLEAR_KEY)
  const pending = metaOf('clear-intent') !== undefined || (marker !== null && /^v2:/.test(marker) && metaOf('clear-receipt') === undefined)
  const imports = (metaOf<ImportsState>('imports') ?? null) as ImportsState | null
  for (const entry of imports?.held ?? []) {
    held.add(entry.inboxKey)
    if (entry.inboxKey === PRE_V4) held.add('pre-v4')
  }

  if (hasLibrary && authoritative && !pending) {
    const assets = fake.view(LIBRARY_DB_NAME, STORE_ASSETS).values() as AssetRecord[]
    const byMemoir = new Map<string, AssetRecord[]>()
    for (const asset of assets) byMemoir.set(asset.memoirId, [...(byMemoir.get(asset.memoirId) ?? []), asset])
    for (const record of fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).values() as MemoirRecord[]) {
      const loaded = memoirFromRecord(record, byMemoir.get(record.id) ?? [])
      if (!loaded.ok) {
        badLibrary.push(`${record.id}: ${loaded.reason}`)
        continue
      }
      const { id: _id, ...content } = loaded.memoir
      void _id
      const raw = loaded.raw
      facts.push({ tier: 'L', where: 'library', id: record.id, updatedAt: record.updatedAt, raw, key: canon(content), notice: false, sealed: sealedAt(raw) })
    }
    for (const record of fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values() as SalvageRecord[]) {
      junk.push({ tier: 'L', where: `salvage:${record.kind}`, key: canon(record.raw), raw: record.raw, id: record.id })
    }
  }

  let live: unknown
  if (names.includes(CLIENT)) {
    const store = fake.view(CLIENT, ARCHIVE)
    live = store.get(LIVE)
    const liveIsSentinel = isSentinel(live)
    if (!liveIsSentinel) containerFacts('O', 'live', live, facts, junk)
    for (const [key, value] of store.entries()) {
      const name = String(key)
      if (name === PRE_V4) containerFacts('O', 'pre-v4', value, facts, junk)
      else if (name.startsWith(INBOX)) containerFacts('O', name, value, facts, junk)
      else if (name === CORRUPT) for (const raw of Array.isArray(value) ? value : [value]) junk.push({ tier: 'O', where: 'idb-corrupt', key: canon(raw), raw, id: null })
    }
  }
  const localKeys: string[] = []
  for (const key of [LS_V2, LS_V1]) {
    const text = browser.localStorage.getItem(key)
    if (text === null) continue
    localKeys.push(key)
    const before = facts.length
    const parsed = parseLocal(text)
    containerFacts('O', key, parsed, facts, junk)
    // A localStorage copy whose revision the live record or `pre-v4` already carries was merged into it: a leftover (the writer was cut before it removed the key),
    // which the imports drop as `applied`. A memoir that is gone from the record since was removed after that merge.
    if (key === LS_V2 && isRecord(parsed)) {
      const revision = typeof parsed.fallbackRevision === 'string' ? parsed.fallbackRevision : typeof parsed.updatedAt === 'string' ? `local-v2:${parsed.updatedAt}` : undefined
      const carried = [live, names.includes(CLIENT) ? fake.view(CLIENT, ARCHIVE).get(PRE_V4) : undefined].some((record) => isRecord(record) && record.fallbackRevision === revision)
      if (revision !== undefined && carried) for (const fact of facts.slice(before)) fact.redundant = true
    }
  }
  const corruptText = browser.localStorage.getItem(LS_CORRUPT)
  if (corruptText !== null) {
    localKeys.push(LS_CORRUPT)
    const values = parseLocal(corruptText)
    for (const raw of Array.isArray(values) ? values : [corruptText]) junk.push({ tier: 'O', where: 'ls-corrupt', key: canon(raw), raw, id: null })
  }
  const seen = facts
  let custody = facts
  if (!authoritative && !pending && names.includes(CLIENT) && browser.localStorage.getItem(OLD_LAYOUT.pendingClearKey) === null && !isSentinel(live)) {
    // While the old layout is the library, what the person has is what the old loader shows (a newer localStorage fallback
    // replaces the live record), not every container's records.
    try {
      ;(globalThis as unknown as { window: unknown }).window = pageWindow(browser, true)
      const shown = (await readArchiveWithReport({ strict: true })).memoirs
      const old = new Set(['live', LS_V2, LS_V1])
      const found: Fact[] = []
      for (const memoir of shown) {
        const { id: _id, ...content } = memoir
        void _id
        const from = facts.find((fact) => old.has(fact.where) && fact.id === memoir.id && fact.updatedAt === memoir.updatedAt)
        found.push({ tier: 'O', where: 'live', id: memoir.id, updatedAt: memoir.updatedAt, raw: from?.raw ?? {}, key: canon(content), notice: memoir.id === NOTICE_MEMOIR_ID && from?.notice === true, sealed: from?.sealed ?? false })
      }
      custody = [...facts.filter((fact) => !old.has(fact.where)), ...found]
    } catch {
      custody = facts
    }
  }
  // The old loader reads `memoir.archive.v1` only when `memoir.archive.v2` has no readable records, and its reconcile removes both keys while it
  // copies the v2 ones: a v1 memoir shadowed by a readable v2 is not something the person has (shipped behaviour, listed in 19 as built 4d).
  const v2Text = browser.localStorage.getItem(LS_V2)
  if (v2Text !== null && storedRecords(parseLocal(v2Text)) !== null) custody = custody.filter((fact) => fact.where !== LS_V1)
  return {
    facts: custody,
    seen,
    junk,
    authoritative,
    pending,
    meta,
    tombstones: hasLibrary ? (fake.view(LIBRARY_DB_NAME, STORE_TOMBSTONES).values() as Array<{ id: string; updatedAt: string }>) : [],
    held,
    live,
    liveIsSentinel: isSentinel(live),
    localKeys,
    notices: (metaOf<Notice[]>('notices') ?? []) as Notice[],
    imports,
    badLibrary,
  }
}

const EMPTY_SNAPSHOT: Snapshot = {
  facts: [], seen: [], junk: [], authoritative: false, pending: false, meta: null, tombstones: [], held: new Set(), live: undefined, liveIsSentinel: false, localKeys: [], notices: [], imports: null, badLibrary: [],
}

// ---------------------------------------------------------------------------------------------------
// The ledger: what has been seen, and what the person removed

class Ledger {
  /** Every version of every memoir any snapshot showed: `id@updatedAt` to the records seen for it (old tiers and saves). */
  readonly raws = new Map<string, Dict[]>()
  readonly seenKeys = new Set<string>()
  /** The ids a restore wrote a newer copy of: a restore replaces a memoir as it is (P1a, 3.9), so those lose the fields only a later build knows. */
  readonly restoreReplaced = new Set<string>()
  /** The `updatedAt` of every copy a restore was given that must be in the library when it finishes: a newer one, or a new memoir. */
  readonly restoreWritten = new Set<string>()
  /** Per id: the versions seen, and whether the library ever held that version (only those give a content that is dead when the id is removed). */
  readonly versions = new Map<string, Array<{ updatedAt: string; key: string; lib: boolean }>>()
  readonly deadPairs = new Set<string>()
  /** `id` and content of a dead version the library held: the content counts for that id and for the ids it was renamed to (`renamed`), not for any memoir that happens to have the same content. */
  readonly deadKeys = new Set<string>()
  /** The ids the imports gave to copies (a duplicate's other version, an edited notice): fresh id to the id it was a copy of. */
  readonly renamed = new Map<string, string>()
  /** The ids the imports found to be a twin of a memoir the library had (same content, another id): nothing was copied for them (`newId: null`), so their content counts wherever it is held. */
  readonly twins = new Set<string>()
  /** Every id the person ever removed (one at a time or by Delete all): old copies of it may be scrubbed from salvage. */
  readonly removedIds = new Set<string>()
  /** Secrets of sealed memoirs: a token that some version of the memoir carried unsealed (an old build that does not know seals stripped it) is not secret any more. */
  readonly sealedTokens = new Set<string>()
  readonly openTokens = new Set<string>()
  /** The library records (as stored, canonical) that an imports replace of an id the library already had produced: the only ones the lenient comparison of `checkFields` and `checkPhantoms` applies to. */
  readonly replaced = new Set<string>()

  isReplaced(fact: Fact): boolean {
    return this.replaced.has(canon(fact.raw))
  }

  get secrets(): string[] {
    return ['SECRET', ...[...this.sealedTokens].filter((token) => !this.openTokens.has(token))]
  }
  readonly junkSeen = new Map<string, Junk>()

  pair(id: string, updatedAt: string): string {
    return `${id}@${atMs(updatedAt)}`
  }

  see(fact: Fact, register: boolean): void {
    if (!register) return
    const pair = this.pair(fact.id, fact.updatedAt)
    const list = this.raws.get(pair) ?? []
    if (!list.some((raw) => canon(raw) === canon(fact.raw))) list.push(fact.raw)
    this.raws.set(pair, list)
    this.seenKeys.add(fact.key)
    this.remember(fact, false)
    this.tokens(fact)
  }

  private tokens(fact: Fact): void {
    for (const token of JSON.stringify(fact.raw).match(/SEC\d+/g) ?? []) (fact.sealed ? this.sealedTokens : this.openTokens).add(token)
  }

  /** Remembers a version without counting its content as something an old build wrote. */
  know(fact: Fact): void {
    this.tokens(fact)
    this.remember(fact, fact.tier === 'L')
  }

  private remember(fact: Fact, lib: boolean): void {
    const known = this.versions.get(fact.id) ?? []
    const entry = known.find((candidate) => candidate.key === fact.key && candidate.updatedAt === fact.updatedAt)
    if (entry) entry.lib ||= lib
    else known.push({ updatedAt: fact.updatedAt, key: fact.key, lib })
    this.versions.set(fact.id, known)
  }

  /** The person removed `id` as of `updatedAt`: every version up to it, and its content, is dead. */
  killId(id: string, updatedAt: string): void {
    this.removedIds.add(id)
    for (const entry of this.versions.get(id) ?? []) {
      if (atMs(entry.updatedAt) <= atMs(updatedAt)) {
        this.deadPairs.add(this.pair(id, entry.updatedAt))
        if (entry.lib) this.deadKeys.add(this.keyOf(id, entry.key))
      }
    }
  }

  killAll(): void {
    // Delete all removes everything on its own terms (`exemptAll`, `checkNothingLeft`): it does not make an id one the scrub may remove from an old copy.
    for (const [id, entries] of this.versions) for (const entry of entries) {
      this.deadPairs.add(this.pair(id, entry.updatedAt))
      this.deadKeys.add(this.keyOf(id, entry.key))
    }
  }

  revive(fact: Fact): void {
    this.deadPairs.delete(this.pair(fact.id, fact.updatedAt))
    this.deadKeys.delete(this.keyOf(fact.id, fact.key))
    // A twin (matched to another memoir by its content) lives or dies with that content: the person adding it back adds it back for every id that has it.
    if (this.twins.has(fact.id) || this.renamed.has(fact.id)) for (const dead of [...this.deadKeys]) if (dead.endsWith(`\u0000${fact.key}`)) this.deadKeys.delete(dead)
  }

  /** Whether `fact` (an old copy's record) is what the person removed as `copy`, one at a time: its content, or its time (see `isDead`). */
  isRemovedCopy(copy: string, fact: Fact): boolean {
    return this.removedIds.has(copy) && (this.deadKeys.has(this.keyOf(copy, fact.key)) || this.deadPairs.has(this.pair(copy, fact.updatedAt)))
  }

  isDead(fact: Fact): boolean {
    if (this.deadPairs.has(this.pair(fact.id, fact.updatedAt)) || this.deadKeys.has(this.keyOf(fact.id, fact.key))) return true
    const origin = this.renamed.get(fact.id)
    if (origin !== undefined && this.deadKeys.has(this.keyOf(origin, fact.key))) return true
    // The memoir a copy was made of goes with the copy (the person removed that memoir, in the copy's id). A stale build that does not know a field
    // writes that version again without it, so its content differs from the copy's: the imports know it by its time (a `renamed` entry's `updatedAt`),
    // and so does this, for a copy the person removed one at a time (`removedIds`; a Delete all kills every version, and an Add answer brings back what it held).
    for (const [copy, from] of this.renamed) {
      if (from === fact.id && (this.deadKeys.has(this.keyOf(copy, fact.key)) || (this.removedIds.has(copy) && this.deadPairs.has(this.pair(copy, fact.updatedAt))))) return true
    }
    return this.twins.has(fact.id) && [...this.deadKeys].some((dead) => dead.endsWith(`\u0000${fact.key}`))
  }

  private keyOf(id: string, key: string): string {
    return `${id}\u0000${key}`
  }
}

// ---------------------------------------------------------------------------------------------------
// The world

type Page = ReturnType<typeof makePage>

type Tab = { build: Build; list: Memoir[] }

type StepInfo = {
  action: Action
  crashed: boolean
  threw: string | null
  outcome?: unknown
}

export type RunResult = {
  trace: string[]
  /** What the run measured, for the report. */
  /** `events`: how often each interesting thing happened (import totals, migration origins, notices), so a long run says what it covered. */
  stats: { steps: number; crashes: number; commits: number; blocked: number; threw: Record<string, number>; events: Record<string, number> }
}

/**
 * The page that is running an action: its asynchronous continuations keep the epoch of the browser they started in, so that the
 * old builds (which read `window.indexedDB` lazily) of a page that died cannot carry on in the browser that came back.
 */
const pageContext = new AsyncLocalStorage<{ epoch: number }>()

/** The same for localStorage: a page that died writes nothing and reads nothing from the browser that came back. */
function mortalStorage<T extends object>(storage: T, fake: FakeIdb, epoch: number = fake.epoch): T {
  return new Proxy(storage, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => (fake.epoch !== epoch ? (prop === 'getItem' || prop === 'key' ? null : undefined) : (value as (...a: unknown[]) => unknown).apply(target, args))
    },
    set(target, prop, value) {
      if (fake.epoch === epoch) Reflect.set(target, prop, value)
      return true
    },
  })
}

/**
 * The `window` the code under test sees: its `localStorage` and `indexedDB` belong to the page that is running (the epoch of the action's
 * context, or the current one for the harness's own reads), so that code of a page that died cannot reach the browser that came back,
 * whichever of the harness's reads put this window in place.
 */
function pageWindow(browser: Browser, withIdb: boolean): Record<string, unknown> {
  const fake = browser.idb
  const win: Record<string, unknown> = {}
  const epoch = () => pageContext.getStore()?.epoch ?? fake.epoch
  Object.defineProperty(win, 'localStorage', { enumerable: true, get: () => mortalStorage(browser.localStorage, fake, epoch()) })
  if (withIdb) Object.defineProperty(win, 'indexedDB', { enumerable: true, get: () => mortal(fake, epoch()) })
  return win
}

function mortal(fake: FakeIdb, epoch: number = fake.epoch): IDBFactory {
  const real = fake.indexedDB
  const never = () => ({}) as IDBOpenDBRequest
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'open' || prop === 'deleteDatabase') return (...args: unknown[]) => (fake.epoch !== epoch ? never() : (target[prop] as (...a: unknown[]) => IDBOpenDBRequest)(...args))
      const value = Reflect.get(target, prop) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    },
  })
}

function reconcileOf(fake: FakeIdb, installWindow: () => void): () => Promise<unknown> {
  return async () => {
    const epoch = fake.epoch
    installWindow()
    try {
      await updateArchiveLockHeld((memoirs) => memoirs)
    } catch (error) {
      if (fake.epoch !== epoch) return new Promise<never>(() => undefined)
      throw error
    }
    if (fake.epoch !== epoch) return new Promise<never>(() => undefined)
    return undefined
  }
}

type PageEnv = { browser: Browser; noLocks: boolean; now: () => Date; leaseNow: () => number; batch: number; installWindow: () => void; onReplace: (id: string, updatedAt: string) => void }

function makePage(env: PageEnv) {
  const { browser, noLocks } = env
  const factory = mortal(browser.idb)
  const store = createLibraryStore({ indexedDB: factory })
  let holders = 0
  const lease = noLocks ? createLibraryLease({ store, now: env.leaseNow, createId: () => `holder-${(holders += 1)}-${Math.floor(env.leaseNow())}` }) : null
  const locking = lease ? { lease } : { locks: browser.locks }
  const alone = noLocks ? {} : { locks: browser.locks }
  const library = createLibrary({ store, ...alone, IDBKeyRange: browser.idb.IDBKeyRange, now: env.now, today: () => TODAY, build: 'fuzz' })
  let markers = 0
  const clear = createLibraryClear({
    store,
    ...alone,
    indexedDB: factory,
    localStorage: mortalStorage(browser.localStorage, browser.idb) as unknown as Storage,
    now: env.now,
    createId: () => `6f1c2a52-6f3e-4d0c-9b53-${String((markers += 1) + Math.floor(env.leaseNow() / 1000) % 1000000).padStart(12, '0')}`,
  })
  const imports = createLibraryImports({
    store,
    ...locking,
    indexedDB: factory,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: mortalStorage(browser.localStorage, browser.idb) as unknown as Storage,
    now: env.now,
    today: () => TODAY,
    build: 'fuzz',
    batchMemoirs: env.batch,
    onReplace: env.onReplace,
  })
  const migration = createLibraryMigration({
    store,
    ...locking,
    indexedDB: factory,
    IDBKeyRange: browser.idb.IDBKeyRange,
    localStorage: mortalStorage(browser.localStorage, browser.idb) as unknown as Storage,
    estimate: () => browser.storage.estimate(),
    now: env.now,
    today: () => TODAY,
    createId: () => 'mig-1',
    build: 'fuzz',
    batchMemoirs: env.batch,
    reconcile: reconcileOf(browser.idb, env.installWindow),
    onCommitted: () => imports.onCommitted(),
  })
  return { store, library, clear, imports, migration }
}

function seedClientRecord(spec: OldRecordSpec): unknown {
  switch (spec.form) {
    case 'v3': return { version: 3, updatedAt: spec.updatedAt, memoirs: spec.records }
    case 'v2': return { version: 2, updatedAt: spec.updatedAt, memoirs: spec.records }
    case 'array': return spec.records
    case 'text': return 'this is not an archive'
    case 'number': return 7
    default: return undefined
  }
}

class World {
  readonly scenario: Scenario
  readonly browser: Browser
  readonly noLocks: boolean
  clockMs = START_MS
  leaseMs = START_MS
  page!: Page
  readonly tabs = new Map<string, Tab>()
  readonly ledger = new Ledger()
  readonly trace: string[] = []
  readonly stats: RunResult['stats'] = { steps: 0, crashes: 0, commits: 0, blocked: 0, threw: {}, events: {} }
  counter = 0
  restoreNavigator: (() => void) | null = null
  noIdbWindow = false
  last: Snapshot
  /** The `old-removed` ids and held keys as the last snapshot showed them, for the answers that follow. */
  committedOutcome: Extract<MigrationOutcome, { result: 'committed' }> | null = null

  /** Timers of the code under test, which fire when the world's clock passes them and never by themselves. */
  /** The versions (`id@time`) the imports replaced with since the step began (the product's own `onReplace`): the evidence that a record was written by the replace path. */
  readonly replacedIds = new Set<string>()
  /** The real timers, for the watchdog of `guard` only: nothing under test sees them. */
  private realTimers: { set: typeof setTimeout; clear: typeof clearTimeout } | null = null
  private readonly timers: Array<{ id: number; at: number; fire: () => void }> = []
  private timerIds = 0
  private reads = 0
  private uuids = 0
  private restoreGlobals: (() => void) | null = null

  constructor(scenario: Scenario) {
    this.scenario = scenario
    this.noLocks = scenario.lockMode === 'lease'
    this.browser = createFakeBrowser({ locks: !this.noLocks })
    this.restoreNavigator = installFakeNavigator(this.browser.navigator)
    this.last = EMPTY_SNAPSHOT
    this.restoreGlobals = this.installGlobals()
  }

  now = () => new Date(this.clockMs)

  /**
   * The old builds stamp their records with `new Date()`, the clients wait with `setTimeout` and several ids come from
   * `crypto.randomUUID()`: all three are the world's, so that a seed is the same run every time. Each read of the clock is a
   * millisecond later than the last, so two writes never share a time.
   */
  private installGlobals(): () => void {
    const RealDate = Date
    const readNow = () => this.clockMs + (this.reads += 1)
    class WorldDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) super(readNow())
        else super(...(args as [number]))
      }

      static override now(): number {
        return readNow()
      }
    }
    const target = globalThis as unknown as Record<string, unknown>
    const realSetTimeout = target.setTimeout
    this.realTimers = { set: realSetTimeout as typeof setTimeout, clear: target.clearTimeout as typeof clearTimeout }
    const realClearTimeout = target.clearTimeout
    const cryptoApi = globalThis.crypto as unknown as { randomUUID?: () => string }
    const hadOwnUuid = Object.hasOwn(cryptoApi, 'randomUUID')
    const ownUuid = Object.getOwnPropertyDescriptor(cryptoApi, 'randomUUID')
    target.Date = WorldDate
    // A timer fires in the page context that set it (a page that died keeps its epoch), whichever step moves the clock.
    target.setTimeout = (fire: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      const timer = { id: (this.timerIds += 1), at: this.clockMs + Number(ms), fire: AsyncResource.bind(() => fire(...args)) }
      this.timers.push(timer)
      return { id: timer.id, ref() { return this }, unref() { return this }, hasRef: () => true }
    }
    target.clearTimeout = (handle: { id?: number } | undefined) => {
      const at = this.timers.findIndex((timer) => timer.id === handle?.id)
      if (at >= 0) this.timers.splice(at, 1)
    }
    Object.defineProperty(cryptoApi, 'randomUUID', {
      configurable: true,
      writable: true,
      value: () => `00000000-0000-4000-8000-${String((this.uuids += 1)).padStart(12, '0')}`,
    })
    return () => {
      target.Date = RealDate
      target.setTimeout = realSetTimeout
      target.clearTimeout = realClearTimeout
      if (hadOwnUuid && ownUuid) Object.defineProperty(cryptoApi, 'randomUUID', ownUuid)
      else delete (cryptoApi as { randomUUID?: unknown }).randomUUID
    }
  }

  /**
   * The fake `setTimeout` fires only when a step moves the world's clock, so an action that waits for time to pass (a future
   * `await sleep(n)` in the code under test, a retry with a back-off) would never finish and the run would sit until the test timeout.
   * An action that is still not done after `STUCK_MS` of real time fails at once and says so (an action takes a few milliseconds).
   */
  async guard<T>(what: string, work: Promise<T>): Promise<T> {
    const timers = this.realTimers
    if (!timers) return work
    let handle: ReturnType<typeof setTimeout> | undefined
    const stuck = new Promise<never>((_resolve, reject) => {
      handle = timers.set(() => {
        const pending = this.timers.map((timer) => timer.at - this.clockMs).sort((a, b) => a - b)
        reject(new FuzzViolation('action-stuck', pending.length > 0
          ? `${what} was still running after ${STUCK_MS / 1000} s of real time with ${pending.length} fake timer(s) pending (the next in ${pending[0]} ms of world time). The fake setTimeout fires only when a step moves the world clock, so an action that waits for time to pass never finishes: make the wait a step of the scenario, or let the world advance its clock.`
          : `${what} was still running after ${STUCK_MS / 1000} s of real time and no fake timer is pending: it waits for something that never happens.`))
      }, STUCK_MS)
    })
    try {
      return await Promise.race([work, stuck])
    } finally {
      timers.clear(handle)
    }
  }

  advance(ms: number): void {
    this.clockMs += ms
    this.leaseMs += ms
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.clockMs).sort((a, b) => a.at - b.at || a.id - b.id)[0]
      if (!due) break
      this.timers.splice(this.timers.indexOf(due), 1)
      due.fire()
    }
  }

  stamp(): string {
    this.advance(1000 + (this.counter % 3) * 500)
    return isoAt(this.clockMs)
  }

  installWindow = (): void => {
    ;(globalThis as unknown as { window: unknown }).window = pageWindow(this.browser, !this.noIdbWindow)
  }

  newPage(): void {
    this.page = makePage({ browser: this.browser, noLocks: this.noLocks, now: this.now, leaseNow: () => this.leaseMs, batch: this.scenario.batch, installWindow: this.installWindow, onReplace: (id, updatedAt) => this.replacedIds.add(`${id}@${atMs(updatedAt)}`) })
  }

  dispose(): void {
    this.restoreGlobals?.()
    this.restoreGlobals = null
    delete (globalThis as unknown as { window?: unknown }).window
    this.restoreNavigator?.()
    this.restoreNavigator = null
  }

  log(line: string): void {
    this.trace.push(line)
  }
}

// ---------------------------------------------------------------------------------------------------
// Seeding

function seedWorld(world: World): void {
  const { scenario, browser } = world
  const state = scenario.seedState
  const fake = browser.idb
  const records: Array<{ key: string; value: unknown }> = []
  if (state.phase === 'sentinel') {
    records.push({ key: LIVE, value: buildSentinel({ at: '2026-05-20T10:00:00.000Z', migrationId: 'earlier-run' }) })
    if (state.preV4 && state.preV4.form !== 'missing') records.push({ key: PRE_V4, value: seedClientRecord(state.preV4) })
    state.inbox.forEach((spec, index) => {
      const value = seedClientRecord(spec)
      if (value !== undefined) records.push({ key: `${INBOX}00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, value })
    })
  } else {
    const value = seedClientRecord(state.live)
    if (value !== undefined) records.push({ key: LIVE, value })
  }
  if (state.idbCorrupt.length) records.push({ key: CORRUPT, value: state.idbCorrupt })
  if (records.length || state.phase !== 'old' || state.live.form !== 'missing') {
    fake.defineDatabase({ name: CLIENT, version: 1, stores: [{ name: ARCHIVE, records }] })
  }
  if (state.localV2) {
    browser.localStorage.data.set(LS_V2, JSON.stringify({ version: 2, updatedAt: state.localV2.updatedAt, memoirs: state.localV2.records, ...(state.localV2.marked ? { fallbackRevision: 'rev-from-seed' } : {}) }))
  }
  if (state.localV1) browser.localStorage.data.set(LS_V1, JSON.stringify(state.localV1))
  if (state.localCorrupt) browser.localStorage.data.set(LS_CORRUPT, JSON.stringify(state.localCorrupt))
}

// ---------------------------------------------------------------------------------------------------
// Actions

function describeError(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : String(error)
}

/** Errors a run may end with on purpose: storage refusing, a Delete all waiting, another run in the way, a crash's aftermath. */
const EXPECTED_ERRORS = new Set([
  'QuotaExceededError',
  'LibraryClearPendingError',
  'PartialArchiveClearError',
  'LibraryClearIncompleteError',
  'LibraryNotAuthoritativeError',
  'LibraryClearedBaseError',
  'LibraryLeaseBusyError',
  'LibraryLeaseLostError',
  'LibraryOpenError',
  'UnknownError',
  'AbortError',
  'ClientTimeoutError',
])

/** The one plain `Error` an old build ends with on purpose: it has neither IndexedDB nor localStorage to write to (a window without IndexedDB). Any other plain `Error` is a bug. */
const EXPECTED_MESSAGES = new Set(['Archive storage unavailable'])

function expectedError(name: string, error: unknown): boolean {
  if (name === 'Error') return EXPECTED_MESSAGES.has(String((error as Error | undefined)?.message))
  return EXPECTED_ERRORS.has(name)
}

function oldBuildOf(build: Build) {
  if (build === 'p1a') return { read: () => p1aRead(), update: (fn: (memoirs: Memoir[]) => Memoir[]) => updateArchive(fn), write: (memoirs: Memoir[]) => p1aWrite(memoirs), clear: () => p1aClear() }
  if (build === 'step2') return { read: () => step2.readArchive(), update: (fn: (memoirs: Memoir[]) => Memoir[]) => step2.updateArchive(fn), write: (memoirs: Memoir[]) => step2.writeArchive(memoirs), clear: () => step2.clearArchiveStorage() }
  return {
    read: () => step1.readArchive(),
    // The step 1 build has no read-modify-write: it reads, edits in memory and writes the whole list.
    update: async (fn: (memoirs: Memoir[]) => Memoir[]) => { await step1.writeArchive(fn(await step1.readArchive())) },
    write: (memoirs: Memoir[]) => step1.writeArchive(memoirs),
    clear: () => step1.clearArchiveStorage(),
  }
}

function pickBy<T>(items: readonly T[], sel: unknown): T | undefined {
  if (items.length === 0) return undefined
  const value = typeof sel === 'number' ? sel : 0
  return items[Math.min(items.length - 1, Math.floor(value * items.length))]
}

function parsed(world: World, id: string, options: { sealed?: 'plain-future' } = {}): Memoir {
  const rng = createRng(world.counter * 7919 + 17)
  const record = genMemoir(rng, id, { at: world.clockMs, rich: false, ...options })
  const memoir = parseMemoir(record)
  if (!memoir) throw new Error('the generator made a memoir that does not parse')
  return memoir
}

/** The edit an old build makes to its list. */
function editList(world: World, build: Build, list: Memoir[], action: Action): Memoir[] {
  const target = pickBy(list, action.sel)
  const stamp = world.stamp()
  world.counter += 1
  switch (action.edit) {
    case 'add':
    case 'addSealed': {
      const sealed = action.edit === 'addSealed' && build === 'p1a'
      const memoir = parsed(world, `o-${build}-${world.counter}`, sealed ? { sealed: 'plain-future' } : {})
      return [...list, { ...memoir, createdAt: stamp, updatedAt: stamp }]
    }
    case 'delete':
      return target ? list.filter((memoir) => memoir !== target) : list
    case 'touch':
      return target ? list.map((memoir) => (memoir === target ? { ...memoir, updatedAt: stamp } : memoir)) : list
    default:
      return target ? list.map((memoir) => (memoir === target ? { ...memoir, title: `${memoir.title} (edited ${world.counter})`, summary: `${memoir.summary} +${build}`, updatedAt: stamp } : memoir)) : list
  }
}

async function oldSave(world: World, action: Action): Promise<void> {
  const build = action.build as Build
  world.noIdbWindow = action.via === 'local'
  world.installWindow()
  const old = oldBuildOf(build)
  const tab = world.tabs.get(String(action.tab))
  let failing: (() => void) | null = null
  if (action.via === 'idb-fails') {
    const fake = world.browser.idb
    const previous = fake.failOpen
    fake.failOpen = (name: string) => name === CLIENT
    failing = () => { fake.failOpen = previous }
  }
  try {
    const usable = tab && tab.build === build ? tab : undefined
    if (action.how === 'stale' && usable) await old.write(editList(world, build, usable.list, action))
    else if (action.how === 'stale-update' && usable && build !== 'step1') {
      const edited = editList(world, build, usable.list, action)
      await old.update(() => edited)
    } else await old.update((memoirs) => editList(world, build, memoirs, action))
  } finally {
    failing?.()
    world.noIdbWindow = false
    world.installWindow()
  }
}

async function oldLoad(world: World, action: Action): Promise<void> {
  const build = action.build as Build
  world.installWindow()
  const list = await oldBuildOf(build).read()
  world.tabs.set(String(action.tab), { build, list })
}

function openNotice(snap: Snapshot, kind: Notice['kind']): Notice | undefined {
  return snap.notices.find((notice) => notice.kind === kind && 'state' in notice && notice.state === 'open')
}

async function doAction(world: World, action: Action): Promise<unknown> {
  const { page } = world
  switch (action.op) {
    case 'oldLoad': return oldLoad(world, action)
    case 'oldSave': return oldSave(world, action)
    case 'oldDeleteAll':
      world.installWindow()
      return oldBuildOf(action.build as Build).clear()
    case 'newDeleteAll': return page.clear.deleteAll()
    case 'open': return page.clear.open()
    case 'answerOldDeleteAll': {
      if (!openNotice(world.last, 'old-delete-all')) return 'no-notice'
      if (action.answer === 'keep') return page.clear.keepAfterOldDeleteAll()
      return page.clear.removeAfterOldDeleteAll()
    }
    case 'migrate': return page.migration.migrate({ retry: action.retry === true })
    case 'imports': return page.imports.run()
    case 'scrub': return page.imports.scrub()
    case 'answerHeld': return page.imports.answerOldHeld(action.answer as 'add' | 'remove')
    case 'answerRemoved': return page.imports.answerOldRemoved(action.answer as 'keep' | 'remove')
    case 'newSave': {
      const target = pickBy(world.last.facts.filter((fact) => fact.tier === 'L').sort((a, b) => (a.id < b.id ? -1 : 1)), action.sel)
      if (!target) return 'no-target'
      const base = await page.library.load(target.id)
      if (!base) return 'gone'
      const stamp = world.stamp()
      const draft = { ...base, title: `${base.title} (saved)`, summary: `${base.summary} !`, updatedAt: stamp }
      // The content is the person's whatever happens to the call (a crash can land after the commit).
      world.ledger.seenKeys.add(contentKeyOf(draft))
      // A seal whose day has come is settled by the save: the day moves to capsuleOpenedOn (3.10).
      if (draft.sealedUntil && draft.sealedUntil <= TODAY) {
        const { sealedUntil, ...rest } = draft
        world.ledger.seenKeys.add(contentKeyOf({ ...rest, capsuleOpenedOn: draft.capsuleOpenedOn ?? sealedUntil }))
      }
      await page.library.save({ draft, base })
      return `saved ${target.id}`
    }
    case 'newAdd': {
      // The facade keeps saves on the old layout until the migration commits (4c: the library refuses them).
      if (!world.last.authoritative || world.last.pending) return 'not-authoritative'
      world.counter += 1
      const stamp = world.stamp()
      const memoir = { ...parsed(world, `n-${world.counter}`), createdAt: stamp, updatedAt: stamp }
      world.ledger.seenKeys.add(contentKeyOf(memoir))
      await page.library.save({ draft: memoir, base: null })
      return 'added'
    }
    case 'newRestore': {
      // A restore the person asked for (5b): the library's own memoirs come back as a file would hold them, one of them newer, one older,
      // and a memoir the library has not got. Only memoirs the library holds now are named: bringing back a deleted one is a
      // choice a restore makes (tombstones 'ignore'), and the ledger's "no resurrection" would have to know it.
      if (!world.last.authoritative || world.last.pending) return 'not-authoritative'
      const held = world.last.facts.filter((fact) => fact.tier === 'L' && !fact.notice).sort((a, b) => (a.id < b.id ? -1 : 1))
      const incoming: Memoir[] = []
      const newer = pickBy(held, action.sel)
      const older = pickBy(held, typeof action.sel === 'number' ? (action.sel + 0.5) % 1 : 0)
      for (const [fact, how] of [[newer, 'newer'], [older, 'older']] as const) {
        if (!fact || incoming.some((memoir) => memoir.id === fact.id)) continue
        const base = await page.library.load(fact.id)
        if (!base) continue
        world.counter += 1
        incoming.push(how === 'newer' ? { ...base, title: `${base.title} (restored ${world.counter})`, updatedAt: world.stamp() } : { ...base })
        if (how === 'newer') {
          world.ledger.restoreReplaced.add(fact.id)
          world.ledger.restoreWritten.add(incoming[incoming.length - 1].updatedAt)
        }
      }
      world.counter += 1
      const stamp = world.stamp()
      incoming.push({ ...parsed(world, `r-${world.counter}`), createdAt: stamp, updatedAt: stamp })
      world.ledger.restoreWritten.add(stamp)
      // The content is the person's whatever happens to the call (a crash can land part way).
      for (const memoir of incoming) world.ledger.seenKeys.add(contentKeyOf(memoir))
      const outcome = await page.library.merge(incoming, { tombstones: 'ignore' })
      // What a restore that finished is for: every copy it was given that is newer than the library's, or new, is there now.
      for (const memoir of incoming) {
        if (!world.ledger.restoreWritten.has(memoir.updatedAt)) continue
        const stored = await page.library.load(memoir.id)
        if (!stored || stored.title !== memoir.title || stored.updatedAt !== memoir.updatedAt) violate('restore-effect', `${memoir.id}@${memoir.updatedAt} was in the restore, newer than the library's copy or new, and the library holds ${stored ? `${stored.title}@${stored.updatedAt}` : 'nothing'} after it finished`)
      }
      return `restored ${outcome.added}+${outcome.updated}`
    }
    case 'newRemove': {
      const target = pickBy(world.last.facts.filter((fact) => fact.tier === 'L' && !fact.notice).sort((a, b) => (a.id < b.id ? -1 : 1)), action.sel)
      if (!target) return 'no-target'
      const record = world.browser.idb.view(LIBRARY_DB_NAME, STORE_MEMOIRS).get(target.id) as MemoirRecord | undefined
      if (!record) return 'gone'
      const removed = await page.library.remove(target.id, record.updatedAt, record.rev)
      return `${removed.removed ? 'removed' : 'refused'} ${target.id}@${record.updatedAt}`
    }
    case 'setQuota': {
      const fake = world.browser.idb
      fake.quotaBytes = typeof action.headroom === 'number' ? fake.usageBytes() + action.headroom : null
      return 'quota'
    }
    case 'tick':
      world.advance(Number(action.minutes ?? 1) * 60000)
      return 'tick'
    case 'relaunch':
      world.newPage()
      return 'relaunch'
    default:
      throw new Error(`unknown action ${action.op}`)
  }
}

function contentKeyOf(memoir: Memoir): string {
  const { id: _id, ...content } = memoir
  void _id
  return canon(content)
}

/** Runs one action with its crash, failed commit and the aftermath. Never rejects for an expected error. */
async function perform(world: World, action: Action): Promise<StepInfo> {
  const fake = world.browser.idb
  const ls = world.browser.localStorage
  world.stamp()
  const before = fake.writeCommits
  let handle: { remove(): void } | null = null
  let localCount = 0
  if (action.crash?.kind === 'before') fake.crashBeforeCommit(action.crash.n)
  else if (action.crash?.kind === 'after') fake.crashAfterCommit(action.crash.n)
  else if (action.crash?.kind === 'local') {
    ls.afterWrite = () => {
      localCount += 1
      if (localCount === action.crash?.n) fake.crash()
    }
  }
  if (typeof action.fail === 'number') handle = fake.failCommit({ nth: action.fail, error: 'UnknownError' })
  let outcome: unknown
  let threw: string | null = null
  let crashed = false
  try {
    world.installWindow()
    const result = await world.guard(action.op, fake.runUntilCrash(pageContext.run({ epoch: fake.epoch }, () => doAction(world, action))))
    if (result.crashed) crashed = true
    else outcome = result.value
  } catch (error) {
    if (error instanceof FuzzViolation) throw error
    threw = describeError(error)
    world.stats.threw[threw] = (world.stats.threw[threw] ?? 0) + 1
    if (!expectedError(threw, error)) {
      violate('unexpected-error', `${action.op} rejected with ${threw}: ${String((error as Error)?.message ?? error)}\n${String((error as Error)?.stack ?? '')}`)
    }
  } finally {
    fake.crashBefore = null
    fake.crashAfter = null
    ls.afterWrite = null
    handle?.remove()
    world.stats.commits += Math.max(0, fake.writeCommits - before)
  }
  if (crashed) {
    world.stats.crashes += 1
    // Whatever the dead page still has queued stays in its own epoch (`pageContext`): it cannot reach the browser that comes back.
    fake.restart()
    world.advance(3 * 60 * 1000 + 1000)
    world.newPage()
    world.noIdbWindow = false
    world.installWindow()
  }
  return { action, crashed, threw, outcome }
}

// ---------------------------------------------------------------------------------------------------
// Checks

function describeFact(fact: Fact): string {
  return `${fact.id}@${fact.updatedAt} (${fact.where})`
}

/**
 * Whether some other record holds `fact`: the same id in the same or a newer version, or a copy the imports renamed from that id (a
 * duplicate id's other version; the edited notice memoir, 3.6) with the same content or edited since (a newer version of the copy), or, for an id the imports matched to a memoir the
 * library had by its content (`newId: null`), that memoir. The same content under any other id is not it: losing one of two
 * identical twins must be seen.
 */
function covered(fact: Fact, tiers: Fact[], ledger: Pick<Ledger, 'renamed' | 'twins'>): boolean {
  const renamed = ledger.renamed
  return tiers.some((other) => {
    if (other.id === fact.id) return other.key === fact.key || newerOrSame(other.updatedAt, fact.updatedAt)
    // A twin of a memoir the library had is held by that memoir.
    if (ledger.twins.has(fact.id) && other.key === fact.key) return true
    if (renamed.get(other.id) !== fact.id) return false
    // A copy that lives on under its own id may have been edited since (a save of the copy): a newer version of it holds the older one.
    return other.key === fact.key || newerOrSame(other.updatedAt, fact.updatedAt)
  })
}

function coveredJunk(junk: Junk, others: Junk[]): boolean {
  return others.some((other) => other.key === junk.key)
}

type Context = {
  world: World
  before: Snapshot
  after: Snapshot
  step: StepInfo
  /** Memoirs the answer that ran removed from the held snapshots. */
  heldRemoved: Fact[]
  deleteAllStarted: boolean
}

function secretsLeak(world: World, text: string, where: string): void {
  for (const secret of world.ledger.secrets) {
    if (text.includes(secret)) violate('sealed-exposed', `${secret} appears in ${where}`)
  }
}

async function checkSealed(world: World, snap: Snapshot): Promise<void> {
  const fake = world.browser.idb
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME) || !fake.storeNames(LIBRARY_DB_NAME).includes(STORE_META)) return
  const view = (key: string) => fake.view(LIBRARY_DB_NAME, STORE_META).get(key)
  secretsLeak(world, JSON.stringify(view('salvage-index') ?? null), 'meta salvage-index')
  secretsLeak(world, JSON.stringify(view('notices') ?? null), 'meta notices')
  if (snap.pending || !snap.authoritative) return
  const report = await world.page.library.list()
  secretsLeak(world, JSON.stringify(report), 'library.list()')
  secretsLeak(world, JSON.stringify(await world.page.library.listSalvage()), 'listSalvage()')
  for (const summary of report.summaries) {
    const fact = snap.facts.find((candidate) => candidate.tier === 'L' && candidate.id === summary.id)
    if (fact?.sealed && !summary.sealed) violate('sealed-exposed', `${summary.id} is listed as an open memoir though it is sealed until ${String(fact.raw.sealedUntil)}`)
    if (summary.sealed && 'title' in summary) violate('sealed-exposed', `${summary.id}'s sealed summary has a title`)
  }
  for (const fact of snap.facts.filter((candidate) => candidate.tier === 'L' && candidate.sealed)) {
    const assets = Array.isArray(fact.raw.assets) ? (fact.raw.assets as Dict[]) : []
    for (const asset of assets.slice(0, 2)) {
      if (typeof asset.id === 'string' && (await world.page.library.loadAsset(fact.id, asset.id)) !== null) violate('sealed-exposed', `loadAsset gave data of sealed ${fact.id}`)
    }
  }
}

function checkWhole(world: World, snap: Snapshot): void {
  const fake = world.browser.idb
  if (!snap.authoritative || snap.pending || !snap.meta) return
  if (snap.badLibrary.length) violate('library-whole', `records that cannot be read back: ${snap.badLibrary.join(', ')}`)
  const memoirIds = new Set(fake.view(LIBRARY_DB_NAME, STORE_MEMOIRS).keys().map(String))
  for (const asset of fake.view(LIBRARY_DB_NAME, STORE_ASSETS).values() as AssetRecord[]) {
    if (!memoirIds.has(asset.memoirId)) violate('library-whole', `asset ${asset.id} of ${asset.memoirId}, a memoir that is not in the library (an orphan)`)
  }
  if (snap.meta.stats.memoirs !== memoirIds.size) violate('stats', `stats.memoirs is ${snap.meta.stats.memoirs}, the library holds ${memoirIds.size}`)
  const index = (fake.view(LIBRARY_DB_NAME, STORE_META).get('salvage-index') ?? []) as Array<{ key: string; title: string | null; id: string | null; kind: string; source: string; reason: string }>
  const stored = new Map((fake.view(LIBRARY_DB_NAME, STORE_SALVAGE).values() as SalvageRecord[]).map((record) => [record.key, record]))
  const listed = new Set(index.map((entry) => entry.key))
  for (const key of stored.keys()) if (!listed.has(key)) violate('salvage-index', `salvage record ${key} has no entry in the index`)
  for (const entry of index) {
    const record = stored.get(entry.key)
    if (!record) violate('salvage-index', `index entry ${entry.key} (${String(entry.title)}) has no record: a title outlived its record`)
    if (record.id !== entry.id || record.title !== entry.title || record.kind !== entry.kind || record.source !== entry.source) violate('salvage-index', `index entry ${entry.key} differs from its record`)
  }
}

function checkCustody(ctx: Context): void {
  const { world, before, after, step } = ctx
  const ledger = world.ledger
  const op = step.action.op
  const oldOp = op === 'oldSave' || op === 'oldLoad' || op === 'oldDeleteAll'
  // What the person removed, now: tombstones and Delete all.
  const exemptAll = ctx.deleteAllStarted
  const custodyBefore = before.facts.filter((fact) => (before.authoritative ? true : fact.tier === 'O') && !fact.notice && !fact.redundant)
  const afterAll = after.facts.filter((fact) => !fact.notice)
  const tombstoned = (fact: Fact) => after.tombstones.some((tomb) => tomb.id === libraryId(fact) && newerOrSame(tomb.updatedAt, fact.updatedAt))
  const heldRemoved = new Set(ctx.heldRemoved.map((fact) => `${fact.id}@${fact.updatedAt}`))
  for (const fact of custodyBefore) {
    if (exemptAll || ledger.isDead(fact) || tombstoned(fact)) continue
    if (heldRemoved.has(`${fact.id}@${fact.updatedAt}`)) continue
    // The scrub removes an id the person removed from every old copy, held snapshots included, whatever the version (3.6 privacy; judgment call in 19 as built 4d).
    // (The facts of `pre-v4` are labelled 'pre-v4', not by the key: comparing with the key made this branch dead for it.)
    if (op === 'scrub' && fact.tier === 'O' && (before.held.has(fact.where) || fact.where === 'pre-v4') && ledger.removedIds.has(libraryId(fact))) continue
    if (oldOp) {
      // An old build changes what it owns (the old record, the localStorage keys). The library is not its to change.
      if (fact.tier !== 'L') continue
      if (!covered(fact, after.facts.filter((other) => other.tier === 'L'), ledger)) violate('library-untouched-by-old-builds', `${describeFact(fact)} was in the library and is gone after ${op}`)
      continue
    }
    if (!before.authoritative && step.action.op === 'migrate' && !after.authoritative && ledger.isDead(fact)) continue
    if (!covered(fact, afterAll, ledger)) violate('no-memoir-lost', `${describeFact(fact)} is held nowhere after ${op} (${JSON.stringify(step.outcome ?? step.threw ?? (step.crashed ? 'crashed' : null)).slice(0, 200)}); afterwards held=${JSON.stringify([...after.held])} notices=${JSON.stringify(after.notices.map((notice) => `${notice.kind}:${'state' in notice ? notice.state : ''}`))} keys=${JSON.stringify([...new Set(after.facts.map((other) => other.where))])} local=${JSON.stringify(after.localKeys)} imports=${JSON.stringify(after.imports)?.slice(0, 400)}`)
  }
  const junkBefore = before.junk.filter((junk) => (before.authoritative ? true : junk.tier === 'O'))
  for (const junk of junkBefore) {
    if (exemptAll) continue
    if (oldOp && junk.tier !== 'L') continue
    if (junk.id && (ledger.removedIds.has(junk.id) || after.tombstones.some((tomb) => tomb.id === junk.id))) continue
    // A copy of a memoir the person removed, kept in salvage (a duplicate id's other version): the scrub removes it with the memoir.
    const readable = isRecord(junk.raw) ? factOf('O', '', junk.raw) : null
    if (readable && ledger.isDead(readable)) continue
    if (!coveredJunk(junk, after.junk)) violate('unreadable-kept', `${junk.where} value ${junk.key.slice(0, 120)} is in neither salvage nor an old key after ${op}`)
  }
}

function checkResurrection(world: World, before: Snapshot, after: Snapshot): void {
  for (const fact of after.facts) {
    if (fact.tier !== 'L') continue
    // Something that was in the library before the step and is there after it did not come back: a renamed twin of a removed memoir has its content.
    if (!world.ledger.removedIds.has(fact.id) && before.facts.some((other) => other.tier === 'L' && other.id === fact.id && other.key === fact.key)) continue
    if (world.ledger.isDead(fact)) violate('no-resurrection', `${describeFact(fact)} is back in the library after the person removed it`)
  }
}

/**
 * For a record the imports replaced only. `seen` as a reader of the replaced version would have it next to `like`: strings trimmed
 * (parseMemoir does), and nested keys `like` lacks left out. A newer version's own nested unknown keys are not carried by the imports' replace (3.6 promises the stored record's, and the
 * pass-through itself replaces `diagnostics` whole and does not merge lists with repeated ids): a known limit, listed in 19 as built (4d).
 * `nested` is set inside `assets`, `sections` and `musicTrack`, whose entries the pass-through merges key by key: a key this build does not
 * know that both versions have keeps the stored record's value (`mergeObject`: "Keys this build does not know are kept from the raw object"),
 * so the newer version's value for it is not expected to survive either (the sweep after 5d, seeds 21830 and 22558).
 */
function normalised(seen: unknown, like: unknown, nested = false): unknown {
  if (typeof seen === 'string') return seen.trim()
  if (Array.isArray(seen)) return seen.map((entry, index) => normalised(entry, Array.isArray(like) ? like[index] : undefined, nested))
  if (isRecord(seen)) {
    const out: Dict = {}
    for (const [key, value] of Object.entries(seen)) {
      // parseMemoir repairs an orphan assetId by position (a duplicate photo id makes one): the repaired value is what was shown and is what is stored.
      if (key === 'assetId' || (isRecord(like) && !(key in like))) continue
      if (nested && isRecord(like) && !PASS_THROUGH_NESTED_KNOWN.includes(key)) continue
      out[key] = normalised(value, isRecord(like) ? like[key] : undefined, nested)
    }
    return out
  }
  return seen
}

/**
 * After the imports' replace of `stored` by `merged` (the pass-through of 3.6): an unknown key (not one of the pass-through's known nested fields) of an
 * entry of `assets`, `sections` or `musicTrack` of the stored record is still there, with its value, in the entry of the same identity
 * (same id, and for a photo the same `dataUrl`; for the music track the same kind, url and data). Lists with a repeated id, or entries that are
 * not records, are written as the edit has them (`mergeList`), so they are not asked. Returns what was lost, or null.
 */
export function lostNestedUnknown(stored: Dict, merged: Dict): string | null {
  const unknownKeys = (entry: Dict) => Object.keys(entry).filter((key) => !PASS_THROUGH_NESTED_KNOWN.includes(key))
  const checkEntry = (field: string, was: Dict, now: Dict): string | null => {
    for (const key of unknownKeys(was)) if (canon(now[key]) !== canon(was[key])) return `${field} key ${key} (${JSON.stringify(was[key])?.slice(0, 80)} became ${JSON.stringify(now[key])?.slice(0, 80)})`
    return null
  }
  const repeated = (list: Dict[]) => new Set(list.map((entry) => entry.id)).size !== list.length
  for (const field of ['assets', 'sections'] as const) {
    const was = stored[field]
    const now = merged[field]
    if (!Array.isArray(was) || !Array.isArray(now) || !was.every(isRecord) || !now.every(isRecord)) continue
    if (repeated(was as Dict[]) || repeated(now as Dict[])) continue
    for (const entry of was as Dict[]) {
      const same = (now as Dict[]).find((other) => other.id === entry.id && (field === 'sections' || other.dataUrl === entry.dataUrl))
      const lost = same ? checkEntry(`${field}[${String(entry.id)}]`, entry, same) : null
      if (lost) return lost
    }
  }
  const was = stored.musicTrack
  const now = merged.musicTrack
  if (isRecord(was) && isRecord(now) && was.kind === now.kind && was.url === now.url && was.dataUrl === now.dataUrl) {
    const lost = checkEntry('musicTrack', was, now)
    if (lost) return lost
  }
  const said = stored.voiceNote
  const says = merged.voiceNote
  if (isRecord(said) && isRecord(says) && said.dataUrl === says.dataUrl) return checkEntry('voiceNote', said, says)
  return null
}

/** The nested keys the pass-through knows (`assetFields`, `sectionFields` and `musicTrackFields` of stored-records.ts): every other nested key of these three fields is carried from the stored record. */
const PASS_THROUGH_NESTED_KNOWN = ['id', 'assetId', 'name', 'dataUrl', 'width', 'height', 'takenAt', 'caption', 'body', 'kind', 'url', 'provider', 'seconds', 'recordedAt']
const PASS_THROUGH_NESTED_FIELDS = ['assets', 'sections', 'musicTrack', 'voiceNote']

/** Strings trimmed and orphan `assetId`s left out (parseMemoir's repairs), nothing else. */
function plain(value: unknown): unknown {
  if (typeof value === 'string') return value.trim()
  if (Array.isArray(value)) return value.map(plain)
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'assetId').map(([key, entry]) => [key, plain(entry)]))
  return value
}

/**
 * Whether `value` is made of parts of `versions` (each one a value some version of the memoir had for the same field): equal to one of
 * them, or an object whose every key's value is, or a list whose every entry is (entries with an id are matched against the entries with
 * that id, the others as a whole). The imports' merge of two versions of a memoir (3.6 keeps the fields and the nested unknown keys the
 * stale build did not know) gives such a mix; an empty list or object needs a version that had one.
 */
function madeOf(value: unknown, versions: unknown[]): boolean {
  if (versions.some((version) => canon(plain(version)) === canon(plain(value)))) return true
  if (Array.isArray(value)) {
    if (!versions.some((version) => Array.isArray(version))) return false
    const pool = versions.flatMap((version) => (Array.isArray(version) ? version : []))
    return value.every((entry) => {
      const id = isRecord(entry) && typeof entry.id === 'string' ? entry.id : null
      return id === null ? madeOf(entry, pool) : madeOf(entry, pool.filter((other) => isRecord(other) && other.id === id))
    })
  }
  if (isRecord(value)) {
    if (!versions.some((version) => isRecord(version))) return false
    // (An orphan `assetId` is repaired by position by parseMemoir: whatever it is now, it is not a value that must come from a version.)
    return Object.entries(value).every(([key, entry]) => key === 'assetId' || madeOf(entry, versions.flatMap((version) => (isRecord(version) && key in version ? [version[key]] : []))))
  }
  return false
}

function checkPhantoms(world: World, after: Snapshot): void {
  for (const fact of after.facts) {
    if (fact.tier !== 'L' || world.ledger.seenKeys.has(fact.key)) continue
    const sameId = [...world.ledger.raws].filter(([pair]) => pair.startsWith(`${fact.id}@`)).flatMap(([, raws]) => raws)
    // Only a record the imports replaced is a mix of versions (3.6: the fields and nested keys of the library's record that the stale
    // build did not know are kept, and its strings are trimmed); every other record is some version, byte for byte.
    const mix = world.ledger.isReplaced(fact)
    for (const [field, value] of Object.entries(fact.raw)) {
      if (field === '_w') continue
      const versions = sameId.filter((raw) => field in raw).map((raw) => raw[field])
      const fine = mix ? madeOf(value, versions) : versions.some((version) => canon(version) === canon(value))
      if (!fine) violate('nothing-from-nowhere', `${describeFact(fact)} has the field ${field} (${JSON.stringify(value)?.slice(0, 200)}), which no old build wrote and the person did not save${mix ? ' (not as a mix of versions either)' : ''}; the versions seen had ${JSON.stringify(versions)?.slice(0, 600)}`)
    }
  }
}

function checkFields(world: World, before: Snapshot, after: Snapshot, step: StepInfo): void {
  const ledger = world.ledger
  for (const fact of after.facts) {
    if (fact.tier !== 'L') continue
    const candidates = ledger.raws.get(ledger.pair(fact.id, fact.updatedAt))
    if (!candidates?.length) continue
    // Exactly, but for a record the imports replaced (what 3.6's replace does to a newer version's nested keys and strings).
    const lenient = ledger.isReplaced(fact)
    const complete = candidates.some((raw) => Object.entries(raw).every(([key, value]) => key === '_w' || sameValue(fact.raw[key], value) || (lenient && canon(normalised(value, fact.raw[key], PASS_THROUGH_NESTED_FIELDS.includes(key))) === canon(normalised(fact.raw[key], value, PASS_THROUGH_NESTED_FIELDS.includes(key))))))
    if (!complete) violate('no-field-stripped', `${describeFact(fact)} lacks something of what was written: ${candidates.map((raw) => Object.keys(raw).filter((key) => key !== '_w' && !sameValue(fact.raw[key], raw[key])).join(',')).join(' | ')}`)
    // What the lenient comparison lets go of, `normalised` takes from the newer version; the stored record's own nested unknown keys must still be there.
    if (lenient) {
      const was = before.facts.find((other) => other.tier === 'L' && other.id === fact.id && canon(other.raw) !== canon(fact.raw))
      const lost = was ? lostNestedUnknown(was.raw, fact.raw) : null
      if (lost) violate('no-field-stripped', `${describeFact(fact)} replaced the stored version ${was?.updatedAt} and lost its ${lost}: the pass-through keeps the stored record's unknown nested keys`)
    }
  }
  // A key that goes away between two library versions of one memoir did so by a writer's stamp or the step 1 field set.
  if (!before.authoritative) return
  const previous = new Map(before.facts.filter((fact) => fact.tier === 'L').map((fact) => [fact.id, fact]))
  for (const fact of after.facts) {
    if (fact.tier !== 'L') continue
    const was = previous.get(fact.id)
    if (!was || canon(was.raw) === canon(fact.raw)) continue
    for (const key of Object.keys(was.raw)) {
      if (key === '_w' || key in fact.raw) continue
      // A memoir whose seal day has come is written plain when it is saved: the day moves to `capsuleOpenedOn` (3.10).
      const opened = key === 'sealedUntil' && typeof was.raw.sealedUntil === 'string' && was.raw.sealedUntil <= TODAY && 'capsuleOpenedOn' in fact.raw
      if (opened) continue
      if (step.action.op === 'newSave') violate('no-field-stripped', `${fact.id} lost ${key} in a save of the library`)
      // A restore's replacement is the file's memoir as it is: the fields of the memoir it replaced are not carried over. Only the memoirs it replaced.
      if (step.action.op === 'newRestore' && ledger.restoreReplaced.has(fact.id)) continue
      const writers = ledger.raws.get(ledger.pair(fact.id, fact.updatedAt)) ?? []
      const allowed = writers.some((raw) => {
        const stamp = raw._w
        return isRecord(stamp) && Array.isArray(stamp.fields) ? stamp.fields.includes(key) : STEP1_FIELDS.includes(key)
      })
      if (!allowed) violate('no-field-stripped', `${fact.id} lost ${key} when it went from ${was.updatedAt} to ${fact.updatedAt}, and no writer's stamp or step 1 field allows it`)
    }
  }
}

async function oldReaders(world: World): Promise<Record<Build, string[]>> {
  world.noIdbWindow = false
  world.installWindow()
  const read = async (fn: () => Promise<Memoir[]>) => (await fn()).map((memoir) => memoir.id).sort()
  return {
    p1a: await (async () => { const report = await readArchiveWithReport({ strict: true }); return report.memoirs.map((memoir) => memoir.id).sort() })(),
    step2: await read(() => step2.readArchive()),
    step1: await read(() => step1.readArchive()),
  }
}

/** After a sentinel, every old build reads exactly the notice memoir (3.7). Reads are not writes for the new layout, but step 1 may fold localStorage in. */
async function checkOldBuildsRead(world: World, snap: Snapshot): Promise<void> {
  if (!snap.liveIsSentinel || snap.localKeys.length > 0 || snap.pending || world.browser.localStorage.getItem(OLD_LAYOUT.pendingClearKey) !== null) return
  const reads = await oldReaders(world)
  for (const build of ['p1a', 'step2', 'step1'] as const) {
    if (JSON.stringify(reads[build]) !== JSON.stringify([NOTICE_MEMOIR_ID])) violate('old-builds-read-notice', `${build} reads ${JSON.stringify(reads[build])} from a sentinel (live record keys ${Object.keys(snap.live as object).join(',')}, memoirs ${JSON.stringify(((snap.live as Dict).memoirs as Dict[]).map((m) => [m.id, Object.keys(m).length, (m.assets as unknown[])?.length, (m.sections as unknown[])?.length]))}, local ${JSON.stringify([...world.browser.localStorage.data.keys()])})`)
  }
}

/** The library database as one string, without the lease (its token counts runs, not data), for "an old build never writes it". */
function libraryBytes(world: World): string {
  const fake = world.browser.idb
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME)) return ''
  const db = fake.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME)
  if (!db) return ''
  return JSON.stringify(db.stores.map((store) => ({ name: store.name, records: (store.name === STORE_META ? store.records.filter(({ key }) => key !== 'lease') : store.records).map((record) => [canon(record.key), canon(record.value)]) })))
}

function libraryDifference(before: string, after: string): string {
  if (before === '' || after === '') return before === after ? 'none' : before === '' ? 'the database was created' : 'the database is gone'
  const left = JSON.parse(before) as Array<{ name: string; records: Array<[string, string]> }>
  const right = JSON.parse(after) as Array<{ name: string; records: Array<[string, string]> }>
  const out: string[] = []
  for (const store of right) {
    const was = new Map((left.find((candidate) => candidate.name === store.name)?.records ?? []))
    const now = new Map(store.records)
    for (const [key, value] of now) if (was.get(key) !== value) out.push(`${store.name}/${key} ${was.has(key) ? 'changed' : 'added'}: ${value.slice(0, 160)}`)
    for (const key of was.keys()) if (!now.has(key)) out.push(`${store.name}/${key} removed`)
  }
  return out.slice(0, 6).join('; ')
}

function checkNothingLeft(world: World, after: Snapshot): void {
  const fake = world.browser.idb
  if (!fake.databaseNames().includes(LIBRARY_DB_NAME)) return
  const library = fake.snapshot().databases.find(({ name }) => name === LIBRARY_DB_NAME)
  for (const store of library?.stores ?? []) {
    if (store.name === STORE_META) continue
    if (store.records.length) violate('nothing-left-after-delete-all', `${store.name} holds ${store.records.length} record(s) after Delete all`)
  }
  const meta = fake.view(LIBRARY_DB_NAME, STORE_META)
  for (const key of ['salvage-index', 'restored-copies', 'scrub', 'notices', 'clear-intent']) {
    const value = meta.get(key)
    if (value !== undefined && !(Array.isArray(value) && value.length === 0)) violate('nothing-left-after-delete-all', `meta['${key}'] survived: ${JSON.stringify(value).slice(0, 120)}`)
  }
  const stats = after.meta?.stats
  if (stats && (stats.memoirs || stats.photoBytes || stats.audioBytes || stats.textBytes)) violate('nothing-left-after-delete-all', `stats not reset: ${JSON.stringify(stats)}`)
  if (after.imports && (after.imports.held.length || after.imports.scrub.length || Object.keys(after.imports.source).length || after.imports.preV4 !== 'none')) violate('nothing-left-after-delete-all', `imports not empty: ${JSON.stringify(after.imports).slice(0, 200)}`)
  if (names(fake).includes(CLIENT)) {
    const keys = fake.view(CLIENT, ARCHIVE).keys().map(String)
    const allowed: string[] = after.authoritative ? [LIVE] : []
    const extra = keys.filter((key) => !allowed.includes(key) && key !== 'memoir.archive.pending-clear')
    if (extra.length) violate('nothing-left-after-delete-all', `memoir.client still holds ${extra.join(', ')}`)
    if (after.authoritative && !isSentinel(fake.view(CLIENT, ARCHIVE).get(LIVE))) violate('nothing-left-after-delete-all', 'the live record is not a fresh sentinel')
  }
  for (const key of [LS_V2, LS_V1, LS_CORRUPT]) if (world.browser.localStorage.getItem(key) !== null) violate('nothing-left-after-delete-all', `localStorage ${key} survived`)
  if (after.facts.length) violate('nothing-left-after-delete-all', `facts left: ${after.facts.map(describeFact).join(', ')}`)
  if (after.junk.length) violate('nothing-left-after-delete-all', `unreadable values left: ${after.junk.map((junk) => junk.where).join(', ')}`)
}

function names(fake: FakeIdb): string[] {
  return fake.databaseNames()
}

/** The exact comparison of 5.3: what the old loader shows against what the new one shows, raw against raw. */
async function checkOracle(world: World, outcome: Extract<MigrationOutcome, { result: 'committed' }>, sourceHadExtras: boolean, source: unknown): Promise<void> {
  if (outcome.sourceKind !== 'live' || sourceHadExtras) return
  // The record the migration read: the live record as it was when the step began (a `pre-v4` of an earlier lineage may exist beside it).
  const oldValue = source
  if (oldValue === undefined) return
  const oracle = parseArchiveReport(oldValue)
  const records = storedRecords(oldValue) ?? []
  const { items } = splitStoredRecords(records)
  const keeper = new Map<string, Dict>()
  for (const item of items) if (!keeper.has(item.memoir.id) && item.memoir.id !== NOTICE_MEMOIR_ID) keeper.set(item.memoir.id, unwrapStoredRecord(item.raw) as Dict)
  const snap = await snapshotOf(world.browser)
  const lib = new Map(snap.facts.filter((fact) => fact.tier === 'L').map((fact) => [fact.id, fact]))
  const renamed = (snap.imports?.renamed ?? []).filter((entry) => entry.newId !== null).map((entry) => entry.newId as string)
  for (const [id, raw] of keeper) {
    const fact = lib.get(id)
    if (!fact) violate('oracle', `the old loader shows ${id} and the library does not`)
    if (!sameRaw(fact.raw, raw)) violate('oracle', `${id} differs, raw against raw`)
  }
  for (const id of lib.keys()) {
    if (!keeper.has(id) && !renamed.includes(id)) violate('oracle', `the library holds ${id}, which the old loader does not show`)
  }
  const shown = oracle.memoirs.filter((memoir) => memoir.id !== NOTICE_MEMOIR_ID).length
  if (lib.size !== keeper.size + renamed.length) violate('oracle', `the library holds ${lib.size} memoirs, the old loader shows ${keeper.size} ids (${shown} records) and ${renamed.length} were renamed`)
  if (outcome.copied !== lib.size) violate('counts', `the migration says it copied ${outcome.copied}, the library holds ${lib.size}`)
  if (outcome.stats.memoirs !== lib.size) violate('counts', `the migration's stats say ${outcome.stats.memoirs} memoirs, the library holds ${lib.size}`)
  if (outcome.renamed !== renamed.length) violate('counts', `the migration says ${outcome.renamed} renamed, imports.renamed lists ${renamed.length}`)
}

// ---------------------------------------------------------------------------------------------------
// One step

function register(world: World, snap: Snapshot): void {
  for (const entry of snap.imports?.renamed ?? []) {
    if (entry.newId !== null) world.ledger.renamed.set(entry.newId, entry.oldId)
    else world.ledger.twins.add(entry.oldId)
  }
  for (const fact of snap.seen) world.ledger.see(fact, fact.tier === 'O')
  for (const fact of snap.facts) if (fact.tier === 'L') world.ledger.know(fact)
}

/**
 * Notes the library records this step wrote by the imports' replace path (3.6: a newer version of an id the library has, merged with
 * the library's record). Only those may differ from what was written in the accepted ways (see `normalised`); a record that was added,
 * migrated or saved is compared exactly. The evidence is the product's own: `onReplace` (a test-only hook of `createLibraryImports`) names
 * the versions the imports replaced with in the step, and a record counts when it holds one of those and the step changed it (a replace whose
 * commit was cut leaves the older record, which does not).
 */
function markReplaced(world: World, before: Snapshot, after: Snapshot): void {
  if (world.replacedIds.size === 0) return
  const was = new Map(before.facts.filter((fact) => fact.tier === 'L').map((fact) => [fact.id, fact]))
  for (const fact of after.facts) {
    if (fact.tier !== 'L' || !world.replacedIds.has(`${fact.id}@${atMs(fact.updatedAt)}`)) continue
    const earlier = was.get(fact.id)
    if (!earlier || canon(earlier.raw) !== canon(fact.raw)) world.ledger.replaced.add(canon(fact.raw))
  }
}

async function stepChecks(world: World, action: Action, info: StepInfo, before: Snapshot, after: Snapshot, extra: { libraryBefore: string; sourceHadExtras: boolean }): Promise<void> {
  const ledger = world.ledger
  const op = action.op
  const oldOp = op === 'oldSave' || op === 'oldLoad' || op === 'oldDeleteAll'
  // What the person asked to remove, as far as the state shows it.
  const deleteAllStarted = before.pending || after.pending || before.meta?.clearedAt !== after.meta?.clearedAt
  if (deleteAllStarted || (op === 'newDeleteAll' && after.pending)) {
    for (const fact of before.facts) ledger.know(fact)
    ledger.killAll()
  }
  for (const tomb of after.tombstones) ledger.killId(tomb.id, tomb.updatedAt)
  // An answer of Add brings the held memoirs back on purpose.
  const heldBefore = before.facts.filter((fact) => fact.tier === 'O' && before.held.has(fact.where))
  if (op === 'answerHeld' && action.answer === 'add') for (const fact of heldBefore) {
    ledger.revive(fact)
    // An edited notice memoir comes back under the id its copy has in the library. One the person removed one at a time stays removed (its tombstone).
    const id = libraryId(fact)
    if (id !== fact.id && !before.tombstones.some((tomb) => tomb.id === id)) ledger.revive({ ...fact, id })
  }
  // A stale tab writing to the old layout while that layout is the library is the person's own write.
  if (oldOp && !before.authoritative) for (const fact of after.facts) if (fact.tier === 'O') ledger.revive(fact)
  const heldRemoved = op === 'answerHeld' && action.answer === 'remove' ? heldBefore : []
  // Old builds are not the library's writers.
  if (oldOp && libraryBytes(world) !== extra.libraryBefore) violate('library-untouched-by-old-builds', `${op} changed memoir.library: ${libraryDifference(extra.libraryBefore, libraryBytes(world))}`)
  const ctx: Context = { world, before, after, step: info, heldRemoved, deleteAllStarted }
  markReplaced(world, before, after)
  register(world, after)
  // A write that lands while a Delete all is pending is swept by the replay (3.11: writes wait for the replay; an old build cannot wait).
  if (oldOp && (before.pending || after.pending)) ledger.killAll()
  checkCustody(ctx)
  checkResurrection(world, before, after)
  checkPhantoms(world, after)
  checkFields(world, before, after, info)
  checkWhole(world, after)
  if (op === 'newDeleteAll' && !info.crashed && !info.threw && !after.pending) checkNothingLeft(world, after)
  if (!after.authoritative && !before.authoritative && !deleteAllStarted && ['migrate', 'imports', 'scrub', 'open', 'answerHeld', 'answerRemoved', 'answerOldDeleteAll', 'relaunch'].includes(op) && before.localKeys.length === 0 && !after.pending && !before.pending) {
    if (canon(before.live) !== canon(after.live)) violate('old-record-untouched', `the old live record changed during ${op} while the library is not authoritative: ${JSON.stringify(before.live)?.slice(0, 400)} -> ${JSON.stringify(after.live)?.slice(0, 400)}; localKeys ${JSON.stringify(before.localKeys)}/${JSON.stringify(after.localKeys)}`)
  }
  await checkSealed(world, after)
  await checkOldBuildsRead(world, after)
  if (info.outcome && isRecord(info.outcome) && info.outcome.result === 'committed') {
    await checkOracle(world, info.outcome as Extract<MigrationOutcome, { result: 'committed' }>, extra.sourceHadExtras, before.live)
  }
}

function describeAction(action: Action, info?: StepInfo): string {
  const { op, ...rest } = action
  const detail = Object.entries(rest).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(' ')
  const result = info ? ` -> ${info.crashed ? 'CRASHED' : info.threw ? `threw ${info.threw}` : JSON.stringify(info.outcome ?? null)?.slice(0, 160)}` : ''
  return `${op}${detail ? ` ${detail}` : ''}${result}`
}

// ---------------------------------------------------------------------------------------------------
// Steps, settling and the end of a run

/** One action with every check around it. */
function countEvents(world: World, action: Action, info: StepInfo): void {
  const events = world.stats.events
  const count = (name: string, by = 1) => {
    if (by > 0) events[name] = (events[name] ?? 0) + by
  }
  const outcome = isRecord(info.outcome) ? info.outcome : null
  if (action.op === 'migrate' && outcome?.result === 'committed') count(`migrate:${String(outcome.origin)}:${String(outcome.sourceKind)}`)
  if (action.op === 'migrate' && outcome?.result === 'committed' && typeof outcome.renamed === 'number') count('migrate:renamed', outcome.renamed)
  if (action.op === 'imports' && outcome?.result === 'done' && isRecord(outcome.totals)) {
    for (const [name, value] of Object.entries(outcome.totals)) if (typeof value === 'number') count(`imports:${name}`, value)
    if (outcome.retire !== 'already') count(`imports:retire-${String(outcome.retire)}`)
  }
  if (action.op === 'scrub' && outcome?.result === 'done') {
    if (outcome.preV4 === true) count('scrub:pre-v4')
    if (typeof outcome.held === 'number') count('scrub:held', outcome.held)
    if (typeof outcome.salvage === 'number') count('scrub:salvage', outcome.salvage)
  }
  if (action.op.startsWith('answer') && outcome?.result === 'done') count(`${action.op}:${String((action as { answer?: unknown }).answer)}`)
  if (action.op === 'newDeleteAll' && !info.crashed && !info.threw) count('newDeleteAll')
  if (action.op === 'oldDeleteAll') count('oldDeleteAll')
  if (info.crashed) count(`crash:${action.op}`)
}

async function runStep(world: World, action: Action, label: string): Promise<StepInfo> {
  const before = await snapshotOf(world.browser)
  world.last = before
  const hadExtras = before.facts.some((fact) => fact.where === 'pre-v4' || fact.where.startsWith(INBOX)) || before.localKeys.length > 0 || !!before.imports
  const libraryBefore = libraryBytes(world)
  world.replacedIds.clear()
  const info = await perform(world, action)
  world.stats.steps += 1
  const after = await snapshotOf(world.browser)
  world.log(`${label} ${describeAction(action, info)}   [${after.pending ? 'clear-pending ' : ''}${after.authoritative ? 'authoritative' : 'old layout'}, ${after.facts.filter((fact) => fact.tier === 'L').length} in library]`)
  try {
    await stepChecks(world, action, info, before, after, { libraryBefore, sourceHadExtras: hadExtras })
  } catch (error) {
    if (error instanceof FuzzViolation) world.log(`   !! ${error.message.split('\n')[0]}`)
    throw error
  }
  if (info.outcome && isRecord(info.outcome) && info.outcome.result === 'blocked') world.stats.blocked += 1
  countEvents(world, action, info)
  world.last = after
  return info
}

/**
 * Finishes everything that is pending, as the next launches would: the quota is lifted, a Delete all that was cut is replayed,
 * the migration is retried until it commits, the imports run, and the person answers each notice by the scenario's plan. Every
 * step is checked like any other.
 */
async function settle(world: World): Promise<void> {
  const fake = world.browser.idb
  fake.quotaBytes = null
  fake.quotaFull = false
  fake.failOpen = false
  if (fake.crashed) fake.restart()
  world.noIdbWindow = false
  world.installWindow()
  world.log('-- settle')
  const step = (action: Action) => runStep(world, { ...action }, '  ~')
  await step({ op: 'tick', minutes: 40 * 24 * 60 })
  world.newPage()
  for (let round = 0; round < 6 && !(await snapshotOf(world.browser)).authoritative; round += 1) {
    await step({ op: 'open' })
    const info = await step({ op: 'migrate', retry: true })
    const outcome = info.outcome as { result?: string; reason?: string } | undefined
    if (outcome?.result === 'skipped' && outcome.reason === 'old-clear-pending') {
      // An older build replays its Delete all the next time it reads.
      await step({ op: 'oldLoad', build: 'p1a', tab: 3 })
    }
    await step({ op: 'tick', minutes: 24 * 60 })
  }
  if (!(await snapshotOf(world.browser)).authoritative) {
    const status = await world.page.migration.status()
    violate('settle-converges', `the library is not authoritative after settling: ${JSON.stringify(status).slice(0, 300)}`)
  }
  // Every launch runs migrate: once the library is authoritative it also clears the attempts counter a crash after the commit left behind.
  await step({ op: 'migrate', retry: false })
  await step({ op: 'open' })
  for (let round = 0; round < 3; round += 1) await step({ op: 'imports' })
  const plan = world.scenario.settle
  const open = (kind: Notice['kind']) => openNotice(world.last, kind) !== undefined
  if (open('old-delete-all') && plan.oldDeleteAll !== 'none') await step({ op: 'answerOldDeleteAll', answer: plan.oldDeleteAll })
  if (open('old-held') && plan.held !== 'none') await step({ op: 'answerHeld', answer: plan.held })
  if (open('old-removed') && plan.removed !== 'none') await step({ op: 'answerRemoved', answer: plan.removed })
  await step({ op: 'imports' })
  await step({ op: 'scrub' })
  await step({ op: 'imports' })
}

function everything(world: World): string {
  const idb = world.browser.idb.snapshot()
  for (const db of idb.databases) {
    if (db.name !== LIBRARY_DB_NAME) continue
    for (const store of db.stores) if (store.name === STORE_META) store.records = store.records.filter(({ key }) => key !== 'lease')
  }
  return canon({ idb, local: [...world.browser.localStorage.data.entries()] })
}

/** Where two `everything` strings differ, as `db/store/key`: a few entries with the start of each value. */
function stateDifference(before: string, after: string): string {
  type State = { idb: { databases: Array<{ name: string; stores: Array<{ name: string; records: Array<{ key: unknown; value: unknown }> }> }> }; local: Array<[string, string]> }
  const flatten = (text: string): Map<string, string> => {
    const state = JSON.parse(text) as State
    const out = new Map<string, string>()
    for (const db of state.idb.databases) for (const store of db.stores) for (const record of store.records) out.set(`${db.name}/${store.name}/${JSON.stringify(record.key)}`, JSON.stringify(record.value))
    for (const [key, value] of state.local) out.set(`localStorage/${key}`, value)
    return out
  }
  const left = flatten(before)
  const right = flatten(after)
  const out: string[] = []
  for (const [key, value] of right) if (left.get(key) !== value) out.push(`${key} ${left.has(key) ? 'changed to' : 'added'} ${value.slice(0, 200)}${left.has(key) ? ` (was ${(left.get(key) as string).slice(0, 200)})` : ''}`)
  for (const key of left.keys()) if (!right.has(key)) out.push(`${key} removed`)
  return out.slice(0, 4).join('; ')
}

async function finalChecks(world: World, after: Snapshot): Promise<void> {
  const ledger = world.ledger
  if (after.pending) violate('settle-converges', 'a Delete all is still pending after settling')
  // The privacy of deleted memoirs: after the scrub no old copy of a removed memoir is left outside a held snapshot.
  // A held snapshot keeps its key whole, so it may still hold a removed memoir's text; but then the id must be on the scrub's list (it is put
  // there when the copy is held, or when the memoir is removed), so that the next scrub takes it out (3.6: by id, whenever the copy was made).
  const waiting = new Set(after.imports?.scrub ?? [])
  for (const fact of after.facts) {
    if (fact.tier !== 'O' || !after.held.has(fact.where) || fact.notice) continue
    if (after.tombstones.some((tomb) => tomb.id === libraryId(fact)) && !waiting.has(libraryId(fact))) violate('scrub', `${describeFact(fact)} is in the held copy ${fact.where}, its id has a tombstone and is not on the scrub list: nothing will take it out`)
    // A removed renamed copy sits there under its old id, which is not tombstoned (the keeper has it): the copy's own id must be on the list.
    // Not when an entry that stays has the same time, or the keeper the same content: nothing tells the two apart then, and the scrub leaves both.
    for (const entry of after.imports?.renamed ?? []) {
      const copy = entry.newId
      if (copy === null || entry.oldId !== fact.id || waiting.has(copy) || !after.tombstones.some((tomb) => tomb.id === copy)) continue
      if (!ledger.isRemovedCopy(copy, fact)) continue
      const stays = after.imports?.renamed.some((other) => other.oldId === fact.id && atMs(other.updatedAt) === atMs(fact.updatedAt) && !after.tombstones.some((tomb) => tomb.id === other.newId))
      if (stays || after.facts.some((other) => other.tier === 'L' && other.id === fact.id && other.key === fact.key)) continue
      violate('scrub', `${describeFact(fact)} is in the held copy ${fact.where}, it is the removed copy ${copy} and that is not on the scrub list: nothing will take it out`)
    }
  }
  for (const fact of after.facts) {
    if (fact.tier !== 'O' || after.held.has(fact.where) || fact.where === 'live' || fact.where.startsWith(LS_V2) || fact.where.startsWith(INBOX)) continue
    if (ledger.isDead(fact) && !fact.notice) violate('scrub', `${describeFact(fact)} was removed by the person and is still in ${fact.where} after the scrub`)
  }
  for (const junk of after.junk) {
    if (junk.tier !== 'L' || !isRecord(junk.raw)) continue
    const readable = factOf('O', '', junk.raw)
    if (readable && ledger.isDead(readable)) violate('scrub', `salvage holds ${readable.id}@${readable.updatedAt}, which the person removed`)
  }
  // The lease is released at rest.
  if (world.noLocks) {
    const lease = world.browser.idb.view(LIBRARY_DB_NAME, STORE_META).get('lease') as { until: number } | undefined
    if (lease && lease.until !== 0) violate('lease-released', `the lease is still held after settling: ${JSON.stringify(lease)}`)
  }
  // Idempotence: a further run of everything changes nothing.
  const settled = everything(world)
  world.newPage()
  await world.page.clear.open()
  await world.page.migration.migrate()
  await world.page.imports.run()
  await world.page.imports.scrub()
  await world.page.imports.run()
  const again = everything(world)
  if (again !== settled) violate('idempotent', `a further run of open, migrate, imports and scrub changed the stored state: ${stateDifference(settled, again)}`)
  // Release C's content check, (b) and (b2): every readable record and unreadable value of pre-v4 is covered.
  const check = await world.page.imports.contentCheck()
  // A held `pre-v4` waits for the person's answer: what is not in the library is what the person has not been asked about yet.
  if (check.result === 'done' && !after.held.has(PRE_V4)) {
    const problems = check.problems.filter((problem) => problem.check !== 'a')
    if (problems.length) violate('content-check', `pre-v4 is not covered by the library: ${problems.map((problem) => problem.detail).join('; ').slice(0, 300)}`)
  }
}

// ---------------------------------------------------------------------------------------------------
// Run

export async function runScenario(scenario: Scenario): Promise<RunResult> {
  const world = new World(scenario)
  const { browser } = world
  try {
    seedWorld(world)
    world.installWindow()
    world.newPage()
    world.last = await snapshotOf(browser)
    register(world, world.last)
    if (scenario.seedState.phase === 'migrated') {
      const outcome = await world.page.migration.migrate()
      if (outcome.result !== 'committed') violate('seed', `the clean migration of the seed did not commit: ${JSON.stringify(outcome)}`)
      world.newPage()
      world.last = await snapshotOf(browser)
      register(world, world.last)
    }
    world.log(`seed phase=${scenario.seedState.phase} locks=${scenario.lockMode} live=${scenario.seedState.live.form}(${scenario.seedState.live.records.length})`)
    for (let index = 0; index < scenario.actions.length; index += 1) await runStep(world, scenario.actions[index], `${index + 1}.`)
    await settle(world)
    await finalChecks(world, await snapshotOf(browser))
    return { trace: world.trace, stats: world.stats }
  } catch (error) {
    if (error instanceof FuzzViolation) (error as FuzzViolation & { trace?: string[] }).trace = world.trace
    throw error
  } finally {
    world.dispose()
  }
}

// ---------------------------------------------------------------------------------------------------
// Seeds, failures and shrinking

export type SeedFailure = {
  seed: number
  lockMode: Scenario['lockMode']
  invariant: string
  detail: string
  /** The scenario that fails, after shrinking. */
  scenario: Scenario
  trace: string[]
  originalActions: number
}

async function attempt(scenario: Scenario): Promise<{ ok: true; result: RunResult } | { ok: false; error: FuzzViolation; trace: string[] }> {
  try {
    return { ok: true, result: await runScenario(scenario) }
  } catch (error) {
    if (error instanceof FuzzViolation) return { ok: false, error, trace: (error as FuzzViolation & { trace?: string[] }).trace ?? [] }
    // Anything else is a bug in the code under test (or the harness): report it as a violation with the stack.
    const wrapped = new FuzzViolation('crashed-run', `${describeError(error)}: ${String((error as Error)?.stack ?? error).slice(0, 1500)}`)
    return { ok: false, error: wrapped, trace: [] }
  }
}

/** Removes actions and then seed records, as long as the same invariant still fails. */
export async function shrinkScenario(scenario: Scenario, invariant: string, budget = 120): Promise<Scenario> {
  let best = scenario
  let runs = 0
  const stillFails = async (candidate: Scenario) => {
    runs += 1
    const result = await attempt(candidate)
    return !result.ok && result.error.invariant === invariant
  }
  let progress = true
  while (progress && runs < budget) {
    progress = false
    for (let index = best.actions.length - 1; index >= 0 && runs < budget; index -= 1) {
      const candidate = { ...best, actions: best.actions.filter((_, at) => at !== index) }
      if (await stillFails(candidate)) {
        best = candidate
        progress = true
      }
    }
    // Strip the crash and failed-commit modifiers that are not needed.
    for (let index = 0; index < best.actions.length && runs < budget; index += 1) {
      const action = best.actions[index]
      if (!action.crash && action.fail === undefined) continue
      const { crash: _c, fail: _f, ...plain } = action
      void _c
      void _f
      const candidate = { ...best, actions: best.actions.map((entry, at) => (at === index ? plain : entry)) }
      if (await stillFails(candidate)) {
        best = candidate
        progress = true
      }
    }
    const seedState = best.seedState
    const lists: Array<[string, unknown[]]> = [
      ['live', seedState.live.records],
      ['preV4', seedState.preV4?.records ?? []],
      ...seedState.inbox.map((spec, index) => [`inbox${index}`, spec.records] as [string, unknown[]]),
      ['idbCorrupt', seedState.idbCorrupt],
      ['localV2', seedState.localV2?.records ?? []],
    ]
    for (const [name, records] of lists) {
      for (let at = records.length - 1; at >= 0 && runs < budget; at -= 1) {
        const trimmed = structuredClone(seedState)
        const target = name === 'live' ? trimmed.live.records : name === 'preV4' ? trimmed.preV4!.records : name === 'idbCorrupt' ? trimmed.idbCorrupt : name === 'localV2' ? trimmed.localV2!.records : trimmed.inbox[Number(name.slice(5))].records
        target.splice(at, 1)
        const candidate = { ...best, seedState: trimmed }
        if (await stillFails(candidate)) {
          best = candidate
          progress = true
        }
      }
    }
  }
  return best
}

export async function runSeed(seed: number, lockMode: Scenario['lockMode'], genScenario: (seed: number) => Scenario, options: { shrink?: boolean } = {}): Promise<{ ok: true; result: RunResult } | { ok: false; failure: SeedFailure }> {
  const scenario = { ...genScenario(seed), lockMode }
  const first = await attempt(scenario)
  if (first.ok) return first
  const shrunk = options.shrink === false ? scenario : await shrinkScenario(scenario, first.error.invariant)
  const again = options.shrink === false ? first : await attempt(shrunk)
  const trace = again.ok ? first.trace : again.trace
  return {
    ok: false,
    failure: { seed, lockMode, invariant: first.error.invariant, detail: again.ok ? first.error.detail : again.error.detail, scenario: shrunk, trace, originalActions: scenario.actions.length },
  }
}

/** `replayFlags`: the options of the run that the seed alone does not carry (`--no-stories`, `--actions N`), so the replay line is complete. */
export function formatFailure(failure: SeedFailure, verbose = false, replayFlags = ''): string {
  const lines = [
    `FUZZ FAILURE  seed=${failure.seed}  locks=${failure.lockMode}  invariant=${failure.invariant}`,
    failure.detail,
    `replay: npm run fuzz -- --seeds 1 --start ${failure.seed} --lock ${failure.lockMode}${replayFlags ? ` ${replayFlags}` : ''}`,
    `minimal trace (${failure.scenario.actions.length} of ${failure.originalActions} actions):`,
    ...failure.trace.map((line) => `  ${line}`),
  ]
  if (verbose) lines.push('scenario:', JSON.stringify(failure.scenario, null, 1).slice(0, 20000))
  return lines.join('\n')
}
