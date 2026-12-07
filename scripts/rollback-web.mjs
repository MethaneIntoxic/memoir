import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Web rollback with a floor. See docs/19-storage-that-grows.md, section 3.8.
//
//   npm run rollback:web -- <versionId> [--dry-run] [--deployments-file <path>]
//
// The floor is the oldest web build that can still show the library safely. Any version that was first
// deployed before the floor is refused. --dry-run runs every check and prints the command it would run,
// but never rolls back. --deployments-file reads a saved `wrangler deployments list` output instead of
// asking Cloudflare, and always implies --dry-run.

export const WRANGLER = 'wrangler@4.170.0'
export const FLOOR_REFUSAL =
  'This version is older than the rollback floor. Older versions cannot show your library safely.'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const defaultFloorPath = fileURLToPath(new URL('../release-floor.json', import.meta.url))
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const VERSION_ID = new RegExp(`^${UUID}$`, 'i')
const USAGE = 'Usage: npm run rollback:web -- <versionId> [--dry-run] [--deployments-file <path>]'

function runCommand(command, args, { capture = false } = {}) {
  const options = { cwd, encoding: 'utf8', stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit' }
  if (process.platform === 'win32') {
    return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', command, ...args], options)
  }
  return spawnSync(command, args, options)
}

// Turns the output of `wrangler deployments list` into deployments, oldest first. Each deployment is
// { versionIds: string[], created: number | null }. Reads the JSON form (an array of deployments) and
// the text form ("Created: ..." then "Version(s):  (100%) <id>").
export function parseDeployments(output) {
  const text = String(output ?? '').trim()
  let deployments = []

  if (text.startsWith('[') || text.startsWith('{')) {
    let data
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
    const list = Array.isArray(data) ? data : Array.isArray(data?.deployments) ? data.deployments : null
    if (list) {
      deployments = list.map((entry) => ({
        versionIds: (entry?.versions ?? [])
          .map((version) => String(version?.version_id ?? version?.versionId ?? '').toLowerCase())
          .filter((id) => VERSION_ID.test(id)),
        created: Date.parse(entry?.created_on ?? entry?.createdOn ?? '') || null,
      }))
    }
  } else {
    const blocks = text.split(/^(?=Created:)/m).filter((block) => /^Created:/.test(block))
    const versionPattern = new RegExp(`\\(\\d+%\\)\\s*(${UUID})`, 'gi')
    deployments = blocks.map((block) => ({
      versionIds: [...block.matchAll(versionPattern)].map((match) => match[1].toLowerCase()),
      created: Date.parse(block.match(/^Created:\s*(\S+)/)?.[1] ?? '') || null,
    }))
  }

  deployments = deployments.filter((entry) => entry.versionIds.length > 0)
  // Wrangler lists oldest first. If every deployment carries a time, trust the time instead.
  if (deployments.length > 1 && deployments.every((entry) => entry.created !== null)) {
    deployments = deployments
      .map((entry, index) => ({ entry, index }))
      .sort((a, b) => a.entry.created - b.entry.created || a.index - b.index)
      .map(({ entry }) => entry)
  }
  return deployments
}

// Position of the first deployment that carried a version. A rollback re-deploys an old version later,
// so the first appearance is the one that says when the build was made.
function firstSeen(deployments, versionId) {
  return deployments.findIndex((entry) => entry.versionIds.includes(versionId))
}

// Pure check. Returns { ok: true } or { ok: false, reason, lines } where lines explain it in plain words.
export function checkFloor({ floor, target, deployments }) {
  const floorId = typeof floor?.floorVersionId === 'string' ? floor.floorVersionId.trim().toLowerCase() : ''
  if (!floorId) {
    return {
      ok: false,
      reason: 'floor-unset',
      lines: [
        'The rollback floor is not set, so no version can be checked against it.',
        'release-floor.json needs a floorVersionId: the Cloudflare version id of the oldest build that is safe to roll back to.',
      ],
    }
  }
  if (!VERSION_ID.test(floorId)) {
    return {
      ok: false,
      reason: 'floor-invalid',
      lines: ['The floorVersionId in release-floor.json is not a version id. Fix the file before rolling back.'],
    }
  }

  const floorAt = firstSeen(deployments, floorId)
  if (floorAt === -1) {
    return {
      ok: false,
      reason: 'floor-missing',
      lines: [
        'The floor version is not in the deployments list, so this version cannot be compared with it.',
        'Check that release-floor.json has the right version id, and that you are logged in to the right Cloudflare account.',
      ],
    }
  }

  const targetAt = firstSeen(deployments, target)
  if (targetAt === -1) {
    return {
      ok: false,
      reason: 'target-unknown',
      lines: [
        'That version is not in the deployments list for this Worker.',
        `Run "npx ${WRANGLER} deployments list" and copy a version id from it.`,
      ],
    }
  }

  if (targetAt < floorAt) {
    const name = floor.floorName ? ` (${floor.floorName})` : ''
    const since = floor.since ? `, set on ${floor.since}` : ''
    return {
      ok: false,
      reason: 'below-floor',
      lines: [
        FLOOR_REFUSAL,
        `The floor is ${floorId}${name}${since}.`,
        'Builds before it can lose fields on save and cannot show your library, so the script will not roll back to one.',
        'Pick a version from the floor or later. Nothing was changed.',
      ],
    }
  }
  return { ok: true }
}

function parseArgs(args) {
  const options = { dryRun: false, deploymentsFile: null, target: null }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--deployments-file') {
      const value = args[++i]
      if (!value || value.startsWith('--')) return { error: 'Give a file path after --deployments-file.' }
      options.deploymentsFile = value
    } else if (arg.startsWith('--')) return { error: `Unknown option ${arg}.` }
    else if (options.target === null) options.target = arg
    else return { error: 'Give only one version id.' }
  }
  if (!options.target) return { error: 'Give the version id to roll back to.' }
  if (!VERSION_ID.test(options.target)) {
    return { error: 'That is not a version id. It looks like 3a5e1c2d-0b7f-4c1e-9d2a-6f8e4b7c1a90.' }
  }
  options.target = options.target.toLowerCase()
  // A saved list is for rehearsal. It must never lead to a real rollback.
  if (options.deploymentsFile) options.dryRun = true
  return { options }
}

export function rollbackWeb(args, deps = {}) {
  const {
    run = runCommand,
    readText = (path) => readFileSync(path, 'utf8'),
    floorPath = defaultFloorPath,
    report = console.error,
    say = console.log,
  } = deps

  function stop(...lines) {
    for (const line of lines) report(line)
    return 1
  }

  const { options, error } = parseArgs(args)
  if (error) return stop(error, USAGE)

  let floor
  try {
    floor = JSON.parse(readText(floorPath))
  } catch {
    return stop('Could not read release-floor.json. Run this from a Memoir checkout that has the file.')
  }

  let listing
  if (options.deploymentsFile) {
    try {
      listing = readText(options.deploymentsFile)
    } catch {
      return stop(`Could not read ${options.deploymentsFile}.`)
    }
  } else {
    const result = run('npx', ['--yes', WRANGLER, 'deployments', 'list'], { capture: true })
    if (result.status !== 0) return stop('Could not list the deployments. Nothing was rolled back.')
    listing = result.stdout
  }

  const deployments = parseDeployments(listing)
  if (deployments.length === 0) return stop('The deployments list was empty or could not be read. Nothing was rolled back.')

  const verdict = checkFloor({ floor, target: options.target, deployments })
  if (!verdict.ok) return stop(...verdict.lines)

  const command = `npx --yes ${WRANGLER} rollback ${options.target}`
  if (options.dryRun) {
    say(`Dry run. This version is at or after the rollback floor. Would run: ${command}`)
    return 0
  }

  say('This version is at or after the rollback floor. Wrangler will now ask you to confirm.')
  if (run('npx', ['--yes', WRANGLER, 'rollback', options.target]).status !== 0) {
    return stop('The rollback command failed or was not confirmed.')
  }
  return 0
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = rollbackWeb(process.argv.slice(2))
}
