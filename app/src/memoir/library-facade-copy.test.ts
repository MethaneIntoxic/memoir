import assert from 'node:assert/strict'
import test from 'node:test'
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
import { LibraryClearedBaseError, LibraryNotAuthoritativeError, LibraryRecordError } from './library-ops.ts'
import { LibraryClearPendingError, LibraryOpenError, LibraryReadOnlyError } from './library-store.ts'

test('the words for a Delete all that did not finish', () => {
  assert.equal(CLEAR_PENDING_TITLE, 'Delete all not finished')
  for (const kind of ['unfinished', 'cannot-open'] as const) {
    const text = describeClearPending(kind)
    assert.match(text, /Delete all/)
    assert.match(text, /Nothing is shown/)
  }
})

test('an older version\'s Delete all is never "you deleted"', () => {
  const texts = [OLD_DELETE_ALL_TITLE, OLD_DELETE_ALL_BODY, describeOldRemoved(1), describeOldRemoved(4)]
  for (const text of texts) assert.doesNotMatch(text, /you (have )?delet/i, text)
  // The bar prints the title in bold and the body after it: together they say it once (the copy review of 5c found it said twice).
  assert.match(OLD_DELETE_ALL_TITLE, /older version of Memoir cleared its copy/)
  assert.doesNotMatch(OLD_DELETE_ALL_BODY, /cleared its copy/)
  assert.equal(`${OLD_DELETE_ALL_TITLE} ${OLD_DELETE_ALL_BODY}`.match(/older version/gi)?.length, 1)
  assert.match(describeOldRemoved(1), /no longer in an older version's copy/)
  assert.match(describeOldRemoved(3), /^These 3 memoirs are/)
})

test('a sealed memoir is never named, and one that cannot be found is just "A memoir"', () => {
  assert.equal(describeNoticeEntry({ id: 'a', title: 'Secret' }, true, true), 'A sealed memoir')
  assert.equal(describeNoticeEntry({ id: 'a', title: null }, true, false), 'A memoir')
  assert.equal(describeNoticeEntry({ id: 'a', title: 'Secret' }, false, false), 'A memoir')
  assert.equal(describeNoticeEntry({ id: 'a', title: 'Trip to Lisbon' }, true, false), 'Trip to Lisbon')
})

test('the held-snapshot question says how many and offers an answer for each', () => {
  for (const kind of ['older-than-clear', 'stale-source', 'mixed'] as const) {
    assert.match(describeOldHeld(1, kind), /1 memoir[ .]/)
    assert.match(describeOldHeld(5, kind), /5 memoirs/)
    assert.match(describeOldHeld(2, kind), /\?$/)
  }
})

test('other lines stay short and plain', () => {
  assert.match(describeLibraryRebuilt('2026-05-01T00:00:00.000Z', () => '1 May 2026'), /1 May 2026/)
  assert.match(describeLibraryRebuilt('nonsense'), /earlier day/)
  assert.ok(LIBRARY_NOT_FOUND.length < 90)
  assert.ok(LOCAL_KEYS_LEFT_NOTICE.length < 90)
  assert.ok(MIGRATION_WAITING.length < 150)
  // 3.6, open question 2: until the migration commits, what an older version saves stays in its own copy.
  for (const line of [MIGRATION_WAITING, describeMigrationBlocked('quota'), describeMigrationBlocked('error')]) assert.match(line, /older version saves stays in its own copy/)
  assert.match(describeMigrationRunning(3, 10), /3 of 10/)
  assert.doesNotMatch(describeMigrationRunning(0, 0), /undefined|NaN/)
  assert.match(describeMigrationBlocked('quota'), /room/)
  assert.match(describeMigrationBlocked('error'), /Back up/)
  assert.match(describeReadOnly('newer-format'), /newer Memoir/)
})

test('no line uses the film-lab words or "archive"', () => {
  const lines = [
    CLEAR_PENDING_TITLE, describeClearPending('unfinished'), describeClearPending('cannot-open'), LOCAL_KEYS_LEFT_NOTICE,
    describeReadOnly('newer-format'), describeReadOnly('unreadable-meta'), describeReadOnly('unavailable'),
    OLD_DELETE_ALL_TITLE, OLD_DELETE_ALL_BODY, describeOldRemoved(2), describeOldHeld(2, 'mixed'), LIBRARY_NOT_FOUND,
    MIGRATION_WAITING, describeMigrationBlocked('quota'), describeMigrationBlocked('verify-failed'),
  ]
  for (const line of lines) assert.doesNotMatch(line, /archive|negative|develop|darkroom|roll\b/i, line)
})

test('a refusal is worded by what refused it, and an unknown error is left to the caller', () => {
  assert.match(describeStorageRefusal(new LibraryClearPendingError()) ?? '', /Delete all/)
  assert.match(describeStorageRefusal(new LibraryNotAuthoritativeError()) ?? '', /tidying/)
  assert.match(describeStorageRefusal(new LibraryClearedBaseError('x')) ?? '', /Delete all removed this memoir/)
  assert.match(describeStorageRefusal(new LibraryClearIncompleteError('begun')) ?? '', /finish/)
  assert.equal(describeStorageRefusal(new LibraryOpenError('newer-version', 'x')) !== null, true)
  for (const reason of ['unreadable', 'missing-assets'] as const) {
    const words = describeStorageRefusal(new LibraryRecordError(reason, 'm1')) ?? ''
    assert.match(words, /left it as it is/, reason)
    assert.doesNotMatch(words, /out of storage space/, 'a memoir that cannot be read is not a storage problem')
  }
  assert.equal(describeStorageRefusal(new Error('boom')), null)
  assert.equal(describeStorageRefusal(new LibraryReadOnlyError({ writable: false, reason: 'newer-format' } as never)) !== null, true)
})

test('an answer to a notice that a pending Delete all refused is worded as "not answered yet", not as "cannot save"', () => {
  const words = describeNoticeRefusal(new LibraryClearPendingError()) ?? ''
  assert.match(words, /Delete all/)
  assert.match(words, /can't be answered yet/)
  assert.doesNotMatch(words, /saved/)
  assert.notEqual(words, describeStorageRefusal(new LibraryClearPendingError()), 'the save line is not reused for an answer')
  // Every other refusal keeps the words it had, and an unknown error is still left to the caller.
  assert.equal(describeNoticeRefusal(new LibraryNotAuthoritativeError()), describeStorageRefusal(new LibraryNotAuthoritativeError()))
  assert.equal(describeNoticeRefusal(new LibraryClearIncompleteError('begun')), describeStorageRefusal(new LibraryClearIncompleteError('begun')))
  assert.equal(describeNoticeRefusal(new Error('The old Delete all marker could not be removed.')), null)
})

test('an answer a Delete all that finished, another window or a changed library stopped is the caller\'s generic "try again"; the rest have their own words', () => {
  for (const reason of ['superseded', 'sentinel-changed', 'cleared-meanwhile'] as const) assert.equal(describeNoticeRefusal(new ImportsAnswerSkippedError(reason)), null, reason)
  const lines = (['newer-format', 'unreadable-meta', 'unavailable', 'old-clear-pending', 'not-authoritative', 'damaged', 'clear-pending'] as const).map((reason) => describeNoticeRefusal(new ImportsAnswerSkippedError(reason)))
  for (const line of lines) assert.equal(typeof line, 'string')
  assert.equal(new Set(lines).size >= 6, true, 'each reason says what is wrong, not one line for all')
})
