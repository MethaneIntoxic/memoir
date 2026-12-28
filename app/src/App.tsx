import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react'
import './styles/index.css'
import {
  MAX_CLIENT_ASSETS,
  MAX_CLIENT_PAYLOAD_BYTES,
  MAX_VISION_ASSETS,
  MIN_STORY_PHOTOS,
  sanitizeImagesBatch,
} from './memoir/assets.ts'
import {
  applySectionRewrite,
  createMemoirDraft,
  hasUnsavedComposeWork,
  isDraftUnsaved,
  mergeDraftForSave,
  createHandwrittenMemoir,
  deleteMemoirSection,
  replaceMemoirPhoto,
  withStory,
  moveMemoirSection,
  resolveDraftAfterArchiveUpdate,
  resolveDraftAfterDelete,
  resolveDraftAfterSave,
  type SectionRewrite,
  type SectionField,
  addMemoirName,
  addMemoirPhotos,
  bringBackVersion,
  cleanOwnWordsForSave,
  removeMemoirName,
  updateMemoir,
  updateMemoirDay,
  updateMemoirFeeling,
  updateMemoirOwnWords,
  updateMemoirTrip,
  settleCapsule,
  updateMemoirSealedUntil,
  updateMemoirSection,
  upsertMemoirInArchive,
} from './memoir/document.ts'
import { rewriteMayLand, type EditMeta } from './memoir/edit-history.ts'
import {
  exportInstagramSlides,
  exportMemoirDiagnostics,
  exportMemoirHtml,
  exportPortableMemoir,
  importPortableMemoirFile,
  NewerMemoirFileError,
  NoticeMemoirFileError,
  openMemoirPrintPreview,
  prepareCinemaReelFile,
  prepareContactSheetPosterFile,
  prepareInstagramSlideFiles,
} from './memoir/export.ts'
import {
  describeGenerationFailure,
  startComposeGeneration,
  toServerAsset,
  type ComposeGenerationProgress,
} from './memoir/generation.ts'
import {
  createRestoreGuard,
  createSerialQueue,
  describeBackupOutcome,
  describeFileExport,
  describeRestoreOutcome,
  backupSourceWithUnsavedMemoir,
  describeKeptSealed,
  describeSealedSkipped,
  sealedClashKind,
  runLibraryBackup,
  runLibraryRestore,
  RestoreCancelled,
} from './memoir/backup-flow.ts'
import { msUntilNextDayBoundary, msUntilNextUtcDay } from './memoir/day-clock.ts'
import { collectTrips, tripUpdates, type Collection, type TripChange } from './memoir/collection.ts'
import { memoirDay, resolveComposeDay, todayDay } from './memoir/day-date.ts'
import { hasDayDetails, sharedFileDetails } from './memoir/day-details.ts'
import {
  applyPop,
  createHistoryRouter,
  LIBRARY,
  parseHash,
  planNavigation,
  shouldSyncRefusedPop,
  yearChooserDay,
  type HistoryRouter,
  type NavEntry,
  type NavOverlay,
  type NavLocation,
  type ShowPlan,
} from './memoir/navigation.ts'
import { describePrivacyNote } from './memoir/privacy.ts'
import { createSampleFilmRollMemoir } from './memoir/sample-roll.ts'
import { PartialArchiveClearError, readApiBase, writeApiBase, type ArchiveTransform } from './memoir/storage.ts'
import { clearArchiveStorage, getLibraryFacade, updateArchive, type ArchiveView } from './memoir/library-facade.ts'
import { scheduleLibraryMaintenance } from './memoir/library-maintenance.ts'
import { describeNoticeRefusal, describeStorageRefusal } from './memoir/library-facade-copy.ts'
import { StorageGateScreen, StorageNotices } from './memoir/ui/StorageNotices.tsx'
import {
  describeSharedStatus,
  formatLastBackup,
  judgeSpace,
  latestChange,
  writeLastBackupAt,
  type SpaceStatus,
} from './memoir/storage-health.ts'
import {
  askBrowserToKeepLibrary,
  dismissBar,
  focusIsInBar,
  forgetReminderSinceAfterDeleteAll,
  makeAttemptRecorder,
  planStorageUiFromStore,
  switchReminders,
  readPersistenceOnLaunch,
  readReminderMarks,
  recordBackupOutcome,
  refreshSpaceStatus,
  releaseFocusFromBar,
  returnFocusToLibrary,
  syncReminderSince,
} from './memoir/storage-effects.ts'
import { describeBackupReminder, describeReminderLine, describeStorageUse } from './memoir/storage-health-copy.ts'
import { LibraryBackupBar } from './memoir/ui/LibraryBackupBar.tsx'
import {
  chooseMemoirToKeep,
  followDraftAfterEdit,
  isFailureForOpenDraft,
  keepAfterNotice,
  classifySaveError,
  describeSaveFailureLine,
  describeSaveProblem,
  estimateArchiveBytes,
  estimateArchiveBytesWith,
  shouldNudgeBackup,
  type FailedSave,
  type SaveProblemKind,
} from './memoir/save-problem.ts'
import { NoticeBar } from './memoir/ui/NoticeBar.tsx'
import type { Asset, Feeling, Memoir, MemoirMusicTrack, Theme, Tone } from './memoir/types.ts'
import { collectNames, ownNames, suggestNames, type NameFilter, type NameKind } from './memoir/people-places.ts'
import { formatSealDate, isSealed, memoirName, sealDay } from './memoir/capsule.ts'
import { describeBlock, describeUsage, usageStore, usesHostedUsage, useUsage } from './memoir/usage.ts'
import { normalizeApiBase, parseRewriteText } from './memoir/validation.ts'
import { deliverBinaryFile, isNativeMobile } from './platform/export-adapter.ts'
import { isSaveShortcut } from './memoir/keys.ts'
import { startReminderService } from './platform/reminder-adapter.ts'
import { getRuntimePlatform, readRuntimeHealth, rewriteWithRuntime, type RuntimeHealth } from './platform/runtime-adapter.ts'
import { getExtras, replacedCopies, sameContent, TRASH_DAYS, type ComposeWork, type DeletedMemoir, type UnfinishedWork } from './memoir/extras.ts'
import { ArchiveScreen } from './memoir/ui/ArchiveScreen.tsx'
import { ComposeScreen } from './memoir/ui/ComposeScreen.tsx'
import { useEditHistory } from './memoir/ui/useEditHistory.ts'
import { MemoirShell, type MemoirView } from './memoir/ui/MemoirShell.tsx'
import { EarlierVersions } from './memoir/ui/EarlierVersions.tsx'
import { RecentlyDeleted } from './memoir/ui/RecentlyDeleted.tsx'
import { ReaderScreen } from './memoir/ui/ReaderScreen.tsx'
import { useUnfinishedWork } from './memoir/ui/useUnfinishedWork.ts'
import { useCatchUp } from './memoir/ui/useCatchUp.ts'
import { useToday } from './memoir/ui/useToday.ts'
import { useOfflineWritingNote } from './memoir/ui/useOnline.ts'
import { UsageMeter } from './memoir/ui/UsageMeter.tsx'
import { readHealthState } from './memoir/ui/health.ts'
import type { BackupNotice } from './memoir/ui/SettingsScreen.tsx'

const EditorScreen = lazy(() => import('./memoir/ui/EditorScreen.tsx').then((mod) => ({ default: mod.EditorScreen })))
const LookBackScreen = lazy(() => import('./memoir/ui/LookBackScreen.tsx').then((mod) => ({ default: mod.LookBackScreen })))
const CollectionScreen = lazy(() => import('./memoir/ui/CollectionScreen.tsx').then((mod) => ({ default: mod.CollectionScreen })))
const CatchUpScreen = lazy(() => import('./memoir/ui/CatchUpScreen.tsx').then((mod) => ({ default: mod.CatchUpScreen })))
const SettingsScreen = lazy(() => import('./memoir/ui/SettingsScreen.tsx').then((mod) => ({ default: mod.SettingsScreen })))
const ShareExportDialog = lazy(() => import('./memoir/ui/ShareExportDialog.tsx').then((mod) => ({ default: mod.ShareExportDialog })))
const UnlockBackupDialog = lazy(() => import('./memoir/ui/UnlockBackupDialog.tsx').then((mod) => ({ default: mod.UnlockBackupDialog })))
const ConfirmClearDialog = lazy(() => import('./memoir/ui/ConfirmClearDialog.tsx').then((mod) => ({ default: mod.ConfirmClearDialog })))

const DEFAULT_THEME: Theme = 'soft-archive'
const EMPTY_COMPOSE: ComposeWork = { assets: [], tone: 'romantic', notes: '', ownWords: '', musicCue: '', musicTrack: null, typedDay: null }
const CHECKING_HEALTH = 'Checking the writing model…'
type ToastAction = { label: string; run: () => void }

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

/** The screen the address asks for. A saved memoir is opened later, once the library has loaded. */
function readInitialView(): MemoirView {
  if (typeof window === 'undefined') return 'archive'
  const { view } = parseHash(window.location.hash)
  // A memoir opens once the library is in; every other screen can be shown at once.
  return view === 'reader' || view === 'editor' ? 'archive' : view
}

function App() {
  const [view, setView] = useState<MemoirView>(() => readInitialView())
  const [memoirs, setMemoirs] = useState<Memoir[]>([])
  const [damagedCount, setDamagedCount] = useState(0)
  const [archiveCountUnknown, setArchiveCountUnknown] = useState(false)
  const [archiveReady, setArchiveReady] = useState(false)
  // Unsaved work, earlier versions and deleted memoirs, in a database of their own (docs/21). None of it can stop a save.
  const extras = useMemo(() => getExtras(), [])
  const [deleted, setDeleted] = useState<DeletedMemoir[]>([])
  const canClearArchive = archiveCountUnknown || memoirs.length + damagedCount + deleted.length > 0
  // The storage facade (docs/19, 5a) chooses the layout and reports what the person has to be asked or told.
  const library = useMemo(() => getLibraryFacade(), [])
  const libraryState = useSyncExternalStore(library.subscribe, library.state)
  const [storageBusy, setStorageBusy] = useState(false)
  const [assets, setAssets] = useState<Asset[]>([])
  // The memoir the story is being written for, when it is one that is only photos so far.
  const [composeTarget, setComposeTarget] = useState<Memoir | null>(null)
  const [tone, setTone] = useState<Tone>('romantic')
  const [notes, setNotes] = useState('')
  // The person's own line. Kept on the new memoir; never part of a request to the AI.
  const [ownWords, setOwnWords] = useState('')
  // A field the Editor should put the cursor in when it opens (from "Add your own words" in the Reader).
  const [editorFocus, setEditorFocus] = useState<'ownWords' | 'title' | null>(null)
  const [musicCue, setMusicCue] = useState('')
  const [musicTrack, setMusicTrack] = useState<MemoirMusicTrack | null>(null)
  // The date the person typed. While it is null the date follows the photos.
  const [dayDateOverride, setDayDateOverride] = useState<string | null>(null)
  // Bumped at the day boundaries (device midnight, UTC midnight) and when the tab comes back, so an automatic date is worked out again.
  const [, setClockTick] = useState(0)
  const [draft, renderDraft] = useState<Memoir | null>(null)
  const draftRef = useRef<Memoir | null>(null)
  const draftSessionRef = useRef<{ base: Memoir | null }>({ base: null })
  // Undo history of the open editor, in memory only. Every change to the draft goes through setDraft:
  // an `edit` becomes a history step, anything else (a save, a refresh from the archive) keeps the
  // history and swaps the draft's object inside it.
  const { state: historyState, controls: editHistory } = useEditHistory()
  const setDraft = useCallback((next: Memoir | null | ((live: Memoir | null) => Memoir | null), base: Memoir | null = null, edit?: EditMeta) => {
    const prev = draftRef.current
    draftRef.current = typeof next === 'function' ? next(prev) : next
    if (typeof next !== 'function' || !draftRef.current) draftSessionRef.current = { base }
    renderDraft(draftRef.current)
    const live = draftRef.current
    if (live === prev) return
    if (edit && prev && live) editHistory.record(prev, live, edit)
    else editHistory.replace(prev, live)
  }, [editHistory])
  const [apiBase, setApiBase] = useState(() => readApiBase())
  // The health answer belongs to the API base it was asked of. Anything else reads as "checking".
  const [healthResult, setHealthResult] = useState<{ apiBase: string; runtimeKind: string; text: string } | null>(null)
  const [isGenerating, setIsGenerating] = useState(false)
  const [stage, setStage] = useState('Idle')
  const [generationProgress, setGenerationProgress] = useState<ComposeGenerationProgress>(() => createIdleGenerationProgress())
  const [busyRewrite, setBusyRewrite] = useState<SectionRewrite | null>(null)
  const rewritePending = useRef(false)
  const [healthRefresh, setHealthRefresh] = useState(0)
  const [overlay, setOverlay] = useState<NavOverlay | null>(null)
  const [clearing, setClearing] = useState(false)
  // The trip, person, place or year on screen in the `collection` view.
  const [collection, setCollection] = useState<Collection | null>(() => parseHash(window.location.hash).collection ?? null)
  // The device's day, kept current, so a sealed memoir opens by itself at midnight while the app is open.
  const today = useToday()
  // A person or place picked in the Reader: the Library opens filtered to it once.
  const [browseName, setBrowseName] = useState<NameFilter | null>(null)
  const draftSealed = draft !== null && isSealed(draft, today)
  // Names already used in the library (sealed memoirs add none), minus what this day already has.
  const draftPeople = draft?.people
  const draftPlaces = draft?.places
  const browsableNames = useMemo(() => {
    const all = collectNames(memoirs, today)
    return { people: all.people.map((entry) => entry.name), places: all.places.map((entry) => entry.name) }
  }, [memoirs, today])
  const tripNames = useMemo(() => collectTrips(memoirs, today).map(({ name }) => name), [memoirs, today])
  const nameSuggestions = useMemo(() => ({
    people: suggestNames(memoirs, 'people', ownNames({ people: draftPeople }, 'people'), today),
    places: suggestNames(memoirs, 'places', ownNames({ places: draftPlaces }, 'places'), today),
  }), [memoirs, draftPeople, draftPlaces, today])
  const shareOpen = view === 'reader' && draft !== null && !draftSealed && overlay === 'share'
  const clearConfirmationOpen = view === 'settings' && overlay === 'clear'
  const cinemaOpen = view === 'reader' && draft !== null && !draftSealed && overlay === 'cinema'
  const collectionPlaying = view === 'collection' && overlay === 'cinema'
  const chooserDay = view === 'archive' ? yearChooserDay(overlay) : null
  const modal = shareOpen ? 'share' : clearConfirmationOpen ? 'clear' : null
  const modalOpenerRef = useRef<HTMLElement | null>(null)
  const previousModalRef = useRef<typeof modal>(null)
  const [isBackingUp, setIsBackingUp] = useState(false)
  const [isRestoringBackup, setIsRestoringBackup] = useState(false)
  const [backupNotice, setBackupNotice] = useState<BackupNotice | null>(null)
  // A save that failed because the library is too large or the device is full. The edit stays on screen.
  const [saveProblem, setSaveProblem] = useState<{ token: number; kind: FailedSave['kind']; result: BackupNotice | null } | null>(null)
  // The memoir behind the notice. It outlives "Not now", so a backup from Settings still holds the edit.
  const failedSaveRef = useRef<FailedSave | null>(null)
  const saveProblemTokenRef = useRef(0)
  const doneButtonRef = useRef<HTMLButtonElement | null>(null)
  const backingUpRef = useRef(false)
  const libraryBytes = useMemo(() => estimateArchiveBytes(memoirs), [memoirs])
  // Room on the device and the backup reminder (docs/19, 3.12, 3.13). Read from localStorage and `navigator.storage` only: nothing here opens a database.
  // The time of the last backup, of the last share-sheet attempt, and what was dismissed: one value, changed by the functions of `storage-effects.ts`.
  const [marks, setMarks] = useState(() => readReminderMarks())
  const { lastBackupAt, lastAttemptAt, backupSnoozedAt, spaceSnooze, remindersOff } = marks
  const [spaceStatus, setSpaceStatus] = useState<SpaceStatus>({ level: 'unknown', usedBytes: null, freeBytes: null, quotaBytes: null })
  // True when the browser does not keep the library for sure (`persisted()` is false, or it said no when asked), which brings the reminder forward.
  const [persistenceDenied, setPersistenceDenied] = useState(false)
  // Where the focus was when "Back up" was pressed on the Library's bar, and the bar itself, so a bar that goes away does not take the focus with it.
  const libraryBarRef = useRef<HTMLDivElement | null>(null)
  const barHadFocusRef = useRef(false)
  const latestMemoirChange = useMemo(() => latestChange(memoirs), [memoirs])
  const [passwordPrompt, setPasswordPrompt] = useState<{ retry: boolean; answer: (password: string | null) => void } | null>(null)
  // Keep this tab's storage operations and their screen updates in the same order.
  const [queueArchive] = useState(() => createSerialQueue())
  const [restoreGuard] = useState(createRestoreGuard)
  const [includeExportStamp, setIncludeExportStamp] = useState(() => readExportStampPref())
  const [toast, setToast] = useState<{ message: string; isError: boolean; action?: ToastAction } | null>(null)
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
    draft, assets, notes, ownWords, musicCue, musicTrack, typedDay: dayDateOverride,
    target: composeTarget && memoirs.includes(composeTarget) ? composeTarget : null,
  })

  // The example, as it was opened: nothing of the person's is in it, so there is nothing to keep.
  const [untouchedExample, setUntouchedExample] = useState<Memoir | null>(null)
  const composeWork = useMemo<ComposeWork | null>(
    () => (hasUnsavedCompose ? { assets, tone, notes, ownWords, musicCue, musicTrack, typedDay: dayDateOverride, target: composeTarget } : null),
    [composeTarget, hasUnsavedCompose, assets, tone, notes, ownWords, musicCue, musicTrack, dayDateOverride],
  )
  const { noteTaken } = useUnfinishedWork(extras, {
    draft: hasUnsavedDraft && draft !== untouchedExample ? draft : null,
    compose: composeWork,
    draftBase: () => draftSessionRef.current.base,
  })

  // Async work (importing, saving, clearing) checks the latest state, not what it captured when it started.
  const memoirsRef = useRef<Memoir[]>([])
  const archiveWrittenRef = useRef(false)
  const draftId = draft?.id ?? null
  const liveStateRef = useRef({ hasUnsavedDraft, hasUnsavedCompose, isGenerating, draftId, view, archiveReady, canClearArchive })
  useLayoutEffect(() => {
    liveStateRef.current = { hasUnsavedDraft, hasUnsavedCompose, isGenerating, draftId, view, archiveReady, canClearArchive }
  })

  // Back and forward. The router and the saved memoir that the address asked for are set up once, on mount.
  const routerRef = useRef<HistoryRouter | null>(null)
  const pendingRouteRef = useRef<NavLocation | null>(null)
  const archiveLoadFailedRef = useRef(false)
  const handlePopRef = useRef<() => void>(() => {})
  const openRememberedMemoirRef = useRef<(stored: Memoir[], unfinished?: UnfinishedWork | null) => void>(() => {})
  const openFromReminderRef = useRef<() => void>(() => {})
  const persistenceAskedRef = useRef(false)

  // What the browser already says about keeping the library (a returning person asked on an earlier visit).
  useEffect(() => {
    let cancelled = false
    void readPersistenceOnLaunch({ isCancelled: () => cancelled, setDenied: setPersistenceDenied })
    return () => { cancelled = true }
  }, [])

  // The first time this device sees a library with memoirs is where the reminder counts from when there is no backup. A library seen empty
  // forgets it (an older build's Delete all, a clear that finished at launch, the last memoir removed). Not while the empty list may be wrong.
  useEffect(() => {
    syncReminderSince({ archiveReady, memoirs, archiveCountUnknown, damagedCount, loadFailedRef: archiveLoadFailedRef, libraryState })
  }, [archiveReady, memoirs, archiveCountUnknown, damagedCount, libraryState])

  // Room left, read when the Library or Settings is shown and again after the library changes. A read that is out of date is dropped.
  const showsStorage = view === 'archive' || view === 'settings'
  useEffect(() => {
    if (!archiveReady || !showsStorage) return
    let cancelled = false
    void refreshSpaceStatus({ libraryBytes, isCancelled: () => cancelled, setSpaceStatus })
    return () => { cancelled = true }
  }, [archiveReady, showsStorage, libraryBytes])

  const healthState = readHealthState(health)

  // The daily limit, on the hosted site only.
  const platform = getRuntimePlatform()
  const packagedDesktop = typeof window !== 'undefined' && window.memoirDesktop?.packaged === true
  const hostedUsage = usesHostedUsage({
    platform,
    packagedDesktop,
    runtime: runtimeKind,
    apiBase: resolvedApiBase,
    pageOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
  })
  const usage = useUsage(hostedUsage, resolvedApiBase, view)
  const offlineNote = useOfflineWritingNote(
    { platform, packagedDesktop, runtime: runtimeKind, apiBase: resolvedApiBase },
    () => setHealthRefresh((current) => current + 1),
  )
  const memoirLimitNote = describeBlock(usage, 'memoirs')
  const rewriteLimitNote = describeBlock(usage, 'rewrites')
  const rewriteUsage = usage ? describeUsage(usage, 'rewrites') : null
  const rewriteSiteNote = rewriteUsage?.state === 'site-closed' ? rewriteUsage.text : null

  const showToast = useCallback((message: string, isError = false, action?: ToastAction) => {
    setToast({ message, isError, action })
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null)
      toastTimerRef.current = null
    }, action ? 8000 : isError ? 5200 : 2600)
  }, [])

  // Each screen starts at the top, except the Library after a memoir: it is where the person left it. The position is noted while the Library
  // is on screen, because by the time the screen has changed the page is a different height.
  const libraryScrollRef = useRef(0)
  const lastViewRef = useRef(view)
  useLayoutEffect(() => {
    const cameFrom = lastViewRef.current
    lastViewRef.current = view
    const back = view === 'archive' && (cameFrom === 'reader' || cameFrom === 'editor')
    window.scrollTo({ top: back ? libraryScrollRef.current : 0, behavior: 'instant' })
    if (view !== 'archive') return
    const note = () => { libraryScrollRef.current = window.scrollY }
    window.addEventListener('scroll', note, { passive: true })
    return () => window.removeEventListener('scroll', note)
  }, [view])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current)
      }
    }
  }, [])

  // New memoir depends on the device's midnight (today, the suggested date) and on UTC midnight (the latest
  // accepted date). Edit depends on UTC midnight only. Each is worked out again at its own boundary.
  useEffect(() => {
    if (view !== 'compose' && view !== 'editor') return
    const msUntilBoundary = view === 'compose' ? msUntilNextDayBoundary : msUntilNextUtcDay
    const refresh = () => setClockTick((tick) => tick + 1)
    let timer = 0
    const arm = () => {
      timer = window.setTimeout(() => {
        refresh()
        arm()
      }, msUntilBoundary())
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

  // The history belongs to one visit to the editor: it starts from the draft as the editor opened it.
  const editorDraftId = view === 'editor' ? draftId : null
  useEffect(() => {
    if (editorDraftId !== null && draftRef.current) editHistory.open(draftRef.current)
    else editHistory.close()
  }, [editorDraftId, editHistory])

  useEffect(() => {
    let cancelled = false

    void library.start()
      .then(async ({ memoirs: storedMemoirs, unreadable, indexedDbUnavailable, clearPending, readOnly }) => {
        if (cancelled) {
          return
        }

        if (!archiveWrittenRef.current) {
          memoirsRef.current = storedMemoirs
          setMemoirs(storedMemoirs)
          setDamagedCount(unreadable.length)
          setArchiveCountUnknown(indexedDbUnavailable === true)
        }
        setArchiveReady(true)

        // Work an earlier page left without saving it. One that says nothing the library does not already hold has nothing to offer, and
        // a memoir sealed since then stays shut.
        const unfinished = clearPending || readOnly ? null : await extras.takeUnfinished((memoir) => {
          const saved = memoirsRef.current.find(({ id }) => id === memoir.id)
          return saved !== undefined && (isSealed(saved, todayDay()) || sameContent(saved, memoir))
        }).catch(() => null)
        if (cancelled) return
        openRememberedMemoirRef.current(memoirsRef.current, unfinished)

        // Only a library that was read whole says which memoirs are gone.
        if (!clearPending && !readOnly && !unreadable.length && !indexedDbUnavailable) {
          await extras.tidy(memoirsRef.current.map(({ id }) => id)).catch(() => undefined)
        }
        const trash = await extras.listTrash().catch(() => [])
        if (!cancelled) setDeleted(trash)
      })
      .catch(() => {
        if (cancelled) {
          return
        }

        archiveLoadFailedRef.current = true
        setArchiveReady(true)
        setStage((currentStage) => (currentStage === 'Idle' ? 'Archive unavailable' : currentStage))
        openRememberedMemoirRef.current([])
      })

    return () => {
      cancelled = true
    }
  }, [library, extras])

  // The library changed under the app (an older tab's writes were imported, or the migration committed): list it again.
  const seenRevisionRef = useRef(libraryState.revision)
  useEffect(() => {
    if (!archiveReady || libraryState.revision === seenRevisionRef.current) return
    seenRevisionRef.current = libraryState.revision
    void queueArchive(async () => {
      const view = await library.read()
      if (view.clearPending || view.readOnly) return
      applyArchive(view.memoirs, view.unreadable, view.indexedDbUnavailable === true)
    }).catch(() => undefined)
    // `applyArchive` only reads refs and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [archiveReady, libraryState.revision, library, queueArchive])

  // On launch, on coming back to the tab and when idle: what the imports and the migration owe (3.6), and the scrub of deleted memoirs.
  useEffect(() => scheduleLibraryMaintenance(library), [library])

  // The router follows the browser's own history: one entry per screen, open memoir, dialog or slideshow.
  useEffect(() => {
    const router = createHistoryRouter(window.history, () => window.location.hash)
    routerRef.current = router
    const asked = router.current.location
    pendingRouteRef.current = asked.view === 'reader' || asked.view === 'editor' ? asked : null
    const onPop = () => handlePopRef.current()
    window.addEventListener('popstate', onPop)
    return () => {
      window.removeEventListener('popstate', onPop)
      routerRef.current = null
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

  /** The finished draft of New memoir, in the Reader or the Editor. A story written for a memoir that was only photos goes into that memoir. */
  function openComposed(written: Memoir, next: 'reader' | 'editor') {
    const target = composeTarget
    const stored = target ? memoirsRef.current.find(({ id }) => id === target.id) ?? null : null
    const memoir = target ? withStory(stored ?? target, written) : written
    setDraft(memoir, stored)
    setComposeTarget(null)
    navigateTo(next, memoir.id)
  }

  function writeMyself() {
    const { day, problem } = resolveComposeDay(dayDateOverride, assets)
    if (!assets.length || problem || !day) return
    setEditorFocus('title')
    openComposed(createHandwrittenMemoir({ assets, notes, ownWords, musicCue, musicTrack, dayDate: day }), 'editor')
    setStage('Your memoir is ready to write. It is not saved yet.')
  }

  /** New memoir, filled with a memoir that is only photos so far. */
  function writeStoryFor(memoir: Memoir) {
    setDraft(null)
    fillCompose({
      assets: memoir.assets,
      tone: 'romantic',
      notes: memoir.notes,
      ownWords: memoir.ownWords ?? '',
      musicCue: memoir.musicCue,
      musicTrack: memoir.musicTrack ?? null,
      typedDay: memoirDay(memoir) || null,
      target: memoir,
    })
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Idle')
    navigateTo('compose')
  }

  /** Back from New memoir: to the Library, or to the memoir the story was for when nothing has been changed. */
  function leaveCompose() {
    if (composeTarget && !hasUnsavedCompose) {
      const target = composeTarget
      fillCompose(EMPTY_COMPOSE)
      setDraft(target, target)
      navigateTo('reader', target.id)
      return
    }
    goToLibrary()
  }

  async function addPhotos(files: File[]) {
    const room = MAX_CLIENT_ASSETS - (draftRef.current?.assets.length ?? 0)
    try {
      const photos = await sanitizeImagesBatch(files.slice(0, room), 3)
      editDraft((live) => addMemoirPhotos(live, photos))
      showToast(files.length > room ? `Added ${room}. A memoir can have up to ${MAX_CLIENT_ASSETS} photos.` : `Added ${photos.length} ${photos.length === 1 ? 'photo' : 'photos'}`)
    } catch {
      showToast("Those photos couldn't be added. Try different files.", true)
    }
  }

  async function handleGenerate() {
    if (assets.length < MIN_STORY_PHOTOS) {
      setStage(`Add at least ${MIN_STORY_PHOTOS} photos first`)
      return
    }
    // Worked out again now: a form left open past midnight must not keep yesterday's automatic date.
    const { day: submittedDay, problem: dayProblem } = resolveComposeDay(dayDateOverride, assets)
    if (dayProblem) {
      setStage(dayProblem)
      return
    }

    const payloadBytes = JSON.stringify({ assets: assets.map(toServerAsset), tone, notes, musicCue }).length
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
      // Refresh the cookie and count before submitting. The server can make the final decision.
      if (hostedUsage) await usageStore.refresh(resolvedApiBase)
      controller.signal.throwIfAborted()

      const payload = await startComposeGeneration({
        apiBase: resolvedApiBase,
        assets,
        tone,
        notes,
        musicCue,
        signal: controller.signal,
        onUsage: usageStore.update,
        refreshUsage: () => usageStore.refresh(resolvedApiBase),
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
        ownWords,
        musicCue,
        musicTrack,
        dayDate: submittedDay,
        payload,
      })

      openComposed(memoir, 'reader')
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

  async function commitArchive(
    transform: ArchiveTransform,
    signal?: AbortSignal,
    derivedFrom: 'edit' | 'replace' = 'edit',
  ): Promise<Memoir[]> {
    let replaced: Memoir[] = []
    const write = () => updateArchive((current, context) => {
      const next = transform(current, context)
      replaced = replacedCopies(current, next)
      return next
    }, signal, { derivedFrom })
    const { memoirs: stored, unreadable } = await write().catch(async (error: unknown) => {
      // No room: what the person is saving now matters more than what it said before.
      if (classifySaveError(error) !== 'quota' || !await extras.dropVersions().catch(() => false)) throw error
      return write()
    })
    applyArchive(stored, unreadable, false)
    void extras.addVersions(replaced).catch(() => undefined)
    return stored
  }

  /** What the screen shows after the library was read or written: the list, the damaged count, and the open draft followed. */
  function applyArchive(stored: Memoir[], unreadable: ArchiveView['unreadable'], countUnknown: boolean) {
    const before = memoirsRef.current
    memoirsRef.current = stored
    archiveWrittenRef.current = true
    archiveLoadFailedRef.current = false
    setMemoirs(stored)
    setDamagedCount(unreadable.length)
    setArchiveCountUnknown(countUnknown)
    setArchiveReady(true)
    const live = draftRef.current
    const next = resolveDraftAfterArchiveUpdate(live, before, stored)
    if (next !== live) setDraft(next, next)
  }

  // A failed save belongs to the memoir it was for. Once that one is no longer open, the notice goes.
  useEffect(() => {
    if (failedSaveRef.current && failedSaveRef.current.memoir.id !== draftId) {
      failedSaveRef.current = null
      setSaveProblem(null)
    }
  }, [draftId])

  // A capsule whose day has come is written plain when the person opens it in the Reader (docs/19 3.10).
  // Nothing else settles it except an edit of that memoir: not a backup, a restore, or a write of another
  // memoir. The day is read again inside the write, so a day that is no longer past leaves it sealed.
  const settledCapsuleRef = useRef('')
  useEffect(() => {
    if (view !== 'reader' || !draft || !archiveReady) return
    if (sealDay(draft) === '' || isSealed(draft, today)) return
    const key = `${draft.id}@${draft.updatedAt}`
    if (settledCapsuleRef.current === key) return
    settledCapsuleRef.current = key
    const memoirId = draft.id
    void queueArchive(() => commitArchive((current) => {
      const live = current.find(({ id }) => id === memoirId)
      if (!live || sealDay(live) === '' || isSealed(live, todayDay())) return current
      return current.map((memoir) => (memoir === live ? settleCapsule(live) : memoir))
    })).catch(() => {
      settledCapsuleRef.current = ''
    })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, draft, archiveReady, today])

  // After a successful file backup the way forward is the Done button.
  const saveProblemSucceeded = saveProblem?.result?.isError === false
  useEffect(() => {
    if (saveProblemSucceeded) doneButtonRef.current?.focus()
  }, [saveProblemSucceeded])

  function recordSaveFailure(failed: FailedSave) {
    // A memoir that was discarded while it was saving must not ride along in later files.
    if (!isFailureForOpenDraft(failed, draftRef.current)) return
    failedSaveRef.current = failed
    saveProblemTokenRef.current += 1
    setSaveProblem({ token: saveProblemTokenRef.current, kind: failed.kind, result: null })
    // The bar is at the top; this reaches a person who has scrolled down.
    showToast(describeSaveFailureLine(failed.kind, ''), true)
  }

  function clearSaveFailure() {
    failedSaveRef.current = null
    setSaveProblem(null)
  }

  /** "Not now", or Done: hide the notice. A failed edit is still remembered; a failed seal is let go. */
  function dismissSaveNotice() {
    setSaveProblem(null)
    if (failedSaveRef.current) failedSaveRef.current = keepAfterNotice(failedSaveRef.current, draftRef.current)
  }

  /** The failed edit as it is now, for a file: the draft on screen if it is the same memoir. */
  function memoirToKeep() {
    if (!failedSaveRef.current) return undefined
    // Once the draft changes after a failed seal, the person has moved on: follow the draft from here.
    const failed = followDraftAfterEdit(failedSaveRef.current, draftRef.current)
    failedSaveRef.current = failed
    return chooseMemoirToKeep(failed, draftRef.current, draftSessionRef.current.base, (memoir) => updateMemoir(cleanOwnWordsForSave(memoir), {}))
  }

  // The browser is asked to keep this library after the first successful save, never on load.
  function askForPersistentStorage() {
    if (persistenceAskedRef.current) return
    persistenceAskedRef.current = true
    // An answer of no brings the backup reminder forward (docs/19, 3.12).
    void askBrowserToKeepLibrary({ setDenied: setPersistenceDenied })
  }

  function persistMemoir() {
    return persistDraft(draft)
  }

  /**
   * Saves `source`. `replaces` is the draft on screen that `source` was made from, when the screen
   * should only take the saved copy once the save has worked (sealing and opening early).
   * `message` replaces "Saved to your library". Returns whether the save worked.
   */
  async function persistDraft(
    source: Memoir | null,
    options: { replaces?: Memoir; message?: string } = {},
  ): Promise<boolean> {
    if (!source) {
      return false
    }

    // Persist a snapshot. Edits made while storage is writing must not be overwritten,
    // so the live draft is only replaced if it is still the one that was saved.
    const savedFrom = source
    const nextSavedDraft = updateMemoir(cleanOwnWordsForSave(savedFrom), {})
    const session = draftSessionRef.current

    try {
      await queueArchive(async () => {
        // No room check here: the write is tried and the browser decides. Its own QuotaExceededError keeps the draft and says so (docs/19, As built (5c)).
        const stored = await commitArchive((current) => {
          const live = current.find(({ id }) => id === nextSavedDraft.id)
          return upsertMemoirInArchive(current, mergeDraftForSave(nextSavedDraft, session.base, live))
        })
        const saved = stored.find(({ id }) => id === nextSavedDraft.id)
        if (saved) {
          // Undo goes back to the stored copy, not the object that was handed to storage.
          editHistory.rebase(options.replaces ?? savedFrom, saved)
          // A later edit still shows the pre-merge text. Use that snapshot as its base.
          session.base = cleanOwnWordsForSave(savedFrom)
          const live = draftRef.current
          const next = resolveDraftAfterSave(live, options.replaces ?? savedFrom, saved)
          if (next !== live) setDraft(next, saved)
        }
      })
      setStage(options.message ?? 'Saved to your library')
      showToast(options.message ?? 'Saved to your library')
      askForPersistentStorage()
      if (failedSaveRef.current?.memoir.id === nextSavedDraft.id) clearSaveFailure()
      return true
    } catch (error) {
      setStage('Save failed')
      const refusal = describeStorageRefusal(error)
      const kind = refusal ? 'other' : classifySaveError(error, { libraryBytes: estimateArchiveBytesWith(memoirsRef.current, nextSavedDraft) })
      if (refusal) {
        showToast(refusal, true)
      } else if (kind === 'other') {
        showToast("Couldn't save. Your browser may be out of storage space.", true)
      } else {
        // The edit is still on screen. Offer a way to keep it that does not depend on this storage.
        recordSaveFailure({ kind, memoir: nextSavedDraft, base: session.base, followsDraft: !options.replaces, screenDraft: options.replaces ?? null })
      }
      return false
    }
  }

  // The status line never names a sealed memoir.
  function openedStage(memoir: Memoir): string {
    return isSealed(memoir, todayDay()) ? 'Opened a sealed memoir' : `Opened ${memoir.title}`
  }

  // Returns whether the memoir was opened (false when the user kept their unsaved work).
  function openMemoir(memoir: Memoir): boolean {
    // Re-opening the memoir that's already open keeps its pending edits.
    if (draft?.id === memoir.id) {
      navigateTo('reader', memoir.id)
      return true
    }
    if ((hasUnsavedCompose || (hasUnsavedDraft && draft?.id !== memoir.id))
      && !window.confirm('Discard unsaved changes and open this memoir?')) {
      return false
    }
    if (isGenerating) {
      cancelGeneration()
    }

    setDraft(memoir, memoirsRef.current.includes(memoir) ? memoir : null)
    navigateTo('reader', memoir.id)
    setGenerationProgress(createIdleGenerationProgress())
    setStage(openedStage(memoir))
    return true
  }

  function playMemoirCinema(memoir: Memoir) {
    if (openMemoir(memoir)) {
      openCinema()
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
    setUntouchedExample(sample)
    setDraft(sample)
    setGenerationProgress(createIdleGenerationProgress())
    navigateTo('reader', sample.id)
    setStage('Example memoir opened')
  }

  async function refreshDeleted() {
    setDeleted(await extras.listTrash().catch(() => []))
  }

  /** Puts a deleted memoir back in the library, as it was. */
  async function putBack(memoirId: string) {
    setToast(null)
    try {
      const memoir = (await extras.listTrash()).find((item) => item.memoir.id === memoirId)?.memoir
      if (!memoir) throw new Error('Not in the trash')
      // A backup restored since then may have brought an older copy back. That one stays, and so do the deleted copy's words.
      let alreadyThere = false
      await queueArchive(() => commitArchive((current) => {
        alreadyThere = current.some(({ id }) => id === memoirId)
        return alreadyThere ? current : [memoir, ...current]
      }, undefined, 'replace'))
      if (alreadyThere) await extras.keepAsVersion(memoirId)
      else await extras.leaveTrash(memoirId).catch(() => undefined)
      await refreshDeleted()
      if (alreadyThere) {
        const message = "It's already in your library. The deleted copy is in its earlier versions."
        setStage(message)
        showToast(message)
        return
      }
      const name = isSealed(memoir, todayDay()) ? 'the sealed memoir' : `“${memoir.title}”`
      setStage('Memoir put back')
      showToast(`Put back ${name}`)
    } catch (error) {
      setStage("Couldn't put it back")
      showToast(describeStorageRefusal(error) ?? "Couldn't put that memoir back. Try again.", true)
    }
  }

  async function deleteForGood(memoirId: string) {
    if (!window.confirm("Delete it now? This can't be undone.")) return
    try {
      await extras.forget([memoirId])
      setStage('Memoir deleted for good')
    } catch {
      showToast("Couldn't delete that memoir. Try again.", true)
    }
    await refreshDeleted()
  }

  const loadVersions = useCallback((memoirId: string) => extras.listVersions(memoirId), [extras])

  async function deleteMemoir(memoirId: string) {
    const target = memoirs.find((entry) => entry.id === memoirId)
    if (!target) {
      return
    }
    const sealedNow = isSealed(target, todayDay())
    const askText = sealedNow
      ? `Delete the memoir that is sealed until ${formatSealDate(sealDay(target))}? You can put it back for ${TRASH_DAYS} days.`
      : `Delete "${target.title}"? You can put it back for ${TRASH_DAYS} days.`
    if (!window.confirm(askText)) {
      return
    }

    try {
      const stored = await queueArchive(async () => {
        const before = memoirsRef.current
        // Its copy first: a crash in between leaves the memoir in both places, never in neither.
        const canPutBack = await extras.putInTrash(target).then(() => true, () => false)
        if (!canPutBack && !window.confirm("There's no room to keep it for later. Delete it for good?")) return null
        const next = await commitArchive((current) =>
          current.filter((entry) => entry.id !== memoirId || entry.updatedAt !== target.updatedAt),
        ).catch(async (error: unknown) => {
          await extras.leaveTrash(memoirId).catch(() => undefined)
          throw error
        })
        if (!next.some(({ id }) => id === memoirId)) {
          closeDeletedDraft(before, target)
          if (!canPutBack) await extras.forget([memoirId]).catch(() => undefined)
        } else {
          await extras.leaveTrash(memoirId).catch(() => undefined)
        }
        await refreshDeleted()
        return next
      })
      if (!stored) return
      if (stored.some(({ id }) => id === memoirId)) {
        const message = 'This memoir changed. Review it before deleting.'
        setStage(message)
        showToast(message)
        return
      }
      setStage('Memoir deleted')
      showToast(sealedNow ? 'Deleted the sealed memoir' : `Deleted “${target.title}”`, false, { label: 'Undo', run: () => void putBack(memoirId) })
    } catch (error) {
      setStage('Delete failed')
      showToast(describeStorageRefusal(error) ?? "Couldn't delete that memoir. Try again.", true)
    }
  }

  // `meta.key` names the field being typed in, so a burst of typing is one undo step.
  function editDraft(edit: (live: Memoir) => Memoir, meta: EditMeta = {}) {
    setDraft((live) => live && live.id === draft?.id ? edit(live) : live, null, meta)
  }

  function moveSection(sectionId: string, direction: -1 | 1) {
    editDraft((live) => moveMemoirSection(live, sectionId, direction))
  }

  const deleteSection = useCallback((sectionId: string) => {
    const before = draftRef.current
    setDraft((live) => (live ? deleteMemoirSection(live, sectionId) : live), null, {})
    if (draftRef.current !== before) showToast('Chapter deleted. Undo brings it back.')
  }, [setDraft, showToast])

  function moveThroughHistory(move: (live: Memoir | null) => Memoir | null) {
    const next = move(draftRef.current)
    if (!next) return
    draftRef.current = next
    renderDraft(next)
  }

  function fillCompose(work: ComposeWork) {
    setComposeTarget(work.target ?? null)
    setAssets(work.assets)
    setNotes(work.notes)
    setOwnWords(work.ownWords)
    setMusicCue(work.musicCue)
    setMusicTrack(work.musicTrack)
    setDayDateOverride(work.typedDay)
    setTone(work.tone)
  }

  /** Lets go of the unsaved work the bar on the Library names. */
  function discardUnsaved() {
    const question = draft ? `Discard the unsaved changes to “${memoirName(draft, today)}”?` : 'Discard your new memoir?'
    if (!window.confirm(question)) return
    if (isGenerating) cancelGeneration()
    // The photos and words the story was written from are still in the form; without the memoir they would count as unfinished again.
    fillCompose(EMPTY_COMPOSE)
    setDraft(null)
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Discarded')
  }

  function startNewMemoir() {
    if ((hasUnsavedCompose || hasUnsavedDraft)
      && !window.confirm('Discard unsaved changes and start a new memoir?')) {
      return
    }
    if (isGenerating) {
      cancelGeneration()
    }

    fillCompose(EMPTY_COMPOSE)
    setDraft(null)
    setGenerationProgress(createIdleGenerationProgress())
    setStage('Idle')
    navigateTo('compose')
  }

  // Tapping the evening reminder opens New memoir, unless that would put away something unsaved.
  function openFromReminder() {
    if (hasUnsavedCompose || hasUnsavedDraft || isGenerating) return
    startNewMemoir()
  }

  function rememberModalOpener(selector: string) {
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(selector)]
    modalOpenerRef.current = buttons.find((button) => button === document.activeElement) ?? buttons.at(-1) ?? null
  }

  useLayoutEffect(() => {
    const previous = previousModalRef.current
    previousModalRef.current = modal
    if (!previous || modal) return
    const opener = modalOpenerRef.current
    modalOpenerRef.current = null
    const frame = window.requestAnimationFrame(() => {
      if (opener?.isConnected) {
        opener.focus()
        if (document.activeElement === opener) return
      }
      const fallback = previous === 'share' ? '.reader-toolbar button' : '.app-nav button[aria-label="Settings"]'
      const target = document.querySelector<HTMLElement>(fallback) ?? document.querySelector<HTMLElement>('.wordmark')
      target?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [modal])

  function requestClearArchive() {
    if (canClearArchive) {
      rememberModalOpener('.settings-screen button.btn-danger')
      routerRef.current?.openOverlay('clear')
      setOverlay('clear')
    }
  }

  const closeOverlay = useCallback((expected?: NavEntry) => {
    if (routerRef.current?.closeOverlay(expected)) setOverlay(null)
  }, [])

  const closeCurrentOverlay = useCallback(() => closeOverlay(), [closeOverlay])

  function closeDeletedDraft(before: Memoir[], deleted?: Memoir) {
    const live = draftRef.current
    if (!live || resolveDraftAfterDelete(live, before, deleted)) return
    // As in `discardUnsaved`: what the memoir was made from goes with it.
    fillCompose(EMPTY_COMPOSE)
    setDraft(null)
    const { view } = liveStateRef.current
    if (view === 'reader' || view === 'editor') navigateTo('archive')
  }

  async function confirmClearArchive() {
    const entry = routerRef.current?.current
    if (clearing || entry?.overlay !== 'clear') return
    setClearing(true)
    catchUp.cancel()
    const deletion = queueArchive(async () => {
      // First, so that a Delete all that stops half way never leaves copies of memoirs the Library no longer shows.
      await extras.clear().catch((error: unknown) => { if (typeof indexedDB !== 'undefined') throw error })
      // Work that stays open has no copy any more, so the browser asks before the page is left.
      noteTaken({})
      setDeleted([])
      const { localKeysLeft } = await clearArchiveStorage()
      // The next library starts its own count towards a backup reminder.
      forgetReminderSinceAfterDeleteAll()
      const before = memoirsRef.current
      memoirsRef.current = []
      archiveWrittenRef.current = true
      archiveLoadFailedRef.current = false
      setMemoirs(memoirsRef.current)
      setDamagedCount(0)
      setArchiveCountUnknown(false)
      setArchiveReady(true)
      closeOverlay(entry)
      closeDeletedDraft(before)
      return localKeysLeft
    })
    restoreGuard.invalidate(deletion.then(() => true, () => false))
    try {
      await deletion
      const message = 'All memoirs deleted'
      setStage(message)
      // Delete all is finished; copies that could not be removed are named in the bar that stays until it is closed (once, not here too).
      showToast(message)
    } catch (error) {
      closeOverlay(entry)
      setStage('Delete failed')
      showToast(describeStorageRefusal(error) ?? (error instanceof PartialArchiveClearError
        ? "Couldn't finish deleting your memoirs. Some may remain. Try again."
        : "Couldn't delete your memoirs. Try again."), true)
    } finally {
      setClearing(false)
    }
  }

  async function handlePortableImport(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) {
      return
    }
    const signal = restoreGuard.start()

    try {
      const importedMemoir = await importPortableMemoirFile(file)
      signal.throwIfAborted()
      await queueArchive(async () => {
        signal.throwIfAborted()
        const live = liveStateRef.current
        const previousDraft = draftRef.current
        if ((live.hasUnsavedCompose || live.hasUnsavedDraft)
          && !window.confirm('Discard unsaved changes and open this memoir?')) return
        if (live.isGenerating) cancelGeneration()

        let saved = false
        let importFailure: SaveProblemKind = 'other'
        let sealedClash: 'hidden' | 'kept' | null = null
        try {
          await commitArchive((current, context) => {
            // A sealed memoir, hidden or shown, has this id: replacing it would quietly undo the seal.
            sealedClash = sealedClashKind(importedMemoir, current, context)
            return sealedClash ? current : upsertMemoirInArchive(current, importedMemoir)
          }, signal, 'replace')
          saved = sealedClash === null
        } catch (error) {
          if (error instanceof RestoreCancelled) throw error
          signal.throwIfAborted()
          importFailure = classifySaveError(error, { libraryBytes: estimateArchiveBytesWith(memoirsRef.current, importedMemoir) })
        }

        if (sealedClash) {
          const message = sealedClash === 'kept' ? describeKeptSealed(1) : describeSealedSkipped(1)
          setStage(message)
          showToast(message, true)
          return
        }

        // Opening the import must not replace a draft edited during the write.
        const currentDraft = draftRef.current
        const followedStoredCopy = !live.hasUnsavedDraft && currentDraft?.id === previousDraft?.id
          && !isDraftUnsaved(currentDraft, memoirsRef.current)
        const canOpen = liveStateRef.current.view === live.view && (currentDraft === previousDraft || followedStoredCopy)
          && (live.hasUnsavedCompose || !liveStateRef.current.hasUnsavedCompose)
        if (canOpen) {
          setDraft(importedMemoir, saved ? importedMemoir : null)
          setGenerationProgress(createIdleGenerationProgress())
          navigateTo('reader', importedMemoir.id)
        }
        if (saved) {
          setStage('Memoir imported')
          showToast(isSealed(importedMemoir, todayDay()) ? 'Imported a sealed memoir' : `Imported “${importedMemoir.title}”`)
          askForPersistentStorage()
        } else if (canOpen) {
          setStage('Memoir opened, not saved')
          if (importFailure === 'other') {
            showToast("Opened it, but couldn't save it to your library. Use Save to try again.", true)
          } else {
            recordSaveFailure({ kind: importFailure, memoir: importedMemoir, base: null, followsDraft: true })
          }
        } else if (importFailure !== 'other') {
          setStage('Import failed')
          showToast(`${describeSaveFailureLine(importFailure, '')} This memoir wasn't added.`, true)
        } else {
          setStage('Import failed')
          showToast("Couldn't save this memoir. Try importing it again.", true)
        }
      })
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error
      if (failure instanceof RestoreCancelled) {
        const message = await failure.describe('imported')
        setStage(message)
        showToast(message, true)
        return
      }
      if (error instanceof NewerMemoirFileError || error instanceof NoticeMemoirFileError) {
        setStage(error.message)
        showToast(error.message, true)
        return
      }
      setStage(error instanceof Error ? error.message : 'Import failed')
      showToast("That file couldn't be opened. Make sure it's a .memoir file exported from Memoir.", true)
    }
  }

  async function rewriteSection(sectionId: string, field: SectionField) {
    if (!draft || rewritePending.current) {
      return
    }

    const target = draft.sections.find((section) => section.id === sectionId)
    if (!target) {
      return
    }

    const request: SectionRewrite = { memoirId: draft.id, sectionId, field, original: target[field] }
    const startedAt = editHistory.epoch()
    rewritePending.current = true
    setBusyRewrite(request)
    try {
      if (hostedUsage) await usageStore.refresh(resolvedApiBase)

      const text = parseRewriteText(
        await rewriteWithRuntime({
          apiBase: resolvedApiBase,
          tone: draft.tone,
          text: request.original,
          hosted: runtimeKind ? runtimeKind === 'cloudflare-workers-ai' : undefined,
          onUsage: usageStore.update,
          refreshUsage: () => usageStore.refresh(resolvedApiBase),
        }),
      )
      if (!text) {
        throw new Error('Section rewrite returned invalid text')
      }

      // Undo, redo or "first draft" while this was running cancels it: its result is not applied.
      if (!rewriteMayLand(startedAt, editHistory.epoch())) {
        const message = 'Rewrite cancelled.'
        setStage(message)
        showToast(message)
        return
      }
      // A memoir sealed while the rewrite ran stays untouched.
      if (draftRef.current && isSealed(draftRef.current, todayDay())) {
        const message = 'Rewrite cancelled.'
        setStage(message)
        showToast(message)
        return
      }
      const rewritten = applySectionRewrite(draftRef.current, request, text)
      if (!rewritten) {
        const message = "The text changed, so the rewrite wasn't used."
        setStage(message)
        showToast(message)
        return
      }
      setDraft(() => rewritten, null, {})
      setStage('Rewritten')
      showToast(field === 'caption' ? 'Caption rewritten' : 'Text rewritten')
    } catch (error) {
      const message = describeGenerationFailure(error)
      setStage(message)
      showToast(message, true)
    } finally {
      rewritePending.current = false
      setBusyRewrite(null)
    }
  }

  function updateDraftAccentColor(hex: string) {
    editDraft((live) => updateMemoir(live, { theme: 'photo-chroma', accentColor: hex }))
  }

  // Focus has nowhere to stay when the Reader swaps between open and sealed, so it goes to the heading.
  function focusReaderHeading() {
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>('.reader-screen h1')?.focus())
  }

  // Sealing and opening early save first and change the screen only once the save has worked, so the
  // draft is never sealed or opened in memory alone. If the save fails the draft stays as it was.
  async function sealDraft(day: string) {
    if (!draft) return
    const sealed = updateMemoirSealedUntil(draft, day)
    if (sealed === draft) return
    if (await persistDraft(sealed, { replaces: draft, message: `Sealed until ${formatSealDate(day)}` })) {
      focusReaderHeading()
    }
  }

  async function unsealDraft() {
    if (!draft || !window.confirm('Open it now?')) return
    const opened = updateMemoirSealedUntil(draft, null)
    if (await persistDraft(opened, { replaces: draft, message: 'Opened' })) {
      // Back and Forward entries made while it was sealed must not lead into the editor or the slideshow.
      routerRef.current?.replace({ view: 'reader', memoirId: opened.id })
      setView('reader')
      setOverlay(null)
      focusReaderHeading()
    }
  }

  function browseByName(filter: NameFilter) {
    setBrowseName(filter)
    goToLibrary()
  }

  function updateDraftFeeling(feeling: Feeling | null) {
    editDraft((live) => updateMemoirFeeling(live, feeling))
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
      setStage(describeFileExport(isNativeMobile(), 'Web page saved'))
    }
  }

  async function exportPortable() {
    if (draft) {
      await exportPortableMemoir(draft)
      setStage(describeFileExport(isNativeMobile(), 'Backup file saved'))
    }
  }

  async function exportInstagramZip() {
    if (!draft) {
      return
    }

    try {
      await exportInstagramSlides(draft, { includeStamp: includeExportStamp })
      setStage(describeFileExport(isNativeMobile(), 'Images saved'))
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
      setStage(opened ? describeFileExport(isNativeMobile(), 'Print preview opened') : 'Print preview was blocked')
      if (!opened) {
        throw new Error('print-preview-blocked')
      }
    }
  }

  function openShareDialog() {
    if (draft) {
      rememberModalOpener('.reader-toolbar button.btn-secondary')
      routerRef.current?.openOverlay('share')
      setOverlay('share')
    }
  }

  const openCinema = useCallback(() => {
    routerRef.current?.openOverlay('cinema')
    setOverlay('cinema')
  }, [])

  const changeYearChooser = useCallback((day: string | null) => {
    if (!day) {
      closeOverlay()
      return
    }
    const next = `year:${day}` as const
    routerRef.current?.openOverlay(next)
    setOverlay(next)
  }, [closeOverlay])

  // Every screen change goes through here so that Back and Forward know about it.
  const navigateTo = useCallback((next: MemoirView, memoirId: string | null = null) => {
    // Going somewhere while the library loads is the person's choice: the memoir the address asked for no longer opens over it.
    pendingRouteRef.current = null
    setView(next)
    setOverlay(null)
    routerRef.current?.push({ view: next, memoirId: next === 'reader' || next === 'editor' ? memoirId : null })
  }, [])

  const openCollection = useCallback((next: Collection) => {
    pendingRouteRef.current = null
    setCollection(next)
    setView('collection')
    setOverlay(null)
    routerRef.current?.push({ view: 'collection', memoirId: null, collection: next })
  }, [])

  /** Makes, changes or ends a trip: its name is written on each of its days. */
  async function changeTrip(change: TripChange): Promise<boolean> {
    try {
      await queueArchive(() => commitArchive((current) => {
        const updates = tripUpdates(current, change, todayDay())
        return updates.size ? current.map((memoir) => (updates.has(memoir.id) ? updateMemoirTrip(memoir, updates.get(memoir.id)!) : memoir)) : current
      }))
    } catch (error) {
      showToast(describeStorageRefusal(error) ?? "Couldn't save the trip. Try again.", true)
      return false
    }
    const shown = collection
    if (shown?.kind === 'trip' && view === 'collection') {
      if (change.name === null) navigateTo('lookback')
      else if (change.name !== shown.name) {
        const renamed: Collection = { kind: 'trip', name: change.name }
        setCollection(renamed)
        routerRef.current?.replace({ view: 'collection', memoirId: null, collection: renamed })
      }
    } else if (change.name !== null) openCollection({ kind: 'trip', name: change.name })
    setStage(change.name === null ? 'Trip ended. Its days are still in your library.' : 'Trip saved')
    return true
  }

  const catchUp = useCatchUp({
    memoirs,
    save: async (days, isWanted) => {
      // Asked when its turn comes: a Delete all that was queued first has emptied the library by then.
      const saved = await queueArchive(async () => {
        if (!isWanted()) return false
        await commitArchive((current) => [...days, ...current])
        return true
      })
      if (saved) askForPersistentStorage()
      return saved
    },
    describeError: (error) => describeStorageRefusal(error) ?? (classifySaveError(error) === 'quota' ? "There's no room for more on this device." : "Couldn't save those days. Try again."),
    onDone: (message, isError) => {
      setStage(message)
      showToast(message, isError)
    },
  })

  // What a move by Back or Forward does. The decision is planNavigation's; this only carries it out.
  function showPlan(plan: ShowPlan) {
    if (plan.cancelGeneration && liveStateRef.current.isGenerating) {
      cancelGeneration()
    }
    if (plan.openMemoirId) {
      const memoir = memoirsRef.current.find((entry) => entry.id === plan.openMemoirId)
      if (memoir) {
        setDraft(memoir, memoir)
        setGenerationProgress(createIdleGenerationProgress())
        setStage(openedStage(memoir))
      }
    }
    if (plan.dropDraft) {
      setDraft(null)
      setGenerationProgress(createIdleGenerationProgress())
    }
    setCollection(plan.location.collection ?? null)
    setView(plan.location.view)
    setOverlay(plan.overlay)
  }

  function handlePop() {
    const router = routerRef.current
    if (!router) return
    const live = liveStateRef.current
    const archived = memoirsRef.current
    const result = applyPop(router, {
      archiveReady: live.archiveReady,
      archiveIds: archived.map((entry) => entry.id),
      draftId: draftRef.current?.id ?? null,
      draftUnsaved: isDraftUnsaved(draftRef.current, archived),
      composeUnsaved: live.hasUnsavedCompose,
      isGenerating: live.isGenerating,
      memoirCount: archived.length,
      canClearArchive: live.canClearArchive,
    }, (message) => window.confirm(message))
    if (result.kind === 'show') {
      if (result.plan.overlay === 'share' || result.plan.overlay === 'clear') modalOpenerRef.current = null
      showPlan(result.plan)
    } else if (shouldSyncRefusedPop(result, pendingRouteRef.current !== null)) {
      setView(router.current.location.view)
      setOverlay(router.current.overlay)
    }
  }

  /** Work left by a page that closed or crashed is open again, unsaved, as it was. The Library's bar leads to it unless the address already does. */
  function takeUpUnfinished(router: HistoryRouter, unfinished: UnfinishedWork, asked: NavLocation | null) {
    if (unfinished.kind === 'compose') {
      noteTaken({ compose: unfinished.work })
      fillCompose(unfinished.work)
      if (asked) router.replace(LIBRARY)
      setStage('Your unsaved work is back')
      return
    }
    const { memoir, base } = unfinished
    // Changes are saved onto the stored copy they were made on, so an edit made since then in another tab is merged, not lost.
    const saved = memoirsRef.current.find(({ id }) => id === memoir.id)
    noteTaken({ draft: memoir })
    setDraft(memoir, saved && base?.updatedAt === saved.updatedAt ? saved : base)
    if (asked?.memoirId === memoir.id) {
      setView(asked.view)
    } else if (asked || liveStateRef.current.view === 'compose') {
      router.replace(LIBRARY)
      setView('archive')
    }
    setStage('Your unsaved work is back')
  }

  // Reload, or a link: the address names a saved memoir. Open it once the library is in; otherwise show the Library.
  function openRememberedMemoir(stored: Memoir[], unfinished: UnfinishedWork | null = null) {
    const router = routerRef.current
    const asked = pendingRouteRef.current
    if (!router) return
    pendingRouteRef.current = null

    const live = liveStateRef.current
    const busy = live.draftId !== null || live.hasUnsavedCompose
    if (unfinished && !busy) {
      takeUpUnfinished(router, unfinished, asked)
      return
    }
    if (!asked) return
    // The person already started something while the library loaded: leave it, and make the address say so.
    if (busy || live.view !== 'archive') {
      router.replace({ view: live.view, memoirId: live.draftId })
      return
    }
    const plan = planNavigation({ location: asked, overlay: null }, {
      archiveReady: true,
      archiveIds: stored.map((entry) => entry.id),
      draftId: null,
      draftUnsaved: false,
      composeUnsaved: false,
      isGenerating: false,
      memoirCount: stored.length,
      canClearArchive: live.canClearArchive,
    })
    const memoir = plan.kind === 'show' && !plan.redirected && plan.openMemoirId
      ? stored.find((entry) => entry.id === plan.openMemoirId)
      : undefined
    if (plan.kind !== 'show' || !memoir) {
      router.replace(LIBRARY)
      return
    }
    setDraft(memoir, memoir)
    setView(plan.location.view)
    setStage(openedStage(memoir))
  }

  useEffect(() => {
    handlePopRef.current = handlePop
    openRememberedMemoirRef.current = openRememberedMemoir
    openFromReminderRef.current = openFromReminder
  })

  // Ctrl or Cmd + S saves the open memoir, in a text field too. On these screens it never opens the browser's own "save page".
  const saveByKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || !isSaveShortcut(event)) return
    if (!draft || draftSealed || (view !== 'reader' && view !== 'editor')) return
    event.preventDefault()
    if (hasUnsavedDraft && !event.repeat && modal === null && !cinemaOpen) void persistMemoir()
  })
  useEffect(() => {
    document.addEventListener('keydown', saveByKey)
    return () => document.removeEventListener('keydown', saveByKey)
  }, [])

  // The evening reminder: phone apps only; elsewhere this does nothing.
  useEffect(() => startReminderService(() => openFromReminderRef.current()), [])

  /**
   * Runs a backup and reports how it went. If a save failed and its edit is still open, the file holds
   * that edit too. Returns null when a backup or restore is already running.
   */
  async function performBackup(options: { password?: string } = {}): Promise<BackupNotice | null> {
    if (backingUpRef.current || isBackingUp || isRestoringBackup) return null
    backingUpRef.current = true
    setIsBackingUp(true)
    try {
      const kept = memoirToKeep()
      const outcome = await runLibraryBackup({
        password: options.password,
        ...(kept ? { source: backupSourceWithUnsavedMemoir(kept) } : {}),
        deliver: deliverBinaryFile,
        recordBackup: (at) => writeLastBackupAt(at),
        recordAttempt: makeAttemptRecorder(),
      })
      // A phone's share sheet can't confirm a save, so it makes an attempt time and no backup time. Both quiet the bars for a while.
      const marked = recordBackupOutcome(outcome)
      if (marked) setMarks(marked)
      if (outcome.ok && kept && failedSaveRef.current) {
        failedSaveRef.current = keepAfterNotice(failedSaveRef.current, draftRef.current)
      }
      const message = describeBackupOutcome(outcome)
      setStage(message.message)
      return message
    } finally {
      backingUpRef.current = false
      setIsBackingUp(false)
    }
  }

  /** Returns false when the backup did not start, so the person's password stays in the form. */
  function handleBackupLibrary(password?: string): boolean {
    if (isBackingUp || isRestoringBackup) return false
    if (!liveStateRef.current.archiveReady || archiveLoadFailedRef.current) {
      setBackupNotice({ message: "Your library isn't ready yet. Try again in a moment.", isError: true })
      return false
    }
    setBackupNotice(null)
    void performBackup({ password }).then((message) => setBackupNotice(message))
    return true
  }

  /** The way out of a failed save: the library plus this edit as it is now, in a file. */
  async function saveProblemToFile() {
    const problem = saveProblem
    if (!problem || isBackingUp || isRestoringBackup) return
    // A result only belongs to the notice it was asked from.
    const attach = (result: BackupNotice) =>
      setSaveProblem((current) => (current && current.token === problem.token ? { ...current, result } : current))
    if (!liveStateRef.current.archiveReady || archiveLoadFailedRef.current) {
      attach({ message: "Your library isn't ready yet. Try again in a moment.", isError: true })
      return
    }
    setSaveProblem({ ...problem, result: null })
    const message = await performBackup()
    if (message) attach(message)
  }

  /** The quiet nudge on the Library screen. The result goes to a toast, since the bar goes away. */
  async function backupFromNudge() {
    if (!liveStateRef.current.archiveReady || archiveLoadFailedRef.current) {
      showToast("Your library isn't ready yet. Try again in a moment.", true)
      return
    }
    const message = await performBackup()
    if (message) showToast(message.message, message.isError)
  }

  /** "Not now" on the Library's backup bar. Focus inside the bar moves to the Library heading first, so it is not lost when the bar goes. */
  function dismissLibraryBar() {
    releaseFocusFromBar(libraryBarRef.current, document)
    const dismissed = dismissBar(storageUi)
    if (dismissed) setMarks(dismissed)
  }

  /** "Back up" on the Library's bar. If the bar goes when the backup is done, the focus it held goes to the Library heading. */
  function backUpFromLibraryBar() {
    barHadFocusRef.current = focusIsInBar(libraryBarRef.current, document)
    void backupFromNudge()
  }

  async function handleRestoreBackup(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || isBackingUp || isRestoringBackup) return
    if (!liveStateRef.current.archiveReady || archiveLoadFailedRef.current) {
      setBackupNotice({ message: "Your library isn't ready yet, so nothing was restored. Try again in a moment.", isError: true })
      return
    }
    setIsRestoringBackup(true)
    setBackupNotice(null)
    const signal = restoreGuard.start()
    try {
      const outcome = await runLibraryRestore({
        file,
        signal,
        askPassword: ({ retry }) => new Promise<string | null>((resolve) => {
          const answer = (password: string | null) => {
            signal.removeEventListener('abort', onAbort)
            setPasswordPrompt(null)
            resolve(password)
          }
          // Delete all can cancel the restore while the question is open; the question goes with it.
          const onAbort = () => answer(null)
          if (signal.aborted) return answer(null)
          signal.addEventListener('abort', onAbort, { once: true })
          setPasswordPrompt({ retry, answer })
        }),
        // The facade merges the copies into the library one memoir at a time, or on the old layout runs the old restore as before.
        restore: (incoming, legacy) => queueArchive(async () => {
          const run = await library.restore(incoming, legacy, signal)
          const view = run.view
          if (view && !view.clearPending && !view.readOnly) applyArchive(view.memoirs, view.unreadable, false)
          return run
        }),
      })
      const message = describeRestoreOutcome(outcome)
      if (!outcome.ok && outcome.cancelled) {
        setBackupNotice(null)
      } else {
        setBackupNotice(message)
        setStage(message.message)
      }
      if (outcome.ok && outcome.wrote) {
        askForPersistentStorage()
      }
    } finally {
      setIsRestoringBackup(false)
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
  const goToLibrary = () => navigateTo('archive')

  /** One answer of a storage notice. The buttons wait while it runs; a refusal is said in words. */
  async function answerStorageNotice(answer: () => Promise<void>) {
    setStorageBusy(true)
    try {
      await answer()
    } catch (error) {
      // A refusal because a Delete all has not finished puts up its own screen ("Delete all not finished", with Try again): not also a toast.
      if (library.state().clear !== null) return
      showToast(describeNoticeRefusal(error) ?? "Couldn't do that. Try again.", true)
    } finally {
      setStorageBusy(false)
    }
  }

  /** "Remove all" of an older version's Delete all is the new Delete all, behind the same question. */
  function removeAllAfterOldDeleteAll() {
    rememberModalOpener('.notice-bar button.btn-danger')
    routerRef.current?.openOverlay('clear')
    setOverlay('clear')
  }

  function retryStorage() {
    setStorageBusy(true)
    void queueArchive(async () => {
      const view = await library.retryClear()
      if (!view.clearPending && !view.readOnly) applyArchive(view.memoirs, view.unreadable, view.indexedDbUnavailable === true)
    }).catch(() => showToast("Couldn't open your library yet. Try again in a moment.", true)).finally(() => setStorageBusy(false))
  }

  // The backup reminder and the low-room line (docs/19, 3.12, 3.13). One backup bar at a time on the Library, and the same facts in Settings.
  const storageUi = planStorageUiFromStore({
    view,
    archiveReady,
    saveProblem: saveProblem !== null,
    memoirCount: memoirs.length,
    changedAt: latestMemoirChange,
    lastBackupAt,
    lastAttemptAt,
    persistenceDenied,
    space: spaceStatus.level,
    spaceSnooze,
    backupSnoozedAt,
    remindersOff,
    largeLibrary: shouldNudgeBackup({ libraryBytes, lastBackupAt, snoozedAt: backupSnoozedAt }),
  })
  const { bar: libraryBar, reminder: backupReminder, spaceLevel } = storageUi
  const reminderText = backupReminder.due
    ? describeBackupReminder({ basis: backupReminder.basis, lastAt: backupReminder.lastAt, denied: persistenceDenied })
    : ''
  // When a backup run from the bar clears it, the focus that was on its button goes to the Library heading, not to nothing.
  useEffect(() => {
    if (isBackingUp || !barHadFocusRef.current) return
    barHadFocusRef.current = false
    if (libraryBar === null) {
      returnFocusToLibrary(true, document)
    }
  }, [isBackingUp, libraryBar])
  // With no estimate the library's own count stands in, so Settings can still say how big it is.
  const spaceShown = spaceStatus.level === 'unknown' ? judgeSpace({ usageBytes: null, quotaBytes: null, libraryBytes }) : spaceStatus

  // A Delete all that has not finished, or a library this build cannot open, is shown in place of the Library (3.11, 3.7).
  const storageGate = libraryState.clear !== null || libraryState.readOnly !== null

  if (storageGate) {
    return (
      <>
        <MemoirShell
          view={view}
          stage={stage}
          isModalOpen={modal !== null}
          onLibrary={goToLibrary}
          onCreate={startNewMemoir}
          onSettings={() => navigateTo('settings')}
        >
          <StorageGateScreen clear={libraryState.clear} readOnly={libraryState.readOnly} busy={storageBusy} onRetry={retryStorage} />
        </MemoirShell>
        {toast ? (
          <div className={toast.isError ? 'toast is-error' : 'toast'} role={toast.isError ? 'alert' : 'status'} aria-live="polite">
            {toast.message}
          </div>
        ) : null}
      </>
    )
  }

  return (
    <>
      <MemoirShell
        view={view}
        stage={stage}
        isModalOpen={modal !== null}
        onLibrary={goToLibrary}
        onCreate={startNewMemoir}
        onSettings={() => navigateTo('settings')}
      >
        {saveProblem ? (
          <NoticeBar
            alert={saveProblem.result?.isError !== false}
            label="Save problem"
            title={describeSaveProblem(saveProblem.kind).title}
            actions={
              <>
                {saveProblem.result?.isError === false ? null : (
                  <button type="button" className="btn btn-primary btn-sm" disabled={isBackingUp || isRestoringBackup} onClick={() => void saveProblemToFile()}>
                    {isBackingUp ? 'Saving…' : 'Save to a file'}
                  </button>
                )}
                <button type="button" className="btn btn-quiet btn-sm" ref={doneButtonRef} onClick={dismissSaveNotice}>
                  {saveProblem.result?.isError === false ? 'Done' : 'Not now'}
                </button>
              </>
            }
          >
            {saveProblem.result ? saveProblem.result.message : describeSaveProblem(saveProblem.kind).body}
          </NoticeBar>
        ) : null}
        {view === 'archive' || view === 'settings' ? (
          <StorageNotices
            notices={libraryState.notices}
            migration={libraryState.migration}
            localKeysLeft={libraryState.localKeysLeft}
            busy={storageBusy || isBackingUp || isRestoringBackup}
            onKeepAfterOldDeleteAll={() => void answerStorageNotice(() => library.keepAfterOldDeleteAll())}
            onBackUpFirst={() => void backupFromNudge()}
            onRemoveAll={removeAllAfterOldDeleteAll}
            onOldRemoved={(answer) => void answerStorageNotice(() => library.answerOldRemoved(answer))}
            onOldHeld={(answer) => void answerStorageNotice(() => library.answerOldHeld(answer))}
            onDismiss={library.dismiss}
            onRetryMigration={() => void answerStorageNotice(() => library.retryMigration())}
          />
        ) : null}
        {libraryBar ? (
          <div ref={libraryBarRef} className="library-backup-bar">
            <LibraryBackupBar
              bar={libraryBar}
              reminderText={reminderText}
              busy={isBackingUp || isRestoringBackup}
              onBackUp={backUpFromLibraryBar}
              onNotNow={dismissLibraryBar}
            />
          </div>
        ) : null}
        {draft && hasUnsavedDraft && (view !== 'reader' && view !== 'editor' && view !== 'compose') ? (
          <div className="resume-bar" role="region" aria-label="Unsaved memoir">
            <p>
              <strong>{memoirName(draft, today)}</strong> isn't saved yet.
            </p>
            <div className="row">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigateTo('reader', draft.id)}>
                Go back to it
              </button>
              <button type="button" className="btn btn-quiet btn-sm" onClick={discardUnsaved}>Discard</button>
            </div>
          </div>
        ) : null}
        {hasUnsavedCompose && (view !== 'reader' && view !== 'editor' && view !== 'compose') ? (
          <div className="resume-bar" role="region" aria-label="Unfinished memoir">
            <p>Your new memoir isn't finished yet.</p>
            <div className="row">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigateTo('compose')}>
                Go back to it
              </button>
              <button type="button" className="btn btn-quiet btn-sm" onClick={discardUnsaved}>Discard</button>
            </div>
          </div>
        ) : null}
        {view === 'archive' ? (
          <ArchiveScreen
            archiveReady={archiveReady}
            chooserDay={chooserDay}
            onChooserChange={changeYearChooser}
            isEdgeAi={isEdgeAi}
            privacyNote={privacyNote}
            memoirs={memoirs}
            onCreate={startNewMemoir}
            onOpen={openMemoir}
            onPlayCinema={playMemoirCinema}
            onOpenSampleRoll={openSampleRoll}
            onDeleteMemoir={(memoirId) => void deleteMemoir(memoirId)}
            onImport={handlePortableImport}
            onLookBack={() => navigateTo('lookback')}
            onAddMany={() => navigateTo('catchup')}
            onOpenCollection={openCollection}
            includeExportStamp={includeExportStamp}
            initialNameFilter={browseName}
            onInitialNameFilterTaken={() => setBrowseName(null)}
          />
        ) : null}

        {view === 'lookback' ? (
          <Suspense fallback={<p className="hint" role="status">Opening…</p>}>
            <LookBackScreen memoirs={memoirs} today={today} onBack={goToLibrary} onOpen={openCollection} onSaveTrip={changeTrip} />
          </Suspense>
        ) : null}

        {view === 'collection' && collection ? (
          <Suspense fallback={<p className="hint" role="status">Opening…</p>}>
            <CollectionScreen
              key={`${collection.kind}:${collection.name}`}
              collection={collection}
              memoirs={memoirs}
              today={today}
              archiveReady={archiveReady}
              playing={collectionPlaying}
              includeStamp={includeExportStamp}
              onPlay={openCinema}
              onStopPlaying={closeOverlay}
              onBack={() => navigateTo('lookback')}
              onOpenMemoir={openMemoir}
              onOpenCollection={openCollection}
              onSaveTrip={changeTrip}
              onToast={showToast}
            />
          </Suspense>
        ) : null}

        {view === 'catchup' ? (
          <Suspense fallback={<p className="hint" role="status">Opening…</p>}>
            <CatchUpScreen catchUp={catchUp} ready={archiveReady} onBack={goToLibrary} />
          </Suspense>
        ) : null}

        {view === 'compose' ? (
          <ComposeScreen
            assets={assets}
            tone={tone}
            notes={notes}
            ownWords={ownWords}
            musicCue={musicCue}
            musicTrack={musicTrack}
            dayDate={composeDay}
            dayDateError={composeDayError}
            apiBase={apiBase}
            runtimeNote={offlineNote ?? (healthState === 'warning' ? health : null)}
            showAdvancedRuntimeSettings={showDebugUi}
            isGenerating={isGenerating}
            generationProgress={generationProgress}
            usageSlot={usage ? <UsageMeter usage={usage} /> : undefined}
            writeBlocked={offlineNote !== null || memoirLimitNote !== null}
            onBack={leaveCompose}
            onFiles={handleFiles}
            onDropFiles={(files) => void ingestImageFiles(files)}
            onRemoveAsset={removeAsset}
            onMoveAsset={moveAsset}
            onReorderAsset={reorderAsset}
            onToneChange={setTone}
            onNotesChange={setNotes}
            onOwnWordsChange={setOwnWords}
            onMusicCueChange={setMusicCue}
            onMusicTrackChange={setMusicTrack}
            onDayDateChange={setDayDateOverride}
            onApiBaseChange={setApiBase}
            onGenerate={handleGenerate}
            onWriteMyself={writeMyself}
            onCancel={cancelGeneration}
            onToast={showToast}
          />
        ) : null}

        {view === 'editor' && draft && !draftSealed ? (
          <Suspense fallback={null}>
            <EditorScreen
              draft={draft}
              currentAssetMap={currentAssetMap}
              key={draft.id}
              busyRewrite={busyRewrite}
              hasUnsavedChanges={hasUnsavedDraft}
              showDebugUi={showDebugUi}
              rewriteBlockedNote={offlineNote ?? rewriteLimitNote}
              rewriteSiteNote={rewriteSiteNote}
              onDone={() => navigateTo('reader', draft.id)}
              history={historyState}
              onUndo={() => moveThroughHistory(editHistory.undo)}
              onRedo={() => moveThroughHistory(editHistory.redo)}
              onRestoreFirstDraft={() => moveThroughHistory(editHistory.restoreFirst)}
              onDayChange={(day) => editDraft((live) => updateMemoirDay(live, day), { key: 'day' })}
              onFeelingChange={updateDraftFeeling}
              nameSuggestions={nameSuggestions}
              onAddName={(kind: NameKind, name) => editDraft((live) => addMemoirName(live, kind, name))}
              tripSuggestions={tripNames}
              onTripChange={(name) => editDraft((live) => updateMemoirTrip(live, name), { key: 'trip' })}
              onRemoveName={(kind: NameKind, name) => editDraft((live) => removeMemoirName(live, kind, name))}
              onTitleChange={(title) => editDraft((live) => updateMemoir(live, { title }), { key: 'title' })}
              onSummaryChange={(summary) => editDraft((live) => updateMemoir(live, { summary }), { key: 'summary' })}
              onQuoteChange={(quote) => editDraft((live) => updateMemoir(live, { quote }), { key: 'quote' })}
              onNotesChange={(nextNotes) => editDraft((live) => updateMemoir(live, { notes: nextNotes }), { key: 'notes' })}
              onOwnWordsChange={(text) => editDraft((live) => updateMemoirOwnWords(live, text), { key: 'ownWords' })}
              onVoiceNoteChange={(note) => editDraft((live) => updateMemoir(live, { voiceNote: note ?? undefined }))}
              focusField={editorFocus}
              onFocusHandled={() => setEditorFocus(null)}
              onMusicCueChange={(nextCue, followUp) =>
                editDraft((live) => updateMemoir(live, { musicCue: nextCue }), followUp ? { join: true } : { key: 'musicCue' })
              }
              onMusicTrackChange={(nextTrack, followUp) =>
                editDraft((live) => updateMemoir(live, { musicTrack: nextTrack ?? undefined }), followUp ? { join: true } : {})
              }
              onSectionChange={(sectionId, field, value) =>
                editDraft((live) => updateMemoirSection(live, sectionId, field, value), { key: `${sectionId}:${field}` })}
              onRewriteSection={rewriteSection}
              onMoveSection={moveSection}
              onDeleteSection={deleteSection}
              onChangePhoto={(sectionId, asset) => editDraft((live) => replaceMemoirPhoto(live, sectionId, asset))}
              onAddPhotos={(files) => void addPhotos(files)}
              onSave={persistMemoir}
              onDiagnostics={downloadDiagnostics}
              versionsSlot={(
                <EarlierVersions
                  memoirId={draft.id}
                  savedCount={hasUnsavedDraft ? '' : draft.updatedAt}
                  onLoad={loadVersions}
                  onBringBack={(version) => {
                    editDraft((live) => bringBackVersion(live, version))
                    showToast('Earlier version brought back. Save to keep it.')
                  }}
                />
              )}
            />
          </Suspense>
        ) : null}

        {draft && (view === 'reader' || (view === 'editor' && draftSealed)) ? (
          <ReaderScreen
            draft={draft}
            today={today}
            isSaved={!hasUnsavedDraft}
            cinemaOpen={cinemaOpen}
            onOpenCinema={openCinema}
            onCloseCinema={closeCurrentOverlay}
            onBack={goToLibrary}
            onEdit={() => { setEditorFocus(null); navigateTo('editor', draft.id) }}
            onWriteStory={() => writeStoryFor(draft)}
            onAddOwnWords={() => { setEditorFocus('ownWords'); navigateTo('editor', draft.id) }}
            onSave={persistMemoir}
            onShare={openShareDialog}
            onSelectChromaAccent={updateDraftAccentColor}
            onFeelingChange={updateDraftFeeling}
            onBrowseName={browseByName}
            onOpenTrip={(name) => openCollection({ kind: 'trip', name })}
            browsableNames={browsableNames}
            onSeal={(day) => void sealDraft(day)}
            onUnseal={() => void unsealDraft()}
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
              canClearArchive={canClearArchive}
              showDebugUi={showDebugUi}
              hasDraft={draft !== null}
              usageSlot={usage ? <UsageMeter usage={usage} /> : undefined}
              lastBackupLabel={formatLastBackup(lastBackupAt)}
              sharedBackupLine={describeSharedStatus(lastBackupAt, lastAttemptAt)}
              storageLine={memoirs.length > 0 ? describeStorageUse(spaceShown) : null}
              spaceLevel={spaceLevel}
              reminderLine={backupReminder.due ? describeReminderLine({ basis: backupReminder.basis, denied: persistenceDenied }) : null}
              remindersOn={!remindersOff}
              onRemindersChange={(on) => setMarks(switchReminders(on))}
              isBackingUp={isBackingUp}
              isRestoringBackup={isRestoringBackup}
              backupNotice={backupNotice}
              onBackupLibrary={handleBackupLibrary}
              onRestoreBackup={(event) => void handleRestoreBackup(event)}
              onRefreshHealth={refreshLocalAiHealth}
              onImport={handlePortableImport}
              onOpenSampleRoll={openSampleRoll}
              onExportDiagnostics={downloadDiagnostics}
              onRequestClearArchive={requestClearArchive}
              deletedSlot={(
                <RecentlyDeleted
                  deleted={deleted}
                  busy={clearing}
                  onPutBack={(memoirId) => void putBack(memoirId)}
                  onDeleteNow={(memoirId) => void deleteForGood(memoirId)}
                />
              )}
            />
          </Suspense>
        ) : null}
      </MemoirShell>

      {shareOpen && draft ? (
        <Suspense fallback={null}>
          <ShareExportDialog
            memoirTitle={draft.title}
            hasDayCard={hasDayDetails(sharedFileDetails(draft))}
            includeExportStamp={includeExportStamp}
            onToggleExportStamp={toggleExportStamp}
            onClose={closeCurrentOverlay}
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
            damagedCount={damagedCount}
            archiveCountUnknown={archiveCountUnknown}
            isDeleting={clearing}
            onCancel={closeCurrentOverlay}
            onConfirm={() => void confirmClearArchive()}
          />
        </Suspense>
      ) : null}

      {passwordPrompt ? (
        <Suspense fallback={null}>
          <UnlockBackupDialog
            key={passwordPrompt.retry ? 'retry' : 'first'}
            retry={passwordPrompt.retry}
            onSubmit={passwordPrompt.answer}
            onCancel={() => passwordPrompt.answer(null)}
          />
        </Suspense>
      ) : null}

      {toast ? (
        <div className={toast.isError ? 'toast is-error' : 'toast'} role={toast.isError ? 'alert' : 'status'} aria-live="polite">
          {toast.message}
          {toast.action ? <button type="button" onClick={toast.action.run}>{toast.action.label}</button> : null}
        </div>
      ) : null}
    </>
  )
}

export default App
