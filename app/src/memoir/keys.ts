/*
 * How Memoir reads the keyboard. One place, so every shortcut answers the same questions the same way (docs/20-browser-tests.md).
 *
 * Two kinds of key, two rules:
 *
 *  - Named keys (Escape, Tab, Enter, Space, the arrows) are matched by `event.code`, the physical key, which does not change with the
 *    keyboard layout. A phone keyboard often sends no `code` at all (an empty one, or "Unidentified"), so the `key` name is accepted too.
 *
 *  - Letters in a shortcut (Ctrl or Cmd + Z, M for sound) go by the letter printed on the key, `event.key`, so Ctrl + Z is undo on
 *    AZERTY and Dvorak as it is in every other program: those layouts move the letters around, and a person presses the key that says Z.
 *    Where the layout types no Latin letter at all (Russian, Greek, Hebrew, Arabic, Japanese kana ...), `event.key` is a letter of another
 *    script (or nothing usable), so the physical key (`event.code`, "KeyZ") stands in: the key where Z sits on a QWERTY board. Only then:
 *    a punctuation or symbol key is never turned into a letter, wherever it sits (Dvorak ";" is at KeyZ, AZERTY "," is at KeyM).
 *
 * Neither kind fires in the middle of an IME composition: Enter or Escape there belong to the input method, not to the app.
 */

export type KeyEventLike = {
  key: string
  code?: string
  ctrlKey?: boolean
  metaKey?: boolean
  shiftKey?: boolean
  altKey?: boolean
  /** True while an input method (IME) has an unfinished composition. */
  isComposing?: boolean
  /** Some browsers report 229 for a key that belongs to an input method, also on the keydown just after the composition ends. */
  keyCode?: number
}

export type NamedKey = 'Escape' | 'Tab' | 'Enter' | 'Space' | 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown'

const CODES: Record<NamedKey, readonly string[]> = {
  Escape: ['Escape'],
  Tab: ['Tab'],
  Enter: ['Enter', 'NumpadEnter'],
  Space: ['Space'],
  ArrowLeft: ['ArrowLeft'],
  ArrowRight: ['ArrowRight'],
  ArrowUp: ['ArrowUp'],
  ArrowDown: ['ArrowDown'],
}

/** What `event.key` says for the same keys, on keyboards that send no `code` (and the old names some browsers still use). */
const KEY_NAMES: Record<NamedKey, readonly string[]> = {
  Escape: ['Escape', 'Esc'],
  Tab: ['Tab'],
  Enter: ['Enter'],
  Space: [' ', 'Spacebar'],
  ArrowLeft: ['ArrowLeft', 'Left'],
  ArrowRight: ['ArrowRight', 'Right'],
  ArrowUp: ['ArrowUp', 'Up'],
  ArrowDown: ['ArrowDown', 'Down'],
}

/** True when this is the named key, by its physical `code` or, where the keyboard sends none, by its `key`. */
export function isNamedKey(event: KeyEventLike, name: NamedKey): boolean {
  return CODES[name].includes(event.code ?? '') || KEY_NAMES[name].includes(event.key)
}

/** True while an input method is composing, so the key belongs to it. */
export function isComposingKey(event: KeyEventLike): boolean {
  return event.isComposing === true || event.keyCode === 229
}

/** True when Ctrl, Cmd or Alt is down: a browser or system shortcut, not a key the app should answer on its own (Alt + Left is Back). */
export function hasSystemModifier(event: KeyEventLike): boolean {
  return event.ctrlKey === true || event.metaKey === true || event.altKey === true
}

/** The Latin letter this key stands for, lower case, or null. See the note at the top for which of `key` and `code` is used when. */
export function letterOf(event: KeyEventLike): string | null {
  if (/^[a-zA-Z]$/.test(event.key)) return event.key.toLowerCase()
  // The physical key stands in only where the key types no Latin letter: one letter of another script, or no usable key at all. A
  // punctuation key that happens to sit where QWERTY has a letter (Dvorak ";" at KeyZ, AZERTY "," at KeyM) is that punctuation, not the letter.
  // An accented Latin letter (Bépo's "à" sits where QWERTY has A) is a Latin letter too, and is not turned into the key under it.
  const noLatinLetter = /^(?!\p{Script=Latin})\p{L}$/u.test(event.key) || event.key === 'Unidentified' || event.key === ''
  if (!noLatinLetter) return null
  const physical = /^Key([A-Z])$/.exec(event.code ?? '')
  return physical ? physical[1].toLowerCase() : null
}

/** Ctrl or Cmd + S. The letter is read by `letterOf`, so it is S on every layout. With Shift or Alt it is the browser's own (Save as). */
export function isSaveShortcut(event: KeyEventLike): boolean {
  if (isComposingKey(event) || event.shiftKey === true || event.altKey === true) return false
  return (event.ctrlKey === true || event.metaKey === true) && letterOf(event) === 's'
}

/**
 * Escape, for a dialog or a slideshow: Escape on its own (no Ctrl, Cmd or Alt), not while an input method is composing, and not when
 * something closer to the key has already used it (`defaultPrevented`, e.g. a menu that closed itself).
 */
export function isDismissKey(event: KeyEventLike & { defaultPrevented?: boolean }): boolean {
  return isNamedKey(event, 'Escape') && !isComposingKey(event) && !hasSystemModifier(event) && event.defaultPrevented !== true
}
