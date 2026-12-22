import assert from 'node:assert/strict'
import test from 'node:test'
import { audioClockRuns, nextReelFrame, pickReelFormat, withinLimit } from './reel-export.ts'

const FPS = 24
const TOTAL = 240

/** The frames drawn when each one takes `msPerDraw`, and when the last one was done. */
function play(msPerDraw: number) {
  const drawn: number[] = []
  let at = 0
  for (let frame = 0; frame < TOTAL; frame = nextReelFrame(frame, at, FPS, TOTAL)) {
    drawn.push(frame)
    at = Math.max(at + msPerDraw, ((frame + 1) * 1000) / FPS)
  }
  return { drawn, at }
}

test('a fast device draws every frame, and the video takes its planned length', () => {
  const { drawn, at } = play(5)
  assert.deepEqual(drawn, Array.from({ length: TOTAL }, (_, index) => index))
  assert.equal(Math.round(at), 10_000)
})

test('a slow device leaves frames out, keeps the length, and still draws the last frame', () => {
  const { drawn, at } = play(150)
  assert.ok(drawn.length < 80)
  assert.ok(at < 10_400, `took ${at} ms`)
  assert.equal(drawn[0], 0)
  assert.equal(drawn.at(-1), TOTAL - 1)
})

test('after a long stall it moves on by a second at most, so no photo is lost', () => {
  assert.equal(nextReelFrame(10, 60_000, FPS, TOTAL), 10 + FPS)
  assert.equal(nextReelFrame(230, 60_000, FPS, TOTAL), TOTAL - 1)
  assert.equal(nextReelFrame(TOTAL - 1, 0, FPS, TOTAL), TOTAL)
  assert.equal(nextReelFrame(10, 0, FPS, TOTAL), 11, 'a clock that stands still does not hold it')
})

test('a recorder that never finishes is a failure, not a wait without end', async () => {
  await assert.rejects(withinLimit(new Promise(() => {}), 5, 'cinema-reel-record-failed'), /cinema-reel-record-failed/)
  assert.equal(await withinLimit(Promise.resolve(1), 1000, 'late'), 1)
  await assert.rejects(withinLimit(Promise.reject(new Error('own')), 1000, 'late'), /own/)
})

test('a sound codec is asked for only when there is a song: Firefox never finishes a video that lacks the sound it was told of', () => {
  // What Firefox 155 says it supports.
  const firefox = (mime: string) => ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm'].includes(mime)
  assert.deepEqual(pickReelFormat(false, firefox), { mimeType: 'video/webm;codecs=vp8', extension: 'webm' })
  assert.deepEqual(pickReelFormat(true, firefox), { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm' })
  assert.deepEqual(pickReelFormat(false, () => true), { mimeType: 'video/mp4;codecs=avc1', extension: 'mp4' })
  assert.deepEqual(pickReelFormat(true, () => true), { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4' })
  assert.deepEqual(pickReelFormat(true, () => false), { mimeType: '', extension: 'webm' })
})

test('a song whose clock stands still is noticed, so the video is made without it', async () => {
  assert.equal(await audioClockRuns({ currentTime: 0 }, 100), false)
  let reads = 0
  assert.equal(await audioClockRuns({ get currentTime() { return reads++ } }, 100), true)
})
