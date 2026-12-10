// What the hidden storage-check page runs (docs/19-storage-that-grows.md, phase 5d), apart from React so a test can run all of it
// against a fake browser. The page only draws the report this builds.
//
// Everything the checks may touch comes in through `CheckEnv`. `browserEnv()` is the one place that reads the page's globals.
// IndexedDB goes through the guard (scratch.ts): the checks can open only `memoir.storage-check*`. The one look at the real
// databases (real-look.ts) is read-only and takes the raw factory on its own.

import { formatEstimateResult, formatScratchListing, runEstimateCheck, runScratchListing } from './checks.ts'
import { formatLibraryCheck, runLibraryCheck } from './library-check.ts'
import type { GlobalScope, LockManagerLike } from './scratch-env.ts'
import { chooseWithinRoom, describeUsageWait, memoirCandidates, readRoom, wallCandidates, waitForUsageBackTo, type Candidate } from './plan.ts'
import { formatRealLook, lookAtRealDatabases } from './real-look.ts'
import {
  createValueAttempt,
  describeError,
  formatLibraryResult,
  formatReport,
  formatWallResult,
  MeasureStopped,
  measureLibrary,
  runQuickChecks,
  runValueSizeProbe,
  wallSteps,
} from './measure-core.mjs'
import { cleanScratchDatabases, guardScratchIndexedDB, SCRATCH_PREFIX, type ScratchFactory } from './scratch.ts'
import { scratchDatabaseNames } from './measure-core.mjs'

export type CheckEnv = {
  /** The page's IndexedDB, or null where there is none. Only this file and real-look.ts ever see it unguarded. */
  indexedDB: IDBFactory | null
  navigator: {
    userAgent: string
    hardwareConcurrency?: number
    deviceMemory?: number
    locks?: LockManagerLike
    storage?: {
      estimate?: () => Promise<{ usage?: number; quota?: number }>
      persisted?: () => Promise<boolean>
      persist?: () => Promise<boolean>
    }
  }
  document: Document
  IDBKeyRange?: typeof IDBKeyRange
  performance: Performance & { memory?: { usedJSHeapSize: number } }
  secure: boolean
  screen?: { width: number; height: number }
  devicePixelRatio?: number
  /** `window.gc`, which only exists when the browser was started with `--expose-gc` (the script does): the heap figures are steadier with it. */
  gc?: () => void
  /** The page's own time of day, for the header. */
  now?: () => Date
  /**
   * The page's `window` and `navigator`, which the library check shadows while it runs (scratch-env.ts `shadowGlobals`). Without it the
   * library check does not run: it would have no way to keep the old layout's code off the person's own databases.
   */
  scope?: GlobalScope
}

/** The page's globals, read once. The only place in this folder that reads `window`. */
export function browserEnv(): CheckEnv {
  return {
    indexedDB: window.indexedDB ?? null,
    navigator,
    document,
    IDBKeyRange: window.IDBKeyRange,
    performance,
    secure: window.isSecureContext,
    screen: window.screen,
    devicePixelRatio: window.devicePixelRatio,
    gc: (window as unknown as { gc?: () => void }).gc,
    scope: { window, navigator, aliases: [globalThis, self] },
  }
}

export const PHOTOS_PER_MEMOIR = 10

/** Every section of the report, in the order it is printed. */
export const SECTION_TITLES: ReadonlyArray<readonly [string, string]> = [
  ['cleanup', 'Scratch databases found at load'],
  ['locks', 'navigator.locks'],
  ['storage', 'Storage estimate and persistence'],
  ['listing', 'indexedDB.databases() beside a plain open (rehearsal 4)'],
  ['estimate', 'estimate() after a large write, and the 5c warning'],
  ['migration', 'Migration, lease and backup on a scratch library'],
  ['library', 'Library measurement (scratch database)'],
  ['wall', 'IndexedDB value-size wall'],
]

export type Sections = Record<string, string[]>

export function readHeader(env: CheckEnv): string[] {
  const nav = env.navigator
  return [
    'Memoir storage check',
    `Time: ${(env.now ?? (() => new Date()))().toISOString()}`,
    `User agent: ${nav.userAgent}`,
    `Secure context: ${env.secure}   cores: ${nav.hardwareConcurrency ?? 'n/a'}   device memory: ${nav.deviceMemory ?? 'n/a'} GB   JS heap figure: ${env.performance.memory ? 'yes' : 'no'}`,
    `Screen: ${env.screen ? `${env.screen.width}x${env.screen.height}` : 'n/a'} @${env.devicePixelRatio ?? 'n/a'}`,
  ]
}

export function buildReport(header: string[], sections: Sections): string {
  return formatReport(header, SECTION_TITLES.map(([id, title]) => ({ title, lines: sections[id] ?? [] })))
}

export type Reporter = {
  /** Replaces one section's lines. */
  section: (id: string, lines: string[]) => void
  /** The line shown while something runs. */
  progress?: (text: string) => void
  shouldStop?: () => boolean
  /** Asks the person a yes or no question (the page uses `window.confirm`). Without it, a question is answered no. */
  confirm?: (message: string) => Promise<boolean>
}

export type Runner = ReturnType<typeof createRunner>

/** Knobs for a test: smaller probes than a device would run. */
export type RunnerOptions = { wallStepsMib?: number[]; estimateBytes?: number; sleep?: (ms: number) => Promise<void> }

export function createRunner(env: CheckEnv, reporter: Reporter, runnerOptions: RunnerOptions = {}) {
  const scratch: ScratchFactory | null = env.indexedDB ? guardScratchIndexedDB(env.indexedDB) : null
  const heap = () => (env.performance.memory ? env.performance.memory.usedJSHeapSize : null)
  const said: Sections = {}
  const set = (id: string, lines: string[]) => {
    said[id] = lines
    reporter.section(id, lines)
  }
  const append = (id: string, line: string) => set(id, [...(said[id] ?? []), line])
  const noIndexedDb = (id: string) => set(id, ['IndexedDB is not available in this page'])
  const stopped = () => reporter.shouldStop?.() === true

  /** The usage `estimate()` gives now, or null where there is none. Read before a heavy check, to see whether it comes back after it. */
  async function usageNow(): Promise<number | null> {
    const room = await readRoom(env.navigator.storage)
    return room.known ? room.usage : null
  }

  /** After a heavy check has deleted its data: waits (at most 30 s) for usage to come back to `before`, and returns the line that says how long it took. */
  async function usageWait(label: string, before: number | null): Promise<string | null> {
    if (before === null) return null
    const wait = await waitForUsageBackTo(env.navigator.storage, before, { ...(runnerOptions.sleep ? { sleep: runnerOptions.sleep } : {}), shouldStop: stopped })
    return describeUsageWait(label, wait)
  }

  /**
   * Before a check writes: the most it plans to write, the room `estimate()` says is left, and what was decided (plan.ts). Returns the
   * candidate to run, or null with the lines that say why not. Where there is no room figure the person is asked, and no answer is no.
   */
  async function admit<T>(candidates: Array<Candidate<T>>, title: string): Promise<{ value: T | null; lines: string[] }> {
    const choice = chooseWithinRoom(await readRoom(env.navigator.storage), candidates, title)
    const lines = [...choice.lines]
    if (choice.chosen && choice.needsConfirm) {
      const asked = reporter.confirm ? await reporter.confirm(`${title} writes up to ${Math.round(choice.chosen.plannedBytes / 1e6)} MB of scratch data to this browser's storage and this browser cannot say how much room is left. Run it? The scratch data is deleted when it ends.`) : false
      lines.push(asked ? '  you said yes' : '  NOT RUN: there is no room figure and no yes')
      if (!asked) return { value: null, lines }
    }
    return { value: choice.chosen ? choice.chosen.value : null, lines }
  }

  /** Removes every scratch database, whoever left it, and says so in `id` (appended). */
  async function cleanup(id?: string): Promise<void> {
    if (!scratch) return
    const result = await cleanScratchDatabases(scratch)
    if (id === undefined) set('cleanup', [result.line])
    else append(id, `scratch databases removed after this check: ${result.removed} of ${result.total} delete requests${result.pending > 0 ? `, ${result.pending} still pending (another tab has one open)` : ''}${result.failed > 0 ? `, ${result.failed} could not be removed` : ''}`)
  }

  /** On open: clear what a killed tab left behind. */
  async function open(): Promise<void> {
    if (!scratch) { noIndexedDb('cleanup'); return }
    await cleanup()
  }

  async function quick(): Promise<void> {
    set('locks', ['checking...'])
    set('storage', ['checking...'])
    const result = await runQuickChecks({ nav: env.navigator, secure: env.secure })
    set('locks', result.locks)
    set('storage', result.storage)
  }

  async function listing(): Promise<void> {
    set('listing', ['checking...'])
    const lines: string[] = []
    try {
      lines.push(...formatRealLook(await lookAtRealDatabases(env.indexedDB)))
    } catch (error) {
      lines.push(`the look at the real databases failed: ${describeError(error)}`)
    }
    set('listing', lines)
    if (scratch) {
      try {
        lines.push(...formatScratchListing(await runScratchListing(scratch)))
      } catch (error) {
        lines.push(`the scratch listing check failed: ${describeError(error)}`)
      }
      set('listing', lines)
      await cleanup()
    }
  }

  async function estimate(): Promise<void> {
    if (!scratch) { noIndexedDb('estimate'); return }
    const bytes = runnerOptions.estimateBytes ?? 32 * 1024 * 1024
    const admitted = await admit([{ value: bytes, plannedBytes: bytes, what: 'one random value' }], 'the estimate check')
    if (admitted.value === null) { set('estimate', admitted.lines); return }
    set('estimate', [...admitted.lines, 'checking (writes one 32 MB value to a scratch database)...'])
    try {
      const result = await runEstimateCheck({
        indexedDB: scratch,
        storage: env.navigator.storage ?? null,
        performance: env.performance,
        shouldStop: stopped,
        ...(runnerOptions.estimateBytes !== undefined ? { writeBytes: runnerOptions.estimateBytes } : {}),
      })
      set('estimate', [...admitted.lines, ...formatEstimateResult(result)])
    } catch (error) {
      set('estimate', [...admitted.lines, `FAILED: ${describeError(error)}`])
    } finally {
      await cleanup()
    }
  }

  async function migration(memoirs: number, leasePath = true): Promise<void> {
    if (!scratch) { noIndexedDb('migration'); return }
    set('migration', ['starting...'])
    if (!env.scope) { set('migration', ['NOT RUN: the page gave no global scope to guard, and the library check does not run without one']); return }
    const scope = env.scope
    const admitted = await admit(memoirCandidates(memoirs, PHOTOS_PER_MEMOIR), `the migration check (${memoirs} memoirs)`)
    if (admitted.value === null) { set('migration', admitted.lines); return }
    const count = admitted.value
    const before = await usageNow()
    try {
      const result = await runLibraryCheck(
        {
          indexedDB: scratch,
          scope,
          document: env.document,
          ...(env.IDBKeyRange ? { IDBKeyRange: env.IDBKeyRange } : {}),
          locks: env.navigator.locks ?? null,
          storage: env.navigator.storage ?? null,
          performance: env.performance,
          heap,
          ...(env.gc ? { gc: env.gc } : {}),
          shouldStop: stopped,
          onProgress: (text) => { reporter.progress?.(text); set('migration', [...admitted.lines, `${count} memoirs x ${PHOTOS_PER_MEMOIR} photos: ${text}...`]) },
        },
        { memoirs: count, photos: PHOTOS_PER_MEMOIR, leasePath },
      )
      set('migration', [...admitted.lines, ...formatLibraryCheck(result)])
    } catch (error) {
      set('migration', [...admitted.lines, error instanceof MeasureStopped ? 'stopped' : `FAILED: ${describeError(error)}`])
    } finally {
      await cleanup('migration')
      const line = await usageWait('the migration check', before)
      if (line) append('migration', line)
    }
  }

  async function library(memoirs: number): Promise<void> {
    if (!scratch) { noIndexedDb('library'); return }
    set('library', ['starting...'])
    const admitted = await admit(memoirCandidates(memoirs, PHOTOS_PER_MEMOIR), `the library measurement (${memoirs} memoirs)`)
    if (admitted.value === null) { set('library', admitted.lines); return }
    const count = admitted.value
    const before = await usageNow()
    try {
      const result = await measureLibrary(
        {
          indexedDB: scratch,
          document: env.document,
          storage: env.navigator.storage as Pick<StorageManager, 'estimate'>,
          performance: env.performance,
          prefix: SCRATCH_PREFIX,
          userAgent: env.navigator.userAgent,
          heap,
          shouldStop: stopped,
          onProgress: (text) => { reporter.progress?.(text); set('library', [...admitted.lines, `${count} memoirs x ${PHOTOS_PER_MEMOIR} photos: ${text}...`]) },
        },
        { n: count, photos: PHOTOS_PER_MEMOIR, noise: 20 },
      )
      set('library', [...admitted.lines, ...formatLibraryResult(result, PHOTOS_PER_MEMOIR)])
    } catch (error) {
      set('library', [...admitted.lines, error instanceof MeasureStopped ? 'stopped' : `FAILED: ${describeError(error)}`])
    } finally {
      await cleanup('library')
      const line = await usageWait('the library measurement', before)
      if (line) append('library', line)
    }
  }

  async function wall(heavy: boolean): Promise<void> {
    if (!scratch) { noIndexedDb('wall'); return }
    // A string first (what the app's record is made of: the wall of docs/19 2.1 is for this shape), then a typed array of the same size.
    const kinds: Array<['string' | 'bytes', string]> = [['string', "one string, one byte a character (the shape of the app's record)"], ['bytes', 'one typed array (for comparison)']]
    const probes: Array<{ finish: () => Promise<unknown> }> = []
    const admitted = await admit(wallCandidates(runnerOptions.wallStepsMib ?? wallSteps(heavy)), 'the size probe')
    if (admitted.value === null) { set('wall', admitted.lines); return }
    const steps = admitted.value
    const finished: string[] = [...admitted.lines]
    const before = await usageNow()
    try {
      await cleanup()
      set('wall', [...finished, 'starting...'])
      for (const [kind, label] of kinds) {
        if (stopped()) break
        const probe = createValueAttempt(scratch, `${SCRATCH_PREFIX}.wall`, kind)
        probes.push(probe)
        const done: string[] = [`${label}:`]
        const result = await runValueSizeProbe({
          stepsMib: steps,
          attempt: probe.attempt,
          shouldStop: stopped,
          // The sizes the person sees are written before the work starts, so the last line survives a killed tab.
          onStep: (step) => {
            if (step.phase === 'starting') set('wall', [...finished, ...done, `  ${String(step.mib).padStart(4)} MiB  trying...`])
            else done.push(`  ${String(step.mib).padStart(4)} MiB  ${step.ok ? 'saved' : 'FAILED'}  ${Math.round(step.ms ?? 0)} ms${step.ok ? '' : `  ${step.error}`}`)
          },
          sleep: () => new Promise((resolve) => setTimeout(resolve, 100)),
        })
        await probe.finish()
        finished.push(done[0], ...formatWallResult(result))
        set('wall', finished)
        // The next probe writes as much again: let the browser let go of this one first, and say how long it took.
        const waitLine = await usageWait(`the ${kind === 'string' ? 'string' : 'typed array'} probe`, before)
        if (waitLine) { finished.push(waitLine); set('wall', finished) }
      }
    } finally {
      for (const probe of probes) await probe.finish()
      await cleanup('wall')
    }
  }

  /**
   * Everything, in an order that keeps the most useful numbers if the tab is killed: the cheap checks first, the checks that need the
   * most memory last (the size probe, and above all its 160 MiB step). One check that fails does not stop the next.
   */
  async function everything(options: { heavy: boolean; memoirs: number }): Promise<void> {
    const steps: Array<() => Promise<void>> = [
      quick,
      listing,
      estimate,
      // Before the migration check: after a check that writes hundreds of MB and deletes them, Chrome's usage can stay high for a while
      // (seen once: 189 MB for 17 s), and this one reads usage before and after its writes.
      () => library(options.memoirs),
      () => migration(options.memoirs),
      () => wall(options.heavy),
    ]
    for (const step of steps) {
      if (stopped()) break
      try {
        await step()
      } catch (error) {
        reporter.progress?.(`a check stopped with an error: ${describeError(error)}`)
      }
    }
  }

  /**
   * The page is going away (a reload, a closed tab): ask for every scratch database to be deleted, without waiting for the answer. A
   * best effort: the browser may or may not finish it, and the cleanup on the next open of the page or the app's idle cleanup
   * (leftovers.ts) catch what is left. Goes through the guard, like everything else.
   */
  function leaving(): void {
    if (!scratch) return
    for (const name of scratchDatabaseNames(SCRATCH_PREFIX)) {
      try { scratch.deleteDatabase(name) } catch { /* the guard or the browser refused; nothing else to do */ }
    }
  }

  return { open, quick, listing, estimate, migration, library, wall, everything, leaving, scratch }
}
