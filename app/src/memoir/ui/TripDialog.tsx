import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react'
import { parseTrip } from '../../../../packages/memoir-core/index.mjs'
import { isSealed } from '../capsule.ts'
import { selectCollection, tripOf, type TripChange } from '../collection.ts'
import { formatFullDay, memoirDay } from '../day-date.ts'
import { MAX_NAME_LENGTH, nameKey } from '../people-places.ts'
import type { Memoir } from '../types.ts'
import { XIcon } from './icons.tsx'
import { keepTabInside } from './modal-focus.ts'

type TripDialogProps = {
  memoirs: Memoir[]
  today: string
  /** The trip to change, or null for a new one. */
  trip: string | null
  onSave: (change: TripChange) => Promise<boolean>
  onClose: () => void
}

/** A trip is a name and its days: pick the first and the last, then leave out any that were not part of it. */
export function TripDialog({ memoirs, today, trip, onSave, onClose }: TripDialogProps) {
  const [on] = useState(() => (trip === null ? [] : selectCollection(memoirs, { kind: 'trip', name: trip }, today)))
  const [name, setName] = useState(trip ?? '')
  const [from, setFrom] = useState(() => (on[0] ? memoirDay(on[0]) : ''))
  const [to, setTo] = useState(() => (on.length ? memoirDay(on[on.length - 1]!) : ''))
  // What the person ticked or unticked themselves.
  const [picked, setPicked] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [saving, setSaving] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const nameRef = useRef<HTMLInputElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    nameRef.current?.focus()
    return () => { if (dialog?.open) dialog.close() }
  }, [])

  const days = useMemo(() => {
    if (!from || !to) return []
    const [first, last] = from <= to ? [from, to] : [to, from]
    return memoirs
      .filter((memoir) => !isSealed(memoir, today) && memoirDay(memoir) >= first && memoirDay(memoir) <= last)
      .sort((a, b) => (memoirDay(a) < memoirDay(b) ? -1 : 1))
  }, [memoirs, today, from, to])

  const startedOn = on.length ? [memoirDay(on[0]!), memoirDay(on[on.length - 1]!)] as const : null
  const isOn = (memoir: Memoir): boolean => {
    const chosen = picked.get(memoir.id)
    if (chosen !== undefined) return chosen
    const now = tripOf(memoir, today)
    if (trip !== null && nameKey(now) === nameKey(trip)) return true
    const day = memoirDay(memoir)
    // A day that was inside this trip and not on it was left out on purpose; one on another trip is not taken from it.
    return now === '' && !(startedOn && day >= startedOn[0] && day <= startedOn[1])
  }
  const chosen = days.filter(isOn)
  const cleanName = parseTrip(name)

  async function save(change: TripChange) {
    setSaving(true)
    const saved = await onSave(change)
    setSaving(false)
    if (saved) onClose()
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (cleanName && chosen.length && !saving) void save({ from: trip, name: cleanName, memoirIds: new Set(chosen.map(({ id }) => id)) })
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog confirm-dialog seal-dialog trip-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
      onKeyDown={(event) => { keepTabInside(event.nativeEvent, event.currentTarget) }}
    >
      <form onSubmit={submit}>
        <button type="button" className="icon-btn dialog-close" onClick={onClose} aria-label="Cancel"><XIcon aria-hidden="true" /></button>
        <header className="dialog-header"><h2 id={titleId} className="dialog-title">{trip === null ? 'New trip' : 'Change trip'}</h2></header>
        <label className="field">
          <span className="field-label">Name</span>
          <input ref={nameRef} className="input" type="text" autoComplete="off" maxLength={MAX_NAME_LENGTH} value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <div className="trip-range">
          <label className="field">
            <span className="field-label">First day</span>
            <input className="input" type="date" value={from} onChange={(event) => { setFrom(event.target.value); if (!to) setTo(event.target.value) }} />
          </label>
          <label className="field">
            <span className="field-label">Last day</span>
            <input className="input" type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </label>
        </div>
        {from && to ? (
          <fieldset className="trip-days">
            <legend className="field-label">{chosen.length} of {days.length} {days.length === 1 ? 'day' : 'days'}</legend>
            {days.length ? (
              <ul role="list">
                {days.map((memoir) => (
                  <li key={memoir.id}>
                    <label>
                      <input type="checkbox" checked={isOn(memoir)} onChange={(event) => setPicked((now) => new Map(now).set(memoir.id, event.target.checked))} />
                      <span>{formatFullDay(memoirDay(memoir))}</span>
                      <span>{memoir.title}</span>
                    </label>
                  </li>
                ))}
              </ul>
            ) : <p className="hint">You have no memoirs from these days.</p>}
          </fieldset>
        ) : null}
        <footer className="dialog-footer">
          {trip !== null ? (
            <button type="button" className="btn btn-quiet" disabled={saving}
              onClick={() => { if (window.confirm(`End the trip “${trip}”? Its days stay in your library.`)) void save({ from: trip, name: null, memoirIds: new Set() }) }}>
              End trip
            </button>
          ) : null}
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!cleanName || !chosen.length || saving}>Save trip</button>
        </footer>
      </form>
    </dialog>
  )
}
