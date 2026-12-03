import { useEffect, useReducer, useSyncExternalStore } from 'react'

/*
 * The daily limit as the browser sees it. The server decides everything; this file only reads
 * what it says, keeps the latest answer, and puts it into plain words. Unknown usage is null,
 * and null never blocks anything.
 */

export type UsageCounter = { limit: number; used: number; remaining: number }

export type Usage = {
  memoirs: UsageCounter
  rewrites: UsageCounter
  /** ISO time when the counts start again. */
  resetsAt: string
  siteOpen: boolean
  rewriteOpen?: boolean
}

export type UsageKind = 'memoirs' | 'rewrites'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseCounter(value: unknown): UsageCounter | null {
  if (!isRecord(value)) return null
  const { limit, used, remaining } = value
  if (
    typeof limit !== 'number' || typeof used !== 'number' || typeof remaining !== 'number'
    || !Number.isInteger(limit) || !Number.isInteger(used) || !Number.isInteger(remaining)
    || limit < 0 || used < 0 || remaining < 0 || remaining > limit || limit > 10_000
  ) {
    return null
  }
  return { limit, used, remaining }
}

/** The usage the server sent, or null when it is missing or does not have the expected shape. */
export function parseUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null
  const memoirs = parseCounter(value.memoirs)
  const rewrites = parseCounter(value.rewrites)
  const resetsAt = value.resetsAt
  if (!memoirs || !rewrites || typeof resetsAt !== 'string' || typeof value.siteOpen !== 'boolean') return null
  if (Number.isNaN(Date.parse(resetsAt))) return null
  if (value.rewriteOpen !== undefined && typeof value.rewriteOpen !== 'boolean') return null
  return { memoirs, rewrites, resetsAt, siteOpen: value.siteOpen,
    ...(value.rewriteOpen === undefined ? {} : { rewriteOpen: value.rewriteOpen }),
  }
}

const MAX_USAGE_AGE_MS = 24 * 60 * 60 * 1000
const usageExpiry = new WeakMap<Usage, () => number>()

function msUntilReset(usage: Usage, now?: Date): number {
  const expiry = usageExpiry.get(usage)
  return expiry && !now
    ? expiry()
    : Date.parse(usage.resetsAt) - (now?.getTime() ?? Date.now())
}

/** Usage that has passed its reset time reads as unknown until it is fetched again. */
export function currentUsage(usage: Usage | null, now?: Date): Usage | null {
  return usage && msUntilReset(usage, now) > 0 ? usage : null
}

/** True only on the hosted site, in a browser: never in an app, never against a local model server. */
export function usesHostedUsage(input: {
  platform: string
  packagedDesktop: boolean
  runtime: string
  apiBase: string
  pageOrigin?: string
}): boolean {
  if (input.platform !== 'web' || input.packagedDesktop || input.runtime !== 'cloudflare-workers-ai') return false
  const apiBase = input.apiBase.trim()
  if (apiBase.startsWith('/') && !apiBase.startsWith('//')) return true
  try {
    return input.pageOrigin !== undefined && new URL(apiBase).origin === input.pageOrigin
  } catch {
    return false
  }
}

/* ---------- time and words ---------- */

export type TimeOptions = { now?: Date; locale?: string; timeZone?: string }

/** "More at 8:00 am." in the person's own time. */
export function describeResetTime(resetsAt: string | null | undefined, options: TimeOptions = {}): string {
  const at = resetsAt ? new Date(resetsAt) : null
  if (!at || Number.isNaN(at.getTime())) return ''
  const time = new Intl.DateTimeFormat(options.locale, { hour: 'numeric', minute: '2-digit', timeZone: options.timeZone })
    .format(at)
    .replace(/[^0-9:]*(AM|PM)$/i,(_match, meridiem: string) => ` ${meridiem.toLowerCase()}`)
  return `More at ${time}.`
}

export type UsageDescription = {
  state: 'open' | 'empty' | 'site-closed'
  limit: number
  remaining: number
  text: string
}

export function describeUsage(usage: Usage, kind: UsageKind = 'memoirs', options: TimeOptions = {}): UsageDescription {
  const counter = usage[kind]
  const more = describeResetTime(usage.resetsAt, options)
  if (counter.remaining > 0 && !(kind === 'memoirs' ? usage.siteOpen : (usage.rewriteOpen ?? usage.siteOpen))) {
    return {
      state: 'site-closed',
      limit: counter.limit,
      remaining: counter.remaining,
      text: `Memoir is out of writing for today. ${more}`.trim(),
    }
  }
  if (counter.remaining === 0) {
    return {
      state: 'empty',
      limit: counter.limit,
      remaining: 0,
      text: `${kind === 'memoirs' ? 'None left today.' : 'No rewrites left today.'} ${more}`.trim(),
    }
  }
  return {
    state: 'open',
    limit: counter.limit,
    remaining: counter.remaining,
    text: kind === 'memoirs'
      ? `${counter.remaining} of ${counter.limit} left today`
      : `${counter.remaining} of ${counter.limit} rewrites left today`,
  }
}

/** Why a write is blocked right now, in words, or null. Unknown or out-of-date usage blocks nothing. */
export function describeBlock(usage: Usage | null, kind: UsageKind, options: TimeOptions = {}): string | null {
  const live = currentUsage(usage, options.now)
  return live && live[kind].remaining === 0 ? describeUsage(live, kind, options).text : null
}

/* ---------- what the server says when it refuses ---------- */

export type HostedWriteCode = 'daily-limit' | 'site-limit' | 'rate-limited' | 'writer-unavailable' | 'needs-cookie'

const HOSTED_WRITE_CODES: readonly string[] = ['daily-limit', 'site-limit', 'rate-limited', 'writer-unavailable', 'needs-cookie']

export class HostedWriteError extends Error {
  readonly code: HostedWriteCode
  readonly status: number
  readonly resetsAt: string | null
  readonly retryAfterSeconds: number | null
  readonly usage: Usage | null

  constructor(input: {
    code: HostedWriteCode
    status: number
    message: string
    resetsAt?: string | null
    retryAfterSeconds?: number | null
    usage?: Usage | null
  }) {
    super(input.message)
    this.name = 'HostedWriteError'
    this.code = input.code
    this.status = input.status
    this.resetsAt = input.resetsAt ?? null
    this.retryAfterSeconds = input.retryAfterSeconds ?? null
    this.usage = input.usage ?? null
  }
}

/** The structured refusal in a response body, or null when the body is not one of the known refusals. */
export function parseHostedWriteError(status: number, payload: unknown): HostedWriteError | null {
  if (!isRecord(payload) || !isRecord(payload.error)) return null
  const code = payload.error.code
  if (typeof code !== 'string' || !HOSTED_WRITE_CODES.includes(code)) return null
  const usage = parseUsage(payload.usage)
  const resetsAt = typeof payload.resetsAt === 'string' && !Number.isNaN(Date.parse(payload.resetsAt))
    ? payload.resetsAt
    : usage?.resetsAt ?? null
  const retry = typeof payload.retryAfterSeconds === 'number' && Number.isFinite(payload.retryAfterSeconds) && payload.retryAfterSeconds > 0
    ? Math.ceil(payload.retryAfterSeconds)
    : null
  const message = typeof payload.error.message === 'string' && payload.error.message.trim()
    ? payload.error.message.trim()
    : 'Writing is unavailable right now.'
  return new HostedWriteError({ code: code as HostedWriteCode, status, message, resetsAt, retryAfterSeconds: retry, usage })
}

/** The words for a refusal. Reset times are in the person's own time. */
export function describeWriteFailure(error: HostedWriteError, options: TimeOptions = {}): string {
  switch (error.code) {
    case 'daily-limit':
      return `None left today. ${describeResetTime(error.resetsAt, options)}`.trim()
    case 'site-limit':
      return `Memoir is out of writing for today. ${describeResetTime(error.resetsAt, options)}`.trim()
    case 'rate-limited': {
      const seconds = error.retryAfterSeconds
      if (seconds !== null && seconds < 60) return `Too many requests. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`
      const minutes = seconds === null ? 1 : Math.ceil(seconds / 60)
      return `Too many requests. Try again in ${minutes === 1 ? 'a minute' : `${minutes} minutes`}.`
    }
    case 'needs-cookie':
      return "Memoir couldn't check today's count. Allow cookies for this site, then try again."
    case 'writer-unavailable':
    default:
      return "Writing isn't available right now. Try again in a moment."
  }
}

/** True when a request failed because the network did, not because the server answered. */
export function isNetworkFailure(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return false
  if (error instanceof TypeError) return true
  const message = error instanceof Error ? error.message : ''
  return /failed to fetch|networkerror|load failed|network request failed/i.test(message)
}

export const NETWORK_FAILURE_MESSAGE = "Couldn't reach Memoir. Check your connection and try again."

/** Runs a POST. A 428 "needs-cookie" refreshes the usage (which sets the cookie) and sends the same request once more. */
export async function fetchWithCookieRetry(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  refreshUsage?: () => Promise<unknown>,
): Promise<Response> {
  const first = await fetchImpl(url, init)
  if (first.status !== 428 || !refreshUsage) return first
  const payload: unknown = await first.clone().json().catch(() => null)
  if (parseHostedWriteError(428, payload)?.code !== 'needs-cookie') return first
  await refreshUsage().catch(() => null)
  return fetchImpl(url, init)
}

/* ---------- the store ---------- */

export type UsageStore = {
  get: () => Usage | null
  subscribe: (listener: () => void) => () => void
  /** Takes the usage from any response that carries one. Anything that is not valid usage is ignored. */
  update: (raw: unknown) => Usage | null
  /** Asks the server. Calls for the same API base while one is running share that request. */
  refresh: (apiBase: string) => Promise<Usage | null>
  clear: () => void
}

export function createUsageStore(options: { fetchImpl?: typeof fetch; monotonicNow?: () => number } = {}): UsageStore {
  let usage: Usage | null = null
  let version = 0
  const now = options.monotonicNow ?? (() => performance.now())
  type ClockReading = { monotonic: number; wall: number }
  const readClock = (): ClockReading => ({ monotonic: now(), wall: Date.now() })
  const elapsed = (start: ClockReading, end: ClockReading) =>
    Math.max(end.monotonic - start.monotonic, end.wall - start.wall)
  let clockSample: { serverTime: number; receivedAt: ClockReading } | null = null
  const listeners = new Set<() => void>()
  const inFlight = new Map<string, Promise<Usage | null>>()

  const emit = () => listeners.forEach((listener) => listener())

  function update(raw: unknown, serverTime?: number): Usage | null {
    const next = parseUsage(raw)
    if (!next) return null
    const receivedAt = readClock()
    if (serverTime !== undefined && Number.isFinite(serverTime)) clockSample = { serverTime, receivedAt }
    clockSample ??= { serverTime: receivedAt.wall, receivedAt }
    const currentTime = clockSample.serverTime + elapsed(clockSample.receivedAt, receivedAt)
    const remaining = Math.min(MAX_USAGE_AGE_MS, Date.parse(next.resetsAt) - currentTime)
    version += 1
    const previous = usage
    if (remaining <= 0) {
      if (previous && !currentUsage(previous)) {
        usage = null
        emit()
      }
      return null
    }
    let expired = false
    usageExpiry.set(next, () => {
      if (expired) return 0
      const wait = remaining - elapsed(receivedAt, readClock())
      expired = wait <= 0
      return wait
    })
    usage = next
    emit()
    return next
  }

  function refresh(apiBase: string): Promise<Usage | null> {
    const running = inFlight.get(apiBase)
    if (running) return running
    const startedAt = version
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(null)
      }, 6000)
    })
    const read = async () => {
      const fetchImpl = options.fetchImpl ?? fetch
      const response = await fetchImpl(`${apiBase}/usage`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        signal: controller.signal,
      })
      if (!response.ok) return null
      const raw: unknown = await response.json()
      return { raw, serverTime: Date.parse(response.headers.get('Date') ?? '') }
    }
    const request = Promise.race([Promise.resolve().then(read), timeout])
      .then((result) => {
        if (!result) return null
        // A write that finished while this was running already told us something newer.
        if (version !== startedAt) return currentUsage(usage)
        return update(result.raw, result.serverTime)
      })
      .catch(() => null)
      .finally(() => {
        clearTimeout(timer)
        inFlight.delete(apiBase)
      })
    inFlight.set(apiBase, request)
    return request
  }

  return {
    get: () => usage,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update,
    refresh,
    clear() {
      version += 1
      clockSample = null
      if (usage === null) return
      usage = null
      emit()
    },
  }
}

export const usageStore: UsageStore = createUsageStore()

/* ---------- React ---------- */

const FIRST_RETRY_MS = 1000
const MAX_RETRY_MS = 60_000
type UsagePage = Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>

function hasEmptyCount(usage: Usage | null): boolean {
  return usage?.memoirs.remaining === 0 || usage?.rewrites.remaining === 0
}

export function refreshEmptyUsageOnEntry(usage: Usage | null, view: string, refresh: () => void) {
  if ((view === 'compose' || view === 'editor') && hasEmptyCount(usage)) refresh()
}

export function watchEmptyUsage(
  page: UsagePage,
  getUsage: () => Usage | null,
  refresh: () => void,
): () => void {
  let timer: ReturnType<typeof setInterval> | undefined
  const updateTimer = () => {
    clearInterval(timer)
    if (page.visibilityState === 'visible' && hasEmptyCount(getUsage())) {
      timer = setInterval(() => {
        if (page.visibilityState === 'visible' && hasEmptyCount(getUsage())) refresh()
      }, 60_000)
    }
  }
  updateTimer()
  page.addEventListener('visibilitychange', updateTimer)
  return () => {
    clearInterval(timer)
    page.removeEventListener('visibilitychange', updateTimer)
  }
}

export function watchUsageRefresh(
  page: UsagePage,
  stored: Usage | null,
  fetchUsage: () => Promise<Usage | null>,
  tick: () => void,
): () => void {
  let stopped = false
  let running = false
  let retry = FIRST_RETRY_MS
  const wait = stored ? Math.max(0, Math.ceil(msUntilReset(stored))) : 0
  let timer = setTimeout(refresh, wait)

  function refresh() {
    tick()
    if (running) return
    clearTimeout(timer)
    running = true
    void fetchUsage().then((answer) => {
      running = false
      // A fresh snapshot installs its own timer. Failed or expired answers back off.
      if (stopped || (answer && currentUsage(answer))) return
      timer = setTimeout(refresh, retry)
      retry = Math.min(MAX_RETRY_MS, retry * 2)
    })
  }

  function onVisible() {
    if (page.visibilityState === 'visible') refresh()
  }

  page.addEventListener('visibilitychange', onVisible)
  return () => {
    stopped = true
    clearTimeout(timer)
    page.removeEventListener('visibilitychange', onVisible)
  }
}

/** Fetches hosted usage on entry, on visibility, at reset, and after a failed refresh. */
export function useUsage(enabled: boolean, apiBase: string, view: string, store: UsageStore = usageStore): Usage | null {
  const stored = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [, tick] = useReducer((count: number) => count + 1, 0)
  const empty = hasEmptyCount(currentUsage(stored))

  useEffect(() => {
    if (enabled) refreshEmptyUsageOnEntry(currentUsage(store.get()), view, () => { void store.refresh(apiBase) })
  }, [enabled, apiBase, view, store])

  useEffect(() => {
    if (!enabled || !empty) return
    return watchEmptyUsage(document, store.get, () => {
      tick()
      void store.refresh(apiBase)
    })
  }, [enabled, empty, apiBase, store])

  useEffect(() => {
    if (!enabled) return
    void store.refresh(apiBase)
  }, [enabled, apiBase, store])

  useEffect(() => {
    if (!enabled) return
    return watchUsageRefresh(document, stored, () => store.refresh(apiBase), tick)
  }, [enabled, apiBase, store, stored])

  return enabled ? currentUsage(stored) : null
}
