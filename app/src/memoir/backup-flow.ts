import {
  buildLibraryBackupFileName,
  createLibraryBackup,
  LIBRARY_BACKUP_MIME,
  mergeLibrary,
  readLibraryBackup,
  type LibraryBackupResult,
  type RenamedMemoir,
  type SkippedMemoir,
} from './library-backup.ts'
import { createId } from './ids.ts'
import type { FileDelivery } from '../platform/export-adapter.ts'
import { readArchiveWithReport, type ArchiveReport, type ArchiveTransform, type UnreadableArchiveRecord } from './storage.ts'
import type { Memoir } from './types.ts'

/*
 * The steps behind Settings > Back up library and Restore backup, with every outside effect passed in
 * so the order of things can be tested: a backup is only recorded after the file was handed over, and
 * a restore reads the live library, writes once, and changes nothing if that write fails.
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
      recordedAt: string | null
      shareSheet?: boolean
    }
  | { ok: false; error: string }

export type BackupInput = {
  now?: Date
  /** Reads the authoritative library. Defaults to a strict read of device storage. */
  readArchive?: () => Promise<ArchiveReport>
  /** Defaults to the real backup writer. */
  create?: (memoirs: readonly Memoir[], now: Date) => Promise<LibraryBackupResult>
  /** Hands the file to a download or opens the phone share sheet. */
  deliver: (name: string, content: Uint8Array, mimeType: string) => Promise<FileDelivery>
  /** Remembers the time of a download. */
  recordBackup: (at: Date) => string | null
}

export function describeBackupError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('native-export-file-too-large')) {
    return 'The library is too large to back up in one file on this phone.'
  }
  return "Couldn't save the backup file. Your memoirs weren't changed."
}

export async function runLibraryBackup(input: BackupInput): Promise<BackupOutcome> {
  const now = input.now ?? new Date()
  let archive: ArchiveReport
  try {
    const readArchive = input.readArchive ?? (() => readArchiveWithReport({ strict: true }))
    archive = await readArchive()
  } catch {
    return { ok: false, error: "Couldn't read your library. Try again." }
  }
  if (archive.memoirs.length === 0) {
    return { ok: false, error: 'There is nothing to back up yet.' }
  }

  let created: LibraryBackupResult
  let content: Uint8Array
  try {
    const create = input.create ?? ((memoirs, at) => createLibraryBackup(memoirs, at))
    created = await create(archive.memoirs, now)
    content = new Uint8Array(await created.blob.arrayBuffer())
  } catch (error) {
    return { ok: false, error: describeBackupError(error) }
  }

  const fileName = buildLibraryBackupFileName(now)
  let shareSheet: boolean
  try {
    shareSheet = await input.deliver(fileName, content, LIBRARY_BACKUP_MIME) === 'share-sheet'
  } catch (error) {
    // The file never left, so the last backup time stays as it was.
    return { ok: false, error: describeBackupError(error) }
  }

  const recordedAt = shareSheet ? null : input.recordBackup(now)
  return {
    ok: true,
    fileName,
    savedCount: Math.max(0, archive.memoirs.length - created.skipped.length),
    skipped: created.skipped,
    unreadable: archive.unreadable,
    recordedAt,
    ...(shareSheet ? { shareSheet } : {}),
  }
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
  return {
    message: outcome.shareSheet ? SHARE_SHEET_FILE_NOTE : `Backed up ${outcome.savedCount} ${plural(outcome.savedCount, 'memoir', 'memoirs')}.${timeNote}`,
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
    }
  | { ok: false; error: string }

export type RestoreInput = {
  file: Blob
  signal?: AbortSignal
  /** Merges with the current library and commits in the same transaction. */
  update: (transform: ArchiveTransform) => Promise<Memoir[]>
  read?: typeof readLibraryBackup
  merge?: typeof mergeLibrary
}

export async function runLibraryRestore(input: RestoreInput): Promise<RestoreOutcome> {
  const read = input.read ?? readLibraryBackup
  const merge = input.merge ?? mergeLibrary

  const restoreId = createId()
  let merged: ReturnType<typeof mergeLibrary> | undefined
  let memoirs: Memoir[]
  let sealedSkipped = 0
  try {
    const backup = await read(input.file)
    input.signal?.throwIfAborted()
    if (!backup.ok) return { ok: false, error: backup.error }

    memoirs = await input.update((live, context) => {
      input.signal?.throwIfAborted()
      let suffix = 0
      // A hidden sealed record is not in `live`, so the merge cannot see it. A plain copy with the same id
      // would quietly undo the seal, so those memoirs are left out.
      const incoming = backup.memoirs.filter(({ id }) => !context?.sealedIds.has(id))
      sealedSkipped = (backup.skippedSealed ?? 0) + backup.memoirs.length - incoming.length
      merged = merge(live, incoming, { createId: () => `${restoreId}-${++suffix}` })
      return merged.added + merged.updated > 0 ? merged.memoirs : live
    })
  } catch (error) {
    const failure = input.signal?.aborted ? input.signal.reason : error
    if (failure instanceof RestoreCancelled) return { ok: false, error: await failure.describe('restored') }
    return { ok: false, error: "Couldn't save the restored memoirs. Your browser may be out of storage space. Nothing was changed." }
  }
  if (!merged) return { ok: false, error: "That backup couldn't be restored. Nothing was changed." }

  return {
    ok: true,
    memoirs,
    added: merged.added,
    updated: merged.updated,
    unchanged: merged.unchanged,
    renamed: merged.renamed ?? [],
    wrote: merged.added + merged.updated > 0,
    ...(sealedSkipped > 0 ? { sealedSkipped } : {}),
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

  async describe(action: 'restored' | 'imported'): Promise<string> {
    const reason = await this.deleted ? 'the library was deleted' : 'Delete all was started'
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
  return details.length ? { message, isError: false, details } : { message, isError: false }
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
