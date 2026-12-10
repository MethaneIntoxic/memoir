// The library check of the storage-check page (docs/19-storage-that-grows.md, phase 5d): the app's own migration, lease and backup
// code, run over a scratch copy of a library of the size the person picks, on this device.
//
// It answers the "For 5d" questions of 4a, 4c and 5b: how long the migration holds the library lock on a large library (and so how
// long a save in the same tab waits), whether any stretch of a run goes longer than a lease without a transaction, and how much memory
// a backup and a restore take (`facade.backup()` and `runLibraryRestore` are the real paths).
//
// Nothing here can reach the person's library. The code under test is handed a factory that answers to `memoir.client` and
// `memoir.library` with `memoir.storage-check.client` and `memoir.storage-check.library` (scratch-env.ts), a localStorage that lives
// in memory, and Web Locks under a scratch prefix. The old layout's own reconcile pass (`updateArchiveLockHeld`) reads the page's
// global IndexedDB and is switched off (`reconcile: null`), so the run is a little shorter than a real one by that one transaction.

import { runLibraryBackup, runLibraryRestore } from '../backup-flow.ts'
import { createLibraryFacade } from '../library-facade.ts'
import { createLibraryLease, LEASE_MS } from '../library-lease.ts'
import { createLibraryMigration } from '../library-migrate.ts'
import type { MigrationOutcome } from '../library-migrate.ts'
import { createLibraryStore, LIBRARY_LOCK_NAME, LIBRARY_META_KEY, peekLibraryMeta } from '../library-store.ts'
import { createArchiveStore, OLD_LAYOUT } from '../storage.ts'
import type { Memoir } from '../types.ts'
import { buildMemoirRows } from './memoirs.ts'
import { deleteDatabases, describeError, makeJpegDataUrl, mb, MeasureStopped, openDatabase, roundMs, transaction } from './measure-core.mjs'
import { createMemoryStorage, createRenamingFactory, createTimedLocks, shadowGlobals, ShadowError, type GlobalScope, type LockManagerLike } from './scratch-env.ts'
import { SCRATCH_CLIENT, SCRATCH_LIBRARY, type ScratchFactory } from './scratch.ts'

export type LibraryCheckEnv = {
  /** The guarded factory: scratch names only. */
  indexedDB: ScratchFactory
  /**
   * The page's `window` and `navigator`. While the check runs, `window.indexedDB`, `window.localStorage` and `navigator.locks` are
   * replaced on them by the scratch stand-ins (see `shadowGlobals`), so no code path of the library can reach the person's own.
   */
  scope: GlobalScope
  document: Document
  /** The page's `IDBKeyRange` (the library code reads a range of keys). */
  IDBKeyRange?: typeof IDBKeyRange
  /** `navigator.locks` (null where the browser has none) and `navigator.storage`. */
  locks: LockManagerLike | null | undefined
  storage: { estimate?: () => Promise<{ usage?: number; quota?: number }> } | null | undefined
  performance: Pick<Performance, 'now'>
  /** `performance.memory.usedJSHeapSize`, where the browser has it (Chrome and the WebViews built on it). Null elsewhere. */
  heap?: () => number | null
  /** A garbage collection, where the page may ask for one (`--expose-gc`). Called before the heap is read as a baseline. */
  gc?: () => void
  shouldStop?: () => boolean
  onProgress?: (text: string) => void
  /** For tests: the photo maker. Default is the browser's JPEG encoder at the app's settings. */
  makePhoto?: (seed: number) => string
  setInterval?: typeof setInterval
  clearInterval?: typeof clearInterval
}

export type LibraryCheckOptions = {
  memoirs: number
  photos: number
  /** Also run the migration without Web Locks, on the lease of 4c, to see how long it goes between renewals. */
  leasePath: boolean
  /** Photos come from a pool this size (the data URLs are copied per photo, so the library is as large as a real one). */
  poolSize?: number
}

export type RunStats = {
  ms: number
  outcome: MigrationOutcome['result'] | 'error'
  copied: number | null
  error?: string
  /** Time spent in each phase the migration reported, ms. */
  phases: Record<string, number>
  /** Transactions the run made that carry the fence (each batch, the commit...). */
  fences: number
  /** The longest time between two of them, and the time from the start to the first one. */
  longestGapMs: number
  firstFenceMs: number | null
  /** The longest time the main thread did not get a turn (a 50 ms timer that came late). */
  longestStallMs: number
  /** `usedJSHeapSize` before the run (after a collection) and the highest sample during it; null where the browser has no figure. */
  heapBeforeBytes: number | null
  heapPeakBytes: number | null
}

export type LockStats = {
  /** How long the migration held the library lock. */
  heldMs: number | null
  /** A request for the same lock made 150 ms after the start (a save of the old layout in the same tab) and how long it waited. */
  waiterQueuedAtMs: number | null
  waiterWaitedMs: number | null
}

export type BackupStats = {
  ok: boolean
  error?: string
  fileBytes: number | null
  backupMs: number | null
  restoreMs: number | null
  restoreOutcome?: string
  /** The same file restored into a library that Delete all had just emptied (every memoir is added, not merely found unchanged). */
  restoreEmptiedMs: number | null
  restoreEmptiedOutcome?: string
  restoreEmptiedError?: string
  /** `usedJSHeapSize` after the app-like launch and a collection, the highest sample during the backup, and during the restore. */
  heapLoadedBytes: number | null
  heapBackupPeakBytes: number | null
  heapRestorePeakBytes: number | null
  heapRestoreEmptiedPeakBytes: number | null
  /** Whether a heap figure could be read at all. */
  heapAvailable: boolean
}

export type LibraryCheckResult = {
  memoirs: number
  photos: number
  oldRecordBytes: number | null
  seedError?: string
  /** Why the check was not run at all (the page's globals could not be shadowed). Nothing was written. */
  refused?: string
  locks: { present: boolean; run: RunStats | null; lock: LockStats | null }
  lease: { ran: boolean; run: RunStats | null; leaseMs: number }
  backup: BackupStats | null
}

const now = (env: LibraryCheckEnv) => () => env.performance.now()

/** The memoirs of a library as the app stores them, with photos copied from a small pool (see `memoirs.ts`). */
export function buildLibrary(env: LibraryCheckEnv, options: LibraryCheckOptions): { memoirs: Memoir[]; bytes: number } {
  const pool = Array.from({ length: options.poolSize ?? 12 }, (_, seed) => (env.makePhoto ? env.makePhoto(seed + 1) : makeJpeg(env.document, seed + 1)))
  const memoirs = buildMemoirRows(options.memoirs, options.photos, pool)
  const bytes = memoirs.reduce((sum, memoir) => sum + memoir.assets.reduce((inner, asset) => inner + asset.dataUrl.length, 0), 0)
  return { memoirs, bytes }
}

function makeJpeg(document: Document, seed: number): string {
  return makeJpegDataUrl(document, seed, 20)
}

/** Puts the old layout into the scratch client database: one record holding every memoir, as a build of today writes it. */
async function seedOldLayout(indexedDB: ScratchFactory, memoirs: Memoir[]): Promise<void> {
  await deleteDatabases(indexedDB, [SCRATCH_CLIENT, SCRATCH_LIBRARY])
  const db = await openDatabase(indexedDB, SCRATCH_CLIENT, (d) => { d.createObjectStore(OLD_LAYOUT.storeName) })
  try {
    await transaction(db, OLD_LAYOUT.storeName, 'readwrite', (t) => { t.objectStore(OLD_LAYOUT.storeName).put(createArchiveStore(memoirs, new Date().toISOString()), OLD_LAYOUT.recordKey) })
  } finally {
    db.close()
  }
}

type Sampler = { stop(): { peak: number | null; longestStall: number } }

/** A 50 ms timer that notes how late it comes (the main thread's longest stall) and, where the browser has it, the highest JS heap seen. */
function startSampler(env: LibraryCheckEnv, withHeap: boolean): Sampler {
  const set = env.setInterval ?? setInterval
  const clear = env.clearInterval ?? clearInterval
  const clock = now(env)
  let last = clock()
  let longest = 0
  let peak: number | null = null
  const take = () => {
    const t = clock()
    longest = Math.max(longest, t - last - 50)
    last = t
    if (withHeap) {
      const heap = env.heap?.() ?? null
      if (heap !== null) peak = peak === null ? heap : Math.max(peak, heap)
    }
  }
  const timer = set(take, 50)
  return {
    stop() {
      clear(timer)
      take()
      return { peak, longestStall: Math.max(0, roundMs(longest)) }
    },
  }
}

type RunKind = 'locks' | 'lease'

async function runMigration(env: LibraryCheckEnv, kind: RunKind, label: string): Promise<{ run: RunStats; lock: LockStats | null; store: ReturnType<typeof createLibraryStore>; timed: ReturnType<typeof createTimedLocks> }> {
  const clock = now(env)
  const mapped = createRenamingFactory(env.indexedDB)
  const store = createLibraryStore({ indexedDB: mapped })
  const timed = kind === 'locks' ? createTimedLocks(env.locks, clock) : null
  const fenceTimes: number[] = []
  const phaseStarts: Array<{ phase: string; at: number }> = []
  const startedAt = clock()
  const lease = kind === 'lease' ? createLibraryLease({ store }) : null
  const wrapped = lease
    ? { ...lease, fence: (tx: IDBTransaction, step?: string) => { fenceTimes.push(clock()); return lease.fence(tx, step) }, run: lease.run.bind(lease), held: lease.held.bind(lease) }
    : null
  const migration = createLibraryMigration({
    store,
    indexedDB: mapped,
    ...(env.IDBKeyRange ? { IDBKeyRange: env.IDBKeyRange } : {}),
    localStorage: createMemoryStorage(),
    ...(timed ? { locks: timed.locks } : { locks: null }),
    ...(wrapped ? { lease: wrapped } : {}),
    ...(timed ? { fence: () => { fenceTimes.push(clock()) } } : {}),
    estimate: typeof env.storage?.estimate === 'function' ? () => env.storage!.estimate!() : null,
    reconcile: null,
    build: 'storage-check',
    onProgress: ({ phase, copied, total }) => {
      if (phaseStarts[phaseStarts.length - 1]?.phase !== phase) phaseStarts.push({ phase, at: clock() })
      env.onProgress?.(`${label}: ${phase} ${copied}/${total}`)
    },
  })
  for (let i = 0; i < 2 && env.gc; i += 1) { env.gc(); await new Promise((resolve) => setTimeout(resolve, 20)) }
  const heapBeforeBytes = env.heap?.() ?? null
  const sampler = startSampler(env, true)
  // A save of the old layout in this tab queues on the same lock: ask for it a moment into the run and see how long it waits.
  let waiter: Promise<unknown> | null = null
  const waiterTimer = timed ? setTimeout(() => { waiter = timed.locks.request(LIBRARY_LOCK_NAME, {}, () => 'a save') }, 150) : null
  let outcome: MigrationOutcome | null = null
  let error: string | undefined
  try {
    outcome = await migration.migrate()
  } catch (caught) {
    error = describeError(caught)
  }
  const endedAt = clock()
  if (waiterTimer) clearTimeout(waiterTimer)
  if (waiter) { try { await waiter } catch { /* the wait is what is measured */ } }
  const stall = sampler.stop()
  const phases: Record<string, number> = {}
  // The run reports a phase when it begins; what came before the first report is the open, the gates and the read of the old record.
  phases['start (open, gates, read of the old record)'] = roundMs((phaseStarts[0]?.at ?? endedAt) - startedAt)
  phaseStarts.forEach((entry, index) => { phases[entry.phase] = roundMs((phaseStarts[index + 1]?.at ?? endedAt) - entry.at) })
  const gaps = fenceTimes.slice(1).map((t, index) => t - fenceTimes[index])
  const run: RunStats = {
    ms: roundMs(endedAt - startedAt),
    outcome: outcome ? outcome.result : 'error',
    copied: outcome && outcome.result === 'committed' ? outcome.copied : null,
    ...(error ? { error } : {}),
    phases,
    fences: fenceTimes.length,
    longestGapMs: gaps.length > 0 ? roundMs(Math.max(...gaps)) : 0,
    firstFenceMs: fenceTimes.length > 0 ? roundMs(fenceTimes[0] - startedAt) : null,
    longestStallMs: stall.longestStall,
    heapBeforeBytes,
    heapPeakBytes: stall.peak,
  }
  let lock: LockStats | null = null
  if (timed) {
    const main = timed.events.find((event) => event.queuedAt <= startedAt + 5) ?? timed.events[0]
    const second = timed.events.find((event) => event !== main)
    lock = {
      heldMs: main?.grantedAt != null && main.releasedAt != null ? roundMs(main.releasedAt - main.grantedAt) : null,
      waiterQueuedAtMs: second ? roundMs(second.queuedAt - startedAt) : null,
      waiterWaitedMs: second?.grantedAt != null ? roundMs(second.grantedAt - second.queuedAt) : null,
    }
  }
  return { run, lock, store, timed }
}

/** The facade over the scratch library, as the app builds it after a launch. Every global it could fall back to is shadowed (see runLibraryCheck). */
function makeFacade(env: LibraryCheckEnv, store: ReturnType<typeof createLibraryStore>, timed: ReturnType<typeof createTimedLocks>) {
  return createLibraryFacade({
    migrate: false,
    store,
    indexedDB: createRenamingFactory(env.indexedDB),
    ...(env.IDBKeyRange ? { IDBKeyRange: env.IDBKeyRange } : {}),
    localStorage: createMemoryStorage(),
    locks: timed ? timed.locks : null,
    estimate: null,
  })
}

/** Backup and restore through the facade, over the scratch library the migration just made. */
async function runBackup(env: LibraryCheckEnv, store: ReturnType<typeof createLibraryStore>, timed: ReturnType<typeof createTimedLocks>): Promise<BackupStats> {
  const clock = now(env)
  const heapAvailable = (env.heap?.() ?? null) !== null
  const stats: BackupStats = {
    ok: false, fileBytes: null, backupMs: null, restoreMs: null, restoreEmptiedMs: null,
    heapLoadedBytes: null, heapBackupPeakBytes: null, heapRestorePeakBytes: null, heapRestoreEmptiedPeakBytes: null, heapAvailable,
  }
  const facade = makeFacade(env, store, timed)
  let content: Uint8Array | null = null
  try {
    env.onProgress?.('backup: opening the library as the app does')
    // What the app holds after its launch: the library read whole (until phase 8a). It stays referenced for the whole check.
    const launched = await facade.start()
    // The check is about the new layout. If the facade did not take the scratch library as `memoir.library` (its look at it failed or
    // timed out), it is on the old layout, and a backup or a restore there would be a measurement of something else. Stop here.
    const mode = facade.state().mode
    if (mode !== 'v4') {
      stats.error = `the facade did not open the scratch library as the new layout (mode ${mode}); the backup and restore were not run`
      return stats
    }
    // A baseline that is not a figure that a collection has not yet cleaned up: collect twice, with a turn between.
    for (let i = 0; i < 2 && env.gc; i += 1) { env.gc(); await new Promise((resolve) => setTimeout(resolve, 20)) }
    stats.heapLoadedBytes = env.heap?.() ?? null
    env.onProgress?.('backup: building the file')
    const backupSampler = startSampler(env, true)
    const t0 = clock()
    const outcome = await runLibraryBackup({
      source: () => facade.backup(),
      deliver: async (_name, bytes) => { content = bytes; return 'download' },
      recordBackup: () => null,
    })
    stats.backupMs = roundMs(clock() - t0)
    stats.heapBackupPeakBytes = backupSampler.stop().peak
    if (!outcome.ok || content === null) {
      stats.error = outcome.ok ? 'no file was made' : outcome.error
      return stats
    }
    const file = content as Uint8Array
    stats.fileBytes = file.length
    // Each restore starts from a collected heap, so the second is not measured on top of the garbage of the first.
    const collect = async () => { for (let i = 0; i < 2 && env.gc; i += 1) { env.gc(); await new Promise((resolve) => setTimeout(resolve, 20)) } }
    const restoreOnce = (): Promise<Awaited<ReturnType<typeof runLibraryRestore>>> =>
      runLibraryRestore({ file: new Blob([file as BlobPart]), restore: (incoming, legacy, signal) => facade.restore(incoming, legacy, signal) })
    // First into the library that holds every memoir already: the merge finds each one unchanged and writes nothing.
    env.onProgress?.('restore: reading the file back into the library that has it')
    await collect()
    const restoreSampler = startSampler(env, true)
    const t1 = clock()
    const restored = await restoreOnce()
    stats.restoreMs = roundMs(clock() - t1)
    stats.heapRestorePeakBytes = restoreSampler.stop().peak
    stats.restoreOutcome = restored.ok ? `ok: ${restored.added} added, ${restored.updated} updated, ${restored.unchanged} unchanged` : `not ok: ${restored.error}`
    stats.ok = restored.ok
    // Then into an emptied library (Delete all, then the file): every memoir is written, which is what a person restoring a backup after
    // a lost library does, and what costs the most.
    if (restored.ok) {
      try {
        // Delete all is the one write of this check that is not on a library the check just built: do it only after a fresh look says the
        // scratch library is the new layout, authoritative, and the facade is on it.
        env.onProgress?.('restore: looking at the scratch library again before it is emptied')
        const look = await peekLibraryMeta(createRenamingFactory(env.indexedDB), [LIBRARY_META_KEY], { trustListing: false })
        const meta = look.state === 'present' ? look.values[LIBRARY_META_KEY] : null
        const authoritative = typeof meta === 'object' && meta !== null && (meta as { authoritative?: unknown }).authoritative === true
        if (!authoritative || facade.state().mode !== 'v4') {
          stats.restoreEmptiedError = `not run: a fresh look at the scratch library found it ${authoritative ? 'authoritative' : `not authoritative (${look.state})`} and the facade in mode ${facade.state().mode}, and Delete all is only done on the new layout`
          void launched
          return stats
        }
        env.onProgress?.('restore: emptying the scratch library (Delete all)')
        await facade.deleteAll()
        env.onProgress?.('restore: reading the file back into the emptied library')
        await collect()
        const emptiedSampler = startSampler(env, true)
        const t2 = clock()
        const again = await restoreOnce()
        stats.restoreEmptiedMs = roundMs(clock() - t2)
        stats.heapRestoreEmptiedPeakBytes = emptiedSampler.stop().peak
        stats.restoreEmptiedOutcome = again.ok ? `ok: ${again.added} added, ${again.updated} updated, ${again.unchanged} unchanged` : `not ok: ${again.error}`
      } catch (caught) {
        stats.restoreEmptiedError = describeError(caught)
      }
    }
    void launched
    return stats
  } catch (caught) {
    stats.error = describeError(caught)
    return stats
  } finally {
    // The launch started background work (imports, the scrub); let it end before the scratch databases are deleted.
    try { await Promise.race([facade.whenIdle(), new Promise((resolve) => setTimeout(resolve, 5000))]) } catch { /* nothing to wait for */ }
  }
}

/**
 * Runs the library check. Needs the scratch databases to be empty when it starts (the page clears them at open) and leaves them
 * for the caller to delete. Never throws except `MeasureStopped`.
 */
export async function runLibraryCheck(env: LibraryCheckEnv, options: LibraryCheckOptions): Promise<LibraryCheckResult> {
  // The old layout's code (`storage.ts`) and the library's defaults read `window.indexedDB`, `window.localStorage` and `navigator.locks`
  // by themselves, and the facade goes there whenever it cannot see the library. For the whole check those three answer with scratch
  // stand-ins, so there is no path to the person's own. They are put back, whatever happens, when the check ends.
  const timed = createTimedLocks(env.locks, now(env))
  let restore: () => void
  try {
    restore = shadowGlobals(env.scope, {
      indexedDB: createRenamingFactory(env.indexedDB),
      localStorage: createMemoryStorage(),
      locks: timed ? timed.locks : undefined,
    })
  } catch (error) {
    if (!(error instanceof ShadowError)) throw error
    return {
      memoirs: options.memoirs, photos: options.photos, oldRecordBytes: null, refused: error.message,
      locks: { present: !!env.locks, run: null, lock: null },
      lease: { ran: false, run: null, leaseMs: LEASE_MS },
      backup: null,
    }
  }
  try {
    return await runLibraryCheckShadowed(env, options)
  } finally {
    restore()
  }
}

async function runLibraryCheckShadowed(env: LibraryCheckEnv, options: LibraryCheckOptions): Promise<LibraryCheckResult> {
  const check = () => { if (env.shouldStop?.()) throw new MeasureStopped() }
  const result: LibraryCheckResult = {
    memoirs: options.memoirs, photos: options.photos, oldRecordBytes: null,
    locks: { present: !!env.locks, run: null, lock: null },
    lease: { ran: false, run: null, leaseMs: LEASE_MS },
    backup: null,
  }
  env.onProgress?.(`making ${options.memoirs} memoirs`)
  const library = buildLibrary(env, options)
  result.oldRecordBytes = library.bytes
  check()
  const stores: Array<{ close(): void }> = []
  try {
    if (env.locks) {
      env.onProgress?.('seeding the old layout (one record)')
      try {
        await seedOldLayout(env.indexedDB, library.memoirs)
      } catch (caught) {
        result.seedError = describeError(caught)
        return result
      }
      check()
      const first = await runMigration(env, 'locks', 'migration (Web Lock)')
      stores.push(first.store)
      result.locks.run = first.run
      result.locks.lock = first.lock
      check()
      if (first.run.outcome === 'committed') {
        result.backup = await runBackup(env, first.store, first.timed)
        check()
      }
      first.store.close()
      await deleteDatabases(env.indexedDB, [SCRATCH_CLIENT, SCRATCH_LIBRARY])
    }
    if (options.leasePath || !env.locks) {
      env.onProgress?.('seeding the old layout again for the lease path')
      try {
        await seedOldLayout(env.indexedDB, library.memoirs)
      } catch (caught) {
        result.seedError = describeError(caught)
        return result
      }
      const second = await runMigration(env, 'lease', 'migration (lease, no Web Lock)')
      stores.push(second.store)
      result.lease = { ran: true, run: second.run, leaseMs: LEASE_MS }
      if (!env.locks && second.run.outcome === 'committed') {
        result.backup = await runBackup(env, second.store, null)
      }
    }
  } finally {
    for (const store of stores) { try { store.close() } catch { /* closed */ } }
  }
  return result
}

/* ---------- the report ---------- */

const sec = (ms: number | null | undefined): string => (ms === null || ms === undefined ? 'n/a' : ms >= 10000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`)

function formatRun(run: RunStats, copiedOf: number): string[] {
  const lines = [`  took ${sec(run.ms)}: ${run.outcome}${run.copied !== null ? `, ${run.copied} of ${copiedOf} memoirs copied` : ''}${run.error ? ` (${run.error})` : ''}`]
  const phases = Object.entries(run.phases)
  if (phases.length > 0) lines.push(`  phases: ${phases.map(([phase, ms]) => `${phase} ${sec(ms)}`).join(', ')}`)
  lines.push(`  ${run.fences} transactions with a fence; first after ${sec(run.firstFenceMs)}; longest gap between two ${sec(run.longestGapMs)}`)
  lines.push(`  longest stall of the main thread: ${sec(run.longestStallMs)}`)
  if (run.heapBeforeBytes !== null && run.heapPeakBytes !== null) {
    lines.push(`  JS heap before the run, after a collection: ${mb(run.heapBeforeBytes)}; highest sample during it: ${mb(run.heapPeakBytes)} (${run.heapPeakBytes >= run.heapBeforeBytes ? '+' : '-'}${mb(Math.abs(run.heapPeakBytes - run.heapBeforeBytes))}; sampled every 50 ms)`)
  }
  return lines
}

export function formatLibraryCheck(r: LibraryCheckResult): string[] {
  const lines = [`${r.memoirs} memoirs x ${r.photos} photos, the old record holds about ${mb(r.oldRecordBytes)} of photos (a scratch copy; the real library is not touched)`]
  if (r.seedError) {
    lines.push(`could not write the old layout (one record of this size): ${r.seedError}`)
    return lines
  }
  if (r.refused) {
    lines.push(`NOT RUN: ${r.refused}`)
    return lines
  }
  if (!r.locks.present) lines.push('migration with a Web Lock: navigator.locks is absent here, so the lease below is the path every run takes')
  else if (r.locks.run) {
    lines.push('migration with the Web Lock (what runs when navigator.locks exists):', ...formatRun(r.locks.run, r.memoirs))
    if (r.locks.lock) {
      lines.push(`  library lock held for ${sec(r.locks.lock.heldMs)}`)
      lines.push(`  a save in the same tab, asked for ${sec(r.locks.lock.waiterQueuedAtMs)} into the run, waited ${sec(r.locks.lock.waiterWaitedMs)} for the lock`)
    }
  }
  if (r.lease.ran && r.lease.run) {
    lines.push(`migration on the lease (no Web Lock; a lease runs ${sec(r.lease.leaseMs)} from its last renewal):`, ...formatRun(r.lease.run, r.memoirs))
    const gap = r.lease.run.longestGapMs
    lines.push(`  ${gap < r.lease.leaseMs ? `no gap reached a lease: the longest is ${((gap / r.lease.leaseMs) * 100).toFixed(1)}% of it` : 'A GAP REACHED A LEASE: another run could have taken over'}`)
  }
  if (r.backup) {
    const b = r.backup
    if (!b.ok && b.error) lines.push(`backup through facade.backup(): FAILED (${b.error})`)
    else {
      lines.push(`backup through facade.backup(): file ${mb(b.fileBytes)} in ${sec(b.backupMs)}`)
      lines.push(`restore of that file into the library that already has it: ${sec(b.restoreMs)} (${b.restoreOutcome ?? 'n/a'}; nothing is written, so this is the cost of reading the file and finding each memoir unchanged)`)
      if (b.restoreEmptiedError) lines.push(`restore of that file into a library emptied by Delete all: ${b.restoreEmptiedError.startsWith('not run') ? '' : 'FAILED '}(${b.restoreEmptiedError})`)
      else if (b.restoreEmptiedMs !== null) lines.push(`restore of that file into a library emptied by Delete all: ${sec(b.restoreEmptiedMs)} (${b.restoreEmptiedOutcome ?? 'n/a'}; every memoir is written)`)
      if (!b.heapAvailable) lines.push('  JS heap: this browser does not give a figure (look in its memory profiler: Web Inspector, Android Studio)')
      else {
        const base = b.heapLoadedBytes
        const rise = (peak: number | null) => (peak === null || base === null ? 'n/a' : `${mb(peak)} (${peak - base >= 0 ? '+' : '-'}${mb(Math.abs(peak - base))} over the figure before)`)
        lines.push(`  JS heap figure before the backup, after the library was read as the app does at launch and a collection: ${mb(base)} (photo strings can sit outside this figure, so it is the baseline for the rises below, not the size of the library)`)
        lines.push(`  highest JS heap sampled while the backup was built: ${rise(b.heapBackupPeakBytes)}`)
        lines.push(`  highest JS heap sampled during the restore into the library that has it: ${rise(b.heapRestorePeakBytes)}`)
        if (b.restoreEmptiedMs !== null) lines.push(`  highest JS heap sampled during the restore into the emptied library: ${rise(b.heapRestoreEmptiedPeakBytes)}`)
        lines.push('  (the JS heap only: photo strings read from the database, the file and its Blob and byte array can sit outside it, so the process uses more. The samples come every 50 ms, so a peak inside one long synchronous stretch can be missed: read each peak as at least that high)')
      }
    }
  }
  return lines
}
