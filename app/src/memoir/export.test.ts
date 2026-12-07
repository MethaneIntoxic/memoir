import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPortableMemoirArchive } from '../../../packages/memoir-core/index.mjs'
import { decodeZip, encodeZip } from '../../../packages/memoir-core/zip-store.mjs'
import {
  buildMemoirDiagnosticsExport,
  importPortableMemoirFile,
  NewerMemoirFileError,
  renderMemoirDiagnosticsJson,
  renderMemoirHtml,
} from './export.ts'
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

test('importing a .memoir file that carries a seal is refused with a calm message', async () => {
  const archive = buildPortableMemoirArchive(createSampleMemoir())
  const entries = [...decodeZip(archive)].map(([path, content]) => ({
    path,
    content: path === 'memoir.json'
      ? new TextEncoder().encode(JSON.stringify({ ...JSON.parse(new TextDecoder().decode(content)), sealedUntil: '2031-01-01' }))
      : content,
  }))

  await assert.rejects(
    importPortableMemoirFile(new File([encodeZip(entries) as BlobPart], 'sealed.memoir')),
    (error: unknown) => error instanceof NewerMemoirFileError
      && error.message === "This memoir was made with a newer version of Memoir and can't be opened here.",
  )
  const opened = await importPortableMemoirFile(new File([archive as BlobPart], 'plain.memoir'))
  assert.equal(opened.id, createSampleMemoir().id)
})
