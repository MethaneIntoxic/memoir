import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

/*
 * `App.tsx` cannot be rendered in these tests (no DOM), so the parts of phase 5c that live in it are pinned the way `tests/ui-layout-contract.test.mjs`
 * pins the shell: by reading the source. Each check names a line the behaviour stands on; the behaviour itself is tested where the logic lives
 * (`storage-health.test.ts`, `backup-flow.test.ts`, `storage-health-ui.test.ts`). This is the weakest kind of test in the phase and says so.
 */

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

/** The text of the function `name` (from its declaration to the next declaration at the same indent). */
function body(name: string): string {
  const start = app.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `${name} is in App.tsx`)
  const rest = app.slice(start + 1)
  const end = rest.search(/\n {2}(?:async )?function \w+\(/)
  return end < 0 ? rest : rest.slice(0, end)
}

test('a save checks the room before it writes, inside the same queued step', () => {
  const save = body('persistDraft')
  const check = save.indexOf('await assertRoomForSave(estimateNewAssetBytes(nextSavedDraft, session.base))')
  const write = save.indexOf('await commitArchive(')
  assert.ok(check >= 0, 'the room is checked with the new bytes of this save against the stored copy')
  assert.ok(write > check, 'before commitArchive, so nothing is written for a refused save')
  assert.ok(save.indexOf('await queueArchive(') < check, 'inside the queue, so saves keep their order')
  // The refusal is the error a full device gives, so the one catch below words it and keeps the edit on screen.
  assert.match(save, /classifySaveError\(error/)
  assert.match(save, /recordSaveFailure\(\{ kind, memoir: nextSavedDraft/)
})

test('a backup records its share-sheet attempt, and the screen takes it', () => {
  const backup = body('performBackup')
  assert.match(backup, /recordBackup: \(at\) => writeLastBackupAt\(at\)/)
  assert.match(backup, /recordAttempt: \(at\) => writeLastBackupAttemptAt\(at\)/)
  assert.match(backup, /if \(outcome\.ok && outcome\.attemptedAt\) \{\s*setLastAttemptAt\(outcome\.attemptedAt\)/)
})

test('the answer to persist() is kept, and a refusal is what brings the reminder forward', () => {
  const ask = body('askForPersistentStorage')
  assert.match(ask, /requestPersistentStorage\(\)\.then\(\(status\) => setPersistenceDenied\(isPersistenceDenied\(status\)\)\)/)
  // A returning person: what the browser says now, once, on mount.
  assert.match(app, /readStorageHealth\(\)\.then\(\(health\) => \{\s*if \(!cancelled\) setPersistenceDenied\(isPersistenceDenied\(null, health\.persisted\)\)/)
})

test('Delete all forgets the first sight of the library, after the clear has worked', () => {
  const clear = body('confirmClearArchive')
  const cleared = clear.indexOf('await clearArchiveStorage()')
  const forgot = clear.indexOf('clearReminderSince()')
  assert.ok(cleared >= 0 && forgot > cleared)
})

test('the first sight of a library with memoirs is kept in an effect, and not by setting state', () => {
  assert.match(app, /useEffect\(\(\) => \{\s*if \(hasMemoirs\) ensureReminderSince\(\)\s*\}, \[hasMemoirs\]\)/)
  assert.match(app, /sinceAt: readReminderSince\(\)/)
})

test('the Library has one backup bar, chosen by planStorageUi, and Settings gets the same facts', () => {
  assert.match(app, /planStorageUi\(\{/)
  assert.equal((app.match(/<LibraryBackupBar/g) ?? []).length, 1, 'one place draws it')
  assert.doesNotMatch(app, /BACKUP_NUDGE_MESSAGE/, 'the old inline nudge is the "large" bar of the one component now')
  assert.match(app, /saveProblem: saveProblem !== null/, 'a failed save is the one bar')
  assert.match(app, /onNotNow=\{\(\) => dismissLibraryBar\(libraryBar\)\}/)
  assert.match(app, /lastBackupLabel=\{describeBackupStatus\(lastBackupAt, lastAttemptAt\)\}/)
  assert.match(app, /storageLine=\{memoirs\.length > 0 \? describeStorageUse\(spaceShown\) : null\}/)
  assert.match(app, /spaceLevel=\{spaceLevel\}/)
  assert.match(app, /reminderLine=\{backupReminder\.due \? describeReminderLine\(/)
})

test('"Not now" on the low-room line keeps its level, and the others use the shared dismissal', () => {
  const dismiss = body('dismissLibraryBar')
  assert.match(dismiss, /writeSpaceSnooze\(level\)/)
  assert.match(dismiss, /dismissBackupNudge\(\)/)
  assert.match(dismiss, /level = bar === 'space-red' \? 'red' : 'amber'/)
})

test('room is read when the Library or Settings is shown, and an answer that came late is dropped', () => {
  assert.match(app, /const showsStorage = view === 'archive' \|\| view === 'settings'/)
  assert.match(app, /readSpaceStatus\(libraryBytes\)\.then\(\(status\) => \{\s*if \(!cancelled\) setSpaceStatus\(status\)/)
  assert.match(app, /\}, \[archiveReady, showsStorage, libraryBytes\]\)/)
})
