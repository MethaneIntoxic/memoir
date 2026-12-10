import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSerialQueue,
  createRestoreGuard,
  describeClearArchive,
  describeBackupOutcome,
  describeFileExport,
  describeRestoreOutcome,
  clashesWithSealedMemoir,
  describeKeptSealed,
  describeSealedSkipped,
  sealedClashKind,
  runLibraryBackup,
  runLibraryRestore,
  RestoreCancelled,
  SHARE_SHEET_FILE_NOTE,
  type BackupOutcome,
} from './backup-flow.ts'
import { isDraftUnsaved, resolveDraftAfterArchiveUpdate } from './document.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'
import { mergeLibrary, type LibraryBackupResult } from './library-backup.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

function memoir(id: string, title = id, updatedAt = '2026-04-25T12:00:00.000Z'): Memoir {
  return { ...createSampleMemoir(), id, title, updatedAt }
}

function fakeBackup(skipped: LibraryBackupResult['skipped'] = []): () => Promise<LibraryBackupResult> {
  return async () => ({ blob: new Blob(['zip bytes']), skipped })
}

const NOW = new Date('2026-12-02T09:30:00.000Z')

test('file exports on phones prompt for a destination and other platforms report completion', () => {
  for (const status of ['Web page saved', 'Images saved', 'Print preview opened', 'Backup file saved']) {
    assert.equal(describeFileExport(true, status), SHARE_SHEET_FILE_NOTE)
    assert.equal(describeFileExport(false, status), status)
  }
})

test('confirmation cancels restores and imports that have not written yet, and later restores work', async () => {
  const guard = createRestoreGuard()
  const signal = guard.start()
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('a')] }),
    signal,
    update: async (transform) => {
      guard.invalidate(Promise.resolve(true))
      return transform([])
    },
  })
  assert.deepEqual(outcome, { ok: false, error: 'Nothing was restored because the library was deleted.' })
  assert.equal(signal.aborted, true)
  assert.equal(await signal.reason.describe('imported'), 'Nothing was imported because the library was deleted.')
  const later = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b')] }),
    signal: guard.start(),
    update: async (transform) => transform([]),
  })
  assert.ok(later.ok && later.wrote)
})

test('Delete all describes readable and damaged entries with the right counts', () => {
  assert.equal(describeClearArchive(1, 1), "This removes 1 memoir and 1 that couldn't be read from this device.")
  assert.equal(describeClearArchive(0, 2), "This removes 2 memoirs that couldn't be read from this device.")
  assert.equal(describeClearArchive(2, 0), 'This removes 2 memoirs from this device.')
  assert.equal(describeClearArchive(0, 0, true), 'This removes every memoir from this device.')
})

test('the backup time is recorded only after the file was handed over', async () => {
  const steps: string[] = []
  const outcome = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a'), memoir('b')], unreadable: [] }),
    now: NOW,
    create: fakeBackup(),
    deliver: async (name, content, mimeType) => {
      steps.push(`deliver ${name} ${content.byteLength} ${mimeType}`)
      return 'download'
    },
    recordBackup: (at) => {
      steps.push('record')
      return at.toISOString()
    },
  })

  assert.equal(outcome.ok, true)
  assert.deepEqual(steps, ['deliver memoir-library-2026-12-02.zip 9 application/zip', 'record'])
  assert.equal(outcome.ok && outcome.recordedAt, NOW.toISOString())
  assert.deepEqual(describeBackupOutcome(outcome), { message: 'Backed up 2 memoirs.', isError: false })
})

test('a file that was not handed over is not recorded', async () => {
  let recorded = 0
  const outcome = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    now: NOW,
    create: fakeBackup(),
    deliver: async () => { throw new Error('native-export-share-unavailable') },
    recordBackup: () => { recorded += 1; return NOW.toISOString() },
  })
  assert.equal(outcome.ok, false)
  assert.equal(recorded, 0)
  assert.match(describeBackupOutcome(outcome).message, /Couldn't save the backup file/)
  assert.equal(describeBackupOutcome(outcome).isError, true)

  const tooLarge = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => { throw new Error('native-export-file-too-large') },
    recordBackup: () => { recorded += 1; return null },
  })
  assert.match(describeBackupOutcome(tooLarge).message, /too large/)
  assert.equal(recorded, 0)

  // Nothing is delivered when the backup could not even be made.
  let delivered = 0
  const broken = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: async () => { throw new Error('boom') },
    deliver: async () => { delivered += 1; return 'download' },
    recordBackup: () => { recorded += 1; return null },
  })
  assert.equal(broken.ok, false)
  assert.equal(delivered, 0)
  assert.equal(recorded, 0)

  const empty = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [], unreadable: [] }),
    deliver: async () => { delivered += 1; return 'download' },
    recordBackup: () => null,
  })
  assert.equal(empty.ok, false)
  assert.equal(delivered, 0)
})

test('memoirs left out and stored memoirs that could not be read are named, and the file is still handed over', async () => {
  let delivered = 0
  let recorded = 0
  const outcome = await runLibraryBackup({
    readArchive: async () => ({
      memoirs: [memoir('a'), memoir('b'), memoir('c')],
      unreadable: [{ id: 'x', title: 'Old trip' }, { id: null, title: null }],
    }),
    now: NOW,
    create: fakeBackup([{ title: 'Too big', reason: 'It is over the size limit.' }]),
    deliver: async () => { delivered += 1; return 'download' },
    recordBackup: () => { recorded += 1; return NOW.toISOString() },
  })
  assert.equal(delivered, 1)
  assert.equal(recorded, 1)
  assert.equal(outcome.ok && outcome.savedCount, 2)

  const message = describeBackupOutcome(outcome)
  assert.equal(message.isError, false)
  assert.equal(message.message, 'Backed up 2 memoirs.')
  assert.deepEqual(message.details, [
    { text: '1 memoir was left out:', items: ['Too big'] },
    { text: "2 stored memoirs couldn't be read and weren't included:", items: ['Old trip'] },
  ])

  const single = describeBackupOutcome({
    ok: true, fileName: 'f.zip', savedCount: 1, skipped: [], unreadable: [{ id: null, title: null }], recordedAt: NOW.toISOString(),
  })
  assert.deepEqual(single.details, [{ text: "1 stored memoir couldn't be read and wasn't included.", items: [] }])
})

test('a time that could not be saved is said, not hidden', () => {
  const outcome: BackupOutcome = { ok: true, fileName: 'f.zip', savedCount: 1, skipped: [], unreadable: [], recordedAt: null }
  assert.match(describeBackupOutcome(outcome).message, /couldn't be saved on this device/)
})

test('a real backup restores into an empty library with every memoir', async () => {
  const library = [memoir('a', 'First'), memoir('b', 'Second')]
  let file: Blob | null = null
  const outcome = await runLibraryBackup({
    readArchive: async () => ({ memoirs: library, unreadable: [] }),
    now: NOW,
    deliver: async (_name, content, mimeType) => { file = new Blob([content as BlobPart], { type: mimeType }); return 'download' },
    recordBackup: () => NOW.toISOString(),
  })
  assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.error)
  assert.ok(file)

  let written: Memoir[] | null = null
  const restored = await runLibraryRestore({
    file: file!,
    update: async (transform) => (written = transform([])),
  })
  assert.equal(restored.ok, true, restored.ok ? '' : restored.error)
  assert.deepEqual((written as Memoir[] | null)?.map((entry) => entry.id).sort(), ['a', 'b'])
  assert.equal(restored.ok && restored.added, 2)
})

test('restore reads the live library after the file, merges once, and writes once', async () => {
  const order: string[] = []
  let live: Memoir[] = [memoir('a')]
  const incoming = [memoir('b'), memoir('a', 'a', '2026-04-25T12:00:00.000Z')]
  const writes: Memoir[][] = []

  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => {
      order.push('read')
      // Something is saved while the backup file is being read.
      live = [...live, memoir('saved-meanwhile')]
      return { ok: true, createdAt: NOW.toISOString(), memoirs: incoming }
    },
    update: async (transform) => {
      order.push('live')
      const stored = transform(live)
      order.push('write')
      writes.push(stored)
      return stored
    },
  })

  assert.deepEqual(order, ['read', 'live', 'write'])
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].map((entry) => entry.id).sort(), ['a', 'b', 'saved-meanwhile'])
  assert.ok(outcome.ok)
  assert.equal(outcome.ok && outcome.added, 1)
  assert.equal(outcome.ok && outcome.unchanged, 1)
  assert.equal(describeRestoreOutcome(outcome).message, 'Restored: 1 added, 0 updated, 1 unchanged.')
})

test('a restore that cannot be written changes nothing and says so', async () => {
  const live = [memoir('a')]
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b')] }),
    update: async (transform) => { transform(live); throw new Error('quota') },
  })
  assert.equal(outcome.ok, false)
  assert.match(describeRestoreOutcome(outcome).message, /Nothing was changed/)
  assert.equal(describeRestoreOutcome(outcome).isError, true)
  assert.deepEqual(live.map((entry) => entry.id), ['a'])
})

test('a restore that stopped part way through the new layout says how far it got, never "nothing was changed"', async () => {
  const live = [memoir('a')]
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b'), memoir('c'), memoir('d')] }),
    update: async (transform) => {
      transform(live)
      const error = new Error('quota')
      Object.defineProperty(error, 'mergeProgress', { value: { added: 2, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 }, enumerable: false })
      throw error
    },
  })
  assert.equal(outcome.ok, false)
  const message = describeRestoreOutcome(outcome).message
  assert.match(message, /2 memoirs were saved/)
  assert.match(message, /Run it again/)
  assert.doesNotMatch(message, /Nothing was changed/)
})

test('a restore that stopped part way says why: no room says to free space, a memoir that cannot be read says running it again will not help', async () => {
  const live = [memoir('a')]
  const progress = { added: 1, updated: 1, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 }
  const outcomeFor = async (failure: Error) => runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b')] }),
    update: async (transform) => {
      transform(live)
      Object.defineProperty(failure, 'mergeProgress', { value: progress, enumerable: false })
      throw failure
    },
  })
  const quota = await outcomeFor(new DOMException('full', 'QuotaExceededError'))
  assert.equal(quota.ok, false)
  const quotaMessage = describeRestoreOutcome(quota).message
  assert.match(quotaMessage, /2 memoirs were saved/)
  assert.match(quotaMessage, /enough room/)
  assert.match(quotaMessage, /Free some space, then run it again/)

  const { LibraryRecordError } = await import('./library-ops.ts')
  const unreadable = await outcomeFor(new LibraryRecordError('unreadable', 'x'))
  const unreadableMessage = describeRestoreOutcome(unreadable).message
  assert.match(unreadableMessage, /2 memoirs were saved/)
  assert.match(unreadableMessage, /can't be read/)
  assert.doesNotMatch(unreadableMessage, /run it again/i)
  assert.doesNotMatch(unreadableMessage, /out of storage space/)
})

test('a restore refused before anything was written says why in the words of the refusal, not "storage space"', async () => {
  const { LibraryRecordError } = await import('./library-ops.ts')
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('b')] }),
    update: async () => { throw new LibraryRecordError('unreadable', 'b') },
  })
  assert.equal(outcome.ok, false)
  const message = describeRestoreOutcome(outcome).message
  assert.match(message, /can't be read/)
  assert.doesNotMatch(message, /out of storage space/)
})

test('a restore already committed succeeds even if Delete all starts before it returns', async () => {
  const guard = createRestoreGuard()
  const signal = guard.start()
  const incoming = memoir('restored')
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [incoming] }),
    signal,
    update: async (transform) => {
      const committed = transform([])
      guard.invalidate(Promise.resolve(true))
      return committed
    },
  })
  assert.ok(signal.aborted)
  assert.ok(outcome.ok && outcome.wrote)
  assert.deepEqual(outcome.memoirs, [incoming])
})

test('a restore with nothing new writes nothing', async () => {
  let writes = 0
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('a')] }),
    update: async (transform) => {
      const current = [memoir('a')]
      const stored = transform(current)
      if (stored !== current) writes += 1
      return stored
    },
  })
  assert.ok(outcome.ok)
  assert.equal(writes, 0)
  assert.equal(outcome.ok && outcome.wrote, false)
  assert.equal(describeRestoreOutcome(outcome).message, 'Restored: 0 added, 0 updated, 1 unchanged.')
})

test('a damaged backup is refused before the library is even read', async () => {
  let asked = 0
  const outcome = await runLibraryRestore({
    file: new Blob(['not a zip']),
    update: async (transform) => { asked += 1; return transform([]) },
  })
  assert.equal(outcome.ok, false)
  assert.equal(asked, 0)
})

test('an invalid memoir in a backup stops the whole restore', async () => {
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [{ id: 'broken' } as unknown as Memoir] }),
    update: async (transform) => transform([memoir('a')]),
  })
  assert.equal(outcome.ok, false)
})

test('a restore keeps an open unsaved draft open', async () => {
  const saved = memoir('a', 'Saved copy')
  const draft: Memoir = { ...saved, title: 'Edited, not saved yet' }
  const unsavedNew = memoir('new-story', 'A story not saved yet')

  const restored = memoir('a', 'Restored copy', '2026-05-01T00:00:00.000Z')
  const outcome = await runLibraryRestore({
    file: new Blob(['x']),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [restored, memoir('c')] }),
    update: async (transform) => transform([saved]),
  })
  assert.ok(outcome.ok)
  const archive = outcome.ok ? outcome.memoirs : []
  const clean = resolveDraftAfterArchiveUpdate(saved, [saved], archive)
  assert.equal(clean, archive[0])
  assert.equal(clean?.title, 'Restored copy')
  assert.equal(isDraftUnsaved(clean, archive), false)
  assert.equal(resolveDraftAfterArchiveUpdate(draft, [saved], archive), draft)
  assert.equal(isDraftUnsaved(draft, archive), true)
  assert.equal(resolveDraftAfterArchiveUpdate(unsavedNew, [saved], archive), unsavedNew)
  assert.equal(archive.length, 2)
})

test('memoirs that merge gave a new id are named by title', () => {
  const message = describeRestoreOutcome({
    ok: true, memoirs: [], added: 2, updated: 0, unchanged: 0, wrote: true,
    renamed: [{ title: 'Someone else', id: 'a', newId: 'a-2' }],
  })
  assert.equal(message.message, 'Restored: 2 added, 0 updated, 0 unchanged.')
  assert.deepEqual(message.details, [{
    text: '1 memoir was added under a new id because its id was already used by a different memoir:',
    items: ['Someone else'],
  }])
})

test('mergeLibrary result is used as it comes (counts and renamed)', () => {
  const merged = mergeLibrary([memoir('a')], [memoir('b')])
  assert.equal(merged.added, 1)
  assert.ok(Array.isArray(merged.renamed))
})

test('library writes run one at a time, in order, even after a failure', async () => {
  const queue = createSerialQueue()
  const log: string[] = []
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })

  const first = queue(async () => {
    log.push('first start')
    await gate
    log.push('first end')
    return 1
  })
  const second = queue(async () => {
    log.push('second')
    throw new Error('second failed')
  })
  const third = queue(async () => {
    log.push('third')
    return 3
  })

  await Promise.resolve()
  assert.deepEqual(log, ['first start'])
  release()
  assert.equal(await first, 1)
  await assert.rejects(second, /second failed/)
  assert.equal(await third, 3)
  assert.deepEqual(log, ['first start', 'first end', 'second', 'third'])
})

test('opening then cancelling the phone share sheet never records a backup time', async () => {
  let recorded = false
  const outcome = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => 'share-sheet' as const,
    recordBackup: () => { recorded = true; return NOW.toISOString() },
  })
  assert.equal(recorded, false)
  assert.equal(describeBackupOutcome(outcome).message, "Choose where to keep the file. Memoir can't tell if it was saved.")
})

test('a refused restore and import wait for the same failed delete before explaining the cancellation', async () => {
  const guard = createRestoreGuard()
  const signal = guard.start()
  let finishDelete!: (success: boolean) => void
  const deletion = new Promise<boolean>((resolve) => { finishDelete = resolve })
  guard.invalidate(deletion)
  const restore = runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('a')] }),
    signal,
    update: async () => assert.fail('the cancelled restore cannot write'),
  })
  const cancellation: unknown = signal.reason
  assert.ok(cancellation instanceof RestoreCancelled)
  let importMessage: string | undefined
  const imported = cancellation.describe('imported').then((message) => { importMessage = message })
  await Promise.resolve()
  assert.equal(importMessage, undefined)
  finishDelete(false)
  assert.deepEqual(await restore, { ok: false, error: 'Nothing was restored because Delete all was started.' })
  await imported
  assert.equal(importMessage, 'Nothing was imported because Delete all was started.')
})

test('a cancellation message is bounded when Delete all never settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const guard = createRestoreGuard()
  const signal = guard.start()
  guard.invalidate(new Promise(() => {}))
  const message = signal.reason.describe('imported')
  t.mock.timers.tick(10_000)
  assert.equal(await message, 'Nothing was imported because Delete all was started.')
})

test('S1: a restore leaves out memoirs whose id belongs to a hidden sealed record, and says so without a title', async () => {
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('sealed-id', 'Secret'), memoir('b')], skippedSealed: 1 }),
    update: async (transform) => transform([], { sealedIds: new Set(['sealed-id']) }),
  })

  assert.ok(outcome.ok)
  assert.deepEqual(outcome.memoirs.map(({ id }) => id), ['b'])
  assert.equal(outcome.added, 1)
  assert.equal(outcome.sealedSkipped, 2)
  const message = describeRestoreOutcome(outcome)
  assert.deepEqual(message.details, [{ text: '2 memoirs were skipped because a newer version of Memoir has sealed them.', items: [] }])
  assert.equal(JSON.stringify(message).includes('Secret'), false)
})

test('S1: a restore with nothing sealed reports exactly what it did before', async () => {
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('a')] }),
    update: async (transform) => transform([], { sealedIds: new Set() }),
  })
  assert.ok(outcome.ok)
  assert.equal('sealedSkipped' in outcome, false)
  assert.deepEqual(describeRestoreOutcome(outcome), { message: 'Restored: 1 added, 0 updated, 0 unchanged.', isError: false })
})

test('S1: the skipped-sealed wording is singular for one memoir', () => {
  assert.equal(describeSealedSkipped(1), '1 memoir was skipped because a newer version of Memoir has sealed it.')
})

test('a restore drops the reserved notice memoir an older build may have backed up, and says nothing about it', async () => {
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir(NOTICE_MEMOIR_ID, 'Update Memoir to see your library'), memoir('b')] }),
    update: async (transform) => transform([], { sealedIds: new Set() }),
  })
  assert.ok(outcome.ok)
  assert.deepEqual(outcome.memoirs.map(({ id }) => id), ['b'])
  assert.equal(outcome.added, 1)
  assert.equal('sealedSkipped' in outcome, false)
})

test('a library backup with a sealed memoir restores it sealed', async () => {
  let file: Uint8Array | null = null
  const sealed = { ...memoir('sealed', 'Secret'), sealedUntil: '2031-01-01' }
  const made = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [sealed, memoir('open')], unreadable: [] }),
    deliver: async (_name, content) => { file = content; return 'download' },
    recordBackup: () => null,
  })
  assert.ok(made.ok)

  let restored: Memoir[] = []
  const outcome = await runLibraryRestore({ file: new Blob([file as unknown as BlobPart]), update: async (transform) => (restored = transform([])) })
  assert.ok(outcome.ok)
  assert.deepEqual(restored.map(({ id, sealedUntil }) => [id, sealedUntil]), [['sealed', '2031-01-01'], ['open', undefined]])
})

test('a copy with no seal never replaces a sealed memoir that is stored, in an import or a restore', () => {
  const stored = { ...memoir('a', 'Secret'), sealedUntil: '2999-01-01' }
  const open = memoir('a', 'Open copy', '2030-01-01T00:00:00.000Z')
  assert.equal(clashesWithSealedMemoir(open, [stored]), true)
  assert.equal(clashesWithSealedMemoir(open, [memoir('a')]), false)
  assert.equal(clashesWithSealedMemoir(memoir('b'), [stored]), false)
  assert.equal(clashesWithSealedMemoir(open, [], { sealedIds: new Set(['a']) }), true)
  // A restore merges a copy that carries its own seal by date, an import does not.
  const sealedCopy = { ...open, sealedUntil: '2999-06-01' }
  assert.equal(clashesWithSealedMemoir(sealedCopy, [stored]), true)
  assert.equal(clashesWithSealedMemoir(sealedCopy, [stored], undefined, true), false)
  // The two kinds are told apart: a hidden record this build cannot read, and a sealed memoir kept here.
  assert.equal(sealedClashKind(open, [stored]), 'kept')
  assert.equal(sealedClashKind(open, [], { sealedIds: new Set(['a']) }), 'hidden')
  assert.equal(sealedClashKind(open, [stored], { sealedIds: new Set(['a']) }), 'hidden')
  assert.equal(sealedClashKind(memoir('b'), [stored]), null)
  assert.equal(sealedClashKind(sealedCopy, [stored], undefined, true), null)
})

test('the kept-sealed wording says the stored copy stayed and how to restore the other, singular and plural', () => {
  assert.equal(describeKeptSealed(1), "1 memoir was kept sealed here, so the copy in this backup wasn't restored. Open it first to restore that copy.")
  assert.equal(describeKeptSealed(3), "3 memoirs were kept sealed here, so the copies in this backup weren't restored. Open them first to restore those copies.")
})

test('a restore leaves a stored sealed memoir alone when the backup holds an open copy, and says so without a title', async () => {
  const stored = { ...memoir('a', 'Secret'), sealedUntil: '2999-01-01' }
  const outcome = await runLibraryRestore({
    file: new Blob(),
    read: async () => ({ ok: true, createdAt: NOW.toISOString(), memoirs: [memoir('a', 'Open copy', '2030-01-01T00:00:00.000Z'), memoir('b')], skippedUnreadable: 2 }),
    update: async (transform) => transform([stored], { sealedIds: new Set() }),
  })
  assert.ok(outcome.ok)
  assert.deepEqual(outcome.memoirs.map(({ id }) => id).sort(), ['a', 'b'])
  assert.equal(outcome.memoirs.find(({ id }) => id === 'a'), stored)
  assert.equal(outcome.keptSealed, 1)
  assert.equal('sealedSkipped' in outcome, false, 'a copy skipped because the stored one is sealed is not one a newer build sealed')
  assert.equal(outcome.unreadableSkipped, 2)
  const message = describeRestoreOutcome(outcome)
  assert.deepEqual(message.details?.map(({ text }) => text), [
    "1 memoir was kept sealed here, so the copy in this backup wasn't restored. Open it first to restore that copy.",
    "2 sealed memoirs in this backup couldn't be read, so they were left out.",
  ])
  assert.equal(JSON.stringify(message).includes('Open copy'), false)
})

test('a backup handed to the share sheet records the attempt and not a backup time; a download records the backup and not an attempt', async () => {
  const calls: string[] = []
  const run = (delivery: 'share-sheet' | 'download') => runLibraryBackup({
    now: NOW,
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => delivery,
    recordBackup: (at) => { calls.push(`backup ${at.toISOString()}`); return at.toISOString() },
    recordAttempt: (at) => { calls.push(`attempt ${at.toISOString()}`); return at.toISOString() },
  })
  const shared = await run('share-sheet')
  assert.deepEqual(calls, [`attempt ${NOW.toISOString()}`], 'only the attempt: "Last backed up" must not claim a save the phone could not confirm')
  assert.ok(shared.ok)
  assert.equal(shared.recordedAt, null)
  assert.equal(shared.attemptedAt, NOW.toISOString())
  assert.equal(shared.shareSheet, true)

  calls.length = 0
  const downloaded = await run('download')
  assert.deepEqual(calls, [`backup ${NOW.toISOString()}`])
  assert.ok(downloaded.ok)
  assert.equal(downloaded.recordedAt, NOW.toISOString())
  assert.equal('attemptedAt' in downloaded, false, 'a download has no attempt to report')
})

test('a file that never left records neither a backup nor an attempt', async () => {
  const calls: string[] = []
  const outcome = await runLibraryBackup({
    now: NOW,
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => { throw new Error('the share sheet failed') },
    recordBackup: () => { calls.push('backup'); return null },
    recordAttempt: () => { calls.push('attempt'); return null },
  })
  assert.equal(outcome.ok, false)
  assert.deepEqual(calls, [])
})

test('the attempt is optional, and a time that cannot be kept is still a delivered backup', async () => {
  const withoutHook = await runLibraryBackup({
    now: NOW,
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => 'share-sheet' as const,
    recordBackup: () => assert.fail('a share sheet is never recorded as a backup'),
  })
  assert.ok(withoutHook.ok)
  assert.equal(withoutHook.attemptedAt, null)
  const refused = await runLibraryBackup({
    now: NOW,
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create: fakeBackup(),
    deliver: async () => 'share-sheet' as const,
    recordBackup: () => null,
    recordAttempt: () => null,
  })
  assert.ok(refused.ok)
  assert.equal(refused.attemptedAt, null)
  assert.equal(describeBackupOutcome(refused).message, SHARE_SHEET_FILE_NOTE, 'the words of the share sheet, whatever was or was not kept')
})
