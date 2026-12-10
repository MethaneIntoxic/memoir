import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/*
 * `App.tsx` cannot be rendered in these tests (no DOM). What phase 5c does with storage lives in `storage-effects.ts` as plain functions with
 * the browser's storage, the clock and the setters handed in, and `storage-effects.test.ts` runs those against fakes. This is the one test that
 * reads the source, and it asserts only two things: that `App.tsx` calls those functions, and that a save never calls the room check
 * (5c review, M1: the check is advisory and no save waits on it). A rename inside `App.tsx` does not matter; calling something else does.
 */

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

test('App.tsx calls the storage effects, and no save waits on a room check', () => {
  for (const name of [
    'readPersistenceOnLaunch',
    'askBrowserToKeepLibrary',
    'syncReminderSince',
    'forgetReminderSinceAfterDeleteAll',
    'makeAttemptRecorder',
    'readReminderMarks',
    'recordBackupOutcome',
    'dismissBar',
    'refreshSpaceStatus',
    'planStorageUiFromStore',
    'focusIsInBar',
    'releaseFocusFromBar',
    'returnFocusToLibrary',
  ]) {
    assert.match(app, new RegExp(`\\b${name}\\(`), `App.tsx calls ${name}`)
  }
  // The low-room bar is one component, and Settings gets its lines from the same plan.
  assert.equal((app.match(/<LibraryBackupBar\b/g) ?? []).length, 1)
  assert.match(app, /sharedBackupLine=\{describeSharedStatus\(/)
  // What App hands over is the state itself, whole, so nothing in the call can be a made-up value: the functions decide what it means.
  assert.match(app, /syncReminderSince\(\{ archiveReady, memoirs, archiveCountUnknown, damagedCount, loadFailedRef: archiveLoadFailedRef, libraryState \}\)/)
  assert.match(app, /dismissBar\(storageUi\)/)
  assert.match(app, /onNotNow=\{dismissLibraryBar\}/)
  assert.match(app, /recordBackupOutcome\(outcome\)/)
  // The old hard refusal is gone: nothing here asks the room check, and nothing in the save path reads the estimate.
  for (const name of ['assertRoomForSave', 'checkRoomForSave', 'estimateNewAssetBytes', 'readSpaceStatus', 'requestPersistentStorage']) {
    assert.doesNotMatch(app, new RegExp(`\\b${name}\\b`), `App.tsx does not use ${name} itself`)
  }
})
