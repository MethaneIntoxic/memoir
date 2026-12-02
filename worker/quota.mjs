const DAY_MS = 86_400_000
const HOLD_MS = 5 * 60_000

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

export function createBudget(store, { limits, now, randomId, randomSecret }) {
  const transact = (operation) => store.atomic(() => {
    const time = now()
    const day = Math.floor(time / DAY_MS) * DAY_MS
    return operation(day, time)
  })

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
    return {
      memoirs: quota('compose'),
      rewrites: quota('rewrite'),
      resetsAt: new Date(day + DAY_MS).toISOString(),
      siteOpen: store.neurons(day) < limits.neurons,
    }
  }

  function finish(identity, id, cost, success) {
    return transact((day, time) => {
      const hold = store.getHold(id)
      let accepted = false
      if (hold && !hold.settled) {
        accepted = success && time < hold.expiresAt
        if (hold.day === day) {
          store.addNeurons(day, cost - hold.estimate)
          if (accepted) store.markSettled(id)
          else store.removeHold(id)
        } else {
          store.removeHold(id)
        }
      }
      return { accepted, usage: usageFor(identity, day, time) }
    })
  }

  return {
    keys() {
      return transact((day, time) => {
        let salt = store.salt(day)
        if (!salt) {
          store.prune(day, time)
          salt = randomSecret()
          store.openDay(day, salt)
        }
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

    reserve(identity, kind, estimate) {
      return transact((day, time) => {
        const usage = usageFor(identity, day, time)
        if (!usage) return null
        const quota = kind === 'compose' ? usage.memoirs : usage.rewrites
        if (quota.remaining === 0) return { code: 'daily-limit', usage }
        if (!usage.siteOpen || store.neurons(day) + estimate > limits.neurons) {
          return { code: 'site-limit', usage }
        }
        const id = randomId()
        const expiresAt = time + HOLD_MS
        store.addHold({ id, day, kind, person: identity.person, network: identity.network, expiresAt, estimate })
        store.addNeurons(day, estimate)
        return { id, expiresAt, usage: usageFor(identity, day, time) }
      })
    },

    settle(identity, id, cost) {
      return finish(identity, id, cost, true)
    },

    release(identity, id, cost) {
      return finish(identity, id, cost, false)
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
