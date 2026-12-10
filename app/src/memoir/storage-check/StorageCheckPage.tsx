import { useCallback, useEffect, useRef, useState } from 'react'
import { WALL_DEFAULT_STEPS_MIB, WALL_HEAVY_STEP_MIB, describeError } from './measure-core.mjs'
import { COPIED_MESSAGE, copyReport, SELECTED_MESSAGE } from './report-copy.ts'
import { browserEnv, buildReport, createRunner, readHeader, type Runner, type Sections } from './run.ts'
import { holdPageLock } from './scratch-env.ts'
import { SCRATCH_PREFIX } from './scratch.ts'
import './storage-check.css'

/** The hidden in-app page for phase 5d of docs/19-storage-that-grows.md. Reached only by loading the app with `#storage-check` in the address. */

const REPORT_KEY = 'memoir.storage-check.report'
const SIZES = [25, 50, 100, 120]

type Busy = 'quick' | 'wall' | 'library' | 'migration' | 'everything' | null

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
  const [memoirs, setMemoirs] = useState(50)
  const [heavy, setHeavy] = useState(false)
  const [ready, setReady] = useState(false)
  const [note, setNote] = useState('')
  const [progress, setProgress] = useState('')
  const [previous] = useState(loadPrevious)
  const [finished, setFinished] = useState(0)
  const sectionsRef = useRef<Sections>({})
  const stopRef = useRef(false)
  const areaRef = useRef<HTMLTextAreaElement | null>(null)
  const [env] = useState(browserEnv)
  const [header] = useState(() => readHeader(env))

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

  const [runner, setRunner] = useState<Runner | null>(null)

  // A probe the phone killed leaves its scratch database behind. Remove those first; the buttons wait for it.
  useEffect(() => {
    let cancelled = false
    const made = createRunner(env, {
      section: (id, lines) => { if (!cancelled) setSection(id, lines) },
      progress: (text) => setProgress(text),
      shouldStop: () => stopRef.current,
      confirm: async (message) => window.confirm(message),
    })
    // The app's own cleanup of scratch leftovers (leftovers.ts) leaves everything alone while this page is open.
    const letGo = holdPageLock(env.navigator.locks)
    // Leaving the page (a reload, a closed tab): ask for the scratch databases to be deleted. A page that goes into the back/forward
    // cache comes back as it was, so it keeps them.
    const onPageHide = (event: PageTransitionEvent) => { if (!event.persisted) made.leaving() }
    window.addEventListener('pagehide', onPageHide)
    void made.open().then(() => {
      if (cancelled) return
      setRunner(made)
      setReady(true)
    })
    return () => {
      cancelled = true
      window.removeEventListener('pagehide', onPageHide)
      letGo()
    }
  }, [env, setSection])

  const run = async (kind: Exclude<Busy, null>, work: (runner: Runner) => Promise<void>) => {
    if (busy || !ready || !runner) return
    stopRef.current = false
    setNote('')
    setProgress('')
    setBusy(kind)
    try {
      await work(runner)
    } catch (error) {
      setNote(`Stopped by an error: ${describeError(error)}`)
    } finally {
      setBusy(null)
      setFinished((count) => count + 1)
    }
  }

  const copy = async () => {
    const outcome = await copyReport(report, navigator, () => selectAndCopyFromTextarea(areaRef.current))
    setNote(outcome === 'copied' ? COPIED_MESSAGE : SELECTED_MESSAGE)
  }

  const locked = busy !== null || !ready

  return (
    <main className="storage-check" data-state={busy ? 'busy' : ready ? 'ready' : 'opening'} data-finished={finished}>
      <h1>Storage check</h1>
      <p>
        Measures what this device can store. It uses only its own scratch databases ({SCRATCH_PREFIX}.*), which it deletes
        when each check finishes. It never writes to your memoirs and does not read them; it looks at which databases
        exist and at the library's layout flag and, only if the library is missing from the list while the old database is
        listed, at whether the old record is the small marker the migration leaves (it reads that record and keeps nothing of it). Close other apps first. The size probe goes up to{' '}
        {WALL_DEFAULT_STEPS_MIB[WALL_DEFAULT_STEPS_MIB.length - 1]} MiB, one step at a time, and can make a phone reload the page;
        if that happens, the last line it reached is kept below.
      </p>
      <p>
        To open this page, add <code>#storage-check</code> to the address and reload. In a native build, use the developer
        tools console: <code>location.hash='#storage-check'; location.reload()</code> (on iOS the web view must be inspectable).
      </p>

      <div className="storage-check-actions">
        <button type="button" onClick={() => run('everything', (r) => r.everything({ heavy, memoirs }))} disabled={locked}>Run everything</button>
        <button type="button" onClick={() => run('quick', async (r) => { await r.quick(); await r.listing(); await r.estimate() })} disabled={locked}>Run quick checks</button>
        <button type="button" onClick={() => run('wall', (r) => r.wall(heavy))} disabled={locked}>Run size probe</button>
        <label>
          <input type="checkbox" checked={heavy} onChange={(event) => setHeavy(event.target.checked)} disabled={locked} />{' '}
          Also try {WALL_HEAVY_STEP_MIB} MiB (needs a lot of memory)
        </label>
        <span className="storage-check-library">
          <label>
            Memoirs{' '}
            <select value={memoirs} onChange={(event) => setMemoirs(Number(event.target.value))} disabled={locked}>
              {SIZES.map((n) => <option key={n} value={n}>{n}{n >= 100 ? ' (heavy)' : ''}</option>)}
            </select>
          </label>
          <button type="button" onClick={() => run('migration', (r) => r.migration(memoirs))} disabled={locked}>Run migration and backup</button>
          <button type="button" onClick={() => run('library', (r) => r.library(memoirs))} disabled={locked}>Run library measurement</button>
        </span>
        <button type="button" onClick={() => { stopRef.current = true }} disabled={busy === null}>Stop</button>
        <button type="button" onClick={copy} disabled={!ready}>Copy results</button>
      </div>

      <p role="status" aria-live="polite" className="storage-check-note">{busy ? `Running ${busy}${progress ? `: ${progress}` : ''}...` : !ready ? 'Clearing old scratch databases...' : note}</p>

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
