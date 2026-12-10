import { useEffect, useRef } from 'react'
import type { StorageNotice, MigrationView, ClearState, ReadOnlyState } from '../library-facade.ts'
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
  LIBRARY_NOT_FOUND,
  LOCAL_KEYS_LEFT_NOTICE,
  MIGRATION_WAITING,
  OLD_DELETE_ALL_BODY,
  OLD_DELETE_ALL_TITLE,
} from '../library-facade-copy.ts'
import { focusOnce } from './focus-once.ts'
import { NoticeBar } from './NoticeBar.tsx'

/*
 * The screens and bars of the storage facade (docs/19, 5a). Calm bars above the Library and Settings, never a modal.
 * Three rules of the spec are kept here and pinned by `storage-notices-ui.test.ts`:
 *  - `superseded` (another tab is tidying) and `sentinel-changed` ("try again") never reach this file: the facade keeps
 *    them out of its state, because they are not problems.
 *  - An older build's Delete all is "an older version of Memoir cleared its copy", never "you deleted".
 *  - Keep is the default of every question that has one, and nothing is answered until a button is pressed.
 */

type GateProps = {
  /** A Delete all that did not finish. */
  clear?: ClearState | null
  /** A library this build cannot open. */
  readOnly?: ReadOnlyState | null
  busy: boolean
  onRetry: () => void
}

/** In place of the Library while it cannot be shown: nothing of the old record is listed as current (3.11, 3.7). */
export function StorageGateScreen({ clear, readOnly, busy, onRetry }: GateProps) {
  const title = clear ? CLEAR_PENDING_TITLE : readOnly === 'unavailable' ? "Memoir couldn't open your library" : 'Update Memoir'
  const body = clear ? describeClearPending(clear.kind) : readOnly ? describeReadOnly(readOnly) : ''
  const canRetry = clear !== null && clear !== undefined ? true : readOnly === 'unavailable'
  // The heading takes the focus when the screen appears, so a screen reader starts at what happened; only the message is a live alert.
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    heading.current?.focus()
  }, [])
  return (
    <section className="screen storage-gate" aria-labelledby="storage-gate-title">
      <h1 id="storage-gate-title" ref={heading} tabIndex={-1} className="screen-title">{title}</h1>
      <p role="alert">{body}</p>
      {canRetry ? (
        <button type="button" className="btn btn-primary" onClick={onRetry} disabled={busy}>
          {busy ? 'Trying…' : 'Try again'}
        </button>
      ) : null}
    </section>
  )
}

type NoticesProps = {
  notices: readonly StorageNotice[]
  migration: MigrationView
  localKeysLeft: readonly string[]
  /** An answer, a backup or a Delete all is running: the buttons wait. */
  busy: boolean
  onKeepAfterOldDeleteAll: () => void
  onBackUpFirst: () => void
  onRemoveAll: () => void
  onOldRemoved: (answer: 'keep' | 'remove') => void
  onOldHeld: (answer: 'add' | 'remove') => void
  onDismiss: (kind: 'library-rebuilt' | 'library-not-found' | 'local-keys-left', at?: string) => void
  onRetryMigration: () => void
  /** Makes a time into a date for "rebuilt from the copy of ...". */
  formatDate?: (iso: string) => string
}

/**
 * Every bar the facade asks for, in the order of urgency. `migration` is `none` in Release A (the switch is off), so no
 * migration bar is ever drawn there.
 */
export function StorageNotices({
  notices,
  migration,
  localKeysLeft,
  busy,
  onKeepAfterOldDeleteAll,
  onBackUpFirst,
  onRemoveAll,
  onOldRemoved,
  onOldHeld,
  onDismiss,
  onRetryMigration,
  formatDate,
}: NoticesProps) {
  let questions = 0
  const firstQuestion = () => questions++ === 0
  /** Props of a Keep button: the first question of the page is the one that takes the focus, once. */
  const keepFocus = (notice: StorageNotice) => {
    if (!firstQuestion()) return {}
    return { 'data-focus-once': `${notice.kind}@${notice.at}`, ref: focusOnce(`${notice.kind}@${notice.at}`) }
  }
  const bars = [
    ...notices.map((notice) => {
      switch (notice.kind) {
        case 'old-delete-all':
          return (
            <NoticeBar
              key={`${notice.kind}-${notice.at}`}
              label="An older version cleared its copy"
              title={OLD_DELETE_ALL_TITLE}
              actions={
                <>
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} {...keepFocus(notice)} onClick={onKeepAfterOldDeleteAll}>Keep</button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onBackUpFirst}>Back up first</button>
                  <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={onRemoveAll}>Remove all</button>
                </>
              }
            >
              {OLD_DELETE_ALL_BODY}
            </NoticeBar>
          )
        case 'old-removed':
          return (
            <NoticeBar
              key={`${notice.kind}-${notice.at}`}
              label="Memoirs an older version no longer lists"
              detail={
                <ul>
                  {notice.entries.map((entry) => (
                    <li key={entry.id}>{describeNoticeEntry({ id: entry.id, title: entry.title }, entry.known, entry.sealed)}</li>
                  ))}
                </ul>
              }
              actions={
                <>
                  <button type="button" className="btn btn-primary btn-sm" disabled={busy} {...keepFocus(notice)} onClick={() => onOldRemoved('keep')}>Keep</button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onOldRemoved('remove')}>Remove</button>
                </>
              }
            >
              {describeOldRemoved(notice.entries.length)}
            </NoticeBar>
          )
        case 'old-held':
          // No default and no focus: nothing happens until the person answers, and closing it decides nothing (3.6).
          return (
            <NoticeBar
              key={`${notice.kind}-${notice.at}`}
              label="Memoirs from an older copy"
              actions={
                <>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onOldHeld('add')}>Add them</button>
                  <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onOldHeld('remove')}>Remove them</button>
                </>
              }
            >
              {describeOldHeld(notice.count, notice.held)}
            </NoticeBar>
          )
        case 'library-rebuilt':
          return (
            <NoticeBar
              key={`${notice.kind}-${notice.at}`}
              label="Library rebuilt"
              actions={<button type="button" className="btn btn-quiet btn-sm" onClick={() => onDismiss('library-rebuilt', notice.at)}>Done</button>}
            >
              {describeLibraryRebuilt(notice.from, formatDate)}
            </NoticeBar>
          )
        case 'library-not-found':
          return (
            <NoticeBar
              key={`${notice.kind}-${notice.at}`}
              label="Library not found"
              actions={<button type="button" className="btn btn-quiet btn-sm" onClick={() => onDismiss('library-not-found', notice.at)}>Done</button>}
            >
              {LIBRARY_NOT_FOUND}
            </NoticeBar>
          )
      }
    }),
    ...(localKeysLeft.length > 0
      ? [
          <NoticeBar
            key="local-keys-left"
            alert
            label="Some copies were not removed"
            actions={<button type="button" className="btn btn-quiet btn-sm" onClick={() => onDismiss('local-keys-left')}>Done</button>}
          >
            {LOCAL_KEYS_LEFT_NOTICE}
          </NoticeBar>,
        ]
      : []),
    ...migrationBar(migration, busy, onRetryMigration),
  ]
  return bars.length > 0 ? <>{bars}</> : null
}

function migrationBar(migration: MigrationView, busy: boolean, onRetry: () => void) {
  switch (migration.state) {
    case 'running':
      return [<NoticeBar key="migration" label="Tidying your library" actions={null}>{describeMigrationRunning(migration.copied, migration.total)}</NoticeBar>]
    case 'waiting':
      return [<NoticeBar key="migration" label="Tidying your library" actions={null}>{MIGRATION_WAITING}</NoticeBar>]
    case 'blocked':
      return [
        <NoticeBar
          key="migration"
          alert
          label="Tidying your library"
          actions={<button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onRetry}>Try again</button>}
        >
          {describeMigrationBlocked(migration.reason)}
        </NoticeBar>,
      ]
    // The per-device gate (3.8) says nothing: an older build was open lately, and the next run looks again.
    case 'held-back':
    case 'none':
      return []
  }
}
