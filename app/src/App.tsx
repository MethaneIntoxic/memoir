import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import './styles/index.css'
import {
  MAX_CLIENT_ASSETS,
  MAX_CLIENT_PAYLOAD_BYTES,
  MAX_VISION_ASSETS,
  sanitizeImagesBatch,
} from './memoir/assets.ts'
import {
  createMemoirDraft,
  hasUnsavedComposeWork,
  isDraftUnsaved,
  moveMemoirSection,
  resolveDraftAfterSave,
  type SectionField,
  updateMemoir,
  updateMemoirDay,
  updateMemoirSection,
  upsertMemoirInArchive,
} from './memoir/document.ts'
import {
  exportInstagramSlides,
  exportMemoirDiagnostics,
  exportMemoirHtml,
  exportPortableMemoir,
  importPortableMemoirFile,
  openMemoirPrintPreview,
  prepareCinemaReelFile,
  prepareContactSheetPosterFile,
  prepareInstagramSlideFiles,
} from './memoir/export.ts'
import {
  describeGenerationFailure,
  startComposeGeneration,
  type ComposeGenerationProgress,
} from './memoir/generation.ts'
import { msUntilNextLocalDay, resolveComposeDay } from './memoir/day-date.ts'
import { describePrivacyNote } from './memoir/privacy.ts'
import { createSampleFilmRollMemoir } from './memoir/sample-roll.ts'
import { clearArchiveStorage, readApiBase, readArchive, writeApiBase, writeArchive } from './memoir/storage.ts'
import type { Asset, Memoir, MemoirMusicTrack, Theme, Tone } from './memoir/types.ts'
import { normalizeApiBase, parseRewriteText } from './memoir/validation.ts'
import { getRuntimePlatform, readRuntimeHealth, rewriteWithRuntime, type RuntimeHealth } from './platform/runtime-adapter.ts'
import { ArchiveScreen } from './memoir/ui/ArchiveScreen.tsx'
import { ComposeScreen } from './memoir/ui/ComposeScreen.tsx'
import { MemoirShell, type MemoirView } from './memoir/ui/MemoirShell.tsx'
import { ReaderScreen } from './memoir/ui/ReaderScreen.tsx'
import { readHealthState } from './memoir/ui/health.ts'

const EditorScreen = lazy(() => import('./memoir/ui/EditorScreen.tsx').then((mod) => ({ default: mod.EditorScreen })))
const SettingsScreen = lazy(() => import('./memoir/ui/SettingsScreen.tsx').then((mod) => ({ default: mod.SettingsScreen })))
const ShareExportDialog = lazy(() => import('./memoir/ui/ShareExportDialog.tsx').then((mod) => ({ default: mod.ShareExportDialog })))
const ConfirmClearDialog = lazy(() => import('./memoir/ui/ConfirmClearDialog.tsx').then((mod) => ({ default: mod.ConfirmClearDialog })))

const DEFAULT_THEME: Theme = 'soft-archive'
const CHECKING_HEALTH = 'Checking the writing model…'
const EXPORT_STAMP_PREF_KEY = 'memoir.pref.export-stamp'

function readExportStampPref(): boolean {
  try {
    return typeof window === 'undefined' || window.localStorage.getItem(EXPORT_STAMP_PREF_KEY) !== '0'
  } catch {
    return true
  }
}

function createIdleGenerationProgress(): ComposeGenerationProgress {
  return {
    mode: 'jobs',
    jobId: null,
    status: 'idle',
    stage: 'idle',
    progressPct: 0,
    label: 'Idle',
  }
}

function describeLocalAiHealth(payload: RuntimeHealth): string {
  const { available, modelInstalled, model, runtime, platform, phase } = payload

  // Keep these sentences plain: they are shown as-is in Settings and on the New memoir screen.
  // readHealthState() classifies them by the words "ready", "checking" and "preparing".
  if (phase === 'copying' || phase === 'verifying' || phase === 'loading') {
    return `Preparing the writing model on this device${payload.progressPct === undefined ? '' : ` (${payload.progressPct}%)`}`
  }

  if (available && modelInstalled) {
    if (runtime === 'cloudflare-workers-ai') {
      return 'Ready. Your photos are sent once to write the story and are not stored.'
    }
    return `Ready. Writing with ${model}.`
  }

  if (available) {
    if (runtime === 'embedded-llama') {
      return `The built-in writing model (${model}) could not load. You'll get a simpler draft.`
    }

    return `The local AI server is running, but ${model} isn't installed. You'll get a simpler draft.`
  }

  if (runtime === 'embedded-llama') {
    return "The built-in writing model isn't available. You'll get a simpler draft."
  }

  if (platform === 'android' || platform === 'ios') {
    return `The on-device writing model isn't available (${payload.reason || 'native runtime unavailable'}). Nothing is sent to a server.`
  }

  return "The local AI server isn't running. You'll get a simpler draft."
}

function isDebugUiEnabled(): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  if (window.memoirDesktop?.packaged) {
    return false
  }

  try {
    const params = new URLSearchParams(window.location.search)
    return params.get('debug') === '1' || window.localStorage.getItem('memoir-debug') === '1'
  } catch {
    return false
  }
}

function App() {
  const [view, setView] = useState<MemoirView>('archive')
  const [memoirs, setMemoirs] = useState<Memoir[]>([])
  const [archiveReady, setArchiveReady] = useState(false)
  const [assets, setAssets] = useState<Asset[]>([])
  const [tone, setTone] = useState<Tone>('romantic')
  const [notes, setNotes] = useState('')
  const [musicCue, setMusicCue] = useState('')
  const [musicTrack, setMusicTrack] = useState<MemoirMusicTrack | null>(null)
  // The date the person typed. While it is null the date follows the photos.
  const [dayDateOverride, setDayDateOverride] = useState<string | null>(null)
  // Bumped at local midnight and when the tab comes back, so an automatic date is worked out again.
  const [, setClockTick] = useState(0)
  const [draft, setDraft] = useState<Memoir | null>(null)
  const [apiBase, setApiBase] = useState(() => readApiBase())
  // The health answer belongs to the API base it was asked of. Anything else reads as "checking".
  const [healthResult, setHealthResult] = useState<{ apiBase: string; runtimeKind: string; text: string } | null>(null)
  const [isGenerating, setIsGenerating] = useState(false)
  const [stage, setStage] = useState('Idle')
  const [generationProgress, setGenerationProgress] = useState<ComposeGenerationProgress>(() => createIdleGenerationProgress())
  const [busySection, setBusySection] = useState('')
  const [healthRefresh, setHealthRefresh] = useState(0)
  const [shareOpen, setShareOpen] = useState(false)
  const [clearConfirmationOpen, setClearConfirmationOpen] = useState(false)
  const [autoOpenCinema, setAutoOpenCinema] = useState(false)
  const [includeExportStamp, setIncludeExportStamp] = useState(() => readExportStampPref())
  const [toast, setToast] = useState<{ message: string; isError: boolean } | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const generationRunId = useRef(0)
  const generationAbort = useRef<AbortController | null>(null)
  const resolvedApiBase = useMemo(() => normalizeApiBase(apiBase), [apiBase])
  const currentHealth = healthResult?.apiBase === resolvedApiBase ? healthResult : null
  const health = currentHealth?.text ?? CHECKING_HEALTH
  const runtimeKind = currentHealth?.runtimeKind ?? ''
  const showDebugUi = useMemo(() => isDebugUiEnabled(), [])
  // Cheap, and worked out on every render so that a re-render after midnight picks up the new day.
  const { day: composeDay, problem: composeDayError } = resolveComposeDay(dayDateOverride, assets)
  const currentAssetMap = useMemo(
    () => new Map((draft?.assets || []).map((asset) => [asset.id, asset])),
    [draft],
  )
  // A draft is saved only while it is the very same object as its archive entry.
  const hasUnsavedDraft = isDraftUnsaved(draft, memoirs)
  const hasUnsavedCompose = hasUnsavedComposeWork({
    draft, assets, notes, musicCue, musicTrack, typedDay: dayDateOverride,
  })

  // Async work (importing, saving, clearing) checks the latest state, not what it captured when it started.
  const memoirsRef = useRef<Memoir[]>(memoirs)
  const liveStateRef = useRef({ hasUnsavedDraft, hasUnsavedCompose, isGenerating })
  useEffect(() => {
    memoirsRef.current = memoirs
    liveStateRef.current = { hasUnsavedDraft, hasUnsavedCompose, isGenerating }
  })

  const healthState = readHealthState(health)

  const showToast = useCallback((message: string, isError = false) => {
    setToast({ message, isError })
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, isError ? 5200 : 2600)
  }, [])

  // Each screen starts at the top.
  useEffect(() => {
    window.scrollTo({ top: 0 })
  }, [view])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (view !== 'compose') return
    const refresh = () => setClockTick((tick) => tick + 1)
    let timer = 0
    const arm = () => {
      timer = window.setTimeout(() => {
        refresh()
        arm()
      }, msUntilNextLocalDay())
    }
    arm()
    const onVisible = () => {
      if (document.visibilityState === 'visible') refresh()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [view])

  useEffect(() => {
    writeApiBase(resolvedApiBase)
  }, [resolvedApiBase])

  useEffect(() => {
    if (!hasUnsavedDraft && !hasUnsavedCompose) return
    const guardUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', guardUnload)
    return () => window.removeEventListener('beforeunload', guardUnload)
  }, [hasUnsavedCompose, hasUnsavedDraft])

  useEffect(() => {
    let cancelled = false

    void readArchive()
      .then((storedMemoirs) => {
        if (cancelled) {
          return
        }

        setMemoirs((currentMemoirs) =>
          currentMemoirs.reduce(
            (mergedMemoirs, currentMemoir) => upsertMemoirInArchive(mergedMemoirs, currentMemoir),
            storedMemoirs,
          ),
        )
        setArchiveReady(true)
      })
      .catch(() => {
        if (cancelled) {
          return
        }

        setArchiveReady(true)
        setStage((currentStage) => (currentStage === 'Idle' ? 'Archive unavailable' : currentStage))
      })

    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false

    // A response for an API base that is no longer current is ignored (the cleanup sets `cancelled`).
    readRuntimeHealth(resolvedApiBase)
      .then((payload) => {
        if (!cancelled) {
          setHealthResult({
            apiBase: resolvedApiBase,
            runtimeKind: payload.runtime || '',
            text: describeLocalAiHealth(payload),
          })
        }
      })
      .catch(() => {
        if (!cancelled) {
          // Forget what the last server said about itself.
          setHealthResult({
            apiBase: resolvedApiBase,
            runtimeKind: '',
            text: "Couldn't reach the writing model. Nothing was sent.",
          })
        }
      })

    return () => {
      cancelled = true
    }
  }, [resolvedApiBase, healthRefresh])

  const ingestImageFiles = useCallback(
    async (incomingFiles: File[]) => {
      const remainingSlots = MAX_CLIENT_ASSETS - assets.length
      if (remainingSlots <= 0) {
        setStage(`You can add up to ${MAX_CLIENT_ASSETS} photos`)
        showToast(`A memoir can have up to ${MAX_CLIENT_ASSETS} photos.`)
        return
      }
      const skipped = incomingFiles.length - remainingSlots
      const files = incomingFiles.slice(0, Math.max(0, remainingSlots))
      if (!files.length) {
        return
      }

      setGenerationProgress(createIdleGenerationProgress())
      setStage('Preparing photos')

      try {
        const nextAssets = await sanitizeImagesBatch(files, 3)
        setAssets((currentAssets) => [...currentAssets, ...nextAssets].slice(0, MAX_CLIENT_ASSETS))
        const nextCount = Math.min(MAX_CLIENT_ASSETS, assets.length + nextAssets.length)
        setStage(
          nextCount > MAX_VISION_ASSETS
            ? `${nextCount} photos added. The first ${MAX_VISION_ASSETS} are looked at in detail.`
            : `${nextCount} ${nextCount === 1 ? 'photo' : 'photos'} added`,
        )
        if (skipped > 0) {
          showToast(`Added ${nextAssets.length}. A memoir can have up to ${MAX_CLIENT_ASSETS} photos.`)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Those photos couldn't be added. Try different files."
        setStage(message)
        showToast(message, true)
      }
    },
    [assets.length, showToast],
  )

  async function handleFiles(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files || [])
    event.target.value = ''
    await ingestImageFiles(files)
  }

  function removeAsset(assetId: string) {
    if (isGenerating) {
      return
    }

    setAssets((currentAssets) => currentAssets.filter((asset) => asset.id !== assetId))
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Photo removed')
  }

  function moveAsset(assetId: string, direction: -1 | 1) {
    if (isGenerating) {
      return
    }

    setAssets((currentAssets) => {
      const currentIndex = currentAssets.findIndex((asset) => asset.id === assetId)
      const nextIndex = currentIndex + direction
      if (currentIndex < 0 || nextIndex < 0 || nextIndex >= currentAssets.length) {
        return currentAssets
      }

      const reordered = [...currentAssets]
      const [asset] = reordered.splice(currentIndex, 1)
      reordered.splice(nextIndex, 0, asset)
      return reordered
    })
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Photo order updated')
  }

  function reorderAsset(fromIndex: number, toIndex: number) {
    if (isGenerating || fromIndex === toIndex) {
      return
    }

    setAssets((currentAssets) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= currentAssets.length ||
        toIndex >= currentAssets.length
      ) {
        return currentAssets
      }
      const next = [...currentAssets]
      const [moved] = next.splice(fromIndex, 1)
      if (!moved) return currentAssets
      next.splice(toIndex, 0, moved)
      return next
    })
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Photo order updated')
  }

  async function handleGenerate() {
    if (assets.length < 3) {
      setStage('Pick at least 3 photos to generate a memoir')
      return
    }
    // Worked out again now: a form left open past midnight must not keep yesterday's automatic date.
    const { day: submittedDay, problem: dayProblem } = resolveComposeDay(dayDateOverride, assets)
    if (dayProblem) {
      setStage(dayProblem)
      return
    }

    const payloadBytes = JSON.stringify({ assets, tone, notes, musicCue }).length
    if (payloadBytes > MAX_CLIENT_PAYLOAD_BYTES) {
      setStage('Selected photos are still too large. Remove a few and try again.')
      showToast('These photos are too large together. Remove one or two and try again.', true)
      return
    }

    const runId = generationRunId.current + 1
    const controller = new AbortController()
    generationRunId.current = runId
    generationAbort.current = controller
    setIsGenerating(true)
    setGenerationProgress({
      mode: 'jobs',
      jobId: null,
      status: 'running',
      stage: 'queued',
      progressPct: 2,
      label: 'Getting started',
    })
    setStage('Writing your story')

    try {
      const payload = await startComposeGeneration({
        apiBase: resolvedApiBase,
        assets,
        tone,
        notes,
        musicCue,
        signal: controller.signal,
        onProgress(progress) {
          if (generationRunId.current === runId) {
            setGenerationProgress(progress)
            setStage(progress.label)
          }
        },
      })

      if (generationRunId.current !== runId || controller.signal.aborted) {
        return
      }

      const memoir = createMemoirDraft({
        assets,
        tone,
        theme: DEFAULT_THEME,
        notes,
        musicCue,
        musicTrack,
        dayDate: submittedDay,
        payload,
      })

      setDraft(memoir)
      setView('reader')
      setStage('Your story is ready. It is not saved yet.')
    } catch (error) {
      if (generationRunId.current !== runId) {
        return
      }

      const message = describeGenerationFailure(error)
      setGenerationProgress((current) => ({
        ...current,
        status: controller.signal.aborted ? 'cancelled' : 'failed',
        label: controller.signal.aborted ? 'Generation cancelled' : message,
      }))
      setStage(controller.signal.aborted ? 'Generation cancelled' : message)
    } finally {
      if (generationRunId.current === runId) {
        setIsGenerating(false)
        generationAbort.current = null
      }
    }
  }

  function cancelGeneration() {
    generationRunId.current += 1
    generationAbort.current?.abort()
    generationAbort.current = null
    setIsGenerating(false)
    setGenerationProgress((current) => ({
      ...current,
      status: 'cancelled',
      label: 'Generation cancelled',
    }))
    setStage('Generation cancelled')
  }

  async function persistMemoir() {
    if (!draft) {
      return
    }

    // Persist a snapshot. Edits made while storage is writing must not be overwritten,
    // so the live draft is only replaced if it is still the one that was saved.
    const savedFrom = draft
    const nextSavedDraft = updateMemoir(savedFrom, {})
    const next = upsertMemoirInArchive(memoirsRef.current, nextSavedDraft)

    try {
      await writeArchive(next)
      setMemoirs((currentMemoirs) => upsertMemoirInArchive(currentMemoirs, nextSavedDraft))
      setArchiveReady(true)
      setDraft((liveDraft) => resolveDraftAfterSave(liveDraft, savedFrom, nextSavedDraft))
      setStage('Saved to your library')
      showToast('Saved to your library')
    } catch {
      setStage('Save failed')
      showToast("Couldn't save. Your browser may be out of storage space.", true)
    }
  }

  // Returns whether the memoir was opened (false when the user kept their unsaved work).
  function openMemoir(memoir: Memoir): boolean {
    // Re-opening the memoir that's already open keeps its pending edits.
    if (draft?.id === memoir.id) {
      setView('reader')
      return true
    }
    if ((hasUnsavedCompose || (hasUnsavedDraft && draft?.id !== memoir.id))
      && !window.confirm('Discard unsaved changes and open this memoir?')) {
      return false
    }
    if (isGenerating) {
      cancelGeneration()
    }

    setDraft(memoir)
    setView('reader')
    setGenerationProgress(createIdleGenerationProgress())
    setStage(`Opened ${memoir.title}`)
    return true
  }

  function playMemoirCinema(memoir: Memoir) {
    if (openMemoir(memoir)) {
      setAutoOpenCinema(true)
    }
  }

  function openSampleRoll() {
    if ((hasUnsavedCompose || hasUnsavedDraft)
      && !window.confirm('Discard unsaved changes and open this memoir?')) {
      return
    }
    if (isGenerating) {
      cancelGeneration()
    }

    const sample = createSampleFilmRollMemoir()
    setDraft(sample)
    setGenerationProgress(createIdleGenerationProgress())
    setView('reader')
    setStage('Example memoir opened')
  }

  async function deleteMemoir(memoirId: string) {
    const target = memoirs.find((entry) => entry.id === memoirId)
    if (!target || !window.confirm(`Delete "${target.title}" from this device?`)) {
      return
    }

    const next = memoirs.filter((entry) => entry.id !== memoirId)
    try {
      await writeArchive(next)
      setMemoirs(next)
      if (draft?.id === memoirId) {
        setDraft(null)
      }
      setStage('Memoir deleted')
      showToast(`Deleted “${target.title}”`)
    } catch {
      setStage('Delete failed')
      showToast("Couldn't delete that memoir. Try again.", true)
    }
  }

  function moveSection(sectionId: string, direction: -1 | 1) {
    if (!draft) {
      return
    }

    setDraft(moveMemoirSection(draft, sectionId, direction))
  }

  function startNewMemoir() {
    if ((hasUnsavedCompose || hasUnsavedDraft)
      && !window.confirm('Discard unsaved changes and start a new memoir?')) {
      return
    }
    if (isGenerating) {
      cancelGeneration()
    }

    setAssets([])
    setNotes('')
    setMusicCue('')
    setMusicTrack(null)
    setDayDateOverride(null)
    setTone('romantic')
    setDraft(null)
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Idle')
    setView('compose')
  }

  async function clearArchive() {
    try {
      await clearArchiveStorage()
      // Only an unchanged copy of an archive entry goes with the archive. A memoir with
      // unsaved work (a fresh story, an opened example, edits to a saved memoir) stays open,
      // and shows up as unsaved once the archive is empty.
      const archived = memoirsRef.current
      setMemoirs([])
      setArchiveReady(true)
      setDraft((liveDraft) => (liveDraft && !isDraftUnsaved(liveDraft, archived) ? null : liveDraft))
      setView('archive')
      setGenerationProgress(createIdleGenerationProgress())
      setStage('All memoirs deleted')
      showToast('All memoirs deleted')
    } catch {
      setStage('Delete failed')
      showToast("Couldn't delete your memoirs. Try again.", true)
    }
  }

  function requestClearArchive() {
    if (memoirs.length > 0) {
      setClearConfirmationOpen(true)
    }
  }

  async function confirmClearArchive() {
    setClearConfirmationOpen(false)
    await clearArchive()
  }

  async function handlePortableImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) {
      return
    }

    let importedMemoir: Memoir
    try {
      importedMemoir = await importPortableMemoirFile(file)
    } catch (error) {
      setStage(error instanceof Error ? error.message : 'Import failed')
      showToast("That file couldn't be opened. Make sure it's a .memoir file exported from Memoir.", true)
      return
    }

    // Importing opens the memoir, so it needs the same guard as openMemoir. The file took a
    // while to read, so this checks the state as it is now, then opens the memoir with no
    // wait in between.
    const live = liveStateRef.current
    if ((live.hasUnsavedCompose || live.hasUnsavedDraft)
      && !window.confirm('Discard unsaved changes and open this memoir?')) {
      return
    }
    if (live.isGenerating) {
      cancelGeneration()
    }

    setDraft(importedMemoir)
    setGenerationProgress(createIdleGenerationProgress())
    setView('reader')

    try {
      await writeArchive(upsertMemoirInArchive(memoirsRef.current, importedMemoir))
      // The same object goes into the archive, so the imported memoir reads as saved.
      setMemoirs((currentMemoirs) => upsertMemoirInArchive(currentMemoirs, importedMemoir))
      setArchiveReady(true)
      setStage('Memoir imported')
      showToast(`Imported “${importedMemoir.title}”`)
    } catch {
      setStage('Memoir opened, not saved')
      showToast("Opened it, but couldn't save it to your library. Use Save to try again.", true)
    }
  }

  async function rewriteSection(sectionId: string, field: SectionField) {
    if (!draft) {
      return
    }

    const target = draft.sections.find((section) => section.id === sectionId)
    if (!target) {
      return
    }

    setBusySection(sectionId)
    try {
      const text = parseRewriteText(
        await rewriteWithRuntime({
          apiBase: resolvedApiBase,
          tone: draft.tone,
          text: target[field],
        }),
      )
      if (!text) {
        throw new Error('Section rewrite returned invalid text')
      }

      setDraft((currentDraft) =>
        currentDraft ? updateMemoirSection(currentDraft, sectionId, field, text) : currentDraft,
      )
      setStage('Rewritten')
      showToast(field === 'caption' ? 'Caption rewritten' : 'Text rewritten')
    } catch (error) {
      const message = describeGenerationFailure(error)
      setStage(message)
      showToast(message, true)
    } finally {
      setBusySection('')
    }
  }

  function updateDraftAccentColor(hex: string) {
    if (draft) {
      setDraft(updateMemoir(draft, { theme: 'photo-chroma', accentColor: hex }))
    }
  }

  function toggleExportStamp() {
    setIncludeExportStamp((current) => {
      const next = !current
      try {
        window.localStorage.setItem(EXPORT_STAMP_PREF_KEY, next ? '1' : '0')
      } catch {
        // Ignore storage write error
      }
      return next
    })
  }

  async function exportHtml() {
    if (draft) {
      await exportMemoirHtml(draft, { includeStamp: includeExportStamp })
      setStage('Web page saved')
    }
  }

  async function exportPortable() {
    if (draft) {
      await exportPortableMemoir(draft)
      setStage('Backup file saved')
    }
  }

  async function exportInstagramZip() {
    if (!draft) {
      return
    }

    try {
      await exportInstagramSlides(draft, { includeStamp: includeExportStamp })
      setStage('Images saved')
    } catch (error) {
      setStage(error instanceof Error ? error.message : 'Instagram slide export failed')
      throw error
    }
  }

  async function prepareSlidesForTray() {
    if (!draft) {
      throw new Error('no-active-memoir')
    }
    const files = await prepareInstagramSlideFiles(draft, { includeStamp: includeExportStamp })
    setStage('Images ready')
    return files
  }

  async function preparePosterForTray() {
    if (!draft) {
      throw new Error('no-active-memoir')
    }
    const file = await prepareContactSheetPosterFile(draft, { includeStamp: includeExportStamp })
    setStage('Poster ready')
    return file
  }

  async function prepareReelForTray(onProgress?: (pct: number) => void) {
    if (!draft) {
      throw new Error('no-active-memoir')
    }
    const file = await prepareCinemaReelFile(draft, onProgress, { includeStamp: includeExportStamp })
    setStage('Video ready')
    return file
  }

  async function printPdf() {
    if (draft) {
      const opened = await openMemoirPrintPreview(draft, { includeStamp: includeExportStamp })
      setStage(opened ? 'Print preview opened' : 'Print preview was blocked')
      if (!opened) {
        throw new Error('print-preview-blocked')
      }
    }
  }

  function openShareDialog() {
    if (draft) {
      setShareOpen(true)
    }
  }

  function refreshLocalAiHealth() {
    setHealthResult(null)
    setHealthRefresh((current) => current + 1)
  }

  async function downloadDiagnostics() {
    if (draft) {
      await exportMemoirDiagnostics(draft)
      setStage('Diagnostics exported')
    }
  }

  const isLikelyHostedWeb =
    typeof window !== 'undefined' &&
    !window.memoirDesktop?.packaged &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1' &&
    window.location.hostname !== ''
  const isEdgeAi = runtimeKind === 'cloudflare-workers-ai' || (!runtimeKind && isLikelyHostedWeb)
  const privacyNote = describePrivacyNote({
    runtime: runtimeKind,
    platform: getRuntimePlatform(),
    packagedDesktop: typeof window !== 'undefined' && window.memoirDesktop?.packaged === true,
    apiBase: resolvedApiBase,
    pageHostname: typeof window !== 'undefined' ? window.location.hostname : '',
  })
  const goToLibrary = () => setView('archive')

  return (
    <>
      <MemoirShell
        view={view}
        stage={stage}
        isModalOpen={shareOpen || clearConfirmationOpen}
        onLibrary={goToLibrary}
        onCreate={startNewMemoir}
        onSettings={() => setView('settings')}
      >
        {draft && hasUnsavedDraft && (view === 'archive' || view === 'settings') ? (
          <div className="resume-bar" role="region" aria-label="Unsaved memoir">
            <p>
              <strong>{draft.title}</strong> isn't saved yet.
            </p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setView('reader')}>
              Go back to it
            </button>
          </div>
        ) : null}
        {view === 'archive' ? (
          <ArchiveScreen
            archiveReady={archiveReady}
            isEdgeAi={isEdgeAi}
            privacyNote={privacyNote}
            memoirs={memoirs}
            onCreate={startNewMemoir}
            onOpen={openMemoir}
            onPlayCinema={playMemoirCinema}
            onOpenSampleRoll={openSampleRoll}
            onDeleteMemoir={(memoirId) => void deleteMemoir(memoirId)}
            onImport={handlePortableImport}
          />
        ) : null}

        {view === 'compose' ? (
          <ComposeScreen
            assets={assets}
            tone={tone}
            notes={notes}
            musicCue={musicCue}
            musicTrack={musicTrack}
            dayDate={composeDay}
            dayDateError={composeDayError}
            apiBase={apiBase}
            runtimeNote={healthState === 'warning' ? health : null}
            showAdvancedRuntimeSettings={showDebugUi}
            isGenerating={isGenerating}
            generationProgress={generationProgress}
            onBack={goToLibrary}
            onFiles={handleFiles}
            onDropFiles={(files) => void ingestImageFiles(files)}
            onRemoveAsset={removeAsset}
            onMoveAsset={moveAsset}
            onReorderAsset={reorderAsset}
            onToneChange={setTone}
            onNotesChange={setNotes}
            onMusicCueChange={setMusicCue}
            onMusicTrackChange={setMusicTrack}
            onDayDateChange={setDayDateOverride}
            onApiBaseChange={setApiBase}
            onGenerate={handleGenerate}
            onCancel={cancelGeneration}
            onToast={showToast}
          />
        ) : null}

        {view === 'editor' && draft ? (
          <Suspense fallback={null}>
            <EditorScreen
              draft={draft}
              currentAssetMap={currentAssetMap}
              busySection={busySection}
              hasUnsavedChanges={hasUnsavedDraft}
              showDebugUi={showDebugUi}
              onDone={() => setView('reader')}
              onDayChange={(day) => setDraft(updateMemoirDay(draft, day))}
              onTitleChange={(title) => setDraft(updateMemoir(draft, { title }))}
              onSummaryChange={(summary) => setDraft(updateMemoir(draft, { summary }))}
              onQuoteChange={(quote) => setDraft(updateMemoir(draft, { quote }))}
              onNotesChange={(nextNotes) => setDraft(updateMemoir(draft, { notes: nextNotes }))}
              onMusicCueChange={(nextCue) => setDraft(updateMemoir(draft, { musicCue: nextCue }))}
              onMusicTrackChange={(nextTrack) =>
                setDraft(updateMemoir(draft, { musicTrack: nextTrack ?? undefined }))
              }
              onSectionChange={(sectionId, field, value) => setDraft(updateMemoirSection(draft, sectionId, field, value))}
              onRewriteSection={rewriteSection}
              onMoveSection={moveSection}
              onSave={persistMemoir}
              onDiagnostics={downloadDiagnostics}
            />
          </Suspense>
        ) : null}

        {view === 'reader' && draft ? (
          <ReaderScreen
            draft={draft}
            isSaved={!hasUnsavedDraft}
            autoOpenCinema={autoOpenCinema}
            onClearAutoCinema={() => setAutoOpenCinema(false)}
            onBack={goToLibrary}
            onEdit={() => setView('editor')}
            onSave={persistMemoir}
            onShare={openShareDialog}
            onSelectChromaAccent={updateDraftAccentColor}
            onToast={showToast}
          />
        ) : null}

        {view === 'settings' ? (
          <Suspense fallback={null}>
            <SettingsScreen
              health={health}
              healthState={healthState}
              isEdgeAi={isEdgeAi}
              privacyNote={privacyNote}
              memoirCount={memoirs.length}
              showDebugUi={showDebugUi}
              hasDraft={draft !== null}
              onRefreshHealth={refreshLocalAiHealth}
              onImport={handlePortableImport}
              onOpenSampleRoll={openSampleRoll}
              onExportDiagnostics={downloadDiagnostics}
              onRequestClearArchive={requestClearArchive}
            />
          </Suspense>
        ) : null}
      </MemoirShell>

      {shareOpen && draft ? (
        <Suspense fallback={null}>
          <ShareExportDialog
            memoirTitle={draft.title}
            includeExportStamp={includeExportStamp}
            onToggleExportStamp={toggleExportStamp}
            onClose={() => setShareOpen(false)}
            onPrintPdf={printPdf}
            onExportHtml={exportHtml}
            onExportPortable={exportPortable}
            onExportSlidesZip={exportInstagramZip}
            onPrepareSlides={prepareSlidesForTray}
            onPreparePoster={preparePosterForTray}
            onPrepareReel={prepareReelForTray}
          />
        </Suspense>
      ) : null}

      {clearConfirmationOpen ? (
        <Suspense fallback={null}>
          <ConfirmClearDialog
            memoirCount={memoirs.length}
            onCancel={() => setClearConfirmationOpen(false)}
            onConfirm={() => void confirmClearArchive()}
          />
        </Suspense>
      ) : null}

      {toast ? (
        <div className={toast.isError ? 'toast is-error' : 'toast'} role={toast.isError ? 'alert' : 'status'} aria-live="polite">
          {toast.message}
        </div>
      ) : null}
    </>
  )
}

export default App
