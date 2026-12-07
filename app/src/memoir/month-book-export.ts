import { deliverTextFile, isNativeMobile } from '../platform/export-adapter.ts'
import { type DayColour } from './day-colour.ts'
import { memoirDay } from './day-date.ts'
import { openHtmlPrintPreview, resolveExportPageStyle } from './export.ts'
import {
  BOOK_PHOTO_JPEG_QUALITY,
  MONTH_BOOK_EMPTY,
  bookPhotoSize,
  buildMonthBookFileName,
  dayLeaderIds,
  formatMonthBookHeading,
  normalizeMonth,
  renderMonthBookDay,
  renderMonthBookDocument,
  selectMonthMemoirs,
  type MonthBookDay,
  type MonthKey,
} from './month-book.ts'
import type { Asset, Memoir } from './types.ts'

/** The phone share bridge refuses files over 48 MB. Stay a little under it. */
export const MONTH_BOOK_NATIVE_LIMIT = 46 * 1024 * 1024
export const MONTH_BOOK_TOO_LARGE = 'month-book-too-large'
export const MONTH_BOOK_CANCELLED = 'month-book-cancelled'

export type MonthBookOptions = {
  includeStamp?: boolean
  signal?: AbortSignal
  /** Called after each memoir is prepared: `done` of `total`. */
  onProgress?: (done: number, total: number) => void
}

function cancelled(): Error {
  const error = new Error(MONTH_BOOK_CANCELLED)
  error.name = 'AbortError'
  return error
}

export function isMonthBookCancelled(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.message === MONTH_BOOK_CANCELLED)
}

function throwIfCancelled(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw cancelled()
}

/**
 * Lets the page paint and answer clicks between days. Not a timer: the print window is a new tab, which
 * hides this one, and browsers slow timers in a hidden tab to about one a second.
 */
function nextTask(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
  if (typeof scheduler?.yield === 'function') return scheduler.yield()
  return new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    channel.port2.postMessage(null)
  })
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('month-book-image-load-failed'))
    image.src = dataUrl
  })
}

/**
 * The photo as the book carries it. A photo already within BOOK_PHOTO_LONGEST_SIDE is kept exactly as
 * stored, so a photo is never re-encoded for nothing. A larger one is shrunk and saved as a JPEG; the
 * canvas and the decoded image are let go as soon as the data is read back. A photo that cannot be
 * decoded is kept as it is.
 */
export async function prepareBookPhoto(asset: Asset): Promise<Asset> {
  if (!/^data:image\//i.test(asset.dataUrl)) return asset
  const stored = bookPhotoSize(asset.width, asset.height)
  if (stored && !stored.scaled) return asset

  let image: HTMLImageElement | null = null
  let canvas: HTMLCanvasElement | null = null
  try {
    image = await loadImage(asset.dataUrl)
    const size = bookPhotoSize(image.naturalWidth, image.naturalHeight)
    if (!size?.scaled) return asset

    canvas = document.createElement('canvas')
    canvas.width = size.width
    canvas.height = size.height
    const context = canvas.getContext('2d')
    if (!context) return asset
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, size.width, size.height)
    context.drawImage(image, 0, 0, size.width, size.height)
    const dataUrl = canvas.toDataURL('image/jpeg', BOOK_PHOTO_JPEG_QUALITY)
    return dataUrl.length < asset.dataUrl.length ? { ...asset, dataUrl, width: size.width, height: size.height } : asset
  } catch {
    return asset
  } finally {
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
    if (image) image.src = ''
  }
}

/**
 * Builds the month's book page. Days are handled one at a time: colour, photos, markup. Only the
 * finished markup of a day is kept, so the full-size memoirs are not all held at once.
 */
export async function renderMonthBookPage(
  memoirs: ReadonlyArray<Memoir>,
  month: MonthKey,
  options: MonthBookOptions = {},
): Promise<{ html: string; fileName: string; title: string }> {
  const valid = normalizeMonth(month)
  const selected = valid ? selectMonthMemoirs(memoirs, valid) : []
  if (!valid || selected.length === 0) throw new Error(MONTH_BOOK_EMPTY)

  const leaders = dayLeaderIds(selected)
  const days: MonthBookDay[] = []
  options.onProgress?.(0, selected.length)
  for (const [index, memoir] of selected.entries()) {
    throwIfCancelled(options.signal)
    const style = await resolveExportPageStyle(memoir)
    const day: DayColour = style.day
    const assets: Asset[] = []
    for (const asset of memoir.assets) {
      throwIfCancelled(options.signal)
      assets.push(await prepareBookPhoto(asset))
    }
    days.push({
      day: memoirDay(memoir),
      fill: day.fill,
      leader: leaders.has(memoir.id),
      markup: renderMonthBookDay({ ...memoir, assets }, day, {
        includeStamp: options.includeStamp === true && index === selected.length - 1,
      }),
    })
    options.onProgress?.(index + 1, selected.length)
    await nextTask()
  }
  throwIfCancelled(options.signal)

  const html = renderMonthBookDocument(valid, days)
  // The phone share bridges count bytes, not characters.
  if (isNativeMobile() && new Blob([html]).size > MONTH_BOOK_NATIVE_LIMIT) throw new Error(MONTH_BOOK_TOO_LARGE)
  return { html, fileName: buildMonthBookFileName(valid), title: formatMonthBookHeading(valid) }
}

/** Saves the month's book as one web page, the same way a single memoir's web page is saved. */
export async function exportMonthBookHtml(
  memoirs: ReadonlyArray<Memoir>,
  month: MonthKey,
  options: MonthBookOptions = {},
) {
  const book = await renderMonthBookPage(memoirs, month, options)
  throwIfCancelled(options.signal)
  await deliverTextFile(book.fileName, book.html, 'text/html')
}

/** Opens the print dialog for the month's book. Returns false when the browser blocked the window. */
export async function openMonthBookPrintPreview(
  memoirs: ReadonlyArray<Memoir>,
  month: MonthKey,
  options: MonthBookOptions = {},
): Promise<boolean> {
  const valid = normalizeMonth(month)
  return openHtmlPrintPreview({
    title: valid ? formatMonthBookHeading(valid) : 'Month book',
    fileName: buildMonthBookFileName(month),
    // A month of photos takes longer to lay out than one day.
    fallbackMs: 10_000,
    render: async () => (await renderMonthBookPage(memoirs, month, options)).html,
  })
}
