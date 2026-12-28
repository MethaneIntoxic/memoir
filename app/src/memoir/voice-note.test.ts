import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  buildPortableMemoirArchive,
  MAX_VOICE_DATA_URL_LENGTH,
  parsePortableMemoirArchive,
  renderMemoirHtml,
} from '../../../packages/memoir-core/index.mjs'
import { estimateArchiveBytes, estimateNewAssetBytes } from './save-problem.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir, MemoirVoiceNote } from './types.ts'
import { parseMemoir } from './validation.ts'
import {
  audioDataUrl,
  failureOf,
  formatSeconds,
  pickRecorderType,
  recordedSeconds,
  startRecording,
  storedAudioType,
  VOICE_BITS_PER_SECOND,
  voiceNoteOf,
  type RecorderEnvironment,
  type RecorderHandlers,
} from './voice-note.ts'

const NOTE: MemoirVoiceNote = { dataUrl: 'data:audio/webm;base64,QUJD', seconds: 7, recordedAt: '2026-04-24T18:00:00.000Z' }

test('a memoir keeps a usable voice note, and drops an unusable one while staying a memoir', () => {
  assert.deepEqual(parseMemoir({ ...createSampleMemoir(), voiceNote: NOTE })?.voiceNote, NOTE)
  for (const bad of [
    null,
    'a string',
    { ...NOTE, dataUrl: 'https://example.com/a.webm' },
    { ...NOTE, dataUrl: 'data:video/webm;base64,QUJD' },
    { ...NOTE, dataUrl: 'data:audio/webm;codecs=opus;base64,QUJD' },
    { ...NOTE, dataUrl: `data:audio/webm;base64,${'A'.repeat(MAX_VOICE_DATA_URL_LENGTH)}` },
    { ...NOTE, seconds: 0 },
    { ...NOTE, seconds: 600 },
    { ...NOTE, seconds: '7' },
    { ...NOTE, recordedAt: 'yesterday' },
  ]) {
    const parsed = parseMemoir({ ...createSampleMemoir(), voiceNote: bad })
    assert.ok(parsed, 'the memoir survives')
    assert.equal('voiceNote' in parsed, false, JSON.stringify(bad)?.slice(0, 80))
  }
})

test('recorder types lose their codecs and are always audio', () => {
  assert.equal(storedAudioType('audio/webm;codecs=opus'), 'audio/webm')
  assert.equal(storedAudioType('audio/ogg; codecs=opus'), 'audio/ogg')
  assert.equal(storedAudioType('video/mp4;codecs=mp4a.40.2'), 'audio/mp4')
  assert.equal(storedAudioType(''), 'audio/webm')
  assert.equal(storedAudioType('text/html'), 'audio/webm')
  assert.equal(audioDataUrl('audio/webm;codecs=opus', new Uint8Array([65, 66, 67])), 'data:audio/webm;base64,QUJD')
  // Longer than one piece, so no padding may appear in the middle.
  const bytes = new Uint8Array(3 * 8192 + 5).map((_, index) => index % 251)
  assert.equal(audioDataUrl('audio/mp4', bytes), `data:audio/mp4;base64,${Buffer.from(bytes).toString('base64')}`)
})

test('the recorder prefers what every player can open', () => {
  assert.equal(pickRecorderType(() => true), 'audio/mp4;codecs=mp4a.40.2')
  assert.equal(pickRecorderType((type) => type.includes('opus')), 'audio/webm;codecs=opus')
  assert.equal(pickRecorderType(() => false), undefined)
  assert.equal(pickRecorderType(undefined), undefined)
})

test('lengths and refusals read plainly', () => {
  assert.equal(formatSeconds(0), '0:00')
  assert.equal(formatSeconds(7.9), '0:07')
  assert.equal(formatSeconds(180), '3:00')
  assert.equal(recordedSeconds(100), 1)
  assert.equal(recordedSeconds(999_000), 180)
  assert.equal(failureOf({ name: 'NotAllowedError' }), 'denied')
  assert.equal(failureOf({ name: 'NotFoundError' }), 'no-microphone')
  assert.equal(failureOf(new Error('x')), 'failed')
})

test('a sealed memoir shows no voice note until its day', () => {
  const memoir = { ...createSampleMemoir(), voiceNote: NOTE, sealedUntil: '2027-01-01' }
  assert.equal(voiceNoteOf(memoir, '2026-12-31'), null)
  assert.deepEqual(voiceNoteOf(memoir, '2027-01-01'), NOTE)
  assert.equal(voiceNoteOf(createSampleMemoir(), '2026-12-31'), null)
})

test('the web page carries no voice, and the .memoir file keeps it', () => {
  const memoir = { ...createSampleMemoir(), voiceNote: NOTE }
  memoir.assets = memoir.assets.map((asset) => ({ ...asset, dataUrl: 'data:image/jpeg;base64,QUJD' }))
  const without = { ...memoir } as Memoir
  delete without.voiceNote
  assert.equal(renderMemoirHtml(memoir), renderMemoirHtml(without))
  const file = buildPortableMemoirArchive(memoir)
  assert.deepEqual(parsePortableMemoirArchive(file).memoir.voiceNote, NOTE)
})

test('no output, search or writing request reads the voice note', () => {
  for (const path of [
    'export.ts', 'reel-export.ts', 'day-layout.ts', 'day-details.ts', 'month-book.ts', 'library-search.ts', 'generation.ts',
    'ui/CinemaPlayer.tsx', '../../../packages/memoir-core/html.mjs', '../../../packages/memoir-core/slides.mjs',
  ]) {
    assert.equal(/voiceNote/.test(readFileSync(new URL(path, import.meta.url), 'utf8')), false, path)
  }
})

test('size estimates count the recording, and only when it is new for a save', () => {
  const bare = createSampleMemoir()
  const spoken = { ...bare, voiceNote: NOTE }
  assert.equal(estimateArchiveBytes([spoken]) - estimateArchiveBytes([bare]), NOTE.dataUrl.length)
  assert.equal(estimateNewAssetBytes(spoken, bare), NOTE.dataUrl.length)
  assert.equal(estimateNewAssetBytes(spoken, spoken), 0)
})

// ---------------------------------------------------------------------------------------------------
// The recorder, with a stand-in microphone

function rig(options: { refuse?: string; bytes?: number; mimeType?: string } = {}) {
  const track = { stopped: false, stop() { this.stopped = true } }
  const stream = { getTracks: () => [track] } as unknown as MediaStream
  let clock = 0
  const timers: Array<{ run: () => void; ms: number }> = []
  const made: FakeRecorder[] = []
  class FakeRecorder {
    static isTypeSupported = (type: string) => type === 'audio/webm;codecs=opus'
    state = 'inactive'
    mimeType = options.mimeType ?? 'audio/webm;codecs=opus'
    ondataavailable: ((event: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    onerror: (() => void) | null = null
    settings: MediaRecorderOptions
    constructor(_stream: MediaStream, settings: MediaRecorderOptions) {
      this.settings = settings
      made.push(this)
    }
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob([new Uint8Array(options.bytes ?? 3).fill(65)]) })
        this.onstop?.()
      })
    }
  }
  const env: RecorderEnvironment = {
    getUserMedia: async () => {
      if (options.refuse) throw Object.assign(new Error('no'), { name: options.refuse })
      return stream
    },
    Recorder: FakeRecorder as unknown as typeof MediaRecorder,
    now: () => clock,
    stamp: () => '2026-04-24T18:00:00.000Z',
    setTimeout: (run, ms) => timers.push({ run, ms }),
    clearTimeout: () => undefined,
  }
  let started = false
  let finish: (result: Parameters<RecorderHandlers['onEnd']>[0]) => void = () => undefined
  const ended = new Promise<Parameters<RecorderHandlers['onEnd']>[0]>((resolve) => { finish = resolve })
  const handlers: RecorderHandlers = { onRecording: () => { started = true }, onEnd: (result) => finish(result) }
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  return { env, handlers, ended, track, made, timers, tick, started: () => started, advance: (ms: number) => { clock += ms } }
}

test('record then stop: a note at a low bitrate, and the microphone is off as soon as Stop is pressed', async () => {
  const one = rig()
  const session = startRecording(one.env, one.handlers)
  await one.tick()
  assert.equal(one.started(), true)
  assert.equal(one.made[0].settings.audioBitsPerSecond, VOICE_BITS_PER_SECOND)
  one.advance(12_400)
  session.stop()
  assert.equal(one.track.stopped, true)
  assert.deepEqual(await one.ended, { note: { dataUrl: 'data:audio/webm;base64,QUFB', seconds: 12, recordedAt: '2026-04-24T18:00:00.000Z' } })
})

test('it stops by itself at three minutes', async () => {
  const one = rig()
  startRecording(one.env, one.handlers)
  await one.tick()
  assert.equal(one.timers[0].ms, 180_000)
  one.advance(180_000)
  one.timers[0].run()
  const result = await one.ended
  assert.ok(result && 'note' in result)
  assert.equal(result.note.seconds, 180)
  assert.equal(one.track.stopped, true)
})

test('leaving before the microphone answers records nothing and turns it off when it arrives', async () => {
  const one = rig()
  const session = startRecording(one.env, one.handlers)
  session.stop()
  assert.equal(await one.ended, null)
  await one.tick()
  assert.equal(one.track.stopped, true)
  assert.equal(one.made.length, 0)
})

test('refused, missing, unsupported, broken, empty and oversized recordings each end with a reason and no microphone', async () => {
  for (const [refuse, failure] of [['NotAllowedError', 'denied'], ['NotFoundError', 'no-microphone']] as const) {
    const one = rig({ refuse })
    startRecording(one.env, one.handlers)
    assert.deepEqual(await one.ended, { failure })
  }
  const none = rig()
  startRecording({ ...none.env, Recorder: undefined }, none.handlers)
  assert.deepEqual(await none.ended, { failure: 'unsupported' })

  const broken = rig()
  startRecording(broken.env, broken.handlers)
  await broken.tick()
  broken.made[0].onerror?.()
  assert.deepEqual(await broken.ended, { failure: 'failed' })
  assert.equal(broken.track.stopped, true)

  for (const [bytes, failure] of [[0, 'empty'], [7 * 1024 * 1024, 'too-long']] as const) {
    const one = rig({ bytes })
    const session = startRecording(one.env, one.handlers)
    await one.tick()
    session.stop()
    assert.deepEqual(await one.ended, { failure })
  }
})
