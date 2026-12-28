import { useEffect, useId, useRef, useState } from 'react'
import type { MemoirVoiceNote } from '../types.ts'
import { FAILURE_SENTENCES, formatSeconds } from '../voice-note.ts'
import { useVoiceRecorder } from './useVoiceRecorder.ts'

/** The Editor's voice note: record it, hear it, record it again or remove it. */
export function VoiceNoteField({ note, onChange }: { note: MemoirVoiceNote | undefined; onChange: (note: MemoirVoiceNote | null) => void }) {
  const labelId = useId()
  const [said, setSaid] = useState('')
  const { phase, failure, seconds, start, stop } = useVoiceRecorder((recorded) => {
    setSaid('Voice note recorded')
    onChange(recorded)
  })
  const root = useRef<HTMLDivElement | null>(null)
  const main = useRef<HTMLButtonElement | null>(null)
  // Set when the person pressed something here: the button they pressed may be replaced by the next one.
  const follow = useRef(false)

  useEffect(() => {
    if (!follow.current) return
    const active = document.activeElement
    // Someone who has moved on (a recording that stopped by itself) is left where they are.
    if (active && active !== document.body && !root.current?.contains(active)) {
      follow.current = false
      return
    }
    main.current?.focus()
    if (phase === 'idle') follow.current = false
  }, [phase, note])

  function record() {
    follow.current = true
    setSaid('')
    start()
  }

  function remove() {
    follow.current = true
    setSaid('Voice note removed')
    onChange(null)
  }

  const busy = phase !== 'idle'
  const announcement = phase === 'recording' ? 'Recording' : failure ? FAILURE_SENTENCES[failure] : busy ? '' : said

  return (
    <div className="field voice-note" ref={root} role="group" aria-labelledby={labelId}>
      <span className="label" id={labelId}>Voice note</span>
      {note && !busy ? (
        <>
          <p className="voice-note-length">{formatSeconds(note.seconds)}</p>
          <audio controls preload="metadata" src={note.dataUrl} aria-label="Voice note" />
        </>
      ) : null}
      <div className="voice-note-actions">
        {phase === 'recording' || phase === 'saving' ? (
          <>
            <span className="voice-note-length">{formatSeconds(seconds)}</span>
            <button type="button" className="btn btn-secondary btn-sm" ref={main} onClick={() => { follow.current = true; stop() }}>Stop</button>
          </>
        ) : (
          // Kept in place while the browser asks, so focus has somewhere to come back to.
          <button type="button" className="btn btn-secondary btn-sm" ref={main} onClick={record} aria-disabled={busy}>
            {note ? 'Record again' : 'Record'}
          </button>
        )}
        {note && !busy ? <button type="button" className="btn btn-quiet btn-sm" onClick={remove}>Remove</button> : null}
      </div>
      {failure && !busy ? <p className="field-error">{FAILURE_SENTENCES[failure]}</p> : null}
      <span className="sr-only" role="status">{announcement}</span>
    </div>
  )
}
