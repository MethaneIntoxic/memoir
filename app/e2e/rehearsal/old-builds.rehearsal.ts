import type { Page } from '@playwright/test'
import { saveOpenMemoir, writeMemoir, MOCK_STORY } from '../support/app.ts'
import {
  BEFORE, deleteAll, expect, libraryOf, liveRecord, memoirRows, NOW, row, seedLibrary, test, titleOf, waitForMigration, type Rig,
} from './harness.ts'

const removedNotice = (page: Page) => page.getByRole('region', { name: 'Memoirs an older version no longer lists' })
const heldNotice = (page: Page) => page.getByRole('region', { name: 'Memoirs from an older copy' })

/** A step 1 tab that loaded the library before Release B was served: it holds the whole list in memory. */
async function openStaleTab(rig: Rig): Promise<Page> {
  const stale = await rig.open('step1')
  await expect(row(stale, titleOf(5))).toBeVisible()
  return stale
}

/** Deletes one memoir in the step 1 tab, which writes its whole list back to the old record. */
async function deleteInStaleTab(rig: Rig, stale: Page, title: string): Promise<void> {
  await stale.bringToFront()
  await stale.getByRole('button', { name: `Delete ${title}` }).click()
  await expect(row(stale, title)).toHaveCount(0)
  // The old build's write reached the old record: without this, nothing after it would be tested.
  await expect.poll(async () => liveRecord(await rig.inspect())?.v4).toBeUndefined()
}

async function openMigrated(rig: Rig): Promise<Page> {
  const page = await rig.open('b')
  await waitForMigration(rig)
  await page.reload()
  await expect(page.locator('.diary-open')).toHaveCount(30)
  return page
}

test('a save by a build below the floor is collected, and a stale tab\'s deletion is only ever a question', async ({ rig }) => {
  await seedLibrary(rig, { seal: false })
  const stale = await openStaleTab(rig)
  const b = await openMigrated(rig)
  const before = await libraryOf(b)
  await b.close()

  // N1 case a: step 2 with the pass-through shows only the notice memoir, and saves one of its own.
  const below = await rig.open('p1a')
  await expect(below.locator('.diary-open')).toHaveCount(1)
  await expect(row(below, 'Update Memoir to see your library')).toBeVisible()
  await writeMemoir(below)
  await saveOpenMemoir(below)
  await expect.poll(async () => liveRecord(await rig.inspect())?.memoirs.length).toBe(2)
  await below.close()

  const collected = await rig.open('b')
  await expect(collected.locator('.diary-open')).toHaveCount(31)
  await expect(row(collected, MOCK_STORY.title)).toBeVisible()
  await expect(removedNotice(collected)).toHaveCount(0)
  await expect(heldNotice(collected)).toHaveCount(0)
  const withNew = await libraryOf(collected)
  expect(withNew.filter((memoir) => memoir.id.startsWith('seed-'))).toEqual(before)
  await collected.close()

  // N1 case b: the stale tab deletes one memoir.
  await deleteInStaleTab(rig, stale, titleOf(5))
  const asked = await rig.open('b')
  const notice = removedNotice(asked)
  await expect(notice).toBeVisible()
  await expect(notice.getByRole('listitem')).toHaveText([titleOf(5)])
  // Nothing is deleted until Remove is pressed.
  await expect(asked.locator('.diary-open')).toHaveCount(31)
  expect(await libraryOf(asked)).toEqual(withNew)
  await notice.getByRole('button', { name: 'Remove' }).click()
  await expect(notice).toHaveCount(0)
  await expect(asked.locator('.diary-open')).toHaveCount(30)
  await expect(row(asked, titleOf(5))).toHaveCount(0)
  expect(await libraryOf(asked)).toEqual(withNew.filter((memoir) => memoir.id !== 'seed-5'))
})

// A known product fault, not yet fixed (docs/19 "As built (5.4)"): after the migration the old record is the sentinel, so a stale
// build that cannot read the sealed envelope writes a list without it, and the notice offers the sealed memoir for removal
// too. `test.fail` turns this red the day it is fixed, so the mark is removed then.
test('a stale tab\'s deletion does not offer a sealed memoir it never read', async ({ rig }) => {
  await seedLibrary(rig)
  const stale = await openStaleTab(rig)
  await (await openMigrated(rig)).close()
  await deleteInStaleTab(rig, stale, titleOf(5))
  const asked = await rig.open('b')
  await expect(removedNotice(asked).getByRole('listitem').first()).toBeVisible()
  // Marked only here: a failure before this line is a real one.
  test.fail()
  await expect(removedNotice(asked).getByRole('listitem')).toHaveText([titleOf(5)], { timeout: 2_000 })
})

test('Delete all in B empties both databases, and a stale tab cannot bring anything back by itself', async ({ rig }) => {
  await seedLibrary(rig)
  const stale = await openStaleTab(rig)
  const b = await openMigrated(rig)
  await deleteAll(b)
  await b.reload()
  await expect(memoirRows(b)).toHaveCount(0)
  const empty = await rig.inspect()
  expect(empty.library?.counts).toMatchObject({ memoirs: 0, assets: 0, salvage: 0, tombstones: 0 })
  expect(Object.keys(empty.client).filter((key) => key !== 'memoir.archive')).toEqual([])
  expect(liveRecord(empty)?.memoirs.map((memoir) => memoir.id).filter((id) => id.startsWith('seed-')) ?? []).toEqual([])
  await b.close()

  await deleteInStaleTab(rig, stale, titleOf(5))
  const after = await rig.open('b')
  await expect(heldNotice(after)).toBeVisible()
  await expect(memoirRows(after)).toHaveCount(0)
  await after.reload()
  await expect(heldNotice(after)).toBeVisible()
  await expect(memoirRows(after)).toHaveCount(0)
  expect((await rig.inspect()).library?.counts.memoirs).toBe(0)
  await heldNotice(after).getByRole('button', { name: 'Remove them' }).click()
  await expect(heldNotice(after)).toHaveCount(0)
  await expect(memoirRows(after)).toHaveCount(0)
})

test('B waits 14 days after an old build without the build tag wrote, and then migrates', async ({ rig }) => {
  await seedLibrary(rig)
  await rig.at(BEFORE)
  const old = await openStaleTab(rig)
  await deleteInStaleTab(rig, old, titleOf(5))
  await old.close()

  await rig.at(new Date(BEFORE.getTime() + 13 * 86_400_000))
  const early = await rig.open('b')
  await expect(early.locator('.diary-open')).toHaveCount(29)
  // Long enough for a migration to have run: this library migrates in well under it.
  await early.waitForTimeout(2_000)
  const held = await rig.inspect()
  expect(held.library?.meta?.authoritative ?? false).toBe(false)
  expect(liveRecord(held)?.v4).toBeUndefined()
  expect(liveRecord(held)?.memoirs).toHaveLength(29)
  await early.close()

  await rig.at(NOW)
  const late = await rig.open('b')
  const migrated = await waitForMigration(rig)
  expect(migrated.library?.counts.memoirs).toBe(29)
  await expect(late.locator('.diary-open')).toHaveCount(29)
})
