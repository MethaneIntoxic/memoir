import { requestEstimate } from './neurons.mjs'

const DAY_MS = 86_400_000
const HOLD_MS = 5 * 60_000
const MEMOIR_PHOTOS = 3

// A writing hold is open until it settles (the turn counts) or is released (the turn is given back).
// The first outcome wins; repeating a finish with the same id returns it.
export const OPEN = 0
export const SETTLED = 1
export const RELEASED = 2

function readLimit(value, fallback) {
  if (value === undefined) return fallback
  const limit = Number(value)
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(limit * 4)) {
    throw new Error('Invalid quota limit')
  }
  return limit
}

export function budgetLimits(env) {
  return {
    compose: readLimit(env.PERSON_DAILY_MEMOIRS, 3),
    rewrite: readLimit(env.PERSON_DAILY_REWRITES, 20),
    neurons: readLimit(env.SITE_DAILY_NEURONS, 9000),
  }
}

function neuronAmount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function positiveNeurons(value) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid neuron estimate')
  return value
}

export function createBudget(store, { limits, now, randomId, randomSecret }) {
  const transact = (operation) => store.atomic(() => {
    const time = now()
    const day = Math.floor(time / DAY_MS) * DAY_MS
    return operation(day, time)
  })

  function ensureDay(day, time) {
    let salt = store.salt(day)
    if (!salt) {
      store.prune(day, time)
      salt = randomSecret()
      store.openDay(day, salt)
    }
    return salt
  }

  function usageFor(identity, day, time) {
    if (identity.day !== day) return null
    const counts = store.counts(day, time, identity.person, identity.network)
    function quota(kind) {
      const limit = limits[kind]
      const { used, person, network } = counts[kind]
      return {
        limit,
        used,
        remaining: Math.max(0, Math.min(limit - person, 4 * limit - network)),
      }
    }
    const spent = store.neurons(day)
    return {
      memoirs: quota('compose'),
      rewrites: quota('rewrite'),
      resetsAt: new Date(day + DAY_MS).toISOString(),
      // A memoir of three photos, or a rewrite, could still be reserved.
      siteOpen: spent + requestEstimate('compose', MEMOIR_PHOTOS) <= limits.neurons,
      rewriteOpen: spent + requestEstimate('rewrite', 0) <= limits.neurons,
    }
  }

  // Replace what a stage held with what it really cost, on the day the stage was reserved against.
  // With no usable cost the estimate stays. Only the first report counts.
  function reconcile(id, hold, cost) {
    const amount = neuronAmount(cost)
    if (hold.outstanding > 0 && amount !== null) {
      store.addNeurons(hold.billingDay, amount - hold.outstanding)
      store.setOutstanding(id, hold.billingDay, 0)
    }
  }

  function finish(identity, id, success, cost) {
    return transact((day, time) => {
      const hold = store.getHold(id)
      let accepted = false
      if (hold) {
        reconcile(id, hold, cost)
        if (hold.state === OPEN) {
          accepted = success && time < hold.expiresAt
          store.setState(id, accepted ? SETTLED : RELEASED)
        } else {
          accepted = hold.state === SETTLED
        }
      }
      return { accepted, usage: usageFor(identity, day, time) }
    })
  }

  return {
    keys() {
      return transact((day, time) => {
        const salt = ensureDay(day, time)
        let cookieKey = store.cookieKey()
        if (!cookieKey) {
          cookieKey = randomSecret()
          store.saveCookieKey(cookieKey)
        }
        return { day, salt, cookieKey }
      })
    },

    usage(identity) {
      return transact((day, time) => usageFor(identity, day, time))
    },

    // Takes the turn and holds `estimate` neurons for the first stage. `admit` is what the whole
    // request could cost; it must still fit in the site budget, but only the first stage is held.
    reserve(identity, kind, estimate, admit = estimate) {
      positiveNeurons(estimate)
      return transact((day, time) => {
        const usage = usageFor(identity, day, time)
        if (!usage) return null
        const quota = kind === 'compose' ? usage.memoirs : usage.rewrites
        if (quota.remaining === 0) return { code: 'daily-limit', usage }
        if (store.neurons(day) + Math.max(admit, estimate) > limits.neurons) {
          return { code: 'site-limit', usage }
        }
        const id = randomId()
        const expiresAt = time + HOLD_MS
        store.addHold({
          id, day, kind, person: identity.person, network: identity.network, expiresAt, billingDay: day,
          outstanding: estimate,
        })
        store.addNeurons(day, estimate)
        return { id, expiresAt, usage: usageFor(identity, day, time) }
      })
    },

    // Closes the stage that just ran at its real cost, then holds `next` neurons for the following
    // stage if it still fits today's site budget. A stage that starts after midnight is held against
    // the new day.
    advance(id, cost, next) {
      positiveNeurons(next)
      return transact((day, time) => {
        const hold = store.getHold(id)
        if (!hold) return { code: 'ended' }
        reconcile(id, hold, cost)
        if (hold.state !== OPEN || time >= hold.expiresAt) return { code: 'ended' }
        ensureDay(day, time)
        if (store.neurons(day) + next > limits.neurons) return { code: 'site-limit' }
        store.addNeurons(day, next)
        store.setOutstanding(id, day, next)
        return { ok: true }
      })
    },

    // Records the real cost of the last stage of a hold that was already given back.
    reconcile(id, cost) {
      return transact(() => {
        const hold = store.getHold(id)
        if (hold) reconcile(id, hold, cost)
        return { ok: true }
      })
    },

    settle(identity, id, cost) {
      return finish(identity, id, true, cost)
    },

    // A null cost gives the turn back at once and leaves the held estimate until it is reconciled.
    release(identity, id, cost) {
      return finish(identity, id, false, cost)
    },

    cleanup() {
      return transact((day, time) => {
        store.prune(day, time)
        const midnight = store.salt(day) ? day + DAY_MS : Infinity
        const receiptExpiry = store.nextReceiptExpiry() ?? Infinity
        const next = Math.min(midnight, receiptExpiry)
        return Number.isFinite(next) ? next : null
      })
    },
  }
}
