import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { FLOOR_REFUSAL, checkFloor, compareWithOrigin, parseVersion, rollbackWeb } from '../scripts/rollback-web.mjs'

const fixturePath = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const fixture = (name) => readFileSync(fixturePath(name), 'utf8')

const BEFORE = '22222222-2222-4222-8222-222222222222' // step 2 without P1a
const FLOOR_ID = '33333333-3333-4333-8333-333333333333' // step 2 plus P1a
const AFTER = '44444444-4444-4444-8444-444444444444' // feature batch
const UNKNOWN = '99999999-9999-4999-8999-999999999999'

const versions = {
  [BEFORE]: fixture('version-before-floor.json'),
  [FLOOR_ID]: fixture('version-at-floor.json'),
  [AFTER]: fixture('version-after-floor.json'),
}
const FLOOR = JSON.parse(fixture('floor-set.json'))
const NEWER_FLOOR = { ...FLOOR, floorVersionId: '55555555-5555-4555-8555-555555555555', floorCreatedOn: '2026-12-05T08:00:00.000Z' }

function harness({ floor = FLOOR, origin = floor, fetchStatus = 0, viewStatus = 0, views = versions, rollbackStatus = 0 } = {}) {
  const calls = []
  const options = []
  const out = []
  const err = []
  const files = new Map([['floor.json', JSON.stringify(floor)]])
  const run = (command, args, opts) => {
    calls.push([command, ...args])
    options.push(opts)
    if (command === 'git') {
      if (args[0] === 'fetch') return { status: fetchStatus, stdout: '' }
      // `git show origin/master:release-floor.json`
      return origin === null ? { status: 128, stdout: '' } : { status: 0, stdout: JSON.stringify(origin) }
    }
    if (args.includes('view')) {
      const id = args[args.indexOf('view') + 1]
      return { status: viewStatus, stdout: views[id] ?? '' }
    }
    return { status: rollbackStatus, stdout: '' }
  }
  const readText = (path) => {
    if (files.has(path)) return files.get(path)
    return readFileSync(path, 'utf8')
  }
  const go = (args) => {
    const code = rollbackWeb(args, { run, readText, floorPath: 'floor.json', report: (m) => err.push(m), say: (m) => out.push(m) })
    return { code, out, err }
  }
  const rollbacks = () => calls.filter((call) => call.includes('rollback'))
  return { go, calls, options, out, err, rollbacks, files }
}

test('parseVersion reads the real versions view --json shape', () => {
  assert.deepEqual(parseVersion(versions[FLOOR_ID]), { id: FLOOR_ID, createdOn: Date.parse('2026-11-20T10:03:41.118Z') })
})

test('parseVersion tolerates colour codes and text around the JSON', () => {
  const noisy = `\u001b[90m ⛅️ wrangler 4.170.0\u001b[0m\n-------------------\n${versions[AFTER].replace('"id"', '\u001b[32m"id"\u001b[0m')}\n`
  assert.equal(parseVersion(noisy)?.id, AFTER)
})

test('parseVersion returns null for anything it cannot trust', () => {
  assert.equal(parseVersion(''), null)
  assert.equal(parseVersion('not json {'), null)
  assert.equal(parseVersion(JSON.stringify({ id: AFTER })), null) // no created_on
  assert.equal(parseVersion(JSON.stringify({ id: 'x', metadata: { created_on: '2026-01-01T00:00:00Z' } })), null)
  assert.equal(parseVersion(JSON.stringify({ id: AFTER, metadata: { created_on: 'yesterday' } })), null)
})

test('refuses a version created before the floor, with the plain-words message', () => {
  const h = harness()
  const { code, err } = h.go([BEFORE])
  assert.equal(code, 1)
  assert.equal(err[0], FLOOR_REFUSAL)
  assert.equal(err[0], 'This version is older than the rollback floor. Older versions cannot show your library safely.')
  assert.equal(h.rollbacks().length, 0)
})

test('allows the floor itself and anything created after it (dry run)', () => {
  for (const target of [FLOOR_ID, AFTER]) {
    const h = harness()
    const { code, out } = h.go([target, '--dry-run'])
    assert.equal(code, 0)
    assert.match(out.at(-1), /Dry run/)
    assert.match(out.at(-1), new RegExp(`rollback ${target}`))
    assert.match(out.at(-1), new RegExp(`${FLOOR_ID} \\(step 2 plus P1a\\)`)) // success message names the floor
    assert.equal(h.rollbacks().length, 0)
  }
})

test('age is the version creation time, so a deployments list that forgot the floor cannot matter', () => {
  // Nothing in the decision reads the deployments list at all.
  const h = harness()
  h.go([BEFORE, '--dry-run'])
  assert.equal(h.calls.some((call) => call.includes('deployments')), false)
})

test('a version created before the floor stays refused however it was deployed since', () => {
  // Models "X deploys, then F, then X is re-deployed (maybe as part of a split)": the version record
  // still says X was created first, so X is refused.
  const h = harness()
  assert.equal(h.go([BEFORE, '--dry-run']).code, 1)
  const split = checkFloor({ floor: FLOOR, target: parseVersion(versions[BEFORE]) })
  assert.equal(split.ok, false)
  assert.equal(split.reason, 'below-floor')
})

test('dry run looks the version and the floor up but never rolls back, even when it passes', () => {
  const h = harness()
  h.go([AFTER, '--dry-run'])
  const lookups = h.calls.filter((c) => c[0] === 'npx')
  assert.deepEqual(lookups, [
    ['npx', '--yes', 'wrangler@4.170.0', 'versions', 'view', AFTER, '--json'],
    ['npx', '--yes', 'wrangler@4.170.0', 'versions', 'view', FLOOR_ID, '--json'],
  ])
})

test('tells the person wrangler may ask for a login before looking up', () => {
  const h = harness()
  const { out } = h.go([AFTER, '--dry-run'])
  assert.match(out[0], /may ask you to log in/)
})

test('without --dry-run an allowed target runs exactly one pinned rollback and does not claim success', () => {
  const h = harness()
  const { code, out } = h.go([AFTER])
  assert.equal(code, 0)
  assert.deepEqual(h.rollbacks(), [['npx', '--yes', 'wrangler@4.170.0', 'rollback', AFTER]])
  assert.match(out.at(-1), /has been deployed/)
  assert.match(out.at(-1), /Check the output above/)
  assert.doesNotMatch(out.at(-1), /^Rolled back/)
})

test('a failed rollback command is reported', () => {
  const h = harness({ rollbackStatus: 1 })
  const { code, err } = h.go([AFTER])
  assert.equal(code, 1)
  assert.match(err[0], /rollback command failed/)
})

test('accepts an upper-case version id', () => {
  assert.equal(harness().go([AFTER.toUpperCase(), '--dry-run']).code, 0)
})

test('fails closed when the floor is unset, with a pointer to docs 18', () => {
  const h = harness({ floor: { floorVersionId: null, floorCreatedOn: null } })
  const { code, err } = h.go([AFTER, '--dry-run'])
  assert.equal(code, 1)
  assert.match(err[0], /floor is not set/)
  assert.match(err.join('\n'), /Before release 3 there is no floor, so use the rollback in docs\/18: npx wrangler@4\.170\.0 rollback <id>/)
  assert.equal(h.calls.some((c) => c[0] === 'npx'), false)
})

test('fails closed when the floor has an id but no creation time, or a bad id', () => {
  for (const floor of [
    { floorVersionId: FLOOR_ID },
    { floorVersionId: FLOOR_ID, floorCreatedOn: 'soon' },
    { floorVersionId: 'not-an-id', floorCreatedOn: '2026-11-20T10:03:41Z' },
  ]) {
    const h = harness({ floor })
    const { code, err } = h.go([AFTER, '--dry-run'])
    assert.equal(code, 1)
    assert.match(err[0], /floorVersionId .* and a floorCreatedOn/)
    assert.equal(h.rollbacks().length, 0)
  }
})

test('fails closed when the version time is unknown or unreadable', () => {
  assert.equal(harness({ views: { [AFTER]: '' } }).go([AFTER]).code, 1)
  assert.equal(harness({ views: { [AFTER]: JSON.stringify({ id: AFTER }) } }).go([AFTER]).code, 1)
  assert.equal(harness({ viewStatus: 1 }).go([AFTER]).code, 1)
  const unknown = harness()
  assert.equal(unknown.go([UNKNOWN]).code, 1)
  assert.equal(unknown.rollbacks().length, 0)
})

test('refuses details that belong to a different version than the one asked for', () => {
  const h = harness({ views: { [AFTER]: versions[FLOOR_ID] } })
  assert.equal(h.go([AFTER]).code, 1)
  assert.equal(h.rollbacks().length, 0)
})

test('rejects bad arguments before any command runs', () => {
  for (const args of [
    [],
    ['not-a-version'],
    [AFTER, FLOOR_ID],
    [AFTER, '--force'],
    [AFTER, '--version-file'],
    [AFTER, '--floor-file', 'x.json'], // a floor file without a dry run
  ]) {
    const h = harness()
    const { code } = h.go(args)
    assert.equal(code, 1, JSON.stringify(args))
    assert.equal(h.calls.length, 0)
  }
})

test('--version-file reads a saved version, never calls wrangler, and implies a dry run', () => {
  const h = harness()
  const ok = h.go([AFTER, '--version-file', fixturePath('version-after-floor.json')])
  assert.equal(ok.code, 0)
  assert.match(ok.out.at(-1), /Dry run/)
  assert.equal(h.calls.some((c) => c[0] === 'npx'), false)
  assert.equal(h.go([BEFORE, '--version-file', fixturePath('version-before-floor.json')]).code, 1)
  assert.equal(h.go([AFTER, '--version-file', fixturePath('missing.json')]).code, 1)
  assert.equal(h.rollbacks().length, 0)
})

test('--floor-file lets a rehearsal use a set floor, and skips the origin comparison', () => {
  const h = harness({ floor: { floorVersionId: null }, origin: NEWER_FLOOR })
  const args = ['--version-file', fixturePath('version-before-floor.json'), '--floor-file', fixturePath('floor-set.json')]
  assert.equal(h.go([BEFORE, ...args]).code, 1)
  assert.equal(h.err[0], FLOOR_REFUSAL)
  assert.equal(h.go([AFTER, '--dry-run', '--floor-file', fixturePath('floor-set.json'), '--version-file', fixturePath('version-after-floor.json')]).code, 0)
  assert.equal(h.calls.some((c) => c[0] === 'git'), false)
})

test('refuses when origin/master has a newer floor than this checkout', () => {
  const h = harness({ origin: NEWER_FLOOR })
  const { code, err } = h.go([AFTER, '--dry-run'])
  assert.equal(code, 1)
  assert.match(err[0], /origin\/master has a newer rollback floor/)
  assert.equal(h.calls.some((c) => c[0] === 'npx'), false)
  assert.ok(h.calls.some((c) => c[0] === 'git' && c[1] === 'fetch' && c.includes('master')))
})

test('an unset local floor is refused as stale when origin/master already has one', () => {
  const h = harness({ floor: { floorVersionId: null, floorCreatedOn: null }, origin: FLOOR })
  assert.match(h.go([AFTER, '--dry-run']).err[0], /origin\/master has a newer rollback floor/)
})

test('proceeds when origin/master has the same or an older floor', () => {
  assert.equal(harness({ origin: FLOOR }).go([AFTER, '--dry-run']).code, 0)
  const older = { ...FLOOR, floorVersionId: BEFORE, floorCreatedOn: '2026-11-01T10:00:12Z' }
  assert.equal(harness({ origin: older }).go([AFTER, '--dry-run']).code, 0)
})

test('warns, but proceeds, when origin/master cannot be read', () => {
  const h = harness({ origin: null }) // git show fails
  const { code, err } = h.go([AFTER, '--dry-run'])
  assert.equal(code, 0)
  assert.match(err[0], /could not compare/)
})

test('compareWithOrigin answers same, newer-on-origin or unknown', () => {
  assert.equal(compareWithOrigin(FLOOR, JSON.stringify(FLOOR)), 'same')
  assert.equal(compareWithOrigin(FLOOR, JSON.stringify(NEWER_FLOOR)), 'newer-on-origin')
  assert.equal(compareWithOrigin(FLOOR, JSON.stringify({ floorVersionId: null })), 'same')
  assert.equal(compareWithOrigin(FLOOR, 'garbage'), 'unknown')
  assert.equal(compareWithOrigin(FLOOR, JSON.stringify({ floorVersionId: BEFORE })), 'unknown')
})

test('floorCreatedOn must be a full UTC time with a Z', () => {
  const target = parseVersion(versions[AFTER])
  for (const floorCreatedOn of ['2026-11-20', '2026-11-20T10:03:41', '2026-11-20T10:03:41+08:00', '2026-11-20 10:03:41Z', 'Nov 20 2026', 1763633021000, null]) {
    const verdict = checkFloor({ floor: { ...FLOOR, floorCreatedOn }, target })
    assert.equal(verdict.ok, false, String(floorCreatedOn))
    assert.equal(verdict.reason, 'floor-invalid')
  }
  for (const floorCreatedOn of ['2026-11-20T10:03:41Z', '2026-11-20T10:03:41.118Z', '2026-11-20T10:03:41.118204Z']) {
    assert.equal(checkFloor({ floor: { ...FLOOR, floorCreatedOn }, target }).ok, true, floorCreatedOn)
  }
})

test('a loose floor time in the file is refused before anything is looked up', () => {
  const h = harness({ floor: { ...FLOOR, floorCreatedOn: '2026-11-20' } })
  assert.equal(h.go([AFTER, '--dry-run']).code, 1)
  assert.equal(h.calls.some((c) => c[0] === 'npx'), false)
})

test('the floor is confirmed against Cloudflare: wrong id, wrong time, or no answer refuses', () => {
  // The floor id answers with another version's details (wrong id).
  let h = harness({ views: { ...versions, [FLOOR_ID]: versions[AFTER] } })
  let r = h.go([AFTER, '--dry-run'])
  assert.equal(r.code, 1)
  assert.match(r.err[0], /does not match Cloudflare/)

  // The file's time is more than a second away from what Cloudflare says.
  h = harness({ floor: { ...FLOOR, floorCreatedOn: '2026-11-20T10:03:44.118Z' } })
  assert.equal(h.go([AFTER, '--dry-run']).code, 1)
  assert.match(h.err[0], /does not match Cloudflare/)

  // The floor version is not found in this account.
  h = harness({ views: { [AFTER]: versions[AFTER] } })
  r = h.go([AFTER, '--dry-run'])
  assert.equal(r.code, 1)
  assert.match(r.err[0], /floor cannot be confirmed/)
  assert.equal(h.rollbacks().length, 0)
})

test('the floor time may differ by up to one second', () => {
  const near = harness({ floor: { ...FLOOR, floorCreatedOn: '2026-11-20T10:03:42.000Z' } })
  assert.equal(near.go([AFTER, '--dry-run']).code, 0)
})

test('the floor lookup is skipped in rehearsals', () => {
  const h = harness()
  h.go([AFTER, '--version-file', fixturePath('version-after-floor.json')])
  assert.equal(h.calls.some((c) => c[0] === 'npx'), false)
  const g = harness()
  g.go([AFTER, '--dry-run', '--floor-file', fixturePath('floor-set.json')])
  // only the target lookup, not the floor lookup
  assert.equal(g.calls.filter((c) => c[0] === 'npx').length, 1)
})

test('git fetch runs unattended: no prompts, no stdin, a time limit', () => {
  const h = harness()
  h.go([AFTER, '--dry-run'])
  const index = h.calls.findIndex((c) => c[0] === 'git' && c[1] === 'fetch')
  assert.ok(index >= 0)
  assert.equal(h.options[index].unattended, true)
  assert.ok(h.options[index].timeoutMs >= 15000 && h.options[index].timeoutMs <= 30000)
})

test('a failed or timed-out fetch warns and does not trust the cached origin/master', () => {
  const h = harness({ fetchStatus: 128, origin: NEWER_FLOOR })
  const { code, err } = h.go([AFTER, '--dry-run'])
  assert.equal(code, 0) // warns, does not refuse on a possibly stale ref
  assert.match(err[0], /could not compare/)
  assert.equal(h.calls.some((c) => c[0] === 'git' && c[1] === 'show'), false)
})

test('the real runner turns prompts off for unattended git', async () => {
  const source = await readFile(new URL('../scripts/rollback-web.mjs', import.meta.url), 'utf8')
  assert.match(source, /GIT_TERMINAL_PROMPT: '0'/)
  assert.match(source, /GIT_SSH_COMMAND: 'ssh -o BatchMode=yes'/)
  assert.match(source, /stdio = \['ignore', 'pipe', 'pipe'\]/)
  assert.match(source, /options\.timeout = timeoutMs/)
})

test('the committed release-floor.json has the documented shape and fails closed until set', async () => {
  const floor = JSON.parse(await readFile(new URL('../release-floor.json', import.meta.url), 'utf8'))
  for (const key of ['floorVersionId', 'floorCreatedOn', 'floorName', 'since']) assert.ok(key in floor, key)
  assert.equal(floor.floorName, 'step 2 plus P1a')
  if (floor.floorVersionId !== null) {
    assert.match(floor.floorVersionId, /^[0-9a-f-]{36}$/i)
    assert.equal(Number.isNaN(Date.parse(floor.floorCreatedOn)), false)
  }
  const verdict = checkFloor({ floor: { floorVersionId: null }, target: parseVersion(versions[AFTER]) })
  assert.equal(verdict.ok, false)
})

test('the command line wires up: usage error and a saved version, with no Cloudflare access', () => {
  const script = fileURLToPath(new URL('../scripts/rollback-web.mjs', import.meta.url))
  const bad = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Usage: npm run rollback:web/)
  const rehearsal = spawnSync(
    process.execPath,
    [script, BEFORE, '--version-file', fixturePath('version-before-floor.json'), '--floor-file', fixturePath('floor-set.json')],
    { encoding: 'utf8' },
  )
  assert.equal(rehearsal.status, 1)
  assert.match(rehearsal.stderr, /older than the rollback floor/)
  const allowed = spawnSync(
    process.execPath,
    [script, AFTER, '--version-file', fixturePath('version-after-floor.json'), '--floor-file', fixturePath('floor-set.json')],
    { encoding: 'utf8' },
  )
  assert.equal(allowed.status, 0)
  assert.match(allowed.stdout, /Dry run/)
})

test('package.json exposes rollback:web and the script never deploys', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts['rollback:web'], 'node scripts/rollback-web.mjs')
  const script = await readFile(new URL('../scripts/rollback-web.mjs', import.meta.url), 'utf8')
  assert.equal(/'deploy'/.test(script), false)
})
