import { expect, openApp, saveOpenMemoir, test, writeMemoir } from './support/app.ts'
import { samplePhotos } from './support/png.ts'
import type { Locator, Page } from '@playwright/test'

// Keyboard only: the main screens can be reached and used without a mouse, every stop shows where focus is, and the shortcuts answer
// on every keyboard layout (docs/20-browser-tests.md).

/** Presses Tab until `target` has focus. Fails if it takes more than `limit` presses (the control cannot be reached). */
/** Goes to `target` with the Tab key, or Shift + Tab when it is behind: a browser with its own bars does not wrap round the page. */
async function tabTo(page: Page, target: Locator, limit = 40): Promise<void> {
  for (let presses = 0; presses < limit; presses += 1) {
    const way = await target.evaluate((element) => {
      const from = document.activeElement
      if (element === from) return 'here'
      const behind = from && from !== document.body && from.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING
      return behind ? 'Shift+Tab' : 'Tab'
    })
    if (way === 'here') return
    await page.keyboard.press(way)
  }
  await expect(target, `Tab did not reach it in ${limit} presses`).toBeFocused()
}

/** Tabs through the screen, and returns what has focus without any visible sign of it. */
async function stopsWithoutFocusRing(page: Page, stops: number): Promise<string[]> {
  const missing: string[] = []
  for (let stop = 0; stop < stops; stop += 1) {
    await page.keyboard.press('Tab')
    const problem = await page.evaluate(() => {
      const element = document.activeElement
      if (!element || element === document.body) return null
      // The calendar button inside a date field is a Tab stop of its own, and the browser reports the field as the focused element but
      // not as matching :focus. Its ring is the pseudo-element rule in index.css (checked by eye: the page shows a box round the icon).
      if (element instanceof HTMLInputElement && element.type === 'date' && !element.matches(':focus')) return null
      const style = getComputedStyle(element)
      const outline = style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
      const shadow = style.boxShadow !== 'none'
      if (outline || shadow) return null
      // A Library row's button draws its ring on its ::after, which covers the whole row.
      const after = getComputedStyle(element, '::after')
      if (element.matches(':focus-visible') && after.outlineStyle !== 'none' && parseFloat(after.outlineWidth) > 0) return null
      // A hidden file input shows its focus on the label that wraps it.
      const wrapper = element.closest('label, [class*="file-btn"]')
      if (wrapper) {
        const wrapperStyle = getComputedStyle(wrapper)
        if (wrapper.matches(':focus-within') && (wrapperStyle.outlineStyle !== 'none' || wrapperStyle.boxShadow !== 'none')) return null
      }
      return `${element.tagName.toLowerCase()}.${String(element.className)} "${(element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 30)}"`
    })
    if (problem) missing.push(problem)
  }
  return missing
}

test('the app can be used with the keyboard alone, from the first screen to a saved memoir', async ({ page }) => {
  await openApp(page)

  // First launch: Tab reaches the main buttons, Enter starts a memoir.
  await tabTo(page, page.getByRole('button', { name: 'Choose photos' }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'New memoir' })).toBeVisible()
  // (The system's file chooser cannot be driven from here, so the photos are handed over directly.)
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await expect(page.getByText('3 of 10, in story order')).toBeVisible()

  // The voices are one group: arrow keys move the choice and the focus, as in a radio group.
  const romantic = page.getByRole('radio', { name: /Romantic/ })
  await tabTo(page, romantic)
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('radio', { name: /Playful/ })).toBeChecked()
  await expect(page.getByRole('radio', { name: /Playful/ })).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByRole('radio', { name: /Editorial/ })).toBeChecked()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('radio', { name: /Romantic/ })).toBeChecked()
  // Alt + an arrow is the browser's own (Back), and does not change the voice.
  await page.keyboard.press('Alt+ArrowRight')
  await expect(page.getByRole('radio', { name: /Romantic/ })).toBeChecked()

  // Notes, then the main button.
  await tabTo(page, page.getByLabel("Anything the photos don't show?"))
  await page.keyboard.type('Typed with the keyboard.')
  const write = page.getByRole('button', { name: 'Write my story' })
  await tabTo(page, write)
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'A day by the water' })).toBeVisible()

  // Reader: choose a feeling and save, by keyboard.
  const good = page.getByRole('button', { name: 'Good', exact: true })
  await tabTo(page, good)
  await page.keyboard.press('Space')
  await expect(good).toHaveAttribute('aria-pressed', 'true')
  await tabTo(page, page.getByRole('button', { name: 'Save', exact: true }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()

  // Editor: add a person with Enter, then go back to the Reader with Done.
  await tabTo(page, page.getByRole('button', { name: 'Edit', exact: true }))
  await page.keyboard.press('Enter')
  const people = page.getByLabel('People', { exact: true })
  await tabTo(page, people)
  await page.keyboard.type('Maya')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('list', { name: 'People on this day' })).toContainText('Maya')
  // The Remove button of the only name: removing it puts focus back in the field.
  // (Add is off while the field is empty, so Tab goes straight to the name's Remove button.)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: 'Remove Maya' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('list', { name: 'People on this day' })).toHaveCount(0)
  await expect(people).toBeFocused()

  // Settings and back, by keyboard.
  await tabTo(page, page.getByRole('button', { name: 'Settings' }))
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
})

test('every stop on the main screens shows where focus is', async ({ page }) => {
  await openApp(page)
  expect(await stopsWithoutFocusRing(page, 8), 'Library, first launch').toEqual([])

  await writeMemoir(page, { notes: 'A note.', ownWords: 'Some words.' })
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)
  await page.locator('.app-header .wordmark').focus()
  expect(await stopsWithoutFocusRing(page, 30), 'Reader').toEqual([])

  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.locator('.app-header .wordmark').focus()
  expect(await stopsWithoutFocusRing(page, 40), 'Editor').toEqual([])
  await page.getByRole('button', { name: 'Done' }).click()

  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
  await page.locator('.app-header .wordmark').focus()
  expect(await stopsWithoutFocusRing(page, 14), 'Library').toEqual([])

  await page.getByRole('button', { name: 'Settings' }).click()
  await page.locator('.app-header .wordmark').focus()
  expect(await stopsWithoutFocusRing(page, 16), 'Settings').toEqual([])

  await page.getByRole('button', { name: /^New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await page.locator('.app-header .wordmark').focus()
  expect(await stopsWithoutFocusRing(page, 30), 'New memoir').toEqual([])
})

test.describe('undo and redo shortcuts', () => {
  async function openEditorWithTwoTitles(page: Page) {
    await openApp(page)
    await writeMemoir(page)
    await saveOpenMemoir(page)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    const title = page.getByLabel('Title')
    await title.fill('Second title')
    // Leave the field: the shortcut is the app's only outside a text field.
    await page.getByRole('heading', { name: 'Chapters' }).click()
    await expect(title).toHaveValue('Second title')
    return title
  }

  /** A key press as the given keyboard layout sends it: the printed letter in `key`, the physical place in `code`. */
  async function pressOnLayout(page: Page, event: { key: string; code: string; shiftKey?: boolean; ctrlKey?: boolean; isComposing?: boolean }) {
    await page.evaluate((init) => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
    }, event)
  }

  test('Ctrl+Z undoes and Ctrl+Shift+Z or Ctrl+Y redoes, outside a text field', async ({ page }) => {
    const title = await openEditorWithTwoTitles(page)
    await page.keyboard.press('Control+z')
    await expect(title).toHaveValue('A day by the water')
    await expect(page.getByRole('button', { name: 'Redo' })).toBeEnabled()
    await page.keyboard.press('Control+Shift+z')
    await expect(title).toHaveValue('Second title')
    await page.keyboard.press('Control+z')
    await expect(title).toHaveValue('A day by the water')
    await page.keyboard.press('Control+y')
    await expect(title).toHaveValue('Second title')
  })

  test('the shortcuts follow the letter on the key on AZERTY and Dvorak, and the physical key where there is no Latin letter', async ({ page }) => {
    const title = await openEditorWithTwoTitles(page)
    // AZERTY: the Z key is where QWERTY has W.
    await pressOnLayout(page, { key: 'z', code: 'KeyW', ctrlKey: true })
    await expect(title).toHaveValue('A day by the water')
    // Dvorak: Y is on the top row, where QWERTY has F.
    await pressOnLayout(page, { key: 'y', code: 'KeyF', ctrlKey: true })
    await expect(title).toHaveValue('Second title')
    // Russian: the key that says "я" is where QWERTY has Z; "н" is where it has Y.
    await pressOnLayout(page, { key: 'я', code: 'KeyZ', ctrlKey: true })
    await expect(title).toHaveValue('A day by the water')
    await pressOnLayout(page, { key: 'Я', code: 'KeyZ', ctrlKey: true, shiftKey: true })
    await expect(title).toHaveValue('Second title')
    // AZERTY again: the key that is Z on QWERTY says W there, and Ctrl+W is not undo.
    await pressOnLayout(page, { key: 'w', code: 'KeyZ', ctrlKey: true })
    await expect(title).toHaveValue('Second title')
    // Dvorak: the semicolon sits where QWERTY has Z, and Ctrl+; is not undo.
    await pressOnLayout(page, { key: ';', code: 'KeyZ', ctrlKey: true })
    await expect(title).toHaveValue('Second title')
  })

  test('the shortcuts do nothing while an input method is composing, or inside a text field', async ({ page }) => {
    const title = await openEditorWithTwoTitles(page)
    await pressOnLayout(page, { key: 'z', code: 'KeyZ', ctrlKey: true, isComposing: true })
    await expect(title).toHaveValue('Second title')
    // In the field the browser's own undo works on the field's own typing; the app's history is left alone.
    await title.focus()
    await page.evaluate(() => {
      document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'z', code: 'KeyZ', ctrlKey: true }))
    })
    await expect(page.getByRole('button', { name: 'Redo' })).toBeDisabled()
  })
})

test('the slideshow keys follow the same rules', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: /^Slideshow for/ })
  await expect(dialog.getByText(/· 1 of 3/)).toBeVisible()

  // Space toggles play and pause when no control has focus (the stage is not a control). Pause first, and keep it paused, so the
  // slideshow cannot move on by itself while the keys are checked.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  await expect(dialog.getByRole('button', { name: 'Pause' })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(dialog.getByRole('button', { name: 'Play' })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(dialog.getByRole('button', { name: 'Pause' })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(dialog.getByRole('button', { name: 'Play' })).toBeVisible()

  // Arrow keys by physical key, counted from wherever the paused slideshow stands. Shift or a layout does not matter for them.
  const position = async () => Number((await dialog.getByText(/· \d of 3/).innerText()).match(/· (\d) of 3/)?.[1])
  const start = await position()
  const after = (steps: number) => (((start - 1 + steps) % 3) + 3) % 3 + 1
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByText(new RegExp(`· ${after(1)} of 3`))).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(dialog.getByText(new RegExp(`· ${after(3)} of 3`))).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(dialog.getByText(new RegExp(`· ${after(2)} of 3`))).toBeVisible()
  // Alt + Left is the browser's Back, not the slideshow's.
  await page.keyboard.press('Alt+ArrowLeft')
  await expect(dialog.getByText(new RegExp(`· ${after(2)} of 3`))).toBeVisible()

  // M switches the sound, by the printed letter or, on a Russian keyboard, by the physical key.
  const sound = dialog.locator('.cinema-controls button, footer button').filter({ hasText: /Sound|song/i }).first()
  await expect(sound).toContainText('Sound off')
  await page.keyboard.press('m')
  await expect(sound).toContainText('Sound on')
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ь', code: 'KeyM' }))
  })
  await expect(sound).toContainText('Sound off')
  // AZERTY: the comma sits where QWERTY has M, and is a comma.
  await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: ',', code: 'KeyM' }))
  })
  // Ctrl+M is the browser's, not the slideshow's.
  await page.keyboard.press('Control+m')
  // Neither the comma nor Ctrl+M switched the sound: one more M turns it on, which it could not if one of them had.
  await page.keyboard.press('m')
  await expect(sound).toContainText('Sound on')
})
