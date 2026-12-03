import { GEMMA_MODEL, SCOUT_MODEL, firstStageEstimate, requestEstimate, stageEstimate } from './neurons.mjs'
import { StageRefused, identify, quotaClient, readCookie, trackAi } from './quota-client.mjs'

export { AiBudget } from './ai-budget.mjs'

const MAX_BODY_BYTES = 10 * 1024 * 1024
const MAX_CLIENT_ASSETS = 10
const MAX_VISION_ASSETS = 10
const MAX_NOTES_LENGTH = 400
const MAX_MUSIC_CUE_LENGTH = 120
const MAX_REWRITE_TEXT_LENGTH = 500
const MAX_DATA_URL_LENGTH = Math.round(2.5 * 1024 * 1024)
const TONES = new Set(['romantic', 'playful', 'diary', 'editorial'])

// Defense-in-depth per-isolate sliding window fallback (used alongside Cloudflare native rate limit bindings)
const LOCAL_RATE_BUCKETS = new Map()
const MAX_LOCAL_TRACKED_KEYS = 2000
const RATE_LIMIT_SPECS = {
  compose: { limit: 4, windowMs: 60_000 },
  rewrite: { limit: 12, windowMs: 60_000 },
  global: { limit: 30, windowMs: 60_000 },
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  })
}

function isAllowedOrigin(origin, url) {
  if (!origin) return true
  if (origin === url.origin) return true
  try {
    const parsed = new URL(origin)
    return parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  } catch {
    return false
  }
}

function verifyApiRequestOrigin(request, url) {
  const secFetchSite = request.headers.get('sec-fetch-site')?.toLowerCase()
  if (secFetchSite === 'cross-site') {
    return jsonResponse(
      { error: { code: 'forbidden-origin', message: 'Cross-site requests to this endpoint are not allowed.' } },
      403,
    )
  }

  const origin = request.headers.get('origin')
  if (origin && !isAllowedOrigin(origin, url)) {
    return jsonResponse(
      { error: { code: 'forbidden-origin', message: 'Requests must originate from Memoir.' } },
      403,
    )
  }

  return null
}

function checkLocalSlidingWindow(bucketKey, limit, windowMs) {
  const now = Date.now()
  const cutoff = now - windowMs

  if (LOCAL_RATE_BUCKETS.size > MAX_LOCAL_TRACKED_KEYS) {
    for (const [key, timestamps] of LOCAL_RATE_BUCKETS.entries()) {
      const fresh = timestamps.filter((ts) => ts > cutoff)
      if (fresh.length === 0) {
        LOCAL_RATE_BUCKETS.delete(key)
      } else {
        LOCAL_RATE_BUCKETS.set(key, fresh)
      }
    }
    if (LOCAL_RATE_BUCKETS.size > MAX_LOCAL_TRACKED_KEYS) {
      LOCAL_RATE_BUCKETS.clear()
    }
  }

  const existing = (LOCAL_RATE_BUCKETS.get(bucketKey) || []).filter((ts) => ts > cutoff)
  if (existing.length >= limit) {
    LOCAL_RATE_BUCKETS.set(bucketKey, existing)
    return false
  }

  existing.push(now)
  LOCAL_RATE_BUCKETS.set(bucketKey, existing)
  return true
}

async function rateLimitRetryAfter(network, env, kind) {
  const spec = RATE_LIMIT_SPECS[kind] || RATE_LIMIT_SPECS.compose
  const binding = kind === 'rewrite' ? env.REWRITE_LIMITER : env.COMPOSE_LIMITER
  const key = `${kind}:${network}`

  // 1. Per-IP edge rate limit (native Cloudflare binding + isolate fallback)
  let ipAllowed
  if (binding && typeof binding.limit === 'function') {
    try {
      const outcome = await binding.limit({ key })
      ipAllowed = outcome?.success !== false
    } catch {
      ipAllowed = checkLocalSlidingWindow(key, spec.limit, spec.windowMs)
    }
  } else {
    ipAllowed = checkLocalSlidingWindow(key, spec.limit, spec.windowMs)
  }

  if (!ipAllowed) return 60

  // 2. Global per-PoP burst circuit breaker (mitigates distributed botnet floods)
  let globalAllowed
  if (env.GLOBAL_AI_LIMITER && typeof env.GLOBAL_AI_LIMITER.limit === 'function') {
    try {
      const outcome = await env.GLOBAL_AI_LIMITER.limit({ key: 'global-ai-burst' })
      globalAllowed = outcome?.success !== false
    } catch {
      globalAllowed = checkLocalSlidingWindow('global-ai-burst', RATE_LIMIT_SPECS.global.limit, RATE_LIMIT_SPECS.global.windowMs)
    }
  } else {
    globalAllowed = checkLocalSlidingWindow('global-ai-burst', RATE_LIMIT_SPECS.global.limit, RATE_LIMIT_SPECS.global.windowMs)
  }

  return globalAllowed ? null : 30
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
}

function normalizeTone(value) {
  const tone = cleanText(value, 32).toLowerCase()
  return TONES.has(tone) ? tone : 'romantic'
}

function sanitizeDataUrl(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_DATA_URL_LENGTH) return ''
  const match = trimmed.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i)
  if (!match) return ''
  const encoded = match[2].replace(/\s+/g, '')
  const unpadded = encoded.replace(/={1,2}$/, '')
  if (!unpadded || unpadded.includes('=') || unpadded.length % 4 === 1) return ''
  if (encoded !== unpadded && encoded.length % 4 !== 0) return ''
  return `data:${match[1].toLowerCase()};base64,${encoded}`
}

function sanitizeAssets(input) {
  if (!Array.isArray(input)) return { assets: [], inputWarnings: [] }
  const inputWarnings = []
  if (input.length > MAX_CLIENT_ASSETS) {
    inputWarnings.push(`only-first-${MAX_CLIENT_ASSETS}-assets-used`)
  }
  const assets = input
    .slice(0, MAX_CLIENT_ASSETS)
    .map((asset, index) => {
      if (!asset || typeof asset !== 'object' || Array.isArray(asset)) return null
      const id = cleanText(String(asset.id || `asset-${index + 1}`), 80) || `asset-${index + 1}`
      const dataUrl = sanitizeDataUrl(asset.dataUrl)
      if (!dataUrl) return null
      return { id, dataUrl }
    })
    .filter(Boolean)

  if (assets.length < Math.min(input.length, MAX_CLIENT_ASSETS)) {
    inputWarnings.push('invalid-assets-dropped')
  }
  if (assets.length > MAX_VISION_ASSETS) {
    inputWarnings.push(`only-first-${MAX_VISION_ASSETS}-assets-live-analyzed`)
  }
  return { assets, inputWarnings }
}

function extractModelText(result) {
  if (!result) return ''
  if (typeof result === 'string') return result
  if (typeof result.response === 'string') return result.response
  const choiceContent = result.choices?.[0]?.message?.content
  if (typeof choiceContent === 'string') return choiceContent
  if (Array.isArray(choiceContent)) {
    return choiceContent
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('\n')
  }
  return ''
}

function parseJsonObjectFromText(raw) {
  const text = String(raw || '').trim()
  if (!text) return null

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = [text]
  if (fenced?.[1]) candidates.unshift(fenced[1].trim())

  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1))
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed
      }
    } catch {
      // Try next candidate
    }
  }
  return null
}

async function analyzePhotosWithVision(ai, assets) {
  const visionAssets = assets.slice(0, MAX_VISION_ASSETS)
  const settled = await Promise.allSettled(
    visionAssets.map(async (asset, idx) => {
      const response = await ai.run(SCOUT_MODEL, 'vision', {
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Describe concretely in 1-2 plain factual sentences (max 38 words): what exact subjects, objects, food, people, or action are in this photo, the setting/place, and the lighting or time-of-day cues. Be literal and specific. No poetic metaphors, no guessed names or cities.',
              },
              { type: 'image_url', image_url: { url: asset.dataUrl } },
            ],
          },
        ],
        max_tokens: 90,
        temperature: 0.15,
      })
      const caption = cleanText(extractModelText(response), 260)
      return { index: idx + 1, assetId: asset.id, visual: caption }
    }),
  )

  return settled
    .filter((entry) => entry.status === 'fulfilled' && entry.value.visual)
    .map((entry) => entry.value)
}

const TONE_VOICE_GUIDES = {
  romantic:
    'Warm, affectionate, and personal—like someone writing fondly in a keepsake scrapbook about a favorite outing. Concrete and sweet, never cheesy or melodramatic.',
  playful:
    'Casual, witty, and light—like captions you write under photos for your best friend, noticing funny little details and detours.',
  diary:
    'Honest, conversational first-person notebook entries—plain, grounded personal thoughts about how the day actually felt.',
  editorial:
    'Clean, sharp, observant photo-journal notes—concise sentences focused on real details, pacing, and place without fluff.',
}

function buildStoryMessages(payload, visualNotes) {
  const visualMap = new Map(visualNotes.map((entry) => [entry.assetId, entry.visual]))
  const frameList = payload.assets
    .map((asset, idx) => {
      const visual = visualMap.get(asset.id)
      return `Photo ${idx + 1} (assetId: "${asset.id}"): ${visual || 'Candid photo from the same outing.'}`
    })
    .join('\n')

  const toneGuide = TONE_VOICE_GUIDES[payload.tone] || TONE_VOICE_GUIDES.romantic

  const systemPrompt = [
    'You write grounded, natural scrapbook captions for a photo sequence from a real day out.',
    'Imagine a real person pasting these exact photos in order into a physical scrapbook and writing a short caption + 1-2 casual sentences under each one.',
    '',
    'HARD RULES:',
    '1. CONCRETE & SPECIFIC: Every caption and body MUST reference concrete things actually visible in that specific photo (the exact food, drinks, street, view, table, lighting, outfit, room, or activity seen in the photo notes).',
    '2. COHERENT STORYLINE ACROSS PHOTOS: Connect Photo 1 -> Photo 2 -> ... -> Photo N into one natural timeline of the day (starting out, moving to the next spot, reacting to what happened, winding down). Earlier and later captions should naturally connect to each other.',
    '3. HONOR THE AUTHOR NOTE (CRITICAL): If the user wrote a personal note about the day, treat it as the backbone of the story. Weave their actual details—places, names, inside jokes, moods, or events they mentioned—directly into the title, summary, quote, and relevant photo captions/bodies. Never ignore what the user wrote.',
    '4. SOUND LIKE A REAL HUMAN, NOT ABSTRACT AI POETRY: Use simple, everyday spoken English. NEVER use abstract/melodramatic AI clichés like "whispers", "tapestry", "symphony", "echoes", "serendipitous", "timeless", "fleeting", "ethereal", "sanctuary", "haven", "hearts beat as one", "canvas of memories", or "in the quietest moments".',
    '5. NO ROBOTIC DESCRIPTIONS EITHER: Do not start with "This photo shows..." or "An image of...". Write in first-person ("we" or "I") as a lived moment.',
    '6. STAY FACTUAL: Do not invent names, cities, or events that are not in the photo notes or user note.',
    '',
    'GOOD EXAMPLE STYLE (for reference on voice—do not copy these topics):',
    '- Photo 1 (two iced coffees on a cafe table): caption "Started the afternoon with way too much caffeine", body "Met up at the cafe first before we even had a plan—those iced coffees basically carried the whole walk."',
    '- Photo 2 (sunny side street with small storefronts): caption "Took a detour down this side street", body "Still had our drinks in hand when we wandered off the main road and ended up peeking into every little shop."',
    '- Photo 3 (steaming bowls on a dinner table): caption "Finally caved and ordered way too much food", body "After walking for an hour we were starving, and honestly dinner alone made the whole detour worth it."',
    '',
    'Respond ONLY with valid JSON matching this exact schema:',
    '{',
    '  "title": "short natural scrapbook title (2-5 everyday words, not dramatic poetry)",',
    '  "summary": "1 plain, warm sentence summarizing the actual outing across all photos",',
    '  "quote": "1 natural, grounded closing thought someone would actually write on the cover",',
    '  "sections": [',
    '    { "id": "section-1", "assetId": "<exact assetId>", "caption": "natural 4-10 word scrapbook caption tied to this photo", "body": "1-2 casual, concrete sentences continuing the story from the previous photo" }',
    '  ]',
    '}',
  ].join('\n')

  const userPrompt = [
    `Tone: ${payload.tone} — ${toneGuide}`,
    payload.notes
      ? `AUTHOR'S PERSONAL NOTE (MUST BE WOVEN INTO THE TITLE, SUMMARY, AND CAPTIONS): "${payload.notes}"`
      : 'Author personal note: (none—build the storyline directly from what happens across the photos)',
    payload.musicCue ? `Song/soundtrack picked by user: ${payload.musicCue}` : '',
    `Number of photos (MUST return exactly ${payload.assets.length} sections in this exact order with matching assetId): ${payload.assets.length}`,
    '',
    'What is actually in each photo in order:',
    frameList,
  ]
    .filter(Boolean)
    .join('\n')

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ]
}

function normalizeModelDraft(rawObject, payload, modelName, visionCount) {
  if (!rawObject || !Array.isArray(rawObject.sections)) return null
  const title = cleanText(rawObject.title, 90)
  const summary = cleanText(rawObject.summary, 240)
  const quote = cleanText(rawObject.quote, 200)
  if (!title || !summary || !quote) return null

  const byAssetId = new Map(
    rawObject.sections
      .filter((section) => section && typeof section === 'object')
      .map((section) => [String(section.assetId || ''), section]),
  )

  const sections = payload.assets.map((asset, index) => {
    const matched = byAssetId.get(asset.id) || rawObject.sections[index]
    const caption = cleanText(matched?.caption, 140)
    const body = cleanText(matched?.body, 360)
    if (!caption || !body) return null
    return {
      id: `section-${index + 1}`,
      assetId: asset.id,
      caption,
      body,
    }
  })

  if (sections.some((section) => section === null)) return null

  return {
    title,
    summary,
    quote,
    sections,
    diagnostics: {
      backend: 'cloudflare-workers-ai',
      runtime: 'cloudflare-workers-ai',
      model: visionCount > 0 ? `${modelName} (vision:${visionCount})` : modelName,
      reason: 'live-cloudflare-workers-ai',
      stage: 'finalize',
      generatedAt: new Date().toISOString(),
      available: true,
      modelInstalled: true,
      assetCount: payload.assets.length,
      ...(payload.inputWarnings.length ? { inputWarnings: payload.inputWarnings } : {}),
    },
  }
}

async function generateComposeDraft(ai, payload) {
  const visualNotes = await analyzePhotosWithVision(ai, payload.assets)
  const messages = buildStoryMessages(payload, visualNotes)

  for (const model of [SCOUT_MODEL, GEMMA_MODEL]) {
    // Each story call is its own stage: the counter closes the last one and checks the site budget
    // first. A refusal or counter failure stops the memoir; it is not a reason to try the next model.
    await ai.nextStage(stageEstimate('story', model, payload.assets.length))
    try {
      const response = await ai.run(model, 'story', {
        messages,
        max_tokens: 1400,
        temperature: 0.55,
        ...(model === SCOUT_MODEL ? { response_format: { type: 'json_object' } } : {}),
      })
      const parsed = parseJsonObjectFromText(extractModelText(response))
      const normalized = normalizeModelDraft(parsed, payload, model.split('/').pop(), visualNotes.length)
      if (normalized) return normalized
    } catch {
      // Try the second model if the first one fails.
    }
  }

  return null
}

async function handleRewrite(ai, tone, text) {
  const response = await ai.run(SCOUT_MODEL, 'rewrite', {
    messages: [
      {
        role: 'system',
        content:
          'You polish short scrapbook captions so they sound like a real person writing naturally under a photo in a scrapbook. Keep the exact concrete details and meaning, avoid cheesy/abstract poetry clichés (no whispers/tapestry/echoes/serendipitous), match the requested tone, and reply ONLY with the rewritten text.',
      },
      {
        role: 'user',
        content: `Tone: ${tone}\nPassage: ${text}`,
      },
    ],
    max_tokens: 180,
    temperature: 0.65,
  })
  const rewritten = cleanText(extractModelText(response).replace(/^["“]|["”]$/g, ''), MAX_REWRITE_TEXT_LENGTH)
  return rewritten ? { text: rewritten, backend: 'cloudflare-workers-ai' } : null
}

async function readBoundedJson(request) {
  const contentType = request.headers.get('content-type')?.toLowerCase() || ''
  if (!contentType.includes('application/json')) {
    return {
      error: jsonResponse(
        { error: { code: 'unsupported-media-type', message: 'Content-Type must be application/json.' } },
        415,
      ),
    }
  }

  const lengthHeader = Number(request.headers.get('content-length') || 0)
  if (Number.isFinite(lengthHeader) && lengthHeader > MAX_BODY_BYTES) {
    return {
      error: jsonResponse(
        { error: { code: 'payload-too-large', message: 'Selected photos exceed the 10 MB upload limit.' } },
        413,
      ),
    }
  }

  if (!request.body) {
    return {
      error: jsonResponse(
        { error: { code: 'invalid-json', message: 'Request body is required.' } },
        400,
      ),
    }
  }

  const reader = request.body.getReader()
  const chunks = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      totalBytes += value.byteLength
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => null)
        return {
          error: jsonResponse(
            { error: { code: 'payload-too-large', message: 'Selected photos exceed the 10 MB upload limit.' } },
            413,
          ),
        }
      }
      chunks.push(value)
    }
  } catch {
    return {
      error: jsonResponse(
        { error: { code: 'invalid-request', message: 'Could not read request body.' } },
        400,
      ),
    }
  }

  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  try {
    const text = new TextDecoder('utf-8').decode(merged)
    const body = JSON.parse(text)
    return { body }
  } catch {
    return {
      error: jsonResponse(
        { error: { code: 'invalid-json', message: 'Request body must be valid JSON.' } },
        400,
      ),
    }
  }
}

function writerUnavailable(headers = {}, usage) {
  return jsonResponse({
    error: { code: 'writer-unavailable', message: 'Writing is unavailable right now.' },
    ...(usage ? { usage } : {}),
  }, 503, headers)
}

function needsCookie(headers) {
  return jsonResponse(
    { error: { code: 'needs-cookie', message: 'Try again to continue.' } },
    428,
    headers,
  )
}

// Looks the browser up and, when it has no valid cookie, mints one. Reading the cookie first keeps a
// first visit from doing any work: only a browser that already holds a signed cookie can write.
async function openSession(request, env) {
  try {
    const quota = quotaClient(env)
    return { quota, person: await identify(quota, request, readCookie(request)) }
  } catch {
    return { error: writerUnavailable() }
  }
}

// Runs a counter step for the browser's identity. If UTC midnight passed since the identity was made,
// the step returns null and is run again with the new day's identity.
async function withIdentity(quota, request, person, operation) {
  let current = person
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const result = await operation(current.identity)
    if (result !== null) return { person: current, result }
    current = await identify(quota, request, current.cookie)
  }
  throw new Error('Quota day changed')
}

// Handoffs and finishes are replayable, so one lost response can be retried safely.
async function retried(operation) {
  try {
    return await operation()
  } catch {
    return operation()
  }
}

// After UTC midnight, the reservation's identity belongs to yesterday, so start from identify
// and retry each read once, matching settle and release. Returns null if the lookup still fails.
async function freshUsage(quota, request, cookie) {
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const fresh = await retried(() => identify(quota, request, cookie))
      if (!fresh.valid) return null
      const usage = await retried(() => quota('usage', { identity: fresh.identity }))
      if (usage !== null) return usage
    }
  } catch {
    // A settled write or site-limit refusal can still be answered without usage.
  }
  return null
}

async function writeWithQuota(request, env, ctx, { quota, person: opened }, kind, photoCount, write) {
  const id = crypto.randomUUID()
  let reservationIdentity
  let cancelled
  const cancel = () => {
    if (reservationIdentity) {
      cancelled ??= retried(() => quota('release', { identity: reservationIdentity, id })).catch(() => null)
    }
  }
  request.signal.addEventListener('abort', cancel, { once: true })

  const work = (async () => {
    const reserved = await withIdentity(quota, request, opened, async (identity) => {
      request.signal.throwIfAborted()
      const retryAfterSeconds = await rateLimitRetryAfter(identity.network, env, kind)
      if (retryAfterSeconds) {
        const usage = await quota('usage', { identity }).catch(() => null)
        return { code: 'rate-limited', retryAfterSeconds, usage }
      }
      request.signal.throwIfAborted()
      try {
        const result = await quota('reserve', {
          identity,
          id,
          kind,
          estimate: firstStageEstimate(kind, photoCount),
          admit: requestEstimate(kind, photoCount),
        })
        if (result !== null && !result?.code && (result?.id !== id || !Number.isFinite(result.expiresAt))) {
          throw new Error('Quota unavailable')
        }
        return result
      } catch (error) {
        // The reservation may have committed even if its reply was lost.
        await retried(() => quota('release', { identity, id, accounting: { stage: 0, cost: 0 } })).catch(() => null)
        throw error
      }
    })
    const { identity } = reserved.person
    const reservation = reserved.result
    if (reservation.code === 'rate-limited') {
      const { retryAfterSeconds, usage } = reservation
      return jsonResponse({
        error: { code: 'rate-limited', message: 'Too many requests. Try again in a minute.' },
        retryAfterSeconds,
        ...(usage ? { usage } : {}),
      }, 429, { 'Retry-After': String(retryAfterSeconds) })
    }
    if (reservation.code) return limitResponse(reservation.code, reservation.usage)
    reservationIdentity = identity
    let stageRefusal = null
    const ai = trackAi(env.AI, {
      signal: request.signal,
      expiresAt: reservation.expiresAt,
      photoCount,
      advance: async (stage, cost, next) => {
        stageRefusal = null
        const result = await retried(() => quota('advance', { id, stage, cost, next }))
        if (result?.code) stageRefusal = result
        return result
      },
    })

    let draft = null
    let refusal = null
    try {
      if (!request.signal.aborted && typeof env.AI?.run === 'function') draft = await write(ai)
    } catch (error) {
      if (error instanceof StageRefused) {
        refusal = {
          code: error.code,
          resetsAt: stageRefusal?.code === error.code ? stageRefusal.resetsAt : undefined,
        }
      }
    }
    const accounting = ai.accounting()

    if (request.signal.aborted) {
      await cancelled
      await retried(() => quota('release', { identity, id, accounting })).catch(() => null)
      return writerUnavailable()
    }

    const success = Boolean(draft)
    const finished = await retried(() => quota(success ? 'settle' : 'release', { identity, id, accounting }))
    const usage = finished.usage ?? await freshUsage(quota, request, reserved.person.cookie)
    if (success && finished.accepted) return jsonResponse({ ...draft, ...(usage ? { usage } : {}) }, 200)
    if (refusal?.code === 'site-limit') return limitResponse(refusal.code, usage, refusal.resetsAt)
    return writerUnavailable({}, usage)
  })().catch(() => writerUnavailable()).finally(async () => {
    request.signal.removeEventListener('abort', cancel)
    await cancelled
  })

  // Keep the reservation reply and any release alive even if the client disconnects first.
  ctx?.waitUntil(work)
  return work
}

function limitResponse(code, usage, resetsAt = usage?.resetsAt) {
  const message = code === 'site-limit' ? 'Memoir is out of writing for today.' : 'None left today.'
  return jsonResponse({
    error: { code, message },
    ...(resetsAt ? { resetsAt } : {}),
    ...(usage ? { usage } : {}),
  }, 429)
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)

    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request)
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
        },
      })
    }

    if (url.pathname === '/api/health' && request.method === 'GET') {
      const aiAvailable = Boolean(env.AI)
      return jsonResponse({
        ok: true,
        available: aiAvailable,
        modelInstalled: aiAvailable,
        runtime: 'cloudflare-workers-ai',
        model: 'llama-4-scout-17b-vision',
        phase: aiAvailable ? 'ready' : 'unavailable',
        storage: 'none',
        limits: {
          maxClientAssets: MAX_CLIENT_ASSETS,
          maxVisionAssets: MAX_VISION_ASSETS,
          recommendedImageLongestSide: 960,
          composePerMinutePerIp: RATE_LIMIT_SPECS.compose.limit,
          rewritePerMinutePerIp: RATE_LIMIT_SPECS.rewrite.limit,
        },
      })
    }

    if (url.pathname === '/api/usage' && request.method === 'GET') {
      const originError = verifyApiRequestOrigin(request, url)
      if (originError) return originError
      const session = await openSession(request, env)
      if (session.error) return session.error
      try {
        const { result } = await withIdentity(
          session.quota, request, session.person, (identity) => session.quota('usage', { identity }),
        )
        const { cookieHeader } = session.person
        return jsonResponse(result, 200, cookieHeader ? { 'Set-Cookie': cookieHeader } : {})
      } catch {
        return writerUnavailable()
      }
    }

    if ((url.pathname === '/api/generation-jobs' || url.pathname === '/api/generate') && request.method === 'POST') {
      const originError = verifyApiRequestOrigin(request, url)
      if (originError) return originError

      // No valid cookie, no work: the browser gets one and asks again.
      const session = await openSession(request, env)
      if (session.error) return session.error
      if (!session.person.valid) return needsCookie({ 'Set-Cookie': session.person.cookieHeader })

      const startedAt = Date.now()
      const { body, error } = await readBoundedJson(request)
      if (error) return error
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return jsonResponse({ error: { code: 'invalid-request', message: 'Body must be a JSON object.' } }, 400)
      }

      const mode = cleanText(body.mode, 32)
      const tone = normalizeTone(body.tone)

      if (mode === 'rewrite-block') {
        if (url.pathname === '/api/generation-jobs') {
          return jsonResponse({ error: { code: 'invalid-request', message: 'Generation jobs only support compose requests.' } }, 400)
        }
        const text = cleanText(body.text, MAX_REWRITE_TEXT_LENGTH)
        if (!text) {
          return jsonResponse({ error: { code: 'invalid-request', message: 'Rewrite text is required.' } }, 400)
        }
        return writeWithQuota(request, env, ctx, session, 'rewrite', 0, (ai) => handleRewrite(ai, tone, text))
      }

      const { assets, inputWarnings } = sanitizeAssets(body.assets)
      if (!assets.length) {
        return jsonResponse({ error: { code: 'invalid-request', message: 'At least one valid image asset is required.' } }, 400)
      }

      const composePayload = {
        tone,
        notes: cleanText(body.notes, MAX_NOTES_LENGTH),
        musicCue: cleanText(body.musicCue, MAX_MUSIC_CUE_LENGTH),
        assets,
        inputWarnings,
      }

      return writeWithQuota(request, env, ctx, session, 'compose', assets.length, async (ai) => {
        const draft = await generateComposeDraft(ai, composePayload)
        if (!draft) return null
        console.log(JSON.stringify({
          event: 'memoir_generate',
          route: url.pathname,
          backend: draft.diagnostics.backend,
          model: draft.diagnostics.model,
          assetCount: assets.length,
          durationMs: Date.now() - startedAt,
        }))

        if (url.pathname !== '/api/generation-jobs') return draft
        return {
          jobId: crypto.randomUUID(),
          status: 'completed',
          stage: 'completed',
          progressPct: 100,
          result: draft,
        }
      })
    }

    if (url.pathname.startsWith('/api/generation-jobs/') && url.pathname.endsWith('/cancel') && request.method === 'POST') {
      return jsonResponse({ ok: true, status: 'cancelled' })
    }

    return jsonResponse({ error: { code: 'not-found', message: 'API route not found.' } }, 404)
  },
}
