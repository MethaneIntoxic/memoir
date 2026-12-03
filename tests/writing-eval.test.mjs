import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  checkLengths,
  checkMemoir,
  checkNoteUse,
  countFlags,
  findBannedPhrases,
  findCrossMemoirRepeats,
  findMismatchSigns,
  findPossibleInventedNames,
  findRepeatedOpenings,
  isNotAiWritten,
} from '../tools/writing-eval/check.mjs'
import {
  ALL_VOICES,
  UsageError,
  assertBaseAllowed,
  estimateNeurons,
  extractDraft,
  isLocalBase,
  loadPhotoSets,
  normalizeBase,
  parseArgs,
  runEval,
} from '../tools/writing-eval/run.mjs'
import { CRITERIA, buildReport, escapeHtml, shuffle, summarizeScores } from '../tools/writing-eval/report.mjs'

const TOOL_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'writing-eval')

/* ----------------------------------------------------------------- fixtures */

function section(index, caption, body) {
  return { id: `section-${index + 1}`, assetId: `photo-${index + 1}`, caption, body }
}

function goodDraft() {
  return {
    title: 'Beach day with Sam',
    summary: 'Sam and I spent the afternoon at the beach, eating melon.',
    quote: 'Next time we bring a bigger umbrella.',
    sections: [
      section(0, 'Melon on the towel', 'Sam cut the melon with a pocket knife while I held the umbrella.'),
      section(1, 'Waves came up fast', 'By four the tide had crept past our shoes and we moved everything back.'),
    ],
  }
}

function draftFor(body, backend = 'cloudflare-workers-ai') {
  return {
    title: `A ${body.tone} day`,
    summary: `The ${body.tone} version of the afternoon, written for a test.`,
    quote: `Everything about the ${body.tone} version was fine.`,
    sections: body.assets.map((asset, index) => ({
      id: `section-${index + 1}`,
      assetId: asset.id,
      caption: `Caption number ${index + 1} here`,
      body: `Body text number ${index + 1} for the ${body.tone} voice.`,
    })),
    diagnostics: { backend, runtime: 'cloudflare-workers-ai', reason: 'test', model: 'fake-model' },
  }
}

async function readBody(request) {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    return text ? JSON.parse(text) : null
  } catch {
    return null
  }
}

// A fake memoir API on a random local port. handler(call) may return { status, json, headers };
// returning nothing gives a normal successful reply.
async function startFakeServer(handler = () => undefined) {
  const calls = []
  const server = http.createServer(async (request, response) => {
    const body = await readBody(request)
    const call = { method: request.method, url: request.url, body, index: calls.length, cookie: request.headers.cookie }
    calls.push(call)
    const custom = await handler(call, calls)
    let reply = custom
    if (!reply) {
      if (request.method === 'POST' && request.url === '/api/generation-jobs') {
        reply = { status: 200, json: { jobId: `job-${call.index}`, status: 'completed', result: draftFor(body) } }
      } else if (request.method === 'POST' && request.url === '/api/generate') {
        reply = { status: 200, json: draftFor(body) }
      } else {
        reply = { status: 404, json: { error: { code: 'not-found', message: 'nope' } } }
      }
    }
    response.writeHead(reply.status, { 'Content-Type': 'application/json', ...(reply.headers || {}) })
    response.end(JSON.stringify(reply.json))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    base: `http://127.0.0.1:${port}`,
    calls,
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

async function makePhotoFolder(root) {
  const dir = path.join(root, 'photos')
  await mkdir(path.join(dir, 'beach'), { recursive: true })
  await mkdir(path.join(dir, 'market'), { recursive: true })
  await mkdir(path.join(dir, 'empty'), { recursive: true })
  await writeFile(path.join(dir, 'beach', '2.jpg'), Buffer.from('second photo bytes'))
  await writeFile(path.join(dir, 'beach', '10.jpg'), Buffer.from('tenth photo bytes'))
  await writeFile(path.join(dir, 'beach', 'note.txt'), 'Beach with Sam,\n  melon and a big umbrella ')
  await writeFile(path.join(dir, 'market', 'a.png'), Buffer.from('market photo bytes'))
  return dir
}

async function withTemp(fn) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'writing-eval-'))
  try {
    return await fn(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

const noSleep = () => {
  const waits = []
  const sleep = async (ms) => {
    waits.push(ms)
  }
  return { sleep, waits }
}

// Refuses any request that would leave this machine.
function localOnlyFetch(realFetch = fetch) {
  return (url, init) => {
    const host = new URL(url).hostname
    assert.ok(host === '127.0.0.1' || host === 'localhost', `test tried to call ${url}`)
    return realFetch(url, init)
  }
}

/* ------------------------------------------------------------------- checks */

test('banned phrases are found with where they appear', () => {
  const draft = goodDraft()
  assert.deepEqual(findBannedPhrases(draft), [])
  draft.summary = 'A tapestry of small moments whispers through the day.'
  draft.sections[1].body = 'Hearts beat as one on the sand.'
  const found = findBannedPhrases(draft)
  assert.deepEqual(
    found.map((item) => [item.where, item.phrase.toLowerCase()]),
    [
      ['summary', 'tapestry'],
      ['summary', 'whispers'],
      ['photo 2 text', 'hearts beat as one'],
    ],
  )
})

test('names that are not in the note are flagged, names in the note are not', () => {
  const draft = goodDraft()
  draft.sections[0].body = 'We met Sam and then Priya at Cafe Roma. Then it rained.'
  const names = findPossibleInventedNames(draft, 'Beach with Sam, melon and a big umbrella').map((item) => item.name)
  assert.deepEqual(names, ['Priya', 'Cafe Roma'])
})

test('sentence starts, title case and the first-person pronoun are not flagged as names', () => {
  const draft = {
    title: 'A Good Day Worth Keeping',
    summary: 'Today we walked. Later I sat down. Then it rained.',
    quote: 'I think I was happy.',
    sections: [],
  }
  assert.deepEqual(findPossibleInventedNames(draft, ''), [])
})

test('repeated openings are found within a memoir', () => {
  const draft = goodDraft()
  draft.sections = [
    section(0, 'First stop', 'We walked down to the water and sat.'),
    section(1, 'Second stop', 'We walked along the pier after that.'),
    section(2, 'Third stop', 'We bought ice cream from a cart.'),
    section(3, 'Fourth stop', 'We left before the rain came.'),
  ]
  const found = findRepeatedOpenings(draft)
  assert.ok(found.some((item) => item.opening === 'we walked' && item.sections.join() === '1,2'))
  assert.ok(found.some((item) => item.opening === 'we' && item.sections.length === 4))
  assert.deepEqual(findRepeatedOpenings(goodDraft()), [])
})

test('the same opening across many memoirs is a habit worth looking at', () => {
  const make = (id, summary) => ({
    id,
    draft: { ...goodDraft(), title: `T ${id}`, summary, sections: [section(0, `Cap ${id} one`, `Body ${id} number one is here.`)] },
  })
  const items = [
    make('a', 'Another day out with the camera in hand.'),
    make('b', 'Another day out, this time by the river.'),
    make('c', 'Another day out and nothing planned.'),
    make('d', 'Rain all morning, then sun.'),
  ]
  const repeats = findCrossMemoirRepeats(items)
  assert.deepEqual(Object.keys(repeats).sort(), ['a', 'b', 'c'])
  assert.equal(repeats.a[0].count, 3)
  assert.deepEqual(findCrossMemoirRepeats(items.slice(0, 2)), {})
})

test('the note check says when the note is barely used', () => {
  const note = 'Anniversary dinner at the harbour, then dancing until midnight'
  const ignored = checkNoteUse(goodDraft(), note)
  assert.equal(ignored.used.length, 0)
  assert.ok(ignored.missing.includes('anniversary'))

  const used = checkNoteUse(
    { ...goodDraft(), summary: 'Our anniversary dinner by the harbour ended with dancing.' },
    note,
  )
  assert.ok(used.coverage >= 0.5)
  assert.equal(checkNoteUse(goodDraft(), ''), null)
})

test('mismatch signs: wrong count, wrong photo, duplicate captions, near-duplicate text, photo numbers', () => {
  const photos = [{ id: 'photo-1' }, { id: 'photo-2' }, { id: 'photo-3' }]
  const draft = goodDraft()
  const codes = findMismatchSigns(draft, photos).map((item) => item.code)
  assert.deepEqual(codes, ['section-count'])

  draft.sections[1].assetId = 'photo-9'
  draft.sections[1].caption = draft.sections[0].caption.toUpperCase()
  draft.sections[1].body = 'In photo 4 we cut the melon on the towel with a pocket knife while Sam held the umbrella.'
  const more = findMismatchSigns(draft, [{ id: 'photo-1' }, { id: 'photo-2' }]).map((item) => item.code)
  assert.deepEqual(more.sort(), ['asset-mismatch', 'duplicate-caption', 'near-duplicate-sections', 'photo-number-mention'].sort())
})

test('length checks use the ranges the prompt asks for', () => {
  assert.deepEqual(checkLengths(goodDraft()), [])
  const draft = goodDraft()
  draft.title = 'Day'
  draft.sections[0].caption = 'One two three four five six seven eight nine ten eleven twelve thirteen'
  draft.sections[1].body = 'One. Two. Three. Four.'
  const found = checkLengths(draft).map((item) => item.where)
  assert.deepEqual(found, ['title', 'photo 1 caption', 'photo 2 text'])
})

test('a plain good memoir has no flags and stats are filled in', () => {
  const result = checkMemoir(goodDraft(), {
    note: 'Beach with Sam, melon and a big umbrella',
    photos: [{ id: 'photo-1' }, { id: 'photo-2' }],
  })
  assert.deepEqual(result.flags, [])
  assert.equal(result.stats.titleWords, 4)
  assert.equal(result.stats.sectionWords.length, 2)
  assert.ok(result.stats.totalWords > 20)
})

test('checkMemoir collects flags from every check and never throws on junk', () => {
  const bad = {
    title: 'Day',
    summary: 'This photo shows a tapestry of Lisbon.',
    quote: 'Fine.',
    sections: [section(0, 'Same', 'Same'), section(1, 'Same', 'Same')],
  }
  const result = checkMemoir(bad, { note: 'Pizza night with the cousins', photos: [{ id: 'photo-1' }, { id: 'photo-2' }], aiWritten: false })
  const codes = new Set(result.flags.map((flag) => flag.code))
  for (const code of ['not-ai-written', 'banned-phrase', 'possible-invented-name', 'photo-description-opening', 'note-ignored', 'duplicate-caption', 'length']) {
    assert.ok(codes.has(code), `expected a ${code} flag`)
  }
  assert.ok(countFlags([result.flags])['banned-phrase'] >= 1)

  for (const junk of [null, undefined, 'text', 42, {}, { sections: 'no' }, { title: 'x', sections: [null, 5] }]) {
    const out = checkMemoir(junk, {})
    assert.ok(out.flags.some((flag) => flag.code === 'invalid-draft'))
  }
})

test('fallback and template backends count as not AI-written', () => {
  assert.equal(isNotAiWritten({ backend: 'cloudflare-fallback' }), true)
  assert.equal(isNotAiWritten({ backend: 'fallback' }), true)
  assert.equal(isNotAiWritten({ backend: 'x', reason: 'template-text' }), true)
  assert.equal(isNotAiWritten({ backend: 'cloudflare-workers-ai', reason: 'live-cloudflare-workers-ai' }), false)
  assert.equal(isNotAiWritten(undefined), false)
})

/* --------------------------------------------------------------- run: setup */

test('base urls: local by default, hosted needs the flag', () => {
  assert.equal(normalizeBase('http://localhost:8787/api/'), 'http://localhost:8787')
  assert.equal(normalizeBase('https://example.com/'), 'https://example.com')
  assert.throws(() => normalizeBase('not a url'), UsageError)
  assert.throws(() => normalizeBase('ftp://example.com'), UsageError)

  for (const local of ['http://localhost:8787', 'http://127.0.0.1:1', 'http://[::1]:8787', 'http://app.localhost:3000']) {
    assert.equal(isLocalBase(local), true, local)
  }
  for (const hosted of ['https://memoir.example.com', 'http://localhost.evil.com', 'http://127.0.0.2']) {
    assert.equal(isLocalBase(hosted), false, hosted)
  }
  assert.throws(() => assertBaseAllowed('https://memoir.example.com', false), /--allow-hosted/)
  assert.doesNotThrow(() => assertBaseAllowed('https://memoir.example.com', true))
  assert.doesNotThrow(() => assertBaseAllowed('http://localhost:8787', false))
})

test('arguments: defaults, voices, and clear errors', () => {
  const defaults = parseArgs(['photos'])
  assert.equal(defaults.dir, 'photos')
  assert.equal(defaults.base, 'http://localhost:8787')
  assert.deepEqual(defaults.voices, ALL_VOICES)
  assert.equal(defaults.allowHosted, false)

  const custom = parseArgs(['photos', '--voices', 'diary,playful,diary', '--base', 'http://127.0.0.1:9', '--allow-hosted', '--dry-run'])
  assert.deepEqual(custom.voices, ['diary', 'playful'])
  assert.equal(custom.allowHosted, true)
  assert.equal(custom.dryRun, true)

  assert.throws(() => parseArgs(['photos', '--voices', 'grumpy']), /Unknown voice "grumpy"/)
  assert.throws(() => parseArgs(['photos', '--wat']), /Unknown option/)
  assert.throws(() => parseArgs(['photos', '--base']), /needs a value/)
  assert.throws(() => parseArgs(['a', 'b']), /Unexpected extra/)
})

test('the cost estimate grows with photos and is a plain number', () => {
  const one = estimateNeurons(1)
  const five = estimateNeurons(5)
  assert.ok(Number.isInteger(one) && one > 0)
  assert.ok(five > one * 3)
  assert.ok(five < 2000)
})

test('photo sets load in natural order with notes, and skip empty folders with a warning', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const { sets, warnings } = await loadPhotoSets(dir)
    assert.deepEqual(sets.map((set) => set.name), ['beach', 'market'])
    assert.deepEqual(sets[0].photos.map((photo) => photo.file), ['2.jpg', '10.jpg'])
    assert.deepEqual(sets[0].photos.map((photo) => photo.id), ['photo-1', 'photo-2'])
    assert.equal(sets[0].note, 'Beach with Sam, melon and a big umbrella')
    assert.equal(sets[1].note, '')
    assert.match(sets[0].photos[0].dataUrl, /^data:image\/jpeg;base64,/)
    assert.match(sets[1].photos[0].dataUrl, /^data:image\/png;base64,/)
    assert.ok(warnings.some((warning) => warning.includes('"empty"')))
    assert.ok(sets[0].fingerprint && sets[0].fingerprint !== sets[1].fingerprint)
  })
})

test('an image over 2.5 MB as a data URL is refused before anything runs, naming the file', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    await writeFile(path.join(dir, 'market', 'huge.jpg'), Buffer.alloc(2 * 1024 * 1024, 1))
    await assert.rejects(loadPhotoSets(dir), (error) => {
      assert.ok(error instanceof UsageError)
      assert.match(error.message, /market\/huge\.jpg/)
      assert.match(error.message, /2\.5 MB/)
      return true
    })

    const server = await startFakeServer()
    try {
      await assert.rejects(runEval({ dir, base: server.base, out: path.join(root, 'r.json') }, { fetchImpl: localOnlyFetch() }), /huge\.jpg/)
      assert.equal(server.calls.length, 0)
    } finally {
      await server.close()
    }
  })
})

test('more than ten photos in a set is refused', async () => {
  await withTemp(async (root) => {
    const dir = path.join(root, 'photos')
    await mkdir(path.join(dir, 'many'), { recursive: true })
    for (let index = 0; index < 11; index += 1) await writeFile(path.join(dir, 'many', `${index}.jpg`), Buffer.from('x'))
    await assert.rejects(loadPhotoSets(dir), /11 photos/)
  })
})

/* ------------------------------------------------------- run: fake server */

test('the eval retries a cookie challenge once and keeps the cookie at its origin', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const cookie = '__Secure-memoir-id=fake.signed'
    const challenge = {
      status: 428,
      headers: { 'Set-Cookie': [`other=ignore; Path=/`, `${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax`] },
      json: { error: { code: 'needs-cookie', message: 'Cookie needed.' } },
    }
    const server = await startFakeServer((call) => call.cookie === cookie ? undefined : challenge)
    const other = await startFakeServer(() => challenge)
    try {
      const logs = []
      const out = path.join(root, 'results.json')
      const result = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { log: (line) => logs.push(line) })
      assert.equal(result.results.filter((row) => row.status === 'ok').length, 2)
      assert.deepEqual(server.calls.map((call) => call.cookie), [undefined, cookie, cookie])
      assert.deepEqual(server.calls[0].body, server.calls[1].body)
      assert.ok(!(await readFile(out, 'utf8')).includes(cookie))
      assert.ok(!logs.join('\n').includes(cookie))

      const failed = await runEval({ dir, base: other.base, out: path.join(root, 'other.json'), voices: ['diary'] })
      assert.deepEqual(other.calls.map((call) => call.cookie), [undefined, cookie, cookie, cookie])
      assert.equal(failed.stopped, null)
      assert.deepEqual(failed.results.map(({ status }) => status), ['error', 'error'])
    } finally {
      await Promise.all([server.close(), other.close()])
    }
  })
})

test('a full run writes every set in every voice and saves raw results', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'out', 'results.json')
    const server = await startFakeServer()
    try {
      const logs = []
      const summary = await runEval(
        { dir, base: server.base, out },
        { fetchImpl: localOnlyFetch(), log: (line) => logs.push(line), pollIntervalMs: 0 },
      )
      assert.equal(summary.stopped, null)
      assert.equal(summary.results.length, 8)
      assert.equal(server.calls.length, 8)

      const first = server.calls[0]
      assert.equal(first.url, '/api/generation-jobs')
      assert.deepEqual(Object.keys(first.body).sort(), ['assets', 'musicCue', 'notes', 'tone'])
      assert.equal(first.body.notes, 'Beach with Sam, melon and a big umbrella')
      assert.deepEqual(first.body.assets.map((asset) => asset.id), ['photo-1', 'photo-2'])
      assert.match(first.body.assets[0].dataUrl, /^data:image\/jpeg;base64,/)
      assert.deepEqual(
        server.calls.filter((call) => call.body.assets.length === 2).map((call) => call.body.tone),
        ALL_VOICES,
      )

      const saved = JSON.parse(await readFile(out, 'utf8'))
      assert.equal(saved.results.length, 8)
      assert.equal(saved.stopped, null)
      assert.equal(saved.hosted, false)
      assert.deepEqual(saved.sets.beach.photos, [{ id: 'photo-1', file: '2.jpg' }, { id: 'photo-2', file: '10.jpg' }])
      assert.equal(saved.sets.beach.note, 'Beach with Sam, melon and a big umbrella')
      const entry = saved.results.find((item) => item.set === 'beach' && item.voice === 'diary')
      assert.equal(entry.status, 'ok')
      assert.equal(entry.aiWritten, true)
      assert.equal(entry.draft.sections.length, 2)
      assert.ok(!JSON.stringify(saved).includes('data:image'), 'photos must not be copied into the results')
      assert.ok(logs.some((line) => line.includes('8 to run')))
    } finally {
      await server.close()
    }
  })
})

test('running again resumes: saved memoirs are not asked for twice, and changed photos are redone', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer()
    try {
      await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 4)

      const again = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 4)
      assert.equal(again.planned, 0)

      const wider = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful', 'editorial'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 6)
      assert.equal(wider.results.length, 6)

      await writeFile(path.join(dir, 'market', 'note.txt'), 'A new note about the market')
      await runEval({ dir, base: server.base, out, voices: ['diary', 'playful', 'editorial'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 9)
      const saved = JSON.parse(await readFile(out, 'utf8'))
      assert.equal(saved.results.length, 6)
    } finally {
      await server.close()
    }
  })
})

test('results for a different base are not mixed in', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer()
    try {
      await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      const other = await startFakeServer()
      try {
        await assert.rejects(
          runEval({ dir, base: other.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch() }),
          /different --out/,
        )
        assert.equal(other.calls.length, 0)
      } finally {
        await other.close()
      }
    } finally {
      await server.close()
    }
  })
})

test('a fallback or template memoir is marked as not AI-written', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer((call) => {
      if (call.url === '/api/generation-jobs') {
        return { status: 200, json: { jobId: 'j', status: 'completed', result: draftFor(call.body, 'cloudflare-fallback') } }
      }
      return undefined
    })
    try {
      const logs = []
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), log: (line) => logs.push(line), pollIntervalMs: 0 })
      assert.ok(summary.results.every((entry) => entry.aiWritten === false && entry.backend === 'cloudflare-fallback'))
      assert.ok(logs.some((line) => line.includes('NOT written by the AI')))
    } finally {
      await server.close()
    }
  })
})

test('when the jobs route is missing it uses the direct route and remembers that', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer((call) =>
      call.url === '/api/generation-jobs' ? { status: 404, json: { error: { code: 'not-found', message: 'no' } } } : undefined,
    )
    try {
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary', 'editorial'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(summary.results.length, 4)
      assert.equal(server.calls.filter((call) => call.url === '/api/generation-jobs').length, 1)
      assert.equal(server.calls.filter((call) => call.url === '/api/generate').length, 4)
      assert.ok(summary.results.every((entry) => entry.route === 'generate'))
    } finally {
      await server.close()
    }
  })
})

test('a job that is still running is polled until it finishes', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const polls = new Map()
    const server = await startFakeServer((call) => {
      if (call.method === 'POST' && call.url === '/api/generation-jobs') {
        return { status: 200, json: { jobId: `slow-${call.index}`, status: 'running', stage: 'asset-analysis' } }
      }
      const match = call.method === 'GET' && call.url.match(/^\/api\/generation-jobs\/(slow-\d+)$/)
      if (match) {
        const count = (polls.get(match[1]) || 0) + 1
        polls.set(match[1], count)
        return count < 3
          ? { status: 200, json: { jobId: match[1], status: 'running' } }
          : { status: 200, json: { jobId: match[1], status: 'completed', result: draftFor({ tone: 'diary', assets: [{ id: 'photo-1' }] }) } }
      }
      return undefined
    })
    try {
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0, sleep: async () => {} })
      assert.equal(summary.results.filter((entry) => entry.status === 'ok').length, 2)
      assert.deepEqual([...polls.values()], [3, 3])
    } finally {
      await server.close()
    }
  })
})

test('the daily-limit contract: usage is saved and reply shapes with usage are understood', async () => {
  const usage = { memoirs: { limit: 3, used: 1, remaining: 2 }, rewrites: { limit: 20, used: 0, remaining: 20 }, resetsAt: '2030-01-02T00:00:00.000Z', siteOpen: true }
  assert.deepEqual(extractDraft({ ...draftFor({ tone: 'diary', assets: [{ id: 'a' }] }), usage }).sections.length, 1)
  assert.equal(extractDraft({ result: draftFor({ tone: 'diary', assets: [{ id: 'a' }] }), usage }).sections.length, 1)
  assert.equal(extractDraft({ error: { code: 'x' } }), null)

  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const server = await startFakeServer((call) =>
      call.url === '/api/generation-jobs'
        ? { status: 200, json: { jobId: 'j', status: 'completed', result: draftFor(call.body), usage } }
        : undefined,
    )
    try {
      const out = path.join(root, 'results.json')
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.deepEqual(summary.results[0].usage, usage)
    } finally {
      await server.close()
    }
  })
})

test('a per-minute rate limit is waited out and the same call is tried again', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    let limited = 0
    const server = await startFakeServer((call) => {
      if (call.url === '/api/generation-jobs' && limited < 2) {
        limited += 1
        return { status: 429, headers: { 'Retry-After': '7' }, json: { error: { code: 'rate-limited', message: 'slow down' }, retryAfterSeconds: 7 } }
      }
      return undefined
    })
    try {
      const { sleep, waits } = noSleep()
      const logs = []
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), sleep, log: (line) => logs.push(line), pollIntervalMs: 0 })
      assert.equal(summary.stopped, null)
      assert.equal(summary.results.length, 2)
      assert.deepEqual(waits.slice(0, 2), [8000, 8000])
      assert.ok(logs.some((line) => line.includes('waiting 8 seconds')))
    } finally {
      await server.close()
    }
  })
})

test('a daily or site limit stops cleanly, keeps what was saved, and resumes later', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    let open = true
    const server = await startFakeServer((call) => {
      if (call.url !== '/api/generation-jobs') return undefined
      if (open && call.index >= 2) {
        return {
          status: 429,
          json: {
            error: { code: 'daily-limit', message: 'None left today.' },
            resetsAt: '2030-01-02T00:00:00.000Z',
            usage: { memoirs: { limit: 3, used: 3, remaining: 0 }, rewrites: { limit: 20, used: 0, remaining: 20 }, resetsAt: '2030-01-02T00:00:00.000Z', siteOpen: true },
          },
        }
      }
      return undefined
    })
    try {
      const logs = []
      const summary = await runEval({ dir, base: server.base, out }, { fetchImpl: localOnlyFetch(), log: (line) => logs.push(line), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 3)
      assert.equal(summary.results.length, 2)
      assert.equal(summary.stopped.reason, 'limit')
      assert.equal(summary.stopped.code, 'daily-limit')
      assert.equal(summary.stopped.resetsAt, '2030-01-02T00:00:00.000Z')
      assert.ok(logs.some((line) => line.includes('resume')))

      const saved = JSON.parse(await readFile(out, 'utf8'))
      assert.equal(saved.results.length, 2)
      assert.equal(saved.stopped.code, 'daily-limit')

      open = false
      const resumed = await runEval({ dir, base: server.base, out }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(resumed.stopped, null)
      assert.equal(resumed.results.length, 8)
      assert.equal(server.calls.length, 3 + 6)
      assert.equal(JSON.parse(await readFile(out, 'utf8')).stopped, null)
    } finally {
      await server.close()
    }
  })
})

test('a 503 stops the run cleanly', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer((call) =>
      call.index >= 1 && call.url === '/api/generation-jobs'
        ? { status: 503, json: { error: { code: 'writer-unavailable', message: 'The writer is not available.' } } }
        : undefined,
    )
    try {
      const summary = await runEval({ dir, base: server.base, out }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(server.calls.length, 2)
      assert.equal(summary.results.length, 1)
      assert.equal(summary.stopped.reason, 'unavailable')
      assert.equal(summary.stopped.code, 'writer-unavailable')
      assert.equal(JSON.parse(await readFile(out, 'utf8')).results.length, 1)
    } finally {
      await server.close()
    }
  })
})

test('a rate limit that never clears stops after a few waits instead of looping forever', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer(() => ({ status: 429, json: { error: { code: 'rate-limited', message: 'no' }, retryAfterSeconds: 1 } }))
    try {
      const { sleep, waits } = noSleep()
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary'] }, { fetchImpl: localOnlyFetch(), sleep, pollIntervalMs: 0 })
      assert.equal(summary.stopped.reason, 'limit')
      assert.equal(waits.length, 5)
      assert.equal(summary.results.length, 0)
    } finally {
      await server.close()
    }
  })
})

test('an ordinary failure is recorded and the run goes on, but three in a row stop it', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer((call) =>
      call.url === '/api/generation-jobs' && call.index === 0
        ? { status: 400, json: { error: { code: 'invalid-request', message: 'bad body' } } }
        : undefined,
    )
    try {
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(summary.stopped, null)
      assert.equal(summary.results.filter((entry) => entry.status === 'error').length, 1)
      assert.equal(summary.results.filter((entry) => entry.status === 'ok').length, 3)

      // The failed one is retried on the next run.
      const again = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(again.results.filter((entry) => entry.status === 'ok').length, 4)
    } finally {
      await server.close()
    }

    const broken = await startFakeServer(() => ({ status: 500, json: { error: { code: 'boom', message: 'broke' } } }))
    try {
      const summary = await runEval({ dir, base: broken.base, out: path.join(root, 'broken.json') }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(summary.stopped.reason, 'errors')
      assert.equal(broken.calls.length, 3)
    } finally {
      await broken.close()
    }
  })
})

test('an unreachable server stops the run with a clear message and saves what it has', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const closed = await startFakeServer()
    const base = closed.base
    await closed.close()
    const summary = await runEval({ dir, base, out: path.join(root, 'results.json') }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
    assert.equal(summary.stopped.reason, 'network')
    assert.match(summary.stopped.message, /Could not reach/)
    assert.equal(summary.results.length, 0)
  })
})

test('stopping with an abort signal saves cleanly and can be resumed', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const controller = new AbortController()
    const server = await startFakeServer((call) => {
      if (call.index === 1) controller.abort(new Error('Interrupted'))
      return undefined
    })
    try {
      const summary = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), signal: controller.signal, pollIntervalMs: 0 })
      assert.equal(summary.stopped.reason, 'interrupted')
      const saved = JSON.parse(await readFile(out, 'utf8'))
      assert.equal(saved.stopped.reason, 'interrupted')

      const resumed = await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
      assert.equal(resumed.stopped, null)
      assert.equal(resumed.results.filter((entry) => entry.status === 'ok').length, 4)
    } finally {
      await server.close()
    }
  })
})

/* ------------------------------------------------------- run: hosted guard */

test('a hosted base is refused without --allow-hosted and nothing is called', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    let called = 0
    const fetchImpl = async () => {
      called += 1
      throw new Error('must not be called')
    }
    await assert.rejects(
      runEval({ dir, base: 'https://memoir.example.com', out: path.join(root, 'r.json') }, { fetchImpl }),
      /--allow-hosted/,
    )
    assert.equal(called, 0)
  })
})

test('with --allow-hosted the call count and neuron estimate print before the first call', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const events = []
    const fetchImpl = async (url, init) => {
      events.push(`fetch ${init.method} ${url}`)
      assert.ok(String(url).startsWith('https://memoir.example.com/'))
      assert.equal(init.redirect, 'error')
      const body = JSON.parse(init.body)
      return new Response(JSON.stringify({ jobId: 'j', status: 'completed', result: draftFor(body) }), { status: 200 })
    }
    const { sleep } = noSleep()
    const out = path.join(root, 'hosted.json')

    const dry = await runEval(
      { dir, base: 'https://memoir.example.com', out, allowHosted: true, dryRun: true },
      { fetchImpl, sleep, log: (line) => events.push(`log ${line}`) },
    )
    assert.equal(dry.planned, 8)
    assert.ok(!events.some((event) => event.startsWith('fetch')))
    const plan = events.join('\n')
    assert.match(plan, /Calls: 8 \(2 sets x 4 voices\)/)
    assert.match(plan, /Estimated cost: about [\d,]+ neurons/)
    assert.equal(JSON.parse(await readFile(out, 'utf8').catch(() => 'null')), null)

    events.length = 0
    const summary = await runEval(
      { dir, base: 'https://memoir.example.com', out, allowHosted: true, voices: ['diary'] },
      { fetchImpl, sleep, log: (line) => events.push(`log ${line}`) },
    )
    assert.equal(summary.results.length, 2)
    const firstFetch = events.findIndex((event) => event.startsWith('fetch'))
    const estimate = events.findIndex((event) => /neurons/.test(event))
    assert.ok(estimate >= 0 && estimate < firstFetch, 'the estimate must come before the first call')
    assert.equal(JSON.parse(await readFile(out, 'utf8')).hosted, true)
  })
})

test('the command line: runs against a local server, refuses hosted bases, shows help', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'cli-results.json')
    const server = await startFakeServer()
    const runCli = (args) =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [path.join(TOOL_DIR, 'run.mjs'), ...args], { cwd: root })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk) => { stdout += chunk })
        child.stderr.on('data', (chunk) => { stderr += chunk })
        child.on('close', (code) => resolve({ code, stdout, stderr }))
      })
    try {
      const ok = await runCli([dir, '--base', server.base, '--out', out, '--voices', 'diary'])
      assert.equal(ok.code, 0, ok.stderr)
      assert.match(ok.stdout, /Saved 2 written memoirs/)
      assert.equal(JSON.parse(await readFile(out, 'utf8')).results.length, 2)

      const hosted = await runCli([dir, '--base', 'https://memoir.example.com', '--out', path.join(root, 'h.json')])
      assert.equal(hosted.code, 2)
      assert.match(hosted.stderr, /--allow-hosted/)

      const help = await runCli(['--help'])
      assert.equal(help.code, 0)
      assert.match(help.stdout, /Usage: node tools\/writing-eval\/run\.mjs/)
    } finally {
      await server.close()
    }
  })
})

/* ------------------------------------------------------------------- report */

const VARIANTS = [
  { title: 'Sam and the melon', summary: 'Sam and I spent the afternoon at the beach, eating melon.', quote: 'Next time we bring a bigger umbrella.', first: 'Sam cut the melon with a pocket knife while I held the umbrella.' },
  { title: 'Shade at the water', summary: 'Shade was scarce, so one big umbrella got passed around the beach.', quote: 'Sam still owes me half a melon.', first: 'Everyone wanted the melon but nobody brought a knife.' },
  { title: 'High tide', summary: 'The tide came in while Sam peeled a melon under the umbrella.', quote: 'We left with sandy shoes.', first: 'Under the umbrella it was almost cool, and the melon was warm.' },
  { title: 'An easy afternoon', summary: 'An easy hour by the water with Sam, a melon and one umbrella.', quote: 'Not much happened and that was fine.', first: 'Nobody checked the time at the beach, melon in hand.' },
  { title: 'Market morning', summary: 'Cheese and bread stalls filled the morning.', quote: 'We came home with too much cheese.', first: 'The cheese stall had a line out the door.' },
]

function variantDraft(index, sectionCount) {
  const v = VARIANTS[index]
  const sections = [
    section(0, `Photo one of ${index + 1}`, v.first),
    section(1, 'Waves came up fast', `By ${index + 3} the tide had crept past our shoes and we moved back.`),
  ].slice(0, sectionCount)
  return { title: v.title, summary: v.summary, quote: v.quote, sections }
}

function resultsFixture() {
  const entry = (set, voice, index, sectionCount) => ({
    set,
    voice,
    status: 'ok',
    aiWritten: true,
    draft: variantDraft(index, sectionCount),
  })
  return {
    version: 1,
    createdAt: '2030-01-01T00:00:00.000Z',
    base: 'http://localhost:8787',
    hosted: false,
    sets: {
      beach: { note: 'Beach with Sam, melon and a big umbrella', photos: [{ id: 'photo-1', file: '2.jpg' }, { id: 'photo-2', file: '10.jpg' }] },
      market: { note: '', photos: [{ id: 'photo-1', file: 'a.png' }] },
    },
    results: [
      entry('beach', 'romantic', 0, 2),
      entry('beach', 'playful', 1, 2),
      entry('beach', 'diary', 2, 2),
      entry('beach', 'editorial', 3, 2),
      entry('market', 'diary', 4, 1),
      { set: 'market', voice: 'playful', status: 'error', error: { code: 'x', message: 'y' } },
    ],
  }
}

function pageParts(html) {
  const marker = '<script type="application/json" id="eval-data">'
  const start = html.indexOf(marker)
  assert.ok(start > 0)
  const end = html.indexOf('</script>', start)
  const data = JSON.parse(html.slice(start + marker.length, end))
  return { visible: html.slice(0, start), data }
}

test('the report is one page that embeds everything and uses no outside files', () => {
  const html = buildReport(resultsFixture(), { seed: 1 })
  assert.match(html, /^<!doctype html>/)
  assert.doesNotMatch(html, /<script[^>]*\ssrc=/i)
  assert.doesNotMatch(html, /<link[^>]*rel=["']?stylesheet/i)
  assert.doesNotMatch(html, /https?:\/\/(?!localhost)/i)
  const { data } = pageParts(html)
  assert.equal(data.candidates.length, 5)
  assert.deepEqual(data.criteria, CRITERIA.map((criterion) => criterion.key))
  for (const label of ['True to the photos', 'Specific', 'Sounds human', 'Matches the voice']) {
    assert.ok(html.includes(label), label)
  }
  assert.equal((html.match(/type="radio"/g) || []).length, 5 * 4 * 5)
})

test('voices are shuffled per set and never shown in the page before the reveal', () => {
  const fixture = resultsFixture()
  const orderFor = (seed) => pageParts(buildReport(fixture, { seed })).data.candidates.filter((item) => item.set === 'beach').map((item) => item.voice)
  const orders = new Set([1, 2, 3, 4, 5, 6, 7, 8].map((seed) => orderFor(seed).join(',')))
  assert.ok(orders.size > 1, 'different seeds should give different orders')
  assert.equal(orderFor(3).join(','), orderFor(3).join(','))
  assert.deepEqual([...orderFor(3)].sort(), ['diary', 'editorial', 'playful', 'romantic'])

  const html = buildReport(fixture, { seed: 3 })
  const { visible } = pageParts(html)
  // Everything above the totals table is what a scorer sees before revealing anything.
  const blind = visible.slice(0, visible.indexOf('class="totals"'))
  for (const voice of ['romantic', 'playful', 'diary', 'editorial']) {
    assert.ok(!blind.includes(voice), `${voice} must not appear before the reveal`)
  }
  assert.match(blind, /Version A/)
  assert.match(blind, /Show voice/)
  assert.match(blind, /Show the voice to score this/)
  assert.ok(/disabled/.test(blind))
  // The totals table is labelled as showing voices.
  assert.match(visible, /Automatic check totals by voice \(this shows the voices\)/)
})

test('all text in the report is escaped, and a hostile draft cannot add markup or break the data block', () => {
  const hostile = '<script>alert(1)</script><img src=x onerror=alert(2)>"&\'`'
  const fixture = resultsFixture()
  fixture.sets.beach.note = hostile
  fixture.results[0].draft = {
    title: hostile,
    summary: `${hostile} </script><script>alert(3)</script>`,
    quote: hostile,
    sections: [
      { id: 's1', assetId: 'photo-1', caption: hostile, body: hostile },
      { id: 's2', assetId: 'photo-2', caption: hostile, body: hostile },
    ],
  }
  fixture.results[1].voice = '</script><script>alert(4)</script>'
  fixture.sets['<b>weird set</b>'] = { note: '', photos: [{ id: 'p', file: '"><script>alert(5)</script>' }] }
  fixture.results.push({ ...fixture.results[2], set: '<b>weird set</b>', voice: 'diary' })

  const html = buildReport(fixture, {
    seed: 9,
    photoUrls: { beach: { '2.jpg': 'javascript:alert(6)', '10.jpg': 'data:image/png;base64,AAAA' } },
  })
  assert.doesNotMatch(html, /<script>alert/i)
  assert.doesNotMatch(html, /<img src=x/i)
  assert.doesNotMatch(html, /<b>weird/i)
  assert.doesNotMatch(html, /javascript:/i)
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'))
  assert.ok(html.includes('&lt;b&gt;weird set&lt;/b&gt;'))
  assert.ok(html.includes('src="data:image/png;base64,AAAA"'))
  // Exactly two script blocks: the data and the page code.
  assert.equal((html.match(/<script/g) || []).length, 2)
  assert.equal((html.match(/<\/script>/g) || []).length, 2)
  const { data } = pageParts(html)
  assert.ok(data.candidates.some((item) => item.voice.includes('alert(4)')), 'the data survives as inert text')
  assert.equal(escapeHtml(`<a href="x">'&</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&lt;/a&gt;')
})

test('memoirs written by a fallback show a plain warning, and flags are listed on the card', () => {
  const fixture = resultsFixture()
  fixture.results[0].aiWritten = false
  fixture.results[1].draft.summary = 'A tapestry of Lisbon and small moments in the sun.'
  const html = buildReport(fixture, { seed: 2 })
  assert.match(html, /Not written by the AI/)
  assert.match(html, /Cliche or banned phrase/)
  assert.match(html, /Automatic checks: nothing flagged/)
  assert.match(html, /Automatic check totals by voice/)
})

test('an empty results file still gives a readable page', () => {
  const html = buildReport({ results: [], sets: {} }, { seed: 1 })
  assert.match(html, /No written memoirs/)
  assert.match(html, /0 of 0 scored/)
})

test('score averages are worked out per voice and ignore blanks', () => {
  const keys = CRITERIA.map((criterion) => criterion.key)
  const summary = summarizeScores(
    [
      { voice: 'diary', scores: { trueToPhotos: 4, specific: 2, soundsHuman: null, matchesVoice: 5 } },
      { voice: 'diary', scores: { trueToPhotos: 5, specific: null, soundsHuman: null, matchesVoice: 4 } },
      { voice: 'playful', scores: { trueToPhotos: 1, specific: 1, soundsHuman: 1, matchesVoice: 1 } },
      { voice: 'playful', scores: { trueToPhotos: 9, specific: 0, soundsHuman: 'x', matchesVoice: 3 } },
    ],
    keys,
  )
  assert.deepEqual(summary.diary, { memoirs: 2, averages: { trueToPhotos: 4.5, specific: 2, soundsHuman: null, matchesVoice: 4.5 } })
  assert.deepEqual(summary.playful.averages, { trueToPhotos: 1, specific: 1, soundsHuman: 1, matchesVoice: 2 })
  assert.deepEqual(summarizeScores([], keys), {})
})

test('shuffle keeps every item, does not change the input, and repeats for a seed', () => {
  const items = [1, 2, 3, 4, 5, 6, 7, 8]
  const shuffled = shuffle(items, 42)
  assert.deepEqual([...shuffled].sort(), items)
  assert.deepEqual(items, [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(shuffle(items, 42), shuffled)
  assert.notDeepEqual(shuffle(items, 43), shuffled)
})

test('the report command reads a results file and the photo folder and writes one html file', async () => {
  await withTemp(async (root) => {
    const dir = await makePhotoFolder(root)
    const out = path.join(root, 'results.json')
    const server = await startFakeServer()
    try {
      await runEval({ dir, base: server.base, out, voices: ['diary', 'playful'] }, { fetchImpl: localOnlyFetch(), pollIntervalMs: 0 })
    } finally {
      await server.close()
    }
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(TOOL_DIR, 'report.mjs'), out, '--seed', '4'], { cwd: root })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.on('close', (code) => resolve({ code, stdout, stderr }))
    })
    assert.equal(result.code, 0, result.stderr)
    const html = await readFile(path.join(root, 'results.html'), 'utf8')
    assert.match(html, /Version A/)
    assert.match(html, /<img src="data:image\/jpeg;base64,/)
    assert.match(html, /<img src="data:image\/png;base64,/)
    assert.equal(pageParts(html).data.candidates.length, 4)
  })
})

/* ------------------------------------------------------------------- folder */

test('the folder keeps photos and results out of git', async () => {
  const ignore = await readFile(path.join(TOOL_DIR, '.gitignore'), 'utf8')
  const lines = ignore.split(/\r?\n/).map((line) => line.trim())
  assert.ok(lines.includes('photos/'))
  assert.ok(lines.includes('results/'))
  const readme = await readFile(path.join(TOOL_DIR, 'README.md'), 'utf8')
  assert.match(readme, /--allow-hosted/)
})

test('the code inside the report page parses and includes the score summary function', () => {
  const html = buildReport(resultsFixture(), { seed: 1 })
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
  assert.equal(blocks.length, 1)
  assert.doesNotThrow(() => new Function(blocks[0]))
  assert.match(blocks[0], /function summarizeScores\(entries, keys\)/)
})
