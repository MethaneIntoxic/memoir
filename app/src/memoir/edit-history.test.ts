import assert from 'node:assert/strict'
import test from 'node:test'
import { isDraftUnsaved, moveMemoirSection, updateMemoir, updateMemoirSection } from './document.ts'
import {
  canRedo,
  canRestoreFirst,
  canUndo,
  COALESCE_GAP_MS,
  createHistory,
  EditSession,
  focusAfterHistoryMove,
  HISTORY_LIMIT,
  historyShortcut,
  isTextEntryTarget,
  recordEdit,
  rebaseHistory,
  redoEdit,
  restoreFirstDraft,
  rewriteMayLand,
  undoEdit,
} from './edit-history.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

// Snapshots can be any object; plain labelled objects make the stacks easy to read.
const snap = (label: string) => ({ label })
type Snap = ReturnType<typeof snap>

function labels(history: { past: readonly Snap[]; present: Snap; future: readonly Snap[] }) {
  return { past: history.past.map((s) => s.label), present: history.present.label, future: history.future.map((s) => s.label) }
}

test('a new history has nothing to undo, redo or restore', () => {
  const history = createHistory(snap('a'))
  assert.equal(canUndo(history), false)
  assert.equal(canRedo(history), false)
  assert.equal(canRestoreFirst(history), false)
})

test('a recorded edit becomes a step that can be undone and redone', () => {
  const a = snap('a')
  const b = snap('b')
  const c = snap('c')
  let history = createHistory(a)
  history = recordEdit(history, b, 0)
  history = recordEdit(history, c, 10)
  assert.deepEqual(labels(history), { past: ['a', 'b'], present: 'c', future: [] })

  history = undoEdit(history)
  assert.deepEqual(labels(history), { past: ['a'], present: 'b', future: ['c'] })
  history = undoEdit(history)
  assert.deepEqual(labels(history), { past: [], present: 'a', future: ['b', 'c'] })
  assert.equal(undoEdit(history), history, 'nothing left to undo')

  history = redoEdit(history)
  history = redoEdit(history)
  assert.deepEqual(labels(history), { past: ['a', 'b'], present: 'c', future: [] })
  assert.equal(redoEdit(history), history, 'nothing left to redo')
  assert.equal(history.present, c, 'undo and redo hand back the very same objects')
})

test('recording the object that is already present is not an edit', () => {
  const a = snap('a')
  const history = createHistory(a)
  assert.equal(recordEdit(history, a, 0), history)
})

test('a new edit after undo clears redo', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0)
  history = recordEdit(history, snap('c'), 10)
  history = undoEdit(history)
  assert.equal(canRedo(history), true)
  history = recordEdit(history, snap('d'), 20)
  assert.deepEqual(labels(history), { past: ['a', 'b'], present: 'd', future: [] })
  assert.equal(canRedo(history), false)
})

test('typing in one field within the gap is one step', () => {
  const a = snap('a')
  let history = createHistory(a)
  let at = 1000
  for (const label of ['t', 'ty', 'typ', 'type', 'typed']) {
    history = recordEdit(history, snap(label), at, { key: 'title' })
    at += 200
  }
  assert.deepEqual(labels(history), { past: ['a'], present: 'typed', future: [] })
  assert.equal(undoEdit(history).present, a, 'one undo removes the whole burst')
})

test('the gap is measured from the last keystroke, so a long burst stays one step', () => {
  let history = createHistory(snap('a'))
  let at = 0
  for (let i = 0; i < 20; i += 1) {
    history = recordEdit(history, snap(`s${i}`), at, { key: 'summary' })
    at += COALESCE_GAP_MS - 100
  }
  assert.equal(history.past.length, 1)
})

test('a pause longer than the gap starts a new step', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0, { key: 'title' })
  history = recordEdit(history, snap('c'), COALESCE_GAP_MS, { key: 'title' })
  assert.equal(history.past.length, 1, 'exactly the gap still joins')
  history = recordEdit(history, snap('d'), COALESCE_GAP_MS * 2 + 1, { key: 'title' })
  assert.deepEqual(labels(history), { past: ['a', 'c'], present: 'd', future: [] })
})

test('a different field starts a new step', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0, { key: 'title' })
  history = recordEdit(history, snap('c'), 100, { key: 'summary' })
  history = recordEdit(history, snap('d'), 200, { key: 'title' })
  assert.deepEqual(labels(history), { past: ['a', 'b', 'c'], present: 'd', future: [] })
})

test('an edit without a key is a step of its own and ends the burst before and after it', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0, { key: 'title' })
  history = recordEdit(history, snap('moved'), 100)
  history = recordEdit(history, snap('c'), 200, { key: 'title' })
  history = recordEdit(history, snap('d'), 300, { key: 'title' })
  assert.deepEqual(labels(history), { past: ['a', 'b', 'moved'], present: 'd', future: [] })
  history = recordEdit(history, snap('moved again'), 400)
  history = recordEdit(history, snap('moved once more'), 450)
  assert.equal(history.past.length, 5, 'keyless edits never merge')
})

test('undo ends a burst: typing after an undo is a new step', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0, { key: 'title' })
  history = recordEdit(history, snap('c'), 100, { key: 'title' })
  history = undoEdit(history)
  history = recordEdit(history, snap('d'), 200, { key: 'title' })
  assert.deepEqual(labels(history), { past: ['a'], present: 'd', future: [] })
  history = undoEdit(history)
  history = redoEdit(history)
  history = recordEdit(history, snap('e'), 250, { key: 'title' })
  assert.equal(history.past.length, 2, 'redo also ends a burst')
})

test('typing right after an undo never merges into the step that was undone', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('b'), 0, { key: 'title' })
  history = recordEdit(history, snap('c'), 5000, { key: 'summary' })
  history = undoEdit(history)
  history = recordEdit(history, snap('d'), 5100, { key: 'summary' })
  assert.deepEqual(labels(history), { past: ['a', 'b'], present: 'd', future: [] })
})

test('a follow-up edit joins the step before it', () => {
  let history = createHistory(snap('a'))
  history = recordEdit(history, snap('attached'), 0)
  history = recordEdit(history, snap('attached, cue filled'), 1, { join: true })
  assert.deepEqual(labels(history), { past: ['a'], present: 'attached, cue filled', future: [] })

  // A follow-up to typing keeps the burst open, so the next keystroke still joins.
  history = recordEdit(history, snap('s1'), 100, { key: 'musicCue' })
  history = recordEdit(history, snap('s1 + link'), 101, { join: true })
  history = recordEdit(history, snap('s12 + link'), 150, { key: 'musicCue' })
  assert.deepEqual(labels(history), { past: ['a', 'attached, cue filled'], present: 's12 + link', future: [] })
})

test('a follow-up with nothing before it is an ordinary step', () => {
  const history = recordEdit(createHistory(snap('a')), snap('b'), 0, { join: true })
  assert.deepEqual(labels(history), { past: ['a'], present: 'b', future: [] })
})

test('history is capped, dropping the oldest step first', () => {
  let history = createHistory(snap('s0'))
  for (let i = 1; i <= HISTORY_LIMIT + 25; i += 1) history = recordEdit(history, snap(`s${i}`), i * 10_000)
  assert.equal(history.past.length, HISTORY_LIMIT)
  assert.equal(history.past[0]?.label, 's25', 'the oldest 25 steps were dropped')
  assert.equal(history.present.label, `s${HISTORY_LIMIT + 25}`)

  let back = history
  while (canUndo(back)) back = undoEdit(back)
  assert.equal(back.present.label, 's25')
})

test('the cap can be changed', () => {
  let history = createHistory(snap('a'))
  for (const label of ['b', 'c', 'd', 'e']) history = recordEdit(history, snap(label), 0, {}, { limit: 2 })
  assert.deepEqual(labels(history), { past: ['c', 'd'], present: 'e', future: [] })
})

test('the first draft survives the cap', () => {
  const first = snap('first')
  let history = createHistory(first)
  for (let i = 0; i < HISTORY_LIMIT + 10; i += 1) history = recordEdit(history, snap(`s${i}`), i * 10_000)
  history = restoreFirstDraft(history)
  assert.equal(history.present, first)
})

test('restoring the first draft is itself a step that can be undone and redone', () => {
  const first = snap('first')
  let history = createHistory(first)
  history = recordEdit(history, snap('b'), 0)
  history = recordEdit(history, snap('c'), 10)
  const edited = history.present

  history = restoreFirstDraft(history)
  assert.equal(history.present, first)
  assert.equal(canRestoreFirst(history), false)
  assert.equal(history.future.length, 0, 'it is a new edit, so redo is cleared')

  history = undoEdit(history)
  assert.equal(history.present, edited, 'one undo brings back the edited state')
  assert.equal(canRestoreFirst(history), true)
  history = redoEdit(history)
  assert.equal(history.present, first)
})

test('restoring does nothing at the first draft and ends a burst', () => {
  const history = createHistory(snap('first'))
  assert.equal(restoreFirstDraft(history), history)

  let typed = recordEdit(history, snap('b'), 0, { key: 'title' })
  typed = restoreFirstDraft(typed)
  typed = recordEdit(typed, snap('c'), 10, { key: 'title' })
  assert.deepEqual(labels(typed), { past: ['first', 'b', 'first'], present: 'c', future: [] })
})

test('rebase swaps a snapshot everywhere and leaves the rest alone', () => {
  const a = snap('a')
  const b = snap('b')
  const c = snap('c')
  const b2 = snap('b stored')
  let history = createHistory(a)
  history = recordEdit(history, b, 0)
  history = recordEdit(history, c, 10_000)
  history = undoEdit(history)
  const rebased = rebaseHistory(history, b, b2)
  assert.equal(rebased.present, b2)
  assert.deepEqual(rebased.future, [c])
  assert.equal(rebased.first, a)
  assert.equal(rebaseHistory(history, snap('unknown'), b2), history, 'an unknown snapshot changes nothing')
  assert.equal(rebaseHistory(history, b, b), history)
})

// The session wraps the rules for the app: it also knows which document it belongs to.
type Doc = { id: string; text: string }
const doc = (text: string, id = 'm1'): Doc => ({ id, text })
const sameDoc = (a: Doc, b: Doc) => a.id === b.id

test('a session does nothing until it is opened and ends when closed', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  session.record(a, doc('b'), 0)
  assert.equal(session.undo(a), null)
  assert.deepEqual(session.state(), { canUndo: false, canRedo: false, canRestoreFirst: false })

  session.open(a)
  session.record(a, doc('b'), 0)
  assert.equal(session.state().canUndo, true)
  session.close()
  assert.equal(session.active, false)
  assert.equal(session.state().canUndo, false)
})

test('opening again for the same document keeps the history', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  const b = doc('b')
  session.open(a)
  session.record(a, b, 0)
  session.open(b)
  assert.equal(session.undo(b), a)
  session.open(doc('other', 'm2'))
  assert.equal(session.state().canRedo, false, 'another document starts fresh')
})

test('undo, redo and restore return the draft to show and need the live draft to match', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  const b = doc('b')
  const c = doc('c')
  session.open(a)
  session.record(a, b, 0)
  session.record(b, c, 5000)

  assert.equal(session.undo(c), b)
  assert.equal(session.redo(b), c)
  assert.equal(session.restoreFirst(c), a)
  assert.equal(session.undo(a), c)
  assert.equal(session.redo(c), a)
  assert.equal(session.redo(a), null, 'nothing to redo')
  assert.equal(session.restoreFirst(a), null, 'already the first draft')
  assert.equal(session.epoch, 5, 'each real move counts, a refused one does not')
})

test('a draft the history did not see is not guessed about', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  session.open(a)
  session.record(a, doc('b'), 0)
  const stranger = doc('elsewhere')
  assert.equal(session.undo(stranger), null)
  assert.equal(session.state().canUndo, false, 'the history restarts from what is on screen')
  assert.equal(session.undo(null), null)
})

test('replacing the draft by its stored copy keeps undo working on the stored copy', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  const b = doc('b')
  const bStored = doc('b')
  session.open(a)
  session.record(a, b, 0)
  session.replace(b, bStored)
  assert.equal(session.undo(bStored), a)
  assert.equal(session.redo(a), bStored, 'redo returns the stored object itself')
})

test('replacing the draft by another memoir, or none, ends the session', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  session.open(a)
  session.record(a, doc('b'), 0)
  session.replace(a, doc('x', 'm2'))
  assert.equal(session.active, false)

  session.open(a)
  session.replace(a, null)
  assert.equal(session.active, false)
})

test('a rewrite may land only if nothing moved through the history since it started', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  const b = doc('b')
  session.open(a)
  session.record(a, b, 0)

  const startedAt = session.epoch
  assert.equal(rewriteMayLand(startedAt, session.epoch), true)
  const typed = doc('typed meanwhile')
  session.record(b, typed, 5000)
  assert.equal(rewriteMayLand(startedAt, session.epoch), true, 'ordinary editing does not cancel it')

  session.undo(typed)
  assert.equal(rewriteMayLand(startedAt, session.epoch), false, 'undo cancels it')
})

test('redo and the first draft cancel a rewrite in flight too', () => {
  const session = new EditSession<Doc>(sameDoc)
  const a = doc('a')
  const b = doc('b')
  session.open(a)
  session.record(a, b, 0)
  session.undo(b)

  let startedAt = session.epoch
  session.redo(a)
  assert.equal(rewriteMayLand(startedAt, session.epoch), false)

  startedAt = session.epoch
  session.restoreFirst(b)
  assert.equal(rewriteMayLand(startedAt, session.epoch), false)
})

test('shortcuts: ctrl or cmd + Z undoes, with shift it redoes, ctrl + Y redoes', () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) =>
    ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods })
  const body = { tagName: 'BODY' }

  assert.equal(historyShortcut(key('z', { ctrlKey: true }), body), 'undo')
  assert.equal(historyShortcut(key('z', { metaKey: true }), body), 'undo')
  assert.equal(historyShortcut(key('Z', { ctrlKey: true, shiftKey: true }), body), 'redo')
  assert.equal(historyShortcut(key('z', { metaKey: true, shiftKey: true }), body), 'redo')
  assert.equal(historyShortcut(key('y', { ctrlKey: true }), body), 'redo')
  assert.equal(historyShortcut(key('y', { metaKey: true }), body), null)
  assert.equal(historyShortcut(key('y', { ctrlKey: true, shiftKey: true }), body), null)
  assert.equal(historyShortcut(key('z'), body), null, 'a bare Z is just a letter')
  assert.equal(historyShortcut(key('z', { ctrlKey: true, altKey: true }), body), null)
  assert.equal(historyShortcut(key('a', { ctrlKey: true }), body), null)
  assert.equal(historyShortcut(key('z', { ctrlKey: true }), null), 'undo')
})

test('shortcuts leave the browser to undo inside text fields', () => {
  const undoKey = { key: 'z', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }
  assert.equal(historyShortcut(undoKey, { tagName: 'TEXTAREA' }), null)
  assert.equal(historyShortcut(undoKey, { tagName: 'INPUT', type: 'text' }), null)
  assert.equal(historyShortcut(undoKey, { tagName: 'INPUT', type: 'date' }), null)
  assert.equal(historyShortcut(undoKey, { tagName: 'INPUT' }), null, 'an input without a type is a text input')
  assert.equal(historyShortcut(undoKey, { tagName: 'DIV', isContentEditable: true }), null)
  assert.equal(historyShortcut(undoKey, { tagName: 'BUTTON' }), 'undo')
  assert.equal(historyShortcut(undoKey, { tagName: 'INPUT', type: 'file' }), 'undo')
  assert.equal(historyShortcut(undoKey, { tagName: 'INPUT', type: 'checkbox' }), 'undo')
  assert.equal(isTextEntryTarget({ tagName: 'input', type: 'TEXT' }), true)
})

// The same moves the app makes, on real memoirs, checking the app's own saved-or-not rule.
function openEditor(archive: Memoir[], memoir: Memoir) {
  const session = new EditSession<Memoir>((a, b) => a.id === b.id)
  session.open(memoir)
  return { session, draft: memoir, archive }
}

test('undoing back to the saved memoir reads as no unsaved changes', () => {
  const stored = createSampleMemoir()
  const archive = [stored]
  const { session } = openEditor(archive, stored)
  assert.equal(isDraftUnsaved(stored, archive), false)

  const edited = updateMemoir(stored, { title: 'A new title' })
  session.record(stored, edited, 0, { key: 'title' })
  assert.equal(isDraftUnsaved(edited, archive), true)

  const back = session.undo(edited)
  assert.equal(back, stored)
  assert.equal(isDraftUnsaved(back, archive), false, 'the saved object is the draft again')

  const forward = session.redo(back)
  assert.equal(isDraftUnsaved(forward, archive), true)
})

test('after a save, undo and redo cross the saved state and the dirty check stays right', () => {
  const opened = createSampleMemoir()
  const session = new EditSession<Memoir>((a, b) => a.id === b.id)
  session.open(opened)

  const first = updateMemoirSection(opened, 'section-1', 'caption', 'Edited caption')
  session.record(opened, first, 0, { key: 'section-1:caption' })

  // Save: storage hands back its own copy and the draft becomes that copy.
  const savedFrom = first
  const saved: Memoir = structuredClone(updateMemoir(savedFrom, {}))
  const archive: Memoir[] = [saved]
  session.rebase(savedFrom, saved)
  session.replace(savedFrom, saved)
  let draft = saved
  assert.equal(isDraftUnsaved(draft, archive), false)
  assert.equal(session.state().canUndo, true, 'saving does not clear the history')

  // A later edit is unsaved. Undoing it is saved again.
  const later = moveMemoirSection(draft, 'section-1', 1)
  session.record(draft, later, 10_000)
  draft = later
  assert.equal(isDraftUnsaved(draft, archive), true)
  draft = session.undo(draft) as Memoir
  assert.equal(draft, saved)
  assert.equal(isDraftUnsaved(draft, archive), false)

  // Undo across the save: the text from before the save is unsaved relative to the archive.
  draft = session.undo(draft) as Memoir
  assert.equal(draft, opened)
  assert.equal(isDraftUnsaved(draft, archive), true)

  // Redo forward to the saved state is saved again, and one more redo is the later edit, unsaved.
  draft = session.redo(draft) as Memoir
  assert.equal(draft, saved)
  assert.equal(isDraftUnsaved(draft, archive), false)
  draft = session.redo(draft) as Memoir
  assert.equal(draft, later)
  assert.equal(isDraftUnsaved(draft, archive), true)
})

test('a save finishing after more typing keeps undo pointed at the stored copy', () => {
  const opened = createSampleMemoir()
  const session = new EditSession<Memoir>((a, b) => a.id === b.id)
  session.open(opened)

  const savedFrom = updateMemoir(opened, { title: 'Saved title' })
  session.record(opened, savedFrom, 0, { key: 'title' })
  const typedMeanwhile = updateMemoir(savedFrom, { summary: 'Typed during the write' })
  session.record(savedFrom, typedMeanwhile, 5000, { key: 'summary' })

  const saved: Memoir = structuredClone(savedFrom)
  const archive = [saved]
  session.rebase(savedFrom, saved)

  const back = session.undo(typedMeanwhile)
  assert.equal(back, saved)
  assert.equal(isDraftUnsaved(back, archive), false)
})

test('the first draft is the memoir as the editor opened it, and restoring it is undoable', () => {
  const opened = createSampleMemoir()
  const archive = [opened]
  const session = new EditSession<Memoir>((a, b) => a.id === b.id)
  session.open(opened)

  const one = updateMemoir(opened, { title: 'One' })
  session.record(opened, one, 0, { key: 'title' })
  const two = moveMemoirSection(one, 'section-2', -1)
  session.record(one, two, 10_000)

  const restored = session.restoreFirst(two)
  assert.equal(restored, opened)
  assert.equal(isDraftUnsaved(restored, archive), false)
  assert.equal(session.undo(restored), two)
})

test('saving in the middle of typing ends the burst, so undo stops at the saved copy', () => {
  type M = { id: string; t: string }
  const session = new EditSession<M>((a, b) => a.id === b.id)
  const s0 = { id: 'a', t: '' }
  session.open(s0)
  const s1 = { id: 'a', t: 'h' }
  session.record(s0, s1, 0, { key: 'title' })
  const s2 = { id: 'a', t: 'he' }
  session.record(s1, s2, 100, { key: 'title' })

  const saved = { ...s2 }
  session.rebase(s2, saved)
  session.replace(s2, saved)
  const s3 = { id: 'a', t: 'hel' }
  session.record(saved, s3, 600, { key: 'title' })

  assert.equal(session.undo(s3), saved, 'undo lands on the saved copy, not before it')
  assert.equal(session.undo(saved), s0)
})

test('a swap that is not the present snapshot leaves the burst open', () => {
  let history = createHistory(snap('a'))
  const b = snap('b')
  history = recordEdit(history, b, 0, { key: 'title' })
  history = recordEdit(history, snap('c'), 100, { key: 'title' })
  history = rebaseHistory(history, b, snap('b stored'))
  history = recordEdit(history, snap('d'), 200, { key: 'title' })
  assert.equal(history.past.length, 1)
})

test('focus moves on when a toolbar button turns itself off', () => {
  const state = (canUndo: boolean, canRedo: boolean, canRestoreFirst: boolean) => ({ canUndo, canRedo, canRestoreFirst })
  assert.equal(focusAfterHistoryMove('undo', state(true, true, true)), null, 'still on: keeps focus')
  assert.equal(focusAfterHistoryMove('undo', state(false, true, false)), 'redo', 'the last undo goes to Redo')
  assert.equal(focusAfterHistoryMove('redo', state(true, false, true)), 'undo', 'the last redo goes to Undo')
  assert.equal(focusAfterHistoryMove('restore', state(true, false, false)), 'undo', 'restore goes to Undo')
  assert.equal(focusAfterHistoryMove('restore', state(false, false, false)), null, 'nothing is left on')
})
