import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createUsageStore,
  currentUsage,
  describeBlock,
  describeResetTime,
  describeUsage,
  describeWriteFailure,
  fetchWithCookieRetry,
  HostedWriteError,
  isNetworkFailure,
  parseHostedWriteError,
  parseUsage,
  refreshEmptyUsageOnEntry,
  watchUsageRefresh,
  usesHostedUsage,
  type Usage,
} from './usage.ts'

function usage(overrides: Partial<Usage> & { memoirsLeft?: number; rewritesLeft?: number } = {}): Usage {
  const { memoirsLeft = 2, rewritesLeft = 20, ...rest } = overrides
  return {
    memoirs: { limit: 3, used: 3 - memoirsLeft, remaining: memoirsLeft },
    rewrites: { limit: 20, used: 20 - rewritesLeft, remaining: rewritesLeft },
    resetsAt: '2030-06-15T00:00:00.000Z',
    siteOpen: true,
    rewriteOpen: true,
    ...rest,
  }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

test('empty counts refresh on writing screen entry and every minute the tab is visible', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-06-14T22:00:00.000Z') })
  const page = new class extends EventTarget {
    visibilityState: DocumentVisibilityState = 'visible'
  }()
  const snapshot = usage({ rewritesLeft: 0 })
  let refreshes = 0
  const refresh = () => { refreshes += 1 }
  refreshEmptyUsageOnEntry(snapshot, 'archive', refresh)
  refreshEmptyUsageOnEntry(snapshot, 'compose', refresh)
  refreshEmptyUsageOnEntry(snapshot, 'editor', refresh)
  assert.equal(refreshes, 2)
  const stop = watchUsageRefresh(page, snapshot, async () => { refresh(); return null }, () => {})
  t.mock.timers.tick(59_999)
  assert.equal(refreshes, 2)
  t.mock.timers.tick(1)
  assert.equal(refreshes, 3)
  await Promise.resolve()
  page.visibilityState = 'hidden'
  page.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(120_000)
  assert.equal(refreshes, 3)
  page.visibilityState = 'visible'
  page.dispatchEvent(new Event('visibilitychange'))
  assert.equal(refreshes, 4)
  refreshEmptyUsageOnEntry(usage(), 'editor', refresh)
  assert.equal(refreshes, 4)
  stop()
})

// Singapore is UTC+8, so UTC midnight is 08:00 there.
const SINGAPORE = { locale: 'en-US', timeZone: 'Asia/Singapore' }

test('parseUsage accepts the contract and rejects anything else', () => {
  assert.deepEqual(parseUsage(usage()), usage())
  assert.equal(parseUsage(null), null)
  assert.equal(parseUsage({}), null)
  assert.equal(parseUsage({ ...usage(), resetsAt: 'tomorrow' }), null)
  assert.equal(parseUsage({ ...usage(), siteOpen: 'yes' }), null)
  assert.equal(parseUsage({ ...usage(), rewriteOpen: 'yes' }), null)
  assert.equal(parseUsage(usage({ siteOpen: false }))?.rewriteOpen, true)
  assert.equal(parseUsage({ ...usage(), memoirs: { limit: 3, used: 0, remaining: 4 } }), null)
  assert.equal(parseUsage({ ...usage(), memoirs: { limit: 3, used: -1, remaining: 1 } }), null)
  assert.equal(parseUsage({ ...usage(), rewrites: { limit: 2.5, used: 0, remaining: 1 } }), null)
  assert.equal(parseUsage({ ...usage(), rewrites: 'many' }), null)
})

test('the reset time is in the person\'s own time, in lower case', () => {
  const now = new Date('2030-06-14T10:00:00.000Z')
  assert.equal(describeResetTime('2030-06-15T00:00:00.000Z', { ...SINGAPORE, now }), 'More at 8:00 am.')
  // Los Angeles: UTC midnight is 5:00 pm the same day.
  assert.equal(
    describeResetTime('2030-06-15T00:00:00.000Z', { locale: 'en-US', timeZone: 'America/Los_Angeles', now }),
    'More at 5:00 pm.',
  )
  assert.equal(describeResetTime('not a date', SINGAPORE), '')
  assert.equal(describeResetTime(null, SINGAPORE), '')
})

test('the meter says how many are left, and what to do when none are', () => {
  const now = new Date('2030-06-14T10:00:00.000Z')
  const options = { ...SINGAPORE, now }

  assert.deepEqual(describeUsage(usage(), 'memoirs', options), { state: 'open', limit: 3, remaining: 2, text: '2 of 3 left today' })
  assert.equal(describeUsage(usage({ memoirsLeft: 0 }), 'memoirs', options).text, 'None left today. More at 8:00 am.')
  assert.equal(describeUsage(usage({ memoirsLeft: 0 }), 'memoirs', options).state, 'empty')
  assert.equal(
    describeUsage(usage({ siteOpen: false }), 'memoirs', options).text,
    'Memoir is out of writing for today. More at 8:00 am.',
  )
  assert.equal(describeUsage(usage({ rewritesLeft: 7 }), 'rewrites', options).text, '7 of 20 rewrites left today')
  assert.equal(describeUsage(usage({ rewritesLeft: 0 }), 'rewrites', options).text, 'No rewrites left today. More at 8:00 am.')
})

test('unknown or out-of-date usage blocks nothing', () => {
  const now = new Date('2030-06-14T10:00:00.000Z')
  assert.equal(describeBlock(null, 'memoirs', { ...SINGAPORE, now }), null)
  assert.equal(describeBlock(usage(), 'memoirs', { ...SINGAPORE, now }), null)
  assert.equal(describeBlock(usage({ memoirsLeft: 0 }), 'rewrites', { ...SINGAPORE, now }), null)
  assert.match(describeBlock(usage({ memoirsLeft: 0 }), 'memoirs', { ...SINGAPORE, now }) ?? '', /None left today/)
  assert.match(describeBlock(usage({ rewritesLeft: 0 }), 'rewrites', { ...SINGAPORE, now }) ?? '', /No rewrites left/)
  // Site capacity is shown per action. Only an empty counter disables its action.
  const siteClosed = usage({ siteOpen: false })
  assert.equal(describeBlock(siteClosed, 'memoirs', { ...SINGAPORE, now }), null)
  assert.equal(describeUsage(siteClosed, 'rewrites').state, 'open')
  assert.equal(describeUsage(usage({ rewriteOpen: false }), 'rewrites').state, 'site-closed')

  // Past its reset time the counts are old: they read as unknown until they are fetched again.
  const stale = usage({ memoirsLeft: 0 })
  const after = new Date('2030-06-15T00:00:01.000Z')
  assert.equal(currentUsage(stale, after), null)
  assert.equal(describeBlock(stale, 'memoirs', { ...SINGAPORE, now: after }), null)
  assert.equal(currentUsage(stale, now), stale)
})

test('usage is only fetched on the hosted site in a browser', () => {
  const hosted = { platform: 'web', packagedDesktop: false, runtime: 'cloudflare-workers-ai', apiBase: '/api', pageOrigin: 'https://memoir.example.dev' }
  assert.equal(usesHostedUsage(hosted), true)
  assert.equal(usesHostedUsage({ ...hosted, platform: 'android' }), false)
  assert.equal(usesHostedUsage({ ...hosted, platform: 'ios' }), false)
  assert.equal(usesHostedUsage({ ...hosted, platform: 'desktop' }), false)
  assert.equal(usesHostedUsage({ ...hosted, packagedDesktop: true }), false)
  assert.equal(usesHostedUsage({ ...hosted, runtime: 'local-http' }), false)
  assert.equal(usesHostedUsage({ ...hosted, runtime: 'embedded-llama' }), false)
  assert.equal(usesHostedUsage({ ...hosted, runtime: '' }), false)
  assert.equal(usesHostedUsage({ ...hosted, apiBase: 'http://127.0.0.1:8787/api' }), false)
  assert.equal(usesHostedUsage({ ...hosted, apiBase: 'https://ai.example.org/api' }), false)
  assert.equal(usesHostedUsage({ ...hosted, apiBase: 'https://memoir.example.dev/api' }), true)
  assert.equal(usesHostedUsage({ ...hosted, apiBase: '//evil.example/api' }), false)
})

test('refusals from the server become plain sentences', () => {
  const now = new Date('2030-06-14T10:00:00.000Z')
  void now
  const daily = parseHostedWriteError(429, {
    error: { code: 'daily-limit', message: 'None left today.' },
    resetsAt: '2030-06-15T00:00:00.000Z',
    usage: usage({ memoirsLeft: 0 }),
  })
  assert.ok(daily)
  assert.equal(daily.code, 'daily-limit')
  assert.equal(daily.usage?.memoirs.remaining, 0)
  assert.equal(describeWriteFailure(daily, { ...SINGAPORE, now }), 'None left today. More at 8:00 am.')

  const site = parseHostedWriteError(429, { error: { code: 'site-limit', message: 'x' }, resetsAt: '2030-06-15T00:00:00.000Z' })
  assert.equal(describeWriteFailure(site!, { ...SINGAPORE, now }), 'Memoir is out of writing for today. More at 8:00 am.')

  const fast = parseHostedWriteError(429, { error: { code: 'rate-limited', message: 'x' }, retryAfterSeconds: 20 })
  assert.equal(describeWriteFailure(fast!), 'Too many requests. Try again in 20 seconds.')
  const slow = parseHostedWriteError(429, { error: { code: 'rate-limited', message: 'x' }, retryAfterSeconds: 61 })
  assert.equal(describeWriteFailure(slow!), 'Too many requests. Try again in 2 minutes.')
  const minute = parseHostedWriteError(429, { error: { code: 'rate-limited', message: 'x' }, retryAfterSeconds: 60 })
  assert.equal(describeWriteFailure(minute!), 'Too many requests. Try again in a minute.')

  const down = parseHostedWriteError(503, { error: { code: 'writer-unavailable', message: 'Writing is unavailable right now.' } })
  assert.equal(describeWriteFailure(down!), "Writing isn't available right now. Try again in a moment.")

  assert.equal(parseHostedWriteError(500, { error: { code: 'something-else', message: 'x' } }), null)
  assert.equal(parseHostedWriteError(500, 'nope'), null)
  assert.ok(down instanceof HostedWriteError)
})

test('a failed fetch is a network failure, an abort is not', () => {
  assert.equal(isNetworkFailure(new TypeError('Failed to fetch')), true)
  assert.equal(isNetworkFailure(new Error('Load failed')), true)
  assert.equal(isNetworkFailure(new DOMException('Aborted', 'AbortError')), false)
  assert.equal(isNetworkFailure(new Error('Generation failed')), false)
})

test('the store keeps one request in flight and takes usage from any response', async () => {
  let calls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const store = createUsageStore({
    fetchImpl: async (input) => {
      calls += 1
      assert.equal(String(input), '/api/usage')
      await gate
      return json(usage())
    },
  })
  const seen: Array<Usage | null> = []
  store.subscribe(() => seen.push(store.get()))

  const first = store.refresh('/api')
  const second = store.refresh('/api')
  assert.equal(first, second)
  release()
  assert.deepEqual(await first, usage())
  assert.equal(calls, 1)
  assert.deepEqual(store.get(), usage())

  // Later it asks again, and anything that is not usage is ignored.
  assert.equal(store.update({ nonsense: true }), null)
  assert.deepEqual(store.get(), usage())
  assert.equal(store.update(usage({ memoirsLeft: 1 }))?.memoirs.remaining, 1)
  assert.equal(store.get()?.memoirs.remaining, 1)
  assert.ok(seen.length >= 2)
})

test('an answer that arrives after a newer write result does not replace it', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const store = createUsageStore({
    fetchImpl: async () => {
      await gate
      return json(usage({ memoirsLeft: 3 }))
    },
  })
  const pending = store.refresh('/api')
  store.update(usage({ memoirsLeft: 1 }))
  release()
  assert.equal((await pending)?.memoirs.remaining, 1)
  assert.equal(store.get()?.memoirs.remaining, 1)
})

test('a failed or invalid usage request leaves what was known and never throws', async () => {
  const store = createUsageStore({ fetchImpl: async () => { throw new TypeError('Failed to fetch') } })
  assert.equal(await store.refresh('/api'), null)
  store.update(usage())
  assert.equal(await store.refresh('/api'), null)
  assert.deepEqual(store.get(), usage())

  const bad = createUsageStore({ fetchImpl: async () => json({ memoirs: 1 }) })
  assert.equal(await bad.refresh('/api'), null)
  const down = createUsageStore({ fetchImpl: async () => json({ error: { code: 'writer-unavailable' } }, 503) })
  assert.equal(await down.refresh('/api'), null)
})

test('a 428 needs-cookie refreshes usage and sends the same request once more', async () => {
  const calls: string[] = []
  const bodies: Array<BodyInit | null | undefined> = []
  let refreshed = 0
  const response = await fetchWithCookieRetry(
    async (input, init) => {
      calls.push(String(input))
      bodies.push(init?.body)
      return calls.length === 1
        ? json({ error: { code: 'needs-cookie', message: 'Cookie needed.' } }, 428)
        : json({ ok: true })
    },
    '/api/generation-jobs',
    { method: 'POST', body: '{"a":1}' },
    async () => { refreshed += 1 },
  )
  assert.equal(response.status, 200)
  assert.equal(refreshed, 1)
  assert.deepEqual(calls, ['/api/generation-jobs', '/api/generation-jobs'])
  assert.deepEqual(bodies, ['{"a":1}', '{"a":1}'])

  // Only once: a second 428 is returned to the caller.
  let attempts = 0
  const stuck = await fetchWithCookieRetry(
    async () => { attempts += 1; return json({ error: { code: 'needs-cookie', message: 'x' } }, 428) },
    '/api/generate',
    { method: 'POST' },
    async () => {},
  )
  assert.equal(stuck.status, 428)
  assert.equal(attempts, 2)

  // Other failures are not retried.
  let other = 0
  const failed = await fetchWithCookieRetry(
    async () => { other += 1; return json({ error: { code: 'daily-limit', message: 'x' } }, 429) },
    '/api/generate',
    { method: 'POST' },
    async () => { throw new Error('must not be called') },
  )
  assert.equal(failed.status, 429)
  assert.equal(other, 1)
})

test('a hanging usage request is aborted at six seconds and releases its slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let signal: AbortSignal | null | undefined
  const store = createUsageStore({ fetchImpl: async (_url, init) => {
    calls += 1
    signal = init?.signal
    if (calls === 1) return new Promise<Response>(() => {})
    return json(usage())
  } })
  const pending = store.refresh('/api')
  await Promise.resolve()
  t.mock.timers.tick(5999)
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(1)
  assert.equal(await pending, null)
  assert.equal(signal?.aborted, true)
  assert.ok(await store.refresh('/api'))
  assert.equal(calls, 2)
})

test('server-relative usage expires after a clock setback and a failed refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2030-06-14T23:59:55Z') })
  let elapsed = 0
  let calls = 0
  const store = createUsageStore({
    monotonicNow: () => elapsed,
    fetchImpl: async () => {
      calls += 1
      if (calls === 2) throw new TypeError('offline')
      return new Response(JSON.stringify(usage({ memoirsLeft: calls === 1 ? 0 : 3, ...(calls === 3 ? { resetsAt: '2030-06-16T00:00:00Z' } : {}) })),
        { headers: { Date: calls === 1 ? 'Fri, 14 Jun 2030 23:59:55 GMT' : 'Sat, 15 Jun 2030 00:00:01 GMT' } })
    },
  })
  assert.equal((await store.refresh('/api'))?.memoirs.remaining, 0)
  t.mock.timers.setTime(new Date('2030-06-10T00:00:00Z').getTime())
  elapsed = 4999
  assert.ok(describeBlock(store.get(), 'memoirs'))
  elapsed = 5000
  assert.equal(await store.refresh('/api'), null)
  assert.equal(describeBlock(store.get(), 'memoirs'), null)
  assert.equal((await store.refresh('/api'))?.memoirs.remaining, 3)
})

test('sleep expires the daily block even when the monotonic clock barely moves', async (t) => {
  const received = new Date('2030-06-14T23:59:55Z')
  t.mock.timers.enable({ apis: ['Date'], now: received })
  let elapsed = 0
  const store = createUsageStore({ monotonicNow: () => elapsed, fetchImpl: async () =>
    new Response(JSON.stringify(usage({ memoirsLeft: 0 })), { headers: { Date: received.toUTCString() } }),
  })
  await store.refresh('/api')
  assert.ok(describeBlock(store.get(), 'memoirs'))
  elapsed = 10
  t.mock.timers.setTime(received.getTime() + 6000)
  assert.equal(describeBlock(store.get(), 'memoirs'), null)
  t.mock.timers.setTime(received.getTime() - 1000)
  assert.equal(describeBlock(store.get(), 'memoirs'), null)
})

test('visibility retries a failed refresh immediately and keeps the growing retry gaps', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const page = new class extends EventTarget {
    visibilityState: DocumentVisibilityState = 'hidden'
  }()
  let calls = 0
  const stop = watchUsageRefresh(page, null, async () => { calls += 1; return null }, () => {})
  t.mock.timers.tick(0)
  await Promise.resolve()
  assert.equal(calls, 0)
  page.visibilityState = 'visible'
  page.dispatchEvent(new Event('visibilitychange'))
  await Promise.resolve()
  assert.equal(calls, 1)
  t.mock.timers.tick(999)
  assert.equal(calls, 1)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(calls, 2)
  t.mock.timers.tick(1999)
  assert.equal(calls, 2)
  t.mock.timers.tick(1)
  assert.equal(calls, 3)
  stop()
})

test('a minute tick that finds expired usage starts the growing retry after sleep', async (t) => {
  const now = Date.parse('2030-06-14T22:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
  const page = new class extends EventTarget {
    visibilityState: DocumentVisibilityState = 'visible'
  }()
  const stored = usage({ memoirsLeft: 0 })
  let calls = 0
  const stop = watchUsageRefresh(page, stored, async () => { calls += 1; return null }, () => {})
  t.mock.timers.setTime(Date.parse(stored.resetsAt))
  t.mock.timers.tick(60_000)
  await Promise.resolve()
  assert.equal(calls, 1)
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.equal(calls, 2)
  t.mock.timers.tick(1999)
  assert.equal(calls, 2)
  t.mock.timers.tick(1)
  await Promise.resolve()
  assert.equal(calls, 3)
  page.visibilityState = 'hidden'
  page.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(600_000)
  assert.equal(calls, 3)
  stop()
  page.visibilityState = 'visible'
  page.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(600_000)
  assert.equal(calls, 3)
})

test('a failed visibility refresh still retries while the previous count is current', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-06-14T22:00:00.000Z') })
  const page = new class extends EventTarget {
    visibilityState: DocumentVisibilityState = 'hidden'
  }()
  let calls = 0
  const stop = watchUsageRefresh(page, usage(), async () => { calls += 1; return null }, () => {})
  page.visibilityState = 'visible'
  page.dispatchEvent(new Event('visibilitychange'))
  await Promise.resolve()
  assert.equal(calls, 1)
  t.mock.timers.tick(1000)
  await Promise.resolve()
  assert.equal(calls, 2)
  stop()
})
