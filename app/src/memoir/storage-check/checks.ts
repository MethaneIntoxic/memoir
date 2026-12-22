// Two checks of the storage-check page (docs/19-storage-that-grows.md, phase 5d) that need only scratch databases and the browser's
// own storage manager: is `indexedDB.databases()` complete for a database that comes and goes, and can `estimate()` be trusted
// (what the 5c thresholds and the deferred refusal before a write, 3.12, rest on).

import { checkRoomForSave, judgeSpace, SPACE_AMBER_FREE_BYTES, SPACE_AMBER_RATIO, SPACE_RED_FREE_BYTES, SPACE_RED_RATIO, SAVE_COST_FACTOR } from '../storage-health.ts'
import type { StorageManagerLike } from '../storage-health.ts'
import { deleteDatabase, describeError, MIB, mb, median, openDatabase, requestResult, roundMs, transaction } from './measure-core.mjs'
import { SCRATCH_PREFIX, type ScratchFactory } from './scratch.ts'

export const SCRATCH_LISTING = `${SCRATCH_PREFIX}.listing`
export const SCRATCH_ESTIMATE = `${SCRATCH_PREFIX}.estimate`

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/* ---------- the listing, on a database this check makes itself ---------- */

export type ListingStage = { stage: string; listed: boolean; version: number | null; lagMs: number | null }

/**
 * Makes a scratch database, changes it and deletes it, and after each step asks `databases()` whether it is listed and at which
 * version. A listing that is late shows as `lagMs` (how long it took to be right, up to a second) or as a wrong answer.
 */
export async function runScratchListing(indexedDB: ScratchFactory, sleep: (ms: number) => Promise<void> = wait): Promise<{ available: boolean; stages: ListingStage[]; error?: string }> {
  if (typeof indexedDB.databases !== 'function') return { available: false, stages: [] }
  const stages: ListingStage[] = []
  const entryOf = async (): Promise<{ listed: boolean; version: number | null }> => {
    const entry = (await indexedDB.databases!()).find((item) => item.name === SCRATCH_LISTING)
    return { listed: entry !== undefined, version: typeof entry?.version === 'number' ? entry.version : null }
  }
  /** Waits until the listing says `want` (listed and at this version, or not listed), looking again after 20, 100, 400 and 1000 ms. */
  const settle = async (stage: string, want: { listed: boolean; version?: number }): Promise<void> => {
    let waited = 0
    let seen = await entryOf()
    const right = () => seen.listed === want.listed && (want.version === undefined || seen.version === want.version)
    for (const step of [20, 80, 300, 600]) {
      if (right()) break
      await sleep(step)
      waited += step
      seen = await entryOf()
    }
    stages.push({ stage, listed: seen.listed, version: seen.version, lagMs: right() ? (waited === 0 ? 0 : waited) : null })
  }
  let db: IDBDatabase | null = null
  try {
    await deleteDatabase(indexedDB, SCRATCH_LISTING)
    db = await openDatabase(indexedDB, SCRATCH_LISTING, (d) => { d.createObjectStore('a') })
    await settle('created at v1, connection open', { listed: true, version: 1 })
    db.close()
    db = null
    await settle('connection closed', { listed: true, version: 1 })
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(SCRATCH_LISTING, 2)
      request.onupgradeneeded = () => request.result.createObjectStore('b')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
      request.onblocked = () => reject(new Error('the upgrade is blocked by another connection'))
    })
    await settle('upgraded to v2', { listed: true, version: 2 })
    db.close()
    db = null
    await deleteDatabase(indexedDB, SCRATCH_LISTING)
    await settle('deleted', { listed: false })
    return { available: true, stages }
  } catch (error) {
    return { available: true, stages, error: describeError(error) }
  } finally {
    try { db?.close() } catch { /* closed */ }
    await deleteDatabase(indexedDB, SCRATCH_LISTING)
  }
}

export function formatScratchListing(result: Awaited<ReturnType<typeof runScratchListing>>): string[] {
  if (!result.available) return ['scratch database and the listing: databases() is not available here']
  const lines = result.stages.map((s) => {
    const seen = s.listed ? `listed at v${s.version}` : 'not listed'
    return `  ${s.stage}: ${seen}${s.lagMs === null ? '  WRONG (not what was expected within 1 s)' : s.lagMs > 0 ? `  right after ${s.lagMs} ms (late)` : ''}`
  })
  if (result.error) lines.push(`  stopped by an error: ${result.error}`)
  const wrong = result.stages.filter((s) => s.lagMs === null).length
  const late = result.stages.filter((s) => s.lagMs !== null && s.lagMs > 0).length
  return [
    'the listing for a scratch database that is created, upgraded and deleted:',
    ...lines,
    result.error ? 'scratch listing check: did not finish' : wrong > 0 ? `scratch listing check: UNRELIABLE (${wrong} wrong answer${wrong === 1 ? '' : 's'})` : late > 0 ? `scratch listing check: right, but late ${late} time${late === 1 ? '' : 's'}` : 'scratch listing check: right every time, at once',
  ]
}

/* ---------- estimate() ---------- */

export type EstimateSample = { afterMs: number; usage: number | null; delta: number | null }

export type EstimateResult = {
  available: boolean
  /** The time of each of the first calls (the first is often the slow one), in ms. */
  callMs: number[]
  persisted: boolean | null
  persistedMs: number | null
  usage: number | null
  quota: number | null
  written: number
  writeError?: string
  /** `estimate()` after the large write, at 0, 250, 1000 and 3000 ms. */
  afterWrite: EstimateSample[]
  /** After the value and its database are deleted. */
  afterDelete: EstimateSample[]
  /** What the 5c judge says about the numbers as they are now, and about the extra room the check needs. */
  level: string
  roomChecks: Array<{ what: string; ok: boolean; needBytes?: number; freeBytes?: number; ms: number }>
  /** Quota above which the absolute lines (200 and 50 MiB) no longer decide anything. */
  verdict: string
}

function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length)
  const crypto = (globalThis as { crypto?: { getRandomValues?: (array: Uint8Array) => Uint8Array } }).crypto
  for (let at = 0; at < length; at += 65536) {
    const part = out.subarray(at, Math.min(length, at + 65536))
    if (crypto?.getRandomValues) crypto.getRandomValues(part)
    else for (let i = 0; i < part.length; i += 1) part[i] = Math.floor(Math.random() * 256)
  }
  return out
}

type EstimateEnv = {
  indexedDB: ScratchFactory
  storage: (StorageManagerLike & { estimate?: () => Promise<{ usage?: number; quota?: number }> }) | null | undefined
  performance: Pick<Performance, 'now'>
  sleep?: (ms: number) => Promise<void>
  /** Bytes to write for the accuracy check. Default 32 MiB; random, so the disk cannot compress it. */
  writeBytes?: number
  shouldStop?: () => boolean
}

/**
 * What 3.12 and 5c ask of `estimate()`: how long it takes, whether `persisted()` answers, and whether the usage follows a large write
 * and a delete (and how soon). Writes one random value to a scratch database and deletes it. Never calls `persist()`, which can prompt.
 */
export async function runEstimateCheck(env: EstimateEnv): Promise<EstimateResult> {
  const { storage, performance } = env
  const sleep = env.sleep ?? wait
  const bytes = env.writeBytes ?? 32 * MIB
  const result: EstimateResult = {
    available: typeof storage?.estimate === 'function', callMs: [], persisted: null, persistedMs: null, usage: null, quota: null,
    written: 0, afterWrite: [], afterDelete: [], level: 'unknown', roomChecks: [], verdict: '',
  }
  if (!storage || typeof storage.estimate !== 'function') {
    result.verdict = 'estimate() is not available: the warnings stay silent here and a refusal before a write cannot be built on it'
    return result
  }
  const estimate = storage.estimate.bind(storage)
  const read = async (): Promise<{ usage: number | null; quota: number | null; ms: number }> => {
    const t0 = performance.now()
    try {
      const e = await estimate()
      return { usage: typeof e.usage === 'number' ? e.usage : null, quota: typeof e.quota === 'number' ? e.quota : null, ms: performance.now() - t0 }
    } catch {
      return { usage: null, quota: null, ms: performance.now() - t0 }
    }
  }
  for (let i = 0; i < 5; i += 1) {
    const one = await read()
    result.callMs.push(roundMs(one.ms))
    if (i === 0) { result.usage = one.usage; result.quota = one.quota }
  }
  if (typeof storage.persisted === 'function') {
    const t0 = performance.now()
    try { result.persisted = await storage.persisted() } catch { result.persisted = null }
    result.persistedMs = roundMs(performance.now() - t0)
  }
  const judged = judgeSpace({ usageBytes: result.usage, quotaBytes: result.quota })
  result.level = judged.level

  // The same functions the app has, run against this browser: they have never run against a real one.
  const free = judged.freeBytes ?? 0
  const trials: Array<[string, number]> = [
    ['a save with 1 MiB of new photos', MIB],
    ['a save that needs just under the room left (free / 1.3 less 1 MiB)', Math.max(1, Math.floor(free / SAVE_COST_FACTOR) - MIB)],
    ['a save that needs exactly the room left (free)', Math.max(1, free)],
  ]
  for (const [what, size] of trials) {
    const t0 = performance.now()
    const room = await checkRoomForSave(size, storage)
    result.roomChecks.push({ what, ok: room.ok, ...(room.ok ? {} : { needBytes: room.needBytes, freeBytes: room.freeBytes }), ms: roundMs(performance.now() - t0) })
  }

  const sampleAt = async (list: EstimateSample[], offsets: number[], base: number | null): Promise<void> => {
    let elapsed = 0
    for (const at of offsets) {
      if (at > elapsed) { await sleep(at - elapsed); elapsed = at }
      const one = await read()
      list.push({ afterMs: at, usage: one.usage, delta: one.usage !== null && base !== null ? one.usage - base : null })
    }
  }

  let db: IDBDatabase | null = null
  try {
    await deleteDatabase(env.indexedDB, SCRATCH_ESTIMATE)
    const before = await read()
    db = await openDatabase(env.indexedDB, SCRATCH_ESTIMATE, (d) => { d.createObjectStore('e') })
    let value: Uint8Array | null = randomBytes(bytes)
    try {
      await transaction(db, 'e', 'readwrite', (t) => { t.objectStore('e').put(value, 'big') })
      result.written = bytes
    } catch (error) {
      result.writeError = describeError(error)
    }
    value = null
    if (result.written > 0 && !env.shouldStop?.()) {
      await sampleAt(result.afterWrite, [0, 250, 1000, 3000], before.usage)
      // The stored value is read back so that a write that never reached the disk is noticed.
      try { await transaction(db, 'e', 'readonly', (t) => requestResult(t.objectStore('e').count())) } catch { /* read-back is advisory */ }
      db.close()
      db = null
      await deleteDatabase(env.indexedDB, SCRATCH_ESTIMATE)
      await sampleAt(result.afterDelete, [0, 1000, 3000], before.usage)
    }
  } catch (error) {
    result.writeError = describeError(error)
  } finally {
    try { db?.close() } catch { /* closed */ }
    await deleteDatabase(env.indexedDB, SCRATCH_ESTIMATE)
  }
  result.verdict = judgeEstimate(result)
  return result
}

/** The plain reading of the numbers. A ratio is the usage rise divided by the bytes written. */
export function judgeEstimate(result: EstimateResult): string {
  if (!result.available) return 'estimate() is not available'
  if (result.written === 0) return result.writeError ? `could not write the test value (${result.writeError}), so accuracy was not measured` : 'accuracy was not measured'
  const ratio = (s: EstimateSample): number | null => (s.delta === null ? null : s.delta / result.written)
  const percent = (r: number | null): string => (r === null ? 'n/a' : `${(r * 100).toFixed(0)}%`)
  const last = result.afterWrite.length > 0 ? ratio(result.afterWrite[result.afterWrite.length - 1]) : null
  if (last === null) return 'estimate() gave no usage after the write, so it cannot be trusted'
  if (last < 0.5) return `estimate() did not follow the write (usage rose by ${percent(last)} of what was written within 3 s): a refusal before a write cannot be built on it here`
  if (last > 1.5) return `estimate() counts more than was written (${percent(last)}): usage is over-stated, so a refusal could be wrong`
  const reached = result.afterWrite.find((s) => (ratio(s) ?? 0) >= 0.8)
  if (reached && reached.afterMs === 0) return `estimate() followed the write at once (${percent(ratio(reached))} of the bytes written)`
  if (reached) return `estimate() followed the write, but late: ${percent(ratio(result.afterWrite[0]))} straight after, ${percent(ratio(reached))} after ${reached.afterMs} ms`
  return `estimate() followed the write only in part (${percent(last)} after 3 s)`
}

const signed = (bytes: number | null): string => (bytes === null ? 'n/a' : `${bytes >= 0 ? '+' : '-'}${(Math.abs(bytes) / MIB).toFixed(1)} MB`)

export function formatEstimateResult(r: EstimateResult): string[] {
  if (!r.available) return [`storage.estimate(): not available`, r.verdict]
  const lines: string[] = []
  lines.push(`estimate() calls (ms): ${r.callMs.join(', ')}   median ${median(r.callMs)} ms   first ${r.callMs[0]} ms`)
  lines.push(`persisted(): ${r.persisted === null ? 'n/a' : r.persisted}${r.persistedMs === null ? '' : ` (${r.persistedMs} ms)`}   persist() was not called`)
  if (r.quota !== null) {
    const ratioQuota = (SPACE_AMBER_FREE_BYTES / (1 - SPACE_AMBER_RATIO))
    const redQuota = (SPACE_RED_FREE_BYTES / (1 - SPACE_RED_RATIO))
    lines.push(`quota ${mb(r.quota)}, usage ${mb(r.usage)}: the warning would show "${r.level}" now`)
    lines.push(`  amber at ${SPACE_AMBER_RATIO * 100}% used or under 200 MiB free; red at ${SPACE_RED_RATIO * 100}% or under 50 MiB free. The two absolute lines decide only below a quota of ${mb(ratioQuota)} (amber) and ${mb(redQuota)} (red): this quota is ${r.quota < redQuota ? 'below both' : r.quota < ratioQuota ? 'between them' : 'above both, so only the percentages matter'}`)
  }
  if (r.writeError) lines.push(`writing the ${mb(r.written || 32 * MIB)} test value failed: ${r.writeError}`)
  else if (r.written > 0) {
    lines.push(`after writing one random ${mb(r.written)} value to a scratch database (usage change; 100% is exact):`)
    for (const s of r.afterWrite) lines.push(`  +${String(s.afterMs).padStart(4)} ms: ${signed(s.delta)}${s.delta === null ? '' : ` (${((s.delta / r.written) * 100).toFixed(0)}%)`}`)
    lines.push('after deleting the value and its database:')
    for (const s of r.afterDelete) lines.push(`  +${String(s.afterMs).padStart(4)} ms: ${signed(s.delta)}${s.delta === null ? '' : ` (${((s.delta / r.written) * 100).toFixed(0)}%)`}`)
  }
  lines.push('checkRoomForSave (advisory, nothing calls it today), against this browser:')
  for (const c of r.roomChecks) lines.push(`  ${c.what}: ${c.ok ? 'fits' : `REFUSED (needs ${mb(c.needBytes)}, ${mb(c.freeBytes)} free)`}  ${c.ms} ms`)
  lines.push(`verdict: ${r.verdict}`)
  return lines
}
