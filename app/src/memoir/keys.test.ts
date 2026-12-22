import assert from 'node:assert/strict'
import test from 'node:test'
import { historyShortcut } from './edit-history.ts'
import { hasSystemModifier, isComposingKey, isDismissKey, isSaveShortcut, isNamedKey, letterOf, type KeyEventLike } from './keys.ts'

const press = (key: string, code: string, extra: Partial<KeyEventLike> = {}): KeyEventLike => ({ key, code, ...extra })
const body = { tagName: 'BODY' }
const command = (key: string, code: string, extra: Partial<KeyEventLike> = {}) =>
  ({ ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...press(key, code, extra) }) as KeyEventLike & {
    ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean
  }

test('named keys are matched by their physical code, or by their key name where there is no code', () => {
  assert.equal(isNamedKey(press('Escape', 'Escape'), 'Escape'), true)
  assert.equal(isNamedKey(press('Esc', ''), 'Escape'), true, 'an old browser name, no code')
  assert.equal(isNamedKey(press('Unidentified', 'Escape'), 'Escape'), true, 'the code alone is enough')
  assert.equal(isNamedKey(press('Enter', 'NumpadEnter'), 'Enter'), true)
  assert.equal(isNamedKey(press('Enter', ''), 'Enter'), true, 'a phone keyboard sends no code')
  assert.equal(isNamedKey(press(' ', 'Space'), 'Space'), true)
  assert.equal(isNamedKey(press(' ', ''), 'Space'), true)
  assert.equal(isNamedKey(press('Spacebar', ''), 'Space'), true)
  assert.equal(isNamedKey(press('ArrowLeft', 'Numpad4'), 'ArrowLeft'), true, 'the numpad arrow with Num Lock off')
  assert.equal(isNamedKey(press('4', 'Numpad4'), 'ArrowLeft'), false, 'the numpad 4 with Num Lock on is a digit')
  assert.equal(isNamedKey(press('Tab', 'Tab'), 'Tab'), true)
  assert.equal(isNamedKey(press('a', 'KeyA'), 'Escape'), false)
  assert.equal(isNamedKey(press('Enter', 'Enter'), 'Space'), false)
})

test('the letter of a key is the printed letter on a Latin layout, and the physical key on a layout without Latin letters', () => {
  assert.equal(letterOf(press('z', 'KeyZ')), 'z', 'QWERTY')
  assert.equal(letterOf(press('Z', 'KeyZ', { shiftKey: true })), 'z', 'with Shift')
  assert.equal(letterOf(press('z', 'KeyW')), 'z', 'AZERTY: the key that says Z sits where QWERTY has W')
  assert.equal(letterOf(press('w', 'KeyZ')), 'w', 'AZERTY: the key where QWERTY has Z says W')
  assert.equal(letterOf(press('z', 'Slash')), 'z', 'Dvorak: Z is at the bottom right')
  assert.equal(letterOf(press('я', 'KeyZ')), 'z', 'Russian: no Latin letter, so the physical key')
  assert.equal(letterOf(press('ζ', 'KeyZ')), 'z', 'Greek')
  assert.equal(letterOf(press('ז', 'KeyZ')), 'z', 'Hebrew')
  assert.equal(letterOf(press('Unidentified', 'KeyZ')), 'z', 'a key the browser could not name')
  assert.equal(letterOf(press('', 'KeyZ')), 'z', 'no key at all')
  assert.equal(letterOf(press('à', 'KeyZ')), null, 'Bépo: "à" is an accented Latin letter, not the Z the key is under')
  assert.equal(letterOf(press('é', 'KeyW')), null, 'an accented Latin letter is not the physical letter')
  assert.equal(letterOf(press(';', 'KeyZ')), null, 'Dvorak: the semicolon is at the QWERTY Z, and is not Z')
  assert.equal(letterOf(press(',', 'KeyM')), null, 'AZERTY: the comma is at the QWERTY M, and is not M')
  assert.equal(letterOf(press('Process', 'KeyZ')), null, 'a key the input method took is not a letter (and never fires while composing)')
  assert.equal(letterOf(press('Dead', 'KeyZ')), null, 'a dead key is not a letter')
  assert.equal(letterOf(press('1', 'Digit1')), null)
  assert.equal(letterOf(press('Escape', 'Escape')), null)
  assert.equal(letterOf(press('é', 'Digit2')), null, 'a letter that is not on a physical letter key, and not a Latin a to z')
  assert.equal(letterOf(press('Unidentified', '')), null)
})

test('a key that belongs to an input method is recognised', () => {
  assert.equal(isComposingKey(press('Enter', 'Enter', { isComposing: true })), true)
  assert.equal(isComposingKey(press('Process', '', { keyCode: 229 })), true, 'the keydown after the composition ends reports 229')
  assert.equal(isComposingKey(press('Enter', 'Enter', { isComposing: false, keyCode: 13 })), false)
  assert.equal(isComposingKey(press('Enter', 'Enter')), false)
})

test('Escape closes a dialog only when it is plain, not composing, and not already used', () => {
  assert.equal(isDismissKey(press('Escape', 'Escape')), true)
  assert.equal(isDismissKey(press('Unidentified', 'Escape')), true)
  assert.equal(isDismissKey(press('Escape', 'Escape', { isComposing: true })), false, 'Escape cancels the composition, not the dialog')
  assert.equal(isDismissKey(press('Escape', 'Escape', { keyCode: 229 })), false)
  assert.equal(isDismissKey({ ...press('Escape', 'Escape'), defaultPrevented: true }), false)
  assert.equal(isDismissKey(press('Escape', 'Escape', { ctrlKey: true })), false)
  assert.equal(isDismissKey(press('a', 'KeyA')), false)
})

test('Ctrl, Cmd and Alt are system modifiers; Shift is not', () => {
  assert.equal(hasSystemModifier(press('a', 'KeyA')), false)
  assert.equal(hasSystemModifier(press('a', 'KeyA', { shiftKey: true })), false)
  assert.equal(hasSystemModifier(press('ArrowLeft', 'ArrowLeft', { altKey: true })), true, 'Alt + Left is the browser\'s Back')
  assert.equal(hasSystemModifier(press('a', 'KeyA', { ctrlKey: true })), true)
  assert.equal(hasSystemModifier(press('a', 'KeyA', { metaKey: true })), true)
})

test('undo and redo follow the letter on the key, on every layout', () => {
  assert.equal(historyShortcut(command('z', 'KeyZ'), body), 'undo', 'QWERTY')
  assert.equal(historyShortcut(command('z', 'KeyW'), body), 'undo', 'AZERTY')
  assert.equal(historyShortcut(command('z', 'Slash'), body), 'undo', 'Dvorak')
  assert.equal(historyShortcut(command('я', 'KeyZ'), body), 'undo', 'Russian')
  assert.equal(historyShortcut(command('Я', 'KeyZ', { shiftKey: true }), body), 'redo', 'Russian with Shift')
  assert.equal(historyShortcut(command('н', 'KeyY'), body), 'redo', 'Russian, the key where QWERTY has Y')
  assert.equal(historyShortcut(command('y', 'KeyY'), body), 'redo')
  // The key that is Z on QWERTY says W on AZERTY, and Ctrl + W is not undo there.
  assert.equal(historyShortcut(command('w', 'KeyZ'), body), null)
  assert.equal(historyShortcut(command('à', 'KeyZ'), body), null, 'Bépo: Ctrl + à is not undo')
  assert.equal(historyShortcut(command(';', 'KeyZ'), body), null, 'Dvorak: Ctrl + ; sits at the QWERTY Z and is not undo')
})

test('undo and redo wait while an input method is composing, and in text fields', () => {
  assert.equal(historyShortcut(command('z', 'KeyZ', { isComposing: true }), body), null)
  assert.equal(historyShortcut(command('Process', 'KeyZ', { keyCode: 229 }), body), null)
  assert.equal(historyShortcut(command('z', 'KeyZ'), { tagName: 'TEXTAREA' }), null)
  assert.equal(historyShortcut(command('я', 'KeyZ'), { tagName: 'INPUT', type: 'text' }), null)
})

test('Ctrl or Cmd + S saves, by the letter on the key, and leaves Save as and composing alone', () => {
  assert.equal(isSaveShortcut(press('s', 'KeyS', { ctrlKey: true })), true)
  assert.equal(isSaveShortcut(press('s', 'KeyS', { metaKey: true })), true)
  assert.equal(isSaveShortcut(press('s', 'Semicolon', { ctrlKey: true })), true, 'Dvorak')
  assert.equal(isSaveShortcut(press('ы', 'KeyS', { ctrlKey: true })), true, 'Russian')
  assert.equal(isSaveShortcut(press('o', 'KeyS', { ctrlKey: true })), false, 'Dvorak: the QWERTY S key says O')
  assert.equal(isSaveShortcut(press('s', 'KeyS')), false)
  assert.equal(isSaveShortcut(press('S', 'KeyS', { ctrlKey: true, shiftKey: true })), false)
  assert.equal(isSaveShortcut(press('s', 'KeyS', { ctrlKey: true, altKey: true })), false, 'AltGr + S types a letter on some layouts')
  assert.equal(isSaveShortcut(press('s', 'KeyS', { ctrlKey: true, isComposing: true })), false)
})
