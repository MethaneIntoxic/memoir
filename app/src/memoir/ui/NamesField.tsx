import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { isComposingKey, isNamedKey } from '../keys.ts'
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
  const noteId = useId()
  const inputRef = useRef<HTMLInputElement>(null)
  const removeButtons = useRef(new Map<string, HTMLButtonElement>())
  // Where focus goes once a removed name's row is gone: a name's Remove button, or the input (null).
  const focusAfterRemove = useRef<{ name: string | null } | null>(null)
  const [text, setText] = useState('')
  const [repeat, setRepeat] = useState('')
  const full = names.length >= MAX_NAME_COUNT
  const typed = text.replace(/\s+/g, ' ').trim()
  // The "already here" note only stands while that name is still on the list.
  const repeatShown = repeat !== '' && names.some((have) => nameKey(have) === nameKey(repeat))
  const note = repeatShown ? `${repeat} is already here.` : full ? "That's the most for one day." : ''

  useEffect(() => {
    const target = focusAfterRemove.current
    if (!target) return
    focusAfterRemove.current = null
    const button = target.name === null ? null : removeButtons.current.get(target.name)
    ;(button ?? inputRef.current)?.focus()
  })

  function add() {
    if (!typed || full) return
    const same = names.find((have) => nameKey(have) === nameKey(typed))
    if (same !== undefined) {
      setRepeat(same)
      return
    }
    onAdd(typed)
    setText('')
    setRepeat('')
  }

  function remove(name: string, index: number) {
    focusAfterRemove.current = { name: names[index + 1] ?? names[index - 1] ?? null }
    onRemove(name)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter that confirms an IME choice is not an Add.
    if (!isNamedKey(event.nativeEvent, 'Enter') || isComposingKey(event.nativeEvent)) return
    event.preventDefault()
    add()
  }

  const offered = suggestions.filter((name) => !names.some((have) => nameKey(have) === nameKey(name)))

  return (
    <div className="field names-field">
      <label className="label" htmlFor={inputId}>{label}</label>
      <div className="names-add">
        <input
          ref={inputRef}
          className="input"
          id={inputId}
          type="text"
          value={text}
          maxLength={MAX_NAME_LENGTH * 4}
          list={offered.length > 0 ? listId : undefined}
          autoComplete="off"
          aria-describedby={note ? noteId : undefined}
          onChange={(event) => { setText(event.target.value); setRepeat('') }}
          onKeyDown={onKeyDown}
        />
        <button type="button" className="btn btn-secondary btn-sm" disabled={!typed} onClick={add}>Add</button>
        {offered.length > 0 ? (
          <datalist id={listId}>
            {offered.map((name) => <option key={name} value={name} />)}
          </datalist>
        ) : null}
      </div>
      {note ? <p className="hint" id={noteId} role="status">{note}</p> : null}
      {names.length > 0 ? (
        <ul className="names-list" role="list" aria-label={`${label} on this day`}>
          {names.map((name, index) => (
            <li key={name}>
              <span className="names-name">{name}</span>
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                aria-label={`Remove ${name}`}
                ref={(node) => {
                  if (node) removeButtons.current.set(name, node)
                  else removeButtons.current.delete(name)
                }}
                onClick={() => remove(name, index)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
