import assert from 'node:assert/strict'
import test from 'node:test'
import { createSerialQueue } from './backup-flow.ts'
import {
  applySectionRewrite,
  createMemoirDraft,
  deleteMemoirSection,
  isDraftUnsaved,
  mergeDraftForSave,
  moveMemoirSection,
  resolveDraftAfterArchiveUpdate,
  resolveDraftAfterDelete,
  resolveDraftAfterSave,
  settleCapsule,
  rewriteButtonState,
  updateMemoirDay,
  updateMemoirSection,
  upsertMemoirInArchive,
} from './document.ts'
import { pendingEditorDay } from './day-clock.ts'
import { parseMemoir } from './validation.ts'
import { createSampleAssets, createSampleGeneratePayload, createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

test('saving an open edit keeps unrelated restored fields and wins conflicts', () => {
  const base = { ...createSampleMemoir(), dayDate: '2026-04-24' }
  const draft = { ...base, title: 'My title', dayDate: undefined }
  const stored = structuredClone({ ...base, title: 'Restored title', summary: 'Restored summary', dayDate: '2026-04-23' })
  const saved = mergeDraftForSave(draft, base, stored)
  assert.equal(saved.title, 'My title')
  assert.equal(saved.summary, 'Restored summary')
  assert.equal(saved.dayDate, undefined)
  assert.deepEqual(saved.sections, stored.sections)
  assert.ok(parseMemoir(saved))
})

test('two edits to different sections still conflict as whole lists', () => {
  const base = createSampleMemoir()
  const draft = updateMemoirSection(base, base.sections[0].id, 'caption', 'My first caption')
  const stored = updateMemoirSection(base, base.sections[1].id, 'caption', 'Restored second caption')
  assert.deepEqual(mergeDraftForSave(draft, base, stored).sections, draft.sections)
})

test('saving keeps the open sections and photos together if the restored photos no longer fit', () => {
  const base = createSampleMemoir()
  const draft = updateMemoirSection(base, base.sections[0].id, 'caption', 'My caption')
  const assets = base.assets.map((asset) => ({ ...asset, id: `restored-${asset.id}` }))
  const stored = {
    ...base, assets, summary: 'Restored summary',
    sections: base.sections.map((section) => ({ ...section, assetId: `restored-${section.assetId}` })),
  }
  const saved = mergeDraftForSave(draft, base, stored)
  assert.equal(saved.summary, stored.summary)
  assert.deepEqual(saved.sections, draft.sections)
  assert.deepEqual(saved.assets, draft.assets)
  assert.ok(parseMemoir(saved))
})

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

test('a late delete clears only the exact deleted draft revision', async () => {
  const deleted = createSampleMemoir()
  const edited = { ...deleted, title: 'Edited during delete' }
  const other = { ...edited, id: 'other' }
  let open = deleted
  const finishDelete = Promise.resolve().then(() => resolveDraftAfterDelete(open, [deleted], deleted))
  open = other
  assert.equal(await finishDelete, other)
  assert.equal(resolveDraftAfterDelete(edited, [deleted], deleted), edited)
  assert.equal(resolveDraftAfterDelete(deleted, [deleted], deleted), null)
})

test('delete all clears the open saved draft and keeps an edited draft', () => {
  const saved = createSampleMemoir()
  const edited = { ...saved, title: 'Edited while deleting' }
  assert.equal(resolveDraftAfterDelete(saved, [saved]), null)
  assert.equal(resolveDraftAfterDelete(edited, [saved]), edited)
})

test('a single delete clears the saved revision after a queued write replaced its object', async () => {
  const requested = createSampleMemoir()
  let archive = [requested]
  let draft: Memoir | null = requested
  const queue = createSerialQueue()
  const write = queue(async () => {
    const stored = structuredClone(archive)
    draft = resolveDraftAfterArchiveUpdate(draft, archive, stored)
    archive = stored
  })
  const deleteDraft = queue(async () => resolveDraftAfterDelete(draft, archive, requested))
  await write
  const [live] = archive
  assert.notEqual(live, requested)
  assert.equal(await deleteDraft, null)
  const edit = { ...live, title: 'Edited in the same millisecond' }
  assert.equal(resolveDraftAfterDelete(edit, [live], requested), edit)
  assert.equal(resolveDraftAfterDelete(live, [live], { ...requested, updatedAt: '2026-01-01T00:00:00Z' }), live)
})

test('while one chapter is rewriting, all rewrite buttons are disabled', () => {
  const { id, sections: [first, second] } = createSampleMemoir()
  const pending = { memoirId: id, sectionId: first.id, field: 'body' as const, original: first.body }
  assert.deepEqual(rewriteButtonState(id, first.id, pending, false), { busy: true, disabled: true })
  assert.deepEqual(rewriteButtonState(id, second.id, pending, false), { busy: false, disabled: true })
  assert.deepEqual(rewriteButtonState('other', first.id, pending, false), { busy: false, disabled: true })
  assert.deepEqual(rewriteButtonState(id, second.id, null, true), { busy: false, disabled: true })
  assert.deepEqual(rewriteButtonState(id, second.id, null, false), { busy: false, disabled: false })
})

test('a late rewrite only replaces its original field in the same memoir', async () => {
  const draft = createSampleMemoir()
  const section = draft.sections[0]
  const request = { memoirId: draft.id, sectionId: section.id, field: 'body' as const, original: section.body }
  const typed = updateMemoirSection(draft, section.id, 'body', 'New typing')
  const other = { ...draft, id: 'other' }
  let open = draft
  const rewrite = Promise.resolve('AI result').then((text) => applySectionRewrite(open, request, text))
  open = typed
  assert.equal(await rewrite, null)
  assert.equal(open.sections[0].body, 'New typing')
  assert.equal(applySectionRewrite(other, request, 'AI result'), null)
  assert.equal(applySectionRewrite({ ...draft, sections: [] }, request, 'AI result'), null)
  assert.equal(applySectionRewrite(draft, request, 'AI result')?.sections[0].body, 'AI result')
})

test('a pending edit date is applied when it becomes valid at UTC midnight', () => {
  const draft = createSampleMemoir()
  const typed = '2026-06-16'
  const before = new Date('2026-06-14T23:59:59Z')
  const after = new Date('2026-06-15T00:00:00Z')
  assert.equal(pendingEditorDay(typed, draft.dayDate ?? '', before), null)
  const accepted = pendingEditorDay(typed, draft.dayDate ?? '', after)
  assert.equal(accepted, typed)
  assert.equal(updateMemoirDay(draft, accepted!, after).dayDate, typed)
})

test('saving replaces only the first memoir with that id and keeps any duplicates', () => {
  const first = { ...createSampleMemoir(), title: 'First' }
  const second = { ...createSampleMemoir(), title: 'Second' }
  const other = { ...createSampleMemoir(), id: 'other' }
  const saved = { ...first, title: 'Saved' }

  const next = upsertMemoirInArchive([other, first, second], saved)

  assert.deepEqual(next, [saved, other, second])
  assert.equal(next[1], other)
  assert.equal(next[2], second)
})

test('saving a memoir that is not in the archive adds it first', () => {
  const stored = createSampleMemoir()
  const added = { ...createSampleMemoir(), id: 'new' }
  assert.deepEqual(upsertMemoirInArchive([stored], added), [added, stored])
})

test('settleCapsule drops the seal, keeps the day as capsuleOpenedOn and changes nothing else', () => {
  const sealed = { ...parseMemoir(createSampleMemoir())!, sealedUntil: '2000-01-01' }
  const opened = settleCapsule(sealed)
  assert.equal('sealedUntil' in opened, false)
  assert.equal(opened.capsuleOpenedOn, '2000-01-01')
  assert.equal(opened.updatedAt, sealed.updatedAt)
  const { sealedUntil: _day, ...rest } = sealed
  void _day
  assert.deepEqual(opened, { ...rest, capsuleOpenedOn: '2000-01-01' })
  assert.equal(settleCapsule({ ...sealed, capsuleOpenedOn: '1999-05-05' }).capsuleOpenedOn, '1999-05-05')
  const plain = parseMemoir(createSampleMemoir())!
  assert.equal(settleCapsule(plain), plain)
})

test('deleting a chapter takes its photo, keeps one another chapter shows, and never leaves a memoir without chapters', () => {
  const memoir = createSampleMemoir()
  const [first, second, third] = memoir.sections
  const next = deleteMemoirSection(memoir, second!.id)
  assert.deepEqual(next.sections, [first, third])
  assert.deepEqual(next.assets.map(({ id }) => id), [first!.assetId, third!.assetId])
  assert.ok(parseMemoir(next))
  assert.equal(memoir.sections.length, 3, 'the original is not changed: undo goes back to it')

  const shared = { ...memoir, sections: [first!, { ...second!, assetId: first!.assetId }, third!] }
  assert.deepEqual(deleteMemoirSection(shared, first!.id).assets, shared.assets)

  assert.equal(deleteMemoirSection(memoir, 'nothing'), memoir)
  const one = deleteMemoirSection(next, first!.id)
  assert.equal(one.sections.length, 1)
  assert.equal(deleteMemoirSection(one, third!.id), one)
})

test('a deleted chapter stays deleted through a save that merges an edit from another tab, and a rewrite of it has nowhere to land', () => {
  const base = createSampleMemoir()
  const gone = base.sections[1]!
  const draft = deleteMemoirSection(base, gone.id)
  const saved = mergeDraftForSave(draft, base, { ...structuredClone(base), title: 'From the other tab' })
  assert.equal(saved.title, 'From the other tab')
  assert.deepEqual(saved.sections.map(({ id }) => id), draft.sections.map(({ id }) => id))
  assert.deepEqual(saved.assets.map(({ id }) => id), draft.assets.map(({ id }) => id))
  assert.equal(applySectionRewrite(draft, { memoirId: draft.id, sectionId: gone.id, field: 'body', original: gone.body }, 'Late'), null)
})
