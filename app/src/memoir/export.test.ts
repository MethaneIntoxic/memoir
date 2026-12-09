import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPortableMemoirArchive } from '../../../packages/memoir-core/index.mjs'
import { decodeZip, encodeZip } from '../../../packages/memoir-core/zip-store.mjs'
import {
  buildMemoirDiagnosticsExport,
  exportPortableMemoir,
  importPortableMemoirFile,
  MEMOIR_SEALED,
  memoirForPortableFile,
  NewerMemoirFileError,
  NoticeMemoirFileError,
  NOTICE_MEMOIR_FILE_MESSAGE,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
} from './export.ts'
import { NOTICE_MEMOIR_ID } from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'

test('renderMemoirHtml escapes authored text while keeping the memoir structure intact', () => {
  const memoir = createSampleMemoir()
  memoir.title = '<script>alert(1)</script>'
  memoir.summary = 'A <b>quiet</b> return home.'
  memoir.sections[0] = {
    ...memoir.sections[0],
    caption: 'One & <Two>',
    body: 'The carriage stayed "gold" and calm.',
  }

  const html = renderMemoirHtml(memoir)

  assert.equal(html.includes('<script>alert(1)</script>'), false)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /One &amp; &lt;Two&gt;/)
  assert.match(html, /&quot;gold&quot;/)
  assert.doesNotMatch(html, /memoir\.memoir-press\.workers\.dev/)

  const stamped = renderMemoirHtml(memoir, { includeStamp: true })
  assert.match(stamped, /memoir\.memoir-press\.workers\.dev/)

  const unstamped = renderMemoirHtml(memoir, { includeStamp: false })
  assert.equal(unstamped.includes('memoir.memoir-press.workers.dev'), false)
})

test('diagnostics export stays pure and excludes raw image data', () => {
  const memoir = createSampleMemoir()
  const payload = buildMemoirDiagnosticsExport(memoir)
  const json = renderMemoirDiagnosticsJson(memoir)

  assert.equal(payload.assetCount, 3)
  assert.equal(payload.prototype.encryptedAtRest, false)
  assert.equal('dataUrl' in payload.assets[0], false)
  assert.match(json, /"storage": "browser-indexeddb"/)
  assert.equal(json.includes('data:image/jpeg'), false)
})

/** A .memoir file whose memoir.json has `extra` merged in. */
function withMemoirJson(archive: Uint8Array, extra: Record<string, unknown>, name = 'changed.memoir'): File {
  const entries = [...decodeZip(archive)].map(([path, content]) => ({
    path,
    content: path === 'memoir.json'
      ? new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(content)), ...extra }))
      : content,
  }))
  return new File([encodeZip(entries) as BlobPart], name)
}

test('importing a .memoir file reads a real seal day, and refuses an envelope or a seal it cannot read', async () => {
  const archive = buildPortableMemoirArchive(createSampleMemoir())
  const sealed = await importPortableMemoirFile(withMemoirJson(archive, { sealedUntil: '2031-01-01' }))
  assert.equal(sealed.sealedUntil, '2031-01-01')

  for (const extra of [{ sealed: { v: 1, memoir: {} } }, { sealedUntil: 'a value from the future' }, { sealedUntil: null }]) {
    await assert.rejects(
      importPortableMemoirFile(withMemoirJson(archive, extra)),
      (error: unknown) => error instanceof NewerMemoirFileError
        && error.message === "This memoir was made with a newer version of Memoir and can't be opened here.",
    )
  }
  const opened = await importPortableMemoirFile(new File([archive as BlobPart], 'plain.memoir'))
  assert.equal(opened.id, createSampleMemoir().id)
})

test('importing a .memoir file drops the reserved notice memoir', async () => {
  const archive = buildPortableMemoirArchive({ ...createSampleMemoir(), id: NOTICE_MEMOIR_ID })
  await assert.rejects(
    importPortableMemoirFile(new File([archive as BlobPart], 'notice.memoir')),
    (error: unknown) => error instanceof NoticeMemoirFileError && error.message === NOTICE_MEMOIR_FILE_MESSAGE,
  )
})

test('the .memoir export check: a sealed memoir is refused before anything is built, and a file never holds an envelope', async () => {
  const sealed = { ...createSampleMemoir(), title: 'Secret harbour', sealedUntil: '2999-01-01' }
  await assert.rejects(exportPortableMemoir(sealed), (error: unknown) => error instanceof Error && error.message === MEMOIR_SEALED)

  // The core builder is not the guard, but whatever it is given, the file is a plain memoir: no envelope, ever.
  const built = new Map(decodeZip(buildPortableMemoirArchive(sealed)))
  const json = JSON.parse(new TextDecoder().decode(built.get('memoir.json'))) as Record<string, unknown>
  assert.equal('sealed' in json, false)
  assert.equal(json.title, 'Secret harbour')
})

test('a .memoir file of an open memoir carries capsuleOpenedOn and no sealedUntil, and imports back as open', async () => {
  const opened = { ...createSampleMemoir(), sealedUntil: '2000-01-01' }
  const file = memoirForPortableFile(opened)
  assert.equal('sealedUntil' in file, false)
  assert.equal(file.capsuleOpenedOn, '2000-01-01')
  const plain = createSampleMemoir()
  assert.equal(memoirForPortableFile(plain), plain)

  const json = JSON.parse(new TextDecoder().decode(new Map(decodeZip(buildPortableMemoirArchive(file))).get('memoir.json'))) as Record<string, unknown>
  assert.equal('sealedUntil' in json, false)
  assert.equal(json.capsuleOpenedOn, '2000-01-01')
  const back = await importPortableMemoirFile(new File([buildPortableMemoirArchive(file) as BlobPart], 'open.memoir'))
  assert.equal(back.sealedUntil, undefined)
  assert.equal(back.capsuleOpenedOn, '2000-01-01')
})
