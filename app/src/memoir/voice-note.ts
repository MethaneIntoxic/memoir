import { MAX_VOICE_DATA_URL_LENGTH, MAX_VOICE_SECONDS, todayDay } from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import type { Memoir, MemoirVoiceNote } from './types.ts'

/**
 * The recorder of a voice note, with nothing of React or the page in it: the microphone, the recorder and the
 * clocks are handed in, so a test can stand in for each. Nothing here talks to a network.
 */

export const VOICE_BITS_PER_SECOND = 32_000

/**
 * What to ask `MediaRecorder` for, best first. AAC in MP4 plays in every browser and on every phone, so a
 * memoir moved to another device keeps its voice; Opus is what the browsers that cannot write it offer.
 */
const RECORDER_TYPES = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm', 'audio/mp4']

export function pickRecorderType(isSupported: ((type: string) => boolean) | undefined): string | undefined {
  return isSupported ? RECORDER_TYPES.find((type) => isSupported(type)) : undefined
}

/**
 * The type written into the data URL: no `;codecs=` (the stored form has no parameters), and always `audio/`,
 * since some recorders call a sound-only file `video/webm` or `video/mp4`.
 */
export function storedAudioType(recorderType: string): string {
  const [major, minor] = recorderType.split(';')[0].trim().toLowerCase().split('/')
  return (major === 'audio' || major === 'video') && minor && /^[a-z0-9.+-]+$/.test(minor) ? `audio/${minor}` : 'audio/webm'
}

export function audioDataUrl(type: string, bytes: Uint8Array): string {
  const pieces: string[] = []
  // A multiple of three bytes per piece means no padding before the last one.
  const step = 3 * 8192
  for (let start = 0; start < bytes.length; start += step) {
    pieces.push(btoa(String.fromCharCode(...bytes.subarray(start, start + step))))
  }
  return `data:${storedAudioType(type)};base64,${pieces.join('')}`
}

/** "0:07", "3:00". */
export function formatSeconds(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

export function recordedSeconds(elapsedMs: number): number {
  return Math.min(MAX_VOICE_SECONDS, Math.max(1, Math.round(elapsedMs / 1000)))
}

/** The note a screen may show: none for a memoir that is still sealed. */
export function voiceNoteOf(memoir: Pick<Memoir, 'voiceNote' | 'sealedUntil'>, today: string = todayDay()): MemoirVoiceNote | null {
  return isSealed(memoir, today) ? null : memoir.voiceNote ?? null
}

export type RecordingFailure = 'unsupported' | 'denied' | 'no-microphone' | 'failed' | 'too-long' | 'empty'

export const FAILURE_SENTENCES: Record<RecordingFailure, string> = {
  unsupported: "This browser can't record sound.",
  denied: "Memoir isn't allowed to use the microphone.",
  'no-microphone': 'No microphone was found.',
  failed: "Recording didn't work. Try again.",
  'too-long': 'That recording is too large to keep.',
  empty: 'Nothing was recorded.',
}

export function failureOf(error: unknown): RecordingFailure {
  const name = typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'denied'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'no-microphone'
  return 'failed'
}

export type RecorderEnvironment = {
  /** Absent where the browser has no microphone access or no `MediaRecorder`. */
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>
  Recorder?: typeof MediaRecorder
  /** A clock for durations. */
  now: () => number
  /** When the note was made, as an ISO string. */
  stamp: () => string
  setTimeout: (run: () => void, ms: number) => unknown
  clearTimeout: (timer: unknown) => void
}

export type RecorderHandlers = {
  onRecording: (startedAt: number) => void
  /** The end of a session: a note, a reason there is none, or neither when it was stopped before it began. */
  onEnd: (result: { note: MemoirVoiceNote } | { failure: RecordingFailure } | null) => void
}

export type RecorderSession = {
  /** Ends the session, keeping what was recorded. The microphone is off when this returns. */
  stop: () => void
}

export function browserRecorderEnvironment(): RecorderEnvironment {
  const devices = typeof navigator === 'undefined' ? undefined : navigator.mediaDevices
  return {
    getUserMedia: typeof devices?.getUserMedia === 'function' ? (constraints) => devices.getUserMedia(constraints) : undefined,
    Recorder: typeof MediaRecorder === 'undefined' ? undefined : MediaRecorder,
    now: () => performance.now(),
    stamp: () => new Date().toISOString(),
    setTimeout: (run, ms) => window.setTimeout(run, ms),
    clearTimeout: (timer) => window.clearTimeout(timer as number),
  }
}

export function startRecording(env: RecorderEnvironment, handlers: RecorderHandlers): RecorderSession {
  let stream: MediaStream | null = null
  let recorder: MediaRecorder | null = null
  let timer: unknown
  let startedAt = 0
  let stoppedAt: number | null = null
  let cancelled = false
  let ended = false

  const release = () => {
    if (timer !== undefined) env.clearTimeout(timer)
    timer = undefined
    for (const track of stream?.getTracks() ?? []) track.stop()
    stream = null
  }
  const end: RecorderHandlers['onEnd'] = (result) => {
    if (ended) return
    ended = true
    release()
    handlers.onEnd(result)
  }

  const stop = () => {
    if (ended || stoppedAt !== null) return
    if (!recorder) {
      // Still waiting for the answer about the microphone.
      cancelled = true
      end(null)
      return
    }
    stoppedAt = env.now()
    try {
      // A recorder whose track ended has stopped by itself and says so through `onstop`.
      if (recorder.state !== 'inactive') recorder.stop()
      release()
    } catch {
      end({ failure: 'failed' })
    }
  }

  const { getUserMedia, Recorder } = env
  if (!getUserMedia || !Recorder) {
    end({ failure: 'unsupported' })
    return { stop }
  }

  void (async () => {
    try {
      const granted = await getUserMedia({ audio: true })
      if (cancelled) {
        for (const track of granted.getTracks()) track.stop()
        return
      }
      stream = granted
      const type = pickRecorderType(Recorder.isTypeSupported?.bind(Recorder))
      const made = new Recorder(granted, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: VOICE_BITS_PER_SECOND })
      const chunks: Blob[] = []
      made.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data)
      }
      made.onerror = () => end({ failure: 'failed' })
      made.onstop = () => {
        const seconds = recordedSeconds((stoppedAt ?? env.now()) - startedAt)
        const recordedAs = made.mimeType || chunks[0]?.type || type || ''
        release()
        void new Blob(chunks).arrayBuffer().then((buffer) => {
          if (buffer.byteLength === 0) return end({ failure: 'empty' })
          const dataUrl = audioDataUrl(recordedAs, new Uint8Array(buffer))
          // The reader of stored memoirs would drop a longer one without a word, so say so now.
          if (dataUrl.length > MAX_VOICE_DATA_URL_LENGTH) return end({ failure: 'too-long' })
          end({ note: { dataUrl, seconds, recordedAt: env.stamp() } })
        }).catch(() => end({ failure: 'failed' }))
      }
      // In pieces, so that a recording cut short still has its beginning.
      made.start(1000)
      recorder = made
      startedAt = env.now()
      timer = env.setTimeout(stop, MAX_VOICE_SECONDS * 1000)
      handlers.onRecording(startedAt)
    } catch (error) {
      end({ failure: failureOf(error) })
    }
  })()

  return { stop }
}
