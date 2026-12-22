import { expect, openApp, openButtonFor, saveOpenMemoir, test, writeMemoir } from './support/app.ts'
import { expectNoViolations } from './support/axe.ts'
import { seedLibrary, type SeedMemoir } from './support/seed.ts'

/* Skip link, Ctrl + S, the reminder switch, deleting a chapter, and finding a day in a longer library. */

const MANY: SeedMemoir[] = Array.from({ length: 24 }, (_, index) => ({
  id: `m${index}`,
  title: `Day number ${index}`,
  day: `2025-${String(1 + (index % 12)).padStart(2, '0')}-${String(1 + index).padStart(2, '0')}`,
  ...(index === 7 ? { people: ['Zo\u00eb'], chapters: ['The lighthouse', 'The boat'] } : {}),
}))

test('the first Tab shows a link that skips to the content and leaves the address alone', async ({ page }) => {
  await openApp(page)
  const link = page.getByRole('link', { name: 'Skip to content' })
  await page.keyboard.press('Tab')
  await expect(link).toBeFocused()
  expect(await link.evaluate((element) => getComputedStyle(element).clipPath)).toBe('none')
  const address = page.url()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('main')).toBeFocused()
  expect(page.url()).toBe(address)
  // The next stop is in the content, past the header.
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Choose photos' })).toBeFocused()
})

test('Ctrl + S saves in the Reader and while typing in the Editor', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await page.keyboard.press('Control+s')
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('Title').fill('Saved from the keyboard')
  await page.keyboard.press('Control+s')
  await expect(page.getByText('All changes saved')).toBeVisible()
  await expect(page.getByLabel('Title')).toBeFocused()
  await page.reload()
  await expect(page.getByLabel('Title')).toHaveValue('Saved from the keyboard')
})

test('the backup reminder can be switched off, and stays off', async ({ page }) => {
  await seedLibrary(page, MANY.slice(0, 2))
  await page.addInitScript(() => {
    if (!localStorage.getItem('memoir.reminder-since.v1')) localStorage.setItem('memoir.reminder-since.v1', '2026-01-01T00:00:00.000Z')
  })
  await openApp(page)
  const bar = page.locator('.library-backup-bar')
  await expect(bar).toBeVisible()
  await page.getByRole('button', { name: 'Settings' }).click()
  const box = page.getByRole('checkbox', { name: 'Remind me to back up' })
  await expect(box).toBeChecked()
  await box.uncheck()
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(openButtonFor(page, 'Day number 0')).toBeVisible()
  await expect(bar).toHaveCount(0)
  await page.reload()
  await expect(openButtonFor(page, 'Day number 0')).toBeVisible()
  await expect(bar).toHaveCount(0)
})

test('a chapter is deleted with its photo, undone, and stays deleted after a save and a reload', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const chapters = page.locator('.editor-chapter')
  await expect(chapters).toHaveCount(3)
  await page.getByRole('button', { name: 'Delete chapter 2' }).click()
  await expect(chapters).toHaveCount(2)
  await expect(page.getByText('Chapter deleted. Undo brings it back.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete chapter 2' }), 'focus goes to the chapter that took its place').toBeFocused()
  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(chapters).toHaveCount(3)
  await expect(chapters.nth(1).getByLabel('Caption')).toHaveValue('Photo 2: the market')

  // Down to one: it has no delete button, and the focus is in its text.
  await page.getByRole('button', { name: 'Delete chapter 3' }).click()
  await page.getByRole('button', { name: 'Delete chapter 2' }).click()
  await expect(chapters).toHaveCount(1)
  await expect(page.getByRole('button', { name: /Delete chapter/ })).toHaveCount(0)
  await expect(chapters.first().getByLabel('Caption')).toBeFocused()
  await expectNoViolations(page, 'Editor with one chapter')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.reload()
  await expect(chapters).toHaveCount(1)
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByText('1 photo · Romantic')).toBeVisible()
  await expect(page.locator('main img')).toHaveCount(1)
})

test('search finds a day by its story, a name without its accent and its date, and says how many', async ({ page }) => {
  await seedLibrary(page, MANY)
  await openApp(page)
  const search = page.getByRole('searchbox', { name: 'Search your memoirs' })
  const rows = page.locator('.diary-open')
  await expect(rows).toHaveCount(24)
  for (const query of ['lighthouse', 'zoe boat', '8 august 2025']) {
    await search.fill(query)
    await expect(rows, query).toHaveCount(1)
    await expect(rows.first()).toHaveText('Day number 7')
  }
  await expect(page.getByRole('status').filter({ hasText: '1 of 24 memoirs' })).toBeVisible()
  await search.fill('march')
  await expect(rows).toHaveCount(2)
  await expectNoViolations(page, 'Library, searched')
})

test('coming back from a memoir finds the same search, the same place and the same row', async ({ page }) => {
  await seedLibrary(page, MANY)
  await openApp(page)
  const search = page.getByRole('searchbox', { name: 'Search your memoirs' })
  const row = page.locator('.diary-open', { hasText: /^Day number 2$/ })
  await row.scrollIntoViewIfNeeded()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300)
  const before = await page.evaluate(() => window.scrollY)
  await row.click()
  await expect(page.getByRole('heading', { level: 1, name: 'Day number 2' })).toBeVisible()
  expect(await page.evaluate(() => window.scrollY), 'the memoir itself starts at the top').toBe(0)
  await page.goBack()
  await expect(row).toBeFocused()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(before - 5)

  await search.fill('march')
  await expect(page.locator('.diary-open')).toHaveCount(2)
  await openButtonFor(page, 'Day number 14').click()
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect(search).toHaveValue('march')
  await expect(page.locator('.diary-open')).toHaveCount(2)
  // The header's own button is still there and keeps the focus: it only goes to the row when it would otherwise be on nothing.
  await expect(page.getByRole('button', { name: 'Library', exact: true }).first()).toBeFocused()

  // Settings and back is a fresh look: it starts at the top.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
})
