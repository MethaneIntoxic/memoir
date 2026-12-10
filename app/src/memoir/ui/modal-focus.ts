import { useEffect, useRef, type RefObject } from 'react'
import { hasSystemModifier, isComposingKey, isDismissKey, isNamedKey } from '../keys.ts'

/*
 * What every modal dialog that is not a native <dialog> needs, in one place (docs/20-browser-tests.md):
 *  - focus goes into the dialog when it opens, and Tab and Shift + Tab go round inside it and never out to the page behind;
 *  - Escape closes it (when closing is allowed);
 *  - the page behind is switched off for the keyboard and for screen readers (`inert`) while it is open;
 *  - when it closes, focus goes back to what had it when the dialog opened, if that is still on the page and the dialog saw it. Share and
 *    Delete all are asked for through the shell, which switches the page off in the same step, so their button can already have lost focus
 *    when their code loads: App.tsx remembers that button (`rememberModalOpener`) and returns focus to it, and is what those two tests check.
 *    The password question is returned to by the Settings screen when the restore ends (the Restore button is off until then);
 *  - if the control that has focus switches itself off or goes away while the dialog stays open (Share while a file is being made), focus
 *    moves to the dialog itself instead of falling to the page, so Tab and a screen reader stay in the dialog.
 * The native <dialog> elements (Seal, Month book, a day with several memoirs) get most of this from the browser (the page behind, Escape,
 * the return of focus); they use `keepTabInside` for the Tab loop, which the browser leaves open to its own controls. The slideshow has
 * its own version of all of it because it also reads the arrow keys.
 */

const TABBABLE = 'a[href], button, input, select, textarea, summary, audio[controls], video[controls], [tabindex]'

function canTakeFocus(element: HTMLElement): boolean {
  if (element.tabIndex < 0 || element.hasAttribute('disabled') || element.closest('[inert]')) return false
  if (element instanceof HTMLInputElement && element.type === 'hidden') return false
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden'
}

/** The elements of `root` that Tab reaches now, in order. */
export function tabbableIn(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(canTakeFocus)
}

/**
 * Where Tab (or Shift + Tab, `backwards`) should send focus so that it stays in a dialog. `items` is what the dialog can focus, in order;
 * `active` is what has focus now. Returns the item to focus, or null when the browser's own move stays inside the dialog and is left alone.
 */
export function nextTabTarget<T>(items: readonly T[], active: T | null, backwards: boolean): T | null {
  if (items.length === 0) return null
  const first = items[0]
  const last = items[items.length - 1]
  const index = active === null ? -1 : items.indexOf(active)
  if (index === -1) return backwards ? last : first
  if (backwards && active === first) return last
  if (!backwards && active === last) return first
  return null
}

/**
 * Keeps a Tab or Shift + Tab keydown inside `root`: at the last item it goes to the first, at the first (backwards) to the last. Returns
 * true when it took the key. A native <dialog> keeps the page behind it out of reach but lets Tab go on to the browser's own controls, so
 * those call this from their keydown too.
 */
export function keepTabInside(event: KeyboardEvent, root: HTMLElement): boolean {
  if (!isNamedKey(event, 'Tab') || isComposingKey(event) || hasSystemModifier(event)) return false
  const active = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : null
  const items = tabbableIn(root)
  if (items.length === 0) {
    // Nothing inside can take focus: keep it on the dialog itself.
    event.preventDefault()
    root.focus()
    return true
  }
  const target = nextTabTarget(items, active, event.shiftKey)
  if (!target) return false
  event.preventDefault()
  target.focus()
  return true
}

type ModalFocusOptions = {
  /** Called on Escape. */
  onDismiss: () => void
  /** False while the dialog must stay (work in progress): Escape then does nothing. Default true. */
  canDismiss?: boolean
  /** What takes focus when the dialog opens. Default: the first thing Tab reaches. */
  initialFocus?: RefObject<HTMLElement | null>
}

/** Makes `dialog` (the element with role="dialog" or "alertdialog") behave as a modal. See the note at the top of this file. */
export function useModalFocus(dialog: RefObject<HTMLElement | null>, options: ModalFocusOptions): void {
  const latest = useRef(options)
  useEffect(() => {
    latest.current = options
  })

  useEffect(() => {
    const root = dialog.current
    if (!root) return
    // <body> is not worth returning to; the screen behind decides where focus goes then.
    const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null
    const app = document.querySelector<HTMLElement>('.app')
    // The app may already be switched off (the shell does it for the dialogs it knows of); only what this added is taken off again.
    const addedInert = app !== null && !app.hasAttribute('inert')
    if (addedInert) app.setAttribute('inert', '')

    // The dialog can take focus itself (not by Tab), as the place for focus to rest when nothing inside can have it.
    if (!root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1')
    const start = latest.current.initialFocus?.current ?? tabbableIn(root)[0] ?? root
    start.focus()

    // Focus that sat on a control which has since switched itself off, or been taken out, is on nothing: move it to the dialog.
    const keepFocusInside = () => {
      const active = document.activeElement
      const lost = active === null || active === document.body || (root.contains(active) && (!active.isConnected || (active as HTMLButtonElement).disabled === true))
      if (lost) root.focus()
    }
    const watcher = new MutationObserver(keepFocusInside)
    watcher.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'] })
    // A browser may move focus off a disabled control only on its next frame, after the observer has looked.
    let frame = 0
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget !== null) return
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(keepFocusInside)
    }
    root.addEventListener('focusout', onFocusOut)

    const onKeyDown = (event: KeyboardEvent) => {
      if (isDismissKey(event)) {
        if (latest.current.canDismiss === false) return
        event.preventDefault()
        latest.current.onDismiss()
        return
      }
      keepTabInside(event, root)
    }
    document.addEventListener('keydown', onKeyDown)

    return () => {
      document.removeEventListener('keydown', onKeyDown)
      watcher.disconnect()
      window.cancelAnimationFrame(frame)
      root.removeEventListener('focusout', onFocusOut)
      if (addedInert) app.removeAttribute('inert')
      if (opener?.isConnected) opener.focus()
    }
  }, [dialog])
}

/**
 * For a control that switches itself off while its work runs (Restore backup): when `busy` ends, focus goes back to it, but only if
 * focus is on nothing (the page itself). Someone who has moved on to another control meanwhile keeps their place.
 */
export function useFocusBackWhenDone(control: RefObject<HTMLElement | null>, busy: boolean): void {
  const wasBusy = useRef(false)
  useEffect(() => {
    if (wasBusy.current && !busy) {
      const active = document.activeElement
      if (active === null || active === document.body) control.current?.focus()
    }
    wasBusy.current = busy
  }, [control, busy])
}
