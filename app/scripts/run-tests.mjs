// Runs every `src/**/*.test.ts` file with `node --test`, so a new test file cannot be forgotten.
//
// Why a script and not a one-line `node --test ...` in package.json:
//  - The tests run without a process per file (test isolation "none"), but Node renamed that flag.
//    Node 22 only knows `--experimental-test-isolation=none` and rejects `--test-isolation=none`
//    ("bad option"); Node 24 and later use `--test-isolation=none`. This picks whichever the running
//    Node accepts, so the same command works on both.
//  - The `.ts` test files rely on Node's built-in type stripping (on by default from Node 22.18).
//
// Extra arguments are passed through to `node --test`, e.g. `npm test -- --test-name-pattern=palette`.
// If any argument ends in `.test.ts`, only the `.test.ts` files named are run instead of every file:
// `npm test -- src/memoir/ids.test.ts`.
import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`run-tests: Memoir's tests need Node 22.18 or newer (this is ${process.version}); see .nvmrc`)
  process.exit(1)
}

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const named = args.filter((arg) => arg.endsWith('.test.ts'))
const options = args.filter((arg) => !named.includes(arg))

const files = named.length > 0
  ? named
  : readdirSync(path.join(appDir, 'src'), { recursive: true })
    .map((file) => `src/${String(file).split(path.sep).join('/')}`)
    .filter((file) => file.endsWith('.test.ts'))
    .sort()

if (files.length === 0) {
  console.error('run-tests: no src/**/*.test.ts files found')
  process.exit(1)
}

const accepts = (flag) =>
  spawnSync(process.execPath, [flag, '--eval', ''], { stdio: 'ignore' }).status === 0
const isolationFlag = ['--test-isolation=none', '--experimental-test-isolation=none'].find(accepts)

if (!isolationFlag) {
  console.error(`run-tests: Node ${process.version} accepts neither --test-isolation=none nor --experimental-test-isolation=none`)
  process.exit(1)
}

// scripts/test-setup.mjs runs first in the test process: Blob reads and crypto.subtle.digest() settle in a
// later task, as in a browser (set MEMOIR_NODE_ASYNC=1 for Node's own timing).
const setup = pathToFileURL(path.join(appDir, 'scripts/test-setup.mjs')).href

const result = spawnSync(
  process.execPath,
  ['--import', setup, '--test', isolationFlag, ...options, ...files],
  { cwd: appDir, stdio: 'inherit' },
)

if (result.error) {
  console.error(`run-tests: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
