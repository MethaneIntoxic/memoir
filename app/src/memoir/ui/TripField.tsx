import { useId, useState } from 'react'
import { parseTrip } from '../../../../packages/memoir-core/index.mjs'
import { MAX_NAME_LENGTH } from '../people-places.ts'

/** The trip a day belongs to. The trips there already are are offered while typing. */
export function TripField({ trip, suggestions, onChange }: { trip: string | undefined; suggestions: readonly string[]; onChange: (name: string) => void }) {
  const listId = useId()
  const [text, setText] = useState(trip ?? '')
  // What was typed stays as typed ("Japan " on the way to "Japan 2026"), until the memoir says something else (an undo).
  const shown = parseTrip(text) === (trip ?? null) ? text : trip ?? ''
  return (
    <label className="field">
      <span className="label">Trip</span>
      <input className="input" type="text" autoComplete="off" maxLength={MAX_NAME_LENGTH} value={shown} list={suggestions.length ? listId : undefined}
        onChange={(event) => { setText(event.target.value); onChange(event.target.value) }} />
      {suggestions.length ? <datalist id={listId}>{suggestions.map((name) => <option key={name} value={name} />)}</datalist> : null}
    </label>
  )
}
