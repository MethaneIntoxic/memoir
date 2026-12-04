import assert from 'node:assert/strict'
import test from 'node:test'
import { deployWeb } from '../scripts/deploy-web.mjs'

const swift = 'mobile/ios/App/CapApp-SPM/Package.swift'
const emulator = 'mobile/scripts/run-android-emulator-smoke.sh'
const branch = 'deploy/step-1'
const checkBranch = ['git', 'branch', '--show-current']
const checkStatus = ['git', 'status', '--porcelain', '--untracked-files=all']
const fetchOrigin = ['git', 'fetch', 'origin']
const resolveHead = ['git', 'rev-parse', 'HEAD']
const resolveRemote = ['git', 'rev-parse', `origin/${branch}`]
const build = ['npm', 'run', 'build']
const deploy = ['npx', '--yes', 'wrangler@4.170.0', 'deploy']
const checkDiff = (path) => ['git', 'diff', '--ignore-cr-at-eol', '--quiet', '--', path]

function attempt(commands, options = []) {
  const messages = []
  const status = deployWeb(options, (command, args) => {
    const [expected, result = {}] = commands.shift() ?? []
    assert.deepEqual([command, ...args], expected)
    return { status: 0, stdout: '', ...result }
  }, (message) => messages.push(message))
  assert.deepEqual(commands, [])
  return { status, messages }
}

const correctBranch = () => [checkBranch, { stdout: `${branch}\n` }]
const synchronized = () => [
  [fetchOrigin],
  [resolveHead, { stdout: 'abc123\n' }],
  [resolveRemote, { stdout: 'abc123\n' }],
]

test('a clean synchronized step 1 checkout builds and deploys', () => {
  assert.deepEqual(attempt([correctBranch(), [checkStatus], ...synchronized(), [build], [deploy]]), {
    status: 0, messages: [],
  })
})

test('both known line-ending-only files are allowed in a dry run', () => {
  assert.deepEqual(attempt([
    correctBranch(), [checkStatus, { stdout: ` M ${swift}\r\n M ${emulator}\r\n` }],
    [checkDiff(swift)], [checkDiff(emulator)], ...synchronized(), [build], [[...deploy, '--dry-run']],
  ], ['--dry-run']), { status: 0, messages: [] })
})

test('a different branch, detached head, and failed branch check stop before status', () => {
  for (const result of [{ stdout: 'master\n' }, {}, { status: 128 }]) {
    const { status, messages } = attempt([[checkBranch, result]])
    assert.equal(status, 1)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /branch/i)
  }
})

test('unknown changes and staged changes on an allowed file stop before fetch', () => {
  for (const stdout of ['?? new-file.txt\n', `M  ${swift}\n`, `MM ${swift}\n`]) {
    const { status, messages } = attempt([correctBranch(), [checkStatus, { stdout }]])
    assert.equal(status, 1)
    assert.equal(messages.length, 1)
    assert.match(messages[0], /changes/i)
  }
})

test('a real edit on an allowed file stops before fetch', () => {
  const { status, messages } = attempt([
    correctBranch(), [checkStatus, { stdout: ` M ${swift}\n` }], [checkDiff(swift), { status: 1 }],
  ])
  assert.equal(status, 1)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /changes/i)
})

test('a failed status, fetch or revision check stops before build', () => {
  for (const [commands, reason] of [
    [[[checkStatus, { status: 128 }]], /status/i],
    [[[checkStatus], [fetchOrigin, { status: 128 }]], /fetch/i],
    [[[checkStatus], [fetchOrigin], [resolveHead, { status: 128 }]], /HEAD/],
    [[[checkStatus], [fetchOrigin], [resolveHead, { stdout: 'abc123' }], [resolveRemote, { status: 128 }]], /origin\/deploy\/step-1/],
    [[[checkStatus], [fetchOrigin], [resolveHead, { stdout: 'abc123' }], [resolveRemote, { stdout: 'def456' }]], /origin\/deploy\/step-1/],
  ]) {
    const { status, messages } = attempt([correctBranch(), ...commands])
    assert.equal(status, 1)
    assert.equal(messages.length, 1)
    assert.match(messages[0], reason)
  }
})

test('build and deploy failures stop and return a failing status', () => {
  for (const [commands, reason] of [
    [[[build, { status: 2 }]], /build/i],
    [[[build], [deploy, { status: 2 }]], /deploy/i],
  ]) {
    const { status, messages } = attempt([correctBranch(), [checkStatus], ...synchronized(), ...commands])
    assert.equal(status, 1)
    assert.equal(messages.length, 1)
    assert.match(messages[0], reason)
  }
})
