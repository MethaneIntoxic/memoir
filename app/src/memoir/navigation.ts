/*
 * Back and forward.
 *
 * Every screen, every open memoir and every open dialog or slideshow is one history entry. The
 * address is a hash (#/, #/new, #/settings, #/m/<id>, #/m/<id>/edit, #/look-back, #/trip/<name>, #/person/<name>,
 * #/place/<name>, #/year/<year>, #/add-many), so no server has to know
 * about it. Each entry also carries a number in its history state. That number is what lets the app
 * undo a move the person declined (history.go back to where they were) without changing the order of
 * the entries.
 *
 * Everything that decides something is a plain function here, so it can be tested without a browser.
 */

import { collectionKinds, type Collection, type CollectionKind } from './collection.ts'

export type NavView = 'archive' | 'compose' | 'reader' | 'editor' | 'settings' | 'lookback' | 'collection' | 'catchup'
export type NavOverlay = 'share' | 'clear' | 'cinema' | `year:${string}`

/** `collection` is set for the `collection` view only: a trip, a person, a place or a year (`collection.ts`). */
export type NavLocation = { view: NavView; memoirId: string | null; collection?: Collection }

/** One place in the history: where, which dialog is open on top of it, and its position. */
export type NavEntry = { index: number; location: NavLocation; overlay: NavOverlay | null }

export const LIBRARY: NavLocation = { view: 'archive', memoirId: null }

export const CONFIRM_OPEN_MEMOIR = 'Discard unsaved changes and open this memoir?'
export const CONFIRM_START_NEW_MEMOIR = 'Discard unsaved changes and start a new memoir?'

const OVERLAYS: readonly string[] = ['share', 'clear', 'cinema']
const MAX_ID_LENGTH = 200
const COLLECTION_SEGMENTS: Record<CollectionKind, string> = { trip: 'trip', people: 'person', places: 'place', year: 'year' }

export function yearChooserDay(overlay: NavOverlay | null): string | null {
  return overlay?.startsWith('year:') ? overlay.slice(5) : null
}

/* ---------- addresses ---------- */

export function formatHash(location: NavLocation): string {
  switch (location.view) {
    case 'compose':
      return '#/new'
    case 'settings':
      return '#/settings'
    case 'lookback':
      return '#/look-back'
    case 'catchup':
      return '#/add-many'
    case 'collection':
      return location.collection ? `#/${COLLECTION_SEGMENTS[location.collection.kind]}/${encodeURIComponent(location.collection.name)}` : '#/look-back'
    case 'reader':
    case 'editor':
      if (!location.memoirId) return '#/'
      return `#/m/${encodeURIComponent(location.memoirId)}${location.view === 'editor' ? '/edit' : ''}`
    default:
      return '#/'
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return ''
  }
}

/** Where an address points. Anything unknown or damaged points at the Library. */
export function parseHash(hash: string): NavLocation {
  const parts = hash.replace(/^#/, '').split('/').filter((part) => part !== '')
  if (parts.length === 1 && parts[0] === 'new') return { view: 'compose', memoirId: null }
  if (parts.length === 1 && parts[0] === 'settings') return { view: 'settings', memoirId: null }
  if (parts.length === 1 && parts[0] === 'look-back') return { view: 'lookback', memoirId: null }
  if (parts.length === 1 && parts[0] === 'add-many') return { view: 'catchup', memoirId: null }
  const kind = parts.length === 2 ? collectionKinds.find((entry) => COLLECTION_SEGMENTS[entry] === parts[0]) : undefined
  if (kind) {
    const name = decodeSegment(parts[1])
    if (!name || name.length > MAX_ID_LENGTH || (kind === 'year' && !/^\d{4}$/.test(name))) return { view: 'lookback', memoirId: null }
    return { view: 'collection', memoirId: null, collection: { kind, name } }
  }
  if (parts[0] === 'm' && (parts.length === 2 || (parts.length === 3 && parts[2] === 'edit'))) {
    const id = decodeSegment(parts[1])
    if (!id || id.length > MAX_ID_LENGTH) return LIBRARY
    return { view: parts.length === 3 ? 'editor' : 'reader', memoirId: id }
  }
  return LIBRARY
}

export function sameLocation(a: NavLocation, b: NavLocation): boolean {
  return a.view === b.view && a.memoirId === b.memoirId
    && a.collection?.kind === b.collection?.kind && a.collection?.name === b.collection?.name
}

export function sameEntry(a: NavEntry, b: NavEntry): boolean {
  return a.index === b.index && a.overlay === b.overlay && sameLocation(a.location, b.location)
}

/* ---------- what a history entry remembers ---------- */

type NavHistoryState = { memoirNav: 1; index: number; overlay: NavOverlay | null }

export function makeHistoryState(entry: Pick<NavEntry, 'index' | 'overlay'>): NavHistoryState {
  return { memoirNav: 1, index: entry.index, overlay: entry.overlay }
}

export function readHistoryState(state: unknown): { index: number; overlay: NavOverlay | null } | null {
  if (typeof state !== 'object' || state === null) return null
  const record = state as Record<string, unknown>
  if (record.memoirNav !== 1 || typeof record.index !== 'number' || !Number.isInteger(record.index) || record.index < 0) {
    return null
  }
  const overlay = typeof record.overlay === 'string' && (OVERLAYS.includes(record.overlay) || /^year:\d{4}-\d{2}-\d{2}$/.test(record.overlay))
    ? (record.overlay as NavOverlay)
    : null
  return { index: record.index, overlay }
}

/* ---------- the history, as the app drives it ---------- */

export type HistoryLike = {
  readonly state: unknown
  pushState(state: unknown, unused: string, url?: string | null): void
  replaceState(state: unknown, unused: string, url?: string | null): void
  go(delta: number): void
}

export type HistoryRouter = {
  /** The entry the person is on, as far as the app has accepted it. */
  readonly current: NavEntry
  /** A new screen. Over an open dialog's entry it replaces that entry instead. Nothing happens for the place already shown. */
  push(location: NavLocation): void
  /** Changes where the current entry points, without adding an entry. */
  replace(location: NavLocation): void
  /** Opens a dialog or slideshow on top of the current screen as its own entry. */
  openOverlay(overlay: NavOverlay): void
  /** Closes the dialog the person closed themselves, by stepping back over its entry. */
  closeOverlay(expected?: NavEntry): boolean
  /** Finishes an app-initiated close when its browser traversal actually lands. */
  finishOverlayClose(landed: NavEntry): 'none' | 'finished' | 'interrupted'
  /** Describes the browser's active entry. Changes nothing. */
  resolvePop(): NavEntry
  /** The app accepted the entry the browser moved to. `redirected` rewrites its address to the one shown. */
  accept(entry: NavEntry, redirected?: boolean): void
  /** The app refused the entry the browser moved to: go back to where the person was. */
  revert(landed: NavEntry): void
}

/**
 * Wraps window.history. Every call is guarded: where history cannot be written (some file:// pages,
 * sandboxed frames) the router keeps its own record and the app still works, only without Back.
 */
export function createHistoryRouter(history: HistoryLike, getHash: () => string): HistoryRouter {
  const remembered = readHistoryState(history.state)
  let current: NavEntry = { index: remembered?.index ?? 0, location: parseHash(getHash()), overlay: null }

  let closing: NavEntry | null = null
  let overlayInHistory = false
  const queued: Array<() => void> = []

  function write(mode: 'push' | 'replace', entry: NavEntry) {
    try {
      const state = makeHistoryState(entry)
      if (mode === 'push') history.pushState(state, '', formatHash(entry.location))
      else history.replaceState(state, '', formatHash(entry.location))
      return true
    } catch {
      // History is unavailable here. The entry is still tracked in memory.
      return false
    }
  }

  function writeStateOnly(entry: NavEntry) {
    try {
      history.replaceState(makeHistoryState(entry), '')
    } catch {
      // See write().
    }
  }

  // A reload keeps the entry's number. A dialog that was open on it did not survive, so its entry shows its screen.
  writeStateOnly(current)

  const router: HistoryRouter = {
    get current() {
      return current
    },
    push(location) {
      if (closing) {
        queued.push(() => router.push(location))
        return
      }
      if (current.overlay) {
        current = { index: current.index, location, overlay: null }
        write('replace', current)
        return
      }
      if (sameLocation(current.location, location)) return
      current = { index: current.index + 1, location, overlay: null }
      write('push', current)
    },
    replace(location) {
      if (closing) {
        queued.push(() => router.replace(location))
        return
      }
      current = { index: current.index, location, overlay: null }
      write('replace', current)
    },
    openOverlay(overlay) {
      if (closing) {
        queued.push(() => router.openOverlay(overlay))
        return
      }
      if (current.overlay) {
        current = { ...current, overlay }
        writeStateOnly(current)
        return
      }
      current = { index: current.index + 1, location: current.location, overlay }
      overlayInHistory = write('push', current)
    },
    closeOverlay(expected) {
      if (closing) {
        if (expected || !queued.length) return false
        queued.push(() => router.closeOverlay())
        return true
      }
      if ((expected && current !== expected) || !current.overlay) return false
      if (overlayInHistory) {
        closing = current
        try {
          history.go(-1)
          return true
        } catch {
          closing = null
        }
      }
      current = { ...current, overlay: null }
      writeStateOnly(current)
      return true
    },
    finishOverlayClose(landed) {
      if (!closing) return 'none'
      // The overlay is already closed on screen. A refused traversal must return to its base.
      const base = { index: closing.index - 1, location: closing.location, overlay: null }
      closing = null
      current = base
      overlayInHistory = false
      const moves = queued.splice(0)
      if (!sameEntry(landed, base)) return 'interrupted'
      for (const move of moves) move()
      return 'finished'
    },
    resolvePop() {
      const remembered = readHistoryState(history.state)
      return {
        // An entry made by something else (a hand-edited address) counts as the one after this.
        index: remembered?.index ?? current.index + 1,
        location: parseHash(getHash()),
        overlay: remembered?.overlay ?? null,
      }
    },
    accept(entry, redirected = false) {
      current = entry
      overlayInHistory = entry.overlay !== null
      if (redirected) write('replace', entry)
      else writeStateOnly(entry)
    },
    revert(landed) {
      const delta = current.index - landed.index
      if (delta === 0) {
        write('replace', current)
        return
      }
      try {
        history.go(delta)
      } catch {
        // See write().
      }
    },
  }
  return router
}

/* ---------- deciding what a move does ---------- */

export type NavContext = {
  archiveReady: boolean
  archiveIds: readonly string[]
  /** The memoir open in Reader and Edit, saved or not. */
  draftId: string | null
  draftUnsaved: boolean
  /** New memoir holds photos, a note, a song or a typed date and no written story yet. */
  composeUnsaved: boolean
  isGenerating: boolean
  memoirCount: number
  canClearArchive: boolean
}

export type NavPlan =
  /** The Library has not loaded, so a saved memoir cannot be found yet. */
  | { kind: 'wait' }
  | {
      kind: 'show'
      location: NavLocation
      overlay: NavOverlay | null
      /** Load this saved memoir as the open one. */
      openMemoirId: string | null
      /** Close the open memoir (New memoir keeps its photos and note). */
      dropDraft: boolean
      cancelGeneration: boolean
      /** Ask first; when the person says no, stay where they were. */
      confirm: string | null
      /** The place asked for cannot be shown, so the Library is shown in its place. */
      redirected: boolean
    }

function show(
  location: NavLocation,
  overrides: Partial<Omit<Extract<NavPlan, { kind: 'show' }>, 'kind' | 'location'>> = {},
): NavPlan {
  return {
    kind: 'show',
    location,
    overlay: null,
    openMemoirId: null,
    dropDraft: false,
    cancelGeneration: false,
    confirm: null,
    redirected: false,
    ...overrides,
  }
}

/**
 * What to do when the browser moves to `target`. Nothing here ever drops unsaved work without a question:
 * work is only at risk when the move would replace the open memoir or close it, and then the person is asked.
 */
export function planNavigation(target: Pick<NavEntry, 'location' | 'overlay'>, context: NavContext): NavPlan {
  const { location, overlay } = target

  switch (location.view) {
    case 'archive':
      return show(LIBRARY, { overlay: yearChooserDay(overlay) && context.memoirCount > 1 ? overlay : null })
    case 'settings':
      return show(location, { overlay: overlay === 'clear' && context.canClearArchive ? 'clear' : null })
    case 'lookback':
    case 'catchup':
      return show(location)
    case 'collection':
      return show(location, { overlay: overlay === 'cinema' ? overlay : null })
    case 'compose':
      // New memoir keeps its photos and note. An open memoir is closed, so a story that was not saved is asked about.
      return context.draftId === null
        ? show(location)
        : show(location, { dropDraft: true, confirm: context.draftUnsaved ? CONFIRM_START_NEW_MEMOIR : null })
    case 'reader':
    case 'editor': {
      const id = location.memoirId
      if (!id) return show(LIBRARY, { redirected: true })
      if (id === context.draftId) {
        return show(location, { overlay: location.view === 'reader' && (overlay === 'share' || overlay === 'cinema') ? overlay : null })
      }
      if (!context.archiveReady) return { kind: 'wait' }
      if (!context.archiveIds.includes(id)) return show(LIBRARY, { redirected: true })
      return show(location, {
        openMemoirId: id,
        cancelGeneration: context.isGenerating,
        confirm: context.draftUnsaved || context.composeUnsaved ? CONFIRM_OPEN_MEMOIR : null,
      })
    }
  }
}

export type ShowPlan = Extract<NavPlan, { kind: 'show' }>

export type PopResult =
  /** Nothing to do: the browser landed on the entry already shown (such as after a refused move was undone). */
  | { kind: 'ignore' }
  /** The move was refused. The history has been stepped back to where the person was. */
  | { kind: 'refused'; interruptedOverlayClose: boolean }
  /** The move was accepted. Show this. */
  | { kind: 'show'; plan: ShowPlan }

export function shouldSyncRefusedPop(result: PopResult, waitingForRememberedRoute: boolean): boolean {
  return result.kind === 'refused' && result.interruptedOverlayClose && !waitingForRememberedRoute
}

/**
 * Handles one popstate (Back, Forward, or a hand-edited address). Asks before anything unsaved would be
 * replaced; when the person says no, the history goes back to where they were and nothing else changes.
 */
export function applyPop(
  router: HistoryRouter,
  context: NavContext,
  confirm: (message: string) => boolean,
): PopResult {
  // Another traversal may have changed the active entry since the event was queued.
  const landed = router.resolvePop()
  const overlayClose = router.finishOverlayClose(landed)
  if (overlayClose === 'finished' || sameEntry(landed, router.current)) return { kind: 'ignore' }

  const plan = planNavigation(landed, context)
  if (plan.kind === 'wait') {
    router.revert(landed)
    return { kind: 'refused', interruptedOverlayClose: overlayClose === 'interrupted' }
  }
  if (plan.confirm && !confirm(plan.confirm)) {
    router.revert(landed)
    return { kind: 'refused', interruptedOverlayClose: overlayClose === 'interrupted' }
  }
  router.accept({ index: landed.index, location: plan.location, overlay: plan.overlay }, plan.redirected)
  return { kind: 'show', plan }
}
