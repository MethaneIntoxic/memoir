import { useId, useState, type KeyboardEvent } from 'react'
import { MAX_NAME_COUNT, MAX_NAME_LENGTH, nameKey } from '../people-places.ts'

type NamesFieldProps = {
  /** "People" or "Places". */
  label: string
  /** The names on this day. */
  names: readonly string[]
  /** Names already used in the library, offered while typing. */
  suggestions: readonly string[]
  onAdd: (name: string) => void
  onRemove: (name: string) => void
}

/** A field for names: type one and press Add (or Enter). The names so far are a plain list, each with a Remove button. */
export function NamesField({ label, names, suggestions, onAdd, onRemove }: NamesFieldProps) {
  const inputId = useId()
  const listId = useId()
  const [text, setText] = useState('')
  const full = names.length >= MAX_NAME_COUNT
  const typed = text.replace(/\s+/g, ' ').trim()
  const canAdd = typed !== '' && !full

  function add() {
    if (!canAdd) return
    onAdd(typed)
    setText('')
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter that confirms an IME choice is not an Add.
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    add()
  }

  const offered = suggestions.filter((name) => !names.some((have) => nameKey(have) === nameKey(name)))

  return (
    <div className="field names-field">
      <label className="label" htmlFor={inputId}>{label}</label>
      <div className="names-add">
        <input
          className="input"
          id={inputId}
          type="text"
          value={text}
          maxLength={MAX_NAME_LENGTH}
          list={offered.length > 0 ? listId : undefined}
          autoComplete="off"
          disabled={full}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <button type="button" className="btn btn-secondary btn-sm" disabled={!canAdd} onClick={add}>Add</button>
        {offered.length > 0 ? (
          <datalist id={listId}>
            {offered.map((name) => <option key={name} value={name} />)}
          </datalist>
        ) : null}
      </div>
      {names.length > 0 ? (
        <ul className="names-list" role="list" aria-label={label}>
          {names.map((name) => (
            <li key={name}>
              <span className="names-name">{name}</span>
              <button type="button" className="btn btn-quiet btn-sm" aria-label={`Remove ${name}`} onClick={() => onRemove(name)}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
