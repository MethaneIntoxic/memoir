import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import worker, { AiBudget } from '../worker/index.mjs'
import { sqliteBudgetStore } from '../worker/ai-budget.mjs'
import { budgetLimits, createBudget } from '../worker/quota.mjs'
import { canonicalNetwork } from '../worker/quota-client.mjs'

const MIDNIGHT = Date.parse('2026-12-03T00:00:00Z')
const IP = '203.0.113.42'
const REWRITE = { mode: 'rewrite-block', text: 'Private passage' }
const COMPOSE = { notes: 'Private note', assets: [{ id: 'test-photo', dataUrl: 'data:image/jpeg;base64,/9j/' }] }
const TOKENS = { prompt_tokens: 100, completion_tokens: 10 }
// Neurons for one call with TOKENS on Llama 4 Scout, rounded up per stage.
const CALL = 4
// Reserved before each stage of a one-photo memoir, and for a rewrite.
const VISION = 158
const STORY = 168
const SECOND_STORY = 61
const REWRITE_ESTIMATE = 40
const MEMOIR = {
  title: 'On the way',
  summary: 'We stopped for lunch.',
  quote: 'Glad we stopped.',
  sections: [{ assetId: 'test-photo', caption: 'A stop for lunch', body: 'We ate by the window.' }],
}

function deferred() {
  return Promise.withResolvers()
}

async function until(condition) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (await condition()) return
    await tick()
  }
  assert.fail('Condition was never met')
}

function aiResponse(options) {
  const response = options.max_tokens === 90 ? 'A table by a window.'
    : options.max_tokens === 180 ? 'We stopped here.'
      : JSON.stringify(MEMOIR)
  return { response, usage: TOKENS }
}

function fixture(t, limits = {}) {
  let clock = MIDNIGHT - 3_600_000
  t.mock.method(Date, 'now', () => clock)
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sql = {
    exec(query, ...args) {
      const statement = db.prepare(query)
      if (statement.columns().length) return { toArray: () => statement.all(...args) }
      statement.run(...args)
    },
  }
  let alarm = null
  const storage = {
    sql,
    async getAlarm() { return alarm },
    async setAlarm(time) { alarm = time },
    transactionSync(operation) {
      db.exec('BEGIN')
      try {
        const result = operation()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
  }
  let queue = Promise.resolve()
  const object = new AiBudget({
    storage,
    blockConcurrencyWhile(operation) {
      const result = queue.then(operation)
      queue = result.catch(() => {})
      return result
    },
  }, limits)
  const calls = []
  const limiterKeys = []
  const limiter = {
    async limit({ key }) {
      limiterKeys.push(key)
      return { success: true }
    },
  }
  const env = {
    AI_BUDGET: {
      getByName() {
        return { fetch: (url, init) => object.fetch(new Request(url, init)) }
      },
    },
    AI: {
      run(model, options) {
        calls.push({ model, options })
        return aiResponse(options)
      },
    },
    COMPOSE_LIMITER: limiter,
    REWRITE_LIMITER: limiter,
    GLOBAL_AI_LIMITER: limiter,
    ASSETS: { fetch: () => new Response('Memoir') },
  }

  async function request(path, { cookie, body, ip = IP, headers = {}, signal, ctx } = {}) {
    return worker.fetch(new Request(`https://memoir.example${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(ip === null ? {} : { 'cf-connecting-ip': ip }),
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    }), env, ctx)
  }

  let session
  async function signIn() {
    session ??= cookieFrom(await request('/api/usage'))
    return session
  }

  return {
    env, db, storage, calls, limiterKeys, request, signIn,
    setTime: (time) => { clock = time },
    async fireAlarm() {
      assert.ok(alarm !== null && alarm <= clock)
      alarm = null
      await object.alarm()
    },
    // A write is signed in unless the test passes `cookie: null` or its own cookie.
    async write(body = COMPOSE, options = {}) {
      const cookie = options.cookie === undefined ? await signIn() : options.cookie
      return request('/api/generate', { body, ...options, cookie: cookie || undefined })
    },
    usage: (options) => request('/api/usage', options),
    neurons: () => db.prepare('SELECT neurons FROM day_budget ORDER BY day DESC LIMIT 1').get()?.neurons,
    holds: () => db.prepare('SELECT * FROM writing_hold').all().map((row) => ({ ...row })),
    budget: () => createBudget(sqliteBudgetStore(storage), {
      limits: budgetLimits(limits),
      now: Date.now,
      randomSecret: () => 'test-secret',
    }),
  }
}

function cookieFrom(response) {
  return response.headers.get('set-cookie').split(';')[0]
}

async function assertError(response, status, code) {
  assert.equal(response.status, status)
  const payload = await response.json()
  assert.equal(payload.error.code, code)
  return payload
}

test('successful memoirs use the default daily limit and keep the job response shape', async (t) => {
  const app = fixture(t)
  const initial = await app.usage()
  const cookie = cookieFrom(initial)
  assert.deepEqual(await initial.json(), {
    memoirs: { limit: 3, used: 0, remaining: 3 },
    rewrites: { limit: 20, used: 0, remaining: 20 },
    resetsAt: new Date(MIDNIGHT).toISOString(),
    siteOpen: true,
    rewriteOpen: true,
  })

  for (const used of [1, 2, 3]) {
    const response = await app.request('/api/generation-jobs', { cookie, body: COMPOSE })
    assert.equal(response.status, 200)
    const job = await response.json()
    assert.equal(job.status, 'completed')
    assert.equal(job.result.title, MEMOIR.title)
    assert.deepEqual(job.usage.memoirs, { limit: 3, used, remaining: 3 - used })
  }

  const error = await assertError(await app.write(COMPOSE, { cookie }), 429, 'daily-limit')
  assert.equal(error.resetsAt, error.usage.resetsAt)
  assert.equal(error.usage.memoirs.remaining, 0)
  assert.equal(app.calls.length, 6)
})

test('parallel writes cannot both reserve the last slot', async (t) => {
  const app = fixture(t, { PERSON_DAILY_REWRITES: '1' })
  const cookie = cookieFrom(await app.usage())
  const started = deferred()
  const finish = deferred()
  let calls = 0
  app.env.AI.run = async () => {
    calls += 1
    started.resolve()
    return finish.promise
  }

  const first = app.write(REWRITE, { cookie })
  await started.promise
  try {
    const error = await assertError(await app.write(REWRITE, { cookie }), 429, 'daily-limit')
    assert.deepEqual(error.usage.rewrites, { limit: 1, used: 0, remaining: 0 })
    assert.equal(calls, 1)
  } finally {
    finish.resolve({ response: 'Rewritten', usage: TOKENS })
    assert.equal((await first).status, 200)
  }
})

test('many parallel writes with one cookie reserve exactly the person limit', async (t) => {
  const app = fixture(t, { PERSON_DAILY_REWRITES: '2' })
  const cookie = await app.signIn()
  const release = deferred()
  app.env.AI.run = async () => {
    await release.promise
    return { response: 'Rewritten', usage: TOKENS }
  }
  const writes = Array.from({ length: 6 }, () => app.write(REWRITE, { cookie }))
  await until(() => app.holds().length === 2)
  release.resolve()
  const statuses = (await Promise.all(writes)).map((response) => response.status).sort()
  assert.deepEqual(statuses, [200, 200, 429, 429, 429, 429])
})

test('a write without a valid cookie does no work and gets a cookie to retry with', async (t) => {
  const app = fixture(t)
  for (const cookie of [null, '__Secure-memoir-id=garbage']) {
    for (const body of [COMPOSE, REWRITE]) {
      const response = await app.write(body, { cookie })
      assert.equal(response.status, 428)
      assert.equal((await response.json()).error.code, 'needs-cookie')
      const header = response.headers.get('set-cookie')
      for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/api']) {
        assert.ok(header.includes(`; ${attribute}`))
      }
    }
  }
  assert.deepEqual(app.calls, [])
  assert.deepEqual(app.limiterKeys, [])
  assert.deepEqual(app.holds(), [])
  assert.equal(app.neurons() ?? 0, 0)

  const retry = await app.write(COMPOSE, { cookie: cookieFrom(await app.write(COMPOSE, { cookie: null })) })
  assert.equal(retry.status, 200)
})

test('parallel first requests with no cookie reserve nothing and call no model', async (t) => {
  const app = fixture(t)
  const responses = await Promise.all(Array.from({ length: 8 }, () => app.write(COMPOSE, { cookie: null })))
  assert.deepEqual(responses.map((response) => response.status), Array(8).fill(428))
  assert.equal(app.calls.length, 0)
  assert.deepEqual(app.holds(), [])
})

test('failed photos, invalid first story, and successful second story all contribute usage', async (t) => {
  const app = fixture(t)
  const models = []
  app.env.AI.run = (model, options) => {
    models.push(model)
    const usage = { prompt_tokens: 10_000, completion_tokens: 50 }
    if (options.max_tokens === 90) throw Object.assign(new Error('Photo failed'), { usage })
    return { response: models.length === 2 ? 'Invalid draft' : JSON.stringify(MEMOIR), usage }
  }
  const response = await app.write()
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.memoirs.used, 1)
  assert.equal(models.length, 3)
  assert.equal(models[0], models[1])
  assert.match(models[2], /gemma/)
  // 249.3 for each Scout call and 92.3 for the Gemma call, rounded up per stage.
  assert.equal(app.neurons(), 250 + 250 + 93)
})

test('each stage is reserved, checked and reconciled before the next one starts', async (t) => {
  const app = fixture(t)
  const held = []
  app.env.AI.run = (_model, options) => {
    held.push(app.neurons())
    return aiResponse(options)
  }
  assert.equal((await app.write()).status, 200)
  assert.deepEqual(held, [VISION, CALL + STORY])
  assert.equal(app.neurons(), 2 * CALL)
  assert.deepEqual(app.holds().map((hold) => hold.outstanding), [0])
})

test('the site budget is checked again before the story call', async (t) => {
  const app = fixture(t, { SITE_DAILY_NEURONS: 386 })
  let calls = 0
  app.env.AI.run = () => {
    calls += 1
    return { response: 'A table.', usage: { prompt_tokens: 15_000, completion_tokens: 10 } }
  }
  const error = await assertError(await app.write(), 429, 'site-limit')
  assert.equal(calls, 1)
  assert.equal(error.usage.memoirs.used, 0)
  assert.equal(error.usage.siteOpen, false)
  assert.equal(error.resetsAt, error.usage.resetsAt)
  assert.equal(app.neurons(), 369)
})

test('admission needs only the photos and first story, and checks the second story at handoff', async (t) => {
  const app = fixture(t, { SITE_DAILY_NEURONS: STORY + VISION + 2 * CALL })
  assert.equal((await app.write()).status, 200)
  assert.equal(app.calls.length, 2)
  const calls = []
  app.env.AI.run = (model, options) => {
    calls.push(model)
    if (options.max_tokens === 90) return aiResponse(options)
    return { response: 'Invalid draft', usage: { prompt_tokens: 11_000, completion_tokens: 0 } }
  }
  const error = await assertError(await app.write(), 429, 'site-limit')
  assert.deepEqual(error.usage.memoirs, { limit: 3, used: 1, remaining: 2 })
  assert.equal(calls.length, 2)
  assert.equal(calls[0], calls[1])
  assert.equal(app.neurons(), 3 * CALL + 270)
})

for (const [name, usage] of [
  ['missing', undefined],
  ['zero', { prompt_tokens: 0, completion_tokens: 0 }],
  ['malformed', { prompt_tokens: '12', completion_tokens: 1.5 }],
  ['negative', { prompt_tokens: -5, completion_tokens: 10 }],
]) {
  test(`${name} usage keeps the estimate for the calls that ran and nothing for the second model`, async (t) => {
    const app = fixture(t)
    app.env.AI.run = (_model, options) => ({ response: aiResponse(options).response, usage })
    assert.equal((await app.write()).status, 200)
    assert.equal(app.neurons(), VISION + STORY)
    app.env.AI.run = () => ({ response: 'We stopped here.', usage })
    assert.equal((await app.write(REWRITE)).status, 200)
    assert.equal(app.neurons(), VISION + STORY + REWRITE_ESTIMATE)
  })
}

test('model calls that fail without usage keep only their own estimates', async (t) => {
  const app = fixture(t)
  let calls = 0
  app.env.AI.run = () => {
    calls += 1
    throw new Error('Unavailable')
  }
  const error = await assertError(await app.write(), 503, 'writer-unavailable')
  assert.equal(calls, 3)
  assert.equal(error.usage.memoirs.used, 0)
  assert.equal(app.neurons(), VISION + STORY + SECOND_STORY)
})

test('AI failure returns 503, refunds the writing slot, and retains actual spend', async (t) => {
  const app = fixture(t, { PERSON_DAILY_MEMOIRS: '1' })
  const cookie = cookieFrom(await app.usage())
  const run = app.env.AI.run
  app.env.AI.run = () => { throw Object.assign(new Error('AI failed'), { usage: TOKENS }) }
  const error = await assertError(await app.write(COMPOSE, { cookie }), 503, 'writer-unavailable')
  assert.deepEqual(error.usage.memoirs, { limit: 1, used: 0, remaining: 1 })
  // Two Scout calls at 4 and one Gemma call at 2.
  assert.equal(app.neurons(), 10)
  app.env.AI.run = run
  assert.equal((await app.write(COMPOSE, { cookie })).status, 200)
})

test('missing AI binding returns 503 and charges neither quota', async (t) => {
  const app = fixture(t)
  delete app.env.AI
  const error = await assertError(await app.write(), 503, 'writer-unavailable')
  assert.equal(error.usage.memoirs.remaining, 3)
  assert.equal(app.neurons(), 0)
})

test('an unsettled hold expires after five minutes and keeps its estimated cost', (t) => {
  const app = fixture(t, { PERSON_DAILY_MEMOIRS: 1 })
  const budget = app.budget()
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }
  const hold = budget.reserve(identity, 'expiring', 'compose', 100)
  app.setTime(hold.expiresAt - 1)
  assert.equal(budget.usage(identity).memoirs.remaining, 0)
  app.setTime(hold.expiresAt)
  assert.equal(budget.usage(identity).memoirs.remaining, 1)
  assert.equal(app.neurons(), 100)
  const late = budget.settle(identity, hold.id, { stage: 0, cost: 130 })
  assert.equal(late.accepted, false)
  assert.equal(late.usage.memoirs.used, 0)
  assert.equal(app.neurons(), 130)
  assert.equal(budget.settle(identity, hold.id, { stage: 0, cost: 500 }).accepted, false)
  assert.equal(app.neurons(), 130)
})

test('finishing is idempotent by reservation id and the first outcome wins', (t) => {
  const app = fixture(t)
  const budget = app.budget()
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }

  const settled = budget.reserve(identity, 'settled', 'compose', 100)
  assert.equal(budget.settle(identity, settled.id, { stage: 0, cost: 60 }).accepted, true)
  assert.equal(budget.settle(identity, settled.id, { stage: 0, cost: 200 }).usage.memoirs.used, 1)
  assert.equal(budget.settle(identity, settled.id, { stage: 0, cost: 200 }).accepted, true)
  const afterSettle = budget.release(identity, settled.id, { stage: 0, cost: 0 })
  assert.equal(afterSettle.accepted, true)
  assert.equal(afterSettle.usage.memoirs.used, 1)
  assert.equal(app.neurons(), 60)

  const released = budget.reserve(identity, 'released', 'compose', 100)
  assert.equal(budget.release(identity, released.id, { stage: 0, cost: 10 }).accepted, false)
  assert.equal(budget.release(identity, released.id, { stage: 0, cost: 90 }).accepted, false)
  const afterRelease = budget.settle(identity, released.id, { stage: 0, cost: 90 })
  assert.equal(afterRelease.accepted, false)
  assert.equal(afterRelease.usage.memoirs.used, 1)
  assert.equal(app.neurons(), 70)

  assert.deepEqual(budget.settle(identity, 'unknown', { stage: 0, cost: 5 }), { accepted: false, usage: budget.usage(identity) })
})

test('handoff replays keep their first outcome after later stages or freed capacity', (t) => {
  const app = fixture(t, { SITE_DAILY_NEURONS: 100 })
  const budget = app.budget()
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }
  const memoir = budget.reserve(identity, 'memoir', 'compose', 30)
  const rewrite = budget.reserve(identity, 'rewrite', 'rewrite', 40)

  assert.deepEqual(budget.advance(memoir.id, 0, 10, 30), { ok: true })
  assert.deepEqual(budget.advance(memoir.id, 1, 20, 40), {
    code: 'site-limit',
    resetsAt: new Date(MIDNIGHT).toISOString(),
  })
  assert.equal(budget.usage(identity).memoirs.remaining, 3)
  budget.release(identity, rewrite.id, { stage: 0, cost: 0 })

  assert.deepEqual(budget.advance(memoir.id, 0, 99, 99), { ok: true })
  assert.deepEqual(budget.advance(memoir.id, 1, 99, 40), {
    code: 'site-limit',
    resetsAt: new Date(MIDNIGHT).toISOString(),
  })
  assert.equal(app.neurons(), 30)
})

test('a lost settle response is retried and still counts the memoir once', async (t) => {
  const app = fixture(t)
  const binding = app.env.AI_BUDGET
  const cookie = await app.signIn()
  let lost = false
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        async fetch(url, init) {
          const response = await stub.fetch(url, init)
          if (new URL(url).pathname === '/settle' && !lost) {
            lost = true
            return new Response(null, { status: 503 })
          }
          return response
        },
      }
    },
  }
  const response = await app.write(REWRITE, { cookie })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.rewrites.used, 1)
  assert.equal(lost, true)
})

test('a transport failure during settlement retries with a fresh stub', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const binding = app.env.AI_BUDGET
  let lost = false
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      let broken = false
      return {
        async fetch(url, init) {
          if (broken) throw new Error('Stub is broken')
          const response = await stub.fetch(url, init)
          if (new URL(url).pathname === '/settle' && !lost) {
            lost = true
            broken = true
            throw new Error('Connection lost')
          }
          return response
        },
      }
    },
  }
  const response = await app.write(REWRITE, { cookie })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.rewrites.used, 1)
  assert.equal(app.neurons(), CALL)
})

test('a write already in flight at UTC midnight keeps an anonymous receipt and finishes on its billing day', async (t) => {
  const app = fixture(t, { PERSON_DAILY_REWRITES: '2' })
  const cookie = await app.signIn()
  assert.equal((await app.write(REWRITE, { cookie })).status, 200)
  const priorDay = app.db.prepare('SELECT salt FROM day_budget').get()
  const started = deferred()
  const finish = deferred()
  app.env.AI.run = () => {
    started.resolve()
    return finish.promise
  }
  app.setTime(MIDNIGHT - 1)
  const pending = app.write(REWRITE, { cookie })
  await started.promise
  try {
    app.setTime(MIDNIGHT)
    await app.fireAlarm()
    const totals = app.db.prepare('SELECT day, salt, neurons FROM day_budget').all()
    assert.deepEqual(totals.map((row) => ({ ...row })), [
      { day: MIDNIGHT - 86_400_000, salt: null, neurons: CALL + REWRITE_ESTIMATE },
    ])
    const receipts = app.db.prepare(
      'SELECT kind, person, network, billingDay, outstanding FROM writing_hold WHERE state = 0',
    ).all()
    assert.deepEqual(receipts.map((row) => ({ ...row })), [
      { kind: null, person: null, network: null, billingDay: MIDNIGHT - 86_400_000, outstanding: REWRITE_ESTIMATE },
    ])
  } finally {
    finish.resolve({ response: 'We stopped here.', usage: TOKENS })
  }
  const response = await pending
  assert.equal(response.status, 200)
  assert.equal(response.headers.has('set-cookie'), false)
  const { usage } = await response.json()
  assert.deepEqual(usage.rewrites, { limit: 2, used: 0, remaining: 2 })
  assert.equal(usage.resetsAt, '2026-12-04T00:00:00.000Z')
  assert.equal(app.neurons(), 0)
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM day_budget WHERE day < ?').get(MIDNIGHT).count, 0)
  assert.deepEqual(app.holds().map((hold) => hold.outstanding), [0])
  assert.notEqual(app.db.prepare('SELECT salt FROM day_budget').get().salt, priorDay.salt)
})

test('a late call adjusts the anonymous total until the last prior-day receipt expires', async (t) => {
  const app = fixture(t)
  const budget = app.budget()
  app.setTime(MIDNIGHT - 1)
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }
  const first = budget.reserve(identity, 'first', 'rewrite', 40)
  const last = budget.reserve(identity, 'last', 'rewrite', 40)
  app.setTime(MIDNIGHT)
  budget.cleanup()
  const total = () => app.db.prepare('SELECT salt, neurons FROM day_budget WHERE day = ?').get(identity.day)
  assert.equal(total()?.salt, null)
  assert.equal(total()?.neurons, 80)
  budget.settle(identity, first.id, { stage: 0, cost: 75 })
  assert.equal(total()?.neurons, 115)
  app.setTime(last.expiresAt)
  budget.cleanup()
  assert.equal(total(), undefined)
  assert.deepEqual(app.holds(), [])
})

test('a memoir in progress at midnight finishes, with later stages reserved against the new day', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const started = deferred()
  const finish = deferred()
  const seen = []
  app.env.AI.run = (_model, options) => {
    seen.push(app.neurons())
    if (options.max_tokens !== 90) return aiResponse(options)
    started.resolve()
    return finish.promise
  }
  app.setTime(MIDNIGHT - 1)
  const pending = app.write(COMPOSE, { cookie })
  await started.promise
  app.setTime(MIDNIGHT)
  await app.fireAlarm()
  finish.resolve({ response: 'A table by a window.', usage: TOKENS })
  const response = await pending
  assert.equal(response.status, 200)
  const { usage } = await response.json()
  assert.equal(usage.resetsAt, '2026-12-04T00:00:00.000Z')
  // The photo call is billed to yesterday; the story call is reserved and billed to today.
  assert.deepEqual(seen, [VISION, STORY])
  assert.equal(app.neurons(), CALL)
})

function dropRepliesAfter(app, triggerPath, failPath, failCount, mode = 'throw') {
  const binding = app.env.AI_BUDGET
  let armed = false
  let triggered = false
  let lost = 0
  const paths = []
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      let broken = false
      return {
        async fetch(url, init) {
          if (broken) throw new Error('Stub is broken')
          const pathname = new URL(url).pathname
          if (triggered) {
            paths.push(pathname)
            const response = await stub.fetch(url, init)
            if (pathname === failPath && lost < failCount) {
              lost += 1
              broken = true
              if (mode === '503') return new Response(null, { status: 503 })
              throw new Error('Reply lost')
            }
            return response
          }
          const response = await stub.fetch(url, init)
          if (armed && pathname === triggerPath) triggered = true
          return response
        },
      }
    },
  }
  return {
    arm() { armed = true },
    paths,
    lost: () => lost,
  }
}

for (const [failPath, mode] of [['/keys', 'throw'], ['/usage', '503']]) {
  for (const [label, failCount] of [['once', 1], ['every time', Infinity]]) {
    test(`a memoir settled after midnight handles ${failPath} lost ${label}`, async (t) => {
      const app = fixture(t)
      const cookie = await app.signIn()
      const drop = dropRepliesAfter(app, '/settle', failPath, failCount, mode)
      const started = deferred()
      const finish = deferred()
      app.env.AI.run = (_model, options) => {
        if (options.max_tokens === 90) return aiResponse(options)
        started.resolve()
        return finish.promise
      }

      app.setTime(MIDNIGHT - 1)
      const pending = app.write(COMPOSE, { cookie })
      await started.promise
      try {
        app.setTime(MIDNIGHT)
        await app.fireAlarm()
        drop.arm()
      } finally {
        finish.resolve({ response: JSON.stringify(MEMOIR), usage: TOKENS })
      }

      const response = await pending
      assert.equal(response.status, 200)
      assert.equal(response.headers.has('set-cookie'), false)
      const payload = await response.json()
      assert.equal(payload.title, MEMOIR.title)
      assert.deepEqual(payload.sections.map((section) => section.assetId), ['test-photo'])
      assert.equal(drop.paths[0], '/keys')

      if (failCount === 1) {
        assert.deepEqual(drop.paths, failPath === '/keys' ? ['/keys', '/keys', '/usage'] : ['/keys', '/usage', '/usage'])
        assert.deepEqual(payload.usage.memoirs, { limit: 3, used: 0, remaining: 3 })
        assert.equal(payload.usage.resetsAt, '2026-12-04T00:00:00.000Z')
        assert.equal(drop.lost(), 1)
      } else {
        assert.deepEqual(drop.paths, failPath === '/keys' ? ['/keys', '/keys'] : ['/keys', '/usage', '/usage'])
        assert.equal('usage' in payload, false)
        assert.equal(drop.lost(), 2)
      }
      assert.equal(app.neurons(), 0)
      assert.deepEqual(app.holds().map((hold) => ({ state: hold.state, outstanding: hold.outstanding })), [
        { state: 1, outstanding: 0 },
      ])
    })

    test(`a 429 site-limit after midnight handles ${failPath} lost ${label}`, async (t) => {
      const app = fixture(t, { SITE_DAILY_NEURONS: VISION + STORY })
      const cookie = await app.signIn()
      const drop = dropRepliesAfter(app, '/release', failPath, failCount, mode)
      const started = deferred()
      const finish = deferred()
      let composeCalls = 0
      app.env.AI.run = (_model, options) => {
        if (options.max_tokens === 180) {
          return { response: 'We stopped here.', usage: { prompt_tokens: 8_000, completion_tokens: 0 } }
        }
        composeCalls += 1
        if (options.max_tokens === 90) {
          started.resolve()
          return finish.promise
        }
        assert.fail('Story call must not run after site-limit refusal')
      }

      app.setTime(MIDNIGHT - 1)
      const pending = app.write(COMPOSE, { cookie })
      await started.promise
      try {
        app.setTime(MIDNIGHT)
        await app.fireAlarm()
        // Spend enough of the new day's site budget so the memoir's story stage no longer fits.
        assert.equal((await app.write(REWRITE, { cookie: cookieFrom(await app.usage()) })).status, 200)
        assert.equal(app.neurons(), 197)
        drop.arm()
      } finally {
        finish.resolve({ response: 'A table by a window.', usage: TOKENS })
      }

      const error = await assertError(await pending, 429, 'site-limit')
      assert.equal(composeCalls, 1)
      assert.equal(error.resetsAt, '2026-12-04T00:00:00.000Z')
      assert.equal(drop.paths[0], '/keys')

      if (failCount === 1) {
        assert.deepEqual(drop.paths, failPath === '/keys' ? ['/keys', '/keys', '/usage'] : ['/keys', '/usage', '/usage'])
        assert.deepEqual(error.usage.memoirs, { limit: 3, used: 0, remaining: 3 })
        assert.equal(error.usage.siteOpen, false)
        assert.equal(error.usage.resetsAt, '2026-12-04T00:00:00.000Z')
        assert.equal(drop.lost(), 1)
      } else {
        assert.deepEqual(drop.paths, failPath === '/keys' ? ['/keys', '/keys'] : ['/keys', '/usage', '/usage'])
        assert.equal('usage' in error, false)
        assert.equal(drop.lost(), 2)
      }
      assert.equal(app.neurons(), 197)
      const receipt = app.holds().find((hold) => hold.kind === null)
      assert.equal(receipt.state, 2)
      assert.equal(receipt.outstanding, 0)
    })
  }
}

for (const [label, usageAvailable] of [['with usage available', true], ['without usage', false]]) {
  test(`a stage refused before midnight keeps that billing day's resetsAt when release crosses midnight (${label})`, async (t) => {
    const app = fixture(t, { SITE_DAILY_NEURONS: 700 })
    const cookie = await app.signIn()
    let crossed = false
    const binding = app.env.AI_BUDGET
    app.env.AI_BUDGET = {
      getByName(name) {
        const stub = binding.getByName(name)
        return {
          async fetch(url, init) {
            const pathname = new URL(url).pathname
            if (pathname === '/release' && !crossed) {
              crossed = true
              app.setTime(MIDNIGHT)
              await app.fireAlarm()
            }
            return stub.fetch(url, init)
          },
        }
      },
    }
    const drop = usageAvailable ? null : dropRepliesAfter(app, '/release', '/usage', Infinity, '503')
    if (drop) drop.arm()

    let calls = 0
    app.env.AI.run = (_model, options) => {
      calls += 1
      if (options.max_tokens === 90) {
        return { response: 'A table by a window.', usage: { prompt_tokens: 25_000, completion_tokens: 0 } }
      }
      assert.fail('Story call must not run after site-limit refusal')
    }

    app.setTime(MIDNIGHT - 1)
    const error = await assertError(await app.write(COMPOSE, { cookie }), 429, 'site-limit')
    assert.equal(calls, 1)
    assert.equal(crossed, true)
    assert.equal(error.resetsAt, '2026-12-03T00:00:00.000Z')
    if (usageAvailable) {
      assert.equal(error.usage.resetsAt, '2026-12-04T00:00:00.000Z')
      assert.deepEqual(error.usage.memoirs, { limit: 3, used: 0, remaining: 3 })
      assert.equal(error.usage.siteOpen, true)
    } else {
      assert.equal('usage' in error, false)
      assert.deepEqual(drop.paths, ['/keys', '/usage', '/usage'])
    }
    assert.equal(app.neurons(), 0)
  })
}

test('an expired hold settled after midnight stays 503 when the usage lookup fails', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const drop = dropRepliesAfter(app, '/settle', '/keys', Infinity, 'throw')
  const started = deferred()
  const finish = deferred()
  app.env.AI.run = () => {
    started.resolve()
    return finish.promise
  }

  app.setTime(MIDNIGHT - 1)
  const pending = app.write(REWRITE, { cookie })
  await started.promise
  try {
    app.setTime(MIDNIGHT)
    await app.fireAlarm()
    app.setTime(MIDNIGHT + 5 * 60_000)
    drop.arm()
  } finally {
    finish.resolve({ response: 'We stopped here.', usage: TOKENS })
  }

  const error = await assertError(await pending, 503, 'writer-unavailable')
  assert.equal('usage' in error, false)
  assert.deepEqual(drop.paths, ['/keys', '/keys'])
  assert.deepEqual(app.holds(), [])
})

test('an AI failure released after midnight stays 503 when the usage lookup fails', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const drop = dropRepliesAfter(app, '/release', '/usage', Infinity, '503')
  const started = deferred()
  const finish = deferred()
  app.env.AI.run = () => {
    started.resolve()
    return finish.promise
  }

  app.setTime(MIDNIGHT - 1)
  const pending = app.write(REWRITE, { cookie })
  await started.promise
  try {
    app.setTime(MIDNIGHT)
    await app.fireAlarm()
    drop.arm()
  } finally {
    finish.resolve({ response: '', usage: TOKENS })
  }

  const error = await assertError(await pending, 503, 'writer-unavailable')
  assert.equal('usage' in error, false)
  assert.deepEqual(drop.paths, ['/keys', '/usage', '/usage'])
})

test('a write whose settle fails every time returns 503 instead of an unconfirmed memoir', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const binding = app.env.AI_BUDGET
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        fetch(url, init) {
          if (new URL(url).pathname === '/settle') return new Response(null, { status: 503 })
          return stub.fetch(url, init)
        },
      }
    },
  }
  const error = await assertError(await app.write(REWRITE, { cookie }), 503, 'writer-unavailable')
  assert.equal('usage' in error, false)
})

test('stored person ids are scoped to the day, so the same browser cannot be linked across days', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const id = cookie.split('=')[1].split('.')[0]
  assert.equal((await app.write(REWRITE, { cookie })).status, 200)
  const [first] = app.holds()
  assert.match(first.person, /^[0-9a-f]{64}$/)
  app.setTime(MIDNIGHT + 1000)
  assert.equal((await app.write(REWRITE, { cookie })).status, 200)
  const [second] = app.holds()
  assert.notEqual(second.person, first.person)
  assert.equal(JSON.stringify(app.holds()).includes(id), false)
  assert.equal(JSON.stringify(app.db.prepare('SELECT * FROM cookie_key').all()).includes(id), false)
})

test('fresh cookies and forged forwarding headers cannot bypass the network limit', async (t) => {
  const app = fixture(t, { PERSON_DAILY_MEMOIRS: '1' })
  const cookies = new Set()
  for (let index = 1; index <= 4; index += 1) {
    const cookie = cookieFrom(await app.usage())
    const response = await app.write(COMPOSE, { cookie, headers: { 'x-forwarded-for': `192.0.2.${index}` } })
    assert.equal(response.status, 200)
    cookies.add(cookie)
  }
  assert.equal(cookies.size, 4)
  const error = await assertError(await app.write(COMPOSE, { cookie: cookieFrom(await app.usage()) }), 429, 'daily-limit')
  assert.deepEqual(error.usage.memoirs, { limit: 1, used: 0, remaining: 0 })
  assert.equal((await app.write(COMPOSE, { cookie: cookieFrom(await app.usage()), ip: '203.0.113.43' })).status, 200)
})

test('canonical networks put one IPv6 /64 in one bucket and unwrap IPv4-mapped addresses', () => {
  const v4 = canonicalNetwork('203.0.113.42')
  assert.equal(canonicalNetwork(' 203.0.113.42 '), v4)
  assert.equal(canonicalNetwork('::ffff:203.0.113.42'), v4)
  assert.equal(canonicalNetwork('::FFFF:cb00:712a'), v4)
  assert.notEqual(canonicalNetwork('203.0.113.43'), v4)

  const v6 = canonicalNetwork('2001:db8:1:2:aaaa:bbbb:cccc:dddd')
  assert.equal(canonicalNetwork('2001:0db8:0001:0002::1'), v6)
  assert.equal(canonicalNetwork('2001:DB8:1:2:ffff:ffff:ffff:ffff'), v6)
  assert.notEqual(canonicalNetwork('2001:db8:1:3::1'), v6)
  assert.notEqual(canonicalNetwork('2001:db8:2:2::1'), v6)
  assert.equal(canonicalNetwork('2001:db8::1'), canonicalNetwork('2001:db8:0:0:9::2'))

  const unknown = canonicalNetwork(undefined)
  for (const bad of ['', 'not-an-ip', '203.0.113', '203.0.113.256', '1:2:3:4:5:6:7:8:9', '2001:db8::1::2', 'fe80::1%eth0', '::g']) {
    assert.equal(canonicalNetwork(bad), unknown, bad)
  }
  assert.notEqual(unknown, v4)
})

test('addresses in one IPv6 /64 share the daily and per-minute network buckets', async (t) => {
  const app = fixture(t, { PERSON_DAILY_MEMOIRS: '1' })
  for (let index = 1; index <= 4; index += 1) {
    const response = await app.write(COMPOSE, {
      cookie: cookieFrom(await app.usage()),
      ip: `2001:db8:1:2:${index}::${index}`,
    })
    assert.equal(response.status, 200)
  }
  const error = await assertError(
    await app.write(COMPOSE, { cookie: cookieFrom(await app.usage()), ip: '2001:db8:1:2:ffff:eeee:dddd:cccc' }),
    429,
    'daily-limit',
  )
  assert.equal(error.usage.memoirs.remaining, 0)
  assert.equal(new Set(app.limiterKeys.filter((key) => key.startsWith('compose:'))).size, 1)
  const other = await app.write(COMPOSE, { cookie: cookieFrom(await app.usage()), ip: '2001:db8:1:3::1' })
  assert.equal(other.status, 200)
  assert.equal((await app.write(COMPOSE, { cookie: cookieFrom(await app.usage()), ip: IP })).status, 200)
  assert.equal(new Set(app.limiterKeys.filter((key) => key.startsWith('compose:'))).size, 3)
})

test('IPv4-mapped IPv6 shares the IPv4 bucket, and missing or malformed addresses share one safe bucket', async (t) => {
  const app = fixture(t)
  for (const ip of [IP, `::ffff:${IP}`, '::ffff:cb00:712a']) await app.write(REWRITE, { ip })
  assert.equal(new Set(app.limiterKeys.filter((key) => key.startsWith('rewrite:'))).size, 1)
  app.limiterKeys.length = 0
  for (const ip of [null, 'garbage', '999.1.1.1']) assert.equal((await app.write(REWRITE, { ip })).status, 200)
  assert.equal(new Set(app.limiterKeys.filter((key) => key.startsWith('rewrite:'))).size, 1)
})

test('the site stop refuses a reservation over its cap without calling AI', async (t) => {
  const app = fixture(t, { SITE_DAILY_NEURONS: 1 })
  const error = await assertError(await app.write(REWRITE), 429, 'site-limit')
  assert.equal(error.usage.rewrites.used, 0)
  assert.equal(error.resetsAt, error.usage.resetsAt)
  assert.equal(app.calls.length, 0)
  assert.equal(app.neurons(), 0)
})

test('siteOpen means a three-photo memoir can still be reserved, and rewriteOpen means a rewrite can', async (t) => {
  const open = async (limits) => {
    const app = fixture(t, limits)
    const usage = await (await app.usage()).json()
    return [usage.siteOpen, usage.rewriteOpen]
  }
  assert.deepEqual(await open({ SITE_DAILY_NEURONS: 661 }), [true, true])
  assert.deepEqual(await open({ SITE_DAILY_NEURONS: 660 }), [false, true])
  assert.deepEqual(await open({ SITE_DAILY_NEURONS: 40 }), [false, true])
  assert.deepEqual(await open({ SITE_DAILY_NEURONS: 39 }), [false, false])

  const app = fixture(t, { SITE_DAILY_NEURONS: 100 })
  const cookie = await app.signIn()
  const first = await app.write(REWRITE, { cookie })
  assert.equal((await first.json()).usage.rewriteOpen, true)
  app.env.AI.run = () => ({ response: 'Rewritten', usage: { prompt_tokens: 4_000, completion_tokens: 0 } })
  const second = await app.write(REWRITE, { cookie })
  assert.equal((await second.json()).usage.rewriteOpen, false)
})

test('real cost above the estimate is recorded and closes the site for all networks', async (t) => {
  const app = fixture(t, { SITE_DAILY_NEURONS: 70 })
  app.env.AI.run = () => ({ response: 'Rewritten', usage: { prompt_tokens: 4_000, completion_tokens: 0 } })
  const response = await app.write(REWRITE)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).usage.siteOpen, false)
  assert.equal(app.neurons(), 99)
  await assertError(await app.write(REWRITE, { cookie: cookieFrom(await app.usage()), ip: '203.0.113.43' }), 429, 'site-limit')
})

test('invalid and forged cookies are replaced and only the app API sets cookies', async (t) => {
  const app = fixture(t)
  const invalid = await app.usage({ cookie: '__Secure-memoir-id=garbage' })
  const cookie = cookieFrom(invalid)
  const header = invalid.headers.get('set-cookie')
  for (const attribute of ['Secure', 'HttpOnly', 'SameSite=Lax', 'Path=/api']) assert.ok(header.includes(`; ${attribute}`))
  assert.equal((await app.write(REWRITE, { cookie })).status, 200)
  const valid = await app.usage({ cookie })
  assert.equal(valid.headers.has('set-cookie'), false)
  assert.equal((await valid.json()).rewrites.used, 1)

  const forged = cookie.slice(0, -1) + (cookie.endsWith('0') ? '1' : '0')
  const replacement = await app.usage({ cookie: forged })
  assert.notEqual(cookieFrom(replacement), cookie)
  assert.notEqual(cookieFrom(replacement), forged)
  assert.equal((await replacement.json()).rewrites.used, 0)
  const refused = await app.write(REWRITE, { cookie: forged })
  assert.equal(refused.status, 428)
  assert.notEqual(cookieFrom(refused), forged)
  assert.equal((await app.request('/')).headers.has('set-cookie'), false)
  for (const path of ['/api/usage', '/api/generate']) {
    const options = path.endsWith('generate') ? { body: REWRITE } : {}
    const denied = await app.request(path, { ...options, headers: { origin: 'https://elsewhere.example' } })
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.has('set-cookie'), false)
  }
})

test('an unavailable counter refuses before any model call', async (t) => {
  const app = fixture(t)
  const binding = app.env.AI_BUDGET
  const cookie = await app.signIn()
  delete app.env.AI_BUDGET
  await assertError(await app.usage(), 503, 'writer-unavailable')
  await assertError(await app.write(), 503, 'writer-unavailable')
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        fetch(url, init) {
          if (new URL(url).pathname === '/reserve') return new Response(null, { status: 503 })
          return stub.fetch(url, init)
        },
      }
    },
  }
  await assertError(await app.write(REWRITE, { cookie }), 503, 'writer-unavailable')
  assert.equal(app.calls.length, 0)
})

test('a counter that fails between stages stops the memoir before the next model call', async (t) => {
  const app = fixture(t)
  const binding = app.env.AI_BUDGET
  const cookie = await app.signIn()
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        fetch(url, init) {
          if (new URL(url).pathname === '/advance') return new Response(null, { status: 503 })
          return stub.fetch(url, init)
        },
      }
    },
  }
  const error = await assertError(await app.write(COMPOSE, { cookie }), 503, 'writer-unavailable')
  assert.equal(app.calls.length, 1)
  assert.equal(error.usage.memoirs.used, 0)
  assert.equal(error.usage.memoirs.remaining, 3)
  assert.equal(app.neurons(), CALL)
})

for (const lostReplies of [1, 2]) {
  test(`a stage handoff accounts for exactly the calls that ran after ${lostReplies} lost replies`, async (t) => {
    const app = fixture(t)
    const binding = app.env.AI_BUDGET
    const cookie = await app.signIn()
    let lost = 0
    app.env.AI_BUDGET = {
      getByName(name) {
        const stub = binding.getByName(name)
        return {
          async fetch(url, init) {
            const response = await stub.fetch(url, init)
            if (new URL(url).pathname === '/advance' && lost < lostReplies) {
              lost += 1
              throw new Error('Reply lost')
            }
            return response
          },
        }
      },
    }
    const response = await app.write(COMPOSE, { cookie })
    if (lostReplies === 1) {
      assert.equal(response.status, 200)
      assert.equal(app.calls.length, 2)
      assert.equal(app.neurons(), 2 * CALL)
    } else {
      const error = await assertError(response, 503, 'writer-unavailable')
      assert.equal(error.usage.memoirs.remaining, 3)
      assert.equal(app.calls.length, 1)
      assert.equal(app.neurons(), CALL)
    }
    assert.equal(lost, lostReplies)
  })
}

test('rewrites have their own limit and failed rewrites leave no used slot', async (t) => {
  const app = fixture(t, { PERSON_DAILY_REWRITES: 1 })
  const cookie = cookieFrom(await app.usage())
  const run = app.env.AI.run
  app.env.AI.run = () => ({ response: '', usage: TOKENS })
  const failed = await assertError(await app.write(REWRITE, { cookie }), 503, 'writer-unavailable')
  assert.equal(failed.usage.rewrites.used, 0)
  app.env.AI.run = run
  const success = await app.write(REWRITE, { cookie })
  assert.equal(success.status, 200)
  const result = await success.json()
  assert.equal(result.text, 'We stopped here.')
  assert.deepEqual(result.usage.rewrites, { limit: 1, used: 1, remaining: 0 })
  assert.equal(result.usage.memoirs.remaining, 3)
  await assertError(await app.write(REWRITE, { cookie }), 429, 'daily-limit')
  assert.equal((await app.write(COMPOSE, { cookie })).status, 200)
})

test('invalid bodies do not touch quota, limiters, or AI', async (t) => {
  const app = fixture(t)
  await app.signIn()
  for (const body of [null, [], {}, { assets: [{ dataUrl: 'data:image/png;base64,====' }] }, { ...REWRITE, text: ' ' }]) {
    await assertError(await app.write(body), 400, 'invalid-request')
  }
  assert.equal(app.neurons(), 0)
  assert.deepEqual(app.holds(), [])
  assert.deepEqual(app.limiterKeys, [])
  assert.deepEqual(app.calls, [])
})

test('the counter and minute limiters receive no raw IP, cookie id, note, text, or photo data', async (t) => {
  const app = fixture(t)
  const binding = app.env.AI_BUDGET
  const inputs = []
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        fetch(url, init) {
          inputs.push(url, init.body)
          return stub.fetch(url, init)
        },
      }
    },
  }
  const cookie = cookieFrom(await app.usage())
  assert.equal((await app.write(COMPOSE, { cookie })).status, 200)
  assert.equal((await app.write(REWRITE, { cookie })).status, 200)
  const rows = ['day_budget', 'writing_hold', 'cookie_key'].map(
    (table) => app.db.prepare(`SELECT * FROM ${table}`).all(),
  )
  const data = JSON.stringify([rows, inputs, app.limiterKeys])
  for (const privateValue of [IP, COMPOSE.notes, COMPOSE.assets[0].dataUrl, REWRITE.text, cookie.split('=')[1].split('.')[0]]) {
    assert.equal(data.includes(privateValue), false)
  }
  assert.match(app.limiterKeys[0], /^compose:[0-9a-f]{64}$/)
})

test('per-minute refusals still return rate-limited, with the retry time and usage', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const denied = { limit: async () => ({ success: false }) }
  app.env.GLOBAL_AI_LIMITER = denied
  const response = await app.write(COMPOSE, { cookie })
  const error = await assertError(response, 429, 'rate-limited')
  assert.equal(response.headers.get('retry-after'), '30')
  assert.equal(error.retryAfterSeconds, 30)
  assert.equal(error.usage.memoirs.used, 0)
  app.env.COMPOSE_LIMITER = denied
  const ipError = await assertError(await app.write(COMPOSE, { cookie }), 429, 'rate-limited')
  assert.equal(ipError.retryAfterSeconds, 60)
  assert.equal(app.calls.length, 0)
})

test('cancelling frees the turn at once and reconciles neurons when the call ends', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const started = deferred()
  const finish = deferred()
  const controller = new AbortController()
  const background = []
  app.env.AI.run = () => {
    started.resolve()
    return finish.promise
  }
  const pending = app.write(REWRITE, {
    cookie,
    signal: controller.signal,
    ctx: { waitUntil: (work) => background.push(work) },
  })
  await started.promise
  assert.equal((await (await app.usage({ cookie })).json()).rewrites.remaining, 19)
  controller.abort()
  // The turn is free while the model call is still running; the estimate stays charged.
  await until(async () => (await (await app.usage({ cookie })).json()).rewrites.remaining === 20)
  assert.equal(app.neurons(), REWRITE_ESTIMATE)
  assert.equal(background.length, 1)
  finish.resolve({ response: 'Rewritten', usage: TOKENS })
  await assertError(await pending, 503, 'writer-unavailable')
  await Promise.all(background)
  const usage = await (await app.usage({ cookie })).json()
  assert.deepEqual(usage.rewrites, { limit: 20, used: 0, remaining: 20 })
  assert.equal(app.neurons(), CALL)
  assert.deepEqual(app.holds().map((hold) => hold.outstanding), [0])
})

test('a disconnect while the reservation reply is pending keeps its release alive', async (t) => {
  const app = fixture(t)
  const cookie = await app.signIn()
  const binding = app.env.AI_BUDGET
  const committed = deferred()
  const reply = deferred()
  const controller = new AbortController()
  const background = []
  app.env.AI_BUDGET = {
    getByName(name) {
      const stub = binding.getByName(name)
      return {
        async fetch(url, init) {
          const response = await stub.fetch(url, init)
          if (new URL(url).pathname === '/reserve') {
            committed.resolve()
            await reply.promise
            throw new Error('Reservation reply lost')
          }
          return response
        },
      }
    },
  }
  const pending = app.write(REWRITE, {
    cookie,
    signal: controller.signal,
    ctx: { waitUntil: (work) => background.push(work) },
  })
  await committed.promise
  assert.equal(app.neurons(), REWRITE_ESTIMATE)
  controller.abort()
  const keptAlive = background.length
  reply.resolve()
  await assertError(await pending, 503, 'writer-unavailable')
  await Promise.all(background)
  assert.equal(keptAlive, 1)
  assert.equal((await (await app.usage({ cookie })).json()).rewrites.remaining, 20)
  assert.equal(app.neurons(), 0)
  assert.deepEqual(app.calls, [])
})

test('a turn that settled before the cancel arrived still counts', (t) => {
  const app = fixture(t)
  const budget = app.budget()
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }
  const hold = budget.reserve(identity, 'settled', 'rewrite', 40)
  assert.equal(budget.settle(identity, hold.id, { stage: 0, cost: 4 }).accepted, true)
  const cancel = budget.release(identity, hold.id)
  assert.equal(cancel.accepted, true)
  assert.equal(cancel.usage.rewrites.used, 1)
})

test('cancelling keeps the estimate until a late reconcile, which counts only once', (t) => {
  const app = fixture(t)
  const budget = app.budget()
  const identity = { day: budget.keys().day, person: 'person', network: 'network' }
  const hold = budget.reserve(identity, 'released', 'rewrite', 40)
  const cancel = budget.release(identity, hold.id)
  assert.equal(cancel.accepted, false)
  assert.equal(cancel.usage.rewrites.remaining, 20)
  assert.equal(app.neurons(), 40)
  budget.release(identity, hold.id, { stage: 0, cost: 4 })
  budget.release(identity, hold.id, { stage: 0, cost: 400 })
  assert.equal(app.neurons(), 4)
})
