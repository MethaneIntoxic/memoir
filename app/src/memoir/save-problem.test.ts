import assert from 'node:assert/strict'
import test from 'node:test'
import { readArchiveWithUnsavedMemoir, runLibraryBackup, runLibraryRestore } from './backup-flow.ts'
import { cleanOwnWordsForSave, updateMemoir } from './document.ts'
import {
  LARGE_LIBRARY_NUDGE_BYTES,
  UNKNOWN_ERROR_TOO_LARGE_BYTES,
  chooseMemoirToKeep,
  estimateArchiveBytesWith,
  VALUE_WALL_BYTES,
  classifySaveError,
  describeSaveFailureLine,
  describeSaveProblem,
  estimateArchiveBytes,
  shouldNudgeBackup,
} from './save-problem.ts'
import { BACKUP_SNOOZE_STORAGE_KEY, readBackupSnoozedAt, writeBackupSnoozedAt, type KeyValueStorageLike } from './storage-health.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const MIB = 1024 * 1024
const NOW = new Date('2026-06-15T12:00:00.000Z')
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()

test('Chrome\'s value-too-large errors are told apart from a full device', () => {
  const chrome = new DOMException('The serialized keys and/or value are too large (size=140000000 bytes, max=134217728 bytes).', 'UnknownError')
  assert.equal(classifySaveError(chrome), 'too-large')
  assert.equal(classifySaveError(new DOMException('Bad value', 'DataError')), 'too-large')
  assert.equal(classifySaveError(new DOMException('The quota has been exceeded.', 'QuotaExceededError')), 'quota')
  assert.equal(classifySaveError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' }), 'quota')
  assert.equal(classifySaveError({ code: 22 }), 'quota')
})

test('an unexplained UnknownError only counts as too large when the library is near the limit', () => {
  const bare = new DOMException('Internal error', 'UnknownError')
  assert.equal(classifySaveError(bare), 'other')
  assert.equal(classifySaveError(bare, { libraryBytes: 10 * MIB }), 'other')
  assert.equal(classifySaveError(bare, { libraryBytes: LARGE_LIBRARY_NUDGE_BYTES }), 'other')
  assert.equal(classifySaveError(bare, { libraryBytes: UNKNOWN_ERROR_TOO_LARGE_BYTES - 1 }), 'other')
  assert.equal(classifySaveError(bare, { libraryBytes: UNKNOWN_ERROR_TOO_LARGE_BYTES }), 'too-large')
})

test('a lost connection is never taken for the size limit, even in a big library', () => {
  const lost = new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError')
  assert.equal(classifySaveError(lost, { libraryBytes: VALUE_WALL_BYTES }), 'other')
  assert.equal(classifySaveError(new DOMException('The database connection is closing.', 'InvalidStateError')), 'other')
})

test('the size of a save counts the stored library plus the new copy, once', () => {
  const sample = createSampleMemoir()
  const photo = (dataUrl: string) => ({ ...sample.assets[0], dataUrl })
  const stored: Memoir = { ...sample, assets: [photo('x'.repeat(1000))] }
  const other: Memoir = { ...sample, id: 'other', assets: [photo('y'.repeat(2000))] }
  const edited: Memoir = { ...stored, assets: [photo('x'.repeat(1000)), photo('z'.repeat(4000))] }
  const bytes = estimateArchiveBytesWith([stored, other], edited)
  assert.equal(bytes, estimateArchiveBytes([other, edited]))
  assert.ok(bytes > estimateArchiveBytes([stored, other]) + 3000)
})

test('other errors keep the old catch-all', () => {
  for (const error of [new Error('Write failed'), new DOMException('Gone', 'AbortError'), null, undefined, 'text', 42]) {
    assert.equal(classifySaveError(error), 'other')
  }
})

test('the library size estimate counts photos and audio, and ignores missing data', () => {
  const sample = createSampleMemoir()
  const photo = (dataUrl: string) => ({ ...sample.assets[0], dataUrl })
  const memoir = {
    ...sample,
    assets: [photo('x'.repeat(1000)), photo('y'.repeat(500))],
    musicTrack: { kind: 'audio', name: 'a', dataUrl: 'z'.repeat(2000) },
  } as unknown as Memoir
  const bare: Memoir = { ...sample, assets: [], musicTrack: undefined }
  const bytes = estimateArchiveBytes([memoir])
  assert.ok(bytes >= 3500 && bytes < 3500 + 10_000, String(bytes))
  assert.ok(estimateArchiveBytes([bare]) < 10_000)
  assert.equal(estimateArchiveBytes([]), 0)
  assert.ok(VALUE_WALL_BYTES > LARGE_LIBRARY_NUDGE_BYTES)
})

const prepare = (memoir: Memoir) => updateMemoir(cleanOwnWordsForSave(memoir), {})

test('a file made after a failed save holds what was typed after the failure', async () => {
  const stored = createSampleMemoir()
  const failedCopy: Memoir = { ...stored, title: 'First try', updatedAt: '2026-06-15T11:00:00.000Z' }
  const failed = { kind: 'too-large' as const, memoir: failedCopy, base: stored, followsDraft: true }
  // Saves are manual: the person kept typing after the failure.
  const typedLater: Memoir = { ...failedCopy, title: 'Typed after the failure' }

  const kept = chooseMemoirToKeep(failed, typedLater, stored, prepare)
  assert.equal(kept.memoir.title, 'Typed after the failure')
  assert.equal(kept.base, stored)

  let file: Uint8Array | null = null
  const outcome = await runLibraryBackup({
    readArchive: readArchiveWithUnsavedMemoir(kept, async () => ({ memoirs: [stored], unreadable: [] })),
    deliver: async (_name, content) => { file = content; return 'download' },
    recordBackup: () => null,
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error)
  let restored: Memoir[] = []
  await runLibraryRestore({ file: new Blob([file as unknown as BlobPart]), update: async (transform) => (restored = transform([])) })
  assert.deepEqual(restored.map(({ title }) => title), ['Typed after the failure'])
})

test('the copy that failed is used when the draft is gone, is another memoir, or is not the thing being saved', () => {
  const stored = createSampleMemoir()
  const failedCopy: Memoir = { ...stored, title: 'Sealed copy' }
  const failed = { kind: 'quota' as const, memoir: failedCopy, base: stored, followsDraft: true }
  const other: Memoir = { ...stored, id: 'other', title: 'Another' }
  assert.equal(chooseMemoirToKeep(failed, null, null, prepare).memoir, failedCopy)
  assert.equal(chooseMemoirToKeep(failed, other, other, prepare).memoir, failedCopy)
  // Sealing keeps the unsealed draft on screen until the save works; the file must hold the seal.
  const sealing = { ...failed, followsDraft: false }
  assert.equal(chooseMemoirToKeep(sealing, { ...stored, title: 'On screen' }, stored, prepare).memoir, failedCopy)
})

test('an edit is merged with the stored copy like a save would, and a newer stored copy is never replaced', async () => {
  const base = createSampleMemoir()
  const storedElsewhere: Memoir = { ...base, summary: 'Changed in another tab', updatedAt: '2026-06-15T10:00:00.000Z' }
  const edit: Memoir = { ...base, title: 'My new title', updatedAt: '2026-06-15T11:00:00.000Z' }
  const read = (stored: Memoir[]) => async () => ({ memoirs: stored, unreadable: [] })

  const merged = await readArchiveWithUnsavedMemoir({ memoir: edit, base }, read([storedElsewhere]))()
  assert.equal(merged.memoirs.length, 1)
  assert.equal(merged.memoirs[0].title, 'My new title')
  assert.equal(merged.memoirs[0].summary, 'Changed in another tab')

  const newer: Memoir = { ...base, updatedAt: '2026-06-15T12:30:00.000Z', title: 'Stored is newer' }
  const both = await readArchiveWithUnsavedMemoir({ memoir: edit, base: null }, read([newer]))()
  assert.equal(both.memoirs.length, 2)
  assert.ok(both.memoirs.some((entry) => entry.id === base.id && entry.title === 'Stored is newer'))
  assert.ok(both.memoirs.some((entry) => entry.id !== base.id && entry.title === 'My new title'))
})

test('the backup nudge starts at about 100 MiB and stays quiet after a recent backup or dismissal', () => {
  const big = LARGE_LIBRARY_NUDGE_BYTES
  const base = { libraryBytes: big, lastBackupAt: null, snoozedAt: null, now: NOW }
  assert.equal(shouldNudgeBackup(base), true)
  assert.equal(shouldNudgeBackup({ ...base, libraryBytes: big - 1 }), false)
  assert.equal(shouldNudgeBackup({ ...base, libraryBytes: 0 }), false)
  assert.equal(shouldNudgeBackup({ ...base, lastBackupAt: daysAgo(2) }), false)
  assert.equal(shouldNudgeBackup({ ...base, lastBackupAt: daysAgo(8) }), true)
  assert.equal(shouldNudgeBackup({ ...base, snoozedAt: daysAgo(3) }), false)
  assert.equal(shouldNudgeBackup({ ...base, snoozedAt: daysAgo(7.5) }), true)
  // A time in the future (wrong clock) does not silence it for good.
  assert.equal(shouldNudgeBackup({ ...base, lastBackupAt: daysAgo(-3), snoozedAt: 'not a date' }), true)
})

test('the dismissal time is kept in localStorage and read back, unless it is unreadable', () => {
  const data = new Map<string, string>()
  const storage: KeyValueStorageLike = {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  }
  assert.equal(readBackupSnoozedAt(storage, NOW), null)
  assert.equal(writeBackupSnoozedAt(NOW, storage), NOW.toISOString())
  assert.equal(data.get(BACKUP_SNOOZE_STORAGE_KEY), NOW.toISOString())
  assert.equal(readBackupSnoozedAt(storage, NOW), NOW.toISOString())
  data.set(BACKUP_SNOOZE_STORAGE_KEY, 'yesterday')
  assert.equal(readBackupSnoozedAt(storage, NOW), null)
  data.set(BACKUP_SNOOZE_STORAGE_KEY, daysAgo(-2))
  assert.equal(readBackupSnoozedAt(storage, NOW), null)
  const full: KeyValueStorageLike = { ...storage, setItem: () => { throw new DOMException('Full', 'QuotaExceededError') } }
  assert.equal(writeBackupSnoozedAt(NOW, full), null)
})

test('the messages say what happened and what to do, without blaming the browser', () => {
  const tooLarge = describeSaveProblem('too-large')
  assert.equal(tooLarge.title, 'Your library is too large to save here.')
  assert.match(tooLarge.body, /still on screen/)
  assert.doesNotMatch(tooLarge.body, /edit/)
  assert.match(tooLarge.body, /file/)
  assert.doesNotMatch(`${tooLarge.title} ${tooLarge.body}`, /storage space|browser/i)
  const quota = describeSaveProblem('quota')
  assert.match(quota.title, /enough room/)
  assert.match(quota.body, /free up some space/)
  assert.equal(describeSaveFailureLine('too-large', 'x'), 'Your library is too large to save here.')
  assert.equal(describeSaveFailureLine('other', 'x'), 'x')
})

test('a restore that hits the size limit or a full device says which, and changes nothing', async () => {
  const memoir = (id: string): Memoir => ({ ...createSampleMemoir(), id })
  const run = (error: Error) => runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b')] }),
    update: async (transform) => {
      transform([memoir('a')])
      throw error
    },
  })
  const tooLarge = await run(new DOMException('The serialized keys and/or value are too large', 'UnknownError'))
  assert.deepEqual(tooLarge, { ok: false, error: 'Your library is too large to save here, so nothing was restored.' })
  const quota = await run(new DOMException('Full', 'QuotaExceededError'))
  assert.deepEqual(quota, { ok: false, error: "There isn't enough room on this device to restore this. Nothing was changed." })
  const other = await run(new Error('boom'))
  assert.equal(other.ok, false)
  assert.match(!other.ok ? other.error : '', /Couldn't save the restored memoirs/)
})
