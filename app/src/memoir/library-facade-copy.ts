import { LibraryClearIncompleteError } from './library-clear.ts'
import { ImportsAnswerSkippedError } from './library-imports.ts'
import { LibraryClearedBaseError, LibraryClearedDuringRestoreError, LibraryNotAuthoritativeError, LibraryRecordError } from './library-ops.ts'
import { LibraryClearPendingError, LibraryOpenError, LibraryReadOnlyError } from './library-store.ts'

/*
 * The words of the storage facade (docs/19, phase 5a). Plain and short, in the voice of docs 16, and all of them
 * on the copy review list of section 7 before they ship.
 *
 * Rules the copy keeps, each pinned by a test:
 *  - An older build's Delete all is never "you deleted": the person did not do it here, and this build has not
 *    seen what it removed. The words say "an older version of Memoir cleared its copy".
 *  - The memoirs an older build no longer lists were not necessarily deleted by anyone (an older build may have lost
 *    them, or never had them), so that notice says they "are no longer in an older version's copy".
 *  - A sealed memoir is never named. Callers pass `null` for its title and get "a sealed memoir".
 */

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many
}

function memoirs(count: number): string {
  return `${count} ${plural(count, 'memoir', 'memoirs')}`
}

// ---------------------------------------------------------------------------------------------------
// A Delete all that has not finished (3.11)

export type ClearPendingKind = 'unfinished' | 'cannot-open'

export const CLEAR_PENDING_TITLE = 'Delete all not finished'

/** What the screen says in place of the Library while a Delete all is pending. */
export function describeClearPending(kind: ClearPendingKind): string {
  return kind === 'cannot-open'
    ? "A Delete all started on this device, but Memoir can't open your library to finish it. Try again in a moment, or restart Memoir. Nothing is shown until it has finished."
    : "A Delete all started on this device and hasn't finished. Nothing is shown until it has."
}

/** "Some copies on this device could not be removed" (`DeleteAllResult.localKeysLeft`, 3.11). */
export const LOCAL_KEYS_LEFT_NOTICE = "Delete all finished, but some copies on this device couldn't be removed."

// ---------------------------------------------------------------------------------------------------
// The library is closed to this build

export type ReadOnlyKind = 'newer-format' | 'unreadable-meta' | 'unavailable'

export function describeReadOnly(kind: ReadOnlyKind): string {
  switch (kind) {
    case 'newer-format':
      return 'This library was made by a newer Memoir. Update the app.'
    case 'unreadable-meta':
      return "Memoir can't open this library safely yet. Update the app and try again."
    case 'unavailable':
      return "Memoir couldn't open your library. Close other Memoir windows and try again."
  }
}

// ---------------------------------------------------------------------------------------------------
// The notices of 3.6 and 3.11

// The bar shows the title in bold and the body after it, so the body must not say the title again (copy review, 5c).
export const OLD_DELETE_ALL_TITLE = 'An older version of Memoir cleared its copy of your library.'

export const OLD_DELETE_ALL_BODY = 'Your memoirs are still here. Remove them from this device too?'

/** One memoir of an `old-removed` notice. `title` is null for a sealed memoir, which is never named. */
export type NoticeEntry = { id: string; title: string | null }

export function describeOldRemoved(count: number): string {
  return `${count === 1 ? 'This memoir is' : `These ${count} memoirs are`} no longer in an older version's copy of your library. Keep ${count === 1 ? 'it' : 'them'} here, or remove ${count === 1 ? 'it' : 'them'} from this device too?`
}

/** The line for one entry of the list: the title, or "A sealed memoir". A memoir this build can no longer find is "A memoir". */
export function describeNoticeEntry(entry: NoticeEntry, known: boolean, sealed: boolean): string {
  if (sealed) return 'A sealed memoir'
  if (!known || entry.title === null) return 'A memoir'
  return entry.title
}

export type HeldKind = 'older-than-clear' | 'stale-source' | 'mixed'

export function describeOldHeld(count: number, kind: HeldKind): string {
  if (kind === 'stale-source') {
    return `An old copy holds ${memoirs(count)} that ${count === 1 ? "isn't" : "aren't"} in your library. Add ${count === 1 ? 'it' : 'them'}, or remove ${count === 1 ? 'it' : 'them'}?`
  }
  if (kind === 'older-than-clear') {
    return `An older version of Memoir saved ${memoirs(count)} after you deleted everything. Add ${count === 1 ? 'it' : 'them'} back, or remove ${count === 1 ? 'it' : 'them'}?`
  }
  return `Memoir found ${memoirs(count)} in old copies that ${count === 1 ? "isn't" : "aren't"} in your library. Add ${count === 1 ? 'it' : 'them'}, or remove ${count === 1 ? 'it' : 'them'}?`
}

/** `from` is the time of the copy the library was rebuilt from; `format` makes it a date. */
export function describeLibraryRebuilt(from: string, format: (iso: string) => string = defaultDate): string {
  return `Your library was rebuilt from the copy of ${format(from)}. Later changes may be missing.`
}

export const LIBRARY_NOT_FOUND = "Your library wasn't found on this device. You can restore a backup."

function defaultDate(iso: string): string {
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return 'an earlier day'
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
}

// ---------------------------------------------------------------------------------------------------
// The migration (3.5). None of this is shown while the switch is off.

export type MigrationBlockReason = 'quota' | 'memory' | 'verify-failed' | 'error'

export function describeMigrationRunning(copied: number, total: number): string {
  return total > 0
    ? `Memoir is tidying your library (${copied} of ${total}). You can keep using it.`
    : 'Memoir is tidying your library. You can keep using it.'
}

// While tidying has not finished, anything an older version of Memoir saves stays in its own copy (3.6, open question 2).
export const MIGRATION_WAITING = 'Memoir will finish tidying your library later. Until then, anything an older version saves stays in its own copy.'

export function describeMigrationBlocked(reason: MigrationBlockReason): string {
  const until = ' Until it is done, anything an older version saves stays in its own copy.'
  return reason === 'quota'
    ? `Memoir needs room to tidy your library. Back up your library, then free some space.${until}`
    : `Memoir couldn't finish tidying your library. Back up your library, then try again.${until}`
}

// ---------------------------------------------------------------------------------------------------
// A write that the storage refused

/**
 * What to tell the person when a save, delete or restore was refused for a reason that is about the library and not
 * about space. `null` for any other error, which the caller words as it did before.
 */
export function describeStorageRefusal(error: unknown): string | null {
  if (error instanceof LibraryReadOnlyError) return describeReadOnly(error.gate.reason === 'newer-format' ? 'newer-format' : 'unreadable-meta')
  if (error instanceof LibraryOpenError && error.reason === 'newer-version') return describeReadOnly('newer-format')
  if (error instanceof LibraryClearPendingError) return "Delete all hasn't finished, so nothing can be saved yet."
  if (error instanceof LibraryClearIncompleteError) return "Delete all has begun but couldn't finish. It will finish the next time Memoir opens."
  if (error instanceof LibraryClearedDuringRestoreError) return 'Delete all finished while this backup was being restored, so the restore stopped. Nothing from it is in your library.'
  if (error instanceof LibraryClearedBaseError) return "Delete all removed this memoir in another window, so this copy wasn't saved."
  if (error instanceof LibraryRecordError) {
    return error.reason === 'unreadable'
      ? "A memoir in your library can't be read, so Memoir left it as it is and didn't save over it. This isn't about storage space."
      : "A memoir in your library is missing a photo or recording, so Memoir left it as it is and didn't save over it. This isn't about storage space."
  }
  if (error instanceof LibraryNotAuthoritativeError) return "Memoir is still tidying your library, so nothing was saved here. Try again in a moment."
  return null
}

/**
 * What to tell the person when the answer to a storage notice (Keep, Add, Remove) was refused. A Delete all that has not finished
 * gets its own line: the answer was not given, which is not the same as "nothing can be saved". Any other refusal is worded as above.
 */
export function describeNoticeRefusal(error: unknown): string | null {
  if (error instanceof LibraryClearPendingError) return "Delete all hasn't finished, so that can't be answered yet. Try again once it has."
  if (error instanceof ImportsAnswerSkippedError) {
    switch (error.reason) {
      case 'newer-format':
        return describeReadOnly('newer-format')
      case 'unreadable-meta':
        return describeReadOnly('unreadable-meta')
      case 'unavailable':
        return describeReadOnly('unavailable')
      case 'old-clear-pending':
        return "An older version of Memoir has a Delete all waiting to finish, so that can't be answered yet."
      case 'not-authoritative':
        return "Memoir is still tidying your library, so that can't be answered yet. Try again in a moment."
      case 'damaged':
        return "Memoir can't read part of its own notes about your library, so that wasn't done. Back up your library, then restart Memoir."
      case 'clear-pending':
        return "Delete all hasn't finished, so that can't be answered yet. Try again once it has."
      // Another window was on it, or the library changed (an older version wrote, or a Delete all finished) while the answer was being
      // given: nothing was changed and a second try is the answer. The caller's own "Try again" line says so.
      case 'superseded':
      case 'sentinel-changed':
      case 'cleared-meanwhile':
        return null
    }
  }
  return describeStorageRefusal(error)
}
