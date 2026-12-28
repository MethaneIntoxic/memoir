import type { Page } from '@playwright/test'
import { expect, openApp, openButtonFor, saveOpenMemoir, test, writeMemoir, MOCK_STORY } from './support/app.ts'
import { expectNoViolations } from './support/axe.ts'
import { samplePhotos } from './support/png.ts'

/* Nothing written is lost: unsaved work after a closed or reloaded page, earlier versions, and deleted memoirs that can be put back. */

const summary = (page: Page) => page.getByRole('textbox', { name: 'Summary' })

/** How much of each kind the extras database holds. */
async function kept(page: Page): Promise<Record<string, number>> {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('memoir.extras')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const read = (store: string) => new Promise<IDBValidKey[]>((resolve, reject) => {
      const request = db.transaction(store).objectStore(store).getAllKeys()
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    const counts: Record<string, number> = { draft: 0, compose: 0, version: 0, trash: 0 }
    if (db.objectStoreNames.length) {
      for (const key of await read('records')) counts[String(key).split('|')[0]] += 1
      counts.photos = (await read('blobs')).length
    }
    db.close()
    return counts
  })
}

test('unsaved changes are still there after the page is reloaded or closed', async ({ page, context }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await summary(page).fill('Changed, not saved.')
  await expect.poll(async () => (await kept(page)).draft).toBe(1)

  await test.step('a reload comes back to the same place with the change', async () => {
    await page.reload()
    await expect(summary(page)).toHaveValue('Changed, not saved.')
    await expect(page.getByText('Unsaved changes')).toBeVisible()
  })

  let next = page
  await test.step('a new page finds it from the Library', async () => {
    await page.close()
    next = await context.newPage()
    await openApp(next)
    const bar = next.getByRole('region', { name: 'Unsaved memoir' })
    await expect(bar).toContainText(MOCK_STORY.title)
    await expectNoViolations(next, 'the Library with an unsaved memoir')
    await bar.getByRole('button', { name: 'Go back to it' }).click()
    await expect(next.getByText('Changed, not saved.')).toBeVisible()
  })

  await test.step('once it is saved there is nothing to bring back', async () => {
    await saveOpenMemoir(next)
    await expect.poll(async () => (await kept(next)).draft).toBe(0)
    await next.goto('/')
    await next.reload()
    await expect(openButtonFor(next, MOCK_STORY.title)).toBeVisible()
    await expect(next.getByRole('region', { name: 'Unsaved memoir' })).toHaveCount(0)
  })
})

test('photos and words of a new memoir survive a closed page, and can be discarded', async ({ page, context }) => {
  await openApp(page)
  await page.getByRole('button', { name: /New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await page.getByLabel("Anything the photos don't show?").fill('Rain all morning')
  await expect.poll(async () => (await kept(page)).compose).toBe(1)

  await test.step('a second page that opens meanwhile does not take it', async () => {
    const other = await context.newPage()
    await openApp(other)
    await expect(other.getByRole('region', { name: 'Unfinished memoir' })).toHaveCount(0)
    await other.close()
  })

  await page.close()
  const next = await context.newPage()
  await openApp(next)
  const bar = next.getByRole('region', { name: 'Unfinished memoir' })
  await bar.getByRole('button', { name: 'Go back to it' }).click()
  await expect(next.getByText('3 of 10, in story order')).toBeVisible()
  await expect(next.getByLabel("Anything the photos don't show?")).toHaveValue('Rain all morning')

  await next.getByRole('button', { name: 'Library' }).first().click()
  next.once('dialog', (dialog) => void dialog.accept())
  await bar.getByRole('button', { name: 'Discard' }).click()
  await expect(bar).toHaveCount(0)
  await expect.poll(async () => kept(next)).toMatchObject({ compose: 0, photos: 0 })
})

test('an earlier version can be looked at and brought back', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Earlier versions' })).toHaveCount(0)
  // The clock stands still in these tests, and a version is known by when it was saved.
  await page.clock.setFixedTime(new Date('2026-05-14T13:00:00Z'))
  await summary(page).fill('Second text.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()

  await expect(page.getByRole('heading', { name: 'Earlier versions' })).toBeVisible()
  await page.locator('.editor-versions summary').click()
  await expect(page.locator('.editor-version').getByText(MOCK_STORY.summary)).toBeVisible()
  // From the top: further down, the bar that stays on screen covers part of whatever is passing under it.
  await page.evaluate(() => window.scrollTo(0, 0))
  await expectNoViolations(page, 'the Editor with an earlier version open')
  await page.getByRole('button', { name: /^Bring back the version from/ }).click()
  await expect(summary(page)).toHaveValue(MOCK_STORY.summary)

  await test.step('bringing back is an edit: Undo takes it back', async () => {
    await page.getByRole('button', { name: 'Undo', exact: true }).click()
    await expect(summary(page)).toHaveValue('Second text.')
    await page.getByRole('button', { name: 'Redo', exact: true }).click()
  })
  await page.clock.setFixedTime(new Date('2026-05-14T14:00:00Z'))
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.locator('.editor-versions details')).toHaveCount(2)
})

test('a deleted memoir can be put back at once, or later from Settings', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept())
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library' }).first().click()

  await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
  await expect(openButtonFor(page, MOCK_STORY.title)).toHaveCount(0)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(openButtonFor(page, MOCK_STORY.title)).toBeVisible()

  await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
  await expect(openButtonFor(page, MOCK_STORY.title)).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(page.getByText('30 days left')).toBeVisible()
  await expectNoViolations(page, 'Settings with a deleted memoir')
  await page.getByRole('button', { name: `Put back ${MOCK_STORY.title}` }).click()
  await expect(page.getByRole('heading', { name: 'Recently deleted' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Library' }).first().click()
  await openButtonFor(page, MOCK_STORY.title).click()
  await expect(page.locator('.reader-screen img').first()).toBeVisible()

  await test.step('deleting it now leaves nothing on the device', async () => {
    await page.getByRole('button', { name: 'Library' }).first().click()
    await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await page.getByRole('button', { name: `Delete now: ${MOCK_STORY.title}` }).click()
    await expect(page.getByRole('heading', { name: 'Recently deleted' })).toHaveCount(0)
    await expect.poll(async () => kept(page)).toEqual({ draft: 0, compose: 0, version: 0, trash: 0, photos: 0 })
  })
})

test('putting back a memoir that a restored backup already brought back keeps the newer words', async ({ page }, testInfo) => {
  page.on('dialog', (dialog) => void dialog.accept())
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const file = testInfo.outputPath('backup.zip')
  await (await downloading).saveAs(file)

  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await openButtonFor(page, MOCK_STORY.title).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.clock.setFixedTime(new Date('2026-05-14T13:00:00Z'))
  await summary(page).fill('Only the deleted copy says this.')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByLabel('Restore backup').setInputFiles(file)
  await expect(page.getByText('1 memoir saved')).toBeVisible()
  await page.getByRole('button', { name: `Put back ${MOCK_STORY.title}` }).click()
  await expect(page.locator('.toast')).toContainText('already in your library')

  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await openButtonFor(page, MOCK_STORY.title).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.locator('.editor-versions summary').first().click()
  await expect(page.locator('.editor-version').getByText('Only the deleted copy says this.')).toBeVisible()
})

test('Delete all takes deleted memoirs and earlier versions with it', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept())
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)
  await expect.poll(async () => (await kept(page)).version).toBe(1)
  await page.getByRole('button', { name: 'Library' }).first().click()
  await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await page.getByRole('button', { name: 'Delete all', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Recently deleted' })).toHaveCount(0)
  await expect.poll(async () => kept(page)).toEqual({ draft: 0, compose: 0, version: 0, trash: 0, photos: 0 })
})

test('deleting or discarding what New memoir made does not bring its photos back as unfinished work', async ({ page }) => {
  page.on('dialog', (dialog) => void dialog.accept())
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library' }).first().click()
  await page.getByRole('button', { name: `Delete ${MOCK_STORY.title}` }).click()
  await expect(page.locator('.toast')).toContainText('Deleted')
  // Longer than the pause before unfinished work is copied.
  await page.waitForTimeout(1200)
  await expect(page.locator('.resume-bar')).toHaveCount(0)
  expect((await kept(page)).compose).toBe(0)

  await writeMemoir(page)
  await page.getByRole('button', { name: 'Library' }).first().click()
  await page.locator('.resume-bar').getByRole('button', { name: 'Discard' }).click()
  await page.waitForTimeout(1200)
  await expect(page.locator('.resume-bar')).toHaveCount(0)
  expect(await kept(page)).toMatchObject({ draft: 0, compose: 0 })
})

test('Delete all leaves nothing behind, however late the last copy was due', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.goto('#/settings')
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await page.getByRole('button', { name: 'Delete all', exact: true }).click()
  await expect(page.locator('.toast')).toContainText('All memoirs deleted')
  await page.waitForTimeout(1200)
  expect(await kept(page)).toEqual({ draft: 0, compose: 0, version: 0, trash: 0, photos: 0 })
})

test('going to the Library while it loads is not undone by the memoir the address names', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  // Pressed in the first moment the page has the button, before the library can have been read.
  await page.addInitScript(() => {
    const watch = new MutationObserver(() => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent?.trim() === 'Library')
      if (!button) return
      watch.disconnect()
      // After the first paint, which is the earliest a person could press it.
      requestAnimationFrame(() => setTimeout(() => button.click()))
    })
    watch.observe(document, { childList: true, subtree: true })
  })
  await page.reload()
  await expect(openButtonFor(page, MOCK_STORY.title)).toBeVisible()
  await page.waitForTimeout(500)
  await expect(openButtonFor(page, MOCK_STORY.title)).toBeVisible()
  await expect(page).toHaveURL(/#\/$|\/$|#\/library/)
})
