#!/usr/bin/env node
// Runs photo sets through the memoir writer in each voice and saves the raw results.
// See README.md. Reads photos, never resizes them, never writes anything outside --out.

import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isNotAiWritten } from './check.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const ALL_VOICES = ['romantic', 'playful', 'diary', 'editorial']
export const DEFAULT_BASE = 'http://localhost:8787'
export const DEFAULT_OUT = path.join(HERE, 'results', 'results.json')

// Same limits the app and worker use.
export const MAX_DATA_URL_LENGTH = Math.round(2.5 * 1024 * 1024)
export const MAX_PHOTOS_PER_SET = 10
export const MAX_NOTE_LENGTH = 400
const MAX_BODY_BYTES = 10 * 1024 * 1024

const IMAGE_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

const HOSTED_DELAY_MS = 16_000
const MAX_RATE_WAITS = 5
const MAX_WAIT_SECONDS = 300
const MAX_CONSECUTIVE_ERRORS = 3

export class UsageError extends Error {
  constructor(message) {
    super(message)
    this.name = 'UsageError'
  }
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/* ------------------------------------------------------------------ base url */

/** Turns a user-supplied base into "scheme://host[:port][/prefix]" with no trailing slash or /api. */
export function normalizeBase(value) {
  let url
  try {
    url = new URL(String(value))
  } catch {
    throw new UsageError(`"${value}" is not a web address. Use something like ${DEFAULT_BASE}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new UsageError(`The base must start with http:// or https://, not "${url.protocol}//".`)
  }
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/api$/i, '')
  return `${url.origin}${pathname}`
}

export function isLocalBase(base) {
  let host
  try {
    host = new URL(base).hostname.toLowerCase()
  } catch {
    return false
  }
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')
}

export function assertBaseAllowed(base, allowHosted) {
  if (!isLocalBase(base) && !allowHosted) {
    throw new UsageError(
      `${base} is not a local address. Calling a hosted service spends its daily AI budget.\n`
        + 'Run the app locally (npm run dev:server) or add --allow-hosted if you mean it.',
    )
  }
}

/* ---------------------------------------------------------------------- cost */

// Llama 4 Scout on Workers AI: 24,545 neurons per million input tokens, 77,273 per million output.
const NEURONS_PER_INPUT_TOKEN = 24_545 / 1_000_000
const NEURONS_PER_OUTPUT_TOKEN = 77_273 / 1_000_000

/** A rough guess at the neurons one memoir costs: one vision call per photo plus one story call. */
export function estimateNeurons(photoCount, noteLength = 0) {
  const photos = Math.max(0, photoCount)
  const vision = photos * (1300 * NEURONS_PER_INPUT_TOKEN + 70 * NEURONS_PER_OUTPUT_TOKEN)
  const storyInput = 900 + 70 * photos + Math.ceil(noteLength / 4)
  const storyOutput = 150 + 110 * photos
  const story = storyInput * NEURONS_PER_INPUT_TOKEN + storyOutput * NEURONS_PER_OUTPUT_TOKEN
  return Math.round(vision + story)
}

/* ---------------------------------------------------------------- photo sets */

function cleanNote(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function safeSetName(name) {
  return name.replace(/[\u0000-\u001f]/g, '')
}

/**
 * Reads a folder of photo sets. Each subfolder is one set: images plus an optional note.txt.
 * Refuses (throws one error naming every problem) if any image is too big to send.
 * Returns { sets, warnings }. A set is { name, note, photos: [{ id, file, dataUrl }], fingerprint }.
 */
export async function loadPhotoSets(dir) {
  const root = path.resolve(dir)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    throw new UsageError(`Cannot read the photo folder "${dir}". Make a folder with one subfolder per photo set.`)
  }

  const sets = []
  const warnings = []
  const problems = []

  const folders = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort(collator.compare)

  for (const folder of folders) {
    const setDir = path.join(root, folder)
    const files = (await readdir(setDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile() && IMAGE_TYPES[path.extname(entry.name).toLowerCase()])
      .map((entry) => entry.name)
      .sort(collator.compare)

    if (files.length === 0) {
      warnings.push(`Skipped "${folder}": no images (.jpg, .png, .webp or .gif).`)
      continue
    }
    if (files.length > MAX_PHOTOS_PER_SET) {
      problems.push(`"${folder}" has ${files.length} photos. The writer takes at most ${MAX_PHOTOS_PER_SET}.`)
      continue
    }

    const photos = []
    for (const [index, file] of files.entries()) {
      const bytes = await readFile(path.join(setDir, file))
      const mime = IMAGE_TYPES[path.extname(file).toLowerCase()]
      const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`
      if (dataUrl.length > MAX_DATA_URL_LENGTH) {
        const megabytes = (dataUrl.length / (1024 * 1024)).toFixed(1)
        problems.push(
          `"${folder}/${file}" is ${megabytes} MB as a data URL. The limit is 2.5 MB. `
            + 'Resize it first (the app sends photos at about 960 pixels on the long side).',
        )
        continue
      }
      photos.push({ id: `photo-${index + 1}`, file, dataUrl, size: bytes.length })
    }

    let note = ''
    try {
      note = cleanNote(await readFile(path.join(setDir, 'note.txt'), 'utf8'))
    } catch {
      note = ''
    }
    if (note.length > MAX_NOTE_LENGTH) {
      warnings.push(`"${folder}/note.txt" is ${note.length} characters. The app sends at most ${MAX_NOTE_LENGTH}, so it is cut.`)
      note = note.slice(0, MAX_NOTE_LENGTH).trim()
    }

    const hash = createHash('sha256')
    hash.update(note)
    for (const photo of photos) {
      hash.update('\0')
      hash.update(photo.file)
      hash.update('\0')
      hash.update(photo.dataUrl)
    }

    sets.push({ name: safeSetName(folder), note, photos, fingerprint: hash.digest('hex').slice(0, 16) })
  }

  if (problems.length > 0) {
    throw new UsageError(`Cannot run yet:\n- ${problems.join('\n- ')}`)
  }
  if (sets.length === 0) {
    throw new UsageError(`No photo sets found in "${dir}". Each set is a subfolder holding images.`)
  }

  for (const set of sets) {
    const bodyBytes = JSON.stringify(buildComposeBody(set, 'romantic')).length
    if (bodyBytes > MAX_BODY_BYTES) {
      throw new UsageError(
        `"${set.name}" sends ${(bodyBytes / (1024 * 1024)).toFixed(1)} MB in one request. The limit is 10 MB. Resize the photos.`,
      )
    }
  }

  return { sets, warnings }
}

export function buildComposeBody(set, voice) {
  return {
    assets: set.photos.map((photo) => ({ id: photo.id, dataUrl: photo.dataUrl })),
    tone: voice,
    notes: set.note,
    musicCue: '',
  }
}

/* ---------------------------------------------------------------- arguments */

export function parseArgs(argv) {
  const options = {
    dir: null,
    base: DEFAULT_BASE,
    voices: [...ALL_VOICES],
    out: DEFAULT_OUT,
    allowHosted: false,
    dryRun: false,
    delayMs: null,
    timeoutMs: 180_000,
    help: false,
  }
  const takeValue = (name, index) => {
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${name} needs a value.`)
    return value
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--allow-hosted') options.allowHosted = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--base') options.base = takeValue(arg, index++)
    else if (arg === '--out') options.out = path.resolve(takeValue(arg, index++))
    else if (arg === '--voices') {
      const voices = takeValue(arg, index++).split(',').map((voice) => voice.trim().toLowerCase()).filter(Boolean)
      const unknown = voices.filter((voice) => !ALL_VOICES.includes(voice))
      if (unknown.length > 0) {
        throw new UsageError(`Unknown voice "${unknown[0]}". Voices are: ${ALL_VOICES.join(', ')}.`)
      }
      if (voices.length === 0) throw new UsageError('--voices needs at least one voice.')
      options.voices = [...new Set(voices)]
    } else if (arg === '--delay') {
      const value = Number(takeValue(arg, index++))
      if (!Number.isFinite(value) || value < 0) throw new UsageError('--delay is a number of milliseconds.')
      options.delayMs = value
    } else if (arg === '--timeout') {
      const value = Number(takeValue(arg, index++))
      if (!Number.isFinite(value) || value <= 0) throw new UsageError('--timeout is a number of milliseconds.')
      options.timeoutMs = value
    } else if (arg.startsWith('-')) {
      throw new UsageError(`Unknown option "${arg}". Try --help.`)
    } else if (options.dir === null) {
      options.dir = arg
    } else {
      throw new UsageError(`Unexpected extra argument "${arg}".`)
    }
  }
  return options
}

export const HELP = `Usage: node tools/writing-eval/run.mjs <photos-folder> [options]

  <photos-folder>   one subfolder per photo set, each with images and an optional note.txt
  --base <url>      where the memoir API runs (default ${DEFAULT_BASE})
  --voices <list>   comma list from ${ALL_VOICES.join(', ')} (default all four)
  --out <file>      where to save results (default tools/writing-eval/results/results.json)
  --allow-hosted    needed for any base that is not local
  --dry-run         check the photos and show the plan, call nothing
  --delay <ms>      pause between calls (default 0 local, ${HOSTED_DELAY_MS} hosted)
  --timeout <ms>    give up on one call after this long (default 180000)

Run it again with the same --out to resume. Then: node tools/writing-eval/report.mjs <results.json>`

/* ------------------------------------------------------------ results file */

export async function loadResults(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return null
  }
  let data
  try {
    data = JSON.parse(text)
  } catch {
    throw new UsageError(`"${file}" is not valid JSON. Move it away or pick another --out.`)
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.results)) {
    throw new UsageError(`"${file}" is not a writing-eval results file. Pick another --out.`)
  }
  return data
}

async function saveResults(file, data) {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp`
  await writeFile(temp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await rename(temp, file)
}

/* ------------------------------------------------------------------ network */

function readJsonSafe(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : null
  } catch {
    return null
  }
}

function isDraft(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.sections)
}

// Today's worker returns the draft (or { result: draft } from the jobs route).
// The true-diary contract adds `usage` beside it. Both shapes are read here.
export function extractDraft(json) {
  if (!json || typeof json !== 'object') return null
  if (isDraft(json.result)) return json.result
  if (isDraft(json.draft)) return json.draft
  if (isDraft(json)) return json
  return null
}

function extractUsage(json, draft) {
  const candidates = [json?.usage, json?.result?.usage, json?.draft?.usage, draft?.usage]
  return candidates.find((value) => value && typeof value === 'object') ?? null
}

function errorInfo(json) {
  const error = json?.error
  return {
    code: typeof error?.code === 'string' ? error.code : typeof json?.code === 'string' ? json.code : '',
    message: typeof error?.message === 'string' ? error.message : typeof json?.message === 'string' ? json.message : '',
  }
}

function retrySeconds(json, headers) {
  const fromBody = Number(json?.retryAfterSeconds ?? json?.error?.retryAfterSeconds)
  if (Number.isFinite(fromBody) && fromBody > 0) return fromBody
  const fromHeader = Number(headers.get('retry-after'))
  if (Number.isFinite(fromHeader) && fromHeader > 0) return fromHeader
  return null
}

/** Reads one HTTP response into { type: 'ok' | 'pending' | 'wait' | 'stop' | 'error' | 'missing', ... }. */
export function interpretResponse(status, json, headers) {
  const { code, message } = errorInfo(json)
  const usage = extractUsage(json, extractDraft(json))

  if (status >= 200 && status < 300) {
    const draft = extractDraft(json)
    if (draft) return { type: 'ok', draft, usage }
    const jobStatus = typeof json?.status === 'string' ? json.status.toLowerCase() : ''
    if (json?.jobId && (jobStatus === 'queued' || jobStatus === 'running' || jobStatus === 'processing')) {
      return { type: 'pending', jobId: String(json.jobId) }
    }
    if (jobStatus === 'failed' || jobStatus === 'cancelled') {
      return { type: 'error', code: jobStatus, message: message || `The job ${jobStatus}.` }
    }
    return { type: 'error', code: 'invalid-draft', message: 'The reply had no memoir in it.' }
  }

  if (status === 404 || status === 405 || status === 501) return { type: 'missing', status }

  if (status === 429) {
    const seconds = retrySeconds(json, headers)
    const perMinute = code === 'rate-limited' || code === 'darkroom-busy' || (!code && seconds !== null)
    if (perMinute && (seconds === null || seconds <= MAX_WAIT_SECONDS)) {
      return { type: 'wait', seconds: seconds ?? 60, code: code || 'rate-limited', message }
    }
    return {
      type: 'stop',
      status,
      code: code || 'rate-limited',
      message: message || 'The service says it has reached a limit.',
      resetsAt: typeof json?.resetsAt === 'string' ? json.resetsAt : null,
      retryAfterSeconds: seconds,
      usage: json?.usage && typeof json.usage === 'object' ? json.usage : null,
    }
  }

  if (status === 503) {
    return {
      type: 'stop',
      status,
      code: code || 'unavailable',
      message: message || 'The service is unavailable.',
      resetsAt: null,
      retryAfterSeconds: retrySeconds(json, headers),
      usage: null,
    }
  }

  return { type: 'error', code: code || `http-${status}`, message: message || `The service answered ${status}.`, status }
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withTimeout(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function requestOnce(ctx, method, url, body) {
  const origin = new URL(url).origin
  const cookie = ctx.cookies.get(origin)
  const response = await ctx.fetchImpl(url, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: withTimeout(ctx.signal, ctx.timeoutMs),
  })
  for (const header of response.headers.getSetCookie()) {
    const pair = header.split(';', 1)[0].trim()
    if (/^__Secure-memoir-id=[\w.-]+$/.test(pair)) ctx.cookies.set(origin, pair)
  }
  const json = readJsonSafe(await response.text())
  return { status: response.status, json, headers: response.headers }
}

// One compose request. Handles the jobs route, the direct route, and polling.
async function composeOnce(ctx, body) {
  const routes = ctx.state.legacy ? ['generate'] : ['jobs', 'generate']

  for (const route of routes) {
    const url = `${ctx.base}/api/${route === 'jobs' ? 'generation-jobs' : 'generate'}`
    let reply = await requestOnce(ctx, 'POST', url, body)
    if (reply.status === 428) reply = await requestOnce(ctx, 'POST', url, body)
    const outcome = interpretResponse(reply.status, reply.json, reply.headers)

    if (outcome.type === 'missing') {
      if (route === 'jobs') {
        ctx.state.legacy = true
        continue
      }
      return { type: 'error', code: 'not-found', message: `The service has no ${url} route.`, status: outcome.status }
    }
    if (outcome.type === 'pending') return pollJob(ctx, outcome.jobId, route)
    return { ...outcome, route, httpStatus: reply.status }
  }
  return { type: 'error', code: 'not-found', message: 'No writing route answered.' }
}

async function pollJob(ctx, jobId, route) {
  const deadline = ctx.now() + ctx.timeoutMs
  const url = `${ctx.base}/api/generation-jobs/${encodeURIComponent(jobId)}`
  while (ctx.now() < deadline) {
    await ctx.sleep(ctx.pollIntervalMs, ctx.signal)
    const reply = await requestOnce(ctx, 'GET', url)
    const outcome = interpretResponse(reply.status, reply.json, reply.headers)
    if (outcome.type === 'pending') continue
    if (outcome.type === 'missing') {
      return { type: 'error', code: 'job-missing', message: 'The service lost the job.', status: outcome.status }
    }
    return { ...outcome, route, httpStatus: reply.status }
  }
  return { type: 'error', code: 'timeout', message: 'The job took too long.' }
}

/* ---------------------------------------------------------------------- run */

function planLines({ base, hosted, setCount, voiceCount, total, remaining, neurons }) {
  const lines = [
    `Base: ${base}${hosted ? ' (hosted)' : ' (local)'}`,
    `Calls: ${total} (${setCount} sets x ${voiceCount} voices), ${total - remaining} already saved, ${remaining} to run.`,
  ]
  if (hosted) {
    lines.push(
      `Estimated cost: about ${neurons.toLocaleString('en-US')} neurons, a rough guess. `
        + 'The free plan gives the whole site 10,000 neurons a day.',
      'The hosted service also limits how many memoirs one browser or network can write each day, '
        + 'so the run may stop early. Run it again later with the same --out to resume.',
    )
  }
  return lines
}

/**
 * Runs every (photo set, voice) pair that is not saved yet.
 *
 * options: { dir, base, voices, out, allowHosted, dryRun, delayMs, timeoutMs }
 * deps (for tests): { fetchImpl, sleep, log, now, signal, pollIntervalMs }
 * Returns { results, stopped, calls, planned, file }.
 * `stopped` is null when everything finished, else { reason, status, code, message, ... }.
 */
export async function runEval(options, deps = {}) {
  const log = deps.log ?? (() => {})
  const base = normalizeBase(options.base ?? DEFAULT_BASE)
  assertBaseAllowed(base, Boolean(options.allowHosted))
  const hosted = !isLocalBase(base)
  const voices = options.voices ?? ALL_VOICES
  const out = options.out ?? DEFAULT_OUT

  const { sets, warnings } = await loadPhotoSets(options.dir)
  for (const warning of warnings) log(`Warning: ${warning}`)

  const existing = await loadResults(out)
  if (existing && existing.base && existing.base !== base) {
    throw new UsageError(
      `"${out}" holds results for ${existing.base}, not ${base}. Use a different --out so the two runs stay apart.`,
    )
  }

  const data = existing ?? { version: 1, createdAt: new Date().toISOString(), base, hosted, results: [] }
  data.base = base
  data.hosted = hosted
  data.photosDir = path.resolve(options.dir)
  data.voices = [...new Set([...(Array.isArray(data.voices) ? data.voices : []), ...voices])]
  data.sets = data.sets && typeof data.sets === 'object' ? data.sets : {}
  for (const set of sets) {
    data.sets[set.name] = {
      note: set.note,
      fingerprint: set.fingerprint,
      photos: set.photos.map((photo) => ({ id: photo.id, file: photo.file })),
    }
  }

  const isDone = (set, voice) =>
    data.results.some(
      (entry) => entry.set === set.name && entry.voice === voice && entry.status === 'ok' && entry.fingerprint === set.fingerprint,
    )
  const pairs = sets.flatMap((set) => voices.map((voice) => ({ set, voice })))
  const todo = pairs.filter(({ set, voice }) => !isDone(set, voice))
  const neurons = todo.reduce((sum, { set }) => sum + estimateNeurons(set.photos.length, set.note.length), 0)

  for (const line of planLines({
    base, hosted, setCount: sets.length, voiceCount: voices.length, total: pairs.length, remaining: todo.length, neurons,
  })) {
    log(line)
  }

  const summary = { results: data.results, stopped: null, calls: 0, planned: todo.length, file: out, estimatedNeurons: neurons }
  if (options.dryRun || todo.length === 0) {
    if (todo.length === 0) log('Nothing to run. Everything is saved already.')
    return summary
  }

  const delayMs = options.delayMs ?? (hosted ? HOSTED_DELAY_MS : 0)
  const sleep = deps.sleep ?? defaultSleep
  const ctx = {
    base,
    cookies: new Map(),
    fetchImpl: deps.fetchImpl ?? fetch,
    sleep,
    now: deps.now ?? Date.now,
    signal: deps.signal,
    timeoutMs: options.timeoutMs ?? 180_000,
    pollIntervalMs: deps.pollIntervalMs ?? 1200,
    state: { legacy: false },
  }

  const record = async (entry) => {
    data.results = data.results.filter((item) => !(item.set === entry.set && item.voice === entry.voice))
    data.results.push(entry)
    summary.results = data.results
    data.stopped = null
    await saveResults(out, data)
  }
  const stop = async (stopped) => {
    data.stopped = { ...stopped, at: new Date().toISOString() }
    summary.stopped = data.stopped
    await saveResults(out, data)
  }

  await saveResults(out, data)
  let consecutiveErrors = 0

  for (const [index, { set, voice }] of todo.entries()) {
    if (ctx.signal?.aborted) {
      await stop({ reason: 'interrupted', message: 'Stopped by you.' })
      break
    }
    const label = `[${index + 1}/${todo.length}] ${set.name} / ${voice}`
    const body = buildComposeBody(set, voice)
    const startedAt = ctx.now()
    let outcome = null
    let waits = 0

    try {
      for (;;) {
        summary.calls += 1
        outcome = await composeOnce(ctx, body)
        if (outcome.type !== 'wait') break
        waits += 1
        if (waits > MAX_RATE_WAITS) {
          outcome = { type: 'stop', status: 429, code: outcome.code, message: 'Still rate limited after waiting several times.', resetsAt: null, retryAfterSeconds: outcome.seconds, usage: null }
          break
        }
        log(`${label}: per-minute limit, waiting ${Math.ceil(outcome.seconds) + 1} seconds`)
        await sleep((Math.ceil(outcome.seconds) + 1) * 1000, ctx.signal)
      }
    } catch (error) {
      if (ctx.signal?.aborted) {
        await stop({ reason: 'interrupted', message: 'Stopped by you.' })
        log(`${label}: stopped`)
        break
      }
      const message = error instanceof Error ? error.message : String(error)
      const cause = error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : ''
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      if (timedOut) {
        outcome = { type: 'error', code: 'timeout', message: `No answer within ${Math.round(ctx.timeoutMs / 1000)} seconds.` }
      } else {
        await stop({ reason: 'network', code: 'network', message: `Could not reach ${base}: ${message}${cause}` })
        log(`${label}: could not reach ${base}. Is it running?`)
        break
      }
    }

    const durationMs = ctx.now() - startedAt
    const common = {
      set: set.name,
      voice,
      fingerprint: set.fingerprint,
      finishedAt: new Date().toISOString(),
      durationMs,
    }

    if (outcome.type === 'ok') {
      consecutiveErrors = 0
      const diagnostics = outcome.draft?.diagnostics
      const aiWritten = !isNotAiWritten(diagnostics)
      await record({
        ...common,
        status: 'ok',
        route: outcome.route,
        httpStatus: outcome.httpStatus,
        aiWritten,
        backend: typeof diagnostics?.backend === 'string' ? diagnostics.backend : null,
        model: typeof diagnostics?.model === 'string' ? diagnostics.model : null,
        usage: outcome.usage,
        draft: outcome.draft,
      })
      log(`${label}: ok in ${(durationMs / 1000).toFixed(1)} s${aiWritten ? '' : ' (NOT written by the AI: fallback or template)'}`)
      if (delayMs > 0 && index < todo.length - 1) await sleep(delayMs, ctx.signal).catch(() => null)
      continue
    }

    if (outcome.type === 'stop') {
      await stop({
        reason: outcome.status === 503 ? 'unavailable' : 'limit',
        status: outcome.status,
        code: outcome.code,
        message: outcome.message,
        resetsAt: outcome.resetsAt ?? null,
        retryAfterSeconds: outcome.retryAfterSeconds ?? null,
        usage: outcome.usage ?? null,
      })
      log(`${label}: stopped (${outcome.status} ${outcome.code}). ${outcome.message}`)
      if (outcome.resetsAt) log(`More can run after ${outcome.resetsAt}.`)
      break
    }

    consecutiveErrors += 1
    await record({
      ...common,
      status: 'error',
      httpStatus: outcome.status ?? null,
      error: { code: outcome.code, message: outcome.message },
    })
    log(`${label}: failed (${outcome.code}). ${outcome.message}`)
    if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
      await stop({ reason: 'errors', code: outcome.code, message: `${MAX_CONSECUTIVE_ERRORS} calls in a row failed.` })
      log('Stopping: three calls in a row failed.')
      break
    }
  }

  const okCount = summary.results.filter((entry) => entry.status === 'ok').length
  log(`Saved ${okCount} written memoirs to ${out}`)
  if (summary.stopped) log('The run did not finish. Run the same command again to resume.')
  return summary
}

/* ---------------------------------------------------------------------- cli */

export async function main(argv, { log = console.log, errorLog = console.error } = {}) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    errorLog(error.message)
    errorLog(HELP)
    return 2
  }
  if (options.help || !options.dir) {
    log(HELP)
    return options.help ? 0 : 2
  }

  const controller = new AbortController()
  const onSigint = () => {
    log('Stopping after saving what is done. Run again to resume.')
    controller.abort(new Error('Interrupted'))
  }
  process.once('SIGINT', onSigint)

  try {
    const summary = await runEval(options, { log, signal: controller.signal })
    if (summary.stopped) return 3
    return 0
  } catch (error) {
    errorLog(error instanceof Error ? error.message : String(error))
    return error instanceof UsageError ? 2 : 1
  } finally {
    process.removeListener('SIGINT', onSigint)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
