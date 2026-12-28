import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyPop,
  CONFIRM_OPEN_MEMOIR,
  CONFIRM_START_NEW_MEMOIR,
  createHistoryRouter,
  formatHash,
  LIBRARY,
  makeHistoryState,
  parseHash,
  planNavigation,
  shouldSyncRefusedPop,
  readHistoryState,
  sameLocation,
  type HistoryRouter,
  type NavContext,
  type NavLocation,
  type ShowPlan,
} from './navigation.ts'

/* A small browser: a list of entries, a position, and Back, Forward and history.go that deliver popstate later. */
class FakeBrowser {
  entries: Array<{ state: unknown; hash: string }>
  position = 0
  queue: Array<{ state: unknown; hash: string }> = []
  onPop: (state: unknown, hash: string) => void = () => {}
  throwOnWrite = false

  constructor(hash = '', state: unknown = null) {
    this.entries = [{ state, hash }]
  }

  get state(): unknown {
    return this.entries[this.position].state
  }

  get hash(): string {
    return this.entries[this.position].hash
  }

  pushState(state: unknown, _unused: string, url?: string | null) {
    if (this.throwOnWrite) throw new DOMException('blocked', 'SecurityError')
    this.entries = [...this.entries.slice(0, this.position + 1), { state, hash: url ?? this.hash }]
    this.position += 1
  }

  replaceState(state: unknown, _unused: string, url?: string | null) {
    if (this.throwOnWrite) throw new DOMException('blocked', 'SecurityError')
    this.entries[this.position] = { state, hash: url ?? this.entries[this.position].hash }
  }

  go(delta: number) {
    const target = this.position + delta
    if (target < 0 || target >= this.entries.length) return
    this.position = target
    this.queue.push(this.entries[target])
  }

  back() {
    this.go(-1)
  }

  forward() {
    this.go(1)
  }

  /** The person edits the address by hand: a new entry with no state of ours. */
  typeHash(hash: string) {
    this.entries = [...this.entries.slice(0, this.position + 1), { state: null, hash }]
    this.position += 1
    this.queue.push(this.entries[this.position])
  }

  settle() {
    let guard = 0
    while (this.queue.length && guard < 50) {
      guard += 1
      const next = this.queue.shift()!
      this.onPop(next.state, next.hash)
    }
  }
}

type World = {
  browser: FakeBrowser
  router: HistoryRouter
  shown: { view: string; memoirId: string | null; overlay: string | null }
  context: NavContext
  confirms: string[]
  answers: boolean[]
  draftId: string | null
  plans: ShowPlan[]
}

function createWorld(options: Partial<NavContext> & { hash?: string; answers?: boolean[] } = {}): World {
  const browser = new FakeBrowser(options.hash ?? '')
  const router = createHistoryRouter(browser, () => browser.hash)
  const world: World = {
    browser,
    router,
    shown: { view: 'archive', memoirId: null, overlay: null },
    context: {
      archiveReady: true,
      archiveIds: ['a', 'b'],
      draftId: null,
      draftUnsaved: false,
      composeUnsaved: false,
      isGenerating: false,
      memoirCount: 2, canClearArchive: true,
      ...options,
    },
    confirms: [],
    answers: options.answers ?? [],
    draftId: options.draftId ?? null,
    plans: [],
  }
  browser.onPop = () => {
    const result = applyPop(router, world.context, (message) => {
      world.confirms.push(message)
      return world.answers.shift() ?? false
    })
    if (shouldSyncRefusedPop(result, false)) {
      world.shown = { ...router.current.location, overlay: router.current.overlay }
      return
    }
    if (result.kind !== 'show') return
    world.plans.push(result.plan)
    world.shown = { view: result.plan.location.view, memoirId: result.plan.location.memoirId, overlay: result.plan.overlay }
    if (result.plan.openMemoirId) world.context = { ...world.context, draftId: result.plan.openMemoirId, draftUnsaved: false }
    if (result.plan.dropDraft) world.context = { ...world.context, draftId: null, draftUnsaved: false }
  }
  return world
}

/** What the app does when it moves itself to a screen. */
function go(world: World, location: NavLocation) {
  world.router.push(location)
  world.shown = { view: location.view, memoirId: location.memoirId, overlay: null }
}

const reader = (memoirId: string): NavLocation => ({ view: 'reader', memoirId })

test('addresses round-trip, and anything unknown or damaged is the Library', () => {
  for (const location of [
    LIBRARY,
    { view: 'compose', memoirId: null },
    { view: 'settings', memoirId: null },
    reader('abc-123'),
    { view: 'editor', memoirId: 'abc-123' },
    reader('a/b c?d#e'),
    { view: 'lookback', memoirId: null },
    { view: 'catchup', memoirId: null },
    { view: 'collection', memoirId: null, collection: { kind: 'trip', name: 'Japan / 2026?' } },
    { view: 'collection', memoirId: null, collection: { kind: 'people', name: '真理' } },
    { view: 'collection', memoirId: null, collection: { kind: 'places', name: 'Kyoto' } },
    { view: 'collection', memoirId: null, collection: { kind: 'year', name: '2026' } },
  ] as NavLocation[]) {
    assert.deepEqual(parseHash(formatHash(location)), location)
  }
  assert.equal(formatHash(LIBRARY), '#/')
  assert.equal(formatHash(reader('x')), '#/m/x')
  assert.equal(formatHash({ view: 'editor', memoirId: 'x' }), '#/m/x/edit')

  for (const hash of ['', '#', '#/', '#/nope', '#/m', '#/m/', '#/m/x/other', '#/m/x/edit/more', '#/new/x', '#/m/%E0%A4%A', `#/m/${'x'.repeat(201)}`]) {
    assert.deepEqual(parseHash(hash), LIBRARY, hash)
  }
  assert.equal(formatHash({ view: 'reader', memoirId: null }), '#/')
  for (const hash of ['#/year/26', '#/year/2026x', '#/person/%E0%A4%A', `#/trip/${'x'.repeat(201)}`]) assert.equal(parseHash(hash).view, 'lookback', hash)
})

test('two collections are two places, each with its own entry and slideshow', () => {
  const at = (name: string): NavLocation => ({ view: 'collection', memoirId: null, collection: { kind: 'trip', name } })
  assert.equal(sameLocation(at('A'), at('A')), true)
  assert.equal(sameLocation(at('A'), at('B')), false)
  assert.equal(sameLocation(at('A'), LIBRARY), false)
  const context = { archiveReady: false, archiveIds: [], draftId: 'x', draftUnsaved: true, composeUnsaved: true, isGenerating: false, memoirCount: 0, canClearArchive: false }
  const plan = planNavigation({ location: at('A'), overlay: 'cinema' }, context)
  assert.deepEqual(plan.kind === 'show' && [plan.overlay, plan.confirm, plan.dropDraft], ['cinema', null, false], 'unsaved work is left open')
})

test('history state is read back only when it is ours', () => {
  assert.deepEqual(readHistoryState(makeHistoryState({ index: 3, overlay: 'share' })), { index: 3, overlay: 'share' })
  assert.deepEqual(readHistoryState(makeHistoryState({ index: 0, overlay: null })), { index: 0, overlay: null })
  for (const state of [null, undefined, 'x', {}, { memoirNav: 2, index: 1 }, { memoirNav: 1, index: -1 }, { memoirNav: 1, index: 1.5 }]) {
    assert.equal(readHistoryState(state), null)
  }
  assert.equal(readHistoryState({ memoirNav: 1, index: 2, overlay: 'bogus' })?.overlay, null)
})

test('Back and Forward walk through screens and open memoirs', () => {
  const world = createWorld({ draftId: null })
  go(world, { view: 'compose', memoirId: null })
  go(world, reader('a'))
  world.context = { ...world.context, draftId: 'a' }
  go(world, { view: 'settings', memoirId: null })
  assert.equal(world.browser.hash, '#/settings')

  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.shown, { view: 'reader', memoirId: 'a', overlay: null })
  assert.equal(world.confirms.length, 0)

  world.browser.forward()
  world.browser.settle()
  assert.equal(world.shown.view, 'settings')
  assert.equal(world.router.current.index, 3)
})

test('going to the screen already shown adds no entry', () => {
  const world = createWorld()
  go(world, { view: 'settings', memoirId: null })
  go(world, { view: 'settings', memoirId: null })
  assert.equal(world.browser.entries.length, 2)
})

test('Back closes an open dialog first, then moves on', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, reader('a'))
  world.router.openOverlay('share')
  world.shown.overlay = 'share'
  assert.equal(world.browser.entries.length, 3)

  world.browser.back()
  world.browser.settle()
  // The reader is still shown; only the dialog went.
  assert.deepEqual(world.shown, { view: 'reader', memoirId: 'a', overlay: null })
  assert.equal(world.router.current.index, 1)

  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.view, 'archive')
})

test('closing a dialog yourself steps over its entry, and Back then leaves the screen it was on', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, reader('a'))
  world.router.openOverlay('cinema')
  world.router.closeOverlay()
  world.browser.settle()
  assert.equal(world.router.current.overlay, null)
  assert.equal(world.router.current.index, 1)
  assert.equal(world.browser.position, 1)
  // Nothing changed on screen.
  assert.equal(world.plans.length, 0)

  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.view, 'archive')
})

test('a dialog replaced by a screen leaves one entry, not two', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, { view: 'settings', memoirId: null })
  world.router.openOverlay('clear')
  go(world, LIBRARY)
  assert.equal(world.browser.entries.length, 3)
  assert.equal(world.browser.hash, '#/')
  assert.equal(world.router.current.overlay, null)
  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.view, 'settings')
})

test('Forward onto a dialog that cannot be shown shows its screen without it', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, reader('a'))
  world.router.openOverlay('share')
  world.router.closeOverlay()
  world.browser.settle()
  world.browser.forward()
  world.browser.settle()
  // The share dialog comes back because the open memoir is still there.
  assert.equal(world.shown.overlay, 'share')

  // Without that memoir open it does not.
  const other = createWorld({ draftId: null, archiveIds: ['a'] })
  go(other, reader('a'))
  other.context = { ...other.context, draftId: 'a' }
  other.router.openOverlay('share')
  other.browser.back()
  other.browser.settle()
  other.context = { ...other.context, draftId: null }
  other.browser.forward()
  other.browser.settle()
  assert.equal(other.shown.overlay, null)
  assert.equal(other.router.current.overlay, null)
  assert.equal(readHistoryState(other.browser.state)?.overlay, null)
})

test('a refused move leaves the person where they were and the history in order', () => {
  // A saved memoir is open with edits; Back and Forward would open another one.
  const world = createWorld({ draftId: 'a', draftUnsaved: true, answers: [false, false] })
  go(world, reader('b'))
  world.context = { ...world.context, draftId: 'a', draftUnsaved: true }
  go(world, reader('a'))
  go(world, { view: 'settings', memoirId: null })
  const entriesBefore = world.browser.entries.map((entry) => entry.hash)
  const indexBefore = world.router.current.index

  // Back to the settings' previous entry (reader a): fine. Back again goes to reader b, which would replace the draft.
  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.memoirId, 'a')
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.confirms, [CONFIRM_OPEN_MEMOIR])
  // Still on reader a, the draft untouched, and the browser is back on that entry.
  assert.deepEqual(world.shown, { view: 'reader', memoirId: 'a', overlay: null })
  assert.equal(world.context.draftId, 'a')
  assert.equal(world.context.draftUnsaved, true)
  assert.equal(world.router.current.index, indexBefore - 1)
  assert.equal(world.browser.position, indexBefore - 1)
  assert.deepEqual(world.browser.entries.map((entry) => entry.hash), entriesBefore)

  // Forward still works from there, and refusing again changes nothing more.
  world.browser.forward()
  world.browser.settle()
  assert.equal(world.shown.view, 'settings')
  assert.equal(world.confirms.length, 1)
})

test('an accepted move replaces the open memoir', () => {
  const world = createWorld({ draftId: 'a', draftUnsaved: true, answers: [true] })
  go(world, reader('b'))
  world.context = { ...world.context, draftId: 'a', draftUnsaved: true }
  go(world, reader('a'))
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.confirms, [CONFIRM_OPEN_MEMOIR])
  assert.deepEqual(world.shown, { view: 'reader', memoirId: 'b', overlay: null })
  assert.equal(world.context.draftId, 'b')
})

test('a saved memoir with nothing unsaved opens without a question', () => {
  const world = createWorld({ draftId: 'a', draftUnsaved: false })
  go(world, reader('b'))
  go(world, reader('a'))
  world.browser.back()
  world.browser.settle()
  assert.equal(world.confirms.length, 0)
  assert.equal(world.shown.memoirId, 'b')
})

test('going back to New memoir with an unsaved story asks, and keeps the story when refused', () => {
  const world = createWorld({ draftId: 'g', draftUnsaved: true, archiveIds: [], answers: [false, true] })
  go(world, { view: 'compose', memoirId: null })
  go(world, reader('g'))
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.confirms, [CONFIRM_START_NEW_MEMOIR])
  assert.equal(world.shown.view, 'reader')
  assert.equal(world.context.draftId, 'g')

  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.view, 'compose')
  assert.equal(world.context.draftId, null)
  assert.equal(world.plans.at(-1)?.dropDraft, true)
})

test('New memoir keeps its photos when you come back to it', () => {
  const plan = planNavigation(
    { location: { view: 'compose', memoirId: null }, overlay: null },
    { archiveReady: true, archiveIds: [], draftId: null, draftUnsaved: false, composeUnsaved: true, isGenerating: false, memoirCount: 0, canClearArchive: false },
  )
  assert.equal(plan.kind, 'show')
  assert.equal(plan.kind === 'show' && plan.confirm, null)
  assert.equal(plan.kind === 'show' && plan.dropDraft, false)
})

test('a memoir that is gone goes to the Library and the address says so', () => {
  const world = createWorld({ archiveIds: ['a'] })
  go(world, reader('a'))
  world.context = { ...world.context, draftId: null, archiveIds: [] } // deleted since
  go(world, LIBRARY)
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.shown, { view: 'archive', memoirId: null, overlay: null })
  assert.equal(world.browser.hash, '#/')
  assert.equal(world.router.current.index, 1)
  assert.equal(world.plans.at(-1)?.redirected, true)
})

test('while the library is loading a saved memoir cannot be opened, and the move is undone', () => {
  const world = createWorld({ archiveReady: false, archiveIds: [] })
  go(world, { view: 'settings', memoirId: null })
  world.browser.typeHash('#/m/a')
  world.browser.settle()
  assert.equal(world.shown.view, 'settings')
  assert.equal(world.browser.position, 1)
})

test('an address typed by hand is understood and then belongs to the history', () => {
  const world = createWorld({ archiveIds: ['a'] })
  world.browser.typeHash('#/settings')
  world.browser.settle()
  assert.equal(world.shown.view, 'settings')
  assert.equal(world.router.current.index, 1)
  assert.deepEqual(readHistoryState(world.browser.state), { index: 1, overlay: null })

  world.browser.typeHash('#/garbage')
  world.browser.settle()
  assert.equal(world.shown.view, 'archive')
})

test('reload keeps the entry number, and drops a dialog that cannot survive it', () => {
  const browser = new FakeBrowser('#/m/a', makeHistoryState({ index: 4, overlay: 'share' }))
  const router = createHistoryRouter(browser, () => browser.hash)
  assert.deepEqual(router.current, { index: 4, location: reader('a'), overlay: null })
  assert.deepEqual(readHistoryState(browser.state), { index: 4, overlay: null })

  const fresh = new FakeBrowser('#/settings')
  const freshRouter = createHistoryRouter(fresh, () => fresh.hash)
  assert.equal(freshRouter.current.index, 0)
  assert.equal(freshRouter.current.location.view, 'settings')
})

test('when history cannot be written the app still works, only without Back', () => {
  const browser = new FakeBrowser('')
  browser.throwOnWrite = true
  const router = createHistoryRouter(browser, () => browser.hash)
  assert.doesNotThrow(() => {
    router.push({ view: 'settings', memoirId: null })
    router.openOverlay('share')
    router.closeOverlay()
    router.replace(LIBRARY)
  })
})

test('plans: nothing unsaved is dropped without a question', () => {
  const base: NavContext = {
    archiveReady: true, archiveIds: ['a', 'b'], draftId: null, draftUnsaved: false,
    composeUnsaved: false, isGenerating: false, memoirCount: 2, canClearArchive: true,
  }
  const target = (location: NavLocation) => ({ location, overlay: null })

  // Opening another memoir over unsaved New memoir work, or an unsaved draft, asks.
  assert.equal((planNavigation(target(reader('a')), { ...base, composeUnsaved: true }) as ShowPlan).confirm, CONFIRM_OPEN_MEMOIR)
  assert.equal((planNavigation(target(reader('a')), { ...base, draftId: 'b', draftUnsaved: true }) as ShowPlan).confirm, CONFIRM_OPEN_MEMOIR)
  // The memoir that is already open is shown as it is, edits and all.
  const same = planNavigation(target({ view: 'editor', memoirId: 'a' }), { ...base, draftId: 'a', draftUnsaved: true }) as ShowPlan
  assert.equal(same.confirm, null)
  assert.equal(same.openMemoirId, null)
  // An unsaved example or story that is not in the library is still the open memoir.
  assert.equal((planNavigation(target(reader('example')), { ...base, draftId: 'example', draftUnsaved: true }) as ShowPlan).confirm, null)
  // Opening while a story is being written cancels the writing.
  assert.equal((planNavigation(target(reader('a')), { ...base, isGenerating: true }) as ShowPlan).cancelGeneration, true)
  // The Library and Settings never ask.
  for (const location of [LIBRARY, { view: 'settings', memoirId: null } as NavLocation]) {
    assert.equal((planNavigation(target(location), { ...base, draftId: 'a', draftUnsaved: true, composeUnsaved: true }) as ShowPlan).confirm, null)
  }
  // A reader address with no id, or an unknown one, is the Library.
  assert.equal((planNavigation(target({ view: 'reader', memoirId: null }), base) as ShowPlan).redirected, true)
  assert.equal((planNavigation(target(reader('zzz')), base) as ShowPlan).location.view, 'archive')
  // The clear dialog needs memoirs to clear; the slideshow needs the open memoir.
  assert.equal((planNavigation({ location: { view: 'settings', memoirId: null }, overlay: 'clear' }, { ...base, memoirCount: 0, canClearArchive: false }) as ShowPlan).overlay, null)
  assert.equal((planNavigation({ location: reader('a'), overlay: 'cinema' }, { ...base, draftId: 'a' }) as ShowPlan).overlay, 'cinema')
  assert.equal((planNavigation({ location: reader('a'), overlay: 'cinema' }, base) as ShowPlan).overlay, null)
  assert.equal((planNavigation({ location: { view: 'editor', memoirId: 'a' }, overlay: 'share' }, { ...base, draftId: 'a' }) as ShowPlan).overlay, null)
})

test('a push during overlay close waits for popstate and leaves history in order', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, reader('a'))
  world.router.openOverlay('share')
  world.router.closeOverlay()
  assert.equal(world.router.current.overlay, 'share')
  go(world, { view: 'settings', memoirId: null })
  world.browser.settle()
  assert.equal(world.router.current.location.view, 'settings')
  assert.equal(world.router.current.index, 2)
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.shown, { view: 'reader', memoirId: 'a', overlay: null })
})

test('a late clear cannot close a newer Share dialog', () => {
  const world = createWorld({ draftId: 'a' })
  go(world, { view: 'settings', memoirId: null })
  world.router.openOverlay('clear')
  const deleting = world.router.current
  world.browser.back()
  world.browser.settle()
  go(world, reader('a'))
  world.router.openOverlay('share')
  assert.equal(world.router.closeOverlay(deleting), false)
  assert.equal(world.router.current.overlay, 'share')
  world.browser.back()
  world.browser.settle()
  assert.equal(world.shown.overlay, null)
  assert.equal(world.shown.view, 'reader')
})

for (const { name, moves, destination, refused } of [
  { name: 'double Back', moves: [-1], destination: 'compose' },
  { name: 'Back then Forward', moves: [1], destination: 'reader' },
  { name: 'a jump of several entries', moves: [-2], destination: 'archive' },
  { name: 'a refused pop', moves: [-1], destination: 'reader', refused: true },
]) {
  test(`${name} during a pending close leaves the router usable`, () => {
    const world = createWorld({ draftId: 'a', draftUnsaved: !!refused })
    const { browser, router } = world
    go(world, { view: 'compose', memoirId: null })
    go(world, reader('a'))
    router.openOverlay('share')
    router.closeOverlay()
    go(world, { view: 'settings', memoirId: null })
    for (const move of moves) browser.go(move)
    browser.settle()

    assert.equal(router.current.location.view, destination)
    assert.equal(router.current.overlay, name === 'Back then Forward' ? 'share' : null)
    assert.deepEqual(world.shown, { ...router.current.location, overlay: router.current.overlay })
    assert.deepEqual(parseHash(browser.hash), router.current.location)
    assert.equal(browser.position, router.current.index)
    assert.deepEqual(world.confirms, refused ? [CONFIRM_START_NEW_MEMOIR] : [])

    go(world, reader('a'))
    router.openOverlay('share')
    assert.equal(router.closeOverlay(), true)
    browser.settle()
    assert.deepEqual(router.current.location, reader('a'))
    assert.equal(router.current.overlay, null)
    assert.equal(browser.hash, '#/m/a')
  })
}

test('Back closes the Year chooser and Forward reopens the same day', () => {
  const world = createWorld()
  go(world, { view: 'settings', memoirId: null })
  go(world, LIBRARY)
  world.router.openOverlay('year:2026-06-16')
  world.browser.back()
  world.browser.settle()
  assert.deepEqual(world.shown, { view: 'archive', memoirId: null, overlay: null })
  world.browser.forward()
  world.browser.settle()
  assert.equal(world.shown.overlay, 'year:2026-06-16')
})

test('a refused pop during a reload leaves the library view ready to open the remembered memoir', () => {
  for (const delta of [-1, 1]) {
    const browser = new FakeBrowser('#/m/b', makeHistoryState({ index: 0, overlay: null }))
    browser.pushState(makeHistoryState({ index: 1, overlay: null }), '', '#/m/a')
    browser.pushState(makeHistoryState({ index: 2, overlay: null }), '', '#/m/b')
    browser.position = 1
    const router = createHistoryRouter(browser, () => browser.hash)
    const context = createWorld({ archiveReady: false, archiveIds: [] }).context
    browser.go(delta)
    const result = applyPop(router, context, () => assert.fail('a wait needs no confirmation'))
    assert.equal(result.kind, 'refused')
    assert.equal(shouldSyncRefusedPop(result, true), false)
    assert.equal(browser.hash, '#/m/a')
    assert.deepEqual(router.current.location, { view: 'reader', memoirId: 'a' })
    const ready = planNavigation(router.current, { ...context, archiveReady: true, archiveIds: ['a', 'b'] })
    assert.equal(ready.kind === 'show' && ready.openMemoirId, 'a')
  }
})

test('only an interrupted overlay close needs view sync after a refused pop', () => {
  const world = createWorld({ draftId: 'a', draftUnsaved: true })
  go(world, { view: 'reader', memoirId: 'b' })
  go(world, { view: 'reader', memoirId: 'a' })
  world.browser.back()
  const refused = applyPop(world.router, world.context, () => false)
  assert.equal(shouldSyncRefusedPop(refused, false), false)

  world.router.openOverlay('share')
  assert.equal(world.router.closeOverlay(), true)
  world.browser.back()
  const interrupted = applyPop(world.router, world.context, () => false)
  assert.equal(interrupted.kind, 'refused')
  assert.equal(shouldSyncRefusedPop(interrupted, false), true)
  assert.equal(shouldSyncRefusedPop(interrupted, true), false)
  assert.deepEqual(world.router.current.location, { view: 'reader', memoirId: 'a' })
  assert.equal(world.router.current.overlay, null)
})

test('history can reopen the clear dialog when the stored count is unknown', () => {
  const target = { location: { view: 'settings', memoirId: null }, overlay: 'clear' } as const
  const { context } = createWorld({ memoirCount: 0, canClearArchive: true })
  const plan = planNavigation(target, context)
  assert.equal(plan.kind === 'show' && plan.overlay, 'clear')
})
