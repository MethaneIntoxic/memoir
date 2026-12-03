import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { AiBudget } from '../worker/ai-budget.mjs'
import worker, * as workerModule from '../worker/index.mjs'

test('the Worker exports the real AiBudget class', () => {
  assert.equal(workerModule.AiBudget, AiBudget)
})

test('the Worker handles requests without reading the budget binding', async () => {
  const draft = {
    title: 'Train ride',
    summary: 'We took the train home.',
    quote: 'Glad we caught the train.',
    sections: [{ assetId: 'photo', caption: 'At the station', body: 'We waited for the train.' }],
  }
  let budgetReads = 0
  const env = new Proxy({
    ASSETS: { fetch: () => new Response('Memoir') },
    AI: {
      run(_model, input) {
        if (Array.isArray(input.messages.at(-1).content)) return { response: 'A train platform' }
        if (input.max_tokens === 180) return { response: 'We caught the train.' }
        return { response: JSON.stringify(draft) }
      },
    },
  }, {
    get(target, key) {
      if (key === 'AI_BUDGET') {
        budgetReads += 1
        throw new Error('AI_BUDGET must stay idle in step 1')
      }
      return Reflect.get(target, key)
    },
  })

  function fetch(path, body) {
    const init = body === undefined ? undefined : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
    return worker.fetch(new Request(new URL(path, 'https://memoir.example'), init), env)
  }

  assert.equal(await (await fetch('/')).text(), 'Memoir')
  assert.equal((await (await fetch('/api/health')).json()).available, true)
  assert.equal((await fetch('/api/unknown')).status, 404)
  const input = { assets: [{ id: 'photo', dataUrl: 'data:image/jpeg;base64,YQ==' }] }
  const composed = await (await fetch('/api/generate', input)).json()
  assert.equal(composed.title, draft.title)
  assert.equal(composed.diagnostics.backend, 'cloudflare-workers-ai')
  const job = await (await fetch('/api/generation-jobs', input)).json()
  assert.equal(job.status, 'completed')
  assert.equal(job.result.title, draft.title)
  assert.equal((await (await fetch(`/api/generation-jobs/${job.jobId}/cancel`, {})).json()).status, 'cancelled')
  assert.deepEqual(await (await fetch('/api/generate', { mode: 'rewrite-block', text: draft.quote })).json(), {
    text: 'We caught the train.',
    backend: 'cloudflare-workers-ai',
  })
  assert.equal(budgetReads, 0)
})

test('Wrangler binds AI_BUDGET and creates its SQLite class in v1', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'))
  assert.deepEqual(config.durable_objects.bindings.find(({ name }) => name === 'AI_BUDGET'), {
    name: 'AI_BUDGET',
    class_name: 'AiBudget',
  })
  assert.ok(config.migrations.find(({ tag }) => tag === 'v1')?.new_sqlite_classes.includes('AiBudget'))
})
