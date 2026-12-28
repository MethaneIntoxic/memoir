import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

// Contract for the interface described in docs/16-interface-design.md.

const read = (relative) => readFile(new URL(`../app/src/${relative}`, import.meta.url), 'utf8')

const UI_DIR = new URL('../app/src/memoir/ui/', import.meta.url)

async function readUiSources() {
  const names = (await readdir(UI_DIR)).filter((name) => name.endsWith('.tsx'))
  return Promise.all(names.map(async (name) => ({ name, source: await readFile(new URL(name, UI_DIR), 'utf8') })))
}

test('tokens define a black-and-white day book chrome with light and dark modes', async () => {
  const tokens = await read('index.css')

  assert.match(tokens, /:root\s*\{[^}]*--paper:/s)
  assert.match(tokens, /--font: 'Archivo Variable'/)
  assert.match(tokens, /@media \(prefers-color-scheme: dark\)/)
  assert.match(tokens, /\.day\s*\{[^}]*--day-text:/s)
  assert.doesNotMatch(tokens, /stamp-shadow|newsreader/i)
})

test('the only colour comes from a day, and the shell carries none', async () => {
  const [looks, shell, dayColour] = await Promise.all([
    read('styles/looks.css'),
    read('memoir/ui/MemoirShell.tsx'),
    read('memoir/day-colour.ts'),
  ])

  assert.match(looks, /\.memoir-page\s*\{[^}]*--page-bg:/s)
  assert.match(dayColour, /export function deriveDayColour/)
  assert.doesNotMatch(shell, /theme-|--day-/)
})

test('shell has a header with library, settings and new memoir, and no bottom bar or status strip', async () => {
  const [shell, shellCss] = await Promise.all([read('memoir/ui/MemoirShell.tsx'), read('styles/shell.css')])

  assert.match(shell, /<header className="app-header">/)
  assert.match(shell, /Library/)
  assert.match(shell, /Settings/)
  assert.match(shell, /New<span className="nav-text"> memoir<\/span>/)
  assert.match(shell, /inert=\{isModalOpen \? true : undefined\}/)
  assert.match(shell, /aria-hidden=\{isModalOpen \? true : undefined\}/)
  assert.doesNotMatch(shell, /bottom-nav/)
  assert.doesNotMatch(shellCss, /bottom-nav/)
})

test('activity is announced to assistive tech without a visible status strip', async () => {
  const statusLine = await read('memoir/ui/StatusLine.tsx')

  assert.match(statusLine, /className="sr-only"/)
  assert.match(statusLine, /aria-live="polite"/)
})

test('create screen explains the minimum photo count and hides developer routing by default', async () => {
  const compose = await read('memoir/ui/ComposeScreen.tsx')

  assert.match(compose, /missingPhotoCount = Math\.max\(0, MIN_STORY_PHOTOS - selectedCount\)/)
  assert.match(compose, /disabled=\{missingPhotoCount > 0 \|\|/)
  assert.match(compose, /more photo/)
  assert.match(compose, /showAdvancedRuntimeSettings \? \(/)
})

test('replacing or closing unsaved work is confirmation-gated', async () => {
  const [app, unfinished] = await Promise.all([read('App.tsx'), read('memoir/ui/useUnfinishedWork.ts')])

  // Closing asks only while the copy of the unsaved work has not reached the device yet (docs/21).
  assert.match(app, /useUnfinishedWork\(extras, \{/)
  assert.match(unfinished, /window\.addEventListener\('beforeunload', onLeave\)/)
  assert.match(unfinished, /event\.preventDefault\(\)/)
  assert.match(app, /Discard unsaved changes and open this memoir\?/)
  assert.match(app, /Discard unsaved changes and start a new memoir\?/)
})

test('dialogs are modal and labelled', async () => {
  const [share, confirm] = await Promise.all([read('memoir/ui/ShareExportDialog.tsx'), read('memoir/ui/ConfirmClearDialog.tsx')])

  for (const source of [share, confirm]) {
    assert.match(source, /role="(dialog|alertdialog)"/)
    assert.match(source, /aria-modal="true"/)
    assert.match(source, /aria-labelledby=/)
  }
})

test('only months with memoirs offer a month book, and it opens a labelled modal dialog with both outputs', async () => {
  const [year, dialog, css] = await Promise.all([
    read('memoir/ui/YearView.tsx'),
    read('memoir/ui/MonthBookDialog.tsx'),
    read('styles/year.css'),
  ])

  // The button sits behind the same "has a memoir" check the day squares use, and names its month.
  assert.match(year, /bookMonths\.has\(month\.key\) \? \(\s*<button[^>]*className="link-btn year-month-book"/s)
  assert.match(year, /selectMonthMemoirs\(memoirs, month\.key, today\)\.length > 0/)
  assert.match(year, /includeStamp=\{includeExportStamp\}/)
  assert.match(year, /aria-label=\{`Make month book for \$\{month\.name\} \$\{yearHeading\}`\}/)
  assert.match(year, />\s*Make month book\s*</)
  assert.match(year, /<MonthBookDialog month=\{bookMonth\} memoirs=\{memoirs\}/)
  assert.match(css, /\.year-month-book\b/)

  // The dialog is a native modal: labelled, closed by Escape (cancel), with focus handed back by the opener.
  assert.match(dialog, /<dialog\b/)
  assert.match(dialog, /showModal\(\)/)
  assert.match(dialog, /aria-labelledby=/)
  assert.match(dialog, /onCancel=/)
  assert.match(dialog, /aria-label="Close"/)
  assert.match(dialog, /Save web page/)
  assert.match(dialog, /Print or save as PDF/)
  assert.match(dialog, /role="status"/)
  assert.match(dialog, /AbortController|cancelWork/)
  assert.match(year, /bookOpenerRef/)
})

test('the month book reuses the single-memoir page and the existing export routes, and never touches the model or the limit', async () => {
  const [book, bookExport, core] = await Promise.all([
    read('memoir/month-book.ts'),
    read('memoir/month-book-export.ts'),
    readFile(new URL('../packages/memoir-core/html.mjs', import.meta.url), 'utf8'),
  ])

  assert.match(book, /renderMemoirArticle/)
  assert.match(book, /renderMemoirPageStyles/)
  assert.match(core, /function renderMemoirArticle/)
  assert.match(bookExport, /deliverTextFile/)
  assert.match(bookExport, /openHtmlPrintPreview/)
  assert.match(bookExport, /resolveExportPageStyle/)
  for (const source of [book, bookExport]) {
    assert.doesNotMatch(source, /fetch\(|generation\.ts|usage\.ts|\/api\//)
  }
})

test('the interface speaks plainly: no film-lab costume vocabulary in visible copy', async () => {
  const banned = [
    /film stock/i,
    /pigment strip/i,
    /color dna/i,
    /\brebate\b/i,
    /safelight/i,
    /light table/i,
    /print lab/i,
    /order slip/i,
    /roll chroma/i,
    /issue 00/i,
    /vol\. 01/i,
    /\bEXP \{/,
    /romanticized/i,
  ]

  for (const { name, source } of await readUiSources()) {
    for (const pattern of banned) {
      assert.ok(!pattern.test(source), `${name} still uses ${pattern}`)
    }
  }
})

test('the editor has undo and redo, wired the way the history module expects', async () => {
  const [app, editor, history] = await Promise.all([read('App.tsx'), read('memoir/ui/EditorScreen.tsx'), read('memoir/edit-history.ts')])

  // Keyboard: one document listener, decided by historyShortcut, which leaves text fields to the browser.
  assert.match(editor, /historyShortcut\(/)
  assert.match(editor, /document\.addEventListener\('keydown', handleShortcut\)/)
  assert.match(editor, /document\.removeEventListener\('keydown', handleShortcut\)/)
  // Focus does not drop to the page when a history button turns itself off; a half-typed date does not outlive a history move.
  assert.match(editor, /focusAfterHistoryMove\(/)
  assert.match(editor, /setSeenDay\(storedDay\)/)
  // The only primary button in the editor is still Save.
  assert.equal(editor.match(/btn btn-primary/g)?.length, 1)

  // Every draft change goes through setDraft, which records edits and keeps history across saves.
  assert.match(app, /editHistory\.record\(prev, live, edit\)/)
  assert.match(app, /editHistory\.replace\(prev, live\)/)
  assert.match(app, /editHistory\.rebase\((options\.replaces \?\? )?savedFrom, saved\)/)
  // A rewrite that was running when the person moved through history is dropped.
  assert.match(app, /rewriteMayLand\(startedAt, editHistory\.epoch\(\)\)/)
  // The history is never written to storage.
  assert.doesNotMatch(history, /localStorage|indexedDB|sessionStorage/)
})
