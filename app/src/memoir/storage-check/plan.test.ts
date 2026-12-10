// The room rule of the checks (plan.ts): before a check writes scratch data it says the most it will write, and runs only where the
// room left is at least three times that. Pure tests here; run.test.ts has the same rule driving the real runner.

import assert from 'node:assert/strict'
import test from 'node:test'
import { mb } from './measure-core.mjs'
import { chooseWithinRoom, memoirCandidates, PHOTO_BYTES, plannedLibraryBytes, plannedWallBytes, readRoom, ROOM_FACTOR, wallCandidates, describeUsageWait, waitForUsageBackTo, type Room } from './plan.ts'

const MB = 1000 * 1000
const known = (freeMb: number, usedMb = 10): Room => ({ known: true, usage: usedMb * MB, quota: (freeMb + usedMb) * MB, free: freeMb * MB })

test('the plans: a migration writes the old record and the new library, the size probe its largest step', () => {
  assert.equal(plannedLibraryBytes(120, 10), 2 * 120 * 10 * PHOTO_BYTES)
  assert.equal(plannedWallBytes([8, 16, 128]), 128 * 1024 * 1024)
  assert.equal(plannedWallBytes([]), 0)
  assert.equal(ROOM_FACTOR, 3)
})

test('a check that fits three times over runs as asked', () => {
  const choice = chooseWithinRoom(known(5000), memoirCandidates(120, 10), 'the migration check')
  assert.equal(choice.chosen?.value, 120)
  assert.equal(choice.shrunk, false)
  assert.equal(choice.needsConfirm, false)
  assert.match(choice.lines.join('\n'), new RegExp(`plans to write at most ${mb(plannedLibraryBytes(120, 10))}`))
  assert.match(choice.lines.join('\n'), new RegExp(`enough room \\(it needs ${mb(plannedLibraryBytes(120, 10) * 3)} left\\)`))
})

test('exactly three times the plan is enough and a byte less is not', () => {
  const plan = plannedLibraryBytes(5, 10)
  const at = (free: number): Room => ({ known: true, usage: 0, quota: free, free })
  assert.equal(chooseWithinRoom(at(plan * 3), memoirCandidates(5, 10), 'x').chosen?.value, 5)
  assert.equal(chooseWithinRoom(at(plan * 3 - 1), memoirCandidates(5, 10), 'x').chosen, null)
})

test('a check that does not fit is made smaller, and the report says what it was made', () => {
  // 120 memoirs need 792 MB, 100 need 660, 50 need 330, 25 need 165: with 200 MB left it is 25.
  const choice = chooseWithinRoom(known(200), memoirCandidates(120, 10), 'the migration check')
  assert.equal(choice.chosen?.value, 25)
  assert.equal(choice.shrunk, true)
  assert.match(choice.lines.join('\n'), new RegExp(`too little room for the first plan \\(it needs ${mb(plannedLibraryBytes(120, 10) * 3)} left\\): made smaller, 25 memoirs x 10 photos`))
})

test('a check that cannot be made to fit is not run, and says why', () => {
  const choice = chooseWithinRoom(known(10), memoirCandidates(120, 10), 'the migration check')
  assert.equal(choice.chosen, null)
  assert.match(choice.lines.join('\n'), new RegExp(`NOT RUN: even the smallest plan \\(5 memoirs x 10 photos, at most ${mb(plannedLibraryBytes(5, 10))}\\) needs ${mb(plannedLibraryBytes(5, 10) * 3)} left and there is ${mb(10 * MB)}`))
})

test('the size probe drops its largest steps until the rest fits', () => {
  const steps = [8, 16, 32, 64, 96, 120, 128]
  assert.equal(chooseWithinRoom(known(5000), wallCandidates(steps), 'the size probe').chosen?.value.length, 7)
  // 3 x 64 MiB = 201 MB: with 250 MB left the probe stops at 64 MiB.
  const small = chooseWithinRoom(known(250), wallCandidates(steps), 'the size probe')
  assert.deepEqual(small.chosen?.value, [8, 16, 32, 64])
  assert.equal(small.shrunk, true)
  // Nothing fits in 20 MB: even 8 MiB needs 25 MB.
  assert.equal(chooseWithinRoom(known(20), wallCandidates(steps), 'the size probe').chosen, null)
  // The 160 MiB step is a plan of 160 MiB, three times over.
  assert.equal(wallCandidates([...steps, 160])[0].plannedBytes, 160 * 1024 * 1024)
})

test('where the room is not known there is nothing to compare: the person has to say yes', () => {
  const room: Room = { known: false, why: 'this browser has no storage.estimate()' }
  const choice = chooseWithinRoom(room, memoirCandidates(50, 10), 'the migration check')
  assert.equal(choice.needsConfirm, true)
  assert.equal(choice.chosen?.value, 50)
  assert.match(choice.lines.join('\n'), /room: unknown \(this browser has no storage\.estimate\(\)\)/)
})

test('readRoom turns estimate() into a room, or says why there is none', async () => {
  assert.deepEqual(await readRoom({ estimate: async () => ({ usage: 100, quota: 1000 }) }), { known: true, usage: 100, quota: 1000, free: 900 })
  assert.deepEqual(await readRoom({ estimate: async () => ({ usage: 5000, quota: 1000 }) }), { known: true, usage: 5000, quota: 1000, free: 0 })
  // A quota with no usage is not "nothing used": the room is not known and the person is asked.
  assert.deepEqual(await readRoom({ estimate: async () => ({ quota: 1000 }) }), { known: false, why: 'storage.estimate() gave no usage' })
  assert.equal((await readRoom({ estimate: async () => ({ usage: -1, quota: 1000 }) })).known, false)
  assert.equal((await readRoom({ estimate: async () => ({ usage: NaN, quota: 1000 }) })).known, false)
  for (const storage of [undefined, null, {}, { estimate: async () => ({}) }, { estimate: async () => ({ usage: 1, quota: 0 }) }, { estimate: async () => ({ usage: 1, quota: NaN }) }]) {
    assert.equal((await readRoom(storage as never)).known, false, JSON.stringify(storage))
  }
  const failed = await readRoom({ estimate: async () => { throw new Error('boom') } })
  assert.equal(failed.known, false)
  assert.match((failed as { why: string }).why, /failed \(boom\)/)
  const slow = await readRoom({ estimate: () => new Promise(() => {}) }, 20)
  assert.match((slow as { why: string }).why, /no answer in 20 ms/)
})

test('waitForUsageBackTo waits for usage to fall to what it was, says how long, and gives up after the cap', async () => {
  let reading = 0
  const usages = [190e6, 190e6, 190e6, 0.5e6]
  const slow = { estimate: async () => ({ usage: usages[Math.min(reading++, usages.length - 1)], quota: 1e10 }) }
  const slept: number[] = []
  const back = await waitForUsageBackTo(slow, 0, { sleep: async (ms) => { slept.push(ms) } })
  assert.deepEqual(back, { waitedMs: 1500, backTo: true, usage: 0.5e6, baseline: 0 })
  assert.deepEqual(slept, [500, 500, 500])
  assert.match(describeUsageWait('the check', back), /usage after the check: 0\.5 MB, back to the 0\.0 MB it was before after 1500 ms \(the browser kept counting/)
  // Already there: no wait, no sleep.
  const now = await waitForUsageBackTo({ estimate: async () => ({ usage: 1e6, quota: 1e10 }) }, 0.5e6, { sleep: async () => { throw new Error('slept') } })
  assert.deepEqual([now.waitedMs, now.backTo], [0, true])
  assert.match(describeUsageWait('the check', now), /back to .* at once/)
  // Never comes back: stops at the cap (30 s by default) and says so.
  const stuck = await waitForUsageBackTo({ estimate: async () => ({ usage: 190e6, quota: 1e10 }) }, 0, { sleep: async () => {} })
  assert.deepEqual([stuck.waitedMs, stuck.backTo], [30_000, false])
  assert.match(describeUsageWait('the check', stuck), /still 181\.2 MB above the 0\.0 MB it was before, after 30000 ms/)
  // Stop ends it at once; no estimate is nothing to wait for.
  assert.equal((await waitForUsageBackTo({ estimate: async () => ({ usage: 190e6, quota: 1e10 }) }, 0, { sleep: async () => {}, shouldStop: () => true })).waitedMs, 0)
  assert.equal((await waitForUsageBackTo(undefined, 0, { sleep: async () => { throw new Error('slept') } })).backTo, true)
})
