import { buildMemoirSlides } from '../../../packages/memoir-core/index.mjs'
import {
  CANVAS_HEADING_SCALE,
  CANVAS_META_FONT,
  CANVAS_STORY_FONT,
  EXPORT_STAMP_TEXT,
  drawCanvasHeading,
  drawDayColourStrip,
  formatExportDate,
  loadCanvasStoryFonts,
  resolveExportPageStyle,
  wrapCanvasText,
} from './export.ts'
import { drawTextLines } from './canvas-text.ts'
import { memoirDay } from './day-date.ts'
import { sharedFileDetails, detailsLine, type DayDetails } from './day-details.ts'
import { layoutDayCard, type DayCardLayout, type DayCardSpec, type LayoutContext } from './day-layout.ts'
import type { Memoir } from './types.ts'

export type CinemaReelOptions = {
  includeStamp?: boolean
}

export type CinemaReelOutput = {
  bytes: Uint8Array
  mimeType: string
  extension: 'mp4' | 'webm'
}

export const REEL_WIDTH = 720
export const REEL_HEIGHT = 900
const REEL_INSET = 48
/** What the date and the closing card may take together, so the card keeps clear of the top, and of the credit line at the bottom. */
const REEL_OUTRO_MAX_HEIGHT = REEL_HEIGHT - 2 * 96
const REEL_DATE_BLOCK = 106

/** The closing frame is on screen this long when it has no own words. */
export const REEL_OUTRO_SECONDS = 2
/** With own words it stays longer, by this much for every character (about 65 characters a second), up to REEL_OUTRO_MAX_SECONDS. */
export const REEL_OUTRO_SECONDS_PER_CHARACTER = 0.015
export const REEL_OUTRO_MAX_SECONDS = 6
/** The text fades in over this long, however long the frame stays. */
const REEL_OUTRO_FADE_SECONDS = REEL_OUTRO_SECONDS / 3

/** How long the closing frame stays: two seconds, and longer when it has own words to read. */
export function reelOutroSeconds(ownWords: string): number {
  const characters = Array.from(ownWords).length
  return Math.min(REEL_OUTRO_MAX_SECONDS, REEL_OUTRO_SECONDS + characters * REEL_OUTRO_SECONDS_PER_CHARACTER)
}

/** How the video's closing frame sets the title, the own words and the line of feeling and names. */
export function reelOutroSpec(): DayCardSpec {
  return {
    width: REEL_WIDTH - REEL_INSET * 2,
    maxHeight: REEL_OUTRO_MAX_HEIGHT - REEL_DATE_BLOCK,
    title: { font: `900 56px ${CANVAS_STORY_FONT}`, lineHeight: 58, maxLines: 3, scale: CANVAS_HEADING_SCALE },
    words: { sizes: [36, 32, 28, 24, 22], fontFor: (size) => `400 ${size}px ${CANVAS_STORY_FONT}`, lineHeightRatio: 1.4 },
    details: { font: `600 24px ${CANVAS_META_FONT}`, lineHeight: 34, maxLines: 3 },
    gap: 28,
  }
}

export type ReelOutroLayout = {
  dateTop: number
  /** Where the title, the own words and the line start: below the date. */
  cardTop: number
  card: DayCardLayout
}

/**
 * The closing frame of the video: the date, the title, then the own words and the line of feeling and names when the
 * day has them. The block is centred; with none of them it is the date and title alone, where they always were.
 */
export function layoutReelOutro(ctx: LayoutContext, title: string, details: DayDetails): ReelOutroLayout {
  const card = layoutDayCard(ctx, title, details, reelOutroSpec())
  const dateTop = Math.round((REEL_HEIGHT - REEL_DATE_BLOCK - card.height) / 2)
  return { dateTop, cardTop: dateTop + REEL_DATE_BLOCK, card }
}

/** How long the recorder may take to hand over the file after the last frame. After that the video has failed, and Share is free again. */
export const REEL_STOP_LIMIT_MS = 30_000

/**
 * The frame to draw after `frame`, `elapsedMs` into the recording. The recorder keeps real time, so a device that draws slowly has to
 * leave frames out, or the video runs long and out of step with its song. It never leaves out more than a second at once (after the tab
 * was asleep, say), so no photo is lost, and never the last frame.
 */
export function nextReelFrame(frame: number, elapsedMs: number, fps: number, totalFrames: number): number {
  if (frame >= totalFrames - 1) return totalFrames
  const due = Math.min(Math.floor((elapsedMs * fps) / 1000), frame + fps)
  return Math.min(Math.max(frame + 1, due), totalFrames - 1)
}

/** Settles as `promise` does, or fails with `message` after `limitMs`. */
export async function withinLimit<T>(promise: Promise<T>, limitMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), limitMs)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}

export function isCinemaReelSupported(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false
  }
  const canvas = document.createElement('canvas')
  return typeof MediaRecorder === 'function' && typeof canvas.captureStream === 'function'
}

/**
 * The format to record in. A sound codec is named only when there is a sound track: Firefox waits for one that was named, so a video
 * without a song never finished there.
 */
export function pickReelFormat(hasAudio: boolean, isSupported: (mime: string) => boolean): { mimeType: string; extension: 'mp4' | 'webm' } {
  // Prefer MP4/H.264 first so iOS Photos, Instagram Reels, TikTok, and WhatsApp accept exports natively
  const candidates: Array<{ mime: string; ext: 'mp4' | 'webm' }> = [
    { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' },
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp9', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' },
  ]
  for (const candidate of candidates) {
    if (!hasAudio && /opus|mp4a/.test(candidate.mime)) continue
    if (isSupported(candidate.mime)) {
      return { mimeType: candidate.mime, extension: candidate.ext }
    }
  }
  return { mimeType: '', extension: 'webm' }
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('cinema-reel-image-load-failed'))
    img.src = dataUrl
  })
}

/**
 * Whether the audio clock runs. Without a sound output it stands still in some browsers, the song's track then never has anything, and
 * a recorder that was given it never finishes. The limit is long because the first sound of a page can take Firefox seconds to start
 * (about two on a CI machine), and giving up means a video without its song.
 */
export async function audioClockRuns(ctx: Pick<AudioContext, 'currentTime'>, limitMs = 10_000): Promise<boolean> {
  const from = ctx.currentTime
  for (let waited = 0; waited < limitMs; waited += 50) {
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    if (ctx.currentTime > from) return true
  }
  return false
}

async function attachAudioTrackForRecording(
  dataUrl: string,
  durationSec: number,
): Promise<{ track: MediaStreamTrack; cleanup: () => void } | null> {
  try {
    const AudioCtor =
      window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtor) return null

    const response = await fetch(dataUrl)
    const buffer = await response.arrayBuffer()
    const ctx = new AudioCtor()
    if (ctx.state === 'suspended') {
      // Not awaited: it may stay pending for as long as the browser does not let the page play sound.
      void ctx.resume().catch(() => null)
    }
    if (!(await audioClockRuns(ctx))) {
      void ctx.close().catch(() => {})
      return null
    }
    const decoded = await ctx.decodeAudioData(buffer)
    const destination = ctx.createMediaStreamDestination()
    const source = ctx.createBufferSource()
    source.buffer = decoded
    source.loop = true

    const gain = ctx.createGain()
    const now = ctx.currentTime
    gain.gain.setValueAtTime(0.001, now)
    gain.gain.linearRampToValueAtTime(0.85, now + Math.min(0.8, durationSec * 0.12))
    if (durationSec > 1.5) {
      gain.gain.setValueAtTime(0.85, now + durationSec - 1.0)
      gain.gain.linearRampToValueAtTime(0.001, now + durationSec)
    }

    source.connect(gain)
    gain.connect(destination)
    source.start(now)

    const audioTrack = destination.stream.getAudioTracks()[0]
    if (!audioTrack) {
      void ctx.close().catch(() => {})
      return null
    }

    return {
      track: audioTrack,
      cleanup: () => {
        try {
          source.stop()
        } catch {
          // Ignore stop errors
        }
        audioTrack.stop()
        void ctx.close().catch(() => {})
      },
    }
  } catch {
    return null
  }
}

function drawCoverZoom(
  ctx: CanvasRenderingContext2D,
  image: HTMLImageElement,
  width: number,
  height: number,
  zoom: number,
  panX: number,
  panY: number,
) {
  const imgRatio = image.naturalWidth / Math.max(1, image.naturalHeight)
  const targetRatio = width / height
  let drawW: number
  let drawH: number

  if (imgRatio > targetRatio) {
    drawH = height * zoom
    drawW = drawH * imgRatio
  } else {
    drawW = width * zoom
    drawH = drawW / imgRatio
  }

  const offsetX = (width - drawW) / 2 + panX
  const offsetY = (height - drawH) / 2 + panY
  ctx.drawImage(image, offsetX, offsetY, drawW, drawH)
}

export async function renderCinemaReelMedia(
  memoir: Memoir,
  onProgress?: (pct: number) => void,
  options: CinemaReelOptions = {},
): Promise<CinemaReelOutput> {
  if (!isCinemaReelSupported()) {
    throw new Error('cinema-reel-unsupported')
  }

  const includeStamp = options.includeStamp === true
  const details = sharedFileDetails(memoir)
  const slides = buildMemoirSlides(memoir)
  const date = formatExportDate(memoirDay(memoir))
  const dateFont = `900 94px ${CANVAS_STORY_FONT}`
  const titleFont = `900 56px ${CANVAS_STORY_FONT}`
  const captionFont = `900 42px ${CANVAS_STORY_FONT}`
  const bodyFont = `400 24px ${CANVAS_STORY_FONT}`
  const countFont = `600 18px ${CANVAS_META_FONT}`
  const creditFont = `600 15px ${CANVAS_META_FONT}`
  const [style, images] = await Promise.all([
    resolveExportPageStyle(memoir),
    Promise.all(slides.map((slide) => loadImage(slide.asset.dataUrl))),
    loadCanvasStoryFonts(
      [dateFont, titleFont, captionFont, bodyFont, countFont, ...(includeStamp ? [creditFont] : [])],
      [
        date,
        memoir.title,
        ...slides.flatMap((slide) => [slide.rawCaption, slide.rawBody, `${slide.index} of ${slide.count}`]),
        '…',
        detailsLine(details),
        details.ownWords,
        includeStamp ? EXPORT_STAMP_TEXT : '',
      ].join(' '),
    ),
  ])

  const width = REEL_WIDTH
  const height = REEL_HEIGHT
  const fps = 24
  const msPerFrame = 1000 / fps
  const framesPerSlide = Math.round(fps * 2.5)
  const outroFrames = Math.round(fps * reelOutroSeconds(details.ownWords))
  const totalFrames = slides.length * framesPerSlide + outroFrames
  const totalDurationSec = totalFrames / fps

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('cinema-reel-canvas-unavailable')
  }

  const inset = REEL_INSET
  const textWidth = width - inset * 2
  const captionLineHeight = 48
  const bodyLineHeight = 35
  const chapterCopy = slides.map((slide) => {
    ctx.font = captionFont
    const caption = wrapCanvasText(ctx, slide.rawCaption, textWidth / CANVAS_HEADING_SCALE, 2)
    ctx.font = bodyFont
    const body = wrapCanvasText(ctx, slide.rawBody, textWidth, 3)
    const progress = `${slide.index} of ${slide.count}`
    ctx.font = countFont
    return { caption, body, progress, tabWidth: Math.ceil(ctx.measureText(progress).width) + 24 }
  })

  ctx.textBaseline = 'top'
  const outro = layoutReelOutro(ctx, memoir.title, details)
  const outroSpec = reelOutroSpec()

  const videoStream = canvas.captureStream(fps)
  const audioAttach =
    memoir.musicTrack?.kind === 'audio'
      ? await attachAudioTrackForRecording(memoir.musicTrack.dataUrl, totalDurationSec)
      : null

  const combinedTracks = [...videoStream.getVideoTracks(), ...(audioAttach ? [audioAttach.track] : [])]
  const recordingStream = new MediaStream(combinedTracks)

  const { mimeType, extension } = pickReelFormat(audioAttach !== null, (mime) => MediaRecorder.isTypeSupported(mime))
  const recorder = new MediaRecorder(recordingStream, {
    ...(mimeType ? { mimeType } : {}),
    videoBitsPerSecond: 3_600_000,
  })

  const chunks: BlobPart[] = []
  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data)
    }
  }

  const resolvedMime = mimeType || (extension === 'mp4' ? 'video/mp4' : 'video/webm')
  const stopped = new Promise<CinemaReelOutput>((resolve, reject) => {
    recorder.onstop = async () => {
      try {
        const blob = new Blob(chunks, { type: resolvedMime })
        resolve({
          bytes: new Uint8Array(await blob.arrayBuffer()),
          mimeType: resolvedMime.split(';')[0] || 'video/webm',
          extension,
        })
      } catch (error) {
        reject(error)
      }
    }
    recorder.onerror = () => reject(new Error('cinema-reel-record-failed'))
  })

  recorder.start()

  try {
    // Moved on after a long stall, so the frames that follow keep their own pace.
    let startedAt = performance.now()
    let frame = 0
    while (frame < totalFrames) {
      const slideSlot = Math.floor(frame / framesPerSlide)
      if (slideSlot < slides.length) {
        const copy = chapterCopy[slideSlot]
        const image = images[slideSlot]
        const localT = (frame % framesPerSlide) / Math.max(1, framesPerSlide - 1)
        const direction = slideSlot % 2 === 0 ? 1 : -1

        drawCoverZoom(ctx, image, width, height, 1.02 + localT * 0.08, direction * localT * 14, -localT * 10)

        const textAlpha = Math.min(1, Math.max(0, (localT - 0.08) * 3.5))
        const bodyTop = height - 48 - copy.body.length * bodyLineHeight
        const captionTop = bodyTop - 10 - copy.caption.length * captionLineHeight
        // With no words there is nothing to darken the photo for: only the count is left, at the foot.
        const scrimTop = copy.caption.length + copy.body.length > 0 ? captionTop - 22 : height
        const tabTop = scrimTop - 34
        ctx.save()
        ctx.globalAlpha = textAlpha
        ctx.fillStyle = 'rgba(0, 0, 0, .76)'
        ctx.fillRect(0, scrimTop, width, height - scrimTop)
        ctx.fillStyle = style.day.fill
        ctx.fillRect(inset, tabTop, copy.tabWidth, 34)
        ctx.fillStyle = style.day.onFill
        ctx.font = countFont
        ctx.fillText(copy.progress, inset + 12, tabTop + 8)

        ctx.fillStyle = '#ffffff'
        ctx.font = captionFont
        drawCanvasHeading(ctx, copy.caption, inset, captionTop, captionLineHeight)

        ctx.font = bodyFont
        copy.body.forEach((line, index) => {
          ctx.fillText(line, inset, bodyTop + index * bodyLineHeight)
        })
        ctx.restore()
      } else {
        const outroSeconds = (frame - slides.length * framesPerSlide) / fps
        ctx.fillStyle = style.day.fill
        ctx.fillRect(0, 0, width, height)
        drawDayColourStrip(ctx, style.day, 0, height - 8, width)

        ctx.save()
        ctx.globalAlpha = Math.min(1, outroSeconds / REEL_OUTRO_FADE_SECONDS)
        ctx.fillStyle = style.day.onFill
        ctx.font = dateFont
        drawCanvasHeading(ctx, [date], inset, outro.dateTop, 0)
        ctx.font = outroSpec.title.font
        drawCanvasHeading(ctx, outro.card.titleLines, inset, outro.cardTop + outro.card.titleTop, outroSpec.title.lineHeight)
        if (outro.card.words.lines.length) {
          ctx.font = outroSpec.words.fontFor(outro.card.words.size)
          drawTextLines(
            ctx,
            outro.card.words.lines,
            inset,
            outro.cardTop + outro.card.words.top,
            outro.card.words.lineHeight,
            textWidth,
            outro.card.words.direction,
          )
        }
        if (outro.card.detailLines.length) {
          ctx.font = outroSpec.details.font
          outro.card.detailLines.forEach((line, index) => {
            ctx.fillText(line, inset, outro.cardTop + outro.card.detailsTop + index * outroSpec.details.lineHeight)
          })
        }

        if (includeStamp) {
          ctx.font = creditFont
          ctx.fillText(EXPORT_STAMP_TEXT, inset, height - 48)
        }
        ctx.restore()
      }

      onProgress?.(Math.min(99, Math.round(((frame + 1) / totalFrames) * 100)))

      const wait = startedAt + (frame + 1) * msPerFrame - performance.now()
      await new Promise<void>((resolve) => window.setTimeout(resolve, Math.max(frame === totalFrames - 1 ? msPerFrame : 0, wait)))
      const now = performance.now()
      frame = nextReelFrame(frame, now - startedAt, fps, totalFrames)
      startedAt = Math.max(startedAt, now - (frame + 1) * msPerFrame)
    }

    recorder.stop()
    const output = await withinLimit(stopped, REEL_STOP_LIMIT_MS, 'cinema-reel-record-failed')
    onProgress?.(100)
    return output
  } finally {
    audioAttach?.cleanup()
    videoStream.getTracks().forEach((track) => track.stop())
  }
}

export async function renderCinemaReelWebm(
  memoir: Memoir,
  onProgress?: (pct: number) => void,
  options: CinemaReelOptions = {},
): Promise<Uint8Array> {
  const output = await renderCinemaReelMedia(memoir, onProgress, options)
  return output.bytes
}
