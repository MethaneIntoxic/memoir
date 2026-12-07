import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

// Web rollback with a floor. See docs/19-storage-that-grows.md, section 3.8.
//
//   npm run rollback:web -- <versionId> [--dry-run] [--version-file <path>] [--floor-file <path>]
//
// The floor is the oldest web build that can still show the library safely. A version is refused when it
// was CREATED before the floor version. Age comes from the version's own creation time (`wrangler versions
// view <id> --json`, metadata.created_on), not from the deployments list: that list shows only the 10
// newest deployments, and a rollback or a secret change adds a deployment, so the floor would fall out of it.
//
// --dry-run runs every check and prints the command it would run, but never rolls back.
// --version-file reads a saved `versions view --json` output instead of asking Cloudflare (offline
//   rehearsal) and always implies --dry-run.
// --floor-file uses another floor file for a rehearsal. Only allowed with --dry-run or --version-file.

export const WRANGLER = 'wrangler@4.170.0'
export const FLOOR_REFUSAL =
  'This version is older than the rollback floor. Older versions cannot show your library safely.'

const cwd = fileURLToPath(new URL('../', import.meta.url))
const defaultFloorPath = fileURLToPath(new URL('../release-floor.json', import.meta.url))
const FLOOR_IN_GIT = 'release-floor.json'
const FETCH_TIMEOUT_MS = 20000
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const VERSION_ID = new RegExp(`^${UUID}$`, 'i')
const USAGE =
  'Usage: npm run rollback:web -- <versionId> [--dry-run] [--version-file <path>] [--floor-file <path>]'
// Matches colour codes such as ESC[90m, which wrangler prints when FORCE_COLOR is set.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

// capture: collect stdout so it can be parsed. quiet: also hide stderr (used for git probes).
// unattended: no stdin, no prompts and a time limit (timeoutMs), so a hidden prompt cannot hang the script.
function runCommand(command, args, { capture = false, quiet = false, unattended = false, timeoutMs } = {}) {
  const options = {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['inherit', 'pipe', quiet ? 'pipe' : 'inherit'] : 'inherit',
  }
  if (unattended) {
    options.stdio = ['ignore', 'pipe', 'pipe']
    options.timeout = timeoutMs
    options.env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }
  }
  if (process.platform === 'win32') {
    return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', command, ...args], options)
  }
  return spawnSync(command, args, options)
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '')
}

// The floor time must be a full UTC time with a Z, like 2026-11-20T10:03:41.118Z. A loose value such as
// "2026-11-20" or one with an offset would be read in some other zone and quietly move the floor.
const UTC_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/
export const FLOOR_TIME_TOLERANCE_MS = 1000

function parseUtcTime(value) {
  return typeof value === 'string' && UTC_TIME.test(value) ? parseTime(value) : null
}

function parseTime(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : time
}

// Reads the output of `wrangler versions view <id> --json`: { id, metadata: { created_on, ... }, ... }.
// Tolerates colour codes and any text printed around the JSON object. Returns { id, createdOn } with
// createdOn in milliseconds, or null when the output has no readable id and creation time.
export function parseVersion(output) {
  const text = stripAnsi(output)
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  let data
  try {
    data = JSON.parse(text.slice(start, end + 1))
  } catch {
    return null
  }
  const id = typeof data?.id === 'string' ? data.id.trim().toLowerCase() : ''
  const createdOn = parseTime(data?.metadata?.created_on)
  if (!VERSION_ID.test(id) || createdOn === null) return null
  return { id, createdOn }
}

// Checks that the floor file is usable. Returns { ok: true, floorId, floorTime } or { ok: false, reason, lines }.
// Fails closed when the id or the creation time is missing.
export function validateFloor(floor) {
  const floorId = typeof floor?.floorVersionId === 'string' ? floor.floorVersionId.trim().toLowerCase() : ''
  if (!floorId) {
    return {
      ok: false,
      reason: 'floor-unset',
      lines: [
        'The rollback floor is not set, so this version cannot be checked against it.',
        'Before release 3 there is no floor, so use the rollback in docs/18: npx wrangler@4.170.0 rollback <id>',
      ],
    }
  }
  const floorTime = parseUtcTime(floor.floorCreatedOn)
  if (!VERSION_ID.test(floorId) || floorTime === null) {
    return {
      ok: false,
      reason: 'floor-invalid',
      lines: [
        'release-floor.json needs both a floorVersionId (a version id) and a floorCreatedOn (the time that version was created, in UTC with a Z, like 2026-11-20T10:03:41.118Z).',
        'Fix the file before rolling back. Nothing was changed.',
      ],
    }
  }
  return { ok: true, floorId, floorTime }
}

// Pure check of one target ({ id, createdOn in ms }) against a floor. Returns { ok: true, floorId,
// floorName } or { ok: false, reason, lines } where lines explain the refusal in plain words.
export function checkFloor({ floor, target }) {
  const valid = validateFloor(floor)
  if (!valid.ok) return valid
  const { floorId, floorTime } = valid
  if (!target || !VERSION_ID.test(target.id ?? '') || typeof target.createdOn !== 'number') {
    return {
      ok: false,
      reason: 'target-unknown',
      lines: ['Could not tell when that version was created, so it cannot be compared with the floor. Nothing was changed.'],
    }
  }

  if (target.id !== floorId && target.createdOn < floorTime) {
    const name = floor.floorName ? ` (${floor.floorName})` : ''
    const since = floor.since ? `, set on ${floor.since}` : ''
    return {
      ok: false,
      reason: 'below-floor',
      lines: [
        FLOOR_REFUSAL,
        `The floor is ${floorId}${name}, created ${floor.floorCreatedOn}${since}. That version was created ${new Date(target.createdOn).toISOString()}.`,
        'Builds before the floor can lose fields on save and cannot show your library, so the script will not roll back to one.',
        'Pick a version created at or after the floor. Nothing was changed.',
      ],
    }
  }
  return { ok: true, floorId, floorName: floor.floorName ?? '' }
}

// Compares the local floor with the one on origin/master. Returns 'same', 'newer-on-origin' or 'unknown'.
// 'unknown' means origin could not be read; the caller warns instead of refusing.
export function compareWithOrigin(localFloor, originText) {
  let origin
  try {
    origin = JSON.parse(originText)
  } catch {
    return 'unknown'
  }
  const originId = typeof origin?.floorVersionId === 'string' ? origin.floorVersionId.trim().toLowerCase() : ''
  const localId = typeof localFloor?.floorVersionId === 'string' ? localFloor.floorVersionId.trim().toLowerCase() : ''
  if (!originId) return 'same' // origin has no floor yet, so it cannot be newer than ours
  if (originId === localId) return 'same'
  const originTime = parseUtcTime(origin.floorCreatedOn)
  const localTime = parseUtcTime(localFloor?.floorCreatedOn)
  if (originTime === null) return 'unknown'
  if (!localId || localTime === null) return 'newer-on-origin'
  return originTime > localTime ? 'newer-on-origin' : 'same'
}

function parseArgs(args) {
  const options = { dryRun: false, versionFile: null, floorFile: null, target: null }
  const takeValue = (name, index) => {
    const value = args[index]
    return !value || value.startsWith('--') ? { error: `Give a file path after ${name}.` } : { value }
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--version-file' || arg === '--floor-file') {
      const { value, error } = takeValue(arg, ++i)
      if (error) return { error }
      if (arg === '--version-file') options.versionFile = value
      else options.floorFile = value
    } else if (arg.startsWith('--')) return { error: `Unknown option ${arg}.` }
    else if (options.target === null) options.target = arg
    else return { error: 'Give only one version id.' }
  }
  if (!options.target) return { error: 'Give the version id to roll back to.' }
  if (!VERSION_ID.test(options.target)) {
    return { error: 'That is not a version id. It looks like 3a5e1c2d-0b7f-4c1e-9d2a-6f8e4b7c1a90.' }
  }
  options.target = options.target.toLowerCase()
  // A saved version is for rehearsal. It must never lead to a real rollback.
  if (options.versionFile) options.dryRun = true
  if (options.floorFile && !options.dryRun) {
    return { error: '--floor-file is only for rehearsals. Use it with --dry-run or --version-file.' }
  }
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
    floor = JSON.parse(readText(options.floorFile ?? floorPath))
  } catch {
    return stop('Could not read the floor file (release-floor.json). Run this from a Memoir checkout that has it.')
  }

  // The floor comes from this checkout. A stale checkout could hold an old floor, so compare it with
  // origin/master where git can tell us. A rehearsal floor file is never compared.
  if (!options.floorFile) {
    // Offline rehearsals skip the fetch. Otherwise, a failed or timed-out fetch means the cached
    // origin/master may be stale, so it is not trusted.
    const fetched = options.versionFile
      ? true
      : run('git', ['fetch', 'origin', 'master'], { capture: true, quiet: true, unattended: true, timeoutMs: FETCH_TIMEOUT_MS })?.status === 0
    const origin = fetched ? run('git', ['show', `origin/master:${FLOOR_IN_GIT}`], { capture: true, quiet: true }) : null
    const state = origin?.status === 0 ? compareWithOrigin(floor, origin.stdout) : 'unknown'
    if (state === 'newer-on-origin') {
      return stop(
        'origin/master has a newer rollback floor than this checkout.',
        'Update this checkout (git pull) and run the script again. Nothing was changed.',
      )
    }
    if (state === 'unknown' && typeof floor?.floorVersionId === 'string' && floor.floorVersionId) {
      report('Warning: could not compare this checkout\'s floor with origin/master. Make sure this checkout is up to date.')
    }
  }

  // Nothing below needs Cloudflare if the floor itself is unusable.
  const usable = validateFloor(floor)
  if (!usable.ok) return stop(...usable.lines)

  let output
  if (options.versionFile) {
    try {
      output = readText(options.versionFile)
    } catch {
      return stop(`Could not read ${options.versionFile}.`)
    }
  } else {
    say('Looking up the version (wrangler may ask you to log in)...')
    const result = run('npx', ['--yes', WRANGLER, 'versions', 'view', options.target, '--json'], { capture: true })
    if (result.status !== 0) return stop('Could not look up that version. Nothing was rolled back.')
    output = result.stdout
  }

  // Check the floor itself against Cloudflare: it catches a wrong id, a wrong account, or a time that was
  // copied wrongly. Rehearsals (a saved version or a floor file) have no Cloudflare to ask.
  if (!options.versionFile && !options.floorFile) {
    const floorResult = run('npx', ['--yes', WRANGLER, 'versions', 'view', usable.floorId, '--json'], { capture: true })
    const floorVersion = floorResult.status === 0 ? parseVersion(floorResult.stdout) : null
    if (!floorVersion) {
      return stop('Could not look up the floor version in Cloudflare, so the floor cannot be confirmed. Nothing was rolled back.')
    }
    if (floorVersion.id !== usable.floorId || Math.abs(floorVersion.createdOn - usable.floorTime) > FLOOR_TIME_TOLERANCE_MS) {
      return stop(
        'release-floor.json does not match Cloudflare: the floor version is missing, belongs to another Worker, or has a different creation time.',
        'Fix release-floor.json (floorVersionId and floorCreatedOn). Nothing was changed.',
      )
    }
  }

  const target = parseVersion(output)
  if (!target) return stop('Could not read the version details. Nothing was rolled back.')
  if (target.id !== options.target) {
    return stop('The version details are for a different version than the one you asked for. Nothing was rolled back.')
  }

  const verdict = checkFloor({ floor, target })
  if (!verdict.ok) return stop(...verdict.lines)

  const floorLabel = `${verdict.floorId}${verdict.floorName ? ` (${verdict.floorName})` : ''}`
  const command = `npx --yes ${WRANGLER} rollback ${options.target}`
  if (options.dryRun) {
    say(`Dry run. This version was created at or after the rollback floor ${floorLabel}. Would run: ${command}`)
    return 0
  }

  say(`This version was created at or after the rollback floor ${floorLabel}. Wrangler will now ask you to confirm.`)
  if (run('npx', ['--yes', WRANGLER, 'rollback', options.target]).status !== 0) {
    return stop('The rollback command failed.')
  }
  // Wrangler exits 0 even when the confirmation is declined, so do not claim success here.
  say('The rollback command has finished. Check the output above for "has been deployed". If it is not there, nothing changed.')
  return 0
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = rollbackWeb(process.argv.slice(2))
}
