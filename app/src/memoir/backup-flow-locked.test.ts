import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createRestoreGuard,
  describeBackupOutcome,
  describeRestoreOutcome,
  runLibraryBackup,
  runLibraryRestore,
} from './backup-flow.ts'
import { isLockedBackup, LOCKED_HEADER_BYTES, lockBackup, MIN_LOCKED_ITERATIONS, unlockBackup } from './backup-lock.ts'
import { createLibraryBackup, readLibraryBackup, type LibraryBackupResult } from './library-backup.ts'
import type { ArchiveTransform } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

/*
 * Backup and restore with a password. The tests lock with the least iterations a restore accepts;
 * production always uses 600,000 (see backup-lock.test.ts).
 */

const NOW = new Date('2026-12-02T09:30:00.000Z')

function memoir(id: string): Memoir {
  return { ...createSampleMemoir(), id, title: id, updatedAt: '2026-04-25T12:00:00.000Z' }
}

const FAST_LOCK = (content: Uint8Array, password: string) => lockBackup(content, password, { testOnlyIterations: MIN_LOCKED_ITERATIONS })

async function protectedBackupOf(memoirs: Memoir[], password: string): Promise<Blob> {
  const created = await createLibraryBackup(memoirs, NOW)
  return FAST_LOCK(new Uint8Array(await created.blob.arrayBuffer()), password)
}

test('a protected backup is encrypted and named .memoir-locked, and the plain backup is unchanged', async () => {
  const delivered: Array<{ name: string; content: Uint8Array; mimeType: string }> = []
  const deliver = async (name: string, content: Uint8Array, mimeType: string) => {
    delivered.push({ name, content, mimeType })
    return 'download' as const
  }
  const archive = { memoirs: [memoir('a'), memoir('b')], unreadable: [] }

  const plain = await runLibraryBackup({ readArchive: async () => archive, now: NOW, deliver, recordBackup: () => null })
  const locked = await runLibraryBackup({
    readArchive: async () => archive,
    now: NOW,
    password: 'secret words',
    lock: FAST_LOCK,
    deliver,
    recordBackup: (at) => at.toISOString(),
  })
  assert.ok(plain.ok && locked.ok)
  assert.equal(plain.fileName, 'memoir-library-2026-12-02.zip')
  assert.equal(delivered[0].mimeType, 'application/zip')
  assert.equal(String.fromCharCode(...delivered[0].content.subarray(0, 2)), 'PK')

  assert.equal(locked.fileName, 'memoir-library-2026-12-02.memoir-locked')
  assert.equal(delivered[1].name, locked.fileName)
  assert.equal(await isLockedBackup(new Blob([delivered[1].content as BlobPart])), true)
  assert.equal(locked.recordedAt, NOW.toISOString())
  assert.deepEqual(describeBackupOutcome(locked), { message: 'Backed up 2 memoirs.', isError: false })

  // The password opens it, and the plain backup inside reads as usual.
  const opened = await unlockBackup(new Blob([delivered[1].content as BlobPart]), 'secret words')
  assert.ok(opened.ok)
  const read = await readLibraryBackup(opened.blob)
  assert.ok(read.ok)
  assert.deepEqual(read.memoirs.map((entry) => entry.id).sort(), ['a', 'b'])
})

test('a protected backup that cannot be encrypted is not handed over or recorded', async () => {
  let delivered = 0
  let recorded = 0
  const create = async (): Promise<LibraryBackupResult> => ({ blob: new Blob(['zip bytes']), skipped: [] })
  const outcome = await runLibraryBackup({
    readArchive: async () => ({ memoirs: [memoir('a')], unreadable: [] }),
    create,
    password: 'secret words',
    lock: async () => { throw new Error('no crypto here') },
    deliver: async () => { delivered += 1; return 'download' },
    recordBackup: () => { recorded += 1; return null },
  })
  assert.equal(outcome.ok, false)
  assert.equal(delivered + recorded, 0)
})

test('restoring a protected backup asks for the password, then merges like any backup', async () => {
  const file = await protectedBackupOf([memoir('a'), memoir('b')], 'open sesame')
  const asked: boolean[] = []
  let committed: Memoir[] = []
  const outcome = await runLibraryRestore({
    file,
    askPassword: async ({ retry }) => { asked.push(retry); return 'open sesame' },
    update: async (transform) => { committed = transform([]); return committed },
  })
  assert.ok(outcome.ok)
  assert.equal(outcome.added, 2)
  assert.deepEqual(asked, [false])
  assert.deepEqual(committed.map((entry) => entry.id).sort(), ['a', 'b'])
  assert.equal(describeRestoreOutcome(outcome).message, 'Restored: 2 added, 0 updated, 0 unchanged.')
})

test('a wrong password asks again, and nothing is written until the right one is given', async () => {
  const file = await protectedBackupOf([memoir('a')], 'open sesame')
  const answers = ['wrong', 'also wrong', 'open sesame']
  const asked: boolean[] = []
  let writes = 0
  const outcome = await runLibraryRestore({
    file,
    askPassword: async ({ retry }) => { asked.push(retry); return answers.shift() ?? null },
    update: async (transform) => { writes += 1; return transform([]) },
  })
  assert.ok(outcome.ok && outcome.added === 1)
  assert.deepEqual(asked, [false, true, true])
  assert.equal(writes, 1)
})

test('cancelling the password prompt restores nothing and is marked as cancelled', async () => {
  const file = await protectedBackupOf([memoir('a')], 'open sesame')
  let writes = 0
  const update = async (transform: ArchiveTransform) => { writes += 1; return transform([]) }

  const first = await runLibraryRestore({ file, askPassword: async () => null, update })
  assert.deepEqual(first, { ok: false, error: 'Nothing was restored.', cancelled: true })

  const answers: Array<string | null> = ['nope', null]
  const afterWrong = await runLibraryRestore({ file, askPassword: async () => answers.shift() ?? null, update })
  assert.equal(!afterWrong.ok && afterWrong.cancelled, true)
  assert.equal(writes, 0)
})

test('a changed protected file never opens, and a bad header is refused before the person is asked', async () => {
  const good = new Uint8Array(await (await protectedBackupOf([memoir('a')], 'open sesame')).arrayBuffer())
  let writes = 0
  let asks = 0
  const update = async (transform: ArchiveTransform) => { writes += 1; return transform([]) }

  const tampered = good.slice()
  tampered[tampered.length - 1] ^= 1
  const answers = ['open sesame', null]
  const changed = await runLibraryRestore({
    file: new Blob([tampered as BlobPart]),
    askPassword: async () => { asks += 1; return answers.shift() ?? null },
    update,
  })
  assert.equal(!changed.ok && changed.cancelled, true)
  assert.equal(asks, 2)

  asks = 0
  const badVersion = good.slice()
  badVersion[13] = 9
  const refused = await runLibraryRestore({
    file: new Blob([badVersion as BlobPart]),
    askPassword: async () => { asks += 1; return 'open sesame' },
    update,
  })
  assert.ok(!refused.ok && /damaged/.test(refused.error))

  const truncated = await runLibraryRestore({
    file: new Blob([good.subarray(0, 30) as BlobPart]),
    askPassword: async () => { asks += 1; return 'open sesame' },
    update,
  })
  assert.ok(!truncated.ok && /damaged/.test(truncated.error))
  assert.equal(asks, 0)
  assert.equal(writes, 0)
})

test('a protected file with no way to ask for the password is refused without writing', async () => {
  const file = await protectedBackupOf([memoir('a')], 'open sesame')
  const outcome = await runLibraryRestore({ file, update: async () => { throw new Error('should not write') } })
  assert.equal(outcome.ok, false)
})

test('delete all while the password prompt is open stops the restore before it writes', async () => {
  const file = await protectedBackupOf([memoir('a')], 'open sesame')
  const guard = createRestoreGuard()
  let writes = 0
  const outcome = await runLibraryRestore({
    file,
    signal: guard.start(),
    askPassword: async () => { guard.invalidate(Promise.resolve(true)); return 'open sesame' },
    update: async (transform) => { writes += 1; return transform([]) },
  })
  assert.deepEqual(outcome, { ok: false, error: 'Nothing was restored because the library was deleted.' })
  assert.equal(writes, 0)
})

test('a plain backup never asks for a password', async () => {
  const created = await createLibraryBackup([memoir('a')], NOW)
  let asks = 0
  const outcome = await runLibraryRestore({
    file: created.blob,
    askPassword: async () => { asks += 1; return null },
    update: async (transform) => transform([]),
  })
  assert.ok(outcome.ok && outcome.added === 1)
  assert.equal(asks, 0)
})

const unreadable = (bytes: Uint8Array) => new (class extends Blob {
  slice() { return { arrayBuffer: () => Promise.reject(new DOMException('gone', 'NotReadableError')) } as unknown as Blob }
  arrayBuffer() { return Promise.reject(new DOMException('gone', 'NotReadableError')) }
})([bytes as BlobPart])

const DAMAGED = "This backup file is damaged or isn't a valid Memoir library backup. Nothing was changed."

test('a file that cannot be read at all is reported as damaged, not as a storage problem', async () => {
  let writes = 0
  const outcome = await runLibraryRestore({
    file: unreadable(new Uint8Array(100)),
    update: async (transform) => { writes += 1; return transform([]) },
  })
  assert.deepEqual(outcome, { ok: false, error: DAMAGED })
  assert.equal(writes, 0)
})

test('a protected file that cannot be read after the header stops asking for the password', async () => {
  const locked = new Uint8Array(await (await protectedBackupOf([memoir('a')], 'open sesame')).arrayBuffer())
  const head = locked.slice(0, LOCKED_HEADER_BYTES)
  const file = Object.assign(new (class extends Blob {
    arrayBuffer() { return Promise.reject(new DOMException('gone', 'NotReadableError')) }
  })([locked as BlobPart]), { slice: () => new Blob([head as BlobPart]) })

  let asks = 0
  let writes = 0
  const outcome = await runLibraryRestore({
    file,
    askPassword: async () => { asks += 1; return asks > 3 ? null : 'open sesame' },
    update: async (transform) => { writes += 1; return transform([]) },
  })
  assert.deepEqual(outcome, { ok: false, error: DAMAGED })
  assert.equal(asks, 1)
  assert.equal(writes, 0)
})
