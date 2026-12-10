/**
 * Undo and redo for one editor session.
 *
 * The history holds whole document snapshots (a Memoir is never changed in place, so a snapshot is
 * just a reference). It lives in memory only and is dropped when the editor closes.
 *
 * Why identity matters: the app treats a draft as saved only while it is the very same object as its
 * archive entry (`isDraftUnsaved`). So undo must hand back the exact snapshot object that was saved,
 * and when a save or an archive refresh swaps the draft for the stored copy, `rebase` swaps the same
 * object inside the history. Undoing back to the saved text then reads as "All changes saved".
 *
 * Typing is coalesced: edits that carry the same `key` (one field) and follow each other within
 * `COALESCE_GAP_MS` are one step. A different field, a non-typing edit (no key), or a pause starts
 * a new step. Undo, redo and restore also end a burst.
 */
import { isComposingKey, letterOf, type KeyEventLike } from './keys.ts'

/** A pause longer than this ends a burst of typing. */
export const COALESCE_GAP_MS = 1000
/** Most undo steps kept. The oldest is dropped first; the first draft is kept separately. */
export const HISTORY_LIMIT = 100

export type EditMeta = {
  /** Same key and a short gap since the last edit: the edit joins the step before it. Leave out for one-off edits. */
  key?: string
  /** The edit is a follow-up the editor made to its own previous edit, so it joins that step. */
  join?: boolean
}

export type EditHistory<T> = {
  /** Snapshots before the present one, oldest first. */
  readonly past: readonly T[]
  readonly present: T
  /** Snapshots after the present one, nearest first. */
  readonly future: readonly T[]
  /** What the editor opened with. */
  readonly first: T
  /** The last recorded edit, while it can still absorb more typing. */
  readonly last: { readonly key: string; readonly at: number } | null
}

export type HistoryOptions = { limit?: number; gap?: number }

export function createHistory<T>(initial: T): EditHistory<T> {
  return { past: [], present: initial, future: [], first: initial, last: null }
}

export const canUndo = (history: EditHistory<unknown>) => history.past.length > 0
export const canRedo = (history: EditHistory<unknown>) => history.future.length > 0
export const canRestoreFirst = (history: EditHistory<unknown>) => history.present !== history.first

/** Records `next` as the new present. The same object again is not an edit. A new edit clears redo. */
export function recordEdit<T>(
  history: EditHistory<T>,
  next: T,
  at: number,
  meta: EditMeta = {},
  { limit = HISTORY_LIMIT, gap = COALESCE_GAP_MS }: HistoryOptions = {},
): EditHistory<T> {
  if (Object.is(next, history.present)) return history

  const { key } = meta
  const last = key ? { key, at } : null

  if (meta.join && history.past.length > 0) {
    return { ...history, present: next, future: [], last: history.last ? { ...history.last, at } : null }
  }

  const joinsBurst = key !== undefined
    && history.last !== null
    && history.last.key === key
    && at - history.last.at >= 0
    && at - history.last.at <= gap
    && history.past.length > 0
  if (joinsBurst) {
    return { ...history, present: next, future: [], last }
  }

  const past = [...history.past, history.present]
  if (past.length > limit) past.splice(0, past.length - limit)
  return { ...history, past, present: next, future: [], last }
}

export function undoEdit<T>(history: EditHistory<T>): EditHistory<T> {
  if (!canUndo(history)) return history
  const past = history.past.slice(0, -1)
  return { ...history, past, present: history.past[history.past.length - 1] as T, future: [history.present, ...history.future], last: null }
}

export function redoEdit<T>(history: EditHistory<T>): EditHistory<T> {
  const [next, ...future] = history.future
  if (next === undefined) return history
  return { ...history, past: [...history.past, history.present], present: next, future, last: null }
}

/** Goes back to what the editor opened with. This is a step of its own, so it can be undone. */
export function restoreFirstDraft<T>(history: EditHistory<T>, { limit = HISTORY_LIMIT }: HistoryOptions = {}): EditHistory<T> {
  if (!canRestoreFirst(history)) return history
  const past = [...history.past, history.present]
  if (past.length > limit) past.splice(0, past.length - limit)
  return { ...history, past, present: history.first, future: [], last: null }
}

/**
 * Swaps one snapshot for another everywhere it appears. Used when the draft is replaced by its
 * stored copy (after a save), so the copy that is in the archive is the one undo returns to.
 */
export function rebaseHistory<T>(history: EditHistory<T>, from: T, to: T): EditHistory<T> {
  if (Object.is(from, to)) return history
  const swap = (item: T) => (Object.is(item, from) ? to : item)
  const touched = Object.is(history.present, from) || Object.is(history.first, from)
    || history.past.some((item) => Object.is(item, from)) || history.future.some((item) => Object.is(item, from))
  if (!touched) return history
  return {
    ...history,
    past: history.past.map(swap),
    present: swap(history.present),
    future: history.future.map(swap),
    first: swap(history.first),
    // Swapping the present one is a save: the stored copy is a step to stop at, so typing after it starts a new step.
    last: Object.is(history.present, from) ? null : history.last,
  }
}

export type HistoryState = { canUndo: boolean; canRedo: boolean; canRestoreFirst: boolean }

export const NO_HISTORY: HistoryState = { canUndo: false, canRedo: false, canRestoreFirst: false }

/**
 * Holds the history of the open editor and answers for it. It is plain state (no React) so that the
 * rules can be tested; the app keeps one and mirrors `state()` into render state.
 *
 * `epoch` goes up on every undo, redo and restore. Work that started earlier (a rewrite in flight)
 * compares epochs and drops its result when the person has moved through history meanwhile.
 */
export class EditSession<T extends object> {
  private history: EditHistory<T> | null = null
  private moves = 0
  private readonly sameDocument: (a: T, b: T) => boolean
  private readonly options: HistoryOptions

  constructor(sameDocument: (a: T, b: T) => boolean = () => true, options: HistoryOptions = {}) {
    this.sameDocument = sameDocument
    this.options = options
  }

  get epoch(): number { return this.moves }
  get active(): boolean { return this.history !== null }

  state(): HistoryState {
    const history = this.history
    return history ? { canUndo: canUndo(history), canRedo: canRedo(history), canRestoreFirst: canRestoreFirst(history) } : NO_HISTORY
  }

  /** Starts a session for `document` unless one is already running for the same document. */
  open(document: T): void {
    if (this.history && this.sameDocument(this.history.present, document)) return
    this.history = createHistory(document)
  }

  close(): void {
    this.history = null
  }

  /** An edit the editor made. `prev` is the draft before it. */
  record(prev: T, next: T, at: number, meta: EditMeta = {}): void {
    if (!this.history) return
    const base = Object.is(this.history.present, prev) ? this.history : { ...this.history, present: prev }
    this.history = recordEdit(base, next, at, meta, this.options)
  }

  /**
   * The draft changed for a reason that is not an edit: a save, or a refresh from the archive. The same
   * document keeps its history with the new object swapped in; any other document ends the session.
   */
  replace(prev: T | null, next: T | null): void {
    if (!this.history) return
    if (!next || !prev || !this.sameDocument(prev, next)) {
      this.history = null
      return
    }
    this.history = rebaseHistory(this.history, prev, next)
  }

  /** Swaps a snapshot for its stored copy everywhere, without touching the present one otherwise. */
  rebase(from: T, to: T): void {
    if (this.history) this.history = rebaseHistory(this.history, from, to)
  }

  undo(live: T | null): T | null { return this.move(live, undoEdit) }
  redo(live: T | null): T | null { return this.move(live, redoEdit) }
  restoreFirst(live: T | null): T | null {
    return this.move(live, (history) => restoreFirstDraft(history, this.options))
  }

  /** Runs a move. Returns the draft to show, or null when nothing changed or the history no longer matches `live`. */
  private move(live: T | null, step: (history: EditHistory<T>) => EditHistory<T>): T | null {
    const history = this.history
    if (!history || !live) return null
    if (!Object.is(history.present, live)) {
      // The draft moved without the history knowing. Start over from what is on screen rather than guess.
      this.history = createHistory(live)
      return null
    }
    const next = step(history)
    if (next === history) return null
    this.history = next
    this.moves += 1
    return next.present
  }
}

export type HistoryButton = 'undo' | 'redo' | 'restore'

/**
 * Where focus goes after a toolbar button was pressed and the history moved. The pressed button keeps focus
 * while it stays on. When it turned itself off (the last Undo, the last Redo, Restore first draft), focus goes
 * to a button that is on: Undo or Redo are always on after the other moved, and Restore leaves Undo on.
 */
export function focusAfterHistoryMove(pressed: HistoryButton, state: HistoryState): HistoryButton | null {
  const on = { undo: state.canUndo, redo: state.canRedo, restore: state.canRestoreFirst }
  if (on[pressed]) return null
  const fallbacks: Record<HistoryButton, HistoryButton[]> = { undo: ['redo', 'restore'], redo: ['undo', 'restore'], restore: ['undo', 'redo'] }
  return fallbacks[pressed].find((button) => on[button]) ?? null
}

/**
 * True when a rewrite that started at epoch `startedAt` may still be applied. Moving through the history
 * (undo, redo, first draft) cancels it, so a late result can never land on a state the person has left.
 */
export function rewriteMayLand(startedAt: number, currentEpoch: number): boolean {
  return startedAt === currentEpoch
}

export type ShortcutEvent = KeyEventLike & {
  ctrlKey: boolean
  metaKey: boolean
  shiftKey: boolean
  altKey: boolean
}

export type ShortcutTarget = {
  tagName?: string
  type?: string
  isContentEditable?: boolean
} | null

const NON_TEXT_INPUTS = new Set(['button', 'checkbox', 'radio', 'file', 'range', 'color', 'submit', 'reset', 'image'])

/** True where the browser has its own undo for what is typed: text fields, the date field, editable regions. */
export function isTextEntryTarget(target: ShortcutTarget): boolean {
  if (!target) return false
  if (target.isContentEditable) return true
  const tag = target.tagName?.toUpperCase()
  if (tag === 'TEXTAREA') return true
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((target.type ?? 'text').toLowerCase())
  return false
}

/**
 * Ctrl or Cmd + Z is undo, with Shift it is redo, Ctrl + Y is redo. While focus is in a text field the
 * browser's own undo handles it (it works per field and keeps the caret), so this returns null there.
 * Whatever the browser does to a field arrives as an ordinary edit and joins the history.
 * The letter is read by `letterOf` (keys.ts): the printed letter on Latin layouts, the physical Z or Y key on layouts without one.
 */
export function historyShortcut(event: ShortcutEvent, target: ShortcutTarget): 'undo' | 'redo' | null {
  if (event.altKey || isTextEntryTarget(target) || isComposingKey(event)) return null
  const letter = letterOf(event)
  const command = event.ctrlKey || event.metaKey
  if (!command) return null
  if (letter === 'z') return event.shiftKey ? 'redo' : 'undo'
  if (letter === 'y' && event.ctrlKey && !event.metaKey && !event.shiftKey) return 'redo'
  return null
}
