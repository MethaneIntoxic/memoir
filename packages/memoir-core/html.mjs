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

const HTML_THEMES = {
  'soft-archive': {
    paper: '#fbf8f2',
    ink: '#1c1a17',
    inkSoft: '#403c36',
    muted: '#746d62',
    border: 'rgba(28, 26, 23, .14)',
    accent: '#2b4a96',
  },
  'noir-journal': {
    paper: '#161513',
    ink: '#efe8dc',
    inkSoft: '#cfc7b9',
    muted: '#9d9588',
    border: 'rgba(239, 232, 220, .14)',
    accent: '#a9bcf5',
  },
  'film-notes': {
    paper: '#eef2f6',
    ink: '#13284a',
    inkSoft: '#2b4064',
    muted: '#5d6f8a',
    border: 'rgba(19, 40, 74, .16)',
    accent: '#b0611c',
  },
  'photo-chroma': {
    paper: '#f3ede6',
    ink: '#1d1816',
    inkSoft: '#433a35',
    muted: '#6a5d58',
    border: 'rgba(29, 24, 22, .22)',
    accent: '#a3475a',
  },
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

function renderMemoirHtml(memoir, options = {}) {
  const includeStamp = options?.includeStamp !== false
  const palette = options?.themePalette || HTML_THEMES[memoir.theme] || HTML_THEMES['soft-archive']
  const assetMap = new Map(memoir.assets.map((asset) => [asset.id, asset]))
  const dateText = escapeHtml(
    new Date(memoir.createdAt).toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' }),
  )
  const count = memoir.sections.length
  const voice = escapeHtml(memoir.tone.charAt(0).toUpperCase() + memoir.tone.slice(1))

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

  const note = memoir.notes?.trim()
  const noteMarkup = note
    ? `
          <aside class="note">
            <h2>Your note</h2>
            <p>${escapeHtml(note)}</p>
          </aside>`
    : ''

  const sections = memoir.sections
    .map((section, index) => {
      const asset = assetMap.get(section.assetId)
      const caption = escapeHtml(section.caption)
      const photo = /^data:image\//i.test(asset?.dataUrl || '')
        ? `<figure><img class="photo" src="${escapeHtml(asset.dataUrl)}" alt="${caption}" /></figure>`
        : ''
      return `
          <li class="chapter">
            ${photo}
            <p class="meta">Chapter ${index + 1}</p>
            <h2>${caption}</h2>
            <p class="chapter-body">${escapeHtml(section.body)}</p>
          </li>`
    })
    .join('')

  const creditMarkup = includeStamp
    ? `
        <footer class="credit">Made with Memoir · <a href="${DEFAULT_STAMP_URL}" target="_blank" rel="noopener noreferrer">${DEFAULT_STAMP_LABEL}</a></footer>`
    : ''

  return `<!DOCTYPE html>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>${escapeHtml(memoir.title)}</title>
      <style>
        :root { --outer-bg: #f5f2ec; }
        @media (prefers-color-scheme: dark) { :root { --outer-bg: #151412; } }
        * { box-sizing: border-box; }
        body { margin: 0; background: var(--outer-bg); }
        .memoir-page {
          --page-bg: ${palette.paper};
          --page-ink: ${palette.ink};
          --page-ink-2: ${palette.inkSoft ?? palette.ink};
          --page-muted: ${palette.muted};
          --page-line: ${palette.border};
          --page-accent: ${palette.accent};
          --page-photo-shadow: ${memoir.theme === 'noir-journal' ? 'none' : '0 3px 12px rgba(28, 26, 23, .12)'};
          --page-story-font: 'Iowan Old Style', 'Palatino Linotype', Georgia, serif;
          --page-meta-font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
          min-height: 100vh;
          max-width: 760px;
          margin: 0 auto;
          padding: clamp(28px, 7vw, 64px) clamp(24px, 6vw, 64px);
          background: var(--page-bg);
          color: var(--page-ink);
          font: 18px/1.6 var(--page-story-font);
          overflow-wrap: anywhere;
        }
        .memoir-page :is(h1, h2, p, blockquote, figure) { margin: 0; }
        .memoir-page .meta,
        .memoir-page .credit,
        .memoir-page .note h2 {
          color: var(--page-muted);
          font: 13.5px/1.5 var(--page-meta-font);
        }
        .memoir-page h1 {
          max-width: 22ch;
          margin-top: 12px;
          font-size: clamp(2.25rem, 1.6rem + 3vw, 3.75rem);
          font-weight: 500;
          line-height: 1.05;
          text-wrap: balance;
        }
        .memoir-page :is(.summary, blockquote, .note, .chapter-body) {
          color: var(--page-ink-2);
          white-space: pre-line;
        }
        .memoir-page .summary { max-width: 38ch; margin-top: 16px; }
        .memoir-page blockquote {
          max-width: 38ch;
          margin-top: 24px;
          padding: 4px 0 4px 16px;
          border-inline-start: 2px solid var(--page-accent);
          font-style: italic;
        }
        .memoir-page .note { margin-top: 24px; }
        .memoir-page .note h2 { margin-bottom: 4px; font-weight: 600; }
        .memoir-page .soundtrack {
          margin-top: 24px;
          padding-block: 8px;
          border-block: 1px solid var(--page-line);
          color: var(--page-ink-2);
          font: 13.5px/1.5 var(--page-meta-font);
        }
        .memoir-page .soundtrack audio { display: block; width: 100%; margin-top: 8px; }
        .memoir-page a { color: inherit; text-underline-offset: .18em; }
        .memoir-page :focus-visible { outline: 2px solid var(--page-ink); outline-offset: 2px; }
        @media (pointer: coarse) {
          .memoir-page a { display: inline-flex; min-height: 44px; align-items: center; }
          .memoir-page .soundtrack audio { min-height: 44px; }
        }
        .memoir-page .chapters { margin: 48px 0 0; padding: 0; list-style: none; }
        .memoir-page .chapter + .chapter { margin-top: 48px; }
        .memoir-page .chapter figure { margin-bottom: 24px; }
        .memoir-page .photo {
          display: block;
          width: 100%;
          max-height: 80vh;
          object-fit: cover;
          border-radius: 3px;
          box-shadow: var(--page-photo-shadow);
        }
        .memoir-page .chapter h2 { margin-top: 8px; font-size: 26px; font-weight: 500; line-height: 1.15; }
        .memoir-page .chapter-body { margin-top: 8px; }
        .memoir-page .credit { margin-top: 48px; padding-top: 16px; border-top: 1px solid var(--page-line); }
        @page { size: auto; margin: 16mm; }
        @media print {
          body { background: white; }
          .memoir-page {
            --page-bg: white;
            --page-ink: #1c1a17;
            --page-ink-2: #403c36;
            --page-muted: #625b51;
            --page-line: rgba(28, 26, 23, .2);
            --page-accent: #403c36;
            --page-photo-shadow: none;
            min-height: 0;
            max-width: none;
            padding: 0;
            font-size: 11pt;
          }
          .memoir-page h1 { font-size: 30pt; }
          .memoir-page .chapter h2 { font-size: 17pt; }
          .memoir-page :is(.meta, .credit, .note h2, .soundtrack) { font-size: 9pt; }
          .memoir-page .chapters,
          .memoir-page .chapter + .chapter { margin-top: 9mm; }
          .memoir-page :is(.chapter, .note, blockquote, .credit) { break-inside: avoid; }
          .memoir-page .chapter figure { margin-bottom: 4mm; }
          .memoir-page .photo { width: auto; max-width: 100%; max-height: 145mm; object-fit: contain; }
          .memoir-page .soundtrack audio { display: none; }
          .memoir-page a { display: inline; min-height: 0; text-decoration: none; }
        }
      </style>
    </head>
    <body>
      <main class="memoir-page">
        <header class="cover">
          <p class="meta"><time datetime="${escapeHtml(memoir.createdAt)}">${dateText}</time> · ${count} ${count === 1 ? 'photo' : 'photos'} · ${voice}</p>
          <h1>${escapeHtml(memoir.title)}</h1>
          <p class="summary">${escapeHtml(memoir.summary)}</p>
          ${memoir.quote ? `<blockquote>${escapeHtml(memoir.quote)}</blockquote>` : ''}${noteMarkup}${soundtrackMarkup}
        </header>
        <ol class="chapters" role="list">${sections}
        </ol>${creditMarkup}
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
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
}
