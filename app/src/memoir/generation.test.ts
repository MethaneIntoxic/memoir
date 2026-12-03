import assert from 'node:assert/strict'
import test from 'node:test'
import { describeGenerationFailure, isPlainDraftBackend, startComposeGeneration, type ComposeGenerationProgress } from './generation.ts'
import { HostedWriteError } from './usage.ts'
import { createSampleAssets, createSampleGeneratePayload } from './test-fixtures.ts'

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('native thermal, timeout, and memory errors become actionable mobile copy', () => {
  assert.match(describeGenerationFailure(new Error('native-ai-device-too-hot')), /cool/i)
  assert.match(describeGenerationFailure(new Error('native-ai-generation-timeout')), /two-minute limit/i)
  assert.match(describeGenerationFailure(new Error('native-ai-insufficient-memory-now')), /Close other apps/i)
})

test('startComposeGeneration polls the job endpoint until the memoir draft is ready', async () => {
  const progressUpdates: ComposeGenerationProgress[] = []
  const payload = createSampleGeneratePayload()
  let pollCount = 0

  const result = await startComposeGeneration({
    apiBase: 'http://localhost:8787/api',
    assets: createSampleAssets(),
    tone: 'romantic',
    notes: 'Late sunlight and the quiet after goodbye.',
    musicCue: 'Station piano',
    onProgress(progress) {
      progressUpdates.push(progress)
    },
    wait: async () => {},
    fetchImpl: async (input) => {
      const url = String(input)

      if (url.endsWith('/generation-jobs')) {
        return jsonResponse({
          jobId: 'job-1',
          status: 'queued',
          stage: 'queued',
          progressPct: 6,
          pollPath: '/api/generation-jobs/job-1',
        })
      }

      pollCount += 1

      if (pollCount === 1) {
        return jsonResponse({
          jobId: 'job-1',
          status: 'running',
          stage: 'asset-analysis',
          progressPct: 24,
        })
      }

      return jsonResponse({
        jobId: 'job-1',
        status: 'completed',
          stage: 'memoir-draft',
        progressPct: 100,
        result: payload,
      })
    },
  })

  assert.equal(result.title, payload.title)
  assert.deepEqual(
    progressUpdates.map((entry) => entry.stage),
    ['queued', 'queued', 'asset-analysis', 'memoir-draft'],
  )
  assert.equal(progressUpdates.at(-1)?.status, 'completed')
})

test('startComposeGeneration falls back to the legacy direct endpoint when jobs are unavailable', async () => {
  const progressUpdates: ComposeGenerationProgress[] = []
  const payload = createSampleGeneratePayload()
  const calledUrls: string[] = []

  const result = await startComposeGeneration({
    apiBase: 'http://localhost:8787/api',
    assets: createSampleAssets(),
    tone: 'diary',
    notes: 'A carriage reflection and a careful ending.',
    musicCue: 'Night train',
    onProgress(progress) {
      progressUpdates.push(progress)
    },
    fetchImpl: async (input) => {
      const url = String(input)
      calledUrls.push(url)

      if (url.endsWith('/generation-jobs')) {
        return new Response('', { status: 404 })
      }

      return jsonResponse(payload)
    },
  })

  assert.equal(result.summary, payload.summary)
  assert.deepEqual(calledUrls, ['http://localhost:8787/api/generation-jobs', 'http://localhost:8787/api/generate'])
  assert.equal(progressUpdates.some((entry) => entry.mode === 'legacy-direct' && entry.stage === 'legacy-direct'), true)
  assert.equal(progressUpdates.at(-1)?.status, 'completed')
})

test('startComposeGeneration cancels a server job when polling is aborted', async () => {
  const controller = new AbortController()
  const calledUrls: string[] = []

  await assert.rejects(
    () =>
      startComposeGeneration({
        apiBase: 'http://localhost:8787/api',
        assets: createSampleAssets(),
        tone: 'romantic',
        notes: 'Late sunlight and the quiet after goodbye.',
        musicCue: 'Station piano',
        signal: controller.signal,
        wait: async () => {
          controller.abort()
          throw new DOMException('Aborted', 'AbortError')
        },
        fetchImpl: async (input, init) => {
          const url = String(input)
          calledUrls.push(`${init?.method || 'GET'} ${url}`)

          if (url.endsWith('/generation-jobs')) {
            return jsonResponse({
              jobId: 'job-1',
              status: 'running',
              stage: 'asset-analysis',
              progressPct: 24,
              pollPath: '/api/generation-jobs/job-1',
            })
          }

          return jsonResponse({ ok: true, job: { id: 'job-1', status: 'cancelled' } })
        },
      }),
    /Aborted/,
  )

  assert.deepEqual(calledUrls, [
    'POST http://localhost:8787/api/generation-jobs',
    'POST http://localhost:8787/api/generation-jobs/job-1/cancel',
  ])
})

test('startComposeGeneration stages bounded photo context and keeps base64 out of the generation request', async () => {
  const generateCalls: unknown[] = []
  const stagedAssets: unknown[] = []
  let clearCount = 0
  const payload = createSampleGeneratePayload()

  const result = await startComposeGeneration({
    apiBase: '/api',
    assets: createSampleAssets(),
    tone: 'romantic',
    notes: 'bridge note',
    musicCue: 'bridge cue',
    nativeRuntimeBridge: {
      health: async () => ({ available: true }),
      prepare: async () => ({ available: true }),
      stageAsset: async (request) => {
        stagedAssets.push(request)
        return { staged: true }
      },
      clearStagedAssets: async () => {
        clearCount += 1
        return { cleared: true }
      },
      generateMemoir: async (request) => {
        generateCalls.push(request)
        return payload
      },
      rewrite: async () => ({ text: 'rewritten' }),
      cancelGeneration: async () => ({ cancelled: true }),
    },
    fetchImpl: async () => {
      throw new Error('fetch should not be used')
    },
  })

  assert.equal(result.title, payload.title)
  assert.equal(generateCalls.length, 1)
  assert.equal((generateCalls[0] as { tone: string }).tone, 'romantic')
  assert.deepEqual((generateCalls[0] as { assets: unknown[] }).assets, [
    { id: 'asset-1' },
    { id: 'asset-2' },
    { id: 'asset-3' },
  ])
  assert.equal(JSON.stringify(generateCalls[0]).includes('data:image/'), false)
  assert.deepEqual(stagedAssets, [
    { assetId: 'asset-1', dataUrl: 'data:image/jpeg;base64,aaaa' },
    { assetId: 'asset-2', dataUrl: 'data:image/jpeg;base64,bbbb' },
    { assetId: 'asset-3', dataUrl: 'data:image/jpeg;base64,cccc' },
  ])
  assert.equal(clearCount, 2)
})

test('native generation rejects sections that do not preserve selected photo order', async () => {
  const bridge = {
    health: async () => ({ available: true }),
    prepare: async () => ({ available: true }),
    stageAsset: async () => ({ staged: true }),
    clearStagedAssets: async () => ({ cleared: true }),
    generateMemoir: async () => ({
      title: 'Wrong order',
      summary: 'Invalid native output',
      quote: 'Nope',
      sections: [
        { id: 'section-2', assetId: 'asset-2', caption: 'Two', body: 'Two' },
        { id: 'section-1', assetId: 'asset-1', caption: 'One', body: 'One' },
        { id: 'section-3', assetId: 'asset-3', caption: 'Three', body: 'Three' },
      ],
    }),
    rewrite: async () => ({ text: 'unused' }),
    cancelGeneration: async () => ({ cancelled: true }),
  }

  await assert.rejects(
    startComposeGeneration({
      apiBase: '/api',
      assets: createSampleAssets(),
      tone: 'diary',
      notes: '',
      musicCue: '',
      nativeRuntimeBridge: bridge,
      fetchImpl: async () => new Response(null, { status: 500 }),
    }),
    /wrong photos/,
  )
})

const hostedUsage = {
  memoirs: { limit: 3, used: 1, remaining: 2 },
  rewrites: { limit: 20, used: 0, remaining: 20 },
  resetsAt: '2030-06-15T00:00:00.000Z',
  siteOpen: true,
}

test('photos are sent without their capture date or anything else about them', async () => {
  const bodies: Array<{ assets: Array<Record<string, unknown>> }> = []
  const payload = createSampleGeneratePayload()
  const dated = createSampleAssets().map((asset) => ({ ...asset, takenAt: '2025-06-14', gps: 'secret' }))

  await startComposeGeneration({
    apiBase: '/api',
    assets: dated,
    tone: 'diary',
    notes: '',
    musicCue: '',
    fetchImpl: async (input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return String(input).endsWith('/generation-jobs') ? new Response('', { status: 404 }) : jsonResponse(payload)
    },
  })

  // Both the jobs request and the direct fallback.
  assert.equal(bodies.length, 2)
  for (const body of bodies) {
    for (const asset of body.assets) {
      assert.deepEqual(Object.keys(asset).sort(), ['dataUrl', 'height', 'id', 'name', 'width'])
    }
    assert.equal(JSON.stringify(body).includes('2025-06-14'), false)
    assert.equal(JSON.stringify(body).includes('secret'), false)
  }
  // What stays on this device is untouched.
  assert.equal(dated[0].takenAt, '2025-06-14')
})

test('a 428 refreshes usage and the same request is sent once more; usage comes from the answer', async () => {
  const payload = createSampleGeneratePayload()
  const calls: string[] = []
  const usages: unknown[] = []
  let refreshed = 0

  const result = await startComposeGeneration({
    apiBase: '/api',
    assets: createSampleAssets(),
    tone: 'diary',
    notes: '',
    musicCue: '',
    wait: async () => {},
    onUsage: (usage) => usages.push(usage),
    refreshUsage: async () => { refreshed += 1 },
    fetchImpl: async (input) => {
      calls.push(String(input))
      return calls.length === 1
        ? jsonResponse({ error: { code: 'needs-cookie', message: 'Cookie needed.' } }, 428)
        : jsonResponse({ jobId: 'job-1', status: 'completed', stage: 'completed', progressPct: 100, result: payload, usage: hostedUsage })
    },
  })

  assert.equal(result.title, payload.title)
  assert.equal(refreshed, 1)
  assert.deepEqual(calls, ['/api/generation-jobs', '/api/generation-jobs'])
  assert.deepEqual(usages, [hostedUsage])
})

test('a daily limit is a clear refusal with the reset time, and the usage is passed on', async () => {
  const usages: unknown[] = []
  const exhausted = { ...hostedUsage, memoirs: { limit: 3, used: 3, remaining: 0 } }

  await assert.rejects(
    startComposeGeneration({
      apiBase: '/api',
      assets: createSampleAssets(),
      tone: 'diary',
      notes: '',
      musicCue: '',
      onUsage: (usage) => usages.push(usage),
      fetchImpl: async () => jsonResponse({
        error: { code: 'daily-limit', message: 'None left today.' },
        resetsAt: hostedUsage.resetsAt,
        usage: exhausted,
      }, 429),
    }),
    (error: unknown) => {
      assert.ok(error instanceof HostedWriteError)
      assert.equal(error.code, 'daily-limit')
      assert.match(describeGenerationFailure(error), /^None left today\. More at .+\.$/)
      return true
    },
  )
  assert.deepEqual(usages, [exhausted])

  await assert.rejects(
    startComposeGeneration({
      apiBase: '/api',
      assets: createSampleAssets(),
      tone: 'diary',
      notes: '',
      musicCue: '',
      fetchImpl: async () => jsonResponse({ error: { code: 'writer-unavailable', message: 'Writing is unavailable right now.' } }, 503),
    }),
    (error: unknown) => {
      assert.equal(describeGenerationFailure(error), "Writing isn't available right now. Try again in a moment.")
      return true
    },
  )
})

test('a dropped connection reads as a network problem, not as a server message', async () => {
  await assert.rejects(
    startComposeGeneration({
      apiBase: '/api',
      assets: createSampleAssets(),
      tone: 'diary',
      notes: '',
      musicCue: '',
      fetchImpl: async () => { throw new TypeError('Failed to fetch') },
    }),
    (error: unknown) => {
      assert.equal(describeGenerationFailure(error), "Couldn't reach Memoir. Check your connection and try again.")
      return true
    },
  )
})

test('only template and fallback backends count as a plain draft', () => {
  for (const backend of ['fallback', 'cloudflare-fallback', 'local-prototype', 'Template']) {
    assert.equal(isPlainDraftBackend(backend), true, backend)
  }
  for (const backend of ['ollama', 'embedded-llama', 'cloudflare-workers-ai', 'sample-film-roll', '', undefined]) {
    assert.equal(isPlainDraftBackend(backend), false, String(backend))
  }
})
