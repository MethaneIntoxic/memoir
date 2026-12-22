import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTabTarget } from './modal-focus.ts'

// The dialog's own page logic (which element is tabbable, the inert page behind, the return of focus) is covered in the browser
// tests (e2e/dialogs.spec.ts). This is the one decision that does not need a browser: where Tab goes at the edges of a dialog.

test('Tab at the last item goes to the first, and Shift + Tab at the first goes to the last', () => {
  const items = ['close', 'cancel', 'confirm']
  assert.equal(nextTabTarget(items, 'confirm', false), 'close')
  assert.equal(nextTabTarget(items, 'close', true), 'confirm')
})

test('Tab in the middle is left to the browser', () => {
  const items = ['close', 'cancel', 'confirm']
  assert.equal(nextTabTarget(items, 'close', false), null)
  assert.equal(nextTabTarget(items, 'cancel', false), null)
  assert.equal(nextTabTarget(items, 'cancel', true), null)
  assert.equal(nextTabTarget(items, 'confirm', true), null)
})

test('focus that is outside the dialog comes back in at the start or the end', () => {
  const items = ['close', 'cancel', 'confirm']
  assert.equal(nextTabTarget(items, null, false), 'close')
  assert.equal(nextTabTarget(items, null, true), 'confirm')
})

test('a dialog with one item keeps Tab on it, and one with none leaves the decision to the caller', () => {
  assert.equal(nextTabTarget(['only'], 'only', false), 'only')
  assert.equal(nextTabTarget(['only'], 'only', true), 'only')
  assert.equal(nextTabTarget([], null, false), null)
})
