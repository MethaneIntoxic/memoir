import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { describeSealProblem, tomorrowDay } from '../capsule.ts'
import { XIcon } from './icons.tsx'

type SealDialogProps = {
  /** The device's local day. The earliest day to choose is the day after. */
  today: string
  onSeal: (day: string) => void
  onCancel: () => void
}

/** Asks for the day a memoir stays sealed until. */
export function SealDialog({ today, onSeal, onCancel }: SealDialogProps) {
  const [day, setDay] = useState('')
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
    field.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') cancel.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!day || describeSealProblem(day, today)) return
    onSeal(day)
  }

  return (
    <div className="dialog-backdrop">
      <form className="dialog confirm-dialog seal-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={warningId} onSubmit={submit}>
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
        <p id={warningId} className="dialog-body">You won&apos;t be able to read it until then.</p>
        <footer className="dialog-footer">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!day || problem !== null}>Seal</button>
        </footer>
      </form>
    </div>
  )
}
