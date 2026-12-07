import { useId } from 'react'
import { feelingLabel, feelings } from '../feeling.ts'
import type { Feeling } from '../types.ts'

type FeelingPickerProps = {
  feeling: Feeling | undefined
  /** Called with the tapped word. Tapping the chosen word again asks to clear it. */
  onChange: (feeling: Feeling | null) => void
}

/** "How did this day feel?" with the five words as toggle buttons. Black and white only. */
export function FeelingPicker({ feeling, onChange }: FeelingPickerProps) {
  const labelId = useId()
  return (
    <div className="feeling-picker">
      <span className="label" id={labelId}>How did this day feel?</span>
      <div className="feeling-options" role="group" aria-labelledby={labelId}>
        {feelings.map((word) => (
          <button
            key={word}
            type="button"
            className="feeling-btn"
            aria-pressed={feeling === word}
            onClick={() => onChange(feeling === word ? null : word)}
          >
            {feelingLabel(word)}
          </button>
        ))}
      </div>
    </div>
  )
}
