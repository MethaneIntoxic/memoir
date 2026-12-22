import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import { assertPlainCopy } from '../test-support/copy-rules.ts'
import {
  createRestoreGuard,
  describeBackupError,
  describeBackupOutcome,
  describeClearArchive,
  describeKeptSealed,
  describeRestoreOutcome,
  describeSealedSkipped,
  describeUnreadableSkipped,
  runLibraryRestore,
  SHARE_SHEET_FILE_NOTE,
  WRONG_BACKUP_PASSWORD,
  type BackupOutcome,
  type RestoreOutcome,
} from './backup-flow.ts'
import { LibraryClearIncompleteError } from './library-clear.ts'
import {
  CLEAR_PENDING_TITLE,
  describeClearPending,
  describeLibraryRebuilt,
  describeMigrationBlocked,
  describeMigrationRunning,
  describeNoticeEntry,
  describeOldHeld,
  describeOldRemoved,
  describeReadOnly,
  describeNoticeRefusal,
  describeStorageRefusal,
  LIBRARY_NOT_FOUND,
  LOCAL_KEYS_LEFT_NOTICE,
  MIGRATION_WAITING,
  OLD_DELETE_ALL_BODY,
  OLD_DELETE_ALL_TITLE,
} from './library-facade-copy.ts'
import { ImportsAnswerSkippedError } from './library-imports.ts'
import { LibraryClearedBaseError, LibraryClearedDuringRestoreError, LibraryNotAuthoritativeError, LibraryRecordError } from './library-ops.ts'
import { LibraryClearPendingError, LibraryOpenError } from './library-store.ts'
import { describeSaveFailureLine, describeSaveProblem, BACKUP_NUDGE_MESSAGE } from './save-problem.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { StorageNotice } from './library-facade.ts'

/*
 * The copy review of docs/19 section 7, as a test (phase 5c): every user-facing line that 5a, 5b and 5c added, run through the repo's wording
 * rules (docs 16: plain words, sentence case, no exclamation marks, none of the banned words; no "archive") and the rules of section 7:
 *  - an older build's Delete all is never "you deleted";
 *  - a sealed memoir is never named.
 * A new line goes in one of the lists below. The one line allowed to say "you deleted" is about this build's own Delete all.
 */

const { StorageGateScreen, StorageNotices } = await import('./ui/StorageNotices.tsx')

const AT = '2026-05-01T00:00:00.000Z'
const noop = () => {}

function textsOf(html: string): string[] {
  const decoded = (text: string) => text.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  return [...html.matchAll(/>([^<>]+)</g)].map((match) => decoded(match[1]).trim()).filter(Boolean)
}

function noticeTexts(notices: StorageNotice[], extra: { localKeysLeft?: string[]; migration?: Parameters<typeof StorageNotices>[0]['migration'] } = {}): string[] {
  return textsOf(renderToStaticMarkup(createElement(StorageNotices, {
    notices,
    migration: extra.migration ?? { state: 'none' },
    localKeysLeft: extra.localKeysLeft ?? [],
    busy: false,
    onKeepAfterOldDeleteAll: noop,
    onBackUpFirst: noop,
    onRemoveAll: noop,
    onOldRemoved: noop,
    onOldHeld: noop,
    onDismiss: noop,
    onRetryMigration: noop,
    formatDate: () => '1 May 2026',
  })))
}

test('5a: the lines of the storage facade follow the wording rules', () => {
  const lines = [
    CLEAR_PENDING_TITLE, describeClearPending('unfinished'), describeClearPending('cannot-open'), LOCAL_KEYS_LEFT_NOTICE,
    describeReadOnly('newer-format'), describeReadOnly('unreadable-meta'), describeReadOnly('unavailable'),
    OLD_DELETE_ALL_TITLE, OLD_DELETE_ALL_BODY, LIBRARY_NOT_FOUND, MIGRATION_WAITING,
    describeLibraryRebuilt(AT, () => '1 May 2026'), describeLibraryRebuilt('nonsense'),
    describeMigrationRunning(0, 0), describeMigrationRunning(3, 10),
    ...(['quota', 'memory', 'verify-failed', 'error'] as const).map((reason) => describeMigrationBlocked(reason)),
    ...[1, 2, 7].flatMap((count) => [describeOldRemoved(count), describeOldHeld(count, 'stale-source'), describeOldHeld(count, 'mixed')]),
  ]
  for (const line of lines) assertPlainCopy(line)
})

test('5a: only the question about this build\'s own Delete all says "you deleted", and the others never do', () => {
  for (const count of [1, 4]) {
    // An older build's Delete all (the sentinel replay) and what an older build no longer lists: the person did not do it here.
    for (const line of [describeOldRemoved(count), describeOldHeld(count, 'stale-source'), describeOldHeld(count, 'mixed')]) {
      assert.doesNotMatch(line, /\byou (have )?delet/i, line)
    }
    // The Delete all the person made here, and an older version that was still open: that one is theirs.
    const own = describeOldHeld(count, 'older-than-clear')
    assertPlainCopy(own, { allowYouDeleted: true })
    assert.match(own, /after you deleted everything/)
    assert.match(own, /^An older version of Memoir saved /)
  }
  for (const line of [OLD_DELETE_ALL_TITLE, OLD_DELETE_ALL_BODY]) assert.doesNotMatch(line, /\byou (have )?delet|\bdeleted\b/i, line)
})

test('5a: the notices as drawn follow the wording rules, say each thing once, and never name a sealed memoir', () => {
  const notices: StorageNotice[] = [
    { kind: 'old-delete-all', at: AT },
    {
      kind: 'old-removed',
      at: AT,
      entries: [
        { id: 'a', title: 'Trip to Lisbon', sealed: false, known: true },
        { id: 'b', title: 'The secret plan', sealed: true, known: true },
        { id: 'c', title: null, sealed: false, known: false },
      ],
    },
    { kind: 'old-held', at: AT, count: 3, held: 'stale-source' },
    { kind: 'library-rebuilt', at: AT, from: AT },
    { kind: 'library-not-found', at: AT },
  ]
  const lines = noticeTexts(notices, { localKeysLeft: ['x'], migration: { state: 'blocked', reason: 'quota' } })
  // The title of a memoir is the person's own words, so it is the one thing the wording rules are not applied to.
  for (const line of lines.filter((one) => one !== 'Trip to Lisbon')) assertPlainCopy(line)
  assert.ok(lines.includes('Trip to Lisbon'))
  assert.ok(lines.includes('A sealed memoir'))
  assert.equal(lines.some((line) => /secret plan/i.test(line)), false, 'a sealed memoir is never named, whatever title it was handed')
  assert.equal(describeNoticeEntry({ id: 'b', title: 'The secret plan' }, true, true), 'A sealed memoir')
  // The bar for an older version's Delete all says that once: the bold title and the sentence after it do not repeat each other.
  const bar = noticeTexts([{ kind: 'old-delete-all', at: AT }])
  assert.equal(bar.join(' ').match(/older version/gi)?.length, 1)
  assert.deepEqual(bar.slice(0, 2), [OLD_DELETE_ALL_TITLE, OLD_DELETE_ALL_BODY])
})

test('5a: the gate screens follow the wording rules', () => {
  const gate = (props: { clear?: { kind: 'unfinished' | 'cannot-open' } | null; readOnly?: 'newer-format' | 'unreadable-meta' | 'unavailable' | null }) =>
    textsOf(renderToStaticMarkup(createElement(StorageGateScreen, { busy: false, onRetry: noop, ...props })))
  for (const props of [{ clear: { kind: 'unfinished' as const } }, { clear: { kind: 'cannot-open' as const } }, { readOnly: 'newer-format' as const }, { readOnly: 'unreadable-meta' as const }, { readOnly: 'unavailable' as const }]) {
    for (const line of gate(props)) assertPlainCopy(line)
  }
})

test('the refusals of an answer to a notice follow the wording rules', () => {
  for (const reason of ['newer-format', 'unreadable-meta', 'unavailable', 'old-clear-pending', 'not-authoritative', 'damaged', 'clear-pending'] as const) {
    const line = describeNoticeRefusal(new ImportsAnswerSkippedError(reason))
    assert.notEqual(line, null, reason)
    assertPlainCopy(line as string)
  }
})

test('5a: what a refusal says follows the wording rules, and names no memoir', () => {
  const errors = [
    new LibraryClearPendingError(),
    new LibraryClearIncompleteError('begun'),
    new LibraryClearedDuringRestoreError(),
    new LibraryClearedBaseError('x'),
    new LibraryRecordError('unreadable', 'm1'),
    new LibraryRecordError('missing-assets', 'm1'),
    new LibraryNotAuthoritativeError(),
    new LibraryOpenError('newer-version', 'x'),
  ]
  for (const error of errors) {
    for (const line of [describeStorageRefusal(error), describeNoticeRefusal(error)]) {
      assert.notEqual(line, null, error.name)
      assertPlainCopy(line as string)
      assert.doesNotMatch(line as string, /\bm1\b/, 'the id of a record is not shown')
    }
  }
})

const memoir = createSampleMemoir()

test('5b: the backup and restore messages follow the wording rules', () => {
  const base = { ok: true as const, fileName: 'f.zip', savedCount: 3, skipped: [], unreadable: [], recordedAt: AT }
  const outcomes: BackupOutcome[] = [
    base,
    { ...base, savedCount: 1 },
    { ...base, recordedAt: null },
    { ...base, shareSheet: true, recordedAt: null, attemptedAt: AT },
    { ...base, skipped: [{ title: 'Trip', reason: 'too big' }] },
    { ...base, unreadable: [{ id: null, title: null }, { id: 'b', title: 'Lost' }] },
    { ...base, incomplete: 1 },
    { ...base, incomplete: 4 },
    { ...base, editCopy: 'Draft' },
    { ok: false, error: describeBackupError(new Error('x')) },
    { ok: false, error: describeBackupError(new Error('native-export-file-too-large')) },
    { ok: false, error: 'There is nothing to back up yet.' },
    { ok: false, error: "Couldn't read your library. Try again." },
  ]
  for (const outcome of outcomes) {
    const message = describeBackupOutcome(outcome)
    assertPlainCopy(message.message)
    for (const detail of message.details ?? []) assertPlainCopy(detail.text)
  }
  for (const line of [SHARE_SHEET_FILE_NOTE, WRONG_BACKUP_PASSWORD, describeClearArchive(3, 0), describeClearArchive(0, 2), describeClearArchive(3, 2), describeClearArchive(0, 0, true)]) assertPlainCopy(line)
  const restored: RestoreOutcome = { ok: true, memoirs: [], added: 1, updated: 2, unchanged: 3, renamed: [{ oldId: 'a', newId: 'b', title: 'T' }] as never, wrote: true, sealedSkipped: 2, unreadableSkipped: 1, keptSealed: 2 }
  const message = describeRestoreOutcome(restored)
  assertPlainCopy(message.message)
  for (const detail of message.details ?? []) assertPlainCopy(detail.text)
  for (const count of [1, 3]) for (const line of [describeKeptSealed(count), describeSealedSkipped(count), describeUnreadableSkipped(count)]) assertPlainCopy(line)
})

test('5b: the line about a photo the device lost is plain, counts, and is the one new line of the backup message', () => {
  const base = { ok: true as const, fileName: 'f.zip', savedCount: 3, skipped: [], unreadable: [], recordedAt: AT }
  const one = describeBackupOutcome({ ...base, incomplete: 1 }).details?.[0].text
  const many = describeBackupOutcome({ ...base, incomplete: 4 }).details?.[0].text
  assert.equal(one, "Some photos or recordings of 1 memoir aren't on this device, so they're not in the backup.")
  assert.equal(many, "Some photos or recordings of 4 memoirs aren't on this device, so they're not in the backup.")
  assert.doesNotMatch(String(one), /\bid\b|asset|record\b/i)
})

test('5b: what a restore that stopped says follows the wording rules, in every way it can stop', async () => {
  const progress = (added: number) => ({ added, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 })
  const failing = (error: Error, written?: number) => {
    if (written !== undefined) Object.defineProperty(error, 'mergeProgress', { value: progress(written), configurable: true })
    return error
  }
  const stops: Array<[string, Error]> = [
    ['quota part way', failing(new DOMException('full', 'QuotaExceededError'), 2)],
    ['quota, one saved', failing(new DOMException('full', 'QuotaExceededError'), 1)],
    ['too large part way', failing(new DOMException('too large', 'DataError'), 2)],
    ['unreadable part way', failing(new LibraryRecordError('unreadable', 'm1'), 2)],
    ['unknown part way', failing(new Error('boom'), 2)],
    ['a refusal part way', failing(new LibraryNotAuthoritativeError(), 2)],
    ['Delete all began in another window', failing(new LibraryClearPendingError(), 2)],
    ['Delete all finished in another window', failing(new LibraryClearedDuringRestoreError(), 2)],
    ['quota before anything', new DOMException('full', 'QuotaExceededError')],
    ['too large before anything', new DOMException('too large', 'DataError')],
    ['unknown before anything', new Error('boom')],
    ['a refusal before anything', new LibraryClearPendingError()],
  ]
  for (const [name, error] of stops) {
    const outcome = await runLibraryRestore({
      file: new Blob(['x']),
      read: async () => ({ ok: true, createdAt: AT, memoirs: [memoir] }),
      restore: async () => { throw error },
    })
    assert.equal(outcome.ok, false, name)
    const line = (outcome as { error: string }).error
    assertPlainCopy(line)
    assert.doesNotMatch(line, /\bm1\b/, `${name}: the id of a record is not shown`)
    if (/part way/.test(line)) assert.match(line, /\d+ memoirs? (was|were) saved/, name)
  }
  // Cancelled by this tab's Delete all, in the three ways it can end.
  for (const [deleted, written] of [[true, 0], [false, 0], [false, 3], [false, 1]] as const) {
    const guard = createRestoreGuard()
    const signal = guard.start()
    guard.invalidate(Promise.resolve(deleted))
    const cancelled = signal.reason as { describe: (action: 'restored' | 'imported', written?: number) => Promise<string> }
    for (const action of ['restored', 'imported'] as const) assertPlainCopy(await cancelled.describe(action, written))
  }
})

test('5b: a restore that was stopped never says it saved nothing when memoirs were saved, and never says "run it again" when that cannot help', async () => {
  const progress = { added: 2, updated: 0, unchanged: 0, renamed: [], keptSealed: 0, hiddenSealed: 0, skippedDeleted: 0, restoredDeleted: 0 }
  const attempt = async (error: Error) => {
    Object.defineProperty(error, 'mergeProgress', { value: progress, configurable: true })
    const outcome = await runLibraryRestore({ file: new Blob(['x']), read: async () => ({ ok: true, createdAt: AT, memoirs: [memoir] }), restore: async () => { throw error } })
    return (outcome as { error: string }).error
  }
  const partWay = await attempt(new DOMException('full', 'QuotaExceededError'))
  assert.match(partWay, /2 memoirs were saved/)
  assert.doesNotMatch(partWay, /Nothing was changed|Nothing was restored/)
  assert.match(partWay, /run it again/)
  const unreadable = await attempt(new LibraryRecordError('unreadable', 'm1'))
  assert.doesNotMatch(unreadable, /run it again/i, 'it would stop at the same memoir')
  assert.match(unreadable, /isn't about storage space/)
})

test('5c and the saves it sits beside: the lines of a failed save follow the wording rules', () => {
  for (const kind of ['quota', 'too-large'] as const) {
    const { title, body } = describeSaveProblem(kind)
    assertPlainCopy(title)
    assertPlainCopy(body)
    assertPlainCopy(describeSaveFailureLine(kind, ''))
  }
  assertPlainCopy(BACKUP_NUDGE_MESSAGE)
})
