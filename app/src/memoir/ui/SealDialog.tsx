import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { describeSealProblem, tomorrowDay } from '../capsule.ts'
import { XIcon } from './icons.tsx'
import { keepTabInside } from './modal-focus.ts'

type SealDialogProps = {
  /** The device's local day. The earliest day to choose is the day after. */
  today: string
  /** Sealing saves the whole memoir, so unsaved changes go with it. The one warning line says so. */
  hasUnsavedChanges?: boolean
  onSeal: (day: string) => void
  onCancel: () => void
}

/** Asks for the day a memoir stays sealed until. A native modal dialog: focus stays inside and the page behind is inert. */
export function SealDialog({ today, hasUnsavedChanges = false, onSeal, onCancel }: SealDialogProps) {
  const [day, setDay] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const cancel = useRef(onCancel)
  const titleId = useId()
  const warningId = useId()
  const errorId = useId()
  const problem = day ? describeSealProblem(day, today) : null

  useEffect(() => {
    cancel.current = onCancel
  })

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    field.current?.focus()
    return () => {
      if (dialog?.open) dialog.close()
    }
  }, [])

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!day || describeSealProblem(day, today)) return
    onSeal(day)
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog confirm-dialog seal-dialog"
      aria-labelledby={titleId}
      aria-describedby={warningId}
      onCancel={(event) => {
        event.preventDefault()
        cancel.current()
      }}
      onKeyDown={(event) => { keepTabInside(event.nativeEvent, event.currentTarget) }}
    >
      <form onSubmit={submit}>
        <button type="button" className="icon-btn dialog-close" onClick={onCancel} aria-label="Cancel">
          <XIcon aria-hidden="true" />
        </button>
        <header className="dialog-header">
          <h2 id={titleId} className="dialog-title">Seal until a date</h2>
        </header>
        <label className="field">
          <span className="field-label">Open on</span>
          <input
            ref={field}
            className="input"
            type="date"
            min={tomorrowDay(today)}
            value={day}
            onChange={(event) => setDay(event.target.value)}
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? errorId : undefined}
          />
        </label>
        {problem ? <p id={errorId} className="field-error" role="alert">{problem}</p> : null}
        <p id={warningId} className="dialog-body">
          {hasUnsavedChanges
            ? "Your changes will be saved, and you won't be able to read it until then."
            : "You won't be able to read it until then."}
        </p>
        <footer className="dialog-footer">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!day || problem !== null}>Seal</button>
        </footer>
      </form>
    </dialog>
  )
}
