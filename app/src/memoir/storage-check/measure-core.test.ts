import assert from 'node:assert/strict'
import test from 'node:test'
import {
  checkLocks,
  createValueAttempt,
  formatLibraryResult,
  formatLocksResult,
  formatReport,
  formatStorageReport,
  formatWallResult,
  median,
  MIB,
  p95,
  readStorageReport,
  runQuickChecks,
  runValueSizeProbe,
  deleteDatabase,
  wallSteps,
  WALL_HEAVY_STEP_MIB,
  WALL_STEPS_MIB,
  type LocksLike,
} from './measure-core.mjs'
import { createFakeIdb } from './fake-scratch-idb.ts'

test('median and p95 pick the middle and the 95th percentile without changing the input', () => {
  const xs = [5, 1, 4, 2, 3]
  assert.equal(median(xs), 3)
  assert.deepEqual(xs, [5, 1, 4, 2, 3])
  assert.equal(p95(Array.from({ length: 20 }, (_, i) => i + 1)), 19)
  assert.equal(p95([7]), 7)
})

test('the wall probe steps are the planned ones, in growing order, and 160 MiB is opt-in', () => {
  assert.deepEqual(WALL_STEPS_MIB, [8, 16, 32, 64, 96, 120, 128, 160])
  assert.deepEqual(wallSteps(false), [8, 16, 32, 64, 96, 120, 128])
  assert.deepEqual(wallSteps(true), WALL_STEPS_MIB)
  assert.equal(WALL_HEAVY_STEP_MIB, 160)
})

test('the wall probe grows step by step, one step at a time, and reports where it fails', async () => {
  let alive = 0
  let mostAlive = 0
  const tried: number[] = []
  const result = await runValueSizeProbe({
    attempt: async (bytes) => {
      alive += 1
      mostAlive = Math.max(mostAlive, alive)
      tried.push(bytes / MIB)
      await Promise.resolve()
      alive -= 1
      if (bytes > 127 * MIB) throw Object.assign(new Error('max=133169152 bytes'), { name: 'UnknownError' })
    },
  })
  assert.deepEqual(tried, [8, 16, 32, 64, 96, 120, 128], 'it stops at the first failure and never tries 160')
  assert.equal(mostAlive, 1)
  assert.equal(result.lastOkMib, 120)
  assert.equal(result.firstFailMib, 128)
  assert.equal(result.stopped, false)
  assert.match(result.verdict, /120 MiB saved, 128 MiB failed/)
  assert.equal(result.steps.at(-1)?.error, 'UnknownError: max=133169152 bytes')
  assert.ok(formatWallResult(result).some((line) => line.includes('FAILED')))
})

test('the wall probe catches every kind of failure, including non-errors', async () => {
  const first = await runValueSizeProbe({ attempt: async () => { throw 'boom' } })
  assert.equal(first.steps.length, 1)
  assert.equal(first.steps[0].error, 'boom')
  assert.match(first.verdict, /smallest size tried \(8 MiB\) already failed/)
  const sync = await runValueSizeProbe({ attempt: () => { throw new RangeError('Array buffer allocation failed') } })
  assert.equal(sync.steps[0].error, 'RangeError: Array buffer allocation failed')
})

test('the wall probe stops when asked, before the next step', async () => {
  let stop = false
  const tried: number[] = []
  const result = await runValueSizeProbe({
    attempt: async (bytes) => { tried.push(bytes / MIB); if (tried.length === 2) stop = true },
    shouldStop: () => stop,
  })
  assert.deepEqual(tried, [8, 16])
  assert.equal(result.stopped, true)
  assert.match(result.verdict, /stopped: 16 MiB was the largest saved/)
})

test('the wall probe reports the starting and finished state of every step', async () => {
  const seen: string[] = []
  await runValueSizeProbe({ stepsMib: [1, 2], attempt: async () => {}, onStep: (s) => seen.push(`${s.mib}:${s.phase}`) })
  assert.deepEqual(seen, ['1:starting', '1:done', '2:starting', '2:done'])
  const none = await runValueSizeProbe({ stepsMib: [1], attempt: async () => {} })
  assert.match(none.verdict, /no wall found up to 1 MiB/)
})

test('createValueAttempt writes to one scratch database, frees each value, and deletes the database when finished', async () => {
  const idb = createFakeIdb()
  idb.failPutsOver = 20 * MIB
  const probe = createValueAttempt(idb, 'memoir.storage-check.wall')
  const result = await runValueSizeProbe({ stepsMib: [4, 8, 24, 32], attempt: probe.attempt })
  assert.equal(result.lastOkMib, 8)
  assert.equal(result.firstFailMib, 24)
  assert.match(result.steps[2].error ?? '', /UnknownError.*max=/)
  const store = idb.dbs.get('memoir.storage-check.wall')!.stores.get('wall')!
  assert.equal(store.data.size, 0, 'the saved value was cleared again')
  assert.equal(await probe.finish(), 'deleted')
  assert.equal(idb.dbs.size, 0)
  assert.deepEqual([...new Set(idb.opened())], ['memoir.storage-check.wall'])
})

test("createValueAttempt writes a string (the shape of the app's record) by default and a typed array on request, of the size asked for", async () => {
  for (const [kind, isRight] of [[undefined, (v: unknown) => typeof v === 'string'], ['string', (v: unknown) => typeof v === 'string'], ['bytes', (v: unknown) => v instanceof Uint8Array]] as const) {
    const idb = createFakeIdb()
    const probe = createValueAttempt(idb, 'memoir.storage-check.wall', kind)
    await probe.attempt(4096)
    const value = idb.puts[0]
    assert.ok(isRight(value), `${kind ?? 'default'} wrote a ${typeof value}`)
    assert.equal((value as string | Uint8Array).length, 4096)
    await probe.finish()
  }
})

/* ---------- navigator.locks ---------- */

/** Real Web Locks semantics for one queue per name: exclusive, shared, ifAvailable and signal. */
function createFakeLocks(options: { alwaysGrant?: boolean } = {}): LocksLike {
  const held = new Map<string, Array<{ mode: string }>>()
  const waiting = new Map<string, Array<() => void>>()
  const compatible = (name: string, mode: string) => {
    const now = held.get(name) ?? []
    return now.length === 0 || (mode === 'shared' && now.every((h) => h.mode === 'shared'))
  }
  const run = async (name: string, mode: string, callback: (lock: unknown) => unknown) => {
    const entry = { mode }
    held.set(name, [...(held.get(name) ?? []), entry])
    try {
      return await callback({ name, mode })
    } finally {
      held.set(name, (held.get(name) ?? []).filter((h) => h !== entry))
      for (const wake of waiting.get(name)?.splice(0) ?? []) wake()
    }
  }
  return {
    async request(name: string, a: unknown, b?: unknown) {
      const opts = (typeof a === 'function' ? {} : a) as { mode?: string; ifAvailable?: boolean; signal?: AbortSignal }
      const callback = (typeof a === 'function' ? a : b) as (lock: unknown) => unknown
      const mode = opts.mode ?? 'exclusive'
      if (options.alwaysGrant) return run(name, mode, callback)
      if (compatible(name, mode)) return run(name, mode, callback)
      if (opts.ifAvailable) return callback(null)
      while (!compatible(name, mode)) {
        await new Promise<void>((resolve, reject) => {
          waiting.set(name, [...(waiting.get(name) ?? []), resolve])
          opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
        })
      }
      return run(name, mode, callback)
    },
    async query() { return { held: [...held.values()].flat(), pending: [] } },
  }
}

test('checkLocks reports an absent navigator.locks without throwing', async () => {
  for (const nav of [undefined, null, {}, { locks: {} }]) {
    const result = await checkLocks(nav as never)
    assert.equal(result.present, false)
    assert.equal(result.works, false)
    assert.match(formatLocksResult(result)[0], /ABSENT/)
  }
})

test('checkLocks passes on locks that behave like the Web Locks API, and leaves nothing held', async () => {
  const locks = createFakeLocks()
  const result = await checkLocks({ locks }, { settleMs: 5 })
  assert.equal(result.present, true)
  assert.deepEqual(result.checks.filter((c) => !c.ok), [])
  assert.equal(result.works, true)
  assert.equal((await locks.query!()).held?.length, 0)
  assert.match(formatLocksResult(result)[0], /present, WORKS/)
})

test('checkLocks flags locks that grant everything at once', async () => {
  const result = await checkLocks({ locks: createFakeLocks({ alwaysGrant: true }) }, { settleMs: 5, timeoutMs: 500 })
  assert.equal(result.present, true)
  assert.equal(result.works, false)
  assert.ok(result.checks.some((c) => !c.ok))
})

test('checkLocks reports a request that never answers as a failure, not a hang', async () => {
  const locks: LocksLike = { request: () => new Promise(() => {}) }
  const result = await checkLocks({ locks }, { timeoutMs: 30, settleMs: 5 })
  assert.equal(result.works, false)
  assert.match(result.error ?? '', /timed out/)
})

/* ---------- navigator.storage ---------- */

test('readStorageReport reads estimate and persisted, and never calls persist', async () => {
  let persistCalled = false
  const report = await readStorageReport({
    estimate: async () => ({ usage: 50 * MIB, quota: 1000 * MIB }),
    persisted: async () => false,
    persist: async () => { persistCalled = true; return true },
  } as never)
  assert.equal(persistCalled, false)
  assert.equal(report.free, 950 * MIB)
  assert.equal(report.percentUsed, 5)
  assert.equal(report.persisted, false)
  assert.deepEqual(formatStorageReport(report), [
    'storage.estimate(): usage 50.0 MB, quota 1000.0 MB, free 950.0 MB, used 5.00%',
    'storage.persisted(): false',
  ])
})

test('readStorageReport survives a missing or failing StorageManager', async () => {
  assert.deepEqual(formatStorageReport(await readStorageReport(undefined)), ['storage.estimate(): not available', 'storage.persisted(): not available'])
  const failing = await readStorageReport({
    estimate: async () => { throw new Error('denied') },
    persisted: async () => { throw new DOMException('no', 'SecurityError') },
  })
  assert.deepEqual(formatStorageReport(failing), ['storage.estimate(): failed (Error: denied)', 'storage.persisted(): failed (SecurityError: no)'])
})

/* ---------- text output ---------- */

test('formatReport joins the header and the non-empty sections as plain text', () => {
  assert.equal(
    formatReport(['Title', 'Time: x'], [{ title: 'A', lines: ['one', 'two'] }, { title: 'B', lines: [] }, { title: 'C', lines: ['three'] }]),
    'Title\nTime: x\n\n--- A ---\none\ntwo\n\n--- C ---\nthree',
  )
})

test('formatLibraryResult prints a failed size as one line, and a finished one in full', () => {
  assert.deepEqual(formatLibraryResult({ n: 365, error: 'out of memory' }, 10), ['== 365 memoirs x 10 photos ==', 'FAILED: out of memory'])
  const lines = formatLibraryResult({
    n: 50, photoDataUrlBytesAvg: 106558, photoDataUrlBytesMin: 100000, photoDataUrlBytesMax: 110000,
    stringifyBytes: 53.7 * MIB, stringifyMs: 120, cloneMs: 260, oldSaveMs: 446, oldLoadMs: 185, oldDiskBytes: 50 * MIB, heapAfterBuildBytes: 61 * MIB,
    newWriteAllMs: 453, newDiskBytes: 55 * MIB, newMemoirRecordBytesAvg: 8700,
    newEditSaveMs: { median: 0.9, p95: 1.2 }, newSaveWithPhotosMs: { median: 6.4 }, listRows: 58, newListAllMs: 6,
    newOpenOneMs: { median: 2.7, p95: 8 }, photosPutMsByForm: { dataUrl: 10, bytes: 6, blob: 7 }, quotaBytes: 1024 * MIB,
  }, 10)
  assert.equal(lines.length, 8)
  assert.match(lines[2], /library as JSON: 53\.7 MB/)
  assert.match(lines[7], /quota 1024\.0 MB/)
})

test('outside a secure context the quick checks say why, and never touch navigator', async () => {
  const nav = new Proxy({}, { get() { throw new Error('navigator was touched') } })
  const result = await runQuickChecks({ nav: nav as never, secure: false })
  assert.deepEqual(result.locks, ['navigator.locks: unavailable: not a secure context (use https or localhost)'])
  assert.deepEqual(result.storage, ['storage.estimate() and storage.persisted(): unavailable: not a secure context (use https or localhost)'])
})

test('in a secure context the quick checks report both APIs', async () => {
  const result = await runQuickChecks({
    nav: { locks: createFakeLocks(), storage: { estimate: async () => ({ usage: 0, quota: MIB }), persisted: async () => true } } as never,
    secure: true,
  })
  assert.match(result.locks[0], /present, WORKS/)
  assert.match(result.storage[0], /quota 1\.0 MB/)
})

test('deleteDatabase waits out a block and reports pending, not failed, if it lasts', async () => {
  const idb = createFakeIdb()
  idb.dbs.set('memoir.storage-check.old', { stores: new Map(), version: 1 })
  idb.blocked.add('memoir.storage-check.old')
  const waiting = deleteDatabase(idb, 'memoir.storage-check.old', 1000)
  setTimeout(() => idb.unblock('memoir.storage-check.old'), 20)
  assert.equal(await waiting, 'deleted', 'a block that clears is a success')

  idb.dbs.set('memoir.storage-check.new', { stores: new Map(), version: 1 })
  idb.blocked.add('memoir.storage-check.new')
  assert.equal(await deleteDatabase(idb, 'memoir.storage-check.new', 30), 'blocked')
})
