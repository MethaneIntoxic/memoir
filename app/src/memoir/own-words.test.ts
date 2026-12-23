import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../test-support/register-tsx.mjs'
import { storedFieldReads } from '../test-support/stored-field-reads.ts'
import {
  MAX_OWN_WORDS_LENGTH,
  buildPortableMemoirArchive,
  parseOwnWords,
  parsePortableMemoirArchive,
} from '../../../packages/memoir-core/index.mjs'
import { rewriteWithRuntime, type NativeRuntimeBridge } from '../platform/runtime-adapter.ts'
import { NEUTRAL_DAY } from './day-colour.ts'
import {
  cleanOwnWordsForSave,
  createMemoirDraft,
  hasUnsavedComposeWork,
  mergeDraftForSave,
  updateMemoirOwnWords,
} from './document.ts'
import { createHistory, EditSession, recordEdit, redoEdit, undoEdit } from './edit-history.ts'
import { renderMemoirHtml } from './export.ts'
import { filterBySearch, filterLibrary } from './feeling.ts'
import { startComposeGeneration } from './generation.ts'
import { createLibraryBackup, mergeLibrary, readLibraryBackup } from './library-backup.ts'
import { renderMonthBookDay } from './month-book.ts'
import { ownWordsMatchText, ownWordsOf, typedOwnWords } from './own-words.ts'
import { createSampleAssets, createSampleGeneratePayload, createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir, parseMemoirList } from './validation.ts'

const { ReaderScreen } = await import('./ui/ReaderScreen.tsx')
const { EditorScreen } = await import('./ui/EditorScreen.tsx')
const { ComposeScreen } = await import('./ui/ComposeScreen.tsx')

const TODAY = '2026-12-07'
const SEALED = '2999-01-01'
const NOW = new Date('2026-06-01T12:00:00.000Z')

function make(id: string, overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id, title: `Memoir ${id}`, ...overrides }
}

/* ---------- normalising ---------- */

test('the ends are trimmed and the inside is kept exactly as typed', () => {
  assert.equal(parseOwnWords('  Dinner with Mum.  '), 'Dinner with Mum.')
  assert.equal(parseOwnWords('\n\t Dinner \n'), 'Dinner')
  // Spacing, blank lines, markup and case inside stay as typed.
  assert.equal(parseOwnWords('a  b\n\n\nc <b>D</b> & "e"'), 'a  b\n\n\nc <b>D</b> & "e"')
})

test('line endings become one kind, and nothing is lost', () => {
  assert.equal(parseOwnWords('one\r\ntwo\rthree\nfour'), 'one\ntwo\nthree\nfour')
  assert.equal(parseOwnWords('\r\none\r\n'), 'one')
})

test('empty or blank text is no text, never an empty string', () => {
  for (const value of ['', ' ', '\n\r\n\t  ']) assert.equal(parseOwnWords(value), null, JSON.stringify(value))
})

test('anything that is not text is dropped', () => {
  for (const value of [undefined, null, 0, 5, true, {}, [], ['a'], { text: 'a' }]) {
    assert.equal(parseOwnWords(value), null, JSON.stringify(value))
  }
})

test('the text is cut to 280 characters', () => {
  assert.equal(MAX_OWN_WORDS_LENGTH, 280)
  assert.equal(parseOwnWords('x'.repeat(280)), 'x'.repeat(280))
  assert.equal(parseOwnWords('x'.repeat(281)), 'x'.repeat(280))
  assert.equal(parseOwnWords('x'.repeat(5000))?.length, 280)
  // The ends are trimmed first, so spaces around the text do not use up the limit.
  assert.equal(parseOwnWords(`   ${'x'.repeat(280)}   `), 'x'.repeat(280))
  // A cut can not leave a space at the end.
  assert.equal(parseOwnWords(`${'x'.repeat(279)} tail`), 'x'.repeat(279))
})

test('the cut never lands in the middle of a surrogate pair', () => {
  const emoji = '\u{1F600}'
  assert.equal(emoji.length, 2)
  // The pair starts at index 279, so cutting at 280 would keep only its first half.
  const split = parseOwnWords(`${'x'.repeat(279)}${emoji}${emoji}`) as string
  assert.equal(split, 'x'.repeat(279))
  assert.equal(/[\ud800-\udfff]/.test(split), false)
  // The pair fits exactly: it stays whole.
  const fits = parseOwnWords(`${'x'.repeat(278)}${emoji}${emoji}`) as string
  assert.equal(fits, `${'x'.repeat(278)}${emoji}`)
  assert.equal(fits.length, 280)
  // Text that is nothing but pairs stays in whole pairs.
  const many = parseOwnWords(emoji.repeat(300)) as string
  assert.equal(many.length, 280)
  assert.equal([...many].every((char) => char === emoji), true)
  // The result can be written and read as JSON without a lone half.
  assert.equal(JSON.parse(JSON.stringify(split)), split)
})

test('parseMemoir keeps clean words, cleans the rest, and leaves the field out when empty or not text', () => {
  const parsed = parseMemoir({ ...createSampleMemoir(), ownWords: '  A line.\r\nAnother.  ' })
  assert.equal(parsed?.ownWords, 'A line.\nAnother.')
  for (const value of ['', '   ', 7, null, true, [], {}, ['text']]) {
    const memoir = parseMemoir({ ...createSampleMemoir(), ownWords: value })
    assert.ok(memoir, JSON.stringify(value))
    assert.equal('ownWords' in (memoir as object), false, JSON.stringify(value))
  }
  assert.equal(parseMemoir(createSampleMemoir())?.ownWords, undefined)
  assert.equal(parseMemoir({ ...createSampleMemoir(), ownWords: 'x'.repeat(400) })?.ownWords?.length, 280)
  assert.equal(parseMemoirList([{ ...createSampleMemoir(), ownWords: ' hi ' }])[0]?.ownWords, 'hi')
})

/* ---------- typing and saving ---------- */

test('typing keeps the ends so the next word can follow a space, and cuts at the limit', () => {
  assert.equal(typedOwnWords('hello '), 'hello ')
  assert.equal(typedOwnWords(' hello'), ' hello')
  assert.equal(typedOwnWords('a\r\nb'), 'a\nb')
  assert.equal(typedOwnWords('   \n '), null)
  assert.equal(typedOwnWords(''), null)
  assert.equal(typedOwnWords(4), null)
  assert.equal(typedOwnWords('x'.repeat(300))?.length, 280)
  assert.equal(typedOwnWords(`${'x'.repeat(279)}\u{1F600}`), 'x'.repeat(279))
})

test('updateMemoirOwnWords sets, replaces and removes the field, and a repeat is not an edit', () => {
  const base = make('a')
  const typed = updateMemoirOwnWords(base, 'Dinner ')
  assert.equal(typed.ownWords, 'Dinner ')
  assert.notEqual(typed, base)
  assert.equal(updateMemoirOwnWords(typed, 'Dinner '), typed)
  assert.equal(updateMemoirOwnWords(base, ''), base)
  assert.equal(updateMemoirOwnWords(base, '   '), base)
  const cleared = updateMemoirOwnWords(typed, '')
  assert.equal('ownWords' in cleared, false)
  assert.equal(Object.values(cleared as Record<string, unknown>).includes(undefined), false)
  assert.equal(updateMemoirOwnWords(typed, '  \n ').ownWords, undefined)
})

test('saving trims the typed words; clean or empty ones come back as the same memoir', () => {
  const typed = updateMemoirOwnWords(make('a'), '  Dinner with Mum.\r\n ')
  const saved = cleanOwnWordsForSave(typed)
  assert.equal(saved.ownWords, 'Dinner with Mum.')
  assert.equal(cleanOwnWordsForSave(saved), saved)
  const none = make('a')
  assert.equal(cleanOwnWordsForSave(none), none)
  const blank = { ...none, ownWords: '   ' } as Memoir
  assert.equal('ownWords' in cleanOwnWordsForSave(blank), false)
})

test('a new memoir takes the words from Compose, cleaned, and carries no field when there are none', () => {
  const input = { assets: createSampleAssets(), tone: 'diary' as const, theme: 'editorial-light' as Memoir['theme'], notes: '', musicCue: '', payload: createSampleGeneratePayload() }
  assert.equal(createMemoirDraft({ ...input, ownWords: '  My line  ' }).ownWords, 'My line')
  assert.equal('ownWords' in createMemoirDraft({ ...input, ownWords: '   ' }), false)
  assert.equal('ownWords' in createMemoirDraft(input), false)
})

test('words typed in Compose count as work that would be lost', () => {
  const idle = { draft: null, assets: [], notes: '', musicCue: '', musicTrack: null, typedDay: null }
  assert.equal(hasUnsavedComposeWork(idle), false)
  assert.equal(hasUnsavedComposeWork({ ...idle, ownWords: '  ' }), false)
  assert.equal(hasUnsavedComposeWork({ ...idle, ownWords: 'Remember this' }), true)
})

test('typing goes through the history as one step, and undo and redo give back the same snapshots', () => {
  const opened = make('a')
  let live = opened
  let history = createHistory(opened)
  for (const [index, text] of ['D', 'Di', 'Din', 'Dinn', 'Dinne', 'Dinner'].entries()) {
    live = updateMemoirOwnWords(live, text)
    history = recordEdit(history, live, index * 100, { key: 'ownWords' })
  }
  assert.equal(history.past.length, 1, 'one burst of typing is one step')
  assert.equal(history.present.ownWords, 'Dinner')
  // A pause starts a new step.
  const more = updateMemoirOwnWords(live, 'Dinner out')
  history = recordEdit(history, more, 5000, { key: 'ownWords' })
  assert.equal(history.past.length, 2)

  history = undoEdit(history)
  assert.equal(history.present, live)
  history = undoEdit(history)
  assert.equal(history.present, opened)
  assert.equal('ownWords' in history.present, false)
  history = redoEdit(history)
  assert.equal(history.present, live)
  assert.equal(history.present.ownWords, 'Dinner')
})

test('typing in this field and in another field are separate steps', () => {
  const session = new EditSession<Memoir>((a, b) => a.id === b.id)
  const opened = make('a')
  session.open(opened)
  const words = updateMemoirOwnWords(opened, 'Hello')
  session.record(opened, words, 0, { key: 'ownWords' })
  const titled = { ...words, title: 'New title' }
  session.record(words, titled, 100, { key: 'title' })
  assert.equal(session.undo(titled), words)
  assert.equal(session.undo(words), opened)
})

/* ---------- other tabs ---------- */

test('saving merges the words with another tab: it wins its own field and keeps theirs', () => {
  const base = make('a')
  const draft = updateMemoirOwnWords(base, 'My line')
  const stored = structuredClone({ ...base, title: 'Renamed in another tab' })
  const saved = mergeDraftForSave(draft, base, stored)
  assert.equal(saved.ownWords, 'My line')
  assert.equal(saved.title, 'Renamed in another tab')
  assert.ok(parseMemoir(saved))

  // Clearing the words removes the field, and the other tab's text stays.
  const withWords = { ...base, ownWords: 'Old line' }
  const cleared = updateMemoirOwnWords(withWords, '')
  const elsewhere = structuredClone({ ...withWords, summary: 'Changed in another tab' })
  const savedClear = mergeDraftForSave(cleared, withWords, elsewhere)
  assert.equal('ownWords' in savedClear, false)
  assert.equal(Object.values(savedClear as Record<string, unknown>).includes(undefined), false)
  assert.equal(savedClear.summary, 'Changed in another tab')

  // An edit to another field leaves words written elsewhere alone.
  const titleOnly = { ...base, title: 'My title' }
  const writtenElsewhere = structuredClone({ ...base, ownWords: 'From the other tab' })
  assert.equal(mergeDraftForSave(titleOnly, base, writtenElsewhere).ownWords, 'From the other tab')
})

/* ---------- portable file, backup, merge ---------- */

test('the words round-trip through a .memoir file, and stay absent when unset', () => {
  const written = make('p', { ownWords: 'Line one\nLine two <3 & "quotes"' })
  const restored = parsePortableMemoirArchive(buildPortableMemoirArchive(written)).memoir
  assert.equal(restored.ownWords, 'Line one\nLine two <3 & "quotes"')
  const none = parsePortableMemoirArchive(buildPortableMemoirArchive(make('p'))).memoir
  assert.equal('ownWords' in none, false)
})

test('the words round-trip through a library backup', async () => {
  const written = make('written', { ownWords: 'Remember the light.\nAnd the noise.' })
  const plain = make('plain')
  const result = await createLibraryBackup([written, plain], NOW)
  assert.deepEqual(result.skipped, [])
  const restored = await readLibraryBackup(result.blob)
  assert.equal(restored.ok, true)
  if (restored.ok) {
    assert.deepEqual(restored.memoirs, [written, plain])
    assert.equal('ownWords' in (restored.memoirs[1] ?? {}), false)
  }
})

test('merging a backup keeps the words, takes them from a newer copy and cleans a bad value', () => {
  const existing = [make('a', { ownWords: 'Mine', updatedAt: '2026-05-01T10:00:00.000Z' }), make('b')]
  const incoming = [
    make('a', { ownWords: 'Newer', updatedAt: '2026-05-02T10:00:00.000Z' }),
    make('c', { ownWords: 'From the backup' }),
    { ...make('d'), ownWords: 12 } as unknown as Memoir,
    { ...make('e'), ownWords: '  padded \r\n' } as unknown as Memoir,
  ]
  const merged = mergeLibrary(existing, incoming)
  const byId = new Map(merged.memoirs.map((memoir) => [memoir.id, memoir]))
  assert.equal(byId.get('a')?.ownWords, 'Newer')
  assert.equal('ownWords' in (byId.get('b') ?? {}), false)
  assert.equal(byId.get('c')?.ownWords, 'From the backup')
  assert.equal('ownWords' in (byId.get('d') ?? {}), false)
  assert.equal(byId.get('e')?.ownWords, 'padded')

  const older = mergeLibrary(existing, [make('a', { ownWords: 'Older', updatedAt: '2026-04-01T10:00:00.000Z' })])
  assert.equal(older.memoirs.find((memoir) => memoir.id === 'a')?.ownWords, 'Mine')

  const same = make('s', { updatedAt: '2026-05-01T10:00:00.000Z' })
  const differs = mergeLibrary([same], [{ ...same, ownWords: 'Now written', updatedAt: '2026-05-03T10:00:00.000Z' }])
  assert.equal(differs.updated, 1)
  assert.equal(differs.memoirs[0]?.ownWords, 'Now written')
})

/* ---------- never sent to the AI ---------- */

const SECRET = 'ZEBRA-OWN-WORDS-8472'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

test('the compose request bodies do not contain the own words', async () => {
  const bodies: string[] = []
  const payload = createSampleGeneratePayload()
  const input = {
    apiBase: '/api',
    assets: createSampleAssets(),
    tone: 'diary' as const,
    notes: 'a note for the AI',
    musicCue: '',
    // Even if the words were handed to the call by mistake, they are not part of the request.
    ownWords: SECRET,
    fetchImpl: async (url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return String(url).endsWith('/generation-jobs') ? new Response('', { status: 404 }) : jsonResponse(payload)
    },
  }
  await startComposeGeneration(input)
  // The jobs request and the direct fallback both went out.
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    assert.equal(body.includes(SECRET), false)
    assert.equal(body.includes('ownWords'), false)
    assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ['assets', 'musicCue', 'notes', 'tone'])
  }
  assert.equal(bodies.some((body) => body.includes('a note for the AI')), true, 'the real note still goes')
})

test('the on-device compose request does not contain the own words', async () => {
  const calls: unknown[] = []
  const staged: unknown[] = []
  await startComposeGeneration({
    apiBase: '/api',
    assets: createSampleAssets(),
    tone: 'diary',
    notes: 'bridge note',
    musicCue: '',
    ownWords: SECRET,
    nativeRuntimeBridge: {
      health: async () => ({ available: true }),
      prepare: async () => ({ available: true }),
      stageAsset: async (request) => { staged.push(request); return { staged: true } },
      clearStagedAssets: async () => ({ cleared: true }),
      generateMemoir: async (request) => { calls.push(request); return createSampleGeneratePayload() },
      rewrite: async () => ({ text: 'x' }),
      cancelGeneration: async () => ({ cancelled: true }),
    },
  } as Parameters<typeof startComposeGeneration>[0])
  assert.equal(calls.length, 1)
  assert.equal(JSON.stringify(calls).includes(SECRET), false)
  assert.equal(JSON.stringify(staged).includes(SECRET), false)
  assert.deepEqual(Object.keys(calls[0] as object).sort(), ['assets', 'jobId', 'musicCue', 'notes', 'tone'])
})

test('the rewrite request bodies do not contain the own words', async () => {
  const bodies: string[] = []
  await rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'A passage to rewrite.',
    hosted: false,
    ownWords: SECRET,
    fetchImpl: async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return jsonResponse({ text: 'Rewritten.' })
    },
  } as Parameters<typeof rewriteWithRuntime>[0])
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0]?.includes(SECRET), false)
  assert.deepEqual(Object.keys(JSON.parse(bodies[0] as string)).sort(), ['mode', 'text', 'tone'])

  const sent: unknown[] = []
  const bridge: NativeRuntimeBridge = {
    health: async () => ({ available: true }),
    prepare: async () => ({ available: true }),
    stageAsset: async () => ({ staged: true }),
    clearStagedAssets: async () => ({ cleared: true }),
    generateMemoir: async () => ({}),
    rewrite: async (request) => { sent.push(request); return { text: 'ok' } },
    cancelGeneration: async () => ({ cancelled: true }),
  }
  await rewriteWithRuntime({ apiBase: '/api', tone: 'diary', text: 'A passage.', bridge, ownWords: SECRET } as Parameters<typeof rewriteWithRuntime>[0])
  assert.equal(JSON.stringify(sent).includes(SECRET), false)
})

test('the words are not in the code that talks to the AI: the request builders, the worker and the server', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  for (const path of [
    './generation.ts',
    '../platform/runtime-adapter.ts',
    '../../../worker/index.mjs',
    '../../../server/server.mjs',
  ]) {
    assert.equal(/ownWords|own words/i.test(read(path)), false, path)
  }
  // The app hands the AI calls the note and the song, and never the words.
  const app = read('../App.tsx')
  const from = app.indexOf('startComposeGeneration({')
  const compose = app.slice(from, app.indexOf('\n      })', from))
  assert.ok(from > 0 && compose.includes('notes,') && compose.includes('musicCue,'), 'found the compose call')
  assert.equal(compose.includes('ownWords'), false)
  const size = /JSON\.stringify\(\{ assets: assets\.map\(toServerAsset\)[^)]*\}\)/.exec(app)?.[0] ?? ''
  assert.ok(size, 'found the size check')
  assert.equal(size.includes('ownWords'), false)
  const rewrite = /rewriteWithRuntime\(\{[^}]*\}\)/s.exec(app)?.[0] ?? ''
  assert.ok(rewrite.includes('text: request.original'), 'found the rewrite call')
  assert.equal(rewrite.includes('ownWords'), false)
})

/* ---------- exports ---------- */

test('the single HTML export shows the words escaped, with line breaks, only when set', () => {
  const written = renderMemoirHtml(make('h', { ownWords: 'Line <one> & "two"\nLine three\n\nLine five' }))
  assert.match(written, /<aside class="note own-words">/)
  assert.match(written, /In your words/)
  assert.ok(written.includes('<p>Line &lt;one&gt; &amp; &quot;two&quot;<br>Line three<br><br>Line five</p>'))
  assert.equal(written.includes('Line <one>'), false)
  // After the quote, before the person's note.
  const withNote = renderMemoirHtml(make('h', { ownWords: 'Mine', notes: 'A note' }))
  assert.ok(withNote.indexOf('<blockquote>') < withNote.indexOf('In your words'))
  assert.ok(withNote.indexOf('In your words') < withNote.indexOf('Your note'))

  const hostile = renderMemoirHtml(make('h', { ownWords: '<script>alert(1)</script>' }))
  assert.equal(hostile.includes('<script>alert(1)</script>'), false)
  assert.ok(hostile.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
})

test('an export without words is byte-identical to one with empty or invalid words', () => {
  const plain = renderMemoirHtml(createSampleMemoir())
  assert.equal(plain.includes('In your words'), false)
  assert.equal(plain.includes('own-words'), false)
  for (const value of ['', '   \n ', 5, null, ['a']]) {
    assert.equal(renderMemoirHtml({ ...createSampleMemoir(), ownWords: value } as unknown as Memoir), plain, JSON.stringify(value))
  }
  const day = renderMonthBookDay(make('m', { dayDate: '2026-03-01' }), NEUTRAL_DAY)
  assert.equal(renderMonthBookDay(make('m', { dayDate: '2026-03-01', ownWords: ' ' }), NEUTRAL_DAY), day)
})

test('the Month book shows the words for a day, escaped and with line breaks, only when set', () => {
  const written = renderMonthBookDay(make('m', { dayDate: '2026-03-01', ownWords: 'First <b>line</b>\nSecond' }), NEUTRAL_DAY)
  assert.match(written, /In your words/)
  assert.ok(written.includes('First &lt;b&gt;line&lt;/b&gt;<br>Second'))
  assert.equal(written.includes('<b>line</b>'), false)
  const plain = renderMonthBookDay(make('m', { dayDate: '2026-03-01' }), NEUTRAL_DAY)
  assert.equal(plain.includes('In your words'), false)
})

test('the outputs read the words, feeling, people and places only through day-details, which hides them while a memoir is sealed', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  // No output module touches a stored field itself, under any name or by destructuring: a sealed memoir's fields would leak. day-details is the
  // one module that does, so it is not in the list.
  for (const path of [
    '../../../packages/memoir-core/slides.mjs',
    './reel-export.ts',
    './ui/CinemaPlayer.tsx',
    './export.ts',
    './day-layout.ts',
    './canvas-text.ts',
  ]) {
    assert.deepEqual(storedFieldReads(read(path)), [], path)
  }
  assert.notDeepEqual(storedFieldReads(read('./day-details.ts')), [], 'the guard does see day-details reading the fields')
  // The single HTML page still gets them from the shared page renderer, which only runs for a memoir that is not sealed.
  assert.match(read('../../../packages/memoir-core/html.mjs'), /parseOwnWords\(memoir\.ownWords\)/)
})

test('the guard for stored-field reads sees the ways a field is reached, and lets the details object through', () => {
  for (const source of [
    'const x = memoir.ownWords',
    'const x = draft?.feeling',
    'return m.people.length',
    'const p = props.memoir.places',
    'const x = memoir["people"]',
    "const x = memoir['places']",
    'const { people } = memoir',
    'const { ownWords: words, feeling } = props.draft',
    'function draw({ people }: Memoir) {}',
    'const draw = ({ ownWords }) => ownWords',
    'const names = namesOf(memoir, today)',
    'const f = feelingOf(memoir)',
    'const w = ownWordsOf(memoir, today)',
    'const alias = memoir\nconst n = alias\n  .people',
  ]) {
    assert.notDeepEqual(storedFieldReads(source), [], source)
  }
  for (const source of [
    'const x = details.ownWords',
    'const x = input.details.people',
    'const { ownWords, feeling } = details',
    '// the people are not here\nconst a = 1',
    '/* memoir.people */ const a = 1',
    'const url = "https://example.com"; const b = 2',
    'const peopleCount = 3',
  ]) {
    assert.deepEqual(storedFieldReads(source), [], source)
  }
})

/* ---------- search and the time capsule ---------- */

const library = [
  make('a', { dayDate: '2026-03-01', title: 'Beach walk', ownWords: 'Remember the Pelican crossing.\nAnd Mum laughing.' }),
  make('b', { dayDate: '2026-03-02', title: 'Garden', feeling: 'good' }),
  make('c', { dayDate: '2026-03-03', title: 'Plain day', ownWords: '  hidden gem  ' }),
]
const sealedMemoir = make('s', { dayDate: '2026-03-05', title: 'Sealed one', ownWords: 'Secret pelican plan', sealedUntil: SEALED })
const everything = [...library, sealedMemoir]

test('library search finds the words, ignoring case and across lines', () => {
  assert.deepEqual(filterBySearch(library, 'PELICAN', TODAY).map((m) => m.id), ['a'])
  assert.deepEqual(filterBySearch(library, 'laughing', TODAY).map((m) => m.id), ['a'])
  assert.deepEqual(filterBySearch(library, 'gem', TODAY).map((m) => m.id), ['c'])
  assert.deepEqual(filterBySearch(library, 'garden', TODAY).map((m) => m.id), ['b'])
  assert.deepEqual(filterLibrary(library, 'pelican', 'good', TODAY).map((m) => m.id), [])
  assert.deepEqual(filterLibrary(library, 'gem', '', TODAY).map((m) => m.id), ['c'])
})

test('a sealed memoir never matches on its words, and they are back the day it opens', () => {
  assert.equal(ownWordsOf(sealedMemoir, TODAY), '')
  assert.equal(ownWordsMatchText(sealedMemoir, 'pelican', TODAY), false)
  assert.deepEqual(filterBySearch(everything, 'secret', TODAY), [])
  assert.deepEqual(filterBySearch(everything, 'pelican', TODAY).map((m) => m.id), ['a'])
  assert.deepEqual(filterLibrary(everything, 'plan', '', TODAY), [])

  assert.equal(ownWordsOf(sealedMemoir, SEALED), 'Secret pelican plan')
  assert.deepEqual(filterBySearch(everything, 'pelican', SEALED).map((m) => m.id).sort(), ['a', 's'])
})

/* ---------- screens ---------- */

const noop = () => {}

function renderReader(draft: Memoir, today = TODAY) {
  return renderToStaticMarkup(createElement(ReaderScreen, {
    draft, today, isSaved: true, cinemaOpen: false, onOpenCinema: noop, onCloseCinema: noop, onBack: noop, onEdit: noop,
    onAddOwnWords: noop, onSave: noop, onShare: noop, onSelectChromaAccent: noop, onFeelingChange: noop, onBrowseName: noop, browsableNames: { people: [], places: [] },
    onSeal: noop, onUnseal: noop,
  }))
}

function renderEditor(draft: Memoir) {
  return renderToStaticMarkup(createElement(EditorScreen, {
    draft,
    currentAssetMap: new Map(draft.assets.map((asset) => [asset.id, asset])),
    busyRewrite: null,
    hasUnsavedChanges: false,
    showDebugUi: false,
    history: { canUndo: false, canRedo: false, canRestoreFirst: false },
    onUndo: noop, onRedo: noop, onRestoreFirstDraft: noop, onDone: noop, onDayChange: noop, onFeelingChange: noop,
    nameSuggestions: { people: [], places: [] }, onAddName: noop, onRemoveName: noop, tripSuggestions: [], onTripChange: noop,
    onTitleChange: noop, onSummaryChange: noop, onQuoteChange: noop, onNotesChange: noop, onOwnWordsChange: noop, onVoiceNoteChange: noop,
    onMusicCueChange: noop, onMusicTrackChange: noop, onSectionChange: noop, onRewriteSection: noop, onMoveSection: noop, onDeleteSection: noop, onChangePhoto: noop, onAddPhotos: noop,
    onSave: noop, onDiagnostics: noop,
  }))
}

test('the Reader shows the words under "In your words", set apart from the quote, with line breaks kept', () => {
  const markup = renderReader(make('r', { quote: 'The AI quote', ownWords: '  First line\nSecond line  ' }))
  assert.match(markup, /<aside class="reader-detail reader-own-words"><h2 class="label">In your words<\/h2><p>First line\nSecond line<\/p><\/aside>/)
  assert.equal(markup.includes('Add your own words'), false)
  assert.ok(markup.indexOf('The AI quote') < markup.indexOf('In your words'), 'after the quote')
  // Never in the quote's style.
  const quote = /<blockquote[^>]*>.*?<\/blockquote>/s.exec(markup)?.[0] ?? ''
  assert.equal(quote.includes('First line'), false)
  assert.equal(markup.includes('<blockquote class="reader-quote">First'), false)
})

test('the Reader escapes the words', () => {
  const markup = renderReader(make('r', { ownWords: '<img src=x onerror=alert(1)> & more' }))
  assert.equal(markup.includes('<img src=x'), false)
  assert.ok(markup.includes('&lt;img src=x onerror=alert(1)&gt; &amp; more'))
})

test('the Reader offers "Add your own words" as a quiet text button when the line is empty', () => {
  const markup = renderReader(make('r'))
  assert.match(markup, /<button[^>]*type="button"[^>]*>Add your own words<\/button>/)
  assert.equal(markup.includes('In your words'), false)
  assert.equal(renderReader(make('r', { ownWords: '   ' } as Partial<Memoir>)).includes('Add your own words'), true)
})

test('the Reader of a sealed memoir shows neither the words nor the button', () => {
  const markup = renderReader(sealedMemoir)
  for (const hidden of ['Secret pelican plan', 'In your words', 'Add your own words']) assert.equal(markup.includes(hidden), false, hidden)
  assert.equal(renderReader(sealedMemoir, SEALED).includes('Secret pelican plan'), true, 'open on its day')
})

test('the Editor has an "In your own words" field with the prompt as its placeholder and a 280 limit', () => {
  const markup = renderEditor(make('e', { ownWords: 'Typed so far' }))
  const label = /<label[^>]*for="([^"]+)"[^>]*>In your own words<\/label>/.exec(markup)
  assert.ok(label, 'a label above the field')
  const field = new RegExp(`<textarea[^>]*id="${label[1]?.replaceAll(':', '\\:')}"[^>]*>([^<]*)</textarea>`).exec(markup)
  assert.ok(field, 'the field the label points to')
  assert.equal(field[1], 'Typed so far')
  assert.match(field[0], /placeholder="What do you want to remember about this day\?"/)
  assert.match(field[0], /maxLength="280"/)
  const empty = renderEditor(make('e'))
  assert.match(empty, /In your own words/)
})

test('Compose has an "In your own words" field in the optional details, with the prompt as its placeholder', () => {
  const markup = renderToStaticMarkup(createElement(ComposeScreen, {
    assets: [], tone: 'diary', notes: '', ownWords: 'Typed already', musicCue: '', musicTrack: null, dayDate: '2026-03-01',
    dayDateError: null, apiBase: '/api', runtimeNote: null, showAdvancedRuntimeSettings: false, isGenerating: false,
    generationProgress: { mode: 'jobs', jobId: null, status: 'idle', stage: 'idle', progressPct: 0, label: '' },
    onBack: noop, onFiles: noop, onDropFiles: noop, onRemoveAsset: noop, onMoveAsset: noop, onReorderAsset: noop,
    onToneChange: noop, onNotesChange: noop, onOwnWordsChange: noop, onMusicCueChange: noop, onMusicTrackChange: noop,
    onDayDateChange: noop, onApiBaseChange: noop, onGenerate: noop, onWriteMyself: noop, onCancel: noop,
  }))
  const details = markup.slice(markup.indexOf('>Details<'))
  assert.match(details, /<span class="field-label">In your own words<\/span><textarea[^>]*placeholder="What do you want to remember about this day\?"[^>]*>Typed already<\/textarea>/)
  assert.match(details, /maxLength="280"/)
  // The note for the AI is a separate field with its own wording.
  assert.match(details, /Anything the photos don&#x27;t show\?/)
})

test('trailing blanks the person typed never count as a change when saving after another tab wrote its own words', () => {
  // Tab A types "hello " and saves: the stored copy holds "hello", the session base is cleaned.
  const typed = updateMemoirOwnWords(make('a'), 'hello ')
  const savedA = { ...cleanOwnWordsForSave(typed), updatedAt: '2026-06-01T10:00:00.000Z' }
  // Tab B sets other words and saves.
  const storedB = { ...savedA, ownWords: 'goodbye', updatedAt: '2026-06-01T11:00:00.000Z' }
  // Tab A edits the title only (unsaved), then saves.
  const draftA = { ...savedA, title: 'New title', updatedAt: '2026-06-01T12:00:00.000Z' }

  for (const base of [cleanOwnWordsForSave(typed), typed]) {
    const merged = mergeDraftForSave(cleanOwnWordsForSave(draftA), base, storedB)
    assert.equal(merged.ownWords, 'goodbye', base === typed ? 'even a base that kept the typed blanks' : 'the cleaned base')
    assert.equal(merged.title, 'New title')
  }

  // Words really changed in tab A still win over the stored copy.
  const retyped = { ...draftA, ownWords: 'hello again' }
  assert.equal(mergeDraftForSave(cleanOwnWordsForSave(retyped), typed, storedB).ownWords, 'hello again')
  // A draft that cleared the words still clears them, though the base held only blanks around text.
  const cleared = updateMemoirOwnWords(draftA, '')
  assert.equal('ownWords' in mergeDraftForSave(cleanOwnWordsForSave(cleared), typed, storedB), false)
})
