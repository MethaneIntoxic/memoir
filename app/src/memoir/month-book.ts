import {
  escapeHtml,
  formatDay,
  memoirDay,
  renderMemoirArticle,
  renderMemoirPageStyles,
  todayDay,
} from '../../../packages/memoir-core/index.mjs'
import { isSealed } from './capsule.ts'
import { NEUTRAL_DAY, type DayColour } from './day-colour.ts'
import { compareMemoirsNewestFirst } from './day-date.ts'
import type { Memoir } from './types.ts'

/** A month written as YYYY-MM. */
export type MonthKey = string

/** Longest side, in pixels, of a photo in the book. Photos already smaller are left as they are. */
export const BOOK_PHOTO_LONGEST_SIDE = 1600
export const BOOK_PHOTO_JPEG_QUALITY = 0.82

const MONTH_PATTERN = /^(\d{4})-(\d{2})$/
const HEX_PATTERN = /^#[0-9a-f]{6}$/i

export const MONTH_BOOK_EMPTY = 'month-book-empty'

/** What a book is made of: a month, a trip, a person's or a place's days, or a year. */
export type BookSpec = {
  title: string
  fileName: string
  /** The days, in the order they are printed. */
  memoirs: ReadonlyArray<Memoir>
}

/** The book of one month: its memoirs, oldest first. */
export function monthBook(memoirs: ReadonlyArray<Memoir>, month: MonthKey, today: string = todayDay()): BookSpec {
  return { title: formatMonthBookHeading(month), fileName: buildMonthBookFileName(month), memoirs: selectMonthMemoirs(memoirs, month, today) }
}

/** The month if it is a real month written as YYYY-MM, else null. */
export function normalizeMonth(value: unknown): MonthKey | null {
  if (typeof value !== 'string') return null
  const match = MONTH_PATTERN.exec(value)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  return year >= 1900 && year <= 9999 && month >= 1 && month <= 12 ? value : null
}

/** "November 2026", or '' when the month is not a real month. */
export function formatMonthBookHeading(month: MonthKey): string {
  const valid = normalizeMonth(month)
  return valid ? formatDay(`${valid}-01`, 'en-GB', { calendar: 'gregory', month: 'long', year: 'numeric' }) : ''
}

/** "memoir-2026-11.html" */
export function buildMonthBookFileName(month: MonthKey): string {
  return `memoir-${normalizeMonth(month) ?? 'month'}.html`
}

/** "1 day", "12 days" */
export function describeBookDays(count: number): string {
  return `${count} ${count === 1 ? 'day' : 'days'}`
}

/** A record the book can print: it has a day, a title, text sections and a list of photos. */
export function isReadable(memoir: Memoir | null | undefined): memoir is Memoir {
  return (
    typeof memoir === 'object'
    && memoir !== null
    && typeof memoir.title === 'string'
    && typeof memoir.tone === 'string'
    && Array.isArray(memoir.sections)
    && Array.isArray(memoir.assets)
  )
}

export function compareOldestFirst(a: Memoir, b: Memoir): number {
  const dayA = memoirDay(a)
  const dayB = memoirDay(b)
  if (dayA !== dayB) return dayA < dayB ? -1 : 1
  const timeA = Date.parse(a.createdAt)
  const timeB = Date.parse(b.createdAt)
  const delta = (Number.isNaN(timeA) ? 0 : timeA) - (Number.isNaN(timeB) ? 0 : timeB)
  if (delta !== 0) return delta
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/**
 * The memoirs whose day falls in `month`, oldest day first like a book. Days come from memoirDay(),
 * never from createdAt alone. Memoirs without a usable day and unreadable records are left out, and so
 * are sealed memoirs (the book does not mention them, and a month with only sealed days has no book).
 */
export function selectMonthMemoirs(
  memoirs: ReadonlyArray<Memoir>,
  month: MonthKey,
  today: string = todayDay(),
): Memoir[] {
  const valid = normalizeMonth(month)
  if (!valid) return []
  const prefix = `${valid}-`
  return memoirs
    .filter((memoir) => isReadable(memoir) && !isSealed(memoir, today) && memoirDay(memoir).startsWith(prefix))
    .sort(compareOldestFirst)
}

/**
 * For each day, the id of the memoir the Year view shows for it: the first of that day in the
 * Year view's own order (newest written first). The cover strip uses these colours.
 */
export function dayLeaderIds(memoirs: ReadonlyArray<Memoir>): Set<string> {
  const leaders = new Map<string, Memoir>()
  for (const memoir of [...memoirs].sort(compareMemoirsNewestFirst)) {
    const day = memoirDay(memoir)
    if (!leaders.has(day)) leaders.set(day, memoir)
  }
  return new Set([...leaders.values()].map((memoir) => memoir.id))
}

/** How many separate days a list of memoirs covers. */
export function countDays(memoirs: ReadonlyArray<Memoir>): number {
  return new Set(memoirs.map((memoir) => memoirDay(memoir))).size
}

/** The size a photo takes in the book: shrunk to the longest side, never enlarged. */
export function bookPhotoSize(
  width: number,
  height: number,
  longestSide: number = BOOK_PHOTO_LONGEST_SIDE,
): { width: number; height: number; scaled: boolean } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return null
  const longest = Math.max(width, height)
  if (longest <= longestSide) return { width: Math.round(width), height: Math.round(height), scaled: false }
  const scale = longestSide / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scaled: true,
  }
}

function safeHex(value: string, fallback: string): string {
  return HEX_PATTERN.test(value) ? value : fallback
}

function dayColourStyle(day: DayColour): string {
  return [
    `--day-fill:${safeHex(day.fill, NEUTRAL_DAY.fill)}`,
    `--day-on-fill:${safeHex(day.onFill, NEUTRAL_DAY.onFill)}`,
    `--day-ink:${safeHex(day.ink, NEUTRAL_DAY.ink)}`,
    `--day-ink-dark:${safeHex(day.inkDark, NEUTRAL_DAY.inkDark)}`,
  ].join(';')
}

const BOOK_CSS = `
        .book-cover { padding-block: 24px 0; border-top: 2px solid var(--ink); }
        .book-title { color: var(--ink); font-size: var(--type-date); font-stretch: 62%; font-weight: 900; line-height: .82; }
        .book-cover .meta { margin-top: 16px; }
        .book-cover .day-strip { margin-top: 24px; }
        .memoir-day { --day-text: var(--day-ink); margin-top: 64px; padding-top: 24px; border-top: 2px solid var(--ink); }
        @media screen and (prefers-color-scheme: dark) { .memoir-day { --day-text: var(--day-ink-dark); } }
        @media print {
          .book-cover { break-inside: avoid; padding-top: 0; border-top: 0; }
          .book-title { font-size: 72pt; }
          .memoir-day { break-before: page; margin-top: 0; padding-top: 0; border-top: 0; }
        }`

/** One day of the book: the memoir rendered as in its own export, coloured by its own day. */
export function renderMonthBookDay(memoir: Memoir, day: DayColour, options: { includeStamp?: boolean } = {}): string {
  const article = renderMemoirArticle(memoir, {
    themePalette: { ...day },
    headingLevel: 2,
    includeStamp: options.includeStamp === true,
  })
  return `<article class="memoir-day" style="${dayColourStyle(day)}">
        ${article}
      </article>`
}

export type MonthBookDay = {
  /** The memoir's day, YYYY-MM-DD. */
  day: string
  /** The day's colour for the cover strip. */
  fill: string
  /** True for the memoir the cover strip takes this day's colour from (see dayLeaderIds). */
  leader?: boolean
  /** Markup from renderMonthBookDay. */
  markup: string
}

export function renderMonthBookDocument(month: MonthKey, days: ReadonlyArray<MonthBookDay>): string {
  const valid = normalizeMonth(month)
  if (!valid) throw new Error(MONTH_BOOK_EMPTY)
  return renderBookDocument(formatMonthBookHeading(valid), days)
}

/** Wraps rendered days in the book page: cover first, then each day. */
export function renderBookDocument(title: string, days: ReadonlyArray<MonthBookDay>): string {
  if (days.length === 0) throw new Error(MONTH_BOOK_EMPTY)

  const heading = escapeHtml(title)
  // One block per calendar day, in date order, in the colour the Year view shows for that day.
  const seen = new Set<string>()
  const leaderOf = new Map<string, MonthBookDay>()
  for (const entry of days) {
    seen.add(entry.day)
    if (entry.leader || !leaderOf.has(entry.day)) leaderOf.set(entry.day, entry)
  }
  const strip = [...seen]
    .map((day) => leaderOf.get(day) as MonthBookDay)
    .map((entry) => `<span style="background:${safeHex(entry.fill, NEUTRAL_DAY.fill)}"></span>`)
    .join('')

  return `<!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>${heading}</title>
      <style>${renderMemoirPageStyles(undefined, BOOK_CSS)}</style>
    </head>
    <body>
      <main class="memoir-page">
        <header class="book-cover">
          <h1 class="book-title">${heading}</h1>
          <p class="meta">${describeBookDays(seen.size)}</p>
          <div class="day-strip" aria-hidden="true">${strip}</div>
        </header>
        ${days.map((entry) => entry.markup).join('\n      ')}
      </main>
    </body>
  </html>`
}

export type MonthBook = {
  html: string
  fileName: string
  title: string
  /** Separate calendar days in the book. */
  dayCount: number
  memoirCount: number
}

/**
 * The whole book from memoirs already held in memory. `dayColour` supplies each memoir's colour.
 * Throws MONTH_BOOK_EMPTY when the month has no memoirs.
 */
export function buildMonthBook(input: {
  memoirs: ReadonlyArray<Memoir>
  month: MonthKey
  dayColour: (memoir: Memoir) => DayColour
  includeStamp?: boolean
}): MonthBook {
  const month = normalizeMonth(input.month)
  const selected = month ? selectMonthMemoirs(input.memoirs, month) : []
  if (!month || selected.length === 0) throw new Error(MONTH_BOOK_EMPTY)

  const leaders = dayLeaderIds(selected)
  const days = selected.map((memoir, index): MonthBookDay => {
    const colour = input.dayColour(memoir)
    return {
      day: memoirDay(memoir),
      fill: colour.fill,
      leader: leaders.has(memoir.id),
      markup: renderMonthBookDay(memoir, colour, { includeStamp: input.includeStamp === true && index === selected.length - 1 }),
    }
  })

  return {
    html: renderMonthBookDocument(month, days),
    fileName: buildMonthBookFileName(month),
    title: formatMonthBookHeading(month),
    dayCount: countDays(selected),
    memoirCount: selected.length,
  }
}
