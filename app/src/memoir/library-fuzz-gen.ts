// Phase 4d (docs/19 5.3): the seeded generator of the migration fuzz. A scenario is plain data: the old-layout state a device
// starts from, and a list of actions. It is a pure function of the seed, and every action names its target by a selector (a
// fraction of the candidates at the time) instead of an id, so a failing scenario can be shrunk by deleting actions and still
// be run. The runner is `library-fuzz.ts`.
import { wrapStoredBody } from './stored-records.ts'

// ---------------------------------------------------------------------------------------------------
// Random numbers

export type Rng = {
  next(): number
  int(limit: number): number
  chance(p: number): boolean
  pick<T>(items: readonly T[]): T
  /** A weighted choice. */
  weighted<T>(items: ReadonlyArray<readonly [T, number]>): T
}

/** mulberry32: small, fast, and the same everywhere. */
export function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (limit) => Math.floor(next() * limit),
    chance: (p) => next() < p,
    pick: (items) => items[Math.floor(next() * items.length)],
    weighted(items) {
      const total = items.reduce((sum, [, weight]) => sum + weight, 0)
      let at = next() * total
      for (const [item, weight] of items) {
        at -= weight
        if (at < 0) return item
      }
      return items[items.length - 1][0]
    },
  }
}

// ---------------------------------------------------------------------------------------------------
// The scenario

export type Build = 'p1a' | 'step2' | 'step1'
export type LockMode = 'locks' | 'lease'

export type Crash = { kind: 'before' | 'after' | 'local'; n: number }

export type Action = { op: string; crash?: Crash; fail?: number; [key: string]: unknown }

export type OldRecordSpec = {
  /** What the primary old record looks like. `text` and `number` are values that are no archive at all. */
  form: 'v3' | 'v2' | 'array' | 'text' | 'number' | 'missing'
  records: unknown[]
  updatedAt: string
}

export type SeedState = {
  /**
   * `old`: nothing migrated yet. `sentinel`: the library database was lost, the old key holds a sentinel and `pre-v4` and inbox
   * keys hold the data (3.5 table). `migrated`: a clean migration and retire ran before the actions.
   */
  phase: 'old' | 'sentinel' | 'migrated'
  live: OldRecordSpec
  /** localStorage fallbacks: `memoir.archive.v2` and `.v1`, written by builds that could not reach IndexedDB. */
  localV2?: { records: unknown[]; updatedAt: string; marked: boolean }
  localV1?: unknown[]
  localCorrupt?: string[]
  /** `memoir.archive.corrupt` in the old store: the spare copy. */
  idbCorrupt: unknown[]
  /** For `sentinel`: the copy of the old record and the inbox snapshots. */
  preV4?: OldRecordSpec
  inbox: OldRecordSpec[]
}

export type SettlePlan = {
  held: 'add' | 'remove' | 'none'
  removed: 'keep' | 'remove' | 'none'
  oldDeleteAll: 'keep' | 'remove' | 'none'
}

export type Scenario = {
  seed: number
  lockMode: LockMode
  seedState: SeedState
  actions: Action[]
  settle: SettlePlan
  /** Memoirs a copy batch holds, so that a source of a few memoirs still has several batches. */
  batch: number
}

// ---------------------------------------------------------------------------------------------------
// Memoirs

/** The device clock the run starts at. Seeded data is older than this. */
export const START_MS = Date.parse('2026-06-01T10:00:00.000Z')
export const TODAY = '2026-06-01'
const BASE_MS = Date.parse('2026-03-01T08:00:00.000Z')

export function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

const TONES = ['romantic', 'playful', 'diary', 'editorial']
const THEMES = ['noir-journal', 'soft-archive', 'film-notes', 'photo-chroma']
const FEELINGS = ['great', 'good', 'okay', 'low', 'rough']
const NAMES = ['Mum', 'Sam', 'José', 'Aiko', 'Dad', 'Priya']
const PLACES = ['Tokyo', 'Lisbon', 'the lake', 'Home']

/** A made-up photo. `tag` makes every data string unique, which is what lets a lost or swapped photo show. */
function photoOf(rng: Rng, id: string, tag: string): Record<string, unknown> {
  const photo: Record<string, unknown> = {
    id,
    name: `${id}.jpg`,
    dataUrl: `data:image/jpeg;base64,${tag}${'QUJD'.repeat(1 + rng.int(rng.chance(0.05) ? 400 : 12))}`,
    width: 100 + rng.int(3000),
    height: 100 + rng.int(3000),
  }
  if (rng.chance(0.3)) photo.takenAt = `2026-0${1 + rng.int(5)}-${String(10 + rng.int(18))}`
  if (rng.chance(0.15)) photo.unknownPhotoKey = { nested: rng.int(1000) }
  return photo
}

export type MemoirOptions = {
  /** Its updatedAt, as a ms time. */
  at: number
  sealed?: 'future' | 'past' | 'plain-future'
  /** Unknown fields and a `_w` stamp the way a P1a build leaves them. */
  rich?: boolean
}

/** One valid old-format memoir record, with every optional field on or off by chance. Returns the record as it is stored. */
export function genMemoir(rng: Rng, id: string, options: MemoirOptions): Record<string, unknown> {
  const serial = rng.int(1e9)
  const tag = `${id}-${options.at % 100000}-${serial}`
  const secret = options.sealed === 'future' || options.sealed === 'plain-future' ? `SEC${serial}` : ''
  const photoCount = 1 + rng.int(3)
  const assets = Array.from({ length: photoCount }, (_, index) => photoOf(rng, `asset-${index + 1}`, `${tag}p${index}`))
  if (photoCount > 1 && rng.chance(0.04)) assets[1] = { ...assets[1], id: 'asset-1' } // the same entry id twice, with different data
  const sections = Array.from({ length: 1 + rng.int(photoCount) }, (_, index) => {
    const section: Record<string, unknown> = { id: `section-${index + 1}`, assetId: `asset-${index + 1}`, caption: `Caption ${tag}`, body: `Body ${tag} ${'word '.repeat(rng.int(30))}` }
    if (rng.chance(0.1)) section.unknownSectionKey = [1, 2, rng.int(9)]
    return section
  })
  const created = options.at - rng.int(3 * 86400000)
  const memoir: Record<string, unknown> = {
    id,
    createdAt: isoAt(created),
    updatedAt: isoAt(options.at),
    title: `Title ${tag} ${secret}`,
    summary: `Summary ${tag} ${secret}`,
    quote: `Quote ${tag}`,
    tone: rng.pick(TONES),
    theme: rng.pick(THEMES),
    notes: `Notes ${tag} ${secret}`,
    musicCue: rng.chance(0.5) ? 'Station piano' : '',
    assets,
    sections,
    diagnostics: { backend: 'local-prototype', model: 'unknown', reason: `Reason ${tag}`, ...(rng.chance(0.2) ? { unknownDiagKey: true } : {}) },
  }
  if (rng.chance(0.4)) memoir.dayDate = `2026-0${1 + rng.int(5)}-${String(10 + rng.int(18))}`
  if (rng.chance(0.4)) memoir.feeling = rng.pick(FEELINGS)
  if (rng.chance(0.3)) memoir.people = rng.chance(0.5) ? [rng.pick(NAMES)] : [rng.pick(NAMES), `${rng.pick(NAMES)} ${tag}`]
  // The trip comes with a place, not from a draw of its own, so the pinned seeds replay as they did.
  if (rng.chance(0.3)) Object.assign(memoir, { places: [rng.pick(PLACES)], trip: `Trip ${secret}`.slice(0, 40).trim() })
  if (rng.chance(0.3)) memoir.ownWords = `Own words ${tag} ${secret}`
  if (rng.chance(0.2)) memoir.accentColor = '#aa33cc'
  if (rng.chance(0.15)) memoir.capsuleOpenedOn = '2026-02-02'
  if (rng.chance(0.25)) {
    memoir.musicTrack = rng.chance(0.6)
      ? { kind: 'audio', name: `Track ${tag}`, dataUrl: `data:audio/mpeg;base64,${'QUJD'.repeat(1 + rng.int(rng.chance(0.05) ? 600 : 10))}${tag.replace(/[^A-Za-z0-9]/g, '')}` }
      : { kind: 'link', name: 'Link', url: 'https://example.com/song', provider: 'web' }
  }
  // Decided by the serial, not by another draw: a draw here would change what every pinned seed replays.
  if (serial % 5 === 0) {
    memoir.voiceNote = {
      dataUrl: `data:audio/webm;base64,${'QUJD'.repeat(1 + (serial % 9))}${tag.replace(/[^A-Za-z0-9]/g, '')}`,
      seconds: 1 + (serial % 180),
      recordedAt: isoAt(created),
      ...(serial % 4 === 0 ? { unknownVoiceKey: tag } : {}),
    }
  }
  if (options.rich || rng.chance(0.25)) {
    memoir.futureField = { depth: { value: `fut-${tag}` } }
    if (rng.chance(0.5)) memoir.anotherUnknown = rng.int(1000)
  }
  if (options.rich && rng.chance(0.5)) memoir._w = { build: 'some-p1a-build', fields: rng.chance(0.5) ? ['title', 'summary', 'feeling'] : ['title'] }
  if (options.sealed === 'future' || options.sealed === 'plain-future') memoir.sealedUntil = '2027-01-01'
  if (options.sealed === 'past') memoir.sealedUntil = '2026-01-01'
  if (options.sealed === 'future') return wrapStoredBody(memoir) ?? memoir
  return memoir
}

const JUNK: Array<(rng: Rng) => unknown> = [
  () => null,
  () => 'just a string',
  () => 42,
  () => true,
  () => [],
  () => [1, 2, { id: 'x' }],
  () => ({}),
  () => ({ title: 'no id here', assets: [] }),
  (rng) => ({ id: `junk-${rng.int(9999)}`, title: 'ten' }),
  (rng) => ({ id: `junk-bad-${rng.int(9999)}`, createdAt: 'a', updatedAt: 'b', title: 1, summary: '', quote: '', tone: 'diary', theme: 'noir-journal', notes: '', musicCue: '', assets: [], sections: [] }),
  (rng) => ({ id: `junk-sealed-${rng.int(9999)}`, sealed: { v: 9, memoir: 'from the future' }, sealedUntil: '2030-01-01', title: 'SECRET junk title' }),
  (rng) => ({ id: `junk-day-${rng.int(9999)}`, sealedUntil: 'someday', title: 'SECRET day title' }),
  (rng) => ({ id: `junk-huge-${rng.int(9999)}`, title: 'x'.repeat(20000 + rng.int(20000)) }),
  (rng) => ({ id: `junk-asset-${rng.int(9999)}`, title: 'no photo', summary: '', quote: '', tone: 'diary', theme: 'soft-archive', notes: '', musicCue: '', createdAt: 'a', updatedAt: 'b', assets: [{ id: 'a', name: 'n', width: 1, height: 1 }], sections: [] }),
]

export function genJunk(rng: Rng): unknown {
  return rng.pick(JUNK)(rng)
}

/** A list of old records: readable memoirs, duplicates, sealed ones and junk. */
export function genRecords(rng: Rng, maxMemoirs: number, atMax: number, idPrefix: string): unknown[] {
  const count = rng.chance(0.08) ? 0 : 1 + rng.int(maxMemoirs)
  const records: unknown[] = []
  const ids: string[] = []
  for (let index = 0; index < count; index += 1) {
    const id = `${idPrefix}${index + 1}`
    ids.push(id)
    const at = BASE_MS + rng.int(Math.max(1, atMax - BASE_MS))
    const sealed = rng.weighted<MemoirOptions['sealed']>([[undefined, 80], ['future', 7], ['past', 4], ['plain-future', 4]])
    records.push(genMemoir(rng, id, { at, sealed, rich: rng.chance(0.3) }))
  }
  // Duplicate ids: the same record again, or another with the same id.
  for (let index = 0; index < ids.length; index += 1) {
    if (!rng.chance(0.06)) continue
    const original = records[rng.int(count)] as Record<string, unknown>
    if (rng.chance(0.4)) records.splice(rng.int(records.length + 1), 0, structuredClone(original))
    else records.splice(rng.int(records.length + 1), 0, genMemoir(rng, original.id as string, { at: BASE_MS + rng.int(atMax - BASE_MS) }))
  }
  const junk = rng.chance(0.4) ? 1 + rng.int(4) : 0
  for (let index = 0; index < junk; index += 1) records.splice(rng.int(records.length + 1), 0, genJunk(rng))
  return records
}

function genOldRecord(rng: Rng, maxMemoirs: number, atMax: number, idPrefix: string): OldRecordSpec {
  const form = rng.weighted<OldRecordSpec['form']>([['v3', 70], ['v2', 12], ['array', 10], ['text', 3], ['number', 2], ['missing', 3]])
  const records = form === 'text' || form === 'number' || form === 'missing' ? [] : genRecords(rng, maxMemoirs, atMax, idPrefix)
  return { form, records, updatedAt: isoAt(atMax - rng.int(86400000)) }
}

// ---------------------------------------------------------------------------------------------------
// The actions

const OLD_OPS: ReadonlyArray<readonly [string, number]> = [
  ['oldLoad', 6],
  ['oldSave', 16],
  ['oldDeleteAll', 3],
  ['migrate', 12],
  ['imports', 9],
  ['scrub', 4],
  ['open', 5],
  ['newSave', 6],
  ['newAdd', 3],
  ['newRemove', 5],
  ['newDeleteAll', 3],
  ['answerHeld', 4],
  ['answerRemoved', 4],
  ['answerOldDeleteAll', 3],
  ['setQuota', 4],
  ['tick', 4],
  ['relaunch', 2],
]

export function genAction(rng: Rng): Action {
  const op = rng.weighted(OLD_OPS)
  const action: Action = { op }
  const sel = () => Math.round(rng.next() * 1e4) / 1e4
  switch (op) {
    case 'oldLoad':
      action.build = rng.pick(['p1a', 'step2', 'step1'] as Build[])
      action.tab = rng.int(3)
      break
    case 'oldSave':
      action.build = rng.weighted<Build>([['p1a', 5], ['step2', 3], ['step1', 3]])
      action.tab = rng.int(3)
      action.how = rng.weighted([['update', 5], ['stale', 3], ['stale-update', 1]] as const)
      action.edit = rng.weighted([['edit', 6], ['add', 5], ['delete', 4], ['addSealed', 1], ['touch', 2]] as const)
      action.sel = sel()
      action.via = rng.weighted([['idb', 14], ['local', 2], ['idb-fails', 1]] as const)
      break
    case 'oldDeleteAll':
      action.build = rng.pick(['p1a', 'step2', 'step1'] as Build[])
      break
    case 'migrate':
      action.retry = rng.chance(0.3)
      break
    case 'newSave':
    case 'newRemove':
      action.sel = sel()
      break
    case 'answerHeld':
      action.answer = rng.pick(['add', 'remove'])
      break
    case 'answerRemoved':
      action.answer = rng.pick(['keep', 'remove'])
      break
    case 'answerOldDeleteAll':
      action.answer = rng.pick(['keep', 'remove'])
      break
    case 'setQuota':
      action.headroom = rng.chance(0.4) ? null : rng.pick([0, 2000, 20000, 200000])
      break
    case 'tick':
      action.minutes = rng.pick([1, 5, 30, 600, 3000, 5000])
      break
    default:
      break
  }
  return decorate(rng, action)
}

/** Maybe a crash at a random commit, or a failed commit, on an action that writes. */
function decorate(rng: Rng, action: Action): Action {
  const writes = action.op !== 'oldLoad' && action.op !== 'setQuota' && action.op !== 'tick' && action.op !== 'relaunch'
  if (writes && rng.chance(0.18)) action.crash = { kind: rng.weighted([['before', 5], ['after', 5], ['local', 2]] as const), n: 1 + rng.int(rng.chance(0.7) ? 4 : 14) }
  if (writes && !action.crash && rng.chance(0.05)) action.fail = 1 + rng.int(6)
  return action
}

/**
 * A short run of actions that walks one of the paths a purely random sequence rarely reaches in order (a stale tab saving an edit after the
 * migration, a stale tab saving after Delete all, an old build deleting a memoir the library still has), followed by the step that picks it up.
 * Drawn from its own stream so that `stories: false` gives the scenarios the plain generator gave.
 */
function genStory(rng: Rng): Action[] {
  const sel = () => Math.round(rng.next() * 1e4) / 1e4
  // The stale tab is a build and a tab that read the list first: its save comes later with that list in hand.
  const build = rng.weighted<Build>([['p1a', 5], ['step2', 3], ['step1', 3]])
  const tab = rng.int(3)
  const load = (): Action => ({ op: 'oldLoad', build, tab })
  const stale = (edit: Action['edit']): Action => decorate(rng, { op: 'oldSave', build, tab, how: 'stale', edit, sel: sel(), via: 'idb' })
  const step = (op: string, extra: Partial<Action> = {}): Action => decorate(rng, { op, ...extra })
  const kind = rng.weighted([['replace', 5], ['held', 4], ['removed', 3], ['unreadable', 2]] as const)
  switch (kind) {
    case 'replace':
      return [load(), step('migrate', { retry: true }), stale(rng.pick(['edit', 'touch'] as const)), step('imports'), step('imports'), step('newSave', { sel: sel() })]
    case 'held':
      return [load(), step('migrate', { retry: true }), step('newDeleteAll'), stale(rng.pick(['edit', 'touch', 'add'] as const)), step('imports'), step('answerHeld', { answer: rng.pick(['add', 'remove'] as const) }), step('scrub')]
    case 'removed':
      return [load(), step('migrate', { retry: true }), stale('delete'), step('imports'), step('answerRemoved', { answer: rng.pick(['keep', 'remove'] as const) }), step('scrub')]
    default:
      return [load(), step('migrate', { retry: true }), stale('edit'), step('imports'), step('newRemove', { sel: sel() }), step('scrub'), step('imports')]
  }
}

/**
 * Restores the person asked for (5b, `newRestore`): one to three, put among the actions. Drawn from its own stream and off by default, so that
 * `restore: false` gives the scenarios the plain generator gave (a seed that passed before means the same run now).
 */
function genRestores(rng: Rng): Action[] {
  const count = 1 + rng.int(3)
  return Array.from({ length: count }, () => decorate(rng, { op: 'newRestore', sel: Math.round(rng.next() * 1e4) / 1e4 }))
}

export function genScenario(seed: number, options: { lockMode?: LockMode; actions?: number; stories?: boolean; restore?: boolean } = {}): Scenario {
  const rng = createRng(seed * 2654435761 + 12345)
  const lockMode = options.lockMode ?? (seed % 2 === 0 ? 'locks' : 'lease')
  const phase = rng.weighted<SeedState['phase']>([['old', 62], ['migrated', 28], ['sentinel', 10]])
  const maxMemoirs = rng.weighted([[3, 4], [8, 4], [20, 2], [60, 1]] as const)
  const seedState: SeedState = {
    phase,
    live: genOldRecord(rng, maxMemoirs, START_MS - 3600000, 'm'),
    idbCorrupt: rng.chance(0.12) ? Array.from({ length: 1 + rng.int(2) }, () => genJunk(rng)) : [],
    inbox: [],
  }
  if (rng.chance(0.2)) {
    // A localStorage fallback: newer or older than the old record, marked or not.
    seedState.localV2 = {
      records: genRecords(rng, 6, START_MS - 1800000, rng.chance(0.5) ? 'm' : 'l'),
      updatedAt: isoAt(START_MS - (rng.chance(0.5) ? 1800000 : 90 * 86400000)),
      marked: rng.chance(0.3),
    }
  }
  if (rng.chance(0.06)) seedState.localV1 = genRecords(rng, 4, START_MS - 7200000, 'v')
  if (rng.chance(0.1)) seedState.localCorrupt = ['{not json', '[1,2']
  if (phase === 'sentinel') {
    seedState.preV4 = genOldRecord(rng, maxMemoirs, START_MS - 3600000, 'm')
    if (seedState.preV4.form === 'missing') seedState.preV4.form = 'v3'
    const inboxCount = rng.int(3)
    for (let index = 0; index < inboxCount; index += 1) seedState.inbox.push(genOldRecord(rng, 5, START_MS - 1800000, rng.chance(0.5) ? 'm' : 'i'))
  }
  const count = options.actions ?? 4 + rng.int(22)
  const actions = Array.from({ length: count }, () => genAction(rng))
  const stories = createRng(seed * 40503 + 977)
  if (options.stories !== false && options.actions === undefined && stories.chance(0.6)) actions.splice(stories.int(actions.length + 1), 0, ...genStory(stories))
  if (options.restore === true) {
    const restores = createRng(seed * 69069 + 4243)
    for (const action of genRestores(restores)) actions.splice(restores.int(actions.length + 1), 0, action)
  }
  return {
    seed,
    lockMode,
    seedState,
    actions,
    settle: {
      held: rng.pick(['add', 'remove', 'none'] as const),
      removed: rng.pick(['keep', 'remove', 'none'] as const),
      oldDeleteAll: rng.pick(['keep', 'remove', 'none'] as const),
    },
    batch: rng.pick([1, 2, 5, 25]),
  }
}
