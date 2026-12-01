import {
  buildDiagnosticsFileName,
  buildMemoirDiagnosticsExport,
  buildMemoirFileName,
  buildPortableMemoirArchive,
  buildPortableMemoirFileName,
  exportInstagramFeedSlides,
  parsePortableMemoirArchive,
  PORTABLE_MEMOIR_MIME,
  renderInstagramFeedSlideFiles,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
  type HtmlThemeOverride,
  type Memoir,
  type MemoirDiagnosticsExportPayload,
  type MemoirSlide,
  type Theme,
} from '../../../packages/memoir-core/index.mjs'
import {
  deliverBinaryFile,
  deliverBinaryFiles,
  deliverTextFile,
  isNativeMobile,
  type BinaryShareFile,
} from '../platform/export-adapter.ts'
import { deriveChromaThemeTokens, extractDayPalette } from './palette.ts'

export type ExportVisualOptions = {
  includeStamp?: boolean
}

export const EXPORT_STAMP_TEXT = 'Made with Memoir · memoir.memoir-press.workers.dev'
export const CANVAS_STORY_FONT = '"Newsreader Variable", "Iowan Old Style", Georgia, serif'
export const CANVAS_META_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'

type ExportPageStyle = {
  page: string
  ink: string
  inkSoft: string
  muted: string
  accent: string
  line: string
}

const EXPORT_PAGE_STYLES: Record<Exclude<Theme, 'photo-chroma'>, ExportPageStyle> = {
  'soft-archive': {
    page: '#fbf8f2',
    ink: '#1c1a17',
    inkSoft: '#403c36',
    muted: '#746d62',
    accent: '#2b4a96',
    line: 'rgba(28, 26, 23, .14)',
  },
  'noir-journal': {
    page: '#161513',
    ink: '#efe8dc',
    inkSoft: '#cfc7b9',
    muted: '#9d9588',
    accent: '#a9bcf5',
    line: 'rgba(239, 232, 220, .14)',
  },
  'film-notes': {
    page: '#eef2f6',
    ink: '#13284a',
    inkSoft: '#2b4064',
    muted: '#5d6f8a',
    accent: '#b0611c',
    line: 'rgba(19, 40, 74, .16)',
  },
}

async function resolvePhotoChroma(memoir: Memoir) {
  const { day } = await extractDayPalette(memoir.assets)
  return deriveChromaThemeTokens(day.swatches, memoir.accentColor)
}

export async function resolveExportPageStyle(memoir: Memoir): Promise<ExportPageStyle> {
  if (memoir.theme !== 'photo-chroma') {
    return EXPORT_PAGE_STYLES[memoir.theme] ?? EXPORT_PAGE_STYLES['soft-archive']
  }
  const chroma = await resolvePhotoChroma(memoir)
  return {
    page: chroma.paper,
    ink: chroma.ink,
    inkSoft: chroma.inkSoft,
    muted: chroma.muted,
    accent: chroma.accent,
    line: chroma.border,
  }
}

async function resolveHtmlThemePalette(memoir: Memoir): Promise<(HtmlThemeOverride & { inkSoft: string }) | undefined> {
  if (memoir.theme !== 'photo-chroma') {
    return undefined
  }
  const chroma = await resolvePhotoChroma(memoir)
  return {
    bg: chroma.canvas,
    paper: chroma.paper,
    card: chroma.surface,
    ink: chroma.ink,
    inkSoft: chroma.inkSoft,
    muted: chroma.muted,
    accent: chroma.accent,
    border: chroma.border,
  }
}

export async function exportMemoirHtml(memoir: Memoir, options: ExportVisualOptions = {}) {
  const themePalette = await resolveHtmlThemePalette(memoir)
  await deliverTextFile(
    buildMemoirFileName(memoir.title, 'html'),
    renderMemoirHtml(memoir, { includeStamp: options.includeStamp, themePalette }),
    'text/html',
  )
}

export async function exportPortableMemoir(memoir: Memoir) {
  await deliverBinaryFile(buildPortableMemoirFileName(memoir.title), buildPortableMemoirArchive(memoir), PORTABLE_MEMOIR_MIME)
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

function drawPagePhoto(
  context: CanvasRenderingContext2D,
  image: HTMLImageElement,
  x: number,
  y: number,
  width: number,
  height: number,
  style: ExportPageStyle,
) {
  context.save()
  const radius = Math.min(4, width / 2, height / 2)
  const right = x + width
  const bottom = y + height
  context.beginPath()
  context.moveTo(x + radius, y)
  context.arcTo(right, y, right, bottom, radius)
  context.arcTo(right, bottom, x, bottom, radius)
  context.arcTo(x, bottom, x, y, radius)
  context.arcTo(x, y, right, y, radius)
  context.closePath()
  if (style !== EXPORT_PAGE_STYLES['noir-journal']) {
    context.shadowColor = 'rgba(28, 26, 23, .15)'
    context.shadowBlur = 12
    context.shadowOffsetY = 4
    context.fillStyle = style.page
    context.fill()
  }
  context.shadowColor = 'transparent'
  context.clip()
  drawCroppedImage(context, image, x, y, width, height)
  context.restore()
}

function drawExportCredit(context: CanvasRenderingContext2D, x: number, y: number, color: string) {
  context.fillStyle = color
  context.font = `17px ${CANVAS_META_FONT}`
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
  includeStamp = true,
): Promise<Uint8Array> {
  const canvas = document.createElement('canvas')
  canvas.width = slide.width
  canvas.height = slide.height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new Error('instagram-slide-canvas-unavailable')
  }

  const [image] = await Promise.all([
    loadImage(slide.asset.dataUrl),
    loadCanvasStoryFonts(
      [`500 52px ${CANVAS_STORY_FONT}`, `30px ${CANVAS_STORY_FONT}`],
      `${slide.rawCaption} ${slide.rawBody}…`,
    ),
  ])

  const margin = 64
  const contentWidth = slide.width - margin * 2
  const photoTop = 58
  const photoHeight = 788
  const metaTop = photoTop + photoHeight + 28
  const captionTop = metaTop + 36
  const captionLineHeight = 55
  const bodyLineHeight = 45

  context.fillStyle = style.page
  context.fillRect(0, 0, slide.width, slide.height)
  drawPagePhoto(context, image, margin, photoTop, contentWidth, photoHeight, style)

  context.textBaseline = 'top'
  context.fillStyle = style.muted
  context.font = `22px ${CANVAS_META_FONT}`
  context.fillText(`${slide.index} of ${slide.count}`, margin, metaTop)

  context.fillStyle = style.ink
  context.font = `500 52px ${CANVAS_STORY_FONT}`
  const captionLines = wrapCanvasText(context, slide.rawCaption, contentWidth, 3)
  captionLines.forEach((line, index) => {
    context.fillText(line, margin, captionTop + index * captionLineHeight)
  })

  const bodyTop = captionTop + captionLines.length * captionLineHeight + 10
  context.fillStyle = style.inkSoft
  context.font = `30px ${CANVAS_STORY_FONT}`
  wrapCanvasText(context, slide.rawBody, contentWidth, 5).forEach((line, index) => {
    context.fillText(line, margin, bodyTop + index * bodyLineHeight)
  })

  if (includeStamp) {
    drawExportCredit(context, margin, slide.height - 39, style.muted)
  }

  return canvasToPngBytes(canvas)
}

export async function prepareInstagramSlideFiles(
  memoir: Memoir,
  options: ExportVisualOptions = {},
): Promise<BinaryShareFile[]> {
  const includeStamp = options.includeStamp !== false
  const style = await resolveExportPageStyle(memoir)
  const renderSlide = (slide: MemoirSlide) => renderInstagramSlidePng(slide, style, includeStamp)
  return renderInstagramFeedSlideFiles(memoir, { renderSlide })
}

export async function exportInstagramSlides(memoir: Memoir, options: ExportVisualOptions = {}) {
  const includeStamp = options.includeStamp !== false
  const style = await resolveExportPageStyle(memoir)
  const renderSlide = (slide: MemoirSlide) => renderInstagramSlidePng(slide, style, includeStamp)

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
  const includeStamp = options.includeStamp !== false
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
  const [style, images] = await Promise.all([
    resolveExportPageStyle(memoir),
    Promise.all(memoir.assets.map((asset) => loadImage(asset.dataUrl))),
    loadCanvasStoryFonts(
      [`500 76px ${CANVAS_STORY_FONT}`, `italic 36px ${CANVAS_STORY_FONT}`],
      `${memoir.title} ${quote}…`,
    ),
  ])

  const margin = 68
  const contentWidth = width - margin * 2
  const titleTop = 65
  const titleLineHeight = 79
  ctx.fillStyle = style.page
  ctx.fillRect(0, 0, width, height)
  ctx.textBaseline = 'top'

  ctx.fillStyle = style.ink
  ctx.font = `500 76px ${CANVAS_STORY_FONT}`
  const titleLines = wrapCanvasText(ctx, memoir.title, contentWidth, 2)
  titleLines.forEach((line, index) => {
    ctx.fillText(line, margin, titleTop + index * titleLineHeight)
  })

  const count = images.length
  const dateText = new Date(memoir.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
  const voice = memoir.tone.charAt(0).toUpperCase() + memoir.tone.slice(1)
  const metaTop = titleTop + titleLines.length * titleLineHeight + 12
  ctx.fillStyle = style.muted
  ctx.font = `24px ${CANVAS_META_FONT}`
  ctx.fillText(`${dateText} · ${count} ${count === 1 ? 'photo' : 'photos'} · ${voice}`, margin, metaTop)
  ctx.fillStyle = style.line
  ctx.fillRect(margin, metaTop + 48, contentWidth, 1)

  ctx.font = `italic 36px ${CANVAS_STORY_FONT}`
  const quoteLines = wrapCanvasText(ctx, quote, contentWidth - 24, 3)
  const quoteLineHeight = 46
  const quoteHeight = quoteLines.length * quoteLineHeight
  const quoteGap = quoteLines.length ? 36 : 0
  const creditTop = height - margin
  const footerTop = includeStamp ? creditTop - 28 : creditTop

  const gridTop = metaTop + 72
  const cols = count <= 4 ? 2 : 3
  const rows = Math.max(1, Math.ceil(count / cols))
  const gridHeight = footerTop - quoteGap - quoteHeight - gridTop
  const gap = Math.min(14, gridHeight / (rows * 5))
  const cellWidth = (contentWidth - gap * (cols - 1)) / cols
  const cellHeight = Math.min(cellWidth * 1.1, (gridHeight - gap * (rows - 1)) / rows)

  images.forEach((image, index) => {
    const col = index % cols
    const row = Math.floor(index / cols)
    const rowCount = Math.min(cols, count - row * cols)
    const rowOffset = (cols - rowCount) * (cellWidth + gap) / 2
    const x = margin + rowOffset + col * (cellWidth + gap)
    const y = gridTop + row * (cellHeight + gap)
    drawPagePhoto(ctx, image, x, y, cellWidth, cellHeight, style)
  })

  if (quoteLines.length) {
    const quoteTop = gridTop + rows * cellHeight + (rows - 1) * gap + quoteGap
    ctx.fillStyle = style.accent
    ctx.fillRect(margin, quoteTop, 2, quoteHeight)
    ctx.fillStyle = style.inkSoft
    quoteLines.forEach((line, index) => {
      ctx.fillText(line, margin + 24, quoteTop + index * quoteLineHeight)
    })
  }

  if (includeStamp) {
    drawExportCredit(ctx, margin, creditTop, style.muted)
  }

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
  await deliverTextFile(
    buildDiagnosticsFileName(memoir.title),
    renderMemoirDiagnosticsJson(memoir),
    'application/json;charset=utf-8',
  )
}

export async function importPortableMemoirFile(file: File): Promise<Memoir> {
  const result = parsePortableMemoirArchive(await file.arrayBuffer())
  return result.memoir
}

export async function openMemoirPrintPreview(memoir: Memoir, options: ExportVisualOptions = {}): Promise<boolean> {
  if (isNativeMobile()) {
    const themePalette = await resolveHtmlThemePalette(memoir)
    const html = renderMemoirHtml(memoir, { includeStamp: options.includeStamp, themePalette })
    await deliverTextFile(buildMemoirFileName(memoir.title, 'html'), html, 'text/html')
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
    preview.document.title = memoir.title
    preview.document.body.textContent = 'Preparing print preview…'

    const themePalette = await resolveHtmlThemePalette(memoir)
    const html = renderMemoirHtml(memoir, { includeStamp: options.includeStamp, themePalette })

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
    window.setTimeout(printOnce, 1500)
    return true
  } catch (error) {
    preview.close()
    throw error
  }
}

export {
  buildMemoirDiagnosticsExport,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
  type BinaryShareFile,
  type MemoirDiagnosticsExportPayload,
}
