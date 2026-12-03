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

export function createBudget(store, { limits, now, randomSecret }) {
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
      store.discardPastTotal(hold.billingDay)
    }
  }

  function reconcileReport(id, hold, accounting) {
    if (!accounting) return
    const { stage, cost, unusedNext } = accounting
    if (hold.stage === stage) reconcile(id, hold, cost)
    if (unusedNext && hold.stage === stage + 1) reconcile(id, hold, 0)
  }

  function finish(identity, id, success, accounting) {
    return transact((day, time) => {
      const hold = store.getHold(id)
      let accepted = false
      if (hold) {
        reconcileReport(id, hold, accounting)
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

    // Takes the turn and holds the first stage. Admission also checks the first story for compose.
    reserve(identity, id, kind, estimate, admit = estimate) {
      positiveNeurons(estimate)
      return transact((day, time) => {
        const usage = usageFor(identity, day, time)
        if (!usage) return null
        const quota = kind === 'compose' ? usage.memoirs : usage.rewrites
        if (quota.remaining === 0) return { code: 'daily-limit', usage }
        if (store.neurons(day) + Math.max(admit, estimate) > limits.neurons) {
          return { code: 'site-limit', usage }
        }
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
    advance(id, stage, cost, next) {
      positiveNeurons(next)
      return transact((day, time) => {
        const hold = store.getHold(id)
        if (!hold) return { code: 'ended' }
        const advances = JSON.parse(hold.advances)
        if (Object.hasOwn(advances, stage)) return advances[stage]
        if (stage !== hold.stage) return { code: 'ended' }

        // Prune before changing the receipt's billing day so an old stage can settle independently.
        if (hold.state === OPEN && time < hold.expiresAt) ensureDay(day, time)
        reconcile(id, hold, cost)
        let result
        if (hold.state !== OPEN || time >= hold.expiresAt) {
          result = { code: 'ended' }
        } else if (store.neurons(day) + next > limits.neurons) {
          store.setState(id, RELEASED)
          result = { code: 'site-limit', resetsAt: new Date(day + DAY_MS).toISOString() }
        } else {
          store.addNeurons(day, next)
          store.setOutstanding(id, day, next)
          result = { ok: true }
        }
        advances[stage] = result
        store.saveAdvance(id, result.ok ? stage + 1 : stage, advances)
        return result
      })
    },

    settle(identity, id, accounting) {
      return finish(identity, id, true, accounting)
    },

    // A release without accounting gives the turn back while the model is still running.
    release(identity, id, accounting) {
      return finish(identity, id, false, accounting)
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
