import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../../test-support/register-tsx.mjs'
import type { MigrationView, StorageNotice } from '../library-facade.ts'

const { StorageGateScreen, StorageNotices } = await import('./StorageNotices.tsx')

const noop = () => {}

function notices(list: StorageNotice[], extra: { migration?: MigrationView; localKeysLeft?: string[]; busy?: boolean } = {}) {
  return renderToStaticMarkup(createElement(StorageNotices, {
    notices: list,
    migration: extra.migration ?? { state: 'none' },
    localKeysLeft: extra.localKeysLeft ?? [],
    busy: extra.busy ?? false,
    onKeepAfterOldDeleteAll: noop,
    onBackUpFirst: noop,
    onRemoveAll: noop,
    onOldRemoved: noop,
    onOldHeld: noop,
    onDismiss: noop,
    onRetryMigration: noop,
    formatDate: () => '1 May 2026',
  }))
}

function gate(props: { clear?: { kind: 'unfinished' | 'cannot-open' } | null; readOnly?: 'newer-format' | 'unreadable-meta' | 'unavailable' | null; busy?: boolean }) {
  return renderToStaticMarkup(createElement(StorageGateScreen, { busy: false, onRetry: noop, ...props }))
}

const AT = '2026-05-01T00:00:00.000Z'

test('while a Delete all is pending the screen says so, offers Try again, and lists nothing', () => {
  for (const kind of ['unfinished', 'cannot-open'] as const) {
    const html = gate({ clear: { kind } })
    assert.match(html, /Delete all not finished/)
    assert.match(html, />Try again</)
    assert.match(html, /<p role="alert">/, 'only the message is the alert')
    assert.doesNotMatch(html, /<section[^>]*role=/, 'not the whole screen')
    assert.match(html, /<h1[^>]*tabindex="-1"/i, 'the heading can take the focus')
  }
  assert.match(gate({ clear: { kind: 'unfinished' }, busy: true }), /disabled/)
})

test('a library a newer build made says to update, with no retry; an unopenable one can be tried again', () => {
  const newer = gate({ readOnly: 'newer-format' })
  assert.match(newer, /Update Memoir/)
  assert.doesNotMatch(newer, /Try again/)
  const unavailable = gate({ readOnly: 'unavailable' })
  assert.match(unavailable, /Try again/)
})

test('an older version\'s Delete all asks Keep, Back up first or Remove all, with Keep the default and no "you deleted"', () => {
  const html = notices([{ kind: 'old-delete-all', at: AT }])
  assert.match(html, />Keep</)
  assert.match(html, />Back up first</)
  assert.match(html, />Remove all</)
  assert.match(html, /older version of Memoir cleared its copy/)
  assert.equal(html.match(/cleared its copy of your library/g)?.length, 1, 'said once: the bold title and the sentence after it do not repeat each other')
  assert.doesNotMatch(html, /you (have )?delet/i)
  assert.match(html, /<button[^>]*data-focus-once="old-delete-all@[^"]*"[^>]*>Keep</, 'Keep is the one that takes the focus, once')
  assert.doesNotMatch(html, /autofocus/i, 'never an autoFocus, which fires on every mount')
  assert.ok(html.indexOf('>Keep<') < html.indexOf('>Remove all<'), 'Keep comes first')
})

test('memoirs an older version no longer lists: names them, but never a sealed one', () => {
  const html = notices([{
    kind: 'old-removed',
    at: AT,
    entries: [
      { id: 'a', title: 'Trip to Lisbon', sealed: false, known: true },
      { id: 'b', title: null, sealed: true, known: true },
      { id: 'c', title: null, sealed: false, known: false },
    ],
  }])
  assert.match(html, /Trip to Lisbon/)
  assert.match(html, /A sealed memoir/)
  assert.match(html, /<li>A memoir<\/li>/)
  assert.match(html, />Keep</)
  assert.match(html, />Remove</)
  assert.match(html, /no longer in an older version/)
  assert.doesNotMatch(html, /you (have )?delet/i)
})

test('held snapshots ask Add them or Remove them, and nothing is the default', () => {
  const html = notices([{ kind: 'old-held', at: AT, count: 2, held: 'stale-source' }])
  assert.match(html, />Add them</)
  assert.match(html, />Remove them</)
  assert.doesNotMatch(html, /autofocus/i)
  assert.match(html, /2 memoirs/)
})

test('the information notices close with Done', () => {
  const rebuilt = notices([{ kind: 'library-rebuilt', at: AT, from: AT }])
  assert.match(rebuilt, /rebuilt from the copy of 1 May 2026/)
  assert.match(rebuilt, />Done</)
  const missing = notices([{ kind: 'library-not-found', at: AT }])
  assert.match(missing, /wasn&#x27;t found/)
  assert.match(missing, />Done</)
})

test('keys that could not be removed are an alert', () => {
  const html = notices([], { localKeysLeft: ['memoir.archive.v2'] })
  assert.match(html, /role="alert"/)
  assert.match(html, /couldn&#x27;t be removed/)
  assert.doesNotMatch(html, /memoir\.archive\.v2/, 'a storage key is not shown')
})

test('the migration bars: running and waiting have no buttons, blocked can be tried again', () => {
  assert.match(notices([], { migration: { state: 'running', phase: 'copying', copied: 3, total: 10 } }), /3 of 10/)
  assert.doesNotMatch(notices([], { migration: { state: 'running', phase: 'copying', copied: 3, total: 10 } }), /<button/)
  assert.match(notices([], { migration: { state: 'waiting', retryAfter: AT } }), /finish tidying your library later/)
  const blocked = notices([], { migration: { state: 'blocked', reason: 'quota' } })
  assert.match(blocked, /Try again/)
  assert.match(blocked, /Back up/)
})

test('nothing is drawn when there is nothing to say, and the per-device gate says nothing', () => {
  assert.equal(notices([]), '')
  assert.equal(notices([], { migration: { state: 'held-back', since: AT } }), '')
  assert.equal(notices([], { migration: { state: 'none' } }), '')
})

test('buttons wait while an answer is being carried out', () => {
  const html = notices([{ kind: 'old-delete-all', at: AT }, { kind: 'old-held', at: AT, count: 1, held: 'mixed' }], { busy: true })
  assert.equal((html.match(/<button/g) ?? []).length, (html.match(/<button[^>]*disabled/g) ?? []).length)
})

test('Keep takes the focus once per notice, not while typing, and not while it is disabled', async () => {
  const { focusOnce } = await import('./focus-once.ts')
  const globals = globalThis as unknown as { document?: unknown }
  const before = globals.document
  const button = (disabled = false) => {
    const calls = { focus: 0 }
    return { calls, element: { disabled, focus: () => { calls.focus += 1 } } as unknown as HTMLButtonElement }
  }
  try {
    globals.document = { body: {}, activeElement: null }
    const first = button()
    focusOnce('n1@a')(first.element)
    focusOnce('n1@a')(first.element)
    focusOnce('n1@a')(button().element)
    assert.equal(first.calls.focus, 1, 'once for a notice, however often it renders or mounts')

    const disabled = button(true)
    focusOnce('n2@a')(disabled.element)
    assert.equal(disabled.calls.focus, 0, 'a disabled button cannot take it')

    globals.document = { body: {}, activeElement: { matches: (selector: string) => selector.includes('textarea') } }
    const typing = button()
    focusOnce('n3@a')(typing.element)
    assert.equal(typing.calls.focus, 0, 'a notice that arrives while someone types leaves the cursor alone')

    focusOnce('n4@a')(null)
  } finally {
    globals.document = before
  }
})
