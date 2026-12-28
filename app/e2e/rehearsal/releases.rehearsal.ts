import { writeMemoir, saveOpenMemoir, MOCK_STORY } from '../support/app.ts'
import {
  deleteAll, expect, libraryOf, liveRecord, memoirRows, retitle, row, SEAL_DAY, seedLibrary, test, titleOf, toLibrary, waitForMigration,
} from './harness.ts'

/** The databases a library can be in. What is kept beside it (docs/21) is a database of its own, which no layout of the library knows. */
const libraryDatabases = ({ databases }: { databases: string[] }) => databases.filter((name) => name !== 'memoir.extras')

test('A opens the library unchanged, B migrates it, and rolling back to A and forward again loses nothing', async ({ rig }) => {
  await seedLibrary(rig)
  const seeded = await rig.inspect()
  expect(liveRecord(seeded)?.memoirs).toHaveLength(30)
  expect(libraryDatabases(seeded)).toEqual(['memoir.client'])

  // a. Release A: the old record is not rewritten, and no new database appears after the launch or after an edit.
  const a = await rig.open('a')
  await expect(a.locator('.diary-open')).toHaveCount(30)
  const opened = await rig.inspect()
  expect(libraryDatabases(opened)).toEqual(['memoir.client'])
  expect(opened.client['memoir.archive']).toBe(seeded.client['memoir.archive'])
  const before = await libraryOf(a)
  expect(before).toHaveLength(30)
  expect(before.every((memoir) => memoir.assets.length === 2 && memoir.assets.every((asset) => asset.dataUrl.startsWith('data:image/png;base64,')))).toBe(true)
  expect(before.filter((memoir) => memoir.sealedUntil === SEAL_DAY).map((memoir) => memoir.id)).toEqual(['seed-1'])
  expect(before.filter((memoir) => memoir.people && memoir.feeling)).toHaveLength(10)
  expect(before.filter((memoir) => memoir.ownWords)).toHaveLength(7)
  await retitle(a, titleOf(2), 'Edited in A')
  expect(libraryDatabases(await rig.inspect())).toEqual(['memoir.client'])
  const beforeB = await libraryOf(a)
  // The comparison sees a change of one field: it cannot pass by looking at nothing.
  expect(beforeB).not.toEqual(before)
  await a.close()

  // b. Release B: the library is the same, field by field, and the old record is the sentinel.
  const b = await rig.open('b')
  const migrated = await waitForMigration(rig)
  expect(libraryDatabases(migrated)).toEqual(['memoir.client', 'memoir.library'])
  expect(migrated.library?.counts.memoirs).toBe(30)
  expect(migrated.library?.counts.assets).toBe(60)
  expect(liveRecord(migrated)?.memoirs).toHaveLength(1)
  await b.reload()
  await expect(b.locator('.diary-open')).toHaveCount(30)
  await expect(row(b, titleOf(1))).toHaveCount(0)
  expect(await libraryOf(b)).toEqual(beforeB)
  await b.close()

  // c. Back to A: it uses the library it did not make. Adding and editing work.
  const rolledBack = await rig.open('a')
  await expect(rolledBack.locator('.diary-open')).toHaveCount(30)
  expect(await libraryOf(rolledBack)).toEqual(beforeB)
  await writeMemoir(rolledBack, { ownWords: 'Written after the rollback.' })
  await saveOpenMemoir(rolledBack)
  await retitle(rolledBack, titleOf(3), 'Edited after the rollback')
  const changed = await libraryOf(rolledBack)
  expect(changed).toHaveLength(31)
  const stored = await rig.inspect()
  expect(stored.library?.counts.memoirs).toBe(31)
  expect(liveRecord(stored)?.memoirs).toHaveLength(1)
  await rolledBack.close()

  // And B again: everything is there.
  const again = await rig.open('b')
  await expect(again.locator('.diary-open')).toHaveCount(31)
  await expect(row(again, MOCK_STORY.title)).toBeVisible()
  expect(await libraryOf(again)).toEqual(changed)
  await expect(again.getByRole('region', { name: 'Memoirs an older version no longer lists' })).toHaveCount(0)
})

test('A makes no library through Delete all', async ({ rig }) => {
  await seedLibrary(rig)
  const page = await rig.open('a')
  await deleteAll(page)
  await page.reload()
  await toLibrary(page)
  await expect(memoirRows(page)).toHaveCount(0)
  const stored = await rig.inspect()
  expect(libraryDatabases(stored)).toEqual(['memoir.client'])
  expect(liveRecord(stored)?.memoirs ?? []).toEqual([])
})
