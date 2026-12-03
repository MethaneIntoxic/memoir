import assert from 'node:assert/strict'
import test from 'node:test'
import { HostedWriteError } from '../memoir/usage.ts'
import { rewriteWithRuntime, type NativeRuntimeBridge } from './runtime-adapter.ts'

function createBridge(overrides: Partial<NativeRuntimeBridge> = {}): NativeRuntimeBridge {
  return {
    health: async () => ({ available: true }),
    prepare: async () => ({ available: true }),
    stageAsset: async () => ({ staged: true }),
    clearStagedAssets: async () => ({ cleared: true }),
    generateMemoir: async () => ({}),
    rewrite: async () => ({ text: 'polished' }),
    cancelGeneration: async () => ({ cancelled: true }),
    ...overrides,
  }
}

test('native rewrite prepares the model before the first rewrite', async () => {
  const calls: string[] = []
  const bridge = createBridge({
    health: async () => {
      calls.push('health')
      return { available: false, reason: 'native-ai-model-needs-prepare' }
    },
    prepare: async () => {
      calls.push('prepare')
      return { available: true }
    },
    rewrite: async (payload) => {
      calls.push(`rewrite:${payload.tone}:${payload.text}`)
      return { text: 'ready after prepare' }
    },
  })

  const result = await rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'Original passage',
    bridge,
  })

  assert.deepEqual(result, { text: 'ready after prepare' })
  assert.deepEqual(calls, ['health', 'prepare', 'rewrite:diary:Original passage'])
})

test('native rewrite fails closed when preparation does not make the runtime available', async () => {
  let rewriteCalled = false
  const bridge = createBridge({
    health: async () => ({ available: false, reason: 'native-ai-model-needs-prepare' }),
    prepare: async () => ({ available: false, reason: 'native-ai-unsupported-memory' }),
    rewrite: async () => {
      rewriteCalled = true
      return { text: 'must not run' }
    },
  })

  await assert.rejects(
    rewriteWithRuntime({ apiBase: '/api', tone: 'editorial', text: 'Original passage', bridge }),
    /native-ai-unsupported-memory/,
  )
  assert.equal(rewriteCalled, false)
})

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

const rewriteUsage = {
  memoirs: { limit: 3, used: 0, remaining: 3 },
  rewrites: { limit: 20, used: 1, remaining: 19 },
  resetsAt: '2030-06-15T00:00:00.000Z',
  siteOpen: true,
}

test('a hosted rewrite passes on the usage in the answer, and sends no photos', async () => {
  const usages: unknown[] = []
  const bodies: string[] = []
  const result = await rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'Original passage',
    onUsage: (usage) => usages.push(usage),
    fetchImpl: async (_input, init) => {
      bodies.push(String(init?.body))
      return jsonResponse({ text: 'Better passage', usage: rewriteUsage })
    },
  })
  assert.deepEqual(result, { text: 'Better passage', usage: rewriteUsage })
  assert.deepEqual(usages, [rewriteUsage])
  assert.deepEqual(JSON.parse(bodies[0]), { mode: 'rewrite-block', tone: 'diary', text: 'Original passage' })
})

test('a rewrite that needs the cookie refreshes usage and tries once more', async () => {
  let calls = 0
  let refreshed = 0
  const result = await rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'Original passage',
    refreshUsage: async () => { refreshed += 1 },
    fetchImpl: async () => {
      calls += 1
      return calls === 1
        ? jsonResponse({ error: { code: 'needs-cookie', message: 'Cookie needed.' } }, 428)
        : jsonResponse({ text: 'Better passage' })
    },
  })
  assert.deepEqual(result, { text: 'Better passage' })
  assert.equal(calls, 2)
  assert.equal(refreshed, 1)
})

test('a rewrite over the daily limit is a clear refusal and updates the usage', async () => {
  const usages: unknown[] = []
  const used = { ...rewriteUsage, rewrites: { limit: 20, used: 20, remaining: 0 } }
  await assert.rejects(
    rewriteWithRuntime({
      apiBase: '/api',
      tone: 'diary',
      text: 'Original passage',
      onUsage: (usage) => usages.push(usage),
      fetchImpl: async () => jsonResponse({
        error: { code: 'daily-limit', message: 'None left today.' },
        resetsAt: rewriteUsage.resetsAt,
        usage: used,
      }, 429),
    }),
    (error: unknown) => error instanceof HostedWriteError && error.code === 'daily-limit',
  )
  assert.deepEqual(usages, [used])

  await assert.rejects(
    rewriteWithRuntime({ apiBase: '/api', tone: 'diary', text: 'x', fetchImpl: async () => new Response('nope', { status: 500 }) }),
    /Section rewrite failed \(500\)/,
  )
})

test('a hosted rewrite explains the 60-second timeout', async (t) => {
  const timeout = new AbortController()
  const createTimeout = t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const pending = rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'Original passage',
    fetchImpl: async (_input, init) => {
      assert.ok(init?.signal)
      const signal = init.signal
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })
  const rejected = assert.rejects(pending, { message: 'Rewriting took too long. Try again.' })
  timeout.abort(new DOMException('Timed out', 'TimeoutError'))
  await rejected
  assert.deepEqual(createTimeout.mock.calls.map(({ arguments: args }) => args), [[60_000]])
})

test('caller cancellation still wins if the hosted rewrite timeout fires before the rejection is handled', async (t) => {
  const timeout = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal)
  const controller = new AbortController()
  const pending = rewriteWithRuntime({
    apiBase: '/api',
    tone: 'diary',
    text: 'Original passage',
    signal: controller.signal,
    fetchImpl: async (_input, init) => {
      assert.ok(init?.signal)
      const signal = init.signal
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })
  const rejected = assert.rejects(pending, { name: 'AbortError' })
  controller.abort()
  timeout.abort(new DOMException('Timed out', 'TimeoutError'))
  await rejected
})

test('a local HTTP rewrite has no hosted timeout', async (t) => {
  const createTimeout = t.mock.method(AbortSignal, 'timeout')
  const result = await rewriteWithRuntime({
    apiBase: 'http://localhost:8787/api',
    tone: 'diary',
    text: 'Original passage',
    fetchImpl: async (_input, init) => {
      assert.equal(init?.signal, undefined)
      return jsonResponse({ text: 'Better passage' })
    },
  })
  assert.deepEqual(result, { text: 'Better passage' })
  assert.equal(createTimeout.mock.callCount(), 0)
})
