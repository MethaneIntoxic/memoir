// The long run of the migration fuzz (docs/19 5.3, "As built (4d)"): `npm run fuzz -- --seeds 5000 --start 1`. Not a test file: it is
// started by `scripts/fuzz.mjs`, which loads the same preload as the tests.
//
//   --seeds N        how many seeds (default 200)
//   --start S        the first seed (default 1)
//   --lock MODE      locks, lease or both (default both)
//   --actions N      a fixed number of actions per scenario (default: the generator picks 4 to 25)
//   --stop N         stop after N failing seeds (default 5)
//   --no-stories     leave out the scripted sequences (a stale tab saving an edit, and so on) that the generator adds to about 60% of the seeds
//   --restore        add one to three restores of a backup (5b, library.merge with tombstones ignored) among the actions of every scenario
//   --no-shrink      print the failing scenario as it was generated
//   --verbose        print the shrunk scenario as JSON, and a line per seed
import { formatFailure, runSeed } from './library-fuzz.ts'
import { genScenario } from './library-fuzz-gen.ts'
import type { LockMode } from './library-fuzz-gen.ts'

function option(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] !== undefined ? process.argv[at + 1] : fallback
}

const flag = (name: string) => process.argv.includes(`--${name}`)

const seeds = Number(option('seeds', '200'))
const start = Number(option('start', '1'))
const lock = option('lock', 'both')
const actions = process.argv.includes('--actions') ? Number(option('actions', '0')) : undefined
const stopAfter = Number(option('stop', '5'))
// What a replay needs besides the seed and the lock mode.
const replayFlags = [flag('no-stories') ? '--no-stories' : '', flag('restore') ? '--restore' : '', actions !== undefined ? `--actions ${actions}` : ''].filter(Boolean).join(' ')
const modes: LockMode[] = lock === 'locks' ? ['locks'] : lock === 'lease' ? ['lease'] : ['locks', 'lease']

let failures = 0
let steps = 0
let crashes = 0
let commits = 0
let blocked = 0
const threw: Record<string, number> = {}
const events: Record<string, number> = {}
const began = Date.now()
let ran = 0

for (let seed = start; seed < start + seeds && failures < stopAfter; seed += 1) {
  for (const mode of modes) {
    const outcome = await runSeed(seed, mode, (value) => genScenario(value, { actions, stories: !flag('no-stories'), restore: flag('restore') }), { shrink: !flag('no-shrink') })
    ran += 1
    if (outcome.ok) {
      steps += outcome.result.stats.steps
      crashes += outcome.result.stats.crashes
      commits += outcome.result.stats.commits
      blocked += outcome.result.stats.blocked
      for (const [name, count] of Object.entries(outcome.result.stats.threw)) threw[name] = (threw[name] ?? 0) + count
      for (const [name, count] of Object.entries(outcome.result.stats.events)) events[name] = (events[name] ?? 0) + count
      if (flag('verbose')) console.log(`seed ${seed} ${mode}: ok (${outcome.result.stats.steps} steps, ${outcome.result.stats.crashes} crashes)`)
    } else {
      failures += 1
      console.log(`${formatFailure(outcome.failure, flag('verbose'), replayFlags)}\n`)
    }
  }
  if ((seed - start + 1) % 100 === 0) console.log(`... ${seed - start + 1} seeds, ${failures} failing, ${Math.round((Date.now() - began) / 1000)} s`)
}

console.log(`fuzz: ${ran} runs (${seeds} seeds from ${start}, locks: ${modes.join(' and ')}), ${failures} failing, ${steps} actions, ${crashes} crashes, ${commits} commits, ${blocked} blocked migrations, ${Math.round((Date.now() - began) / 1000)} s`)
console.log(`fuzz: rejections the actions ended with: ${JSON.stringify(threw)}`)
console.log(`fuzz: covered: ${JSON.stringify(Object.fromEntries(Object.entries(events).sort(([left], [right]) => left.localeCompare(right))))}`)
process.exit(failures ? 1 : 0)
