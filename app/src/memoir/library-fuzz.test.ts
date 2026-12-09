// Phase 4d (docs/19 5.3): the migration fuzz, a fixed small number of seeds in both lock modes. `MEMOIR_FUZZ_SEEDS` and
// `MEMOIR_FUZZ_START` change it; for a long run use `npm run fuzz -- --seeds 5000` (app/scripts/fuzz.mjs).
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatFailure, runSeed } from './library-fuzz.ts'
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

test('the generator is a pure function of the seed', () => {
  const one = JSON.stringify(genScenario(77))
  assert.equal(JSON.stringify(genScenario(77)), one)
  assert.notEqual(JSON.stringify(genScenario(78)), one)
  const rng = createRng(5)
  assert.ok(rng.next() >= 0)
})
