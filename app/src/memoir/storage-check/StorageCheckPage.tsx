import { useRef, useState } from 'react'
import {
  checkLocks,
  createValueAttempt,
  deleteDatabases,
  formatLibraryResult,
  formatLocksResult,
  formatReport,
  formatStorageReport,
  formatWallResult,
  describeError,
  MeasureStopped,
  measureLibrary,
  readStorageReport,
  runValueSizeProbe,
  scratchDatabaseNames,
  WALL_STEPS_MIB,
} from './measure-core.mjs'
import { guardScratchIndexedDB, SCRATCH_PREFIX } from './scratch.ts'
import './storage-check.css'

/** The hidden in-app page for phase 5d of docs/19-storage-that-grows.md. Reached only by typing `#storage-check`. */

const REPORT_KEY = 'memoir.storage-check.report'
const PHOTOS_PER_MEMOIR = 10
const SIZES = [10, 25, 50, 120]

type Busy = 'quick' | 'wall' | 'library' | null
type Sections = Record<string, string[]>

const SECTION_TITLES: Array<[string, string]> = [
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

function copyFromTextarea(area: HTMLTextAreaElement | null): boolean {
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
  const [note, setNote] = useState('')
  const [previous] = useState(loadPrevious)
  const sectionsRef = useRef<Sections>({})
  const stopRef = useRef(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const [scratch] = useState(() => guardScratchIndexedDB(window.indexedDB))
  const [header] = useState(readHeader)

  const report = buildReport(header, sections)

  /** Replace one section and keep a copy in sessionStorage, so a tab the phone kills mid-probe leaves its last line. */
  const setSection = (id: string, lines: string[]) => {
    sectionsRef.current = { ...sectionsRef.current, [id]: lines }
    setSections(sectionsRef.current)
    try {
      window.sessionStorage.setItem(REPORT_KEY, buildReport(header, sectionsRef.current))
    } catch {
      // Storage may be blocked. The page still works.
    }
  }

  const cleanScratch = async (): Promise<string> => {
    const outcomes = await deleteDatabases(scratch, scratchDatabaseNames(SCRATCH_PREFIX))
    const gone = outcomes.filter((o) => o === 'deleted').length
    return `scratch databases removed: ${gone} of ${outcomes.length}${gone === outcomes.length ? '' : ` (${outcomes.join(', ')})`}`
  }

  const run = async (kind: Exclude<Busy, null>, work: () => Promise<void>) => {
    if (busy) return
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
      setSection('locks', formatLocksResult(await checkLocks(navigator)))
      setSection('storage', formatStorageReport(await readStorageReport(navigator.storage)))
    })

  const runWall = () =>
    run('wall', async () => {
      const probe = createValueAttempt(scratch, `${SCRATCH_PREFIX}.wall`)
      const done: string[] = []
      try {
        await cleanScratch()
        setSection('wall', ['starting...'])
        const result = await runValueSizeProbe({
          stepsMib: WALL_STEPS_MIB,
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
    const copied = await navigator.clipboard.writeText(report).then(
      () => true,
      () => copyFromTextarea(areaRef.current),
    )
    setNote(copied ? 'Copied.' : 'Could not copy. Touch and hold the text to select it, then copy.')
  }

  return (
    <main className="storage-check">
      <h1>Storage check</h1>
      <p>
        Measures what this device can store. It uses only its own scratch database ({SCRATCH_PREFIX}), which it deletes when
        each check finishes. It never opens your memoirs. Close other apps first. The size probe goes up to {WALL_STEPS_MIB[WALL_STEPS_MIB.length - 1]} MiB
        and can make a phone reload the page; if that happens, the last line it reached is kept below.
      </p>

      <div className="storage-check-actions">
        <button type="button" onClick={runQuick} disabled={busy !== null}>Run quick checks</button>
        <button type="button" onClick={runWall} disabled={busy !== null}>Run size probe</button>
        <span className="storage-check-library">
          <label>
            Memoirs{' '}
            <select value={libraryN} onChange={(event) => setLibraryN(Number(event.target.value))} disabled={busy !== null}>
              {SIZES.map((n) => <option key={n} value={n}>{n}{n >= 120 ? ' (heavy)' : ''}</option>)}
            </select>
          </label>
          <button type="button" onClick={runLibrary} disabled={busy !== null}>Run library measurement</button>
        </span>
        <button type="button" onClick={() => { stopRef.current = true }} disabled={busy !== 'wall' && busy !== 'library'}>Stop</button>
        <button type="button" onClick={copy}>Copy results</button>
      </div>

      <p role="status" aria-live="polite" className="storage-check-note">{busy ? `Running ${busy}...` : note}</p>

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
