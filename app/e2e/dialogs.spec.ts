import { expect, openApp, saveOpenMemoir, test, writeMemoir } from './support/app.ts'
import type { Locator, Page, TestInfo } from '@playwright/test'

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

/** From the Reader: a memoir backed up to a file with a password ("correct horse"). Returns the file's path. */
async function protectedBackupFile(page: Page, testInfo: TestInfo): Promise<string> {
  await page.getByRole('button', { name: 'Settings' }).click()
  await page.getByLabel('Protect backup with a password').check()
  await page.getByLabel('Password', { exact: true }).fill('correct horse')
  await page.getByLabel('Password again').fill('correct horse')
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const download = await downloading
  const file = testInfo.outputPath(download.suggestedFilename())
  await download.saveAs(file)
  return file
}

/** Waits two frames, so anything the page would do on its next frame (and a close that a key press started) has happened. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((done) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => done()))))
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

test('the password question for a protected backup keeps focus inside, and Escape cancels the restore', async ({ page, newProfile }, testInfo) => {
  await seedAndOpenReader(page)
  const file = await protectedBackupFile(page, testInfo)

  const other = await newProfile()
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

test('Share while a video is being made: Escape waits, and focus rests on the dialog, not on the page', async ({ page }) => {
  // The video maker is a separate piece of the app that is loaded when first used; holding it keeps the work "in progress".
  await page.route('**/assets/reel-export-*.js', () => new Promise<void>(() => undefined))
  await seedAndOpenReader(page)
  const share = page.getByRole('button', { name: 'Share' })
  await share.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Share' })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: /^Video/ }).click()
  await expect(dialog.getByRole('button', { name: /^Making video/ })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeDisabled()

  // Every control is off, so focus rests on the dialog itself (it was on the button just pressed, which switched itself off).
  await expect(dialog).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(dialog).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog).toBeFocused()

  // Escape does nothing while the work runs: the dialog, and the page switched off behind it, stay.
  await page.keyboard.press('Escape')
  await settle(page)
  await expect(dialog).toBeVisible()
  await expect(page.locator('.app')).toHaveAttribute('inert', '')
  await expect(dialog).toBeFocused()
})

test('a slow restore: when it ends, focus is back on the Restore backup button', async ({ page, newProfile }, testInfo) => {
  await seedAndOpenReader(page)
  const file = await protectedBackupFile(page, testInfo)

  const other = await newProfile()
  // Opening a protected backup works out its key first; this holds that step until the test lets it go, as a slow phone would take long.
  await other.addInitScript(() => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((done) => {
      release = done
    })
    const real = crypto.subtle.deriveKey.bind(crypto.subtle)
    ;(window as unknown as { releaseRestore: () => void }).releaseRestore = () => release()
    crypto.subtle.deriveKey = (async (...args: Parameters<typeof real>) => {
      await gate
      return real(...args)
    }) as typeof real
  })
  await openApp(other)
  await other.getByRole('button', { name: 'Settings' }).click()
  // The label reads "Restoring…" while the restore runs, so the button is found by what it is, not by its label.
  const restore = other.locator('.file-btn input[type="file"][accept*=".memoir-library"]')
  await restore.focus()
  await restore.setInputFiles(file)
  const dialog = other.getByRole('dialog', { name: 'Open this backup' })
  await dialog.getByLabel('Password').fill('correct horse')
  await dialog.getByRole('button', { name: 'Open backup' }).click()

  // The question is gone, the restore is working (the button is off and says so), and focus is on no control.
  await expect(dialog).toHaveCount(0)
  await expect(restore).toBeDisabled()
  await expect(other.getByText('Restoring…')).toBeVisible()
  await settle(other)
  expect(await other.evaluate(() => document.activeElement === document.body)).toBe(true)

  // Well past the second the dialog used to wait for, the restore ends and focus returns.
  await other.waitForTimeout(1500)
  await other.evaluate(() => (window as unknown as { releaseRestore: () => void }).releaseRestore())
  await expect(other.getByText('1 memoir saved')).toBeVisible()
  await expect(restore).toBeEnabled()
  await expect(restore).toBeFocused()
})
