import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const branch = 'deploy/step-1'
const allowedStatus = new Set([
  ' M mobile/ios/App/CapApp-SPM/Package.swift',
  ' M mobile/scripts/run-android-emulator-smoke.sh',
])
const cwd = fileURLToPath(new URL('../', import.meta.url))

function runCommand(command, args) {
  const git = command === 'git'
  const options = { cwd, encoding: 'utf8', stdio: git ? 'pipe' : 'inherit' }

  if (!git && process.platform === 'win32') {
    return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', command, ...args], options)
  }
  return spawnSync(command, args, options)
}

export function deployWeb(args, run = runCommand, report = console.error) {
  function stop(message) {
    report(message)
    return 1
  }

  const dryRun = args.length === 1 && args[0] === '--dry-run'
  if (args.length && !dryRun) return stop('Use only --dry-run or no arguments.')

  const currentBranch = run('git', ['branch', '--show-current'])
  if (currentBranch.status !== 0) return stop('Could not check the Git branch.')
  if (currentBranch.stdout.trim() !== branch) return stop(`Switch to branch ${branch}.`)

  const status = run('git', ['status', '--porcelain', '--untracked-files=all'])
  if (status.status !== 0) return stop('Could not check Git status.')
  for (const entry of status.stdout.split(/\r?\n/).filter(Boolean)) {
    if (!allowedStatus.has(entry)) return stop('The working tree has changes.')
    const diff = run('git', ['diff', '--ignore-cr-at-eol', '--quiet', '--', entry.slice(3)])
    if (diff.status !== 0) return stop(`Could not confirm line-ending-only changes in ${entry.slice(3)}.`)
  }

  if (run('git', ['fetch', 'origin']).status !== 0) return stop('Could not fetch origin.')

  const head = run('git', ['rev-parse', 'HEAD'])
  if (head.status !== 0) return stop('Could not resolve HEAD.')
  const remote = run('git', ['rev-parse', `origin/${branch}`])
  if (remote.status !== 0) return stop(`Could not resolve origin/${branch}.`)
  if (head.stdout.trim() !== remote.stdout.trim()) return stop(`HEAD must match origin/${branch}.`)

  if (run('npm', ['run', 'build']).status !== 0) return stop('The build failed.')

  const deployArgs = ['--yes', 'wrangler@4.170.0', 'deploy']
  if (dryRun) deployArgs.push('--dry-run')
  if (run('npx', deployArgs).status !== 0) return stop('The deploy command failed.')
  return 0
}

// Works on every Node version, so an older Node can never skip the checks and still report success.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = deployWeb(process.argv.slice(2))
}
