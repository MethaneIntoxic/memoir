// The long run of the migration fuzz (docs/19 5.3). `npm run fuzz -- --seeds 5000 --start 1 [--lock locks|lease|both]`.
// The options are listed at the top of src/memoir/library-fuzz-cli.ts. The normal `npm test` runs a few dozen seeds of the same
// fuzz (src/memoir/library-fuzz.test.ts); `MEMOIR_FUZZ_SEEDS` and `MEMOIR_FUZZ_START` change that count.
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const setup = pathToFileURL(path.join(appDir, 'scripts/test-setup.mjs')).href
const result = spawnSync(
  process.execPath,
  ['--import', setup, '--max-old-space-size=4096', path.join(appDir, 'src/memoir/library-fuzz-cli.ts'), ...process.argv.slice(2)],
  { cwd: appDir, stdio: 'inherit' },
)
if (result.error) {
  console.error(`fuzz: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
