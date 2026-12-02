export const SCOUT_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct'
export const GEMMA_MODEL = '@cf/google/gemma-4-26b-a4b-it'

const TOKEN_RATES = {
  [SCOUT_MODEL]: [24_545, 77_273],
  [GEMMA_MODEL]: [9_091, 27_273],
}
const COOKIE_NAME = '__Secure-memoir-id'
const COOKIE_VALUE = /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.([0-9a-f]{64})$/
const encoder = new TextEncoder()

async function importKey(secret) {
  return crypto.subtle.importKey(
    'raw', Uint8Array.from(atob(secret), (char) => char.charCodeAt(0)),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  )
}

async function sign(key, value) {
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(value))
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function quotaClient(env) {
  const stub = env.AI_BUDGET.getByName('daily')

  return async (operation, data) => {
    const response = await stub.fetch(`https://budget.internal/${operation}`, {
      method: 'POST',
      ...(data ? { body: JSON.stringify(data) } : {}),
    })
    if (!response.ok) throw new Error('Quota unavailable')
    return response.json()
  }
}

export function readCookie(request) {
  return request.headers.get('cookie')?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1)
}

export async function identify(quota, request, cookie) {
  const { day, salt, cookieKey } = await quota('keys')
  const [personKey, networkKey] = await Promise.all([importKey(cookieKey), importKey(salt)])
  const ip = request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
  const network = await sign(networkKey, ip)
  const match = COOKIE_VALUE.exec(cookie ?? '')
  if (match) {
    const [, person, tag] = match
    const signature = Uint8Array.from(tag.match(/../g), (byte) => Number.parseInt(byte, 16))
    if (await crypto.subtle.verify('HMAC', personKey, signature, encoder.encode(person))) {
      return { identity: { day, person, network }, cookie }
    }
  }

  const person = crypto.randomUUID()
  const value = `${person}.${await sign(personKey, person)}`
  return {
    identity: { day, person, network },
    cookie: value,
    cookieHeader: `${COOKIE_NAME}=${value}; Path=/api; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
  }
}

function neuronCost(model, input, output) {
  const [inputRate, outputRate] = TOKEN_RATES[model]
  return (input * inputRate + output * outputRate) / 1_000_000
}

export function estimateCall(model, stage, photoCount) {
  // Allow for image tokens, the longest accepted note and photo descriptions, and both story models.
  if (stage === 'vision') return neuronCost(model, 6144, 90)
  if (stage === 'rewrite') return neuronCost(model, 1024, 180)
  return neuronCost(model, 2048 + photoCount * 384, 1400)
}

export function estimateRequest(kind, photoCount) {
  if (kind === 'rewrite') return Math.ceil(estimateCall(SCOUT_MODEL, 'rewrite', 0))
  return Math.ceil(
    photoCount * estimateCall(SCOUT_MODEL, 'vision', photoCount)
    + estimateCall(SCOUT_MODEL, 'story', photoCount)
    + estimateCall(GEMMA_MODEL, 'story', photoCount),
  )
}

function costFromUsage(model, usage) {
  const input = usage?.prompt_tokens
  const output = usage?.completion_tokens
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0) return null
  return neuronCost(model, input, output)
}

export function trackAi(ai, { signal, expiresAt, resetsAt, estimate, photoCount }) {
  const deadline = Math.min(expiresAt, Date.parse(resetsAt))
  let total = 0
  let missingUsage = false

  function account(model, stage, usage) {
    const cost = costFromUsage(model, usage)
    missingUsage ||= cost === null
    total += cost ?? estimateCall(model, stage, photoCount)
  }

  return {
    async run(model, stage, options) {
      signal.throwIfAborted()
      if (Date.now() >= deadline) throw new Error('Writing reservation ended')
      let result
      try {
        result = await ai.run(model, options)
      } catch (error) {
        account(model, stage, error?.usage)
        throw error
      }
      account(model, stage, result?.usage)
      return result
    },
    cost() {
      return Math.ceil(missingUsage ? Math.max(estimate, total) : total)
    },
  }
}
