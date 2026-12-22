import assert from 'node:assert/strict'
import test from 'node:test'
import type { LibraryFacade } from './library-facade.ts'
import { scheduleLibraryMaintenance } from './library-maintenance.ts'

function fakeFacade() {
  const calls = { start: 0, maintain: 0, tidy: 0 }
  const facade = {
    start: async () => { calls.start += 1 },
    maintain: async () => { calls.maintain += 1 },
    tidy: async () => { calls.tidy += 1 },
  } as unknown as LibraryFacade
  return { facade, calls }
}

function fakeTarget() {
  const listeners = new Map<string, Set<() => void>>()
  return {
    target: {
      addEventListener: (type: string, listener: () => void) => { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(listener) },
      removeEventListener: (type: string, listener: () => void) => { listeners.get(type)?.delete(listener) },
    },
    fire: (type: string) => listeners.get(type)?.forEach((listener) => listener()),
    count: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

test('a focus looks again at most once a minute, and not while the tab is hidden', async () => {
  const { facade, calls } = fakeFacade()
  const { target, fire } = fakeTarget()
  let time = 1_000_000
  let hidden = true
  const stop = scheduleLibraryMaintenance(facade, { target, now: () => time, hidden: () => hidden, idle: () => null, setTimeout: () => null, clearTimeout: () => undefined })
  fire('focus')
  await settle()
  assert.equal(calls.maintain, 0, 'hidden')
  hidden = false
  fire('focus')
  await settle()
  assert.equal(calls.maintain, 1)
  time += 30_000
  fire('visibilitychange')
  await settle()
  assert.equal(calls.maintain, 1, 'too soon')
  time += 31_000
  fire('focus')
  await settle()
  assert.equal(calls.maintain, 2)
  stop()
})

test('the scrub runs at the first idle moment after the launch, then again every day', async () => {
  const { facade, calls } = fakeFacade()
  const { target } = fakeTarget()
  const idleSlot: { run: (() => void) | null } = { run: null }
  const timers: Array<{ run: () => void; ms: number }> = []
  const stop = scheduleLibraryMaintenance(facade, {
    target,
    idle: (run) => { idleSlot.run = run; return null },
    setTimeout: (run, ms) => { timers.push({ run, ms }); return timers.length },
    clearTimeout: () => undefined,
  })
  await settle()
  assert.equal(calls.start, 1)
  assert.equal(calls.tidy, 0, 'not before idle')
  idleSlot.run?.()
  await settle()
  assert.equal(calls.tidy, 1)
  assert.equal(timers.at(-1)?.ms, 24 * 60 * 60 * 1000)
  timers.at(-1)?.run()
  await settle()
  assert.equal(calls.tidy, 2)
  stop()
})

test('stopping removes the listeners and ends the schedule', async () => {
  const { facade, calls } = fakeFacade()
  const { target, fire, count } = fakeTarget()
  const idleSlot: { run: (() => void) | null } = { run: null }
  const stop = scheduleLibraryMaintenance(facade, { target, hidden: () => false, idle: (run) => { idleSlot.run = run; return null }, setTimeout: () => null, clearTimeout: () => undefined })
  await settle()
  assert.equal(count(), 2)
  stop()
  assert.equal(count(), 0)
  fire('focus')
  idleSlot.run?.()
  await settle()
  assert.equal(calls.maintain, 0)
  assert.equal(calls.tidy, 0)
})

test('a failing facade call is swallowed', async () => {
  const facade = { start: async () => { throw new Error('no') }, maintain: async () => { throw new Error('no') }, tidy: async () => { throw new Error('no') } } as unknown as LibraryFacade
  const { target, fire } = fakeTarget()
  const stop = scheduleLibraryMaintenance(facade, { target, hidden: () => false, idle: () => null, setTimeout: () => null, clearTimeout: () => undefined })
  fire('focus')
  await settle()
  stop()
})
