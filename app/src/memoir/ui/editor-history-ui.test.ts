import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../../test-support/register-tsx.mjs'
import type { HistoryState } from '../edit-history.ts'
import { createSampleMemoir } from '../test-fixtures.ts'

const { EditorScreen } = await import('./EditorScreen.tsx')

const noop = () => {}

function render(history: HistoryState, hasUnsavedChanges = false) {
  const draft = createSampleMemoir()
  return renderToStaticMarkup(createElement(EditorScreen, {
    draft,
    currentAssetMap: new Map(draft.assets.map((asset) => [asset.id, asset])),
    busyRewrite: null,
    hasUnsavedChanges,
    showDebugUi: false,
    history,
    onUndo: noop,
    onRedo: noop,
    onRestoreFirstDraft: noop,
    onDone: noop,
    onDayChange: noop,
    onFeelingChange: noop,
    nameSuggestions: { people: [], places: [] },
    onAddName: noop,
    onRemoveName: noop, tripSuggestions: [], onTripChange: noop,
    onTitleChange: noop,
    onSummaryChange: noop,
    onQuoteChange: noop,
    onNotesChange: noop,
    onOwnWordsChange: noop, onVoiceNoteChange: noop,
    onMusicCueChange: noop,
    onMusicTrackChange: noop,
    onSectionChange: noop,
    onRewriteSection: noop,
    onMoveSection: noop, onDeleteSection: noop, onChangePhoto: noop, onAddPhotos: noop,
    onSave: noop,
    onDiagnostics: noop,
  }))
}

/** The opening tag of the button with this visible text. */
function button(markup: string, text: string) {
  const match = new RegExp(`<button([^>]*)>(?:<[^>]+>)*${text}</button>`).exec(markup)
  assert.ok(match, `no "${text}" button`)
  return match[1] as string
}

const NOTHING: HistoryState = { canUndo: false, canRedo: false, canRestoreFirst: false }

test('the toolbar has Undo, Redo and Restore first draft, all off when there is no history', () => {
  const markup = render(NOTHING)
  for (const name of ['Undo', 'Redo', 'Restore first draft']) {
    assert.match(button(markup, name), /\bdisabled\b/, `${name} is disabled`)
  }
})

test('each button turns on by itself', () => {
  assert.doesNotMatch(button(render({ ...NOTHING, canUndo: true }), 'Undo'), /\bdisabled\b/)
  assert.match(button(render({ ...NOTHING, canUndo: true }), 'Redo'), /\bdisabled\b/)
  assert.doesNotMatch(button(render({ ...NOTHING, canRedo: true }), 'Redo'), /\bdisabled\b/)
  assert.match(button(render({ ...NOTHING, canRedo: true }), 'Undo'), /\bdisabled\b/)
  assert.doesNotMatch(button(render({ ...NOTHING, canRestoreFirst: true }), 'Restore first draft'), /\bdisabled\b/)
  assert.match(button(render({ ...NOTHING, canRestoreFirst: true }), 'Undo'), /\bdisabled\b/)
})

test('the history buttons are named, grouped and not primary', () => {
  const markup = render({ canUndo: true, canRedo: true, canRestoreFirst: true }, true)
  assert.match(markup, /role="group" aria-label="Edit history"/)
  assert.match(button(markup, 'Undo'), /aria-keyshortcuts="Control\+Z Meta\+Z"/)
  assert.match(button(markup, 'Redo'), /aria-keyshortcuts="[^"]*Control\+Y"/)
  for (const name of ['Undo', 'Redo', 'Restore first draft']) {
    assert.doesNotMatch(button(markup, name), /btn-primary/, `${name} is not the primary action`)
  }
  assert.equal(markup.match(/btn-primary/g)?.length, 1, 'Save stays the one primary action')
  assert.match(button(markup, 'Save'), /btn-primary/)
})

test('the saved or unsaved line and the Save button follow the draft, whatever the history says', () => {
  const full: HistoryState = { canUndo: true, canRedo: true, canRestoreFirst: true }
  const clean = render(full, false)
  assert.match(clean, /All changes saved/)
  assert.match(button(clean, 'Save'), /\bdisabled\b/)

  const dirty = render(full, true)
  assert.match(dirty, /Unsaved changes/)
  assert.doesNotMatch(button(dirty, 'Save'), /\bdisabled\b/)
})

test('the new copy is plain: sentence case, no exclamation marks', () => {
  const markup = render({ canUndo: true, canRedo: true, canRestoreFirst: true })
  const text = markup.replace(/<[^>]+>/g, ' ')
  assert.doesNotMatch(text, /!/)
  assert.match(text, /\bUndo\b/)
  assert.match(text, /\bRestore first draft\b/)
})
