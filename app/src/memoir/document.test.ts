import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createMemoirDraft,
  isDraftUnsaved,
  moveMemoirSection,
  resolveDraftAfterSave,
  updateMemoirSection,
} from './document.ts'
import { createSampleAssets, createSampleGeneratePayload } from './test-fixtures.ts'

test('createMemoirDraft keeps payload diagnostics and selected inputs together', () => {
  const draft = createMemoirDraft({
    assets: createSampleAssets(),
    tone: 'editorial',
    theme: 'film-notes',
    notes: 'Platform light and a long ride home.',
    musicCue: 'Slow jazz',
    payload: createSampleGeneratePayload(),
  })

  assert.equal(draft.tone, 'editorial')
  assert.equal(draft.theme, 'film-notes')
  assert.equal(draft.sections.length, 3)
  assert.equal(draft.diagnostics.reason, 'live-model')
})

test('section updates stay local and section moves reorder the memoir body', () => {
  const original = createMemoirDraft({
    assets: createSampleAssets(),
    tone: 'romantic',
    theme: 'noir-journal',
    notes: 'Quiet carriage reflections.',
    musicCue: 'Station piano',
    payload: createSampleGeneratePayload(),
  })

  const updated = updateMemoirSection(original, 'section-2', 'caption', 'A sharper middle beat.')
  const moved = moveMemoirSection(updated, 'section-3', -1)
  const untouched = updateMemoirSection(original, 'missing-section', 'body', 'Should be ignored')

  assert.equal(updated.sections[1]?.caption, 'A sharper middle beat.')
  assert.equal(moved.sections[1]?.id, 'section-3')
  assert.equal(untouched, original)
})

test('resolveDraftAfterSave only swaps in the saved copy when the draft was not touched meanwhile', () => {
  const original = createMemoirDraft({
    assets: createSampleAssets(),
    tone: 'romantic',
    theme: 'soft-archive',
    notes: '',
    musicCue: '',
    payload: createSampleGeneratePayload(),
  })
  const savedFrom = { ...original, updatedAt: '2026-01-01T00:00:00.000Z' }
  const saved = { ...savedFrom, updatedAt: '2026-01-01T00:00:05.000Z' }

  // Untouched while the write was running: the saved copy replaces it.
  assert.equal(resolveDraftAfterSave(savedFrom, savedFrom, saved), saved)

  // Edited while the write was running: the live edit is kept and stays unsaved.
  const edited = { ...savedFrom, title: 'Edited mid-save', updatedAt: '2026-01-01T00:00:02.000Z' }
  assert.equal(resolveDraftAfterSave(edited, savedFrom, saved), edited)

  // Edited within the same timestamp: it is still a different revision, so it is kept.
  const sameStamp = { ...savedFrom, title: 'Same millisecond' }
  assert.equal(sameStamp.updatedAt, savedFrom.updatedAt)
  assert.equal(resolveDraftAfterSave(sameStamp, savedFrom, saved), sameStamp)

  // Another memoir was opened, or the draft was closed, while the write was running.
  const other = { ...savedFrom, id: 'someone-else' }
  assert.equal(resolveDraftAfterSave(other, savedFrom, saved), other)
  assert.equal(resolveDraftAfterSave(null, savedFrom, saved), null)
})

test('isDraftUnsaved compares the open draft to its archive entry by identity', () => {
  const entry = createMemoirDraft({
    assets: createSampleAssets(),
    tone: 'romantic',
    theme: 'soft-archive',
    notes: '',
    musicCue: '',
    payload: createSampleGeneratePayload(),
  })
  const archive = [entry]

  assert.equal(isDraftUnsaved(null, archive), false)
  assert.equal(isDraftUnsaved(entry, archive), false)
  // Same id and same timestamp, but a different revision.
  assert.equal(isDraftUnsaved({ ...entry, title: 'Edited' }, archive), true)
  // Not in the archive at all.
  assert.equal(isDraftUnsaved(entry, []), true)
})
