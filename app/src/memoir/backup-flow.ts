import {
  buildLibraryBackupFileName,
  createLibraryBackup,
  LIBRARY_BACKUP_MIME,
  mergeLibrary,
  readLibraryBackup,
  type BackupMemoirs,
  type LibraryBackupResult,
  type RenamedMemoir,
  type SkippedMemoir,
} from './library-backup.ts'
import { inspectLockedBackup, isLockedBackup, LOCKED_BACKUP_EXTENSION, LOCKED_BACKUP_MIME, lockBackup, unlockBackup } from './backup-lock.ts'
import { sealDay } from './capsule.ts'
import { mergeDraftForSave, upsertMemoirInArchive } from './document.ts'
import { createId } from './ids.ts'
import { classifySaveError, estimateArchiveBytes } from './save-problem.ts'
import type { FileDelivery } from '../platform/export-adapter.ts'
import { getLibraryFacade, readArchiveWithReport, type BackupRead, type RestoreRun } from './library-facade.ts'
import { describeStorageRefusal } from './library-facade-copy.ts'
import { LibraryClearedDuringRestoreError, LibraryRecordError, mergeProgressOf } from './library-ops.ts'
import { LibraryClearPendingError } from './library-store.ts'
import type { ArchiveReport, ArchiveTransform, UnreadableArchiveRecord } from './storage.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'
import type { Memoir } from './types.ts'

/*
 * The steps behind Settings > Back up library and Restore backup, with every outside effect passed in
 * so the order of things can be tested: a backup is only recorded after the file was handed over, and
 * a restore reads the live library, writes once, and changes nothing if that write fails.
 *
 * On the new layout (docs/19 4.2, phase 5b) a backup reads the library as a stream, one memoir at a time, and a restore
 * merges the copies into it one memoir at a time, so it can stop part way and be run again. On the old layout both are
 * exactly what they were.
 */

export const SHARE_SHEET_FILE_NOTE = "Choose where to keep the file. Memoir can't tell if it was saved."

export function describeFileExport(shareSheet: boolean, completed: string): string {
  return shareSheet ? SHARE_SHEET_FILE_NOTE : completed
}

export type BackupSkipped = SkippedMemoir

export type BackupOutcome =
  | {
      ok: true
      fileName: string
      savedCount: number
      /** Memoirs the backup writer left out, by title. */
      skipped: BackupSkipped[]
      /** Stored records that could not be read as memoirs, so they are not in the backup at all. */
      unreadable: UnreadableArchiveRecord[]
      /** Memoirs that are in the file without a photo or a recording whose data is missing from this device. Only present when above zero. */
      incomplete?: number
      recordedAt: string | null
      /** When the file went to a phone's share sheet, which cannot say whether it was kept (3.13). Only present for a share sheet. */
      attemptedAt?: string | null
      shareSheet?: boolean
      /** Title of an unsaved edit that went into the file as a separate copy (see `readArchiveWithUnsavedMemoir`). */
      editCopy?: string
    }
  | { ok: false; error: string }

export type BackupInput = {
  now?: Date
  /** Reads the authoritative library as a whole list. Without it and without `source`: a strict read of device storage through `source`. */
  readArchive?: () => Promise<ArchiveReport & { editCopy?: string }>
  /**
   * Reads the library for a backup (docs/19 4.2): a list, or on the new layout a stream that gives one memoir at a time. Defaults to
   * the facade's strict read, which rejects (never an empty file) while a Delete all is pending or the library is closed to this build.
   */
  source?: () => Promise<BackupRead>
  /** Defaults to the real backup writer. It gets the list, or the stream, as `source` gave it. */
  create?: (memoirs: BackupMemoirs, now: Date) => Promise<LibraryBackupResult>
  /** When set, the file is encrypted with this password before it is handed over. */
  password?: string
  /** Encrypts the finished backup. Defaults to the real thing; tests pass one with fewer iterations. */
  lock?: (content: Uint8Array, password: string) => Promise<Blob>
  /** Hands the file to a download or opens the phone share sheet. */
  deliver: (name: string, content: Uint8Array, mimeType: string) => Promise<FileDelivery>
  /** Remembers the time of a download. */
  recordBackup: (at: Date) => string | null
  /**
   * Remembers that the file went to a phone's share sheet, which cannot confirm a save (docs/19, 3.13). It is not a backup time: "Last backed
   * up" stays as it was, and only the backup reminder counts from it.
   */
  recordAttempt?: (at: Date) => string | null
}

export function describeBackupError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('native-export-file-too-large')) {
    return 'The library is too large to back up in one file on this phone.'
  }
  return "Couldn't save the backup file. Your memoirs weren't changed."
}

/** The same edit always gets the same id, so several backups and restores of it add one copy, not many. */
function editCopyId(memoir: Memoir): string {
  return `${memoir.id}-edit-${memoir.updatedAt.replace(/[^0-9A-Za-z]/g, '')}`
}

/**
 * A reader for `runLibraryBackup` that adds one memoir that could not be saved, so a backup made after
 * a failed save still holds the edit. Without it the file would only have what was stored before.
 *
 * The edit is merged with the stored copy the way a save would, and replaces it (with the later of the
 * two times). Only when that merge cannot be done (no base to merge from, or the merge fails) and the
 * stored copy is newer than the edit is the edit added as a separate copy with a fixed id, so neither
 * is lost and repeated backups do not pile up copies.
 */
export function readArchiveWithUnsavedMemoir(
  unsaved: { memoir: Memoir; base: Memoir | null },
  read: () => Promise<ArchiveReport> = () => readArchiveWithReport({ strict: true }),
): () => Promise<ArchiveReport & { editCopy?: string }> {
  return async () => {
    const report = await read()
    const { memoir, base } = unsaved
    const stored = report.memoirs.find(({ id }) => id === memoir.id)
    let merged = memoir
    let mergeDone = false
    if (stored && base) {
      try {
        merged = mergeDraftForSave(memoir, base, stored)
        mergeDone = true
      } catch {
        // A merge that makes an invalid memoir is treated like no merge at all.
      }
    }
    if (mergeDone && stored) {
      const updatedAt = stored.updatedAt > merged.updatedAt ? stored.updatedAt : merged.updatedAt
      return { ...report, memoirs: upsertMemoirInArchive(report.memoirs, { ...merged, updatedAt }) }
    }
    if (stored && stored.updatedAt > memoir.updatedAt) {
      const copy = { ...memoir, id: editCopyId(memoir) }
      return { ...report, memoirs: [copy, ...report.memoirs.filter(({ id }) => id !== copy.id)], editCopy: memoir.title }
    }
    return { ...report, memoirs: upsertMemoirInArchive(report.memoirs, memoir) }
  }
}

/**
 * `readArchiveWithUnsavedMemoir` for a source that may be a stream (docs/19 4.2): the same decisions about the edit, made against the
 * one stored copy of that memoir (`find`), and the library still goes into the file one memoir at a time. The edit takes the place of
 * its stored copy, or comes first as a separate copy; an edit with no stored copy comes last.
 */
export function backupSourceWithUnsavedMemoir(
  unsaved: { memoir: Memoir; base: Memoir | null },
  read: () => Promise<BackupRead> = () => getLibraryFacade().backup(),
): () => Promise<BackupRead> {
  return async () => {
    const source = await read()
    if (isMemoirList(source.memoirs)) {
      // The old layout: the list is whole in memory already, and the old rule is applied to it as it always was.
      const list = source.memoirs
      const placed = await readArchiveWithUnsavedMemoir(unsaved, async () => ({ memoirs: [...list], unreadable: source.finish().unreadable }))()
      return sourceOfArchive(placed)
    }
    const { memoir, base } = unsaved
    const copyId = editCopyId(memoir)
    const stream = source.memoirs
    let editCopy = false
    // The stored memoir was given without a photo it lacks here and the edit replaced it: the file holds it whole, so it is not "incomplete".
    let replacedPartial = false
    // The decision is made when the stream gives the stored memoir, against the copy that goes into the file: not against a look taken
    // before the stream began (another tab may have saved since, and a memoir that lost a photo is given by the stream but refused by
    // `load`).
    async function* placed(): AsyncGenerator<Memoir, void, undefined> {
      let decided = false
      // A memoir that already has the id of the edit's copy is replaced by the copy if one is made, and that is not known until the stored one is met.
      let held: Memoir | null = null
      for await (const one of stream) {
        if (!decided && one.id === memoir.id) {
          decided = true
          let merged = memoir
          let mergeDone = false
          // A copy that lost a photo or recording on this device is not merged into: the edit may be the only holder of that data, and a merge
          // against the trimmed copy would drop it from the file. The edit stands whole, or beside the copy when the copy is newer.
          const trimmed = source.isPartial?.(one.id) === true
          if (base && !trimmed) {
            try {
              merged = mergeDraftForSave(memoir, base, one)
              mergeDone = true
            } catch {
              // A merge that makes an invalid memoir is treated like no merge at all.
            }
          }
          if (!mergeDone && one.updatedAt > memoir.updatedAt) {
            editCopy = true
            yield { ...memoir, id: copyId }
            yield one
          } else {
            if (trimmed) replacedPartial = true
            yield mergeDone ? { ...merged, updatedAt: one.updatedAt > merged.updatedAt ? one.updatedAt : merged.updatedAt } : memoir
          }
          continue
        }
        if (one.id === copyId && copyId !== memoir.id) {
          if (!decided) held = one
          else if (!editCopy) yield one
          continue
        }
        yield one
      }
      // The stored memoir was not given (the edit is new, or what is stored cannot be read): the edit goes in as it is.
      if (!decided) yield memoir
      if (held && !editCopy) yield held
    }
    return {
      memoirs: placed(),
      find: source.find,
      finish: () => {
        const done = source.finish()
        return { ...done, incomplete: done.incomplete - (replacedPartial ? 1 : 0), ...(editCopy ? { editCopy: memoir.title } : {}) }
      },
    }
  }
}

/** A failure of the read, told apart from a failure of the writer: the stream of a backup throws it. */
class BackupReadError extends Error {
  constructor(cause: unknown) {
    super('Reading the library for a backup failed', { cause })
    this.name = 'BackupReadError'
  }
}

function isMemoirList(memoirs: BackupRead['memoirs']): memoirs is readonly Memoir[] {
  return Array.isArray(memoirs)
}

/** The memoirs of a stream as the writer takes them, counted, and any failure of the stream marked as a failure of the read. */
async function* countedStream(stream: AsyncIterable<Memoir>, count: { given: number }): AsyncGenerator<Memoir, void, undefined> {
  try {
    for await (const memoir of stream) {
      count.given += 1
      yield memoir
    }
  } catch (error) {
    throw new BackupReadError(error)
  }
}

/** `readArchive`'s whole list as a source. */
function sourceOfArchive(archive: ArchiveReport & { editCopy?: string }): BackupRead {
  return {
    memoirs: archive.memoirs,
    find: async (id) => archive.memoirs.find((memoir) => memoir.id === id) ?? null,
    finish: () => ({ unreadable: archive.unreadable, incomplete: 0, ...(archive.editCopy !== undefined ? { editCopy: archive.editCopy } : {}) }),
  }
}

export async function runLibraryBackup(input: BackupInput): Promise<BackupOutcome> {
  const now = input.now ?? new Date()
  let source: BackupRead
  try {
    source = input.source ? await input.source()
      : input.readArchive ? sourceOfArchive(await input.readArchive())
        : await getLibraryFacade().backup()
  } catch {
    return { ok: false, error: "Couldn't read your library. Try again." }
  }
  const count = { given: 0 }
  let memoirs: BackupMemoirs
  if (isMemoirList(source.memoirs)) {
    if (source.memoirs.length === 0) {
      return { ok: false, error: 'There is nothing to back up yet.' }
    }
    count.given = source.memoirs.length
    memoirs = source.memoirs
  } else {
    memoirs = countedStream(source.memoirs, count)
  }

  let skipped: SkippedMemoir[]
  let content: Uint8Array
  try {
    const create = input.create ?? ((list, at) => createLibraryBackup(list, at))
    // Only one whole copy of the file is kept at a time: the plain ZIP is let go once it is encrypted.
    let file: Blob
    {
      const created = await create(memoirs, now)
      skipped = created.skipped
      file = created.blob
    }
    // A stream can only say it was empty once it has been read to the end.
    if (count.given === 0) return { ok: false, error: 'There is nothing to back up yet.' }
    if (input.password) {
      const plain = new Uint8Array(await file.arrayBuffer())
      file = await (input.lock ?? lockBackup)(plain, input.password)
    }
    content = new Uint8Array(await file.arrayBuffer())
  } catch (error) {
    if (error instanceof BackupReadError) return { ok: false, error: "Couldn't read your library. Try again." }
    return { ok: false, error: describeBackupError(error) }
  }
  const { unreadable, incomplete, editCopy } = source.finish()

  const fileName = input.password ? buildLockedBackupFileName(now) : buildLibraryBackupFileName(now)
  const mimeType = input.password ? LOCKED_BACKUP_MIME : LIBRARY_BACKUP_MIME
  let shareSheet: boolean
  try {
    shareSheet = await input.deliver(fileName, content, mimeType) === 'share-sheet'
  } catch (error) {
    // The file never left, so the last backup time stays as it was.
    return { ok: false, error: describeBackupError(error) }
  }

  const recordedAt = shareSheet ? null : input.recordBackup(now)
  const attemptedAt = shareSheet && input.recordAttempt ? input.recordAttempt(now) : null
  return {
    ok: true,
    fileName,
    savedCount: Math.max(0, count.given - skipped.length),
    skipped,
    unreadable,
    ...(incomplete > 0 ? { incomplete } : {}),
    recordedAt,
    ...(shareSheet ? { shareSheet, attemptedAt } : {}),
    ...(editCopy !== undefined ? { editCopy } : {}),
  }
}

/** memoir-library-YYYY-MM-DD.memoir-locked, named like the plain backup so the two sort together. */
export function buildLockedBackupFileName(now: Date): string {
  return buildLibraryBackupFileName(now).replace(/\.zip$/, LOCKED_BACKUP_EXTENSION)
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many
}

export function describeClearArchive(readable: number, damaged: number, archiveCountUnknown = false): string {
  if (archiveCountUnknown) return 'This removes every memoir from this device.'
  const memoirCount = (count: number) => `${count} ${plural(count, 'memoir', 'memoirs')}`
  const count = damaged === 0 ? memoirCount(readable)
    : readable === 0 ? `${memoirCount(damaged)} that couldn't be read`
      : `${memoirCount(readable)} and ${damaged} that couldn't be read`
  return `This removes ${count} from this device.`
}

export type BackupMessage = {
  message: string
  isError: boolean
  /** Lists of titles that belong with the message. */
  details?: Array<{ text: string; items: string[] }>
}

export function describeBackupOutcome(outcome: BackupOutcome): BackupMessage {
  if (!outcome.ok) {
    return { message: outcome.error, isError: true }
  }
  const timeNote = outcome.recordedAt === null ? " The time of this backup couldn't be saved on this device." : ''
  const details: Array<{ text: string; items: string[] }> = []
  if (outcome.skipped.length > 0) {
    const left = outcome.skipped.length
    details.push({
      text: `${left} ${plural(left, 'memoir was', 'memoirs were')} left out:`,
      items: outcome.skipped.map((entry) => entry.title || 'Untitled memoir'),
    })
  }
  if (outcome.unreadable.length > 0) {
    const count = outcome.unreadable.length
    const titles = outcome.unreadable.flatMap((entry) => (entry.title ? [entry.title] : []))
    details.push({
      text: `${count} stored ${plural(count, "memoir couldn't be read and wasn't", "memoirs couldn't be read and weren't")} included${titles.length ? ':' : '.'}`,
      items: titles,
    })
  }
  if (outcome.incomplete) {
    const count = outcome.incomplete
    details.push({
      text: `${count} ${plural(count, 'memoir is', 'memoirs are')} in the backup without some photos or recordings that are missing from this device.`,
      items: [],
    })
  }
  return {
    message: (outcome.shareSheet ? SHARE_SHEET_FILE_NOTE : `Backed up ${outcome.savedCount} ${plural(outcome.savedCount, 'memoir', 'memoirs')}.${timeNote}`)
      + (outcome.editCopy === undefined ? '' : ` Your unsaved edit to “${outcome.editCopy || 'Untitled memoir'}” is in the file as a separate copy, because a newer version was already saved.`),
    isError: false,
    ...(details.length ? { details } : {}),
  }
}

/* ---------- restore ---------- */

export type RestoreOutcome =
  | {
      ok: true
      memoirs: Memoir[]
      added: number
      updated: number
      unchanged: number
      /** Memoirs added under a new id because their own id belonged to a different memoir. */
      renamed: RenamedMemoir[]
      wrote: boolean
      /** Memoirs left out because a newer version of Memoir sealed them. Only present when above zero. */
      sealedSkipped?: number
      /** Sealed memoirs in the file that were damaged and left out. Only present when above zero. */
      unreadableSkipped?: number
      /** Copies in the file left out because the stored memoir with that id is sealed here. Only present when above zero. */
      keptSealed?: number
    }
  /** `cancelled` is set when the person chose not to enter the password; there is nothing to report. */
  | { ok: false; error: string; cancelled?: true }

export type PasswordRequest = {
  /** True after a password that did not open the backup, so the prompt can say so. */
  retry: boolean
}

export const WRONG_BACKUP_PASSWORD = "That password doesn't open this backup."
const LOCKED_BACKUP_UNSUPPORTED = "This backup is protected with a password and can't be opened here."
const LOCKED_BACKUP_DAMAGED = "This backup file is damaged or isn't a valid Memoir library backup. Nothing was changed."

export type RestoreInput = {
  file: Blob
  signal?: AbortSignal
  /**
   * Asks the person for the password of a protected backup, or null if they cancel. Called again after
   * every wrong password. Without it, a protected file cannot be restored.
   */
  askPassword?: (request: PasswordRequest) => Promise<string | null>
  /**
   * Merges with the current library and commits in the same transaction (the old layout's way: one transform, one write). Used when
   * `restore` is not given.
   */
  update?: (transform: ArchiveTransform) => Promise<Memoir[]>
  /**
   * The restore of the storage facade (docs/19 4.2, 5b). On the new layout it merges the copies into the library one memoir at a time
   * (`Library.merge`); on the old layout it runs `legacy`, the transform the old restore was, through `updateArchive`. It takes the
   * place of `update`.
   */
  restore?: (incoming: Memoir[], legacy: ArchiveTransform, signal?: AbortSignal) => Promise<RestoreRun>
  read?: typeof readLibraryBackup
  merge?: typeof mergeLibrary
}

export async function runLibraryRestore(input: RestoreInput): Promise<RestoreOutcome> {
  const read = input.read ?? readLibraryBackup
  const merge = input.merge ?? mergeLibrary

  const restoreId = createId()
  let merged: ReturnType<typeof mergeLibrary> | undefined
  // What the library's own merge did, on the new layout (`merged` is the old restore's).
  let placed: Pick<ReturnType<typeof mergeLibrary>, 'added' | 'updated' | 'unchanged' | 'renamed'> | undefined
  let memoirs: Memoir[]
  // The library the failed write saw, to tell a too-large library from a full device.
  let live: Memoir[] | undefined
  let sealedSkipped = 0
  let unreadableSkipped = 0
  let keptSealed = 0
  try {
    let source: Blob = input.file
    let locked: boolean
    try {
      locked = await isLockedBackup(input.file)
    } catch {
      // A file that cannot be read at all is reported like any other damaged file.
      return { ok: false, error: LOCKED_BACKUP_DAMAGED }
    }
    if (locked) {
      const opened = await openLockedBackup(input)
      if (!opened.ok) return opened.outcome
      source = opened.blob
    }
    const backup = await read(source)
    input.signal?.throwIfAborted()
    if (!backup.ok) return { ok: false, error: backup.error }

    const legacy: ArchiveTransform = (current, context) => {
      live = current
      input.signal?.throwIfAborted()
      let suffix = 0
      // A hidden sealed record is not in `live`, so the merge cannot see it. A plain copy with the same id
      // would quietly undo the seal, so those memoirs are left out. The reserved notice memoir an older
      // build may have backed up is never restored (docs/19 3.10).
      // A copy with no seal over a stored sealed memoir would undo the seal as well, so it is left out too.
      const addable = backup.memoirs.filter(({ id }) => id !== NOTICE_MEMOIR_ID)
      let hidden = 0
      let kept = 0
      const incoming = addable.filter((memoir) => {
        const clash = sealedClashKind(memoir, current, context, true)
        if (clash === 'hidden') hidden += 1
        if (clash === 'kept') kept += 1
        return clash === null
      })
      sealedSkipped = (backup.skippedSealed ?? 0) + hidden
      keptSealed = kept
      unreadableSkipped = backup.skippedUnreadable ?? 0
      merged = merge(current, incoming, { createId: () => `${restoreId}-${++suffix}` })
      return merged.added + merged.updated > 0 ? merged.memoirs : current
    }
    if (input.restore) {
      const run = await input.restore(backup.memoirs, legacy, input.signal)
      if (run.layout === 'v4') {
        // Merged into the library one memoir at a time; the counts are the library's own (docs/19 4.2, 3c).
        const { outcome } = run
        placed = {
          added: outcome.added,
          updated: outcome.updated,
          unchanged: outcome.unchanged,
          renamed: outcome.renamed,
        }
        sealedSkipped = (backup.skippedSealed ?? 0) + outcome.hiddenSealed
        keptSealed = outcome.keptSealed
        unreadableSkipped = backup.skippedUnreadable ?? 0
        // When the library could not be read again the write is done all the same: the app lists it again by itself.
        memoirs = run.view?.memoirs ?? []
      } else {
        memoirs = run.view.memoirs
      }
    } else if (input.update) {
      memoirs = await input.update(legacy)
    } else {
      throw new TypeError('runLibraryRestore needs `restore` or `update`.')
    }
  } catch (error) {
    const failure = input.signal?.aborted ? input.signal.reason : error
    if (failure instanceof RestoreCancelled) {
      const done = mergeProgressOf(error) ?? mergeProgressOf(failure)
      return { ok: false, error: await failure.describe('restored', done ? done.added + done.updated : 0) }
    }
    // A restore into the new layout writes one memoir at a time, so it may stop part way (docs/19 4.2).
    const kind = classifySaveError(error, { libraryBytes: estimateArchiveBytes(merged?.memoirs ?? live ?? []) })
    const refusal = describeStorageRefusal(error)
    const progress = mergeProgressOf(error)
    // What a Delete all cleared since is not "saved": the words of the refusal say so.
    if (error instanceof LibraryClearedDuringRestoreError && refusal) return { ok: false, error: refusal }
    // A Delete all that began in another window while the restore ran: what was saved is going to be cleared with the rest, and running
    // it again is refused until the Delete all is done, so neither "saved" nor "run it again" is said.
    if (error instanceof LibraryClearPendingError && progress && progress.added + progress.updated > 0) {
      return { ok: false, error: 'Delete all started while this backup was being restored, so the restore stopped. Nothing from it will be kept in your library.' }
    }
    if (progress && progress.added + progress.updated > 0) {
      const count = progress.added + progress.updated
      const saved = `The restore stopped part way. ${count} ${count === 1 ? 'memoir was' : 'memoirs were'} saved.`
      // What stopped it, and whether doing it again can help: a memoir that cannot be read stays that way.
      const cause = refusal ?? (kind === 'too-large' ? 'Your library is too large to save here.' : kind === 'quota' ? "There isn't enough room on this device." : "Memoir couldn't save the rest.")
      const again = error instanceof LibraryRecordError ? '' : kind === 'quota' || kind === 'too-large' ? ' Free some space, then run it again.' : ' Run it again to finish.'
      return { ok: false, error: `${saved} ${cause}${again}` }
    }
    if (refusal) return { ok: false, error: refusal }
    if (kind === 'too-large') return { ok: false, error: 'Your library is too large to save here, so nothing was restored.' }
    if (kind === 'quota') return { ok: false, error: "There isn't enough room on this device to restore this. Nothing was changed." }
    return { ok: false, error: "Couldn't save the restored memoirs. Your browser may be out of storage space. Nothing was changed." }
  }
  const counts = placed ?? merged
  if (!counts) return { ok: false, error: "That backup couldn't be restored. Nothing was changed." }

  return {
    ok: true,
    memoirs,
    added: counts.added,
    updated: counts.updated,
    unchanged: counts.unchanged,
    renamed: counts.renamed ?? [],
    wrote: counts.added + counts.updated > 0,
    ...(sealedSkipped > 0 ? { sealedSkipped } : {}),
    ...(unreadableSkipped > 0 ? { unreadableSkipped } : {}),
    ...(keptSealed > 0 ? { keptSealed } : {}),
  }
}

type OpenedBackup = { ok: true; blob: Blob } | { ok: false; outcome: RestoreOutcome }

/**
 * Turns a protected file back into the plain backup ZIP. The header is checked before the person is
 * asked for anything. A wrong password asks again until they get it right or cancel; nothing is
 * kept from an attempt.
 */
async function openLockedBackup(input: RestoreInput): Promise<OpenedBackup> {
  const fail = (error: string, cancelled = false): OpenedBackup => ({ ok: false, outcome: { ok: false, error, ...(cancelled ? { cancelled: true as const } : {}) } })
  try {
    if (!(await inspectLockedBackup(input.file)).ok) return fail(LOCKED_BACKUP_DAMAGED)
  } catch {
    return fail(LOCKED_BACKUP_DAMAGED)
  }
  const askPassword = input.askPassword
  if (!askPassword) return fail(LOCKED_BACKUP_UNSUPPORTED)

  for (let retry = false; ; retry = true) {
    input.signal?.throwIfAborted()
    const password = await askPassword({ retry })
    input.signal?.throwIfAborted()
    if (password === null) return fail('Nothing was restored.', true)
    const unlocked = await unlockBackup(input.file, password)
    input.signal?.throwIfAborted()
    if (unlocked.ok) return { ok: true, blob: unlocked.blob }
    // Only a failed decryption is a wrong password. A file that cannot be read ends the loop.
    if (unlocked.reason !== 'cannot-open') return fail(LOCKED_BACKUP_DAMAGED)
  }
}

export class RestoreCancelled extends Error {
  private readonly deleted: Promise<boolean>

  constructor(deletion: Promise<boolean>) {
    super('Delete all cancelled the archive operation')
    this.deleted = new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 10_000)
      const settle = (success: boolean) => {
        clearTimeout(timer)
        resolve(success)
      }
      void deletion.then(settle, () => settle(false))
    })
  }

  /**
   * What the person is told. `written` is how many memoirs a restore had saved when it was stopped (`mergeProgress`): if the library was
   * deleted none of them are there, but if the Delete all did not go through they are, and "Nothing was restored" would be false.
   */
  async describe(action: 'restored' | 'imported', written = 0): Promise<string> {
    const deleted = await this.deleted
    if (!deleted && written > 0) {
      return `The ${action === 'restored' ? 'restore' : 'import'} stopped part way because Delete all was started. ${written} ${written === 1 ? 'memoir was' : 'memoirs were'} saved.`
    }
    const reason = deleted ? 'the library was deleted' : 'Delete all was started'
    return 'Nothing was ' + action + ' because ' + reason + '.'
  }
}

export function createRestoreGuard() {
  let controller = new AbortController()
  return {
    start: () => controller.signal,
    invalidate(deletion: Promise<boolean>) {
      const previous = controller
      controller = new AbortController()
      previous.abort(new RestoreCancelled(deletion))
    },
  }
}

export function describeRestoreOutcome(outcome: RestoreOutcome): BackupMessage {
  if (!outcome.ok) {
    return { message: outcome.error, isError: true }
  }
  const message = `Restored: ${outcome.added} added, ${outcome.updated} updated, ${outcome.unchanged} unchanged.`
  const details: BackupMessage['details'] = []
  if (outcome.renamed.length > 0) {
    const count = outcome.renamed.length
    details.push({
      text: `${count} ${plural(count, 'memoir was', 'memoirs were')} added under a new id because its id was already used by a different memoir:`,
      items: outcome.renamed.map((entry) => entry.title || 'Untitled memoir'),
    })
  }
  if (outcome.sealedSkipped) {
    details.push({ text: describeSealedSkipped(outcome.sealedSkipped), items: [] })
  }
  if (outcome.keptSealed) {
    details.push({ text: describeKeptSealed(outcome.keptSealed), items: [] })
  }
  if (outcome.unreadableSkipped) {
    details.push({ text: describeUnreadableSkipped(outcome.unreadableSkipped), items: [] })
  }
  return details.length ? { message, isError: false, details } : { message, isError: false }
}

/**
 * What adding `memoir` would undo, if anything. `hidden`: a sealed record this build cannot read has its id.
 * `kept`: a memoir stored here with a seal (still sealed, or its day not yet settled) has its id. With
 * `unsealedOnly` a copy that carries a seal of its own is not a clash with a `kept` one (a restore merges it
 * by date).
 */
export function sealedClashKind(
  memoir: Memoir,
  current: readonly Memoir[],
  context?: { sealedIds: ReadonlySet<string> },
  unsealedOnly = false,
): 'hidden' | 'kept' | null {
  if (context?.sealedIds.has(memoir.id)) return 'hidden'
  if (unsealedOnly && sealDay(memoir) !== '') return null
  return current.some((stored) => stored.id === memoir.id && sealDay(stored) !== '') ? 'kept' : null
}

export function clashesWithSealedMemoir(
  memoir: Memoir,
  current: readonly Memoir[],
  context?: { sealedIds: ReadonlySet<string> },
  unsealedOnly = false,
): boolean {
  return sealedClashKind(memoir, current, context, unsealedOnly) !== null
}

/** Says that copies were not restored or imported because the memoir stored here is sealed. Never names one. */
export function describeKeptSealed(count: number): string {
  return count === 1
    ? "1 memoir was kept sealed here, so the copy in this backup wasn't restored. Open it first to restore that copy."
    : `${count} memoirs were kept sealed here, so the copies in this backup weren't restored. Open them first to restore those copies.`
}

/** Says that sealed memoirs were left out because their file entry was damaged. Never names one. */
export function describeUnreadableSkipped(count: number): string {
  return `${count} sealed ${plural(count, 'memoir', 'memoirs')} in this backup couldn't be read, so ${plural(count, 'it was', 'they were')} left out.`
}

/** Says that memoirs were left out because a newer build sealed them. Never names one. */
export function describeSealedSkipped(count: number): string {
  return `${count} ${plural(count, 'memoir was', 'memoirs were')} skipped because a newer version of Memoir has sealed ${plural(count, 'it', 'them')}.`
}

/* ---------- one write at a time ---------- */

/**
 * Runs archive operations and their screen updates in the same order within this tab.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.catch(() => undefined)
    return run
  }
}
