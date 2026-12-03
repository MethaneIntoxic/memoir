import { useEffect, useRef } from 'react'
import { describeClearArchive } from '../backup-flow.ts'
import { XIcon } from './icons.tsx'

type ConfirmClearDialogProps = {
  memoirCount: number
  damagedCount: number
  archiveCountUnknown: boolean
  isDeleting: boolean
  onCancel: () => void
  onConfirm: () => void
}

export function ConfirmClearDialog({ memoirCount, damagedCount, archiveCountUnknown, isDeleting, onCancel, onConfirm }: ConfirmClearDialogProps) {
  const cancelButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    cancelButton.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onCancel])

  return (
    <div className="dialog-backdrop">
      <section className="dialog confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="clear-dialog-title" aria-describedby="clear-dialog-description">
        <button type="button" className="icon-btn dialog-close" onClick={onCancel} aria-label="Cancel">
          <XIcon aria-hidden="true" />
        </button>
        <header className="dialog-header">
          <h2 id="clear-dialog-title" className="dialog-title">Delete all memoirs?</h2>
        </header>
        <p id="clear-dialog-description" className="dialog-body">
          {describeClearArchive(memoirCount, damagedCount, archiveCountUnknown)} Files you&apos;ve exported aren&apos;t affected. This can&apos;t be undone.
        </p>
        <footer className="dialog-footer">
          <button ref={cancelButton} type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn btn-danger-solid" onClick={onConfirm} disabled={isDeleting}>Delete all</button>
        </footer>
      </section>
    </div>
  )
}
