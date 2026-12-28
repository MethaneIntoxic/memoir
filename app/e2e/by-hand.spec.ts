import { expect, openApp, openButtonFor, saveOpenMemoir, test, writeMemoir, MOCK_STORY } from './support/app.ts'
import { expectNoViolations } from './support/axe.ts'
import { samplePhotos } from './support/png.ts'

/* A day without the writing model, a story asked for later, and photos changed after a memoir is made. */

test('a day with one photo can be written by hand, and shown everywhere', async ({ page }) => {
  await openApp(page)
  await page.getByRole('button', { name: /New\s*memoir/ }).first().click()
  await expect(page.getByRole('button', { name: 'Write it myself' })).toBeDisabled()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos().slice(0, 1))
  await expect(page.getByRole('button', { name: 'Add 2 more photos' })).toBeDisabled()
  await page.getByRole('button', { name: 'Write it myself' }).click()

  await expect(page.getByRole('textbox', { name: 'Title' })).toBeFocused()
  await page.keyboard.type('Rain on the roof')
  await expect(page.getByRole('button', { name: 'Rewrite text' })).toBeDisabled()
  await page.getByRole('textbox', { name: 'Text', exact: true }).fill('We stayed in all day.')
  await expectNoViolations(page, 'the Editor of a memoir written by hand')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Rain on the roof' })).toBeVisible()
  await expect(page.getByText('We stayed in all day.')).toBeVisible()
  // The chapter has no caption, so there is no empty heading.
  await expect(page.locator('.chapter h2')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Write my story' })).toHaveCount(0)
  await expectNoViolations(page, 'the Reader of a memoir written by hand')

  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.locator('.cinema-subtitles')).toContainText('We stayed in all day.')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Library' }).first().click()
  await expect(openButtonFor(page, 'Rain on the roof')).toBeVisible()
})

test('the story of a memoir that is only photos can be written later, into the same memoir', async ({ page }) => {
  await openApp(page)
  await page.getByRole('button', { name: /New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await page.getByRole('button', { name: 'Write it myself' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await page.getByRole('button', { name: 'Good', exact: true }).click()
  await saveOpenMemoir(page)
  const address = page.url()

  await page.getByRole('button', { name: 'Write my story' }).click()
  await expect(page.getByText('3 of 10, in story order')).toBeVisible()
  await test.step('Back returns to the memoir', async () => {
    await page.getByRole('button', { name: 'Library' }).last().click()
    expect(page.url()).toBe(address)
    await page.getByRole('button', { name: 'Write my story' }).click()
  })
  await page.getByRole('button', { name: 'Write my story' }).click()
  await expect(page.getByRole('heading', { level: 1, name: MOCK_STORY.title })).toBeVisible()
  expect(page.url()).toBe(address)
  await expect(page.getByRole('button', { name: 'Good', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Library' }).first().click()
  await expect(page.getByText('1 memoir', { exact: true })).toBeVisible()
})

test('a photo can be turned, cropped, replaced and added to a saved memoir', async ({ page }) => {
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  const photo = page.locator('.editor-photo img').first()
  const size = () => photo.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])
  const [width, height] = await size()
  expect(width).toBeGreaterThan(height)

  await page.getByRole('button', { name: 'Change photo 1' }).click()
  const dialog = page.getByRole('dialog', { name: 'Change photo' })
  await expectNoViolations(page, 'the Change photo dialog')
  await dialog.getByRole('button', { name: 'Turn right' }).click()
  await dialog.getByRole('button', { name: 'Use photo' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Change photo 1' })).toBeFocused()
  await expect.poll(size).toEqual([height, width])

  await page.getByRole('button', { name: 'Change photo 1' }).click()
  await dialog.getByLabel('Shape').selectOption('Square')
  await dialog.getByLabel('Top to bottom').fill('0')
  await dialog.getByRole('button', { name: 'Use photo' }).click()
  await expect.poll(size).toEqual([height, height])
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect.poll(size).toEqual([height, width])

  await test.step('Escape changes nothing', async () => {
    await page.getByRole('button', { name: 'Change photo 1' }).click()
    await dialog.getByRole('button', { name: 'Turn left' }).click()
    await page.keyboard.press('Escape')
    await expect.poll(size).toEqual([height, width])
  })

  const before = await photo.getAttribute('src')
  await page.getByRole('button', { name: 'Change photo 1' }).click()
  await dialog.getByLabel('Choose another photo file').setInputFiles(samplePhotos()[2]!)
  await dialog.getByRole('button', { name: 'Use photo' }).click()
  await expect.poll(size).toEqual([width, height])
  expect(await photo.getAttribute('src')).not.toBe(before)

  await page.getByLabel('Add photos to this memoir').setInputFiles(samplePhotos().slice(0, 2))
  await expect(page.locator('.editor-chapter')).toHaveCount(5)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.reload()
  await expect(page.locator('.editor-chapter')).toHaveCount(5)
  await expect.poll(size).toEqual([width, height])
})

test('Escape closes the slideshow from the moment it is shown', async ({ page }) => {
  await openApp(page)
  await page.getByRole('button', { name: /New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos().slice(0, 1))
  await page.getByRole('button', { name: 'Write it myself' }).click()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  // Pressed as soon as it is in the page, before anything React does after the paint.
  await page.evaluate(() => {
    const watch = new MutationObserver(() => {
      if (!document.querySelector('.cinema-overlay')) return
      watch.disconnect()
      document.body.dataset.pressed = 'yes'
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    watch.observe(document.body, { childList: true, subtree: true })
  })
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(page.locator('body')).toHaveAttribute('data-pressed', 'yes')
  await expect(page.locator('.cinema-overlay')).toHaveCount(0)
})
