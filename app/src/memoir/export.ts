import {
  buildDiagnosticsFileName,
  buildMemoirDiagnosticsExport,
  buildMemoirFileName,
  buildPortableMemoirArchive,
  buildPortableMemoirFileName,
  exportInstagramFeedSlides,
  INSTAGRAM_FEED_SLIDE_HEIGHT,
  INSTAGRAM_FEED_SLIDE_WIDTH,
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
import { CANVAS_HEADING_SCALE, drawTextLines, wrapCanvasText } from './canvas-text.ts'
import { deriveDayColour, type DayColour } from './day-colour.ts'
import { formatDayDate, memoirDay } from './day-date.ts'
import { sharedFileDetails, withoutPeople, detailsLine, hasDayDetails, type DayDetails } from './day-details.ts'
import { POSTER_HEIGHT, POSTER_WIDTH, layoutDayCard, layoutPoster, type DayCardSpec, type PosterFonts } from './day-layout.ts'
import { extractDayPalette } from './palette.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'

export type ExportVisualOptions = {
  includeStamp?: boolean
}

export const EXPORT_STAMP_TEXT = 'Made with Memoir · memoir.memoir-press.workers.dev'
export const CANVAS_STORY_FONT = '"Archivo Variable", Archivo, "Arial Narrow", sans-serif'
export const CANVAS_META_FONT = CANVAS_STORY_FONT
export { CANVAS_HEADING_SCALE, wrapCanvasText }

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
  // A web page is made to be sent on, so it leaves out the people, as the poster and the images do. The print view does not.
  await deliverTextFile(
    buildMemoirFileName(memoir.title, 'html'),
    renderMemoirHtml(withoutPeople(memoir), { includeStamp: options.includeStamp, themePalette }),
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
  // A chapter with no words gives its room to the photo.
  const hasWords = slide.rawCaption.trim() !== '' || slide.rawBody.trim() !== ''
  const photoHeight = hasWords ? 744 : slide.height - headerHeight - (includeStamp ? 70 : 40) - 24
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

/** How the closing image of the carousel sets the title, the own words and the line of feeling and names. */
export function slideCardSpec(width: number, maxHeight: number): DayCardSpec {
  return {
    width,
    maxHeight,
    title: { font: `900 52px ${CANVAS_STORY_FONT}`, lineHeight: 54, maxLines: 2, scale: CANVAS_HEADING_SCALE },
    words: { sizes: [60, 54, 48, 42, 36, 32], fontFor: (size) => `400 ${size}px ${CANVAS_STORY_FONT}`, lineHeightRatio: 1.4 },
    details: { font: `600 30px ${CANVAS_META_FONT}`, lineHeight: 42, maxLines: 3 },
    gap: 36,
  }
}

/**
 * The carousel's last image, made only when the day has own words, a feeling, people or places: the date as on the
 * other images, the title, the own words as large as they fit, and one line of feeling and names.
 */
async function renderDayCardPng(
  memoir: Pick<Memoir, 'title'>,
  details: DayDetails,
  style: ExportPageStyle,
  date: string,
  includeStamp: boolean,
): Promise<Uint8Array> {
  const canvas = document.createElement('canvas')
  canvas.width = INSTAGRAM_FEED_SLIDE_WIDTH
  canvas.height = INSTAGRAM_FEED_SLIDE_HEIGHT
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('instagram-slide-canvas-unavailable')
  }

  const dateFont = `900 72px ${CANVAS_STORY_FONT}`
  const creditFont = `600 17px ${CANVAS_META_FONT}`
  const margin = 64
  const contentWidth = INSTAGRAM_FEED_SLIDE_WIDTH - margin * 2
  const headerHeight = 112
  const contentTop = headerHeight + 72
  const ruleTop = INSTAGRAM_FEED_SLIDE_HEIGHT - (includeStamp ? 70 : 40)
  const spec = slideCardSpec(contentWidth, ruleTop - 48 - contentTop)
  await loadCanvasStoryFonts(
    [dateFont, spec.title.font, spec.words.fontFor(spec.words.sizes[0]!), spec.details.font, ...(includeStamp ? [creditFont] : [])],
    `${date} ${memoir.title} ${detailsLine(details)} ${details.ownWords} ${includeStamp ? EXPORT_STAMP_TEXT : ''}`,
  )

  context.textBaseline = 'top'
  const card = layoutDayCard(context, memoir.title, details, spec)
  // The block sits a little above the middle of the space between the date and the footer, so a short card does not hang from the top.
  const blockTop = contentTop + Math.max(0, Math.floor((spec.maxHeight - card.height) / 2.4))

  context.fillStyle = style.page
  context.fillRect(0, 0, INSTAGRAM_FEED_SLIDE_WIDTH, INSTAGRAM_FEED_SLIDE_HEIGHT)
  context.fillStyle = style.day.fill
  context.fillRect(0, 0, INSTAGRAM_FEED_SLIDE_WIDTH, headerHeight)
  context.fillStyle = style.day.onFill
  context.font = dateFont
  drawCanvasHeading(context, [date], margin, 20, 0)

  context.fillStyle = style.ink
  context.font = spec.title.font
  drawCanvasHeading(context, card.titleLines, margin, blockTop + card.titleTop, spec.title.lineHeight)
  if (card.words.lines.length) {
    context.fillStyle = style.ink
    context.font = spec.words.fontFor(card.words.size)
    drawTextLines(context, card.words.lines, margin, blockTop + card.words.top, card.words.lineHeight, contentWidth, card.words.direction)
  }
  if (card.detailLines.length) {
    context.fillStyle = style.accent
    context.font = spec.details.font
    card.detailLines.forEach((line, index) => {
      context.fillText(line, margin, blockTop + card.detailsTop + index * spec.details.lineHeight)
    })
  }

  context.fillStyle = style.line
  context.fillRect(margin, ruleTop, contentWidth, 1)
  if (includeStamp) {
    drawExportCredit(context, margin, ruleTop + 15, style.muted)
  }
  drawDayColourStrip(context, style.day, 0, INSTAGRAM_FEED_SLIDE_HEIGHT - 8, INSTAGRAM_FEED_SLIDE_WIDTH)

  return canvasToPngBytes(canvas)
}

/**
 * What the carousel adds to the photo images: a closing card when there is something to put on it, else nothing.
 * Returns the `renderDayCard` option of the carousel builders.
 */
function dayCardRenderer(memoir: Memoir, style: ExportPageStyle, date: string, includeStamp: boolean) {
  const details = sharedFileDetails(memoir)
  if (!hasDayDetails(details)) return undefined
  return () => renderDayCardPng(memoir, details, style, date, includeStamp)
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
  return renderInstagramFeedSlideFiles(memoir, { renderSlide, renderDayCard: dayCardRenderer(memoir, style, date, includeStamp) })
}

export async function exportInstagramSlides(memoir: Memoir, options: ExportVisualOptions = {}) {
  assertNotSealed(memoir)
  const includeStamp = options.includeStamp === true
  const style = await resolveExportPageStyle(memoir)
  const date = formatExportDate(memoirDay(memoir))
  const renderSlide = (slide: MemoirSlide) => renderInstagramSlidePng(slide, style, date, includeStamp)
  const renderDayCard = dayCardRenderer(memoir, style, date, includeStamp)

  if (isNativeMobile()) {
    const files = await renderInstagramFeedSlideFiles(memoir, { renderSlide, renderDayCard })
    await deliverBinaryFiles(files)
    return
  }

  const bytes = await exportInstagramFeedSlides(memoir, { renderSlide, renderDayCard })
  await deliverBinaryFile(buildMemoirFileName(memoir.title, 'instagram-slides.zip'), bytes, 'application/zip')
}

/** The fonts the poster uses, as canvas font strings. */
export function posterFonts(): PosterFonts & { date: string; credit: string } {
  return {
    date: `900 124px ${CANVAS_STORY_FONT}`,
    title: `900 64px ${CANVAS_STORY_FONT}`,
    meta: `600 24px ${CANVAS_META_FONT}`,
    quote: `400 34px ${CANVAS_STORY_FONT}`,
    words: (size) => `400 ${size}px ${CANVAS_STORY_FONT}`,
    credit: `600 17px ${CANVAS_META_FONT}`,
  }
}

/** The line the poster sets under the grid for the story: the quote in quotation marks, or the summary. */
export function posterQuoteText(memoir: Pick<Memoir, 'quote' | 'summary'>): string {
  return memoir.quote ? `“${memoir.quote}”` : memoir.summary
}

/** "3 photos · Romantic", the poster's line under the title. */
export function posterMetaText(memoir: Pick<Memoir, 'assets' | 'tone'>): string {
  const count = memoir.assets.length
  const voice = memoir.tone.charAt(0).toUpperCase() + memoir.tone.slice(1)
  return `${count} ${count === 1 ? 'photo' : 'photos'} · ${voice}`
}

export async function prepareContactSheetPosterFile(
  memoir: Memoir,
  options: ExportVisualOptions = {},
): Promise<BinaryShareFile> {
  assertNotSealed(memoir)
  const includeStamp = options.includeStamp === true
  const details = sharedFileDetails(memoir)
  const width = POSTER_WIDTH
  const height = POSTER_HEIGHT
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    throw new Error('poster-canvas-unavailable')
  }

  const quote = posterQuoteText(memoir)
  const date = formatExportDate(memoirDay(memoir))
  const meta = posterMetaText(memoir)
  const fonts = posterFonts()
  const [style, images] = await Promise.all([
    resolveExportPageStyle(memoir),
    Promise.all(memoir.assets.map((asset) => loadImage(asset.dataUrl))),
    loadCanvasStoryFonts(
      [fonts.date, fonts.title, fonts.meta, fonts.quote, fonts.words(30), ...(includeStamp ? [fonts.credit] : [])],
      `${date} ${memoir.title} ${meta} ${quote}… ${detailsLine(details)} ${details.ownWords} ${includeStamp ? EXPORT_STAMP_TEXT : ''}`,
    ),
  ])

  ctx.textBaseline = 'top'
  const layout = layoutPoster(
    ctx,
    { title: memoir.title, meta, quote, photoCount: images.length, details, includeStamp },
    fonts,
  )
  const { margin, contentWidth } = layout

  ctx.fillStyle = style.page
  ctx.fillRect(0, 0, width, height)
  ctx.fillStyle = style.day.fill
  ctx.fillRect(0, 0, width, layout.headerHeight)
  ctx.fillStyle = style.day.onFill
  ctx.font = fonts.date
  drawCanvasHeading(ctx, [date], margin, 32, 0)
  ctx.font = fonts.title
  drawCanvasHeading(ctx, layout.titleLines, margin, layout.titleTop, layout.titleLineHeight)
  ctx.font = fonts.meta
  layout.metaLines.forEach((line, index) => {
    ctx.fillText(line, margin, layout.metaTop + index * layout.metaLineHeight)
  })

  const count = images.length
  images.forEach((image, index) => {
    const col = index % layout.cols
    const row = Math.floor(index / layout.cols)
    const rowCount = Math.min(layout.cols, count - row * layout.cols)
    const rowOffset = (layout.cols - rowCount) * (layout.cellWidth + layout.gap) / 2
    const x = margin + rowOffset + col * (layout.cellWidth + layout.gap)
    const y = layout.gridTop + row * (layout.cellHeight + layout.gap)
    drawCroppedImage(ctx, image, x, y, layout.cellWidth, layout.cellHeight)
  })

  if (layout.words.lines.length) {
    ctx.fillStyle = style.ink
    ctx.fillRect(margin, layout.words.ruleTop, contentWidth, 2)
    ctx.font = fonts.words(layout.words.size)
    drawTextLines(ctx, layout.words.lines, margin, layout.words.top, layout.words.lineHeight, contentWidth, layout.words.direction)
  }

  if (layout.quoteLines.length) {
    ctx.fillStyle = style.accent
    ctx.fillRect(margin, layout.quoteTop, 6, layout.quoteHeight)
    ctx.fillStyle = style.inkSoft
    ctx.font = fonts.quote
    layout.quoteLines.forEach((line, index) => {
      ctx.fillText(line, margin + 26, layout.quoteTop + index * layout.quoteLineHeight)
    })
  }

  ctx.fillStyle = style.line
  ctx.fillRect(margin, layout.footerTop, contentWidth, 1)
  if (includeStamp) {
    drawExportCredit(ctx, margin, layout.footerTop + 15, style.muted)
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
