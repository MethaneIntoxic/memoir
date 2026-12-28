import type { Page } from '@playwright/test'
import { expect, openApp, openButtonFor, saveOpenMemoir, test } from './support/app.ts'
import { expectNoViolations } from './support/axe.ts'
import { seedLibrary } from './support/seed.ts'

/* Trips, and the pages of a person, a place and a year; and adding many days at once. */

/** A real photo that says when it was taken: the browser makes the JPEG, and the date goes in as a camera writes it. */
async function photoTaken(page: Page, name: string, taken: string | null, hue: number) {
  const base64 = await page.evaluate((h) => {
    const canvas = document.createElement('canvas')
    canvas.width = 96
    canvas.height = 64
    const context = canvas.getContext('2d')!
    context.fillStyle = `hsl(${h} 60% 45%)`
    context.fillRect(0, 0, 96, 64)
    return canvas.toDataURL('image/jpeg').split(',')[1]!
  }, hue)
  const jpeg = Buffer.from(base64, 'base64')
  if (taken === null) return { name, mimeType: 'image/jpeg', buffer: jpeg }
  const tiff = Buffer.alloc(8 + 18 + 18 + 20)
  tiff.write('II', 0, 'ascii')
  tiff.writeUInt16LE(42, 2)
  tiff.writeUInt32LE(8, 4)
  const entry = (at: number, tag: number, type: number, count: number, value: number) => {
    tiff.writeUInt16LE(1, at)
    tiff.writeUInt16LE(tag, at + 2)
    tiff.writeUInt16LE(type, at + 4)
    tiff.writeUInt32LE(count, at + 6)
    tiff.writeUInt32LE(value, at + 10)
  }
  entry(8, 0x8769, 4, 1, 26)
  entry(26, 0x9003, 2, 20, 44)
  tiff.write(taken, 44, 'ascii')
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff])
  const head = Buffer.from([0xff, 0xe1, 0, 0])
  head.writeUInt16BE(body.length + 2, 2)
  return { name, mimeType: 'image/jpeg', buffer: Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]) }
}

const DAYS = [
  { id: 'one', title: 'Arrival', day: '2026-05-01', people: ['Maya'] },
  { id: 'two', title: 'The long walk', day: '2026-05-02', people: ['Maya', 'Sam'] },
  { id: 'three', title: 'A rest', day: '2026-05-03' },
  { id: 'four', title: 'Home again', day: '2026-05-06' },
  { id: 'old', title: 'Last winter', day: '2025-12-30', people: ['Sam'] },
]

test('several days become a trip, with a page, a slideshow and a book', async ({ page }) => {
  await seedLibrary(page, DAYS)
  await openApp(page)
  await page.getByRole('button', { name: 'Look back', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Look back' })).toBeVisible()
  await expectNoViolations(page, 'Look back')

  await page.getByRole('button', { name: 'New trip' }).click()
  const dialog = page.getByRole('dialog', { name: 'New trip' })
  await expect(dialog.getByLabel('Name')).toBeFocused()
  await expect(dialog.getByRole('button', { name: 'Save trip' })).toBeDisabled()
  await dialog.getByLabel('Name').fill('Coast walk')
  await dialog.getByLabel('First day').fill('2026-05-01')
  await dialog.getByLabel('Last day').fill('2026-05-04')
  await expect(dialog.getByText('3 of 3 days')).toBeVisible()
  await dialog.getByRole('checkbox', { name: /A rest/ }).uncheck()
  await expectNoViolations(page, 'the New trip dialog', { within: 'dialog.trip-dialog[open]' })
  await dialog.getByRole('button', { name: 'Save trip' }).click()

  await expect(page.getByRole('heading', { level: 1, name: 'Coast walk' })).toBeVisible()
  expect(page.url()).toContain('#/trip/Coast%20walk')
  await expect(page.locator('.diary-title')).toHaveText(['Arrival', 'The long walk'])
  await expect(page.getByText('2 days · 6 photos', { exact: false })).toBeVisible()
  await expectNoViolations(page, 'the page of a trip')

  await test.step('it survives a reload, and a day opens and comes back', async () => {
    await page.reload()
    await expect(page.locator('.diary-title')).toHaveText(['Arrival', 'The long walk'])
    await openButtonFor(page, 'Arrival').click()
    await expect(page.getByRole('heading', { level: 1, name: 'Arrival' })).toBeVisible()
    await page.goBack()
    await expect(page.getByRole('heading', { level: 1, name: 'Coast walk' })).toBeVisible()
  })

  await test.step('the slideshow runs through the days', async () => {
    await page.getByRole('button', { name: 'Play', exact: true }).click()
    await expect(page.locator('.cinema-subtitles')).toContainText('1 May')
    for (let press = 0; press < 3; press += 1) await page.keyboard.press('ArrowRight')
    await expect(page.locator('.cinema-subtitles')).toContainText('2 May')
    await page.goBack()
    await expect(page.locator('.cinema-subtitles')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeFocused()
  })

  await test.step('the book has both days under the name of the trip', async () => {
    await page.getByRole('button', { name: 'Make a book' }).click()
    const download = page.waitForEvent('download')
    await page.getByRole('button', { name: /Save web page/ }).click()
    const file = await download
    expect(file.suggestedFilename()).toBe('memoir-coast-walk.html')
    const stream = await file.createReadStream()
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(chunk as Buffer)
    const html = Buffer.concat(chunks).toString('utf8')
    expect(html).toContain('Coast walk')
    expect(html).toContain('The long walk')
    expect(html).not.toContain('A rest')
    await page.keyboard.press('Escape')
  })

  await test.step('it can be renamed, given another day, and ended', async () => {
    await page.getByRole('button', { name: 'Change trip' }).click()
    const change = page.getByRole('dialog', { name: 'Change trip' })
    await expect(change.getByText('2 of 2 days')).toBeVisible()
    await change.getByLabel('Name').fill('The coast')
    await change.getByLabel('Last day').fill('2026-05-06')
    await change.getByRole('button', { name: 'Save trip' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'The coast' })).toBeVisible()
    await expect(page.locator('.diary-title')).toHaveText(['Arrival', 'The long walk', 'A rest', 'Home again'])
    page.once('dialog', (question) => void question.accept())
    await page.getByRole('button', { name: 'Change trip' }).click()
    await change.getByRole('button', { name: 'End trip' }).click()
    await expect(page.getByRole('heading', { level: 1, name: 'Look back' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Trips' })).toHaveCount(0)
  })
})

test('a trip typed in the Editor is linked from the Reader', async ({ page }) => {
  await seedLibrary(page, DAYS)
  await openApp(page)
  await openButtonFor(page, 'Arrival').click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('Trip', { exact: true }).pressSequentially('Coast walk')
  await expect(page.getByLabel('Trip', { exact: true })).toHaveValue('Coast walk')
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByLabel('Trip', { exact: true })).toHaveValue('')
  await page.getByRole('button', { name: 'Redo', exact: true }).click()
  await page.getByRole('button', { name: 'Done' }).click()
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Coast walk' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Coast walk' })).toBeVisible()
})

test('a person and a year each have a page, and one leads to the other', async ({ page }) => {
  await seedLibrary(page, DAYS)
  await openApp(page)
  await page.getByLabel('Filter by person or place').selectOption('people:Maya')
  await page.getByRole('button', { name: 'Look back at days with Maya' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Maya' })).toBeVisible()
  await expect(page.locator('.diary-title')).toHaveText(['Arrival', 'The long walk'])
  await page.getByRole('button', { name: 'Sam', exact: true }).click()
  await expect(page.locator('.diary-title')).toHaveText(['Last winter', 'The long walk'])
  await page.getByRole('button', { name: 'Look back', exact: true }).click()
  await page.getByRole('button', { name: /^2026/ }).click()
  await expect(page.locator('.diary-title')).toHaveCount(4)
  await expect(page.locator('.collection-figures')).toContainText('Maya')
  await expectNoViolations(page, 'the page of a year')
})

test('many photos are sorted into days and added at once', async ({ page }) => {
  await seedLibrary(page, DAYS)
  await openApp(page)
  const files = [
    ...await Promise.all(Array.from({ length: 12 }, (_, index) => photoTaken(page, `walk-${index}.jpg`, `2026:04:10 ${String(8 + index).padStart(2, '0')}:00:00`, index * 20))),
    await photoTaken(page, 'market.jpg', '2026:04:11 09:00:00', 200),
    await photoTaken(page, 'known.jpg', '2026:05:01 09:00:00', 100),
    await photoTaken(page, 'scan.jpg', null, 300),
  ]
  await page.getByRole('button', { name: 'Add many days' }).click()
  await page.getByLabel('Choose photos to sort into days').setInputFiles(files)
  await expect(page.getByRole('heading', { level: 2 })).toHaveCount(4)
  await expect(page.getByText('10 of 12 photos')).toBeVisible()
  await expect(page.getByText('Already in your library')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add 2 days' })).toBeVisible()

  await test.step('photos can be swapped, up to ten', async () => {
    await page.getByRole('button', { name: /^Show all 12 photos/ }).click()
    const left = page.locator('.catchup-photos button[aria-pressed="false"]')
    await expect(left.first()).toBeDisabled()
    await page.getByRole('button', { name: 'walk-0.jpg' }).click()
    await expect(page.getByText('9 of 12 photos')).toBeVisible()
  })
  await page.getByLabel('Day', { exact: true }).fill('2026-04-12')
  await page.getByRole('button', { name: 'Set day' }).click()
  await expectNoViolations(page, 'Add many days')
  await page.getByRole('button', { name: 'Add 3 days' }).click()
  await expect(page.locator('.toast')).toContainText('Added 3 days')
  // The day that was already in the library is still here to choose.
  await expect(page.getByRole('heading', { level: 2 })).toHaveCount(1)

  await page.getByRole('button', { name: 'Library' }).first().click()
  await expect(page.getByText('8 memoirs', { exact: true })).toBeVisible()
  await openButtonFor(page, 'Friday 10 April').click()
  await expect(page.locator('.chapter')).toHaveCount(9)
  await expect(page.getByRole('button', { name: 'Write my story' })).toBeVisible()
})

test('Delete all stops days that are still being added', async ({ page }) => {
  // Each photo takes a moment, as a full-size one does, so there is time to leave the screen.
  await page.addInitScript(() => {
    const real = window.createImageBitmap.bind(window) as (...args: unknown[]) => Promise<ImageBitmap>
    window.createImageBitmap = (async (...args: unknown[]) => { await new Promise((resolve) => setTimeout(resolve, 150)); return real(...args) }) as typeof window.createImageBitmap
  })
  await seedLibrary(page, DAYS)
  await openApp(page)
  const files = await Promise.all(Array.from({ length: 24 }, (_, index) => photoTaken(page, `day-${index}.jpg`, `2026:03:${String(index + 1).padStart(2, '0')} 09:00:00`, index * 10)))
  await page.getByRole('button', { name: 'Add many days' }).click()
  await page.getByLabel('Choose photos to sort into days').setInputFiles(files)
  await page.getByRole('button', { name: 'Add 24 days' }).click()
  await expect(page.getByRole('status').filter({ hasText: /^Adding [1-9]/ })).toBeVisible()
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await page.getByRole('button', { name: 'Delete all', exact: true }).click()
  await expect(page.locator('.toast')).toContainText('All memoirs deleted')
  await page.waitForTimeout(3000)
  await expect(page.getByText('0 memoirs saved')).toBeVisible()
  // The photos were never in the library: they are still there to add.
  await page.goto('#/add-many')
  await expect(page.getByRole('button', { name: /^Add \d+ days$/ })).toBeVisible()
})

test('the new pages fit a narrow phone', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await seedLibrary(page, DAYS)
  await openApp(page)
  for (const address of ['#/', '#/look-back', '#/year/2026', '#/add-many']) {
    await page.goto(address)
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth), address).toBeLessThanOrEqual(360)
  }
})
