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

test('tokens define light and dark chrome without stamp shadows', async () => {
  const tokens = await read('index.css')

  assert.match(tokens, /:root\s*\{[^}]*--bg:/s)
  assert.match(tokens, /--font-story:\s*'Newsreader Variable'/)
  assert.match(tokens, /@media \(prefers-color-scheme: dark\)/)
  assert.doesNotMatch(tokens, /stamp-shadow/)
})

test('memoir looks are scoped to the page, not the app chrome', async () => {
  const [looks, shell] = await Promise.all([read('styles/looks.css'), read('memoir/ui/MemoirShell.tsx')])

  for (const theme of ['soft-archive', 'noir-journal', 'film-notes']) {
    assert.match(looks, new RegExp(`\\.memoir-page\\.theme-${theme}\\s*\\{[^}]*--page-bg:`, 's'))
  }
  assert.doesNotMatch(shell, /theme-/)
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

  assert.match(compose, /missingPhotoCount = Math\.max\(0, 3 - selectedCount\)/)
  assert.match(compose, /more photo/)
  assert.match(compose, /showAdvancedRuntimeSettings \? \(/)
})

test('replacing or closing unsaved work is confirmation-gated', async () => {
  const app = await read('App.tsx')

  assert.match(app, /window\.addEventListener\('beforeunload', guardUnload\)/)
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
