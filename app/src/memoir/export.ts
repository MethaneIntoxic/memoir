import {
  buildDiagnosticsFileName,
  buildMemoirDiagnosticsExport,
  buildMemoirFileName,
  buildPortableMemoirArchive,
  buildPortableMemoirFileName,
  exportInstagramFeedSlides,
  parsePortableMemoirArchive,
  PORTABLE_MEMOIR_MIME,
  PORTABLE_MEMOIR_NEWER_VERSION,
  renderInstagramFeedSlideFiles,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
  type HtmlThemeOverride,
  type Memoir,
  type MemoirDiagnosticsExportPayload,
  type MemoirSlide,
} from '../../../packages/memoir-core/index.mjs'
import {
  deliverBinaryFile,
  deliverBinaryFiles,
  deliverTextFile,
  isNativeMobile,
  type BinaryShareFile,
} from '../platform/export-adapter.ts'
import { isSealed } from './capsule.ts'
import { deriveDayColour, type DayColour } from './day-colour.ts'
import { formatDayDate, memoirDay } from './day-date.ts'
import { extractDayPalette } from './palette.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'

export type ExportVisualOptions = {
  includeStamp?: boolean
}

export const EXPORT_STAMP_TEXT = 'Made with Memoir · memoir.memoir-press.workers.dev'
export const CANVAS_STORY_FONT = '"Archivo Variable", Archivo, "Arial Narrow", sans-serif'
export const CANVAS_META_FONT = CANVAS_STORY_FONT
export const CANVAS_HEADING_SCALE = 0.72

type ExportPageStyle = {
  page: string
  ink: string
  inkSoft: string
  muted: string
  accent: string
  line: string
  day: DayColour
}

export async function resolveExportPageStyle(memoir: Memoir): Promise<ExportPageStyle> {
  const swatches = memoir.assets.length ? (await extractDayPalette(memoir.assets)).day.swatches : []
  const day = deriveDayColour(swatches, memoir.accentColor)
  return {
    page: '#ffffff',
    ink: '#0e0e0e',
    inkSoft: '#3d3d3b',
    muted: '#6b6b67',
    accent: day.ink,
    line: 'rgba(14, 14, 14, .16)',
    day,
  }
}

async function resolveHtmlThemePalette(memoir: Memoir): Promise<HtmlThemeOverride & DayColour> {
  const style = await resolveExportPageStyle(memoir)
  // Keep the shared themePalette contract while supplying the Day book colours.
  return {
    bg: style.page,
    paper: style.page,
    card: style.page,
    muted: style.muted,
    accent: style.accent,
    border: style.line,
    ...style.day,
  }
}

export const formatExportDate = formatDayDate

/** Thrown by every single-memoir export while the memoir is sealed. A library backup is the way to keep it. */
export const MEMOIR_SEALED = 'memoir-sealed'

function assertNotSealed(memoir: Memoir) {
  if (isSealed(memoir)) throw new Error(MEMOIR_SEALED)
}

export async function exportMemoirHtml(memoir: Memoir, options: ExportVisualOptions = {}) {
  assertNotSealed(memoir)
  const themePalette = await resolveHtmlThemePalette(memoir)
  await deliverTextFile(
    buildMemoirFileName(memoir.title, 'html'),
    renderMemoirHtml(memoir, { includeStamp: options.includeStamp, themePalette }),
    'text/html',
  )
}

/**
 * The memoir as a `.memoir` file holds it. One that is open carries no `sealedUntil` (a build that reads the
 * key as a seal would refuse the file): the day moves to `capsuleOpenedOn`, as in storage.
 */
export function memoirForPortableFile(memoir: Memoir): Memoir {
  if (memoir.sealedUntil === undefined) return memoir
  const { sealedUntil, ...rest } = memoir
  return { ...rest, capsuleOpenedOn: memoir.capsuleOpenedOn ?? sealedUntil }
}

export async function exportPortableMemoir(memoir: Memoir) {
  assertNotSealed(memoir)
  await deliverBinaryFile(buildPortableMemoirFileName(memoir.title), buildPortableMemoirArchive(memoirForPortableFile(memoir)), PORTABLE_MEMOIR_MIME)
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('instagram-slide-image-load-failed'))
    image.src = dataUrl
  })
}

export async function loadCanvasStoryFonts(fonts: string[], text: string) {
  try {
    if (document.fonts) {
      await Promise.all(fonts.map((font) => document.fonts.load(font, text)))
    }
  } catch {
    // Canvas will use the fallback fonts if the web font cannot load.
  }
}

export function wrapCanvasText(
  context: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number,
): string[] {
  const lines: string[] = []
  let line = ''

  wrap: for (const word of text.match(/\S+/g) ?? []) {
    const candidate = line ? `${line} ${word}` : word
    if (context.measureText(candidate).width <= maxWidth) {
      line = candidate
      continue
    }

    if (line) {
      lines.push(line)
      if (lines.length === maxLines) break
      line = ''
    }

    if (context.measureText(word).width <= maxWidth) {
      line = word
      continue
    }

    for (const character of word) {
      if (line && context.measureText(line + character).width > maxWidth) {
        lines.push(line)
        if (lines.length === maxLines) break wrap
        line = ''
      }
      line += character
    }
  }

  if (lines.length < maxLines) {
    if (line) lines.push(line)
  } else {
    const last = Array.from(lines[maxLines - 1])
    while (last.length && context.measureText(last.join('').trimEnd() + '…').width > maxWidth) {
      last.pop()
    }
    lines[maxLines - 1] = last.join('').trimEnd() + '…'
  }
  return lines
}

function drawCroppedImage(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  width: number,
  height: number,
) {
  const imageRatio = image.naturalWidth / Math.max(1, image.naturalHeight)
  const targetRatio = width / height
  let sourceWidth = image.naturalWidth
  let sourceHeight = image.naturalHeight
  let sourceX = 0
  let sourceY = 0

  if (imageRatio > targetRatio) {
    sourceWidth = sourceHeight * targetRatio
    sourceX = (image.naturalWidth - sourceWidth) / 2
  } else {
    sourceHeight = sourceWidth / targetRatio
    sourceY = (image.naturalHeight - sourceHeight) / 2
  }

  context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, x, y, width, height)
}

export function drawCanvasHeading(
  ctx: CanvasRenderingContext2D,
  lines: string[],
  x: number,
  y: number,
  lineHeight: number,
) {
  ctx.save()
  ctx.translate(x, y)
  ctx.scale(CANVAS_HEADING_SCALE, 1)
  lines.forEach((line, index) => ctx.fillText(line, 0, index * lineHeight))
  ctx.restore()
}

export function drawDayColourStrip(
  ctx: CanvasRenderingContext2D,
  day: DayColour,
  x: number,
  y: number,
  width: number,
) {
  const swatches = day.swatches.length ? day.swatches : [day.fill]
  swatches.forEach((swatch, index) => {
    const left = Math.round(index * width / swatches.length)
    const right = Math.round((index + 1) * width / swatches.length)
    ctx.fillStyle = swatch
    ctx.fillRect(x + left, y, right - left, 8)
  })
}

function drawExportCredit(context: CanvasRenderingContext2D, x: number, y: number, color: string) {
  context.fillStyle = color
  context.font = `600 17px ${CANVAS_META_FONT}`
  context.fillText(EXPORT_STAMP_TEXT, x, y)
}

function canvasToPngBytes(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) {
        reject(new Error('instagram-slide-render-failed'))
        return
      }
      resolve(new Uint8Array(await blob.arrayBuffer()))
    }, 'image/png')
  })
}

async function renderInstagramSlidePng(
  slide: MemoirSlide,
  style: ExportPageStyle,
  date: string,
  includeStamp: boolean,
): Promise<Uint8Array> {
  const canvas = document.createElement('canvas')
  canvas.width = slide.width
  canvas.height = slide.height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('instagram-slide-canvas-unavailable')
  }

  const dateFont = `900 72px ${CANVAS_STORY_FONT}`
  const countFont = `600 24px ${CANVAS_META_FONT}`
  const captionFont = `900 52px ${CANVAS_STORY_FONT}`
  const bodyFont = `400 28px ${CANVAS_STORY_FONT}`
  const creditFont = `600 17px ${CANVAS_META_FONT}`
  const count = `${slide.index} of ${slide.count}`
  const [image] = await Promise.all([
    loadImage(slide.asset.dataUrl),
    loadCanvasStoryFonts(
      [dateFont, countFont, captionFont, bodyFont, ...(includeStamp ? [creditFont] : [])],
      `${date} ${count} ${slide.rawCaption} ${slide.rawBody}… ${includeStamp ? EXPORT_STAMP_TEXT : ''}`,
    ),
  ])

  const margin = 64
  const contentWidth = slide.width - margin * 2
  const headerHeight = 112
  const photoHeight = 744
  const captionTop = headerHeight + photoHeight + 24
  const captionLineHeight = 54
  const bodyLineHeight = 42

  context.fillStyle = style.page
  context.fillRect(0, 0, slide.width, slide.height)
  context.fillStyle = style.day.fill
  context.fillRect(0, 0, slide.width, headerHeight)

  context.textBaseline = 'top'
  context.fillStyle = style.day.onFill
  context.font = dateFont
  drawCanvasHeading(context, [date], margin, 20, 0)
  context.font = countFont
  context.textAlign = 'right'
  context.fillText(count, slide.width - margin, 46)
  context.textAlign = 'left'

  drawCroppedImage(context, image, margin, headerHeight, contentWidth, photoHeight)

  context.fillStyle = style.ink
  context.font = captionFont
  const captionLines = wrapCanvasText(context, slide.rawCaption, contentWidth / CANVAS_HEADING_SCALE, 3)
  drawCanvasHeading(context, captionLines, margin, captionTop, captionLineHeight)

  const bodyTop = captionTop + captionLines.length * captionLineHeight + 10
  context.fillStyle = style.ink
  context.font = bodyFont
  wrapCanvasText(context, slide.rawBody, contentWidth, 5).forEach((line, index) => {
    context.fillText(line, margin, bodyTop + index * bodyLineHeight)
  })

  const ruleTop = slide.height - (includeStamp ? 70 : 40)
  context.fillStyle = style.line
  context.fillRect(margin, ruleTop, contentWidth, 1)
  if (includeStamp) {
    drawExportCredit(context, margin, ruleTop + 15, style.muted)
  }
  drawDayColourStrip(context, style.day, 0, slide.height - 8, slide.width)

  return canvasToPngBytes(canvas)
}

export async function prepareInstagramSlideFiles(
  memoir: Memoir,
  options: ExportVisualOptions = {},
): Promise<BinaryShareFile[]> {
  assertNotSealed(memoir)
  const includeStamp = options.includeStamp === true
  const style = await resolveExportPageStyle(memoir)
  const date = formatExportDate(memoirDay(memoir))
  const renderSlide = (slide: MemoirSlide) => renderInstagramSlidePng(slide, style, date, includeStamp)
  return renderInstagramFeedSlideFiles(memoir, { renderSlide })
}

export async function exportInstagramSlides(memoir: Memoir, options: ExportVisualOptions = {}) {
  assertNotSealed(memoir)
  const includeStamp = options.includeStamp === true
  const style = await resolveExportPageStyle(memoir)
  const date = formatExportDate(memoirDay(memoir))
  const renderSlide = (slide: MemoirSlide) => renderInstagramSlidePng(slide, style, date, includeStamp)

  if (isNativeMobile()) {
    const files = await renderInstagramFeedSlideFiles(memoir, { renderSlide })
    await deliverBinaryFiles(files)
    return
  }

  const bytes = await exportInstagramFeedSlides(memoir, { renderSlide })
  await deliverBinaryFile(buildMemoirFileName(memoir.title, 'instagram-slides.zip'), bytes, 'application/zip')
}

export async function prepareContactSheetPosterFile(
  memoir: Memoir,
  options: ExportVisualOptions = {},
): Promise<BinaryShareFile> {
  assertNotSealed(memoir)
  const includeStamp = options.includeStamp === true
  const width = 1080
  const height = 1350
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('poster-canvas-unavailable')
  }

  const quote = memoir.quote ? `“${memoir.quote}”` : memoir.summary
  const date = formatExportDate(memoirDay(memoir))
  const count = memoir.assets.length
  const voice = memoir.tone.charAt(0).toUpperCase() + memoir.tone.slice(1)
  const meta = `${count} ${count === 1 ? 'photo' : 'photos'} · ${voice}`
  const dateFont = `900 124px ${CANVAS_STORY_FONT}`
  const titleFont = `900 64px ${CANVAS_STORY_FONT}`
  const metaFont = `600 24px ${CANVAS_META_FONT}`
  const quoteFont = `400 34px ${CANVAS_STORY_FONT}`
  const creditFont = `600 17px ${CANVAS_META_FONT}`
  const [style, images] = await Promise.all([
    resolveExportPageStyle(memoir),
    Promise.all(memoir.assets.map((asset) => loadImage(asset.dataUrl))),
    loadCanvasStoryFonts(
      [dateFont, titleFont, metaFont, quoteFont, ...(includeStamp ? [creditFont] : [])],
      `${date} ${memoir.title} ${meta} ${quote}… ${includeStamp ? EXPORT_STAMP_TEXT : ''}`,
    ),
  ])

  const margin = 64
  const contentWidth = width - margin * 2
  const titleTop = 152
  const titleLineHeight = 64
  ctx.fillStyle = style.page
  ctx.fillRect(0, 0, width, height)
  ctx.textBaseline = 'top'

  ctx.font = titleFont
  const titleLines = wrapCanvasText(ctx, memoir.title, contentWidth / CANVAS_HEADING_SCALE, 2)
  const metaTop = titleTop + titleLines.length * titleLineHeight + 12
  const headerHeight = metaTop + 58
  ctx.fillStyle = style.day.fill
  ctx.fillRect(0, 0, width, headerHeight)
  ctx.fillStyle = style.day.onFill
  ctx.font = dateFont
  drawCanvasHeading(ctx, [date], margin, 32, 0)
  ctx.font = titleFont
  drawCanvasHeading(ctx, titleLines, margin, titleTop, titleLineHeight)
  ctx.font = metaFont
  ctx.fillText(meta, margin, metaTop)

  ctx.font = quoteFont
  const quoteLines = wrapCanvasText(ctx, quote, contentWidth - 26, 3)
  const quoteLineHeight = 46
  const quoteHeight = quoteLines.length * quoteLineHeight
  const quoteGap = quoteLines.length ? 28 : 0
  const footerTop = height - (includeStamp ? 74 : 40)

  const gridTop = headerHeight + 32
  const cols = count <= 4 ? 2 : 3
  const rows = Math.max(1, Math.ceil(count / cols))
  const gridHeight = footerTop - 24 - quoteGap - quoteHeight - gridTop
  const gap = 4
  const cellWidth = (contentWidth - gap * (cols - 1)) / cols
  const cellHeight = (gridHeight - gap * (rows - 1)) / rows

  images.forEach((image, index) => {
    const col = index % cols
    const row = Math.floor(index / cols)
    const rowCount = Math.min(cols, count - row * cols)
    const rowOffset = (cols - rowCount) * (cellWidth + gap) / 2
    const x = margin + rowOffset + col * (cellWidth + gap)
    const y = gridTop + row * (cellHeight + gap)
    drawCroppedImage(ctx, image, x, y, cellWidth, cellHeight)
  })

  if (quoteLines.length) {
    const quoteTop = count ? gridTop + gridHeight + quoteGap : gridTop
    ctx.fillStyle = style.accent
    ctx.fillRect(margin, quoteTop, 6, quoteHeight)
    ctx.fillStyle = style.inkSoft
    quoteLines.forEach((line, index) => {
      ctx.fillText(line, margin + 26, quoteTop + index * quoteLineHeight)
    })
  }

  ctx.fillStyle = style.line
  ctx.fillRect(margin, footerTop, contentWidth, 1)
  if (includeStamp) {
    drawExportCredit(ctx, margin, footerTop + 15, style.muted)
  }
  drawDayColourStrip(ctx, style.day, 0, height - 8, width)

  const bytes = await canvasToPngBytes(canvas)
  return {
    name: buildMemoirFileName(memoir.title, 'contact-sheet.png'),
    mimeType: 'image/png',
    content: bytes,
  }
}

export async function exportContactSheetPoster(memoir: Memoir, options: ExportVisualOptions = {}) {
  const file = await prepareContactSheetPosterFile(memoir, options)
  await deliverBinaryFile(file.name, file.content, file.mimeType)
}

export async function prepareCinemaReelFile(
  memoir: Memoir,
  onProgress?: (pct: number) => void,
  options: ExportVisualOptions = {},
): Promise<BinaryShareFile> {
  assertNotSealed(memoir)
  const { renderCinemaReelMedia } = await import('./reel-export.ts')
  const output = await renderCinemaReelMedia(memoir, onProgress, options)
  return {
    name: buildMemoirFileName(memoir.title, `cinema-reel.${output.extension}`),
    mimeType: output.mimeType,
    content: output.bytes,
  }
}

export async function exportCinemaReelVideo(
  memoir: Memoir,
  onProgress?: (pct: number) => void,
  options: ExportVisualOptions = {},
) {
  const file = await prepareCinemaReelFile(memoir, onProgress, options)
  await deliverBinaryFile(file.name, file.content, file.mimeType)
}

export async function exportMemoirDiagnostics(memoir: Memoir) {
  assertNotSealed(memoir)
  await deliverTextFile(
    buildDiagnosticsFileName(memoir.title),
    renderMemoirDiagnosticsJson(memoir),
    'application/json;charset=utf-8',
  )
}

export const NEWER_MEMOIR_FILE_MESSAGE = "This memoir was made with a newer version of Memoir and can't be opened here."

/** The file is a memoir that a newer build sealed. It is refused whole, never opened as plain content. */
export class NewerMemoirFileError extends Error {
  constructor() {
    super(NEWER_MEMOIR_FILE_MESSAGE)
    this.name = 'NewerMemoirFileError'
  }
}

export const NOTICE_MEMOIR_FILE_MESSAGE = 'This file only holds the update notice an older version of Memoir left. There is nothing to import.'

/** The file holds the reserved notice memoir (docs/19 3.6), which is never added to a library. */
export class NoticeMemoirFileError extends Error {
  constructor() {
    super(NOTICE_MEMOIR_FILE_MESSAGE)
    this.name = 'NoticeMemoirFileError'
  }
}

export async function importPortableMemoirFile(file: File): Promise<Memoir> {
  let memoir: Memoir
  try {
    memoir = parsePortableMemoirArchive(await file.arrayBuffer()).memoir
  } catch (error) {
    if (error instanceof Error && error.message === PORTABLE_MEMOIR_NEWER_VERSION) throw new NewerMemoirFileError()
    throw error
  }
  if (memoir.id === NOTICE_MEMOIR_ID) throw new NoticeMemoirFileError()
  return memoir
}

export type PrintPreviewRequest = {
  /** Title of the preview window. */
  title: string
  /** File name used instead of a window on the phone apps. */
  fileName: string
  /** Builds the page. May take a while; the window is already open by then. */
  render: () => Promise<string>
  /** Print anyway after this long if the page never reports that it has loaded. */
  fallbackMs?: number
}

/**
 * Shows a page in a new window and opens the print dialog, or on the phone apps hands the page over
 * as a file. Returns false when the browser blocked the window.
 */
export async function openHtmlPrintPreview(request: PrintPreviewRequest): Promise<boolean> {
  if (isNativeMobile()) {
    await deliverTextFile(request.fileName, await request.render(), 'text/html')
    return true
  }

  // Open the window synchronously, before any await, so it still counts as part of
  // the click that asked for it and the popup blocker lets it through. Do not pass
  // 'noopener': that makes window.open return null and the page could never be written.
  const preview = window.open('', '_blank')
  if (!preview) {
    return false
  }

  try {
    preview.opener = null
  } catch {
    // Some browsers refuse; the window is still ours.
  }

  try {
    preview.document.title = request.title
    preview.document.body.textContent = 'Preparing print preview…'

    const html = await request.render()

    let printed = false
    const printOnce = () => {
      if (printed || preview.closed) {
        return
      }
      printed = true
      preview.focus()
      preview.print()
    }

    preview.document.open()
    preview.document.write(html)
    // document.open() clears listeners, so listen after writing and before closing.
    preview.addEventListener('load', printOnce, { once: true })
    preview.document.close()
    // Fallback in case the load event already fired or never arrives.
    window.setTimeout(printOnce, request.fallbackMs ?? 1500)
    return true
  } catch (error) {
    preview.close()
    throw error
  }
}

export async function openMemoirPrintPreview(memoir: Memoir, options: ExportVisualOptions = {}): Promise<boolean> {
  assertNotSealed(memoir)
  return openHtmlPrintPreview({
    title: memoir.title,
    fileName: buildMemoirFileName(memoir.title, 'html'),
    render: async () => {
      const themePalette = await resolveHtmlThemePalette(memoir)
      return renderMemoirHtml(memoir, { includeStamp: options.includeStamp, themePalette })
    },
  })
}

export {
  buildMemoirDiagnosticsExport,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
  type BinaryShareFile,
  type MemoirDiagnosticsExportPayload,
}
