import { useCallback, useEffect, useRef, useState } from 'react'
import {
  createValueAttempt,
  formatLibraryResult,
  formatReport,
  formatWallResult,
  describeError,
  MeasureStopped,
  measureLibrary,
  runQuickChecks,
  runValueSizeProbe,
  wallSteps,
  WALL_HEAVY_STEP_MIB,
  WALL_DEFAULT_STEPS_MIB,
} from './measure-core.mjs'
import { COPIED_MESSAGE, copyReport, SELECTED_MESSAGE } from './report-copy.ts'
import { cleanScratchDatabases, guardScratchIndexedDB, SCRATCH_PREFIX } from './scratch.ts'
import './storage-check.css'

/** The hidden in-app page for phase 5d of docs/19-storage-that-grows.md. Reached only by loading the app with `#storage-check` in the address. */

const REPORT_KEY = 'memoir.storage-check.report'
const PHOTOS_PER_MEMOIR = 10
const SIZES = [10, 25, 50, 120]

type Busy = 'quick' | 'wall' | 'library' | null
type Sections = Record<string, string[]>

const SECTION_TITLES: Array<[string, string]> = [
  ['cleanup', 'Scratch databases found at load'],
  ['locks', 'navigator.locks'],
  ['storage', 'Storage estimate and persistence'],
  ['wall', 'IndexedDB value-size wall'],
  ['library', 'Library measurement (scratch database)'],
]

function readHeader(): string[] {
  const nav = navigator as Navigator & { deviceMemory?: number }
  return [
    'Memoir storage check',
    `Time: ${new Date().toISOString()}`,
    `User agent: ${nav.userAgent}`,
    `Secure context: ${window.isSecureContext}   cores: ${nav.hardwareConcurrency ?? 'n/a'}   device memory: ${nav.deviceMemory ?? 'n/a'} GB`,
    `Screen: ${window.screen.width}x${window.screen.height} @${window.devicePixelRatio}`,
  ]
}

function buildReport(header: string[], sections: Sections): string {
  return formatReport(header, SECTION_TITLES.map(([id, title]) => ({ title, lines: sections[id] ?? [] })))
}

function loadPrevious(): string {
  try {
    return window.sessionStorage.getItem(REPORT_KEY) ?? ''
  } catch {
    return ''
  }
}

function selectAndCopyFromTextarea(area: HTMLTextAreaElement | null): boolean {
  if (!area) return false
  area.focus()
  area.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  }
}

export default function StorageCheckPage() {
  const [sections, setSections] = useState<Sections>({})
  const [busy, setBusy] = useState<Busy>(null)
  const [libraryN, setLibraryN] = useState(25)
  const [heavy, setHeavy] = useState(false)
  const [ready, setReady] = useState(false)
  const [note, setNote] = useState('')
  const [previous] = useState(loadPrevious)
  const sectionsRef = useRef<Sections>({})
  const stopRef = useRef(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const [scratch] = useState(() => guardScratchIndexedDB(window.indexedDB))
  const [header] = useState(readHeader)

  const report = buildReport(header, sections)

  /** Replace one section and keep a copy in sessionStorage, so a tab the phone kills mid-probe leaves its last line. */
  const setSection = useCallback((id: string, lines: string[]) => {
    sectionsRef.current = { ...sectionsRef.current, [id]: lines }
    setSections(sectionsRef.current)
    try {
      window.sessionStorage.setItem(REPORT_KEY, buildReport(header, sectionsRef.current))
    } catch {
      // Storage may be blocked. The page still works.
    }
  }, [header])

  const cleanScratch = async (): Promise<string> => (await cleanScratchDatabases(scratch)).line

  // A probe the phone killed leaves its scratch database behind. Remove those first; the buttons wait for it.
  useEffect(() => {
    let cancelled = false
    void cleanScratchDatabases(scratch).then((result) => {
      if (cancelled) return
      setSection('cleanup', [result.line])
      setReady(true)
    })
    return () => { cancelled = true }
  }, [scratch, setSection])

  const run = async (kind: Exclude<Busy, null>, work: () => Promise<void>) => {
    if (busy || !ready) return
    stopRef.current = false
    setNote('')
    setBusy(kind)
    try {
      await work()
    } catch (error) {
      setNote(`Stopped by an error: ${describeError(error)}`)
    } finally {
      setBusy(null)
    }
  }

  const runQuick = () =>
    run('quick', async () => {
      setSection('locks', ['checking...'])
      setSection('storage', ['checking...'])
      const result = await runQuickChecks({ nav: navigator, secure: window.isSecureContext })
      setSection('locks', result.locks)
      setSection('storage', result.storage)
    })

  const runWall = () =>
    run('wall', async () => {
      const probe = createValueAttempt(scratch, `${SCRATCH_PREFIX}.wall`)
      const done: string[] = []
      try {
        await cleanScratch()
        setSection('wall', ['starting...'])
        const result = await runValueSizeProbe({
          stepsMib: wallSteps(heavy),
          attempt: probe.attempt,
          shouldStop: () => stopRef.current,
          // The sizes the person sees are written before the work starts, so the last line survives a killed tab.
          onStep: (step) => {
            if (step.phase === 'starting') setSection('wall', [...done, `  ${String(step.mib).padStart(4)} MiB  trying...`])
            else done.push(`  ${String(step.mib).padStart(4)} MiB  ${step.ok ? 'saved' : 'FAILED'}  ${Math.round(step.ms ?? 0)} ms${step.ok ? '' : `  ${step.error}`}`)
          },
          sleep: () => new Promise((resolve) => setTimeout(resolve, 100)),
        })
        setSection('wall', formatWallResult(result))
      } finally {
        await probe.finish()
        const line = await cleanScratch()
        setSection('wall', [...(sectionsRef.current.wall ?? []), line])
      }
    })

  const runLibrary = () =>
    run('library', async () => {
      try {
        await cleanScratch()
        setSection('library', ['starting...'])
        const heapSource = performance as Performance & { memory?: { usedJSHeapSize: number } }
        const result = await measureLibrary(
          {
            indexedDB: scratch,
            document,
            storage: navigator.storage,
            performance,
            prefix: SCRATCH_PREFIX,
            userAgent: navigator.userAgent,
            heap: () => (heapSource.memory ? heapSource.memory.usedJSHeapSize : null),
            shouldStop: () => stopRef.current,
            onProgress: (text) => setSection('library', [`${libraryN} memoirs x ${PHOTOS_PER_MEMOIR} photos: ${text}...`]),
          },
          { n: libraryN, photos: PHOTOS_PER_MEMOIR, noise: 20 },
        )
        setSection('library', formatLibraryResult(result, PHOTOS_PER_MEMOIR))
      } catch (error) {
        setSection('library', [error instanceof MeasureStopped ? 'stopped' : `FAILED: ${describeError(error)}`])
      } finally {
        const line = await cleanScratch()
        setSection('library', [...(sectionsRef.current.library ?? []), line])
      }
    })

  const copy = async () => {
    const outcome = await copyReport(report, navigator, () => selectAndCopyFromTextarea(areaRef.current))
    setNote(outcome === 'copied' ? COPIED_MESSAGE : SELECTED_MESSAGE)
  }

  const locked = busy !== null || !ready

  return (
    <main className="storage-check">
      <h1>Storage check</h1>
      <p>
        Measures what this device can store. It uses only its own scratch databases ({SCRATCH_PREFIX}.*), which it deletes
        when each check finishes. It never opens your memoirs. Close other apps first. The size probe goes up to{' '}
        {WALL_DEFAULT_STEPS_MIB[WALL_DEFAULT_STEPS_MIB.length - 1]} MiB, one step at a time, and can make a phone reload the page;
        if that happens, the last line it reached is kept below.
      </p>
      <p>
        To open this page, add <code>#storage-check</code> to the address and reload. In a native build, use the developer
        tools console: <code>location.hash='#storage-check'; location.reload()</code> (on iOS the web view must be inspectable).
      </p>

      <div className="storage-check-actions">
        <button type="button" onClick={runQuick} disabled={locked}>Run quick checks</button>
        <button type="button" onClick={runWall} disabled={locked}>Run size probe</button>
        <label>
          <input type="checkbox" checked={heavy} onChange={(event) => setHeavy(event.target.checked)} disabled={locked} />{' '}
          Also try {WALL_HEAVY_STEP_MIB} MiB (needs a lot of memory)
        </label>
        <span className="storage-check-library">
          <label>
            Memoirs{' '}
            <select value={libraryN} onChange={(event) => setLibraryN(Number(event.target.value))} disabled={locked}>
              {SIZES.map((n) => <option key={n} value={n}>{n}{n >= 120 ? ' (heavy)' : ''}</option>)}
            </select>
          </label>
          <button type="button" onClick={runLibrary} disabled={locked}>Run library measurement</button>
        </span>
        <button type="button" onClick={() => { stopRef.current = true }} disabled={busy !== 'wall' && busy !== 'library'}>Stop</button>
        <button type="button" onClick={copy} disabled={!ready}>Copy results</button>
      </div>

      <p role="status" aria-live="polite" className="storage-check-note">{busy ? `Running ${busy}...` : !ready ? 'Clearing old scratch databases...' : note}</p>

      <textarea ref={areaRef} className="storage-check-output" readOnly value={report} rows={24} aria-label="Results" spellCheck={false} />

      {previous ? (
        <details>
          <summary>Report saved from the previous load of this page</summary>
          <textarea className="storage-check-output" readOnly value={previous} rows={12} aria-label="Previous results" spellCheck={false} />
        </details>
      ) : null}
    </main>
  )
}
