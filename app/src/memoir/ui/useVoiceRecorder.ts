import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { MemoirVoiceNote } from '../types.ts'
import { browserRecorderEnvironment, startRecording, type RecorderSession, type RecordingFailure } from '../voice-note.ts'

export type VoiceRecorderPhase = 'idle' | 'asking' | 'recording' | 'saving'

/**
 * One recording at a time. The microphone is off again on Stop, on an error, when the screen is left and when
 * the page is hidden; what had been recorded by then is still handed to `onNote`.
 */
export function useVoiceRecorder(onNote: (note: MemoirVoiceNote) => void) {
  const [phase, setPhase] = useState<VoiceRecorderPhase>('idle')
  const [failure, setFailure] = useState<RecordingFailure | null>(null)
  const [seconds, setSeconds] = useState(0)
  const [startedAt, setStartedAt] = useState(0)
  const session = useRef<RecorderSession | null>(null)
  // The latest callback, for a recording that ends after this screen is gone.
  const keep = useRef(onNote)
  useLayoutEffect(() => { keep.current = onNote })

  const stop = useCallback(() => {
    setPhase((current) => (current === 'recording' ? 'saving' : current))
    session.current?.stop()
  }, [])

  const start = useCallback(() => {
    if (session.current) return
    setFailure(null)
    setSeconds(0)
    setPhase('asking')
    let over = false
    const next = startRecording(browserRecorderEnvironment(), {
      onRecording: (at) => {
        setStartedAt(at)
        setPhase('recording')
      },
      onEnd: (result) => {
        over = true
        session.current = null
        setPhase('idle')
        if (result && 'failure' in result) setFailure(result.failure)
        else if (result) keep.current(result.note)
      },
    })
    // A browser that cannot record says so before `startRecording` returns.
    if (!over) session.current = next
  }, [])

  useEffect(() => {
    if (phase !== 'recording') return
    const tick = window.setInterval(() => setSeconds((performance.now() - startedAt) / 1000), 250)
    return () => window.clearInterval(tick)
  }, [phase, startedAt])

  useEffect(() => {
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      session.current?.stop()
    }
  }, [stop])

  return { phase, failure, seconds, start, stop }
}
