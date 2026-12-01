import { buildMemoirSlides } from '../../../packages/memoir-core/index.mjs'
import {
  CANVAS_META_FONT,
  CANVAS_STORY_FONT,
  EXPORT_STAMP_TEXT,
  loadCanvasStoryFonts,
  resolveExportPageStyle,
  wrapCanvasText,
} from './export.ts'
import type { Memoir } from './types.ts'

export type CinemaReelOptions = {
  includeStamp?: boolean
}

export type CinemaReelOutput = {
  bytes: Uint8Array
  mimeType: string
  extension: 'mp4' | 'webm'
}

export function isCinemaReelSupported(): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return false
  }
  const canvas = document.createElement('canvas')
  return typeof MediaRecorder === 'function' && typeof canvas.captureStream === 'function'
}

function pickSupportedMimeType(): { mimeType: string; extension: 'mp4' | 'webm' } {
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
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(candidate.mime)) {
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
      await ctx.resume().catch(() => null)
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

  const includeStamp = options.includeStamp !== false
  const slides = buildMemoirSlides(memoir)
  const titleFont = `500 56px ${CANVAS_STORY_FONT}`
  const captionFont = `500 42px ${CANVAS_STORY_FONT}`
  const bodyFont = `26px ${CANVAS_STORY_FONT}`
  const [style, images] = await Promise.all([
    resolveExportPageStyle(memoir),
    Promise.all(slides.map((slide) => loadImage(slide.asset.dataUrl))),
    loadCanvasStoryFonts(
      [titleFont, captionFont, bodyFont],
      [memoir.title, ...slides.flatMap((slide) => [slide.rawCaption, slide.rawBody]), '…'].join(' '),
    ),
  ])

  const width = 720
  const height = 900
  const fps = 24
  const msPerFrame = 1000 / fps
  const framesPerSlide = Math.round(fps * 2.5)
  const outroFrames = Math.round(fps * 2.0)
  const totalFrames = slides.length * framesPerSlide + outroFrames
  const totalDurationSec = totalFrames / fps

  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('cinema-reel-canvas-unavailable')
  }

  const inset = 48
  const textWidth = width - inset * 2
  const captionLineHeight = 48
  const bodyLineHeight = 35
  const chapterCopy = slides.map((slide) => {
    ctx.font = captionFont
    const caption = wrapCanvasText(ctx, slide.rawCaption, textWidth, 2)
    ctx.font = bodyFont
    const body = wrapCanvasText(ctx, slide.rawBody, textWidth, 3)
    return { caption, body, progress: `${slide.index} of ${slide.count}` }
  })

  ctx.font = titleFont
  const titleLines = wrapCanvasText(ctx, memoir.title, textWidth, 3)
  const date = new Date(memoir.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
  const scrim = ctx.createLinearGradient(0, height * 0.36, 0, height)
  scrim.addColorStop(0, 'rgba(0, 0, 0, 0)')
  scrim.addColorStop(0.55, 'rgba(0, 0, 0, .64)')
  scrim.addColorStop(1, 'rgba(0, 0, 0, .9)')
  ctx.textBaseline = 'top'

  const videoStream = canvas.captureStream(fps)
  const audioAttach =
    memoir.musicTrack?.kind === 'audio'
      ? await attachAudioTrackForRecording(memoir.musicTrack.dataUrl, totalDurationSec)
      : null

  const combinedTracks = [...videoStream.getVideoTracks(), ...(audioAttach ? [audioAttach.track] : [])]
  const recordingStream = new MediaStream(combinedTracks)

  const { mimeType, extension } = pickSupportedMimeType()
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
    for (let frame = 0; frame < totalFrames; frame += 1) {
      const slideSlot = Math.floor(frame / framesPerSlide)
      if (slideSlot < slides.length) {
        const copy = chapterCopy[slideSlot]
        const image = images[slideSlot]
        const localT = (frame % framesPerSlide) / Math.max(1, framesPerSlide - 1)
        const direction = slideSlot % 2 === 0 ? 1 : -1

        ctx.fillStyle = '#161513'
        ctx.fillRect(0, 0, width, height)
        ctx.save()
        ctx.globalAlpha = Math.min(1, localT * 5)
        drawCoverZoom(ctx, image, width, height, 1.02 + localT * 0.08, direction * localT * 14, -localT * 10)
        ctx.restore()

        ctx.fillStyle = scrim
        ctx.fillRect(0, 0, width, height)

        const textAlpha = Math.min(1, Math.max(0, (localT - 0.08) * 3.5))
        const bodyTop = height - 56 - copy.body.length * bodyLineHeight + (1 - textAlpha) * 18
        const captionTop = bodyTop - 10 - copy.caption.length * captionLineHeight
        ctx.save()
        ctx.globalAlpha = textAlpha
        ctx.fillStyle = 'rgba(255, 255, 255, .85)'
        ctx.font = `18px ${CANVAS_META_FONT}`
        ctx.fillText(copy.progress, inset, captionTop - 33)

        ctx.fillStyle = '#ffffff'
        ctx.font = captionFont
        copy.caption.forEach((line, index) => {
          ctx.fillText(line, inset, captionTop + index * captionLineHeight)
        })

        ctx.font = bodyFont
        copy.body.forEach((line, index) => {
          ctx.fillText(line, inset, bodyTop + index * bodyLineHeight)
        })
        ctx.restore()
      } else {
        const outroT = (frame - slides.length * framesPerSlide) / Math.max(1, outroFrames - 1)
        ctx.fillStyle = style.page
        ctx.fillRect(0, 0, width, height)
        ctx.save()
        ctx.globalAlpha = Math.min(1, outroT * 3)
        ctx.textAlign = 'center'

        const titleLineHeight = 60
        const titleTop = (height - titleLines.length * titleLineHeight) / 2
        ctx.fillStyle = style.muted
        ctx.font = `20px ${CANVAS_META_FONT}`
        ctx.fillText(date, width / 2, titleTop - 42)

        ctx.fillStyle = style.ink
        ctx.font = titleFont
        titleLines.forEach((line, index) => {
          ctx.fillText(line, width / 2, titleTop + index * titleLineHeight)
        })

        if (includeStamp) {
          ctx.fillStyle = style.muted
          ctx.font = `15px ${CANVAS_META_FONT}`
          ctx.fillText(EXPORT_STAMP_TEXT, width / 2, height - 54)
        }
        ctx.restore()
      }

      if (frame % 4 === 0 || frame === totalFrames - 1) {
        onProgress?.(Math.min(99, Math.round(((frame + 1) / totalFrames) * 100)))
      }

      await new Promise<void>((resolve) => window.setTimeout(resolve, msPerFrame))
    }

    recorder.stop()
    const output = await stopped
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
