import { formatDayHeading, memoirDay } from './dates.mjs'
import { describeCompany, describeFeeling, parseOwnWords } from './schema.mjs'

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function slugifyTitle(title) {
  return String(title || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function buildMemoirFileName(title, extension = 'html') {
  return `${slugifyTitle(title) || 'memoir'}.${extension}`
}

function buildDiagnosticsFileName(title) {
  return `${slugifyTitle(title) || 'memoir'}-diagnostics.json`
}

function buildPortableMemoirFileName(title) {
  return buildMemoirFileName(title, 'memoir')
}

function paletteHex(value) {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined
}

const DEFAULT_STAMP_URL = 'https://memoir.memoir-press.workers.dev/'
const DEFAULT_STAMP_LABEL = 'memoir.memoir-press.workers.dev'

function safeHttpHref(url) {
  try {
    const parsed = new URL(String(url || ''))
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : ''
  } catch {
    return ''
  }
}

function dayPaletteValues(palette) {
  const fill = paletteHex(palette?.fill)
  const dayFill = fill ?? '#3a3a38'
  const swatches = Array.isArray(palette?.swatches) ? palette.swatches.filter(paletteHex) : []
  return {
    dayFill,
    dayOnFill: (fill && paletteHex(palette.onFill)) ?? '#ffffff',
    dayInk: (fill && paletteHex(palette.ink)) ?? '#3a3a38',
    dayInkDark: (fill && paletteHex(palette.inkDark)) ?? '#c9c9c4',
    strip: (swatches.length ? swatches : [dayFill])
      .map((swatch) => `<span style="background:${swatch}"></span>`)
      .join(''),
  }
}

/**
 * The inside of one memoir page: header, quote, note, soundtrack, chapters and the day strip.
 * renderMemoirHtml wraps it in a page; the month book wraps one per day. headingLevel is the
 * level of the memoir title (chapters and the note sit one level below).
 */
function renderMemoirArticle(memoir, options = {}) {
  const includeStamp = options?.includeStamp === true
  const { strip } = dayPaletteValues(options?.themePalette)
  const titleTag = `h${Math.min(5, Math.max(1, Math.trunc(options?.headingLevel) || 1))}`
  const subTag = `h${Number(titleTag.slice(1)) + 1}`
  const assetMap = new Map(memoir.assets.map((asset) => [asset.id, asset]))
  const day = memoirDay(memoir)
  const dateText = escapeHtml(formatDayHeading(day))
  const count = memoir.sections.length
  const voice = escapeHtml(memoir.tone.charAt(0).toUpperCase() + memoir.tone.slice(1))
  const felt = describeFeeling(memoir.feeling)
  const company = describeCompany(memoir)

  const track = memoir.musicTrack
  const safeTrackUrl = track?.kind === 'link' ? safeHttpHref(track.url) : ''
  const hasAudio = track?.kind === 'audio' && typeof track.dataUrl === 'string' && track.dataUrl.startsWith('data:audio/')
  const soundtrackName = hasAudio
    ? track.name || memoir.musicCue || 'Attached audio'
    : memoir.musicCue || (safeTrackUrl && track.name)
  const soundtrackLabel = escapeHtml(soundtrackName)
  const soundtrackMarkup = soundtrackName
    ? `
          <div class="soundtrack">
            <span>Soundtrack · ${safeTrackUrl
              ? `<a href="${escapeHtml(safeTrackUrl)}" target="_blank" rel="noopener noreferrer">${soundtrackLabel}</a>`
              : soundtrackLabel}</span>${hasAudio
                ? `
            <audio controls preload="metadata" src="${escapeHtml(track.dataUrl)}" aria-label="${soundtrackLabel}"></audio>`
                : ''}
          </div>`
    : ''

  // The person's own line, kept as typed: escaped, with its line breaks. Nothing is written when there is none.
  const ownWords = parseOwnWords(memoir.ownWords)
  const ownWordsMarkup = ownWords
    ? `
          <aside class="note own-words">
            <${subTag} class="note-title">In your words</${subTag}>
            <p>${escapeHtml(ownWords).replaceAll('\n', '<br>')}</p>
          </aside>`
    : ''

  const note = memoir.notes?.trim()
  const noteMarkup = note
    ? `
          <aside class="note">
            <${subTag} class="note-title">Your note</${subTag}>
            <p>${escapeHtml(note)}</p>
          </aside>`
    : ''

  const sections = memoir.sections
    .map((section, index) => {
      const asset = assetMap.get(section.assetId)
      const caption = escapeHtml(section.caption)
      const photo = /^data:image\//i.test(asset?.dataUrl || '')
        ? `<figure><img class="photo" src="${escapeHtml(asset.dataUrl)}" alt="${caption || `Photo ${index + 1}`}" /></figure>`
        : ''
      return `
          <li class="chapter">
            <div class="chapter-copy">
              <p class="chapter-number" aria-hidden="true">${index + 1}</p>
              <div>
                ${caption.trim() ? `<${subTag} class="chapter-title">${caption}</${subTag}>` : ''}
                ${section.body.trim() ? `<p class="chapter-body">${escapeHtml(section.body)}</p>` : ''}
              </div>
            </div>
            ${photo}
          </li>`
    })
    .join('')

  const creditMarkup = includeStamp
    ? `
        <p class="credit">Made with Memoir · <a href="${DEFAULT_STAMP_URL}" target="_blank" rel="noopener noreferrer">${DEFAULT_STAMP_LABEL}</a></p>`
    : ''

  return `<header class="cover">
          ${dateText ? `<p class="date"><time datetime="${day}">${dateText}</time></p>` : ''}
          <${titleTag} class="title">${escapeHtml(memoir.title)}</${titleTag}>
          <p class="meta">${count} ${count === 1 ? 'photo' : 'photos'} · ${voice}${felt ? ` · ${felt}` : ''}</p>${company ? `
          <p class="meta">${escapeHtml(company)}</p>` : ''}
          ${memoir.summary.trim() ? `<p class="summary">${escapeHtml(memoir.summary)}</p>` : ''}
        </header>
        ${memoir.quote ? `<blockquote>${escapeHtml(memoir.quote)}</blockquote>` : ''}${ownWordsMarkup}${noteMarkup}${soundtrackMarkup}
        <ol class="chapters" role="list">${sections}
        </ol>
        <footer>
          <div class="day-strip" aria-hidden="true">${strip}</div>${creditMarkup}
        </footer>`
}

/** The page styles. `extraCss` is appended after them (the month book adds its own rules). */
function renderMemoirPageStyles(palette, extraCss = '') {
  const { dayFill, dayOnFill, dayInk, dayInkDark } = dayPaletteValues(palette)
  return `
        :root {
          color-scheme: light;
          --paper: #ffffff;
          --ink: #0e0e0e;
          --muted: #6b6b67;
          --rule: rgba(14, 14, 14, .16);
          --day-fill: ${dayFill};
          --day-on-fill: ${dayOnFill};
          --day-text: ${dayInk};
          --font: 'Archivo', 'Arial Narrow', 'Roboto Condensed', system-ui, sans-serif;
          --type-date: clamp(4.5rem, 3rem + 6vw, 8rem);
          --type-title: clamp(1.75rem, 1.3rem + 1.6vw, 2.5rem);
          --type-caption: clamp(1.375rem, 1.15rem + .8vw, 1.75rem);
          --gutter: 16px;
        }
        @media screen and (prefers-color-scheme: dark) {
          :root {
            color-scheme: dark;
            --paper: #0e0e0e;
            --ink: #f4f4f2;
            --muted: #9a9a95;
            --rule: rgba(244, 244, 242, .16);
            --day-text: ${dayInkDark};
          }
        }
        * { box-sizing: border-box; }
        body { margin: 0; background: var(--paper); color: var(--ink); font: 1.0625rem/1.6 var(--font); }
        .memoir-page { max-width: 960px; margin: 0 auto; padding: var(--gutter); overflow-wrap: anywhere; }
        :is(h1, h2, h3, p, blockquote, figure, ol) { margin: 0; }
        .cover { background: var(--day-fill); color: var(--day-on-fill); padding: var(--gutter); }
        .date, .chapter-number { font-stretch: 62%; font-weight: 900; line-height: .82; }
        .date { font-size: var(--type-date); text-transform: uppercase; }
        .title { margin-top: 16px; font-size: var(--type-title); font-stretch: 75%; font-weight: 800; line-height: .98; }
        .meta, .credit, .note-title, .soundtrack { font-size: .8125rem; font-weight: 600; }
        .meta { margin-top: 8px; font-variant-numeric: tabular-nums; }
        :is(.summary, blockquote, .note p, .chapter-body) { white-space: pre-line; }
        .summary { margin-top: 16px; }
        blockquote {
          font-stretch: 80%;
          margin-block: 24px;
          padding-inline-start: 16px;
          border-inline-start: 4px solid var(--day-text);
          font-size: 1.375rem;
        }
        .note, .soundtrack { padding-block: 12px; border-top: 1px solid var(--rule); }
        .note-title { color: var(--muted); margin-bottom: 4px; }
        .soundtrack audio { display: block; width: 100%; margin-top: 8px; }
        a { color: inherit; text-underline-offset: .18em; }
        :focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
        @media (pointer: coarse) {
          a { display: inline-flex; min-height: 44px; align-items: center; }
          .soundtrack audio { min-height: 44px; }
        }
        .chapters { margin-top: 32px; padding: 0; list-style: none; border-top: 2px solid var(--ink); }
        .chapter { padding-block: 24px; border-bottom: 1px solid var(--rule); }
        .chapter-copy { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 16px; }
        .chapter-number { color: var(--day-text); font-size: 4rem; }
        .chapter-title { font-size: var(--type-caption); font-stretch: 80%; font-weight: 750; line-height: 1.02; }
        .chapter-body { margin-top: 8px; }
        .chapter figure { min-width: 0; margin-top: 16px; }
        .photo { display: block; width: 100%; max-height: 80vh; object-fit: cover; }
        footer { margin-top: 24px; }
        .day-strip { display: flex; height: 8px; }
        .day-strip span { flex: 1; }
        .credit { margin-top: 16px; color: var(--muted); }
        @media screen and (min-width: 720px) { :root { --gutter: 24px; } }
        @media screen and (min-width: 1024px) {
          :root { --gutter: 32px; }
          .chapter:has(figure) {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: var(--gutter);
          }
          .chapter figure { margin: 0; }
          .chapter:nth-child(even) figure { grid-column: 1; grid-row: 1; }
          .chapter:nth-child(even):has(figure) .chapter-copy { grid-column: 2; grid-row: 1; }
        }
        @page { size: auto; margin: 16mm; }
        @media print {
          body { font-size: 11pt; }
          .memoir-page { max-width: none; padding: 0; }
          .cover, .day-strip { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
          .date { font-size: 48pt; }
          .title { font-size: 24pt; }
          .chapter-title { font-size: 17pt; }
          .chapter-number { font-size: 38pt; }
          :is(.meta, .credit, .note-title, .soundtrack) { font-size: 9pt; }
          .chapters { margin-top: 6mm; }
          :is(.cover, .chapter, .note, blockquote, footer) { break-inside: avoid; }
          .chapter { padding-block: 4mm; }
          .chapter figure { margin-top: 4mm; }
          .photo { width: auto; max-width: 100%; max-height: 145mm; object-fit: contain; }
          .soundtrack audio { display: none; }
          a { display: inline; min-height: 0; text-decoration: none; }
        }
${extraCss}
      `
}

function renderMemoirHtml(memoir, options = {}) {
  return `<!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>${escapeHtml(memoir.title)}</title>
      <style>${renderMemoirPageStyles(options?.themePalette)}</style>
    </head>
    <body>
      <main class="memoir-page">
        ${renderMemoirArticle(memoir, options)}
      </main>
    </body>
  </html>`
}

function buildMemoirDiagnosticsExport(memoir) {
  return {
    memoirId: memoir.id,
    title: memoir.title,
    createdAt: memoir.createdAt,
    updatedAt: memoir.updatedAt,
    tone: memoir.tone,
    theme: memoir.theme,
    assetCount: memoir.assets.length,
    assets: memoir.assets.map((asset) => ({
      id: asset.id,
      name: asset.name,
      width: asset.width,
      height: asset.height,
    })),
    diagnostics: memoir.diagnostics,
    prototype: {
      storage: 'browser-indexeddb',
      encryptedAtRest: false,
      exportFormats: ['memoir', 'html', 'print-pdf', 'instagram-slides', 'contact-sheet-png', 'cinema-reel-video'],
    },
  }
}

function renderMemoirDiagnosticsJson(memoir) {
  return `${JSON.stringify(buildMemoirDiagnosticsExport(memoir), null, 2)}\n`
}

export {
  buildDiagnosticsFileName,
  buildMemoirDiagnosticsExport,
  buildMemoirFileName,
  buildPortableMemoirFileName,
  escapeHtml,
  renderMemoirArticle,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
  renderMemoirPageStyles,
}
