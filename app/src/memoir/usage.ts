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
  return { memoirs, rewrites, resetsAt, siteOpen: value.siteOpen }
}

/** Usage that has passed its reset time is out of date: it reads as unknown until it is fetched again. */
export function currentUsage(usage: Usage | null, now: Date = new Date()): Usage | null {
  if (!usage) return null
  return now.getTime() >= Date.parse(usage.resetsAt) ? null : usage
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
  if (!usage.siteOpen) {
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
  const live = currentUsage(usage, options.now ?? new Date())
  if (!live) return null
  const description = describeUsage(live, kind, options)
  return description.state === 'open' ? null : description.text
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

export function createUsageStore(options: { fetchImpl?: typeof fetch } = {}): UsageStore {
  let usage: Usage | null = null
  let version = 0
  const listeners = new Set<() => void>()
  const inFlight = new Map<string, Promise<Usage | null>>()

  const emit = () => listeners.forEach((listener) => listener())

  function update(raw: unknown): Usage | null {
    const next = parseUsage(raw)
    if (!next) return null
    version += 1
    usage = next
    emit()
    return next
  }

  function refresh(apiBase: string): Promise<Usage | null> {
    const running = inFlight.get(apiBase)
    if (running) return running
    const startedAt = version
    const request = (async () => {
      try {
        // Never finish before the request is registered below, even if fetch throws at once.
        await Promise.resolve()
        const fetchImpl = options.fetchImpl ?? fetch
        const response = await fetchImpl(`${apiBase}/usage`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          credentials: 'same-origin',
        })
        if (!response.ok) return usage
        const next = parseUsage(await response.json().catch(() => null))
        // A write that finished while this was running already told us something newer.
        if (!next || version !== startedAt) return usage
        return update(next)
      } catch {
        return usage
      } finally {
        inFlight.delete(apiBase)
      }
    })()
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
      if (usage === null) return
      version += 1
      usage = null
      emit()
    },
  }
}

export const usageStore: UsageStore = createUsageStore()

/* ---------- React ---------- */

const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The live usage for the hosted site. While `enabled` it is fetched once up front (so the cookie exists
 * before any write), again after the reset time, and again when the tab becomes visible.
 * While not enabled it is null and nothing is requested.
 */
export function useUsage(enabled: boolean, apiBase: string, store: UsageStore = usageStore): Usage | null {
  const stored = useSyncExternalStore(store.subscribe, store.get, store.get)
  const [, tick] = useReducer((count: number) => count + 1, 0)
  const resetsAt = enabled ? stored?.resetsAt ?? null : null

  useEffect(() => {
    if (!enabled) return
    void store.refresh(apiBase)
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        tick()
        void store.refresh(apiBase)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [enabled, apiBase, store])

  useEffect(() => {
    if (!resetsAt) return
    const wait = Math.min(MAX_TIMER_MS, Math.max(1000, Date.parse(resetsAt) - Date.now() + 1000))
    const timer = window.setTimeout(() => {
      tick()
      void store.refresh(apiBase)
    }, wait)
    return () => window.clearTimeout(timer)
  }, [resetsAt, apiBase, store])

  return enabled ? currentUsage(stored) : null
}
