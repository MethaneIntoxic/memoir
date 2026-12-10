import { useEffect, useRef, type RefObject } from 'react'
import { hasSystemModifier, isComposingKey, isDismissKey, isNamedKey } from '../keys.ts'

/*
 * What every modal dialog that is not a native <dialog> needs, in one place (docs/20-browser-tests.md):
 *  - focus goes into the dialog when it opens, and Tab and Shift + Tab go round inside it and never out to the page behind;
 *  - Escape closes it (when closing is allowed);
 *  - the page behind is switched off for the keyboard and for screen readers (`inert`) while it is open;
 *  - when it closes, focus goes back to what had it before, if that is still on the page.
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
  /**
   * Where focus goes on close when what had it before is gone or was the page itself (a control that switched itself off the moment
   * it was used, such as the Restore backup button while it works). Tried for about a second, until the control can take focus.
   */
  returnFocusTo?: () => HTMLElement | null
}

const GIVE_BACK_FRAMES = 60

/** Puts focus on what `find` returns once it can take it, unless something else has taken focus meanwhile. */
function giveFocusBack(find: () => HTMLElement | null, framesLeft = GIVE_BACK_FRAMES): void {
  const moved = document.activeElement !== null && document.activeElement !== document.body
  if (moved || framesLeft <= 0) return
  const target = find()
  if (target && !target.closest('[inert]') && !(target as HTMLButtonElement).disabled) {
    target.focus()
    return
  }
  window.requestAnimationFrame(() => giveFocusBack(find, framesLeft - 1))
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

    const start = latest.current.initialFocus?.current ?? tabbableIn(root)[0] ?? root
    if (start === root && !root.hasAttribute('tabindex')) root.setAttribute('tabindex', '-1')
    start.focus()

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
      if (addedInert) app.removeAttribute('inert')
      if (opener?.isConnected) opener.focus()
      else if (latest.current.returnFocusTo) giveFocusBack(latest.current.returnFocusTo)
    }
  }, [dialog])
}
