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
import type { UnreadableArchiveRecord } from './storage.ts'
import type { Memoir } from './types.ts'

/*
 * The steps behind Settings > Back up library and Restore backup, with every outside effect passed in
 * so the order of things can be tested: a backup is only recorded after the file was handed over, and
 * a restore reads the live library, writes once, and changes nothing if that write fails.
 */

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
    }
  | { ok: false; error: string }

export type BackupInput = {
  memoirs: readonly Memoir[]
  now?: Date
  /** Defaults to the real backup writer. */
  create?: (memoirs: readonly Memoir[], now: Date) => Promise<LibraryBackupResult>
  /** Lists the stored records that cannot be read. When it fails the backup goes on without that list. */
  listUnreadable?: () => Promise<UnreadableArchiveRecord[]>
  /** Hands the file to the person (a download, or the share sheet on a phone). Resolves only once that happened. */
  deliver: (name: string, content: Uint8Array, mimeType: string) => Promise<void>
  /** Remembers when the last backup was made. Called only after `deliver` resolved. Returns the stored time, or null. */
  recordBackup: (at: Date) => string | null
}

export function describeBackupError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('native-export-file-too-large')) {
    return 'The library is too large to back up in one file on this phone.'
  }
  return "Couldn't save the backup file. Your memoirs weren't changed."
}

async function listUnreadableSafely(
  list: (() => Promise<UnreadableArchiveRecord[]>) | undefined,
): Promise<UnreadableArchiveRecord[]> {
  try {
    return (await list?.()) ?? []
  } catch {
    return []
  }
}

export async function runLibraryBackup(input: BackupInput): Promise<BackupOutcome> {
  const now = input.now ?? new Date()
  if (input.memoirs.length === 0) {
    return { ok: false, error: 'There is nothing to back up yet.' }
  }

  let created: LibraryBackupResult
  let content: Uint8Array
  try {
    const create = input.create ?? ((memoirs, at) => createLibraryBackup(memoirs, at))
    created = await create(input.memoirs, now)
    content = new Uint8Array(await created.blob.arrayBuffer())
  } catch (error) {
    return { ok: false, error: describeBackupError(error) }
  }

  const unreadable = await listUnreadableSafely(input.listUnreadable)

  const fileName = buildLibraryBackupFileName(now)
  try {
    await input.deliver(fileName, content, LIBRARY_BACKUP_MIME)
  } catch (error) {
    // The file never left, so the last backup time stays as it was.
    return { ok: false, error: describeBackupError(error) }
  }

  const recordedAt = input.recordBackup(now)
  return {
    ok: true,
    fileName,
    savedCount: Math.max(0, input.memoirs.length - created.skipped.length),
    skipped: created.skipped,
    unreadable,
    recordedAt,
  }
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many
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
    message: `Backed up ${outcome.savedCount} ${plural(outcome.savedCount, 'memoir', 'memoirs')}.${timeNote}`,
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
    }
  | { ok: false; error: string }

export type RestoreInput = {
  file: Blob
  /** The library as it is right now. Asked for after the file has been read, just before merging. */
  getLiveArchive: () => readonly Memoir[]
  /** Writes the whole merged library. When it throws, nothing is reported as restored. */
  write: (memoirs: Memoir[]) => Promise<void>
  read?: typeof readLibraryBackup
  merge?: typeof mergeLibrary
}

export async function runLibraryRestore(input: RestoreInput): Promise<RestoreOutcome> {
  const read = input.read ?? readLibraryBackup
  const merge = input.merge ?? mergeLibrary

  const backup = await read(input.file)
  if (!backup.ok) {
    return { ok: false, error: backup.error }
  }

  // Read the library only now: saving or deleting while the file was being read must be part of what gets merged.
  const live = input.getLiveArchive()
  let merged: ReturnType<typeof mergeLibrary>
  try {
    merged = merge(live, backup.memoirs)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "That backup couldn't be restored. Nothing was changed." }
  }

  const changed = merged.added + merged.updated > 0
  if (changed) {
    try {
      await input.write(merged.memoirs)
    } catch {
      return { ok: false, error: "Couldn't save the restored memoirs. Your browser may be out of storage space. Nothing was changed." }
    }
  }

  return {
    ok: true,
    memoirs: changed ? merged.memoirs : [...live],
    added: merged.added,
    updated: merged.updated,
    unchanged: merged.unchanged,
    renamed: merged.renamed ?? [],
    wrote: changed,
  }
}

export function describeRestoreOutcome(outcome: RestoreOutcome): BackupMessage {
  if (!outcome.ok) {
    return { message: outcome.error, isError: true }
  }
  const message = `Restored: ${outcome.added} added, ${outcome.updated} updated, ${outcome.unchanged} unchanged.`
  if (outcome.renamed.length === 0) {
    return { message, isError: false }
  }
  const count = outcome.renamed.length
  return {
    message,
    isError: false,
    details: [{
      text: `${count} ${plural(count, 'memoir was', 'memoirs were')} added under a new id because its id was already used by a different memoir:`,
      items: outcome.renamed.map((entry) => entry.title || 'Untitled memoir'),
    }],
  }
}

/* ---------- one write at a time ---------- */

/**
 * Runs tasks one after another. Saving, deleting, importing and restoring all rewrite the whole library, so two
 * at once could each start from the same old copy and one would erase the other's change.
 */
export function createSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task)
    tail = run.catch(() => undefined)
    return run
  }
}
