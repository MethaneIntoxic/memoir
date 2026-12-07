// Runs the real worker and its AiBudget Durable Object in workerd through `wrangler dev --local`, with
// a stub AI and a test-only clock. It checks what the node:sqlite tests in worker-quota.test.mjs
// cannot: contention in the real Durable Object, SQLite persistence across a restart, alarm delivery,
// and request cancellation. Run it with `npm run test:worker-runtime`. It skips, with a message, when
// wrangler cannot start here (for example with no network on the first run), unless
// MEMOIR_REQUIRE_WORKERD=1 is set (as in CI), which makes that a failure.
//
// The dev server does not forward a browser's disconnect to the worker, so the cancellation test has
// the worker cancel a service-binding request to itself, which workerd reports to the callee through
// `request.signal` the same way.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const WRANGLER = 'wrangler@4.170.0'
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAY_MS = 86_400_000
const STARTUP_MS = 180_000
const REWRITE = { mode: 'rewrite-block', text: 'Private passage' }
const COMPOSE = { notes: 'Note', assets: [{ id: 'photo', dataUrl: 'data:image/jpeg;base64,/9j/' }] }

const running = new Set()

// Stops wrangler and everything it started. The servers have their own free ports, so those ports
// pick out exactly this server's processes even when the shell that started them has already gone.
function killServer({ child, ports }) {
  if (process.platform === 'win32') {
    const match = ports.map((port) => `--port ${port}|entry=127\\.0\\.0\\.1:${port}|--inspector-port ${port}`).join('|')
    const found = spawnSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.Name -in 'node.exe','workerd.exe','cmd.exe' -and $_.CommandLine -match '${match}' } | ForEach-Object { $_.ProcessId }`,
    ], { encoding: 'utf8' })
    // Never signal the shell's pid once it has exited: Windows may have given it to another process.
    const alive = child.exitCode === null && child.signalCode === null
    const pids = [...(alive ? [child.pid] : []), ...String(found.stdout).split(/\s+/).filter(Boolean)]
    for (const pid of pids) spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else if (child.pid && child.exitCode === null && child.signalCode === null) {
    try { process.kill(-child.pid, 'SIGKILL') } catch { /* already gone */ }
  }
}
process.on('exit', () => running.forEach(killServer))

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

// The deployed compatibility date, so the test runs with the same runtime behaviour.
function compatibilityDate() {
  return /"compatibility_date":\s*"([\d-]+)"/.exec(readFileSync(path.join(REPO, 'wrangler.jsonc'), 'utf8'))[1]
}

function entrySource() {
  const worker = JSON.stringify(path.join(REPO, 'worker', 'index.mjs').replaceAll('\\', '/'))
  return `
import worker, { AiBudget as RealAiBudget } from ${worker}

// A test clock: Date.now() and Durable Object alarms follow \`offset\` so a test can start the day at a
// chosen time. The deployed worker has no such hook.
let offset = 0
const realNow = Date.now.bind(Date)
Date.now = () => realNow() + offset
const bind = (object, key) => {
  const value = Reflect.get(object, key, object)
  return typeof value === 'function' ? value.bind(object) : value
}

export class AiBudget extends RealAiBudget {
  constructor(ctx, env) {
    const storage = new Proxy(ctx.storage, {
      get(object, key) {
        if (key === 'setAlarm') return (time, options) => object.setAlarm(time - offset, options)
        if (key === 'getAlarm') return async () => {
          const time = await object.getAlarm()
          return time === null ? null : time + offset
        }
        return bind(object, key)
      },
    })
    super(new Proxy(ctx, { get: (object, key) => (key === 'storage' ? storage : bind(object, key)) }), env)
  }

  async fetch(request) {
    if (new URL(request.url).pathname !== '/debug') return super.fetch(request)
    const sql = this.ctx.storage.sql
    const all = (query) => sql.exec(query).toArray()
    return Response.json({
      days: all('SELECT day, salt IS NULL AS anonymous, neurons FROM day_budget'),
      holds: all('SELECT id, kind, person, network, state, billingDay, outstanding FROM writing_hold ORDER BY rowid'),
    })
  }
}

const MEMOIR = {
  title: 'On the way',
  summary: 'We stopped for lunch.',
  quote: 'Glad we stopped.',
  sections: [{ assetId: 'photo', caption: 'A stop for lunch', body: 'We ate by the window.' }],
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    if (url.pathname === '/__ready') return new Response('ready')
    if (url.pathname === '/__clock') {
      offset = Number(url.searchParams.get('now')) - realNow()
      return new Response(String(Date.now()))
    }
    if (url.pathname === '/__debug') {
      return env.AI_BUDGET.getByName('daily').fetch('https://budget.internal/debug', { method: 'POST' })
    }
    if (url.pathname === '/__cancel') {
      // Start a slow rewrite through a service binding to this worker, then cancel it.
      const controller = new AbortController()
      const call = env.SELF.fetch(new Request(url.origin + '/api/generate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: request.headers.get('cookie') ?? '',
          'x-test-ai-delay': url.searchParams.get('delay'),
        },
        body: JSON.stringify({ mode: 'rewrite-block', text: 'Private passage' }),
        signal: controller.signal,
      })).catch(() => null)
      ctx.waitUntil(call)
      ctx.waitUntil(new Promise((resolve) => setTimeout(() => {
        controller.abort()
        resolve()
      }, Number(url.searchParams.get('after')))))
      return new Response('cancelling')
    }

    const delay = Number(request.headers.get('x-test-ai-delay') ?? 0)
    const ai = {
      async run(model, options) {
        await new Promise((resolve) => setTimeout(resolve, delay))
        const response = options.max_tokens === 90 ? 'A table by a window.'
          : options.max_tokens === 180 ? 'We stopped here.'
            : JSON.stringify(MEMOIR)
        return { response, usage: { prompt_tokens: 100, completion_tokens: 10 } }
      },
    }
    let dropAdvance = request.headers.has('x-test-drop-advance')
    const budget = {
      getByName(name) {
        const stub = env.AI_BUDGET.getByName(name)
        return {
          async fetch(url, init) {
            const response = await stub.fetch(url, init)
            if (dropAdvance && new URL(url).pathname === '/advance') {
              dropAdvance = false
              throw new Error('Advance reply lost')
            }
            return response
          },
        }
      },
    }
    return worker.fetch(request, { ...env, AI: ai, AI_BUDGET: budget }, ctx)
  },
}
`
}

function configSource() {
  return JSON.stringify({
    name: 'memoir-runtime-test',
    main: 'entry.mjs',
    compatibility_date: compatibilityDate(),
    vars: { PERSON_DAILY_MEMOIRS: '2', PERSON_DAILY_REWRITES: '2' },
    services: [{ binding: 'SELF', service: 'memoir-runtime-test' }],
    durable_objects: { bindings: [{ name: 'AI_BUDGET', class_name: 'AiBudget' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['AiBudget'] }],
  }, null, 2)
}

async function startServer(directory, { state, clock }) {
  const ports = [await freePort(), await freePort()]
  const args = [
    'npx', '--yes', WRANGLER, 'dev', '--config', 'wrangler.test.jsonc', '--local',
    '--ip', '127.0.0.1', '--port', String(ports[0]), '--inspector-port', String(ports[1]),
    '--persist-to', state,
  ]
  const child = spawn(args.join(' '), {
    cwd: directory,
    shell: true,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
  })
  const handle = { child, ports }
  running.add(handle)
  let output = ''
  const collect = (chunk) => { output = (output + chunk).slice(-4000) }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  const exited = new Promise((resolve) => child.once('exit', resolve))
  const server = {
    url: `http://127.0.0.1:${ports[0]}`,
    async stop() {
      killServer(handle)
      await Promise.race([exited, sleep(10_000)])
      running.delete(handle)
      await sleep(500)
    },
  }

  const deadline = Date.now() + STARTUP_MS
  try {
    for (;;) {
      if (child.exitCode !== null) throw new Error(`wrangler exited with code ${child.exitCode}`)
      if (Date.now() > deadline) throw new Error('wrangler did not become ready in time')
      try {
        if ((await fetch(`${server.url}/__ready`)).ok) break
      } catch { /* not listening yet */ }
      await sleep(300)
    }
    await fetch(`${server.url}/__clock?now=${clock()}`)
  } catch (error) {
    await server.stop()
    error.message += `\n${output}`
    throw error
  }
  return server
}

// A time `hours` after the next UTC midnight.
const nextUtc = (hours) => Math.floor(Date.now() / DAY_MS) * DAY_MS + DAY_MS + hours * 3_600_000

function client(server) {
  return {
    async usage(cookie) {
      const response = await fetch(`${server.url}/api/usage`, { headers: cookie ? { cookie } : {} })
      return { response, body: await response.json() }
    },
    async cookie() {
      const { response } = await this.usage()
      return response.headers.get('set-cookie').split(';')[0]
    },
    write(body, { cookie, delay = 0, dropAdvance = false } = {}) {
      return fetch(`${server.url}/api/generate`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json', cookie, 'x-test-ai-delay': String(delay),
          ...(dropAdvance ? { 'x-test-drop-advance': 'true' } : {}),
        },
        body: JSON.stringify(body),
      })
    },
    async debug() {
      return (await fetch(`${server.url}/__debug`)).json()
    },
  }
}

async function until(description, condition, timeout = 20_000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await condition()
    if (value) return value
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${description}`)
    await sleep(100)
  }
}

test('the real AiBudget in workerd', { timeout: 600_000 }, async (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'memoir-runtime-'))
  let server
  t.after(async () => {
    await server?.stop()
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  })
  writeFileSync(path.join(directory, 'entry.mjs'), entrySource())
  writeFileSync(path.join(directory, 'wrangler.test.jsonc'), configSource())

  try {
    server = await startServer(directory, { state: 'state', clock: () => nextUtc(12) })
  } catch (error) {
    server = undefined
    // CI sets MEMOIR_REQUIRE_WORKERD=1 so that a Worker runtime that cannot start fails the job
    // instead of passing with nothing exercised.
    if (process.env.MEMOIR_REQUIRE_WORKERD === '1') {
      assert.fail(`wrangler ${WRANGLER} could not run workerd, and MEMOIR_REQUIRE_WORKERD=1 forbids skipping.\n${error.message}`)
    }
    const message = `Skipped: wrangler ${WRANGLER} could not run workerd here, so the Durable Object runtime was not exercised.\n${error.message}`
    console.warn(message)
    t.skip(message)
    return
  }

  let app = client(server)
  const cookies = {}

  await t.test('a memoir survives a lost advance reply and settles exactly its real cost', async () => {
    cookies.memoir = await app.cookie()
    const response = await app.write(COMPOSE, { cookie: cookies.memoir, dropAdvance: true })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).usage.memoirs.used, 1)
    const { days, holds } = await app.debug()
    // One Scout call for the photo and one for the story, 4 neurons each.
    assert.deepEqual(days.map((day) => day.neurons), [8])
    assert.equal(holds.length, 1)
    assert.match(holds[0].person, /^[0-9a-f]{64}$/)
    assert.equal(holds[0].state, 1)
    assert.equal(holds[0].outstanding, 0)
  })

  await t.test('parallel writes for the last slots cannot both reserve them', async () => {
    cookies.parallel = await app.cookie()
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => app.write(REWRITE, { cookie: cookies.parallel, delay: 1500 })),
    )
    assert.deepEqual(responses.map((response) => response.status).sort(), [200, 200, 429, 429, 429, 429])
    const { body } = await app.usage(cookies.parallel)
    assert.deepEqual(body.rewrites, { limit: 2, used: 2, remaining: 0 })
  })

  await t.test('a cancelled request gives the turn back before the model call ends', async () => {
    cookies.cancel = await app.cookie()
    const started = Date.now()
    await fetch(`${server.url}/__cancel?delay=5000&after=800`, { headers: { cookie: cookies.cancel } })
    await until('the turn to be held', async () => (await app.usage(cookies.cancel)).body.rewrites.remaining === 1)
    await until('the turn to come back', async () => (await app.usage(cookies.cancel)).body.rewrites.remaining === 2, 3_000)
    assert.ok(Date.now() - started < 4_000, 'the turn came back only after the model call ended')
    const released = (await app.debug()).holds.find((hold) => hold.state === 2)
    assert.equal(released.outstanding, 40, 'the estimate stays held until the call reports its cost')
    // The call ends in the background and its real cost replaces the estimate.
    await until('the real cost', async () => (await app.debug()).holds.find((hold) => hold.state === 2)?.outstanding === 0)
    const { body } = await app.usage(cookies.cancel)
    assert.deepEqual(body.rewrites, { limit: 2, used: 0, remaining: 2 })
  })

  await t.test('counts and cookies survive a restart', async () => {
    await server.stop()
    server = await startServer(directory, { state: 'state', clock: () => nextUtc(12) })
    app = client(server)
    const parallel = await app.usage(cookies.parallel)
    assert.equal(parallel.response.headers.has('set-cookie'), false)
    assert.deepEqual(parallel.body.rewrites, { limit: 2, used: 2, remaining: 0 })
    assert.equal((await app.usage(cookies.memoir)).body.memoirs.used, 1)
    assert.equal((await app.write(REWRITE, { cookie: cookies.parallel })).status, 429)
  })

  await t.test('the midnight alarm clears people and networks in the real runtime', async () => {
    await server.stop()
    const midnight = nextUtc(0)
    server = await startServer(directory, { state: 'alarm', clock: () => midnight - 8_000 })
    app = client(server)
    const cookie = await app.cookie()
    assert.equal((await app.write(REWRITE, { cookie })).status, 200)
    const before = await app.debug()
    assert.equal(before.days.length, 1)
    assert.match(before.holds[0].person, /^[0-9a-f]{64}$/)
    assert.match(before.holds[0].network, /^[0-9a-f]{64}$/)
    const pending = app.write(REWRITE, { cookie, delay: 12_000 })
    await until('the second rewrite to reserve', async () => (await app.debug()).holds[1]?.outstanding === 40)

    // Nothing else calls the counter: only the alarm can do this.
    const after = await until('the alarm to clear yesterday', async () => {
      const state = await app.debug()
      return state.days[0]?.anonymous && state.holds[1]?.person === null ? state : null
    })
    assert.deepEqual(after.days, [{ day: midnight - DAY_MS, anonymous: 1, neurons: 44 }])
    assert.equal(after.holds[0].network, null)
    assert.equal(after.holds[0].kind, null)
    assert.equal(after.holds[0].state, 1)
    assert.equal(after.holds[0].billingDay, midnight - DAY_MS)
    assert.equal(after.holds[1].network, null)
    assert.equal(after.holds[1].outstanding, 40)

    assert.equal((await pending).status, 200)
    const settled = await app.debug()
    assert.deepEqual(settled.days, [{ day: midnight, anonymous: 0, neurons: 0 }])
    assert.equal(settled.holds[1].outstanding, 0)

    const { body } = await app.usage(cookie)
    assert.deepEqual(body.rewrites, { limit: 2, used: 0, remaining: 2 })
    assert.equal(body.resetsAt, new Date(midnight + DAY_MS).toISOString())
  })
})
