import { expect, freshProfile, openApp, saveOpenMemoir, test, writeMemoir } from './support/app.ts'
import type { Locator, Page } from '@playwright/test'

// Every modal dialog: focus goes in, Tab and Shift + Tab stay inside, Escape closes it where it can be closed, the page behind is
// switched off while it is open, and focus goes back to the button that opened it (docs/20-browser-tests.md).

/** True when the element with focus is inside `dialog`. */
async function focusIsIn(dialog: Locator): Promise<boolean> {
  return dialog.evaluate((element) => element.contains(document.activeElement))
}

/** Tabs forwards and backwards well past the number of controls: focus never leaves the dialog. */
async function expectFocusStaysIn(page: Page, dialog: Locator): Promise<void> {
  expect(await focusIsIn(dialog), 'focus starts inside').toBe(true)
  const visited = new Set<string>()
  for (let step = 0; step < 14; step += 1) {
    await page.keyboard.press('Tab')
    expect(await focusIsIn(dialog), `after Tab ${step + 1}`).toBe(true)
    visited.add(await page.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.textContent?.trim().slice(0, 20)}:${document.activeElement?.getAttribute('aria-label')}`))
  }
  // More than one control was reached, so this is a loop and not a single stuck element.
  expect(visited.size).toBeGreaterThan(1)
  for (let step = 0; step < 14; step += 1) {
    await page.keyboard.press('Shift+Tab')
    expect(await focusIsIn(dialog), `after Shift+Tab ${step + 1}`).toBe(true)
  }
}

async function seedAndOpenReader(page: Page) {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
}

test('Share: focus goes in and stays, the page behind is off, Escape closes and focus returns to Share', async ({ page }) => {
  await seedAndOpenReader(page)
  const opener = page.getByRole('button', { name: 'Share' })
  await opener.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Share' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused()
  await expect(page.locator('.app')).toHaveAttribute('inert', '')
  await expectFocusStaysIn(page, dialog)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.app')).not.toHaveAttribute('inert', '')
  await expect(opener).toBeFocused()

  // The Close button returns focus too.
  await opener.click()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
})

test('Delete all: focus starts on Cancel, stays inside, Escape cancels and focus returns to the button', async ({ page }) => {
  await seedAndOpenReader(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  const opener = page.getByRole('button', { name: 'Delete all memoirs' })
  await opener.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('alertdialog', { name: 'Delete all memoirs?' })
  await expect(dialog.locator('.dialog-footer').getByRole('button', { name: 'Cancel' })).toBeFocused()
  await expect(page.locator('.app')).toHaveAttribute('inert', '')
  await expectFocusStaysIn(page, dialog)

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('1 memoir saved')).toBeVisible()
  await expect(opener).toBeFocused()
})

test('Seal: the browser keeps focus inside, Escape closes and focus returns to the button', async ({ page }) => {
  await seedAndOpenReader(page)
  const opener = page.getByRole('button', { name: 'Seal until a date' })
  await opener.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Seal until a date' })
  await expect(dialog.getByLabel('Open on')).toBeFocused()
  await expectFocusStaysIn(page, dialog)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(opener).toBeFocused()
})

test('the slideshow keeps focus inside, answers the arrow keys, and Escape closes it back to Play', async ({ page }) => {
  await seedAndOpenReader(page)
  const opener = page.getByRole('button', { name: 'Play', exact: true })
  await opener.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: /^Slideshow for/ })
  await expect(dialog.getByRole('button', { name: 'Close slideshow' })).toBeFocused()
  await expect(page.locator('.app')).toHaveAttribute('inert', '')
  await expectFocusStaysIn(page, dialog)

  // Arrow keys move between photos. Alt + Left is the browser's Back, so the slideshow does not take it.
  await expect(dialog.getByText(/· 1 of 3/)).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByText(/· 2 of 3/)).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(dialog.getByText(/· 1 of 3/)).toBeVisible()
  await page.keyboard.press('Alt+ArrowRight')
  await expect(dialog.getByText(/· 1 of 3/)).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.app')).not.toHaveAttribute('inert', '')
  await expect(opener).toBeFocused()
})

test('the year view dialogs keep focus inside and give it back', async ({ page }) => {
  await openApp(page)
  for (const day of ['2024-03-02', '2024-03-02']) {
    await writeMemoir(page, { day })
    await saveOpenMemoir(page)
    await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  }
  await page.getByRole('button', { name: 'Year', exact: true }).click()

  // Two memoirs on one day: the square asks which one.
  const square = page.locator('button.year-day-btn.is-multiple')
  await square.focus()
  await page.keyboard.press('Enter')
  const choice = page.locator('dialog.year-day-dialog[open]')
  await expect(choice).toBeVisible()
  await expectFocusStaysIn(page, choice)
  await page.keyboard.press('Escape')
  await expect(choice).toHaveCount(0)
  await expect(square).toBeFocused()

  // The month book.
  const bookOpener = page.locator('.year-month-book').first()
  await bookOpener.focus()
  await page.keyboard.press('Enter')
  const book = page.locator('dialog.month-book-dialog[open]')
  await expect(book).toBeVisible()
  await expectFocusStaysIn(page, book)
  await page.keyboard.press('Escape')
  await expect(book).toHaveCount(0)
  await expect(bookOpener).toBeFocused()
})

test('the password question for a protected backup keeps focus inside, and Escape cancels the restore', async ({ page, browser, baseURL }, testInfo) => {
  await seedAndOpenReader(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByLabel('Protect backup with a password').check()
  await page.getByLabel('Password', { exact: true }).fill('correct horse')
  await page.getByLabel('Password again').fill('correct horse')
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const download = await downloading
  const file = testInfo.outputPath(download.suggestedFilename())
  await download.saveAs(file)

  const other = await freshProfile(browser, baseURL)
  try {
    await openApp(other)
    await other.getByRole('button', { name: 'Settings' }).click()
    // A person chooses the file with the input in focus, and it stays so while the question is asked.
    const restore = other.getByLabel('Restore backup')
    await restore.focus()
    await restore.setInputFiles(file)
    const dialog = other.getByRole('dialog', { name: 'Open this backup' })
    await expect(dialog.getByLabel('Password')).toBeFocused()
    await expect(other.locator('.app')).toHaveAttribute('inert', '')
    await expectFocusStaysIn(other, dialog)

    await other.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(other.locator('.app')).not.toHaveAttribute('inert', '')
    await expect(restore).toBeFocused()
    await expect(other.getByText('0 memoirs saved')).toBeVisible()
  } finally {
    await other.context().close()
  }
})

test('Escape during a text composition does not close a dialog', async ({ page }) => {
  await seedAndOpenReader(page)
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  const dialog = page.getByRole('alertdialog', { name: 'Delete all memoirs?' })
  await expect(dialog).toBeVisible()
  // A keydown that an input method is composing with: the key is Escape's, the dialog must stay.
  await page.evaluate(() => {
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', code: 'Escape', keyCode: 229, bubbles: true, cancelable: true }))
  })
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})
