import assert from 'node:assert/strict'
import test from 'node:test'
import { assertPlainCopy, BANNED_WORDS } from '../test-support/copy-rules.ts'
import {
  describeBackupReminder,
  describeReminderLine,
  describeSpaceWarning,
  describeStorageUse,
  formatBytes,
  REMINDER_KEEP_SAFE,
  REMINDER_LABEL,
  REMINDER_NOT_KEPT,
  SPACE_AMBER_BODY,
  SPACE_AMBER_TITLE,
  SPACE_RED_BODY,
  SPACE_RED_TITLE,
  SPACE_WARNING_LABEL,
} from './storage-health-copy.ts'
import { formatLastShared } from './storage-health.ts'

const MIB = 1024 * 1024
const GIB = 1024 * MIB
const NOW = new Date('2026-09-01T12:00:00.000Z')
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString()

/** Every line the 5c copy can say, in every state, for the checks that hold for all of them. */
function allLines(): string[] {
  const reminders = (['backup', 'share', 'never'] as const).flatMap((basis) =>
    [false, true].flatMap((denied) => [
      describeBackupReminder({ basis, lastAt: basis === 'never' ? null : daysBefore(12), denied }, NOW),
      describeReminderLine({ basis, denied }),
    ]),
  )
  return [
    SPACE_AMBER_TITLE, SPACE_AMBER_BODY, SPACE_RED_TITLE, SPACE_RED_BODY, SPACE_WARNING_LABEL, REMINDER_LABEL, REMINDER_KEEP_SAFE, REMINDER_NOT_KEPT,
    ...reminders,
    describeStorageUse({ level: 'ok', usedBytes: 41 * MIB, freeBytes: 2.1 * GIB, quotaBytes: 2.2 * GIB }) ?? '',
    describeStorageUse({ level: 'red', usedBytes: 41 * MIB, freeBytes: 0, quotaBytes: 41 * MIB }) ?? '',
    describeStorageUse({ level: 'unknown', usedBytes: 41 * MIB, freeBytes: null, quotaBytes: null }) ?? '',
  ]
}

test('every new line follows the wording rules of docs 16: plain, sentence case, no exclamation marks, none of the banned words', () => {
  for (const line of allLines()) assertPlainCopy(line)
  // The check itself catches what it is for.
  assert.throws(() => assertPlainCopy('Your memoirs are magic!'))
  assert.throws(() => assertPlainCopy('you deleted this'))
  assert.ok(BANNED_WORDS.includes('magic'))
})

test('low storage says what to do, in the one voice: back up, then free some space or remove memoirs you do not need', () => {
  for (const level of ['amber', 'red'] as const) {
    const { title, body } = describeSpaceWarning(level)
    assert.match(body, /Back up your library/)
    assert.match(body, /free some space on this device/)
    assert.match(body, /remove memoirs you don't need/)
    assert.match(title, /\.$/)
  }
  // Red is the more serious line, and says what can happen.
  assert.match(describeSpaceWarning('red').body, /New memoirs may not save/)
  assert.doesNotMatch(describeSpaceWarning('amber').body, /may not save/)
  assert.notEqual(describeSpaceWarning('red').title, describeSpaceWarning('amber').title)
  // No modal-speak and no blame: low room is not something the person did.
  for (const line of allLines().filter((one) => /room|space|storage/i.test(one))) assert.doesNotMatch(line, /you (ran out|used|filled|deleted)|\bERROR\b|must|critical|urgent/i, line)
})

test('no line of the new copy names a memoir: a sealed one can never be named', () => {
  // The functions take no title; what they print cannot contain one. A title in the arguments they do take (the time of a backup) is not printed.
  const lines = allLines().join('\n')
  assert.doesNotMatch(lines, /sealed|seal\b/i)
  assert.doesNotMatch(lines, /“|”|"[^"]+"/, 'no quoted title')
})

test('the reminder says when the last backup was and that a share is a share', () => {
  assert.equal(
    describeBackupReminder({ basis: 'backup', lastAt: daysBefore(41), denied: false }, NOW),
    'Your last backup was 1 month ago. A backup keeps your memoirs safe.',
  )
  assert.equal(
    describeBackupReminder({ basis: 'share', lastAt: daysBefore(12), denied: false }, NOW),
    'You last shared a backup 12 days ago. A backup keeps your memoirs safe.',
  )
  // The words of 3.13 for the share sheet, the same as the status line in Settings.
  assert.equal(formatLastShared(daysBefore(12), NOW), 'You last shared a backup 12 days ago')
  assert.match(describeBackupReminder({ basis: 'share', lastAt: daysBefore(12), denied: false }, NOW), /^You last shared a backup 12 days ago\./)
  assert.equal(describeBackupReminder({ basis: 'never', lastAt: null, denied: false }, NOW), "Your library hasn't been backed up yet. A backup keeps your memoirs safe.")
  // A time that cannot be read is worded as never, not as "undefined" or "null days ago".
  assert.equal(describeBackupReminder({ basis: 'backup', lastAt: 'garbage', denied: false }, NOW), "Your library hasn't been backed up yet. A backup keeps your memoirs safe.")
  assert.equal(describeBackupReminder({ basis: 'backup', lastAt: null, denied: false }, NOW), "Your library hasn't been backed up yet. A backup keeps your memoirs safe.")
})

test('when the browser would not keep the library the reminder says why it matters, and otherwise does not scare', () => {
  const denied = describeBackupReminder({ basis: 'backup', lastAt: daysBefore(15), denied: true }, NOW)
  assert.match(denied, /may clear your saved memoirs if it runs short of space/)
  assert.match(denied, /A backup keeps them safe\.$/)
  const kept = describeBackupReminder({ basis: 'backup', lastAt: daysBefore(31), denied: false }, NOW)
  assert.doesNotMatch(kept, /clear|lose|lost/i)
})

test('the line in Settings goes under "Last backed up" and says the library changed since', () => {
  assert.equal(describeReminderLine({ basis: 'backup', denied: false }), 'Your library has changed since then. A backup keeps your memoirs safe.')
  assert.equal(describeReminderLine({ basis: 'share', denied: false }), 'Your library has changed since then. A backup keeps your memoirs safe.')
  // With nothing backed up there is no "then".
  assert.equal(describeReminderLine({ basis: 'never', denied: false }), 'A backup keeps your memoirs safe.')
  assert.match(describeReminderLine({ basis: 'backup', denied: true }), /^Your library has changed since then\. This device may clear/)
  // It does not repeat the time, which the line above it already gives.
  assert.doesNotMatch(describeReminderLine({ basis: 'backup', denied: false }), /ago/)
})

test('sizes are plain: MB under a GB, one decimal of GB above, and "under 1 MB" for nothing', () => {
  assert.equal(formatBytes(0), 'under 1 MB')
  assert.equal(formatBytes(MIB - 1), 'under 1 MB')
  assert.equal(formatBytes(MIB), '1 MB')
  assert.equal(formatBytes(41 * MIB), '41 MB')
  assert.equal(formatBytes(41.6 * MIB), '42 MB')
  assert.equal(formatBytes(1023 * MIB), '1023 MB')
  assert.equal(formatBytes(GIB), '1 GB')
  assert.equal(formatBytes(2.14 * GIB), '2.1 GB')
  assert.equal(formatBytes(12 * GIB), '12 GB')
  assert.equal(formatBytes(Number.NaN), 'under 1 MB')
  assert.equal(formatBytes(-5), 'under 1 MB')
})

test('the size line in Settings: used and room left, whatever is known, never a number that is not there', () => {
  const line = (usedBytes: number | null, freeBytes: number | null) => describeStorageUse({ level: 'ok', usedBytes, freeBytes, quotaBytes: freeBytes === null ? null : 1 })
  assert.equal(line(41 * MIB, 2.1 * GIB), 'About 41 MB used. About 2.1 GB of space left.')
  assert.equal(line(41 * MIB, null), 'About 41 MB used.', 'no quota: the library\'s own count alone')
  assert.equal(line(null, null), null)
  assert.equal(line(10, 5 * GIB), 'Under 1 MB used. About 5 GB of space left.')
  assert.equal(line(41 * MIB, 0), 'About 41 MB used. No space left.')
  assert.equal(line(41 * MIB, -3 * MIB), 'About 41 MB used. No space left.', 'over the quota')
  assert.equal(line(41 * MIB, 100), 'About 41 MB used. Almost no space left.')
})

test('the labels for screen readers are short and name the thing', () => {
  assert.equal(SPACE_WARNING_LABEL, 'Low storage')
  assert.equal(REMINDER_LABEL, 'Backup reminder')
})

test('the line for a browser that may not keep the library never says the person refused anything', () => {
  const line = describeBackupReminder({ basis: 'backup', lastAt: daysBefore(15), denied: true }, NOW)
  assert.doesNotMatch(line, /refus|declin|denied|denies|said no|you (chose|turned|blocked|disabled)|permission/i)
  assert.match(line, /^Your last backup was 15 days ago\. This device may clear your saved memoirs if it runs short of space\./)
})
