/** Notices whose Keep button has had the focus once in this page (a notice is focused once, not on every mount or re-render). */
const focusedOnce = new Set<string>()

/**
 * The ref of a button that should take the focus once per `key`: not again on a re-render or a later mount, not while it is
 * disabled (it is tried again when it is enabled), and not while the person is typing, so a notice that arrives later (after a
 * focus event, say) never takes the cursor away.
 */
export function focusOnce(key: string) {
  return (element: HTMLButtonElement | null) => {
    if (!element || element.disabled || focusedOnce.has(key)) return
    focusedOnce.add(key)
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (active && active !== document.body && active.matches('input, textarea, select, [contenteditable]')) return
    element.focus()
  }
}
