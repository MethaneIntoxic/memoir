import { useEffect, useId, useMemo, useRef, useState, type Ref } from 'react'
import { isNativeMobile } from '../../platform/export-adapter.ts'
import { SHARE_SHEET_FILE_NOTE } from '../backup-flow.ts'
import {
  MONTH_BOOK_EMPTY,
  countDays,
  describeBookDays,
  monthBook,
  type BookSpec,
  type MonthKey,
} from '../month-book.ts'
import {
  exportBookHtml,
  MONTH_BOOK_TOO_LARGE,
  isMonthBookCancelled,
  openBookPrintPreview,
} from '../month-book-export.ts'
import type { Memoir } from '../types.ts'
import { XIcon } from './icons.tsx'
import { keepTabInside } from './modal-focus.ts'

type MonthBookDialogProps = {
  month: MonthKey
  memoirs: ReadonlyArray<Memoir>
  /** Add the small "Made with Memoir" line at the end, as the single exports do when it is switched on. */
  includeStamp?: boolean
  onClose: () => void
}

type BookAction = 'web' | 'print'

function friendlyBookError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message === 'print-preview-blocked') {
    return 'Your browser blocked the print window. Allow pop-ups for this site and try again.'
  }
  if (message === MONTH_BOOK_EMPTY) {
    return 'There are no memoirs for this book.'
  }
  if (message === MONTH_BOOK_TOO_LARGE) {
    return 'There are too many photos for one file on this device. Your memoirs are safe.'
  }
  if (message === 'native-export-file-too-large') {
    return friendlyBookError(new Error(MONTH_BOOK_TOO_LARGE))
  }
  if (message.startsWith('native-export-')) {
    return 'The share sheet could not open. Your memoirs are safe. Please try again.'
  }
  return 'That could not be saved. Your memoirs are safe. Please try again.'
}

type BookOptionProps = {
  title: string
  description: string
  busyTitle: string
  active: boolean
  disabled: boolean
  buttonRef?: Ref<HTMLButtonElement>
  onClick: () => void
}

function BookOption({ title, description, busyTitle, active, disabled, buttonRef, onClick }: BookOptionProps) {
  return (
    <li>
      <button ref={buttonRef} type="button" className="share-option" onClick={onClick} disabled={disabled}>
        <span className="share-option-copy">
          <strong>{active ? busyTitle : title}</strong>
          <span className="hint">{description}</span>
        </span>
        {active ? <span className="share-spinner" aria-hidden="true" /> : null}
      </button>
    </li>
  )
}

export function MonthBookDialog({ month, memoirs, includeStamp, onClose }: MonthBookDialogProps) {
  const book = useMemo(() => monthBook(memoirs, month), [memoirs, month])
  return <BookDialog book={book} includeStamp={includeStamp} onClose={onClose} />
}

/** Saves or prints the book of a month, a trip, a person, a place or a year. */
export function BookDialog({ book, includeStamp = false, onClose }: { book: BookSpec; includeStamp?: boolean; onClose: () => void }) {
  const idPrefix = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const webRef = useRef<HTMLButtonElement>(null)
  const printRef = useRef<HTMLButtonElement>(null)
  const lastActionRef = useRef<BookAction | null>(null)
  const [busyAction, setBusyAction] = useState<BookAction | null>(null)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const nativeMobile = isNativeMobile()

  const heading = book.title
  const selected = book.memoirs
  const dayCount = useMemo(() => countDays(selected), [selected])
  const busy = busyAction !== null

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (!dialog.open) dialog.showModal()
    closeRef.current?.focus()
    return () => {
      abortRef.current?.abort()
      if (dialog.open) dialog.close()
    }
  }, [])

  // The option that was pressed is disabled while work runs, so focus moves to Cancel and then back.
  useEffect(() => {
    if (busyAction) {
      lastActionRef.current = busyAction
      cancelRef.current?.focus()
      return
    }
    const last = lastActionRef.current
    lastActionRef.current = null
    if (last) (last === 'web' ? webRef : printRef).current?.focus()
  }, [busyAction])

  function cancelWork() {
    abortRef.current?.abort()
  }

  function closeDialog() {
    cancelWork()
    onClose()
  }

  async function run(action: BookAction, work: (options: { signal: AbortSignal; onProgress: (done: number, total: number) => void }) => Promise<string>) {
    const controller = new AbortController()
    abortRef.current = controller
    setBusyAction(action)
    setProgress({ done: 0, total: selected.length })
    setMessage('')
    setIsError(false)
    try {
      const done = await work({
        signal: controller.signal,
        onProgress: (finished, total) => setProgress({ done: finished, total }),
      })
      if (!controller.signal.aborted) setMessage(done)
    } catch (error) {
      if (isMonthBookCancelled(error) || controller.signal.aborted) {
        setMessage('Cancelled.')
      } else {
        setIsError(true)
        setMessage(friendlyBookError(error))
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      setBusyAction(null)
    }
  }

  function saveWebPage() {
    void run('web', async (options) => {
      await exportBookHtml(book, { ...options, includeStamp })
      return nativeMobile ? SHARE_SHEET_FILE_NOTE : 'Web page saved.'
    })
  }

  function printBook() {
    // The window has to open inside this click, so the call starts here and builds the page after.
    void run('print', async (options) => {
      const opened = await openBookPrintPreview(book, { ...options, includeStamp })
      if (!opened) throw new Error('print-preview-blocked')
      return nativeMobile ? SHARE_SHEET_FILE_NOTE : 'Print dialog opened.'
    })
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog share-dialog year-day-dialog month-book-dialog"
      aria-labelledby={`${idPrefix}-title`}
      aria-describedby={`${idPrefix}-description`}
      onKeyDown={(event) => { keepTabInside(event.nativeEvent, event.currentTarget) }}
      onCancel={(event) => {
        // Escape stops the work first, then closes.
        event.preventDefault()
        if (busy) cancelWork()
        else onClose()
      }}
      onClose={(event) => {
        // A close that was followed by showModal again (Strict Mode replays effects) is not a close.
        if (!event.currentTarget.open) onClose()
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || busy) return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) {
          onClose()
        }
      }}
    >
      <button ref={closeRef} type="button" className="icon-btn dialog-close" onClick={closeDialog} aria-label="Close">
        <XIcon aria-hidden="true" />
      </button>
      <header className="dialog-header">
        <h2 id={`${idPrefix}-title`} className="dialog-title">{heading}</h2>
        <p id={`${idPrefix}-description`} className="share-dialog-description">{describeBookDays(dayCount)}</p>
      </header>

      <div className="share-options">
        <section className="share-group" aria-label="Book">
          <ul>
            <BookOption
              title="Save web page"
              description="Opens in any browser"
              busyTitle={`Making your book… ${progress.done} of ${progress.total}`}
              active={busyAction === 'web'}
              disabled={busy}
              buttonRef={webRef}
              onClick={saveWebPage}
            />
            <BookOption
              title={nativeMobile ? 'Save printable page' : 'Print or save as PDF'}
              description={nativeMobile ? 'Send to Files or a printer app' : 'One day per page'}
              busyTitle={`Making your book… ${progress.done} of ${progress.total}`}
              active={busyAction === 'print'}
              disabled={busy}
              buttonRef={printRef}
              onClick={printBook}
            />
          </ul>
        </section>
      </div>

      {busy ? (
        <footer className="dialog-footer share-dialog-footer">
          <button ref={cancelRef} type="button" className="btn btn-secondary btn-sm" onClick={cancelWork}>Cancel</button>
        </footer>
      ) : null}

      <p
        className={isError ? 'share-message is-error' : 'share-message'}
        role="status"
        aria-live="polite"
      >
        {busy ? 'Making your book…' : message}
      </p>
    </dialog>
  )
}
