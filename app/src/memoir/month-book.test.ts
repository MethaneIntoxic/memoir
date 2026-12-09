import assert from 'node:assert/strict'
import test from 'node:test'
import { NEUTRAL_DAY, type DayColour } from './day-colour.ts'
import { renderMemoirHtml } from './export.ts'
import { buildYear } from './year.ts'
import {
  BOOK_PHOTO_LONGEST_SIDE,
  MONTH_BOOK_EMPTY,
  bookPhotoSize,
  buildMonthBook,
  buildMonthBookFileName,
  dayLeaderIds,
  countDays,
  formatMonthBookHeading,
  normalizeMonth,
  renderMonthBookDay,
  renderMonthBookDocument,
  selectMonthMemoirs,
} from './month-book.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const WEST = { zone: 'America/Los_Angeles', offsetMinutes: 420 }
const EAST = { zone: 'Pacific/Kiritimati', offsetMinutes: -840 }

function inZone<T>(zone: { zone: string; offsetMinutes: number }, run: () => T): T {
  const original = process.env.TZ
  process.env.TZ = zone.zone
  try {
    assert.equal(new Date(2026, 6, 14, 12).getTimezoneOffset(), zone.offsetMinutes, `time zone ${zone.zone} did not apply`)
    return run()
  } finally {
    if (original === undefined) delete process.env.TZ
    else process.env.TZ = original
  }
}

function makeMemoir(id: string, createdAt: string, dayDate?: string, patch: Partial<Memoir> = {}): Memoir {
  return {
    ...createSampleMemoir(),
    id,
    title: `Memoir ${id}`,
    createdAt,
    updatedAt: createdAt,
    ...(dayDate !== undefined ? { dayDate } : {}),
    ...patch,
  }
}

function colour(fill: string): DayColour {
  return { ...NEUTRAL_DAY, fill, ink: fill, inkDark: fill, swatches: [fill] }
}

const FILLS: Record<string, string> = {
  a: '#aa0000',
  b: '#00aa00',
  c: '#0000aa',
  d: '#aaaa00',
}

function coverStrip(html: string): string[] {
  const cover = html.slice(html.indexOf('<header class="book-cover">'), html.indexOf('</header>'))
  return [...cover.matchAll(/background:(#[0-9a-f]{6})/gi)].map((match) => match[1] as string)
}

test('selectMonthMemoirs orders by the memoir day, oldest first, not by when it was written', () => {
  const memoirs = [
    makeMemoir('late-day', '2026-11-02T08:00:00.000Z', '2026-11-20'),
    // Written last, but about the first of the month.
    makeMemoir('written-last', '2026-12-30T08:00:00.000Z', '2026-11-01'),
    makeMemoir('middle', '2026-11-30T08:00:00.000Z', '2026-11-10'),
    makeMemoir('same-day-later', '2026-11-10T20:00:00.000Z', '2026-11-10'),
    makeMemoir('same-day-earlier', '2026-11-10T07:00:00.000Z', '2026-11-10'),
  ]
  const before = memoirs.map((memoir) => memoir.id)

  const picked = selectMonthMemoirs(memoirs, '2026-11')

  assert.deepEqual(
    picked.map((memoir) => memoir.id),
    ['written-last', 'same-day-earlier', 'same-day-later', 'middle', 'late-day'],
  )
  assert.deepEqual(memoirs.map((memoir) => memoir.id), before, 'the archive order is not changed')
})

test('selectMonthMemoirs keeps only the month, including its first and last day', () => {
  const memoirs = [
    makeMemoir('oct-31', '2026-10-31T12:00:00.000Z', '2026-10-31'),
    makeMemoir('nov-01', '2026-11-01T12:00:00.000Z', '2026-11-01'),
    makeMemoir('nov-30', '2026-11-30T12:00:00.000Z', '2026-11-30'),
    makeMemoir('dec-01', '2026-12-01T12:00:00.000Z', '2026-12-01'),
    makeMemoir('nov-2025', '2025-11-15T12:00:00.000Z', '2025-11-15'),
    makeMemoir('undated', 'not a date'),
  ]

  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-11').map((memoir) => memoir.id), ['nov-01', 'nov-30'])
  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-10').map((memoir) => memoir.id), ['oct-31'])
  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-02'), [])
  assert.deepEqual(selectMonthMemoirs(memoirs, '2026-13'), [])
  assert.deepEqual(selectMonthMemoirs(memoirs, 'November'), [])
})

test('a memoir without a typed day belongs to the local day it was written, in any time zone', () => {
  // 12:00 UTC on 30 Nov is already 1 Dec in Kiritimati (UTC+14) and still 30 Nov in Los Angeles.
  const written = makeMemoir('no-day', '2026-11-30T12:00:00.000Z')
  const early = makeMemoir('west-edge', '2026-12-01T03:00:00.000Z')

  inZone(EAST, () => {
    assert.deepEqual(selectMonthMemoirs([written], '2026-11'), [])
    assert.deepEqual(selectMonthMemoirs([written], '2026-12').map((memoir) => memoir.id), ['no-day'])
  })
  inZone(WEST, () => {
    assert.deepEqual(selectMonthMemoirs([written], '2026-11').map((memoir) => memoir.id), ['no-day'])
    assert.deepEqual(selectMonthMemoirs([early], '2026-11').map((memoir) => memoir.id), ['west-edge'])
    assert.deepEqual(selectMonthMemoirs([early], '2026-12'), [])
  })
})

test('a typed day beats the time zone', () => {
  const typed = makeMemoir('typed', '2026-12-01T03:00:00.000Z', '2026-12-01')
  for (const zone of [WEST, EAST]) {
    inZone(zone, () => assert.deepEqual(selectMonthMemoirs([typed], '2026-12').map((memoir) => memoir.id), ['typed']))
  }
})

test('unreadable records are skipped', () => {
  const good = makeMemoir('good', '2026-11-05T12:00:00.000Z', '2026-11-05')
  const noSections = { ...makeMemoir('broken', '2026-11-06T12:00:00.000Z', '2026-11-06'), sections: undefined } as unknown as Memoir
  const noAssets = { ...makeMemoir('broken-2', '2026-11-07T12:00:00.000Z', '2026-11-07'), assets: 'nope' } as unknown as Memoir
  const notObject = null as unknown as Memoir

  const book = buildMonthBook({
    memoirs: [noSections, good, noAssets, notObject],
    month: '2026-11',
    dayColour: () => colour(FILLS.a as string),
  })

  assert.equal(book.memoirCount, 1)
  assert.equal(book.dayCount, 1)
  assert.match(book.html, /Memoir good/)
  assert.doesNotMatch(book.html, /broken/)
})

test('an empty month is refused', () => {
  const memoirs = [makeMemoir('dec', '2026-12-05T12:00:00.000Z', '2026-12-05')]
  const dayColour = () => colour(FILLS.a as string)

  assert.throws(() => buildMonthBook({ memoirs, month: '2026-11', dayColour }), { message: MONTH_BOOK_EMPTY })
  assert.throws(() => buildMonthBook({ memoirs: [], month: '2026-11', dayColour }), { message: MONTH_BOOK_EMPTY })
  assert.throws(() => buildMonthBook({ memoirs, month: '2026-13', dayColour }), { message: MONTH_BOOK_EMPTY })
  assert.throws(() => renderMonthBookDocument('2026-11', []), { message: MONTH_BOOK_EMPTY })
})

test('the cover shows the month, the number of days and the day colours in date order', () => {
  const memoirs = [
    makeMemoir('c', '2026-11-01T09:00:00.000Z', '2026-11-25'),
    makeMemoir('a', '2026-11-26T09:00:00.000Z', '2026-11-03'),
    makeMemoir('d', '2026-11-27T09:00:00.000Z', '2026-11-25'),
    makeMemoir('b', '2026-11-02T09:00:00.000Z', '2026-11-14'),
  ]

  const book = buildMonthBook({
    memoirs,
    month: '2026-11',
    dayColour: (memoir) => colour(FILLS[memoir.id] as string),
  })

  assert.equal(book.title, 'November 2026')
  assert.equal(book.fileName, 'memoir-2026-11.html')
  assert.equal(book.memoirCount, 4)
  assert.equal(book.dayCount, 3, 'two memoirs on one day are one day')
  assert.match(book.html, /<h1 class="book-title">November 2026<\/h1>/)
  assert.match(book.html, /<p class="meta">3 days<\/p>/)
  // 3 Nov (a), 14 Nov (b), 25 Nov (the newest written that day, d, as the Year view shows). One block per day.
  assert.deepEqual(coverStrip(book.html), [FILLS.a, FILLS.b, FILLS.d])
})

test('the cover strip takes the colour of each day from the memoir the Year view shows for that day', () => {
  const memoirs = [
    makeMemoir('a', '2026-11-25T08:00:00.000Z', '2026-11-25'),
    makeMemoir('b', '2026-11-25T21:00:00.000Z', '2026-11-25'),
    makeMemoir('c', '2026-11-25T14:00:00.000Z', '2026-11-25'),
    makeMemoir('d', '2026-11-26T09:00:00.000Z', '2026-11-26'),
  ]
  const november = buildYear(memoirs, 2026, 'en-GB')[10]
  const shownByYearView = november?.days.filter((entry) => entry.memoirs.length > 0).map((entry) => entry.memoirs[0]?.id)

  assert.deepEqual(shownByYearView, ['b', 'd'])
  assert.deepEqual([...dayLeaderIds(selectMonthMemoirs(memoirs, '2026-11'))].sort(), ['b', 'd'])
  const book = buildMonthBook({ memoirs, month: '2026-11', dayColour: (memoir) => colour(FILLS[memoir.id] as string) })
  assert.deepEqual(coverStrip(book.html), [FILLS.b, FILLS.d])
})

test('the cover counts a single day in the singular', () => {
  const book = buildMonthBook({
    memoirs: [makeMemoir('a', '2026-11-03T09:00:00.000Z', '2026-11-03')],
    month: '2026-11',
    dayColour: () => colour(FILLS.a as string),
  })
  assert.match(book.html, /<p class="meta">1 day<\/p>/)
})

test('each day follows the cover in date order, once, with its own colour', () => {
  const memoirs = [
    makeMemoir('b', '2026-11-14T09:00:00.000Z', '2026-11-14'),
    makeMemoir('a', '2026-11-03T09:00:00.000Z', '2026-11-03'),
  ]
  const { html } = buildMonthBook({
    memoirs,
    month: '2026-11',
    dayColour: (memoir) => colour(FILLS[memoir.id] as string),
  })

  const days = [...html.matchAll(/<article class="memoir-day" style="([^"]+)">/g)]
  assert.equal(days.length, 2)
  assert.match(days[0]?.[1] as string, /--day-fill:#aa0000/)
  assert.match(days[1]?.[1] as string, /--day-fill:#00aa00/)
  assert.ok(html.indexOf('datetime="2026-11-03"') < html.indexOf('datetime="2026-11-14"'))
  assert.equal(html.match(/<h1[ >]/g)?.length, 1, 'only the cover is a level one heading')
  assert.equal(html.match(/<h2 class="title">/g)?.length, 2, 'each day title is a level two heading')
  assert.match(html, /<h3 class="chapter-title">/)
  assert.match(html, /\.memoir-day \{ break-before: page;/, 'a page break between days in print')
  assert.match(html, /<html lang="en">/)
})

test('a day in the book carries the same chapters as its own export', () => {
  const memoir = makeMemoir('own', '2026-11-03T09:00:00.000Z', '2026-11-03', { notes: 'A note for later.' })
  const own = renderMemoirHtml(memoir)
  const day = renderMonthBookDay(memoir, colour(FILLS.a as string))

  for (const text of [
    memoir.title,
    memoir.summary,
    memoir.quote,
    'A note for later.',
    ...memoir.sections.flatMap((section) => [section.caption, section.body]),
  ]) {
    assert.ok(own.includes(text), `own export has ${text}`)
    assert.ok(day.includes(text), `book day has ${text}`)
  }
  assert.equal(day.match(/<li class="chapter">/g)?.length, 3)
  assert.equal(day.match(/<img /g)?.length, own.match(/<img /g)?.length)
  assert.match(day, /<time datetime="2026-11-03">Tue 3 Nov<\/time>/)
})

test('hostile text is escaped in every part of the book', () => {
  const memoir = makeMemoir('evil', '2026-11-03T09:00:00.000Z', '2026-11-03', {
    title: '<script>alert("title")</script>',
    summary: '<img src=x onerror=alert(1)>',
    quote: '"><svg onload=alert(2)>',
    notes: '<b>note</b> & more',
    musicCue: '<i>cue</i>',
  })
  memoir.sections[0] = {
    ...memoir.sections[0],
    caption: '</h3><script>alert(3)</script>',
    body: `<a href="javascript:alert(4)">x</a> 'quoted' & "double"`,
  } as Memoir['sections'][number]

  const { html } = buildMonthBook({ memoirs: [memoir], month: '2026-11', dayColour: () => colour(FILLS.a as string) })

  assert.doesNotMatch(html, /<script>alert/)
  assert.doesNotMatch(html, /<img src=x/)
  assert.doesNotMatch(html, /<svg onload/)
  assert.doesNotMatch(html, /<a href="javascript:/)
  assert.doesNotMatch(html, /<b>note<\/b>/)
  assert.match(html, /&lt;script&gt;alert\(&quot;title&quot;\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(html, /&lt;\/h3&gt;&lt;script&gt;alert\(3\)&lt;\/script&gt;/)
  assert.match(html, /&#39;quoted&#39; &amp; &quot;double&quot;/)
  assert.match(html, /<title>November 2026<\/title>/)
})

test('a colour that is not a hex value never reaches the page', () => {
  const memoir = makeMemoir('odd', '2026-11-03T09:00:00.000Z', '2026-11-03')
  const hostile = { ...NEUTRAL_DAY, fill: 'red;}</style><script>x()</script>', onFill: 'url(x)', ink: '}', inkDark: '{' }

  const { html } = buildMonthBook({ memoirs: [memoir], month: '2026-11', dayColour: () => hostile })

  assert.doesNotMatch(html, /<script>x\(\)/)
  assert.doesNotMatch(html, /url\(x\)/)
  assert.match(html, /--day-fill:#3a3a38/)
})

test('the credit line is added once, after the last day', () => {
  const memoirs = [
    makeMemoir('a', '2026-11-03T09:00:00.000Z', '2026-11-03'),
    makeMemoir('b', '2026-11-04T09:00:00.000Z', '2026-11-04'),
  ]
  const input = { memoirs, month: '2026-11', dayColour: () => colour(FILLS.a as string) }

  assert.equal(buildMonthBook({ ...input, includeStamp: true }).html.match(/class="credit"/g)?.length, 1)
  assert.doesNotMatch(buildMonthBook(input).html, /class="credit"/)
})

test('month helpers', () => {
  assert.equal(normalizeMonth('2026-11'), '2026-11')
  for (const value of ['2026-00', '2026-13', '26-11', '2026-1', '2026-11-01', '1899-12', '', null, undefined, 202611]) {
    assert.equal(normalizeMonth(value), null, String(value))
  }
  assert.equal(formatMonthBookHeading('2026-02'), 'February 2026')
  assert.equal(formatMonthBookHeading('nope'), '')
  assert.equal(buildMonthBookFileName('2026-11'), 'memoir-2026-11.html')
  assert.equal(buildMonthBookFileName('bad'), 'memoir-month.html')
  assert.equal(countDays([]), 0)
})

test('book photos are shrunk to the longest side and never enlarged', () => {
  assert.equal(BOOK_PHOTO_LONGEST_SIDE, 1600)
  assert.deepEqual(bookPhotoSize(960, 720), { width: 960, height: 720, scaled: false })
  assert.deepEqual(bookPhotoSize(1600, 900), { width: 1600, height: 900, scaled: false })
  assert.deepEqual(bookPhotoSize(4000, 3000), { width: 1600, height: 1200, scaled: true })
  assert.deepEqual(bookPhotoSize(3000, 6000), { width: 800, height: 1600, scaled: true })
  assert.deepEqual(bookPhotoSize(10000, 1), { width: 1600, height: 1, scaled: true })
  assert.equal(bookPhotoSize(0, 100), null)
  assert.equal(bookPhotoSize(Number.NaN, 100), null)
  assert.equal(bookPhotoSize(100, Number.POSITIVE_INFINITY), null)
})
