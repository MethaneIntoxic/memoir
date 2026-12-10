import { expectNoViolations } from './support/axe.ts'
import { expect, mockStorageEstimate, openApp, openButtonFor, saveOpenMemoir, test, writeMemoir } from './support/app.ts'
import { samplePhotos } from './support/png.ts'
import type { Page } from '@playwright/test'

// axe-core on every main screen and dialog (docs/20-browser-tests.md). Each test visits several screens and reports every problem it
// finds, not only the first.

async function toLibrary(page: Page) {
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
}

/** A saved memoir with a note, own words, a feeling and two people, so every screen has something on it. */
async function seedMemoir(page: Page, day?: string) {
  await writeMemoir(page, { notes: 'Rained in the afternoon.', ownWords: 'The smell of the market.', day })
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('People', { exact: true }).fill('Maya')
  await page.getByLabel('People', { exact: true }).press('Enter')
  await page.getByLabel('Places', { exact: true }).fill('Lisbon')
  await page.getByLabel('Places', { exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()
}

test('accessibility: first launch and writing a memoir', async ({ page }) => {
  await openApp(page)
  await expectNoViolations(page, 'Library, first launch')

  await page.getByRole('button', { name: 'Choose photos' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'New memoir' })).toBeVisible()
  await expectNoViolations(page, 'New memoir, no photos')

  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await expect(page.getByText('3 of 10, in story order')).toBeVisible()
  await page.getByLabel("Anything the photos don't show?").fill('Rained in the afternoon.')
  await page.getByLabel('In your own words').fill('The smell of the market.')
  await page.getByText('Add a song').click()
  await expectNoViolations(page, 'New memoir, photos and details')
})

test('accessibility: the screens of a saved memoir', async ({ page }) => {
  await mockStorageEstimate(page, 930 * 1024 * 1024, 1000 * 1024 * 1024)
  await openApp(page)
  await writeMemoir(page, { notes: 'Rained in the afternoon.', ownWords: 'The smell of the market.' })
  await expectNoViolations(page, 'Reader, not saved yet')
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('People', { exact: true }).fill('Maya')
  await page.getByLabel('People', { exact: true }).press('Enter')
  await expectNoViolations(page, 'Editor')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await expectNoViolations(page, 'Reader, saved, with a person and a feeling')

  await toLibrary(page)
  await expect(page.getByRole('region', { name: 'Low storage' })).toBeVisible()
  // A row is named by its date (with the year) and its title, so a person can say what they see.
  const row = openButtonFor(page, 'A day by the water')
  await expect(row).toHaveAccessibleName(/\b2026 A day by the water$/)
  // The voice and the summary are ordinary text after the button, so they are not in its name and are reached by swiping on.
  await expect(row).not.toHaveAccessibleName(/harbour|Romantic/)
  await expect(row).toHaveAccessibleDescription('')
  await expect(page.locator('.diary-voice')).toBeVisible()
  await expect(page.locator('.diary-summary')).toHaveText('We walked the harbour and ate by the market.')
  await expect(page.locator('.diary-summary')).not.toHaveAttribute('aria-hidden')
  await expectNoViolations(page, 'Library, with the low-storage bar')

  await page.getByRole('button', { name: 'Year', exact: true }).click()
  await expect(page.locator('.year-view')).toBeVisible()
  await expectNoViolations(page, 'Library, year view')

  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expectNoViolations(page, 'Settings')
  await page.getByLabel('Protect backup with a password').check()
  await page.getByLabel('Password', { exact: true }).fill('one')
  await page.getByLabel('Password again').fill('two')
  await page.getByLabel('Password', { exact: true }).focus()
  await expectNoViolations(page, 'Settings, password fields with a mismatch')
  const downloading = page.waitForEvent('download')
  await page.getByLabel('Password again').fill('one')
  await page.getByRole('button', { name: 'Back up library' }).click()
  await downloading
  await expect(page.locator('.settings-backup-notice')).toBeVisible()
  await expectNoViolations(page, 'Settings, after a backup')
})

test('accessibility: the reminder bar and a sealed memoir', async ({ page }) => {
  await openApp(page)
  await seedMemoir(page)
  await page.evaluate(() => {
    localStorage.setItem('memoir.reminder-since.v1', new Date(Date.now() - 45 * 86_400_000).toISOString())
  })
  await page.reload()
  await toLibrary(page)
  await expect(page.getByRole('region', { name: 'Backup reminder' })).toBeVisible()
  await expectNoViolations(page, 'Library, with the backup reminder')

  await openButtonFor(page, 'A day by the water').click()
  await page.getByRole('button', { name: 'Seal until a date' }).click()
  const opens = await page.evaluate(() => new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10))
  await page.getByLabel('Open on').fill(opens)
  await page.getByRole('button', { name: 'Seal', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Sealed until/ })).toBeVisible()
  await expectNoViolations(page, 'Reader, sealed')
  await toLibrary(page)
  await expectNoViolations(page, 'Library, with a sealed memoir')
})

test('accessibility: every dialog', async ({ page, newProfile }, testInfo) => {
  await openApp(page)
  await seedMemoir(page)

  // Share, from the Reader.
  await page.getByRole('button', { name: 'Share' }).click()
  const share = page.getByRole('dialog', { name: 'Share' })
  await expect(share).toBeVisible()
  await expectNoViolations(page, 'Share dialog', { within: '[role=dialog]' })
  await page.keyboard.press('Escape')
  await expect(share).toHaveCount(0)

  // The slideshow.
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.getByRole('dialog', { name: /^Slideshow for/ })).toBeVisible()
  await expectNoViolations(page, 'Slideshow', { within: '.cinema-overlay' })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: /^Slideshow for/ })).toHaveCount(0)

  // The seal dialog.
  await page.getByRole('button', { name: 'Seal until a date' }).click()
  await expect(page.getByRole('dialog', { name: 'Seal until a date' })).toBeVisible()
  await expectNoViolations(page, 'Seal dialog', { within: 'dialog[open]' })
  const today = await page.evaluate(() => new Date().toISOString().slice(0, 10))
  await page.getByLabel('Open on').fill(today)
  await expectNoViolations(page, 'Seal dialog, with an error', { within: 'dialog[open]' })
  await page.keyboard.press('Escape')

  // Delete all.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await expect(page.getByRole('alertdialog', { name: 'Delete all memoirs?' })).toBeVisible()
  await expectNoViolations(page, 'Delete all dialog', { within: '[role=alertdialog]' })
  await page.keyboard.press('Escape')

  // Year view: a day with two memoirs asks which one, and a month can be made into a book.
  await toLibrary(page)
  await page.getByRole('button', { name: /^New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await page.getByRole('button', { name: 'Write my story' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'A day by the water' })).toBeVisible()
  await saveOpenMemoir(page)
  await toLibrary(page)
  await page.getByRole('button', { name: 'Year', exact: true }).click()
  await page.locator('button.year-day-btn.is-multiple').click()
  await expect(page.locator('dialog.year-day-dialog[open]')).toBeVisible()
  await expectNoViolations(page, 'Year view, choose a memoir for the day', { within: 'dialog.year-day-dialog[open]' })
  await page.keyboard.press('Escape')
  await page.locator('.year-month-book').first().click()
  await expect(page.locator('dialog.month-book-dialog[open]')).toBeVisible()
  await expectNoViolations(page, 'Month book dialog', { within: 'dialog.month-book-dialog[open]' })
  await page.keyboard.press('Escape')

  // The password question, when a protected backup is restored.
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByLabel('Protect backup with a password').check()
  await page.getByLabel('Password', { exact: true }).fill('correct horse')
  await page.getByLabel('Password again').fill('correct horse')
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const download = await downloading
  const file = testInfo.outputPath(download.suggestedFilename())
  await download.saveAs(file)
  const other = await newProfile()
  await openApp(other)
  await other.getByRole('button', { name: 'Settings' }).click()
  await other.getByLabel('Restore backup').setInputFiles(file)
  await expect(other.getByRole('dialog', { name: 'Open this backup' })).toBeVisible()
  await expectNoViolations(other, 'Unlock backup dialog', { within: '[role=dialog]' })
  await other.getByRole('dialog').getByLabel('Password').fill('wrong')
  await other.getByRole('button', { name: 'Open backup' }).click()
  await expect(other.getByRole('dialog', { name: 'Open this backup' }).getByRole('alert')).toBeVisible()
  await expectNoViolations(other, 'Unlock backup dialog, wrong password', { within: '[role=dialog]' })
})

test.describe('dark colours', () => {
  test.use({ colorScheme: 'dark' })

  test('accessibility: the main screens in dark mode', async ({ page }) => {
    await openApp(page)
    await expectNoViolations(page, 'dark: Library, first launch')
    await seedMemoir(page)
    await expectNoViolations(page, 'dark: Reader')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expectNoViolations(page, 'dark: Editor')
    await page.getByRole('button', { name: 'Done' }).click()
    await toLibrary(page)
    await expectNoViolations(page, 'dark: Library')
    await page.getByRole('button', { name: 'Settings' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    await expectNoViolations(page, 'dark: Settings')
    await page.getByRole('button', { name: 'Delete all memoirs' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expectNoViolations(page, 'dark: Delete all dialog', { within: '[role=alertdialog]' })
  })
})

test.describe('phone-sized screen', () => {
  test.use({ viewport: { width: 390, height: 844 } })

  test('accessibility: the main screens on a narrow screen', async ({ page }) => {
    await openApp(page)
    await expectNoViolations(page, 'phone: Library, first launch')
    await seedMemoir(page)
    await expectNoViolations(page, 'phone: Reader')
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expectNoViolations(page, 'phone: Editor')
    await page.getByRole('button', { name: 'Done' }).click()
    await toLibrary(page)
    await expectNoViolations(page, 'phone: Library')
    await page.getByRole('button', { name: 'Settings' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
    await expectNoViolations(page, 'phone: Settings')
    await page.getByRole('button', { name: 'Delete all memoirs' }).click()
    await expect(page.getByRole('alertdialog')).toBeVisible()
    await expectNoViolations(page, 'phone: Delete all dialog', { within: '[role=alertdialog]' })
  })
})
