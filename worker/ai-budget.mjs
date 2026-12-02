import { budgetLimits, createBudget } from './quota.mjs'

export function sqliteBudgetStore(storage) {
  const exec = (query, ...bindings) => storage.sql.exec(query, ...bindings)
  const row = (query, ...bindings) => exec(query, ...bindings).toArray()[0]

  exec('CREATE TABLE IF NOT EXISTS cookie_key (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL)')
  exec('CREATE TABLE IF NOT EXISTS day_budget (day INTEGER PRIMARY KEY, salt TEXT NOT NULL, neurons INTEGER NOT NULL DEFAULT 0)')
  exec(`CREATE TABLE IF NOT EXISTS writing_hold (
    id TEXT PRIMARY KEY, day INTEGER, kind TEXT, person TEXT, network TEXT,
    expiresAt INTEGER NOT NULL, estimate INTEGER, settled INTEGER NOT NULL DEFAULT 0
  )`)
  exec('CREATE INDEX IF NOT EXISTS hold_person ON writing_hold (day, person, kind)')
  exec('CREATE INDEX IF NOT EXISTS hold_network ON writing_hold (day, network, kind)')

  const count = (column, day, time, key) => new Map(
    exec(
      `SELECT kind, COUNT(*) AS active, SUM(settled) AS used FROM writing_hold
       WHERE day = ? AND ${column} = ? AND (settled = 1 OR expiresAt > ?) GROUP BY kind`,
      day, key, time,
    ).toArray().map((entry) => [entry.kind, entry]),
  )

  return {
    atomic: (operation) => storage.transactionSync(operation),
    salt: (day) => row('SELECT salt FROM day_budget WHERE day = ?', day)?.salt,
    openDay: (day, salt) => exec('INSERT INTO day_budget (day, salt) VALUES (?, ?)', day, salt),
    cookieKey: () => row('SELECT secret FROM cookie_key WHERE id = 1')?.secret,
    saveCookieKey: (secret) => exec('INSERT INTO cookie_key VALUES (1, ?)', secret),
    neurons: (day) => row('SELECT neurons FROM day_budget WHERE day = ?', day).neurons,
    addNeurons: (day, delta) => exec('UPDATE day_budget SET neurons = neurons + ? WHERE day = ?', delta, day),
    counts(day, time, person, network) {
      const people = count('person', day, time, person)
      const networks = count('network', day, time, network)
      const countsFor = (kind) => ({
        used: people.get(kind)?.used ?? 0,
        person: people.get(kind)?.active ?? 0,
        network: networks.get(kind)?.active ?? 0,
      })
      return {
        compose: countsFor('compose'),
        rewrite: countsFor('rewrite'),
      }
    },
    addHold: ({ id, day, kind, person, network, expiresAt, estimate }) => exec(
      'INSERT INTO writing_hold (id, day, kind, person, network, expiresAt, estimate) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, day, kind, person, network, expiresAt, estimate,
    ),
    getHold: (id) => row('SELECT day, expiresAt, estimate, settled FROM writing_hold WHERE id = ?', id),
    markSettled: (id) => exec('UPDATE writing_hold SET settled = 1 WHERE id = ?', id),
    removeHold: (id) => exec('DELETE FROM writing_hold WHERE id = ?', id),
    prune(day, time) {
      exec('DELETE FROM day_budget WHERE day < ?', day)
      exec('DELETE FROM writing_hold WHERE (day < ? OR day IS NULL) AND (settled = 1 OR expiresAt <= ?)', day, time)
      // Only an unexpired, anonymous receipt can survive midnight.
      exec('UPDATE writing_hold SET day = NULL, kind = NULL, person = NULL, network = NULL, estimate = NULL WHERE day < ?', day)
    },
    nextReceiptExpiry: () => row('SELECT MIN(expiresAt) AS expiry FROM writing_hold WHERE day IS NULL').expiry,
  }
}

function randomSecret() {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
}

export class AiBudget {
  constructor(ctx, env) {
    this.ctx = ctx
    this.budget = createBudget(sqliteBudgetStore(ctx.storage), {
      limits: budgetLimits(env),
      now: () => Date.now(),
      randomId: () => crypto.randomUUID(),
      randomSecret,
    })
  }

  async scheduleCleanup() {
    await this.ctx.blockConcurrencyWhile(async () => {
      const next = this.budget.cleanup()
      if (next !== null && await this.ctx.storage.getAlarm() !== next) {
        await this.ctx.storage.setAlarm(next)
      }
    })
  }

  async alarm() {
    await this.scheduleCleanup()
  }

  async fetch(request) {
    const operation = new URL(request.url).pathname.slice(1)
    if (operation === 'keys') {
      const keys = this.budget.keys()
      await this.scheduleCleanup()
      return Response.json(keys)
    }

    const { identity, id, cost, kind, estimate } = await request.json()
    switch (operation) {
      case 'usage':
        return Response.json(this.budget.usage(identity))
      case 'reserve':
        return Response.json(this.budget.reserve(identity, kind, estimate))
      case 'settle':
        return Response.json(this.budget.settle(identity, id, cost))
      case 'release':
        return Response.json(this.budget.release(identity, id, cost))
      default:
        return new Response(null, { status: 404 })
    }
  }
}
