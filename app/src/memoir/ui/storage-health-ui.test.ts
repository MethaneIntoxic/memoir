import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../../test-support/register-tsx.mjs'
import { assertPlainCopy } from '../../test-support/copy-rules.ts'
import type { LibraryBar } from '../storage-health.ts'
import { describeBackupReminder, describeReminderLine } from '../storage-health-copy.ts'

const { LibraryBackupBar } = await import('./LibraryBackupBar.tsx')
const { SettingsScreen } = await import('./SettingsScreen.tsx')
const { NoticeBar } = await import('./NoticeBar.tsx')

const noop = () => {}
const NOW = new Date('2026-09-01T12:00:00.000Z')
const REMINDER = describeBackupReminder({ basis: 'share', lastAt: new Date(NOW.getTime() - 12 * 86_400_000).toISOString(), denied: false }, NOW)

function bar(kind: LibraryBar, extra: { busy?: boolean } = {}) {
  return renderToStaticMarkup(createElement(LibraryBackupBar, { bar: kind, reminderText: REMINDER, busy: extra.busy ?? false, onBackUp: noop, onNotNow: noop }))
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

const KINDS: LibraryBar[] =['space-amber', 'space-red', 'large', 'reminder']

test('every backup bar is a quiet region with Back up and Not now, never an alert and never a dialog', () => {
  for (const kind of KINDS) {
    const html = bar(kind)
    assert.match(html, /role="region"/, kind)
    assert.doesNotMatch(html, /role="alert"|role="dialog"|role="alertdialog"|aria-modal/, `${kind}: not announced each time the Library opens, and not a modal`)
    assert.match(html, />Back up</, kind)
    assert.match(html, />Not now</, kind)
    assert.match(html, /aria-label="[^"]+"/, `${kind}: a region has a name`)
    assert.ok(html.indexOf('>Back up<') < html.indexOf('>Not now<'), 'the action first, the dismissal after')
  }
})

test('no backup bar takes the focus: no autofocus, no focus-once, no tabindex', () => {
  for (const kind of KINDS) {
    const html = bar(kind)
    assert.doesNotMatch(html, /autofocus/i, kind)
    assert.doesNotMatch(html, /data-focus-once/, kind)
    assert.doesNotMatch(html, /tabindex/i, kind)
  }
  // Markup cannot show a ref that focuses, so the source is read too: neither the bar nor the Settings lines call focus or use focusOnce.
  for (const file of ['LibraryBackupBar.tsx', 'NoticeBar.tsx']) {
    const source = withoutComments(readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'))
    assert.doesNotMatch(source, /\.focus\(|focusOnce|autoFocus|useEffect|ref=/, `${file} never moves the focus`)
  }
  const settings = withoutComments(readFileSync(new URL('./SettingsScreen.tsx', import.meta.url), 'utf8'))
  assert.doesNotMatch(settings, /\.focus\(|focusOnce|autoFocus/, 'Settings never moves the focus')
})

test('low storage is the plain bar at amber and the error colour at red, and neither is read out as an alert', () => {
  const amber = bar('space-amber')
  const red = bar('space-red')
  assert.match(amber, /aria-label="Low storage"/)
  assert.match(red, /aria-label="Low storage"/)
  assert.match(amber, /Storage is getting full\./)
  assert.match(red, /Storage is almost full\./)
  assert.doesNotMatch(amber, /is-alert/)
  assert.match(red, /class="[^"]*is-alert/, 'the error colour is the only second colour docs 16 allows')
  assert.match(red, /role="region"/, 'the colour does not make it an announcement')
  assert.match(amber, /Back up your library, then free some space on this device/)
})

test('the reminder bar says what the reminder says, and the large-library bar keeps its line', () => {
  const html = bar('reminder')
  assert.match(html, /aria-label="Backup reminder"/)
  assert.match(html, /You last shared a backup 12 days ago\./)
  assert.match(bar('large'), /Your library is getting large\. A backup file keeps it safe\./)
  assert.match(bar('large'), /aria-label="Backup suggestion"/)
})

test('Back up waits while a backup or restore is running, and Not now never waits', () => {
  for (const kind of KINDS) {
    const html = bar(kind, { busy: true })
    assert.match(html, /<button[^>]*disabled=""[^>]*>Back up</, kind)
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>Not now</, kind)
  }
  assert.doesNotMatch(bar('reminder'), /disabled/)
})

test('a notice bar made with `danger` has the colour and not the announcement; with `alert` it has both', () => {
  const render = (props: { alert?: boolean; danger?: boolean }) => renderToStaticMarkup(createElement(NoticeBar, { label: 'x', actions: null, children: 'Text', ...props }))
  assert.match(render({ danger: true }), /is-alert/)
  assert.match(render({ danger: true }), /role="region"/)
  assert.match(render({ alert: true }), /is-alert/)
  assert.match(render({ alert: true }), /role="alert"/)
  assert.doesNotMatch(render({}), /is-alert|role="alert"/)
})

function settings(extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(SettingsScreen, {
    health: 'Ready',
    healthState: 'ready',
    privacyNote: 'Your library stays in this browser.',
    memoirCount: 3,
    canClearArchive: true,
    showDebugUi: false,
    hasDraft: false,
    onRefreshHealth: noop,
    onImport: noop,
    onOpenSampleRoll: noop,
    onExportDiagnostics: noop,
    onRequestClearArchive: noop,
    onBackupLibrary: () => true,
    onRestoreBackup: noop,
    ...extra,
  }))
}

test('Settings: with nothing to say there is no reminder, no size and no warning line', () => {
  const html = settings({ lastBackupLabel: 'Last backed up 3 days ago' })
  assert.match(html, /Last backed up 3 days ago/)
  assert.doesNotMatch(html, /settings-reminder|settings-storage|settings-space/)
  assert.doesNotMatch(html, /Room is/)
})

test('Settings: the reminder is a plain line under "Last backed up", not a prompt', () => {
  const line = describeReminderLine({ basis: 'backup', denied: false })
  const html = settings({ lastBackupLabel: 'Last backed up 41 days ago', reminderLine: line })
  const backed = html.indexOf('Last backed up 41 days ago')
  const reminder = html.indexOf('Your library has changed since then.')
  assert.ok(backed > 0 && reminder > backed, 'the reminder comes after the time of the last backup')
  assert.match(html, /<p class="settings-backup-status settings-reminder">Your library has changed since then\. A backup keeps your memoirs safe\.<\/p>/)
  assert.doesNotMatch(html.slice(reminder - 80, reminder + 200), /role=/, 'not announced')
  // It is a line and not a dialog or a button: the one Back up library button of Settings is still the only way to back up.
  assert.equal((html.match(/>Back up library</g) ?? []).length, 1)
  assert.doesNotMatch(html, /Not now/, 'no dismissal in Settings: it is a status')
})

test('Settings: the size and the low-room line, amber in the text colour and red in the error colour', () => {
  const amber = settings({ storageLine: 'About 41 MB used. About 150 MB of space left.', spaceLevel: 'amber' })
  assert.match(amber, /About 41 MB used\. About 150 MB of space left\./)
  assert.match(amber, /<p class="settings-space"><strong>Storage is getting full\.<\/strong> Back up your library/)
  const red = settings({ storageLine: 'About 41 MB used. No space left.', spaceLevel: 'red' })
  assert.match(red, /<p class="settings-space is-warning"><strong>Storage is almost full\.<\/strong> New memoirs may not save\./)
  assert.doesNotMatch(red, /role="alert"/)
  // The size alone, with no warning.
  const sized = settings({ storageLine: 'About 41 MB used.' })
  assert.match(sized, /About 41 MB used\./)
  assert.doesNotMatch(sized, /settings-space/)
})

test('Settings: the controls are as they were, and a backup can still be started with the reminder showing', () => {
  const html = settings({ reminderLine: describeReminderLine({ basis: 'never', denied: true }), spaceLevel: 'red', storageLine: 'About 1 MB used.' })
  assert.match(html, /<button type="button" class="btn btn-secondary">Back up library<\/button>/, 'enabled with memoirs')
  assert.match(html, />Restore backup</)
  assert.match(html, />Import a \.memoir file</)
  assert.match(html, />Delete all memoirs</)
  assert.match(html, /Protect backup with a password/)
  assert.match(settings({ memoirCount: 0 }), /<button type="button" class="btn btn-secondary" disabled="">Back up library<\/button>/, 'nothing to back up: disabled, as before')
})

test('every line the Library and Settings draw for 5c follows the wording rules', () => {
  const lines = [
    ...KINDS.flatMap((kind) => [...bar(kind).matchAll(/>([^<>]+)</g)].map((match) => match[1].replace(/&#x27;/g, "'"))),
    ...[...settings({ reminderLine: 'Your library has changed since then. A backup keeps your memoirs safe.', spaceLevel: 'red', storageLine: 'About 41 MB used.' }).matchAll(/class="settings-(?:reminder|space|storage)[^"]*"[^>]*>(?:<strong>)?([^<]+)/g)].map((match) => match[1].replace(/&#x27;/g, "'")),
  ]
  assert.ok(lines.length >= 10)
  for (const line of lines) assertPlainCopy(line.trim())
})

test('Settings shows both lines: the last backup stays, and the share sits under it', () => {
  const both = settings({ lastBackupLabel: 'Last backed up 30 days ago', sharedBackupLine: 'You last shared a backup 3 days ago' })
  const backed = both.indexOf('Last backed up 30 days ago')
  const shared = both.indexOf('You last shared a backup 3 days ago')
  assert.ok(backed > 0 && shared > backed, 'the real backup time first, the share under it')
  assert.match(both, /<p class="settings-backup-status settings-shared">You last shared a backup 3 days ago<\/p>/)
  const only = settings({ lastBackupLabel: 'Last backed up 30 days ago', sharedBackupLine: null })
  assert.match(only, /Last backed up 30 days ago/)
  assert.doesNotMatch(only, /settings-shared/)
  // The low-room line is not a live region: it would be read out again each time Settings opens.
  assert.doesNotMatch(settings({ spaceLevel: 'red' }), /settings-space[^>]*role=/)
})

test('the Library heading is a place for the focus to go when a bar is dismissed: it has the id and is not a tab stop', () => {
  const source = withoutComments(readFileSync(new URL('./ArchiveScreen.tsx', import.meta.url), 'utf8'))
  assert.match(source, /<h1 id=\{LIBRARY_HEADING_ID\} className="screen-title" tabIndex=\{-1\}>Library<\/h1>/)
})
