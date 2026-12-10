// Phase 4d (docs/19 5.3): the migration fuzz, a fixed small number of seeds in both lock modes. `MEMOIR_FUZZ_SEEDS` and
// `MEMOIR_FUZZ_START` change it; for a long run use `npm run fuzz -- --seeds 5000` (app/scripts/fuzz.mjs).
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatFailure, runScenario, runSeed } from './library-fuzz.ts'
import { createRng, genScenario } from './library-fuzz-gen.ts'

const SEEDS = Number(process.env.MEMOIR_FUZZ_SEEDS ?? 50)
const START = Number(process.env.MEMOIR_FUZZ_START ?? 1)

for (const lockMode of ['locks', 'lease'] as const) {
  test(`migration fuzz, ${lockMode === 'locks' ? 'with Web Locks' : 'without Web Locks (lease)'}: ${SEEDS} seeds from ${START}`, { timeout: 240000 }, async () => {
    const failures: string[] = []
    for (let seed = START; seed < START + SEEDS; seed += 1) {
      const outcome = await runSeed(seed, lockMode, (value) => genScenario(value))
      if (!outcome.ok) {
        failures.push(formatFailure(outcome.failure))
        if (failures.length >= 3) break
      }
    }
    assert.equal(failures.length, 0, `\n${failures.join('\n\n')}`)
  })
}

// 5b: the same fuzz with restores of a backup among the actions (library.merge, tombstones ignored). Off by default in the generator so that a
// seed means the same run as before; on here for a smaller number of seeds.
for (const lockMode of ['locks', 'lease'] as const) {
  test(`migration fuzz with restores, ${lockMode === 'locks' ? 'with Web Locks' : 'without Web Locks (lease)'}: ${Math.min(SEEDS, 30)} seeds from ${START}`, { timeout: 240000 }, async () => {
    const failures: string[] = []
    let restores = 0
    for (let seed = START; seed < START + Math.min(SEEDS, 30); seed += 1) {
      const outcome = await runSeed(seed, lockMode, (value) => genScenario(value, { restore: true }))
      if (outcome.ok) restores += outcome.result.trace.filter((line) => /newRestore/.test(String(line))).length
      else {
        failures.push(formatFailure(outcome.failure))
        if (failures.length >= 3) break
      }
    }
    assert.equal(failures.length, 0, `\n${failures.join('\n\n')}`)
    assert.ok(restores > 0, 'the scenarios hold restores')
  })
}

test('the generator is a pure function of the seed', () => {
  const one = JSON.stringify(genScenario(77))
  assert.equal(JSON.stringify(genScenario(77)), one)
  assert.notEqual(JSON.stringify(genScenario(78)), one)
  // Restores are added from their own stream: without them a seed is the scenario it always was, with them it only has more actions.
  const plain = genScenario(77)
  const withRestores = genScenario(77, { restore: true })
  assert.equal(JSON.stringify(genScenario(77, { restore: false })), one)
  assert.deepEqual(withRestores.actions.filter((action) => action.op !== 'newRestore'), plain.actions)
  assert.ok(withRestores.actions.some((action) => action.op === 'newRestore'))
  const rng = createRng(5)
  assert.ok(rng.next() >= 0)
})

// Seeds replay exactly: the world's clock, timers and ids are the run's own, and a page that died stays dead. These are the seeds
// that used to differ between runs (a real `new Date()` in old builds, real timeouts, a turn-count drain after a crash).
test('a seed replays exactly: the same trace and the same counts, twice, in both lock modes', { timeout: 120000 }, async () => {
  let crashes = 0
  for (const lockMode of ['locks', 'lease'] as const) {
    for (const seed of [202, 207, 214, 304, 12]) {
      const first = await runScenario(genScenario(seed, { lockMode }))
      const second = await runScenario(genScenario(seed, { lockMode }))
      assert.deepEqual(second.trace, first.trace, `seed ${seed} (${lockMode}): the trace differs between two runs`)
      assert.deepEqual(second.stats, first.stats, `seed ${seed} (${lockMode}): the counts differ between two runs`)
      crashes += first.stats.crashes
    }
  }
  assert.ok(crashes > 0, 'the replayed seeds include a crash')
})
