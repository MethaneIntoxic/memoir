import { useEffect, useRef, useState, type FormEvent } from 'react'
import { WRONG_BACKUP_PASSWORD } from '../backup-flow.ts'
import { XIcon } from './icons.tsx'

type UnlockBackupDialogProps = {
  /** True after a password that did not open the backup. */
  retry: boolean
  onSubmit: (password: string) => void
  onCancel: () => void
}

/** Asks for the password of a protected backup. The password lives here only until it is submitted. */
export function UnlockBackupDialog({ retry, onSubmit, onCancel }: UnlockBackupDialogProps) {
  const [password, setPassword] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const cancel = useRef(onCancel)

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
    if (!password) return
    const entered = password
    setPassword('')
    onSubmit(entered)
  }

  return (
    <div className="dialog-backdrop">
      <form className="dialog confirm-dialog unlock-dialog" role="dialog" aria-modal="true" aria-labelledby="unlock-dialog-title" onSubmit={submit}>
        <button type="button" className="icon-btn dialog-close" onClick={onCancel} aria-label="Cancel">
          <XIcon aria-hidden="true" />
        </button>
        <header className="dialog-header">
          <h2 id="unlock-dialog-title" className="dialog-title">Open this backup</h2>
        </header>
        <label className="field">
          <span className="field-label">Password</span>
          <input
            ref={field}
            className="input"
            type="password"
            autoComplete="current-password"
            spellCheck={false}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            aria-invalid={retry || undefined}
            aria-describedby={retry ? 'unlock-dialog-error' : undefined}
          />
        </label>
        {retry ? <p id="unlock-dialog-error" className="field-error" role="alert">{WRONG_BACKUP_PASSWORD}</p> : null}
        <footer className="dialog-footer">
          <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!password}>Open backup</button>
        </footer>
      </form>
    </div>
  )
}
