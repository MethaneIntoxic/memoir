import { budgetLimits, createBudget, OPEN, SETTLED } from './quota.mjs'

export function sqliteBudgetStore(storage) {
  const exec = (query, ...bindings) => storage.sql.exec(query, ...bindings)
  const row = (query, ...bindings) => exec(query, ...bindings).toArray()[0]

  exec('CREATE TABLE IF NOT EXISTS cookie_key (id INTEGER PRIMARY KEY CHECK (id = 1), secret TEXT NOT NULL)')
  exec('CREATE TABLE IF NOT EXISTS day_budget (day INTEGER PRIMARY KEY, salt TEXT, neurons INTEGER NOT NULL DEFAULT 0)')
  // person and network are day-scoped hashes. After midnight they are cleared, leaving an anonymous
  // receipt (state, billing day, held neurons, expiry) until the hold would have expired anyway.
  exec(`CREATE TABLE IF NOT EXISTS writing_hold (
    id TEXT PRIMARY KEY, day INTEGER NOT NULL, kind TEXT, person TEXT, network TEXT,
    expiresAt INTEGER NOT NULL, state INTEGER NOT NULL DEFAULT 0,
    billingDay INTEGER NOT NULL, outstanding INTEGER NOT NULL DEFAULT 0,
    stage INTEGER NOT NULL DEFAULT 0, advances TEXT NOT NULL DEFAULT '[]'
  )`)
  exec('CREATE INDEX IF NOT EXISTS hold_person ON writing_hold (day, person, kind)')
  exec('CREATE INDEX IF NOT EXISTS hold_network ON writing_hold (day, network, kind)')

  const count = (column, day, time, key) => new Map(
    exec(
      `SELECT kind, COUNT(*) AS active, SUM(CASE WHEN state = ${SETTLED} THEN 1 ELSE 0 END) AS used
       FROM writing_hold
       WHERE day = ? AND ${column} = ? AND (state = ${SETTLED} OR (state = ${OPEN} AND expiresAt > ?))
       GROUP BY kind`,
      day, key, time,
    ).toArray().map((entry) => [entry.kind, entry]),
  )

  const hasOutstanding = `EXISTS (
    SELECT 1 FROM writing_hold WHERE billingDay = day_budget.day AND outstanding > 0
  )`

  return {
    atomic: (operation) => storage.transactionSync(operation),
    salt: (day) => row('SELECT salt FROM day_budget WHERE day = ?', day)?.salt,
    openDay: (day, salt) => exec('INSERT INTO day_budget (day, salt) VALUES (?, ?)', day, salt),
    cookieKey: () => row('SELECT secret FROM cookie_key WHERE id = 1')?.secret,
    saveCookieKey: (secret) => exec('INSERT INTO cookie_key VALUES (1, ?)', secret),
    neurons: (day) => row('SELECT neurons FROM day_budget WHERE day = ?', day)?.neurons ?? 0,
    addNeurons: (day, delta) => exec('UPDATE day_budget SET neurons = MAX(0, neurons + ?) WHERE day = ?', delta, day),
    discardPastTotal: (day) => exec(`DELETE FROM day_budget WHERE day = ? AND salt IS NULL AND NOT ${hasOutstanding}`, day),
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
    addHold: ({ id, day, kind, person, network, expiresAt, billingDay, outstanding }) => exec(
      `INSERT INTO writing_hold (id, day, kind, person, network, expiresAt, billingDay, outstanding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id, day, kind, person, network, expiresAt, billingDay, outstanding,
    ),
    getHold: (id) => row('SELECT state, expiresAt, billingDay, outstanding, stage, advances FROM writing_hold WHERE id = ?', id),
    setState: (id, state) => exec('UPDATE writing_hold SET state = ? WHERE id = ?', state, id),
    setOutstanding: (id, billingDay, outstanding) => exec(
      'UPDATE writing_hold SET billingDay = ?, outstanding = ? WHERE id = ?', billingDay, outstanding, id,
    ),
    saveAdvance: (id, stage, advances) => exec(
      'UPDATE writing_hold SET stage = ?, advances = ? WHERE id = ?', stage, JSON.stringify(advances), id,
    ),
    prune(day, time) {
      exec('DELETE FROM writing_hold WHERE day < ? AND expiresAt <= ?', day, time)
      // Only an unexpired, anonymous receipt can survive midnight.
      exec('UPDATE writing_hold SET kind = NULL, person = NULL, network = NULL WHERE day < ?', day)
      exec(`DELETE FROM day_budget WHERE day < ? AND NOT ${hasOutstanding}`, day)
      exec('UPDATE day_budget SET salt = NULL WHERE day < ?', day)
    },
    nextReceiptExpiry: () => row('SELECT MIN(expiresAt) AS expiry FROM writing_hold WHERE kind IS NULL').expiry,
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

    const { identity, id, cost, kind, estimate, admit, next, stage, accounting } = await request.json()
    switch (operation) {
      case 'usage':
        return Response.json(this.budget.usage(identity))
      case 'reserve':
        return Response.json(this.budget.reserve(identity, id, kind, estimate, admit))
      case 'advance': {
        const result = this.budget.advance(id, stage, cost, next)
        await this.scheduleCleanup()
        return Response.json(result)
      }
      case 'settle':
        return Response.json(this.budget.settle(identity, id, accounting))
      case 'release':
        return Response.json(this.budget.release(identity, id, accounting))
      default:
        return new Response(null, { status: 404 })
    }
  }
}
