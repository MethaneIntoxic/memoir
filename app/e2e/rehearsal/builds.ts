import { execFile } from 'node:child_process'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const repo = path.resolve(app, '..')

export const BUILDS_DIR = path.join(app, 'node_modules/.tmp/rehearsal')

/** The builds that came before this one, taken from git history and built with today's node_modules. */
const OLD_BUILDS = {
  // deploy/step-1, the live build: no lock, rewrites the whole list it holds in memory.
  step1: 'fb40176',
  // Step 2 with the pass-through (P1a), below the rollback floor of Release B.
  p1a: '4816db7',
  // The feature batch with the sealed envelope (release 3 of 3.8): no `memoir.library` code at all.
  batch: '5dbdf4c',
}

export type BuildName = keyof typeof OLD_BUILDS | 'a' | 'b'

export const buildDir = (name: BuildName) => path.join(BUILDS_DIR, name)

async function vite(cwd: string, name: BuildName, config?: string): Promise<void> {
  const bin = path.join(app, 'node_modules/vite/bin/vite.js')
  const args = [bin, 'build', '--logLevel', 'warn', '--outDir', buildDir(name), '--emptyOutDir', ...(config ? ['--config', config] : [])]
  await run(process.execPath, args, { cwd, maxBuffer: 16 * 1024 * 1024 })
}

/** An old commit's `app` and `packages` in a new temporary folder, built there with a link to today's node_modules. */
async function buildOld(name: keyof typeof OLD_BUILDS): Promise<void> {
  const commit = OLD_BUILDS[name]
  const work = await mkdtemp(path.join(tmpdir(), `memoir-rehearsal-${name}-`))
  try {
    const tar = path.join(work, 'source.tar')
    try {
      await run('git', ['archive', '--output', tar, commit, 'app', 'packages'], { cwd: repo })
    } catch (error) {
      throw new Error(`rehearsal: commit ${commit} (${name}) is not in this checkout. Run: git fetch origin master deploy/step-1`, { cause: error })
    }
    await run('tar', ['-xf', tar, '-C', work])
    await symlink(path.join(app, 'node_modules'), path.join(work, 'app/node_modules'), 'dir')
    await vite(path.join(work, 'app'), name)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export default async function buildAll(): Promise<void> {
  await Promise.all([
    vite(app, 'a'),
    vite(app, 'b', path.join(app, 'e2e/rehearsal/vite.migrate.config.ts')),
    ...(Object.keys(OLD_BUILDS) as Array<keyof typeof OLD_BUILDS>).map(buildOld),
  ])
}
