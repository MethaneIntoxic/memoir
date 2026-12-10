// What the hidden storage-check page runs (docs/19-storage-that-grows.md, phase 5d), apart from React so a test can run all of it
// against a fake browser. The page only draws the report this builds.
//
// Everything the checks may touch comes in through `CheckEnv`. `browserEnv()` is the one place that reads the page's globals.
// IndexedDB goes through the guard (scratch.ts): the checks can open only `memoir.storage-check*`. The one look at the real
// databases (real-look.ts) is read-only and takes the raw factory on its own.

import { formatEstimateResult, formatScratchListing, runEstimateCheck, runScratchListing } from './checks.ts'
import { formatLibraryCheck, runLibraryCheck } from './library-check.ts'
import type { LockManagerLike } from './scratch-env.ts'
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
}

export type Runner = ReturnType<typeof createRunner>

/** Knobs for a test: smaller probes than a device would run. */
export type RunnerOptions = { wallStepsMib?: number[]; estimateBytes?: number }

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
    set('estimate', ['checking (writes one 32 MB value to a scratch database)...'])
    try {
      const result = await runEstimateCheck({
        indexedDB: scratch,
        storage: env.navigator.storage ?? null,
        performance: env.performance,
        shouldStop: stopped,
        ...(runnerOptions.estimateBytes !== undefined ? { writeBytes: runnerOptions.estimateBytes } : {}),
      })
      set('estimate', formatEstimateResult(result))
    } catch (error) {
      set('estimate', [`FAILED: ${describeError(error)}`])
    } finally {
      await cleanup()
    }
  }

  async function migration(memoirs: number, leasePath = true): Promise<void> {
    if (!scratch) { noIndexedDb('migration'); return }
    set('migration', ['starting...'])
    try {
      const result = await runLibraryCheck(
        {
          indexedDB: scratch,
          document: env.document,
          ...(env.IDBKeyRange ? { IDBKeyRange: env.IDBKeyRange } : {}),
          locks: env.navigator.locks ?? null,
          storage: env.navigator.storage ?? null,
          performance: env.performance,
          heap,
          ...(env.gc ? { gc: env.gc } : {}),
          shouldStop: stopped,
          onProgress: (text) => { reporter.progress?.(text); set('migration', [`${memoirs} memoirs x ${PHOTOS_PER_MEMOIR} photos: ${text}...`]) },
        },
        { memoirs, photos: PHOTOS_PER_MEMOIR, leasePath },
      )
      set('migration', formatLibraryCheck(result))
    } catch (error) {
      set('migration', [error instanceof MeasureStopped ? 'stopped' : `FAILED: ${describeError(error)}`])
    } finally {
      await cleanup('migration')
    }
  }

  async function library(memoirs: number): Promise<void> {
    if (!scratch) { noIndexedDb('library'); return }
    set('library', ['starting...'])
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
          onProgress: (text) => { reporter.progress?.(text); set('library', [`${memoirs} memoirs x ${PHOTOS_PER_MEMOIR} photos: ${text}...`]) },
        },
        { n: memoirs, photos: PHOTOS_PER_MEMOIR, noise: 20 },
      )
      set('library', formatLibraryResult(result, PHOTOS_PER_MEMOIR))
    } catch (error) {
      set('library', [error instanceof MeasureStopped ? 'stopped' : `FAILED: ${describeError(error)}`])
    } finally {
      await cleanup('library')
    }
  }

  async function wall(heavy: boolean): Promise<void> {
    if (!scratch) { noIndexedDb('wall'); return }
    // A string first (what the app's record is made of: the wall of docs/19 2.1 is for this shape), then a typed array of the same size.
    const kinds: Array<['string' | 'bytes', string]> = [['string', "one string, one byte a character (the shape of the app's record)"], ['bytes', 'one typed array (for comparison)']]
    const finished: string[] = []
    const probes: Array<{ finish: () => Promise<unknown> }> = []
    try {
      await cleanup()
      set('wall', ['starting...'])
      for (const [kind, label] of kinds) {
        if (stopped()) break
        const probe = createValueAttempt(scratch, `${SCRATCH_PREFIX}.wall`, kind)
        probes.push(probe)
        const done: string[] = [`${label}:`]
        const result = await runValueSizeProbe({
          stepsMib: runnerOptions.wallStepsMib ?? wallSteps(heavy),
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
      () => migration(options.memoirs),
      () => library(options.memoirs),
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

  return { open, quick, listing, estimate, migration, library, wall, everything, scratch }
}
