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
    assert.match(html, /role="alert"/)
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
  assert.doesNotMatch(html, /you (have )?delet/i)
  assert.match(html, /<button[^>]*autofocus=""[^>]*>Keep</, 'Keep carries the focus')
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
  assert.match(html, /could not be removed/)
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
