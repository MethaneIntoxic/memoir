import { agoPhrase, type SpaceStatus } from './storage-health.ts'

/*
 * The words of the low-room warning and the backup reminder (docs/19, 3.12 and 3.13; phase 5c). Plain and short, in the voice of
 * docs 16 (sentence case, no exclamation marks, buttons are verbs), and on the copy review list of section 7. Each rule is pinned by a test:
 *  - Nothing here names a memoir, so a sealed one can never be named.
 *  - Nothing says "you deleted" or "archive"; low room is about the device, not about anything the person did.
 *  - What to do is always in the line: back up, then free some space or remove memoirs you don't need.
 */

const MIB = 1024 * 1024

/** "41 MB", "2.1 GB", "under 1 MB". A MB here is 1024 x 1024 bytes, as the thresholds are. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < MIB) return 'under 1 MB'
  const mb = bytes / MIB
  if (mb < 1024) return `${Math.round(mb)} MB`
  const gb = Math.round((mb / 1024) * 10) / 10
  return `${Number.isInteger(gb) ? gb.toFixed(0) : gb.toFixed(1)} GB`
}

// ---------------------------------------------------------------------------------------------------
// Low room (3.12). "Amber" is the plain bar and "red" is the bar in the error colour: docs 16 allows no other colour.

export type SpaceWarningLevel = 'amber' | 'red'

export const SPACE_WARNING_LABEL = 'Low storage'

export const SPACE_AMBER_TITLE = 'Storage is getting full.'
export const SPACE_AMBER_BODY = "Back up your library, then free some space on this device or remove memoirs you don't need."
export const SPACE_RED_TITLE = 'Storage is almost full.'
export const SPACE_RED_BODY = "New memoirs may not save. Back up your library, then free some space on this device or remove memoirs you don't need."

export function describeSpaceWarning(level: SpaceWarningLevel): { title: string; body: string } {
  return level === 'red'
    ? { title: SPACE_RED_TITLE, body: SPACE_RED_BODY }
    : { title: SPACE_AMBER_TITLE, body: SPACE_AMBER_BODY }
}

/** The one line in Settings: "About 41 MB used. About 2.1 GB of space left." Null when nothing is known. */
export function describeStorageUse(status: SpaceStatus): string | null {
  if (status.usedBytes === null) return null
  const used = status.usedBytes < MIB ? 'Under 1 MB used.' : `About ${formatBytes(status.usedBytes)} used.`
  if (status.freeBytes === null) return used
  if (status.freeBytes <= 0) return `${used} No space left.`
  if (status.freeBytes < MIB) return `${used} Almost no space left.`
  return `${used} About ${formatBytes(status.freeBytes)} of space left.`
}

// ---------------------------------------------------------------------------------------------------
// The backup reminder (3.13)

export const REMINDER_LABEL = 'Backup reminder'

export type ReminderBasis = 'backup' | 'share' | 'never'

/** Said when the browser would not keep the library, which is why the reminder came sooner. */
export const REMINDER_NOT_KEPT = 'This device may clear your saved memoirs if it runs short of space. A backup keeps them safe.'
export const REMINDER_KEEP_SAFE = 'A backup keeps your memoirs safe.'

function reminderEnding(denied: boolean): string {
  return denied ? REMINDER_NOT_KEPT : REMINDER_KEEP_SAFE
}

/**
 * The chip on the Library screen: when the last backup was, and why a backup helps. A backup that went to a phone's share sheet is "shared",
 * because the phone cannot say whether it was kept.
 */
export function describeBackupReminder(
  input: { basis: ReminderBasis; lastAt: string | null; denied: boolean },
  now: Date | string | number = new Date(),
): string {
  const ago = input.lastAt === null ? null : agoPhrase(input.lastAt, now)
  const first = ago === null || input.basis === 'never'
    ? "Your library hasn't been backed up yet."
    : input.basis === 'share'
      ? `You last shared a backup ${ago}.`
      : `Your last backup was ${ago}.`
  return `${first} ${reminderEnding(input.denied)}`
}

/** The line in Settings under "Last backed up ...", which already says when: so this says that the library has changed since. */
export function describeReminderLine(input: { basis: ReminderBasis; denied: boolean }): string {
  const ending = reminderEnding(input.denied)
  return input.basis === 'never' ? ending : `Your library has changed since then. ${ending}`
}
