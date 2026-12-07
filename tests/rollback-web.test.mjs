import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { FLOOR_REFUSAL, checkFloor, parseDeployments, rollbackWeb } from '../scripts/rollback-web.mjs'

const V1 = '11111111-1111-4111-8111-111111111111' // step 1
const V2 = '22222222-2222-4222-8222-222222222222' // step 2 without P1a
const V3 = '33333333-3333-4333-8333-333333333333' // step 2 plus P1a (the floor)
const V4 = '44444444-4444-4444-8444-444444444444' // feature batch
const V5 = '55555555-5555-4555-8555-555555555555' // A
const UNKNOWN = '99999999-9999-4999-8999-999999999999'

function textBlock(created, ...ids) {
  const [first, ...rest] = ids.map((id) => `(${Math.round(100 / ids.length)}%) ${id}`)
  return [
    `Created:     ${created}`,
    'Author:      someone@example.com',
    'Source:      Upload',
    `Version(s):  ${first}`,
    ...rest.map((line) => `             ${line}`),
    '                 Created:  2026-01-01T00:00:00.000Z',
    '                 Tag:      -',
    '                 Message:  -',
    '',
  ].join('\n')
}

const listText = [
  textBlock('2026-10-01T10:00:00.000Z', V1),
  textBlock('2026-11-01T10:00:00.000Z', V2),
  textBlock('2026-11-20T10:00:00.000Z', V3),
  textBlock('2026-12-01T10:00:00.000Z', V4),
].join('\n')

const FLOOR = { floorVersionId: V3, floorName: 'step 2 plus P1a', since: '2026-11-20' }

function harness({ floor = FLOOR, listing = listText, listStatus = 0, rollbackStatus = 0, files = {} } = {}) {
  const calls = []
  const out = []
  const err = []
  const run = (command, args) => {
    calls.push([command, ...args])
    if (args.includes('list')) return { status: listStatus, stdout: listing }
    return { status: rollbackStatus, stdout: '' }
  }
  const readText = (path) => {
    if (path === 'floor.json') return JSON.stringify(floor)
    if (path in files) return files[path]
    throw new Error(`no such file ${path}`)
  }
  const go = (args) => {
    const code = rollbackWeb(args, { run, readText, floorPath: 'floor.json', report: (m) => err.push(m), say: (m) => out.push(m) })
    return { code, calls, out, err }
  }
  const rollbacks = () => calls.filter((call) => call.includes('rollback'))
  return { go, calls, out, err, rollbacks }
}

test('parses the text form of wrangler deployments list, oldest first', () => {
  const deployments = parseDeployments(listText)
  assert.deepEqual(deployments.map((d) => d.versionIds), [[V1], [V2], [V3], [V4]])
})

test('parses a split deployment and the JSON form', () => {
  const split = parseDeployments(textBlock('2026-11-01T10:00:00.000Z', V1, V2))
  assert.deepEqual(split[0].versionIds, [V1, V2])
  const json = parseDeployments(JSON.stringify([
    { id: 'd1', created_on: '2026-11-01T10:00:00Z', versions: [{ version_id: V2, percentage: 100 }] },
    { id: 'd2', created_on: '2026-11-20T10:00:00Z', versions: [{ version_id: V3, percentage: 100 }] },
  ]))
  assert.deepEqual(json.map((d) => d.versionIds), [[V2], [V3]])
})

test('sorts by time when the list comes newest first', () => {
  const reversed = [
    textBlock('2026-12-01T10:00:00.000Z', V4),
    textBlock('2026-11-20T10:00:00.000Z', V3),
    textBlock('2026-11-01T10:00:00.000Z', V2),
  ].join('\n')
  assert.deepEqual(parseDeployments(reversed).map((d) => d.versionIds[0]), [V2, V3, V4])
})

test('refuses a target listed before the floor, with the plain-words message', () => {
  const h = harness()
  const { code, err } = h.go([V2])
  assert.equal(code, 1)
  assert.equal(err[0], FLOOR_REFUSAL)
  assert.equal(err[0], 'This version is older than the rollback floor. Older versions cannot show your library safely.')
  assert.equal(h.rollbacks().length, 0)
  assert.equal(h.go([V1]).code, 1)
})

test('allows the floor itself and anything after it (dry run)', () => {
  for (const target of [V3, V4]) {
    const h = harness()
    const { code, out } = h.go([target, '--dry-run'])
    assert.equal(code, 0)
    assert.match(out[0], /Dry run/)
    assert.match(out[0], new RegExp(`rollback ${target}`))
    assert.equal(h.rollbacks().length, 0)
  }
})

test('dry run lists deployments but never rolls back, even when it passes', () => {
  const h = harness()
  h.go([V4, '--dry-run'])
  assert.deepEqual(h.calls.map((c) => c.includes('list')), [true])
})

test('without --dry-run an allowed target runs exactly one pinned rollback', () => {
  const h = harness()
  const { code } = h.go([V4])
  assert.equal(code, 0)
  assert.deepEqual(h.rollbacks(), [['npx', '--yes', 'wrangler@4.170.0', 'rollback', V4]])
})

test('a failed rollback command is reported', () => {
  const h = harness({ rollbackStatus: 1 })
  const { code, err } = h.go([V4])
  assert.equal(code, 1)
  assert.match(err[0], /rollback command failed/)
})

test('accepts an upper-case version id', () => {
  const h = harness()
  assert.equal(h.go([V4.toUpperCase(), '--dry-run']).code, 0)
})

test('a version that was rolled back to later still counts from its first deployment', () => {
  const list = [
    textBlock('2026-10-01T10:00:00.000Z', V1),
    textBlock('2026-11-20T10:00:00.000Z', V3),
    textBlock('2026-12-01T10:00:00.000Z', V1), // an earlier rollback re-deployed step 1
  ].join('\n')
  const h = harness({ listing: list })
  assert.equal(h.go([V1, '--dry-run']).code, 1)
})

test('refuses everything when the floor is not set, missing from the list, or malformed', () => {
  const unset = harness({ floor: { floorVersionId: null } })
  const a = unset.go([V4, '--dry-run'])
  assert.equal(a.code, 1)
  assert.match(a.err[0], /floor is not set/)

  const missing = harness({ floor: { floorVersionId: UNKNOWN } })
  const b = missing.go([V4, '--dry-run'])
  assert.equal(b.code, 1)
  assert.match(b.err[0], /floor version is not in the deployments list/)

  const bad = harness({ floor: { floorVersionId: 'not-an-id' } })
  assert.equal(bad.go([V4, '--dry-run']).code, 1)
  assert.equal(bad.rollbacks().length, 0)
})

test('refuses a target that is not in the deployments list', () => {
  const h = harness()
  const { code, err } = h.go([UNKNOWN, '--dry-run'])
  assert.equal(code, 1)
  assert.match(err[0], /not in the deployments list/)
})

test('stops when the list cannot be fetched or is empty', () => {
  assert.equal(harness({ listStatus: 1 }).go([V4]).code, 1)
  const empty = harness({ listing: 'nothing here' })
  assert.equal(empty.go([V4]).code, 1)
  assert.equal(empty.rollbacks().length, 0)
})

test('rejects bad arguments before any command runs', () => {
  for (const args of [[], ['not-a-version'], [V4, V3], [V4, '--force'], [V4, '--deployments-file']]) {
    const h = harness()
    const { code } = h.go(args)
    assert.equal(code, 1, JSON.stringify(args))
    assert.equal(h.calls.length, 0)
  }
})

test('--deployments-file reads a saved list, never calls wrangler, and implies a dry run', () => {
  const h = harness({ files: { 'saved.txt': listText } })
  const ok = h.go([V4, '--deployments-file', 'saved.txt'])
  assert.equal(ok.code, 0)
  assert.match(ok.out[0], /Dry run/)
  assert.equal(h.calls.length, 0)
  assert.equal(h.go([V2, '--deployments-file', 'saved.txt']).code, 1)
  assert.equal(h.go([V4, '--deployments-file', 'missing.txt']).code, 1)
  assert.equal(h.calls.length, 0)
})

test('checkFloor treats two versions of one split deployment as the same age', () => {
  const deployments = parseDeployments(textBlock('2026-11-20T10:00:00.000Z', V3, V4))
  assert.deepEqual(checkFloor({ floor: FLOOR, target: V4, deployments }), { ok: true })
})

test('the committed release-floor.json has the documented shape and fails closed until set', async () => {
  const floor = JSON.parse(await readFile(new URL('../release-floor.json', import.meta.url), 'utf8'))
  assert.ok('floorVersionId' in floor)
  assert.ok('since' in floor)
  assert.equal(floor.floorName, 'step 2 plus P1a')
  if (floor.floorVersionId !== null) assert.match(floor.floorVersionId, /^[0-9a-f-]{36}$/i)
  const verdict = checkFloor({ floor: { floorVersionId: null }, target: V4, deployments: parseDeployments(listText) })
  assert.equal(verdict.ok, false)
})

test('the command line wires up: usage error and a saved list, with no Cloudflare access', () => {
  const script = fileURLToPath(new URL('../scripts/rollback-web.mjs', import.meta.url))
  const bad = spawnSync(process.execPath, [script], { encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /Usage: npm run rollback:web/)
  const saved = spawnSync(process.execPath, [script, V4, '--deployments-file', fileURLToPath(new URL('./fixtures/deployments-list.txt', import.meta.url))], { encoding: 'utf8' })
  assert.equal(saved.status, 1) // the committed floor is not set yet, so it refuses
  assert.match(saved.stderr, /floor is not set|floor version is not in/)
})

test('package.json exposes rollback:web and keeps deploying out of it', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.scripts['rollback:web'], 'node scripts/rollback-web.mjs')
  const script = await readFile(new URL('../scripts/rollback-web.mjs', import.meta.url), 'utf8')
  assert.equal(/'deploy'/.test(script), false)
})
