// Phase 4d (docs/19 5.3): the migration fuzz, a fixed small number of seeds in both lock modes. `MEMOIR_FUZZ_SEEDS` and
// `MEMOIR_FUZZ_START` change it; for a long run use `npm run fuzz -- --seeds 5000` (app/scripts/fuzz.mjs).
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatFailure, lostNestedUnknown, runScenario, runSeed } from './library-fuzz.ts'
import { createRng, genScenario } from './library-fuzz-gen.ts'
import type { Scenario } from './library-fuzz-gen.ts'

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

// Seed 27 of the 5b run, shrunk to nothing and kept whole. The scrub dropped the pre-v4 copy of a memoir the person had removed and the
// duplicate-id salvage copy of its renamed survivor, which the library holds in a newer version: the oracle called that a loss because it
// only let a newer version of a renamed copy stand for the notice memoir's id, and because it compared the facts of `pre-v4` with the
// key of the old record instead of their label. Both are fixed in `library-fuzz.ts`. Each fix alone is enough for this scenario (the renamed survivor is custody under the first, the scrub exemption
// applies under the second), so it fails only with both undone; it pins the case, not each fix.
test('the scrub of a removed memoir whose renamed survivor was edited since is not a loss (seed 27)', { timeout: 60000 }, async () => {
  const scenario = JSON.parse(`{"seed":27,"lockMode":"locks","seedState":{"phase":"old","live":{"form":"v3","records":["just a string",{"id":"m1","createdAt":"2026-03-17T06:04:10.119Z","updatedAt":"2026-03-18T05:00:37.894Z","title":"Title m1-37894-624289141 ","summary":"Summary m1-37894-624289141 ","quote":"Quote m1-37894-624289141","tone":"editorial","theme":"noir-journal","notes":"Notes m1-37894-624289141 ","musicCue":"Station piano","assets":[{"id":"asset-1","name":"asset-1.jpg","dataUrl":"data:image/jpeg;base64,m1-37894-624289141p0QUJDQUJDQUJDQUJDQUJDQUJD","width":1164,"height":1276,"takenAt":"2026-02-17","unknownPhotoKey":{"nested":678}},{"id":"asset-2","name":"asset-2.jpg","dataUrl":"data:image/jpeg;base64,m1-37894-624289141p1QUJDQUJDQUJDQUJDQUJDQUJDQUJD","width":866,"height":1198}],"sections":[{"id":"section-1","assetId":"asset-1","caption":"Caption m1-37894-624289141","body":"Body m1-37894-624289141 word word word word "},{"id":"section-2","assetId":"asset-2","caption":"Caption m1-37894-624289141","body":"Body m1-37894-624289141 word word word word word word word word word word word word word word "}],"diagnostics":{"backend":"local-prototype","model":"unknown","reason":"Reason m1-37894-624289141"},"people":["Priya","Priya m1-37894-624289141"],"futureField":{"depth":{"value":"fut-m1-37894-624289141"}},"anotherUnknown":209},{"id":"m1","createdAt":"2026-05-06T06:24:41.785Z","updatedAt":"2026-05-07T22:10:46.391Z","title":"Title m1-46391-918659782 ","summary":"Summary m1-46391-918659782 ","quote":"Quote m1-46391-918659782","tone":"romantic","theme":"film-notes","notes":"Notes m1-46391-918659782 ","musicCue":"Station piano","assets":[{"id":"asset-1","name":"asset-1.jpg","dataUrl":"data:image/jpeg;base64,m1-46391-918659782p0QUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJD","width":937,"height":2703},{"id":"asset-2","name":"asset-2.jpg","dataUrl":"data:image/jpeg;base64,m1-46391-918659782p1QUJDQUJDQUJDQUJDQUJDQUJDQUJDQUJD","width":1596,"height":2281,"takenAt":"2026-03-10"},{"id":"asset-3","name":"asset-3.jpg","dataUrl":"data:image/jpeg;base64,m1-46391-918659782p2QUJDQUJDQUJD","width":834,"height":269,"takenAt":"2026-03-25"}],"sections":[{"id":"section-1","assetId":"asset-1","caption":"Caption m1-46391-918659782","body":"Body m1-46391-918659782 word word word word word word word word word "}],"diagnostics":{"backend":"local-prototype","model":"unknown","reason":"Reason m1-46391-918659782","unknownDiagKey":true},"feeling":"great","people":["Dad"],"capsuleOpenedOn":"2026-02-02","futureField":{"depth":{"value":"fut-m1-46391-918659782"}},"anotherUnknown":435}],"updatedAt":"2026-06-01T01:14:46.630Z"},"idbCorrupt":[],"inbox":[]},"actions":[{"op":"scrub"},{"op":"migrate","retry":false},{"op":"migrate","retry":false,"crash":{"kind":"before","n":3}},{"op":"imports"},{"op":"newSave","sel":0.2507},{"op":"newRemove","sel":0.9901},{"op":"open"}],"settle":{"held":"remove","removed":"none","oldDeleteAll":"keep"},"batch":25}`) as Scenario
  const result = await runScenario(scenario)
  assert.ok(result.stats.steps > 0)
})

// The other findings of the sweep after 5d, pinned (each fails on its own before its fix, in both lock modes). Seed 30632 (with restores) was a real bug:
// a scrub that ran before the first retire dropped the removed id from its lists, and the retire then copied the removed memoir into `pre-v4`
// (fixed in `library-imports.ts`, test there). Seeds 21830 and 22558 (plain generator) were a gap of the oracle: on a record the imports replaced,
// an unknown key nested in a photo or a section that both versions had keeps the stored record's value (the pass-through's rule), and the oracle
// expected the newer version's. Seed 71085 (default generator) was another gap of the oracle: a stale build that does not know a field wrote a removed
// copy's original version again without it, which the imports skip by the copy's time and the oracle did not count as the removed memoir. The first
// fix of that counted every killed copy, so seed 90740 (a Delete all, then Add on the held memoirs) failed in turn: only a copy removed one at a time counts.
// Seed 110566 (no stories) was a real bug again: a stale localStorage copy that is held for the person's answer did not put the removed memoir it holds on the scrub list.
// Seed 400202 (restores) was a gap of the oracle: Add brings a held, edited notice memoir back under its library id, and only its old id was revived.
// Seed 300744 (default generator) was the same gap the other way round: an edit of the notice older than the removal of its library copy is kept out by that copy's tombstone.
test('the sweep after 5d: seeds 30632 (restores), 21830, 22558 and 110566 (no stories), 71085, 300744, 90740 and 400202 (restores) pass in both lock modes', { timeout: 120000 }, async () => {
  for (const lockMode of ['locks', 'lease'] as const) {
    for (const [seed, options] of [[30632, { restore: true }], [21830, { stories: false }], [22558, { stories: false }], [110566, { stories: false }], [71085, {}], [300744, {}], [90740, { restore: true }], [400202, { restore: true }]] as const) {
      const outcome = await runSeed(seed, lockMode, (value) => genScenario(value, options))
      assert.ok(outcome.ok, outcome.ok ? '' : `seed ${seed} (${lockMode})\n${formatFailure(outcome.failure)}`)
    }
  }
})

// Seed 24092 of the sweep after 5d (both lock modes). An older build's Delete all raised the notice, then a new Delete all stopped after its
// first commit, and the answer "Keep" rejected with a plain Error ("A Delete all has not finished yet"). It is the typed
// `LibraryClearPendingError` now, which the fuzz expects (a plain Error is still a failure): a refusal the facade can word.
test('Keep on the older-Delete-all notice while a new Delete all is pending is a typed refusal (seed 24092)', { timeout: 60000 }, async () => {
  for (const lockMode of ['locks', 'lease'] as const) {
    const result = await runScenario(genScenario(24092, { lockMode }))
    const answered = result.trace.filter((line) => /answerOldDeleteAll/.test(String(line)))
    assert.ok(answered.some((line) => /LibraryClearPendingError/.test(String(line))), `${lockMode}: the answer was refused while the Delete all was pending\n${result.trace.join('\n')}`)
    assert.ok((result.stats.threw.LibraryClearPendingError ?? 0) > 0, lockMode)
  }
})

// The oracle for the imports' replace: the stored record's unknown nested keys must survive when the entry was merged (round 1 review of the sweep after 5d).
test('lostNestedUnknown: an unknown key of a stored photo, section or music track must survive an edit of the entry', () => {
  const stored = {
    assets: [{ id: 'asset-1', name: 'a.jpg', dataUrl: 'data:1', secretAsset: 'keep me' }, { id: 'asset-2', name: 'b.jpg', dataUrl: 'data:2' }],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'c', body: 'b', hiddenSection: 7 }],
    musicTrack: { kind: 'upload', name: 'm', dataUrl: 'data:m', secretTrack: [1] },
  }
  const merged = () => ({
    assets: [{ id: 'asset-1', name: 'renamed.jpg', dataUrl: 'data:1', secretAsset: 'keep me' }, { id: 'asset-2', name: 'b.jpg', dataUrl: 'data:2' }],
    sections: [{ id: 'section-1', assetId: 'asset-1', caption: 'edited caption', body: 'b', hiddenSection: 7 }],
    musicTrack: { kind: 'upload', name: 'm2', dataUrl: 'data:m', secretTrack: [1] },
  })
  assert.equal(lostNestedUnknown(stored, merged()), null, 'edited known fields, every unknown key kept')
  const noPhotoKey = merged()
  delete (noPhotoKey.assets[0] as Record<string, unknown>).secretAsset
  assert.match(lostNestedUnknown(stored, noPhotoKey) ?? '', /assets\[asset-1\] key secretAsset/)
  const noSectionKey = merged()
  delete (noSectionKey.sections[0] as Record<string, unknown>).hiddenSection
  assert.match(lostNestedUnknown(stored, noSectionKey) ?? '', /sections\[section-1\] key hiddenSection/)
  const noTrackKey = merged()
  delete (noTrackKey.musicTrack as Record<string, unknown>).secretTrack
  assert.match(lostNestedUnknown(stored, noTrackKey) ?? '', /musicTrack key secretTrack/)
  const otherValue = merged()
  ;(otherValue.assets[0] as Record<string, unknown>).secretAsset = 'newer'
  assert.match(lostNestedUnknown(stored, otherValue) ?? '', /secretAsset/, 'the stored value wins, not the newer version\'s')
  // Not the same entry any more: a replaced photo (another data string), a repeated id, a new music track. The edit is written as it is.
  const swapped = merged()
  swapped.assets[0] = { id: 'asset-1', name: 'x.jpg', dataUrl: 'data:other' } as never
  swapped.musicTrack = { kind: 'upload', name: 'm', dataUrl: 'data:other' } as never
  assert.equal(lostNestedUnknown(stored, swapped), null)
  const repeated = merged()
  repeated.sections.push({ id: 'section-1', assetId: 'asset-2', caption: 'dup', body: '' } as never)
  assert.equal(lostNestedUnknown(stored, repeated), null)
})
