import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import { parseArchiveMemoirs, parseArchiveReport, readArchive, readArchiveWithReport } from './storage.ts'
import { createSampleMemoir } from './test-fixtures.ts'

type FakeWindow = { localStorage: Storage }

function installLocalStorage(initial: Record<string, string>): { writes: string[] } {
  const data = new Map(Object.entries(initial))
  const writes: string[] = []
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(`set ${key}`)
      data.set(key, value)
    },
    removeItem: (key: string) => {
      writes.push(`remove ${key}`)
      data.delete(key)
    },
  } as unknown as Storage
  ;(globalThis as unknown as { window: FakeWindow }).window = { localStorage: storage }
  return { writes }
}

afterEach(() => {
  delete (globalThis as unknown as { window?: FakeWindow }).window
})

function brokenRecords() {
  const good = createSampleMemoir()
  const missingPhoto = {
    ...createSampleMemoir(),
    id: 'broken-1',
    title: 'Beach day',
    assets: [{ id: 'a1', name: 'a.jpg', width: 1, height: 1 }],
  }
  return { good, missingPhoto, records: [good, missingPhoto, 'junk', { title: 'No id' }, null] }
}

test('parseArchiveReport lists stored records that could not be read, without changing what loads', () => {
  const { good, records } = brokenRecords()
  for (const stored of [records, { version: 2, updatedAt: 'x', memoirs: records }, { version: 3, updatedAt: 'x', memoirs: records }]) {
    const report = parseArchiveReport(stored)
    assert.deepEqual(report.memoirs, [good])
    assert.deepEqual(report.memoirs, parseArchiveMemoirs(stored))
    assert.deepEqual(report.unreadable, [
      { id: 'broken-1', title: 'Beach day' },
      { id: null, title: null },
      { id: null, title: 'No id' },
      { id: null, title: null },
    ])
  }
  assert.deepEqual(parseArchiveReport({ nothing: true }), { memoirs: [], unreadable: [] })
})

test('readArchiveWithReport reports unreadable records, readArchive still returns only the readable ones, and nothing is written', async () => {
  const { good, records } = brokenRecords()
  const stored = JSON.stringify({ version: 2, updatedAt: '2026-06-14T00:00:00.000Z', memoirs: records })
  const env = installLocalStorage({ 'memoir.archive.v2': stored })

  const report = await readArchiveWithReport()
  assert.deepEqual(report.memoirs, [good])
  assert.equal(report.unreadable.length, 4)
  assert.deepEqual(await readArchive(), [good])
  assert.deepEqual(env.writes, [])
})

test('readArchiveWithReport reads the legacy store without migrating or deleting it', async () => {
  const { good, records } = brokenRecords()
  const env = installLocalStorage({ 'memoir.archive.v1': JSON.stringify(records) })
  const report = await readArchiveWithReport()
  assert.deepEqual(report.memoirs, [good])
  assert.equal(report.unreadable.length, 4)
  assert.deepEqual(env.writes, [])
})
