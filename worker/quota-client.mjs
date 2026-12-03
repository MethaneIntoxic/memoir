import { callCost } from './neurons.mjs'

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
  let stub

  return async (operation, data) => {
    try {
      stub ??= env.AI_BUDGET.getByName('daily')
      const response = await stub.fetch(`https://budget.internal/${operation}`, {
        method: 'POST',
        ...(data ? { body: JSON.stringify(data) } : {}),
      })
      if (response.ok) return await response.json()
      await response.body?.cancel?.().catch?.(() => null)
      throw new Error('Quota unavailable')
    } catch (error) {
      stub = undefined
      throw error
    }
  }
}

export function readCookie(request) {
  return request.headers.get('cookie')?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1)
}

function parseIPv4(text) {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const octets = []
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null
    octets.push(Number(part))
  }
  return octets
}

function parseIPv6(text) {
  if (!/^[0-9a-f:.]+$/i.test(text)) return null
  const halves = text.split('::')
  if (halves.length > 2) return null

  const read = (part) => {
    if (part === '') return []
    const groups = []
    const pieces = part.split(':')
    for (const [index, piece] of pieces.entries()) {
      if (piece.includes('.')) {
        const octets = index === pieces.length - 1 ? parseIPv4(piece) : null
        if (!octets) return null
        groups.push(octets[0] * 256 + octets[1], octets[2] * 256 + octets[3])
      } else if (/^[0-9a-f]{1,4}$/i.test(piece)) {
        groups.push(Number.parseInt(piece, 16))
      } else {
        return null
      }
    }
    return groups
  }

  const head = read(halves[0])
  const tail = halves.length === 2 ? read(halves[1]) : []
  if (!head || !tail) return null
  if (halves.length === 1) return head.length === 8 ? head : null
  const missing = 8 - head.length - tail.length
  return missing >= 1 ? [...head, ...Array(missing).fill(0), ...tail] : null
}

// One network, as the limits see it: an IPv4 address, or an IPv6 /64 (the block one home or phone
// is handed, so rotating inside it gains nothing). IPv4-mapped IPv6 is the IPv4 address. Anything
// missing or malformed shares one bucket rather than getting a fresh one.
export function canonicalNetwork(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  const octets = parseIPv4(text)
  if (octets) return `v4:${octets.join('.')}`
  const groups = parseIPv6(text)
  if (!groups) return 'unknown'
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `v4:${[groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.')}`
  }
  return `v6:${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}`
}

// The person and network hashes use the day's salt, so they cannot be linked across days. The
// cookie only carries a random id signed with a long-lived key; the id itself is never stored.
// `valid` is false when the request had no usable cookie; `cookieHeader` is then the one to set.
export async function identify(quota, request, cookie) {
  const { day, salt, cookieKey } = await quota('keys')
  const [cookieSigner, dailyKey] = await Promise.all([importKey(cookieKey), importKey(salt)])
  const network = await sign(dailyKey, `network:${canonicalNetwork(request.headers.get('cf-connecting-ip'))}`)

  const match = COOKIE_VALUE.exec(cookie ?? '')
  if (match) {
    const [, id, tag] = match
    const signature = Uint8Array.from(tag.match(/../g), (byte) => Number.parseInt(byte, 16))
    if (await crypto.subtle.verify('HMAC', cookieSigner, signature, encoder.encode(id))) {
      return { identity: { day, person: await sign(dailyKey, `person:${id}`), network }, valid: true, cookie }
    }
  }

  const id = crypto.randomUUID()
  const value = `${id}.${await sign(cookieSigner, id)}`
  return {
    identity: { day, person: await sign(dailyKey, `person:${id}`), network },
    valid: false,
    cookie: value,
    cookieHeader: `${COOKIE_NAME}=${value}; Path=/api; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
  }
}

// A stage was refused after it was asked for: the site budget ran out, or the hold ended.
export class StageRefused extends Error {
  constructor(code) {
    super(`Writing stage refused: ${code}`)
    this.code = code
  }
}

// Wraps the AI binding for one writing hold. The hold already covers the first stage. Each call adds
// its real cost (or its own estimate when usage is unusable) to the open stage; `nextStage` closes
// that stage at its real cost and asks the counter for the next one, which can be refused.
export function trackAi(ai, { signal, expiresAt, photoCount, advance }) {
  let stageIndex = 0
  let stageCost = 0
  let unusedNext = false

  function account(model, stage, usage) {
    stageCost += callCost(model, stage, photoCount, usage)
  }

  function assertRunning() {
    signal.throwIfAborted()
    if (Date.now() >= expiresAt) throw new Error('Writing reservation ended')
  }

  return {
    async run(model, stage, options) {
      assertRunning()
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
    async nextStage(estimate) {
      assertRunning()
      // If neither reply arrives, finishing can still settle this stage or refund the unused next one.
      unusedNext = true
      const result = await advance(stageIndex, Math.ceil(stageCost), estimate)
      if (result.code) throw new StageRefused(result.code)
      if (result.ok !== true) throw new Error('Quota unavailable')
      stageIndex += 1
      stageCost = 0
      unusedNext = false
    },
    accounting() {
      return { stage: stageIndex, cost: Math.ceil(stageCost), unusedNext }
    },
  }
}
