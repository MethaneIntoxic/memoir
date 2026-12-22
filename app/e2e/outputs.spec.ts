import { readFileSync } from 'node:fs'
import { decodeZip } from '../../packages/memoir-core/zip-store.mjs'
import { expectNoViolations } from './support/axe.ts'
import { expect, openApp, saveOpenMemoir, seedFullMemoir, test, writeMemoir } from './support/app.ts'
import { POSTER_SIZE, VIDEO_SIZE, drawnOn, drawnTexts, forgetDrawn, recordCanvasText, saveElementShot, saveShot, saveVideoEnd } from './support/canvas.ts'
import type { Locator, Page } from '@playwright/test'

// The new fields (own words, feeling, people and places) in the slideshow, the carousel images, the poster and the video, and the Share
// dialog once a file is made (docs/20-browser-tests.md). The poster, the images and the video are drawn on a canvas, so the page is told to
// write down every line of text it draws (support/canvas.ts) and the tests read that.

const WORDS = 'The smell of the market.'
// The slideshow is watched on the device, so its line has the people. The files (images, poster, video) leave the people out.
const SLIDESHOW_LINE = 'Felt good · With Maya, Sam · In Lisbon'
const FILE_LINE = 'Felt good · In Lisbon'
/** Any trace of a person: a name from the tests, "With", or a count ("and 3 more"). */
const PEOPLE_TRACE = /\bMaya\b|\bSam\b|\bJo\b|\bAl\b|\bBo\b|\bCy\b|Secretson|With |\d more\b/

/** Nothing drawn on a canvas of the poster's size or the video's carries a name. */
async function expectNoPeople(page: Page): Promise<void> {
  for (const size of [POSTER_SIZE, VIDEO_SIZE]) {
    expect((await drawnTexts(page, size)).join('\n')).not.toMatch(PEOPLE_TRACE)
  }
}

/**
 * The contrast ratio between the colour of some text and the colour behind it, as WCAG works it out. axe cannot do this for the slideshow's
 * card: the buttons that make the photo tappable lie over it, so axe marks its contrast "could not decide". The card is on a day colour,
 * which is held to AA by construction (day-colour.test.ts), so what this guards is the CSS that picks which two colours meet.
 */
async function contrastOf(page: Page, selector: string, backdrop: string): Promise<number> {
  return page.evaluate(([textSelector, backSelector]) => {
    const channels = (value: string) => (value.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)
    const luminance = ([r, g, b]: number[]) => {
      const [lr, lg, lb] = [r, g, b].map((channel) => {
        const unit = channel! / 255
        return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * lr! + 0.7152 * lg! + 0.0722 * lb!
    }
    const text = luminance(channels(getComputedStyle(document.querySelector(textSelector!)!).color))
    const back = luminance(channels(getComputedStyle(document.querySelector(backSelector!)!).backgroundColor))
    return (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05)
  }, [selector, backdrop] as const)
}

/** From the Reader: Share, then the option with this title, and wait for the finished state. */
async function makeFile(page: Page, option: RegExp, ready: RegExp) {
  await page.getByRole('button', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: /Share|ready/ })
  await expect(dialog).toBeVisible()
  await forgetDrawn(page)
  await dialog.getByRole('button', { name: option }).click()
  await expect(page.getByRole('heading', { name: ready })).toBeVisible({ timeout: 45_000 })
}

/** The Share dialog's line under "Carousel images", read without making anything. */
async function carouselRowText(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: /Share/ })
  await expect(dialog).toBeVisible()
  const text = await dialog.getByRole('button', { name: /Carousel images/ }).innerText()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  return text
}

test('the carousel ends with a card of the own words, the feeling and the places, without the people', async ({ page }, testInfo) => {
  await recordCanvasText(page)
  await openApp(page)
  await seedFullMemoir(page)
  // The row does not promise "one image per photo" when a last image is added.
  expect(await carouselRowText(page)).toContain('One image per photo, and one about your day')
  await makeFile(page, /Carousel images/, /^4 images ready$/)

  const drawn = await drawnTexts(page, POSTER_SIZE)
  expect(drawn).toContain(WORDS)
  expect(drawn).toContain(FILE_LINE)
  // The photos' own images do not carry the line: it is on the card, once. And the card has no person's name.
  expect((await drawnOn(page, POSTER_SIZE)).filter((entry) => entry.text === FILE_LINE)).toHaveLength(1)
  await expectNoPeople(page)
  await expect(page.getByAltText('Carousel image 4')).toBeVisible()
  await expect(page.getByAltText('Carousel image 5')).toHaveCount(0)
  await saveShot(page, 'img[alt="Carousel image 4"]', `carousel-card-${testInfo.project.name}.png`)

  await expectNoViolations(page, 'Share dialog, carousel images ready', { within: '[role=dialog]' })

  // The zip holds the same four images, and its list says which one is the card.
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Download as .zip' }).click()
  const download = await downloading
  const entries = decodeZip(new Uint8Array(readFileSync(await download.path())))
  expect([...entries.keys()].filter((name) => name.startsWith('slides/'))).toHaveLength(4)
  const manifest = JSON.parse(new TextDecoder().decode(entries.get('manifest.json')))
  expect(manifest.slideCount).toBe(4)
  expect(manifest.photoCount).toBe(3)
  expect(manifest.slides[3]).toMatchObject({ index: 4, kind: 'day-card' })
  expect(manifest.slides.slice(0, 3).some((slide: { kind?: string }) => slide.kind)).toBe(false)
})

test('the poster shows the own words, the feeling and the places, leaves out six people and the count, and passes axe', async ({ page }, testInfo) => {
  await recordCanvasText(page)
  await openApp(page)
  await seedFullMemoir(page, { people: ['Maya', 'Sam', 'Jo', 'Al', 'Bo', 'Cy'] })
  await makeFile(page, /Poster/, /^Poster ready$/)

  const drawn = await drawnTexts(page, POSTER_SIZE)
  expect(drawn).toContain(WORDS)
  expect(drawn).toContain(FILE_LINE)
  // Six people were typed: none of them is on the poster, and neither is a count of them.
  await expectNoPeople(page)
  // The quote and the title are still there, once, and the words are drawn left to right from the left margin.
  expect(drawn).toContain('A day by the water')
  const words = (await drawnOn(page, POSTER_SIZE)).find((entry) => entry.text === WORDS)
  expect(words).toMatchObject({ align: 'left', direction: 'ltr' })

  const poster = page.getByAltText('Poster for A day by the water')
  await expect(poster).toBeVisible()
  expect(await poster.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight])).toEqual([1080, 1350])
  await saveShot(page, 'img[alt^="Poster for"]', `poster-${testInfo.project.name}.png`)
  await expectNoViolations(page, 'Share dialog, poster ready', { within: '[role=dialog]' })
})

/** The words of a page, without its styles and the photos' base64. */
const pageWords = (html: string) => html.replace(/<style>[\s\S]*?<\/style>|data:[^"]*/g, '')

test('the web page leaves out the people; the print view keeps them', async ({ page }) => {
  await openApp(page)
  await seedFullMemoir(page, { people: ['Maya', 'Sam', 'Jo', 'Al', 'Bo', 'Cy'] })

  await page.getByRole('button', { name: 'Share' }).click()
  const dialog = page.getByRole('dialog', { name: /Share/ })
  const downloading = page.waitForEvent('download')
  await dialog.getByRole('button', { name: /Web page/ }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toMatch(/\.html$/)
  const words = pageWords(readFileSync(await download.path(), 'utf8'))
  expect(words).not.toMatch(PEOPLE_TRACE)
  expect(words).toContain('Felt good')
  expect(words).toContain('In Lisbon')
  expect(words).toContain(WORDS)

  const opening = page.waitForEvent('popup')
  await dialog.getByRole('button', { name: /Print or PDF/ }).click()
  const preview = await opening
  await expect(preview.getByText('With Maya, Sam, Jo, Al, Bo, Cy · In Lisbon')).toBeVisible()
})

test('a long line of own words is shown whole on the poster, and a line in Hebrew is set from the right', async ({ page }, testInfo) => {
  await recordCanvasText(page)
  await openApp(page)
  const long = 'We walked the harbour in the last light and bought plums from the woman with the blue scarf. Mum laughed at the gulls, and the whole front smelled of salt, grilled fish and warm bread. Nobody wanted to go home yet, so we sat on the wall until the lamps came on.'
  expect(long.length).toBeLessThanOrEqual(280)
  await seedFullMemoir(page, { ownWords: long })
  await makeFile(page, /Poster/, /^Poster ready$/)
  const drawn = await drawnTexts(page, POSTER_SIZE)
  // The lines are the whole text, in order, with no ellipsis: nothing was cut.
  const words = drawn.filter((text) => long.includes(text.replace(/…$/, '')) && text.length > 8)
  expect(drawn.some((text) => text.endsWith('…'))).toBe(false)
  expect(words.join(' ').replace(/\s+/g, ' ')).toContain('We walked the harbour')
  expect(words.join(' ').replace(/\s+/g, ' ')).toContain('until the lamps came on.')
  await saveShot(page, 'img[alt^="Poster for"]', `poster-long-words-${testInfo.project.name}.png`)
})

test('own words in Hebrew are set from the right edge on the poster', async ({ page }) => {
  await recordCanvasText(page)
  await openApp(page)
  const hebrew = 'ריח השוק בבוקר, והים שמאחוריו'
  await seedFullMemoir(page, { ownWords: hebrew })
  await makeFile(page, /Poster/, /^Poster ready$/)
  const entry = (await drawnOn(page, POSTER_SIZE)).find((drawn) => drawn.text === hebrew)
  expect(entry, 'the Hebrew line was drawn').toBeDefined()
  expect(entry).toMatchObject({ align: 'right', direction: 'rtl' })
})

test('a memoir with none of the three fields makes the same outputs as before: no card, no line, no words', async ({ page }) => {
  await recordCanvasText(page)
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)

  const row = await carouselRowText(page)
  expect(row).toContain('One image per photo')
  expect(row).not.toContain('your day')
  await makeFile(page, /Poster/, /^Poster ready$/)
  const poster = await drawnTexts(page, POSTER_SIZE)
  expect(poster.join('\n')).not.toMatch(/Felt|With |In your/)
  expect(poster).toContain('3 photos · Romantic')
  await page.getByRole('button', { name: 'All options' }).click()
  await forgetDrawn(page)
  await page.getByRole('button', { name: /Carousel images/ }).click()
  await expect(page.getByRole('heading', { name: '3 images ready' })).toBeVisible()
  await expect(page.getByAltText('Carousel image 4')).toHaveCount(0)
  expect((await drawnTexts(page, POSTER_SIZE)).join('\n')).not.toMatch(/Felt|With |In your/)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await expect(slideshow.getByText(/· 1 of 3/)).toBeVisible()
  await expect(slideshow.getByRole('button', { name: /^Go to/ })).toHaveCount(3)
  await expect(slideshow.locator('.cinema-card')).toHaveCount(0)
})

test('the slideshow ends with a card; its keys, steps and focus work as before, and axe passes', async ({ page }) => {
  await openApp(page)
  await seedFullMemoir(page)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await expect(slideshow.getByText(/· 1 of 4/)).toBeVisible()
  await expect(slideshow.getByRole('button', { name: /^Go to/ })).toHaveCount(4)
  await expect(slideshow.getByRole('button', { name: 'Close slideshow' })).toBeFocused()

  // Hold it still, then step with the arrow keys: three photos, then the card, then round to the first photo.
  await slideshow.getByRole('button', { name: 'Pause' }).click()
  const position = async () => Number((await slideshow.getByText(/· \d of 4/).innerText()).match(/· (\d) of 4/)?.[1])
  const start = await position()
  const stepsToCard = 4 - start
  for (let step = 0; step < stepsToCard; step += 1) await page.keyboard.press('ArrowRight')
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
  const card = slideshow.locator('.cinema-card')
  await expect(card).toBeVisible()
  await expect(card.getByRole('heading', { name: 'In your words' })).toBeVisible()
  await expect(card).toContainText(WORDS)
  // The slideshow is on the device, so its card keeps the people.
  await expect(card).toContainText(SLIDESHOW_LINE)
  await expect(slideshow.locator('img.cinema-photo')).toHaveCount(0)
  await saveElementShot(page, '.cinema-stage', 'slideshow-card.png')
  for (const part of ['.cinema-card-label', '.cinema-card-words', '.cinema-card-line']) {
    expect(await contrastOf(page, part, '.cinema-card'), `contrast of ${part} on the card`).toBeGreaterThanOrEqual(4.5)
  }
  await expectNoViolations(page, 'Slideshow, the card', { within: '.cinema-overlay' })

  await page.keyboard.press('ArrowRight')
  await expect(slideshow.getByText(/· 1 of 4/)).toBeVisible()
  await expect(slideshow.locator('img.cinema-photo')).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()

  // The progress bar's extra step goes to the card, and the photos' steps still go to the photos.
  await slideshow.getByRole('button', { name: 'Go to photo 2' }).click()
  await expect(slideshow.getByText(/· 2 of 4/)).toBeVisible()
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()

  // The step after the last photo is not a photo, so the arrows say only which way they go; the tap zones are not drawn over the card.
  await expect(slideshow.getByRole('button', { name: 'Previous', exact: true })).toHaveCount(1)
  await expect(slideshow.getByRole('button', { name: 'Next', exact: true })).toHaveCount(1)
  await expect(slideshow.getByRole('button', { name: /photo$/ })).toHaveCount(0)

  // Focus still goes round inside, and Escape still closes it back to Play.
  for (let step = 0; step < 16; step += 1) {
    await page.keyboard.press('Tab')
    expect(await slideshow.evaluate((element) => element.contains(document.activeElement))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(slideshow).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeFocused()
})

/** Focus is on something inside the dialog, and not on the page's <body>. */
async function focusInside(dialog: Locator): Promise<boolean> {
  return dialog.evaluate((element) => document.activeElement !== document.body && element.contains(document.activeElement))
}

const LONG_WORDS =
  'We walked down to the water before anyone else was up, and the whole harbour smelled of salt and warm bread. I want to remember it exactly.'

// Every line of the card must be reachable: it fits, or it scrolls and the keyboard can scroll it.
async function expectCardReadable(page: Page, label: string): Promise<void> {
  const card = page.locator('.cinema-card')
  const result = await card.evaluate(async (element) => {
    const rectOf = (selector: string) => (element.querySelector(selector) as HTMLElement).getBoundingClientRect()
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    // The card rises in when it appears; measure only once it has stopped moving.
    await Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished))
    // A change of text size takes a few frames to settle (the stage is as tall as the screen allows, and its width follows): wait until it has.
    let steady = 0
    let last = ''
    for (let frames = 0; frames < 120 && steady < 6; frames += 1) {
      await frame()
      const now = `${element.scrollHeight}x${element.clientHeight}x${element.clientWidth}`
      steady = now === last ? steady + 1 : 0
      last = now
    }
    const fits = element.scrollHeight <= element.clientHeight
    element.scrollTo({ top: 0, behavior: 'instant' })
    await frame()
    const topOk = rectOf('.cinema-card-label').top >= element.getBoundingClientRect().top - 0.5
    element.scrollTo({ top: element.scrollHeight, behavior: 'instant' })
    await frame()
    const box = element.getBoundingClientRect()
    const bottomOk = rectOf('.cinema-card-line').bottom <= box.bottom + 0.5
    const sideOk = rectOf('.cinema-card-words').right <= box.right + 0.5 && rectOf('.cinema-card-words').left >= box.left - 0.5
    return {
      fits,
      topOk,
      bottomOk,
      sideOk,
      focusable: element.tabIndex === 0,
      named: element.getAttribute('aria-label') ?? '',
      role: element.getAttribute('role'),
    }
  })
  expect(result.topOk, `${label}: the label is reachable at the top`).toBe(true)
  expect(result.bottomOk, `${label}: the line is reachable at the bottom`).toBe(true)
  expect(result.sideOk, `${label}: the words stay inside the card`).toBe(true)
  if (!result.fits) {
    expect(result.focusable, `${label}: a card that scrolls takes the keyboard`).toBe(true)
    expect(result.role).toBe('region')
    expect(result.named).not.toBe('')
  }
}

test('the slideshow card can be read in full on a short screen and with large text, and the keys still work from it', async ({ page }) => {
  await page.setViewportSize({ width: 740, height: 360 })
  await openApp(page)
  await seedFullMemoir(page, { ownWords: LONG_WORDS })
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await slideshow.getByRole('button', { name: 'Pause' }).click()
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  const card = slideshow.locator('.cinema-card')
  await expect(card).toBeVisible()

  await expectCardReadable(page, 'short screen')
  // On a screen this short the card does not fit, so it has to scroll; the real card is there to be seen.
  expect(await card.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await card.evaluate((element) => { element.scrollTop = 0 })
  await saveElementShot(page, '.cinema-stage', 'slideshow-card-short-screen.png')
  await card.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await saveElementShot(page, '.cinema-stage', 'slideshow-card-short-screen-end.png')
  await expectNoViolations(page, 'Slideshow, the card on a short screen', { within: '.cinema-overlay' })

  // The card is reached by keyboard (Tab), scrolls with the arrow keys, and Left and Right still move between steps.
  await card.focus()
  await expect(card).toBeFocused()
  await card.evaluate((element) => { element.scrollTop = 0 })
  await page.keyboard.press('ArrowDown')
  await expect.poll(() => card.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  // Space scrolls the card it is on, as it does any scrolling region, and does not start or stop the show.
  await card.evaluate((element) => { element.scrollTop = 0 })
  await page.keyboard.press('Space')
  await expect.poll(() => card.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
  await expect(slideshow.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await expect(card).toBeFocused()
  // Leaving the card by a key: focus goes to the button for that way, not to the page behind. Then back, and round with Tab.
  await page.keyboard.press('ArrowLeft')
  await expect(slideshow.getByText(/· 3 of 4/)).toBeVisible()
  await expect(slideshow.locator('.cinema-controls').getByRole('button', { name: 'Previous', exact: true })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
  await expect(slideshow.locator('.cinema-controls').getByRole('button', { name: 'Previous', exact: true })).toBeFocused()
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Tab')
    expect(await focusInside(slideshow), `Tab step ${step + 1}`).toBe(true)
  }

  // Large text: the same card with everything bigger.
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%' })
  await expectCardReadable(page, 'large text')
  await page.evaluate(() => { document.documentElement.style.fontSize = '' })

  // A tall screen shows it all without scrolling.
  await page.setViewportSize({ width: 740, height: 900 })
  await expectCardReadable(page, 'tall screen')
  expect(await card.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(true)
})

test('keyboard focus stays inside the slideshow when the card comes and goes', async ({ page }) => {
  await openApp(page)
  await seedFullMemoir(page)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await slideshow.getByRole('button', { name: 'Pause' }).click()
  const card = slideshow.locator('.cinema-card')
  const next = slideshow.locator('.cinema-controls').getByRole('button', { name: 'Next', exact: true })
  const previous = slideshow.locator('.cinema-controls').getByRole('button', { name: 'Previous', exact: true })

  // (a) On the last photo, the invisible Next tap zone has focus and is pressed: the card takes its place, and focus goes to the card.
  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  await expect(slideshow.getByText(/· 3 of 4/)).toBeVisible()
  const nextZone = slideshow.locator('.cinema-tap-zones button').nth(1)
  await nextZone.focus()
  await expect(nextZone).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
  await expect(card).toBeFocused()
  expect(await focusInside(slideshow)).toBe(true)

  // The same by key: the previous tap zone, then Right.
  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  await slideshow.locator('.cinema-tap-zones button').nth(0).focus()
  await page.keyboard.press('ArrowRight')
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
  await expect(card).toBeFocused()

  // (b) Leaving the card while it has focus: Left goes back to the last photo, with focus on Previous.
  await page.keyboard.press('ArrowLeft')
  await expect(slideshow.getByText(/· 3 of 4/)).toBeVisible()
  await expect(previous).toBeFocused()
  // Right from the card goes on round to the first photo, with focus on Next.
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await card.focus()
  await page.keyboard.press('ArrowRight')
  await expect(slideshow.getByText(/· 1 of 4/)).toBeVisible()
  await expect(next).toBeFocused()
  // The footer buttons themselves keep their focus as the card comes and goes.
  await page.keyboard.press('Enter')
  await expect(slideshow.getByText(/· 2 of 4/)).toBeVisible()
  await expect(next).toBeFocused()
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
  await next.focus()
  await page.keyboard.press('Enter')
  await expect(slideshow.getByText(/· 1 of 4/)).toBeVisible()
  await expect(next).toBeFocused()

  // Every key leaves focus in the dialog, never on the page.
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowLeft', 'Tab', 'ArrowRight', 'Shift+Tab', 'ArrowLeft']) {
    await page.keyboard.press(key)
    expect(await focusInside(slideshow), `after ${key}`).toBe(true)
  }
})

// The card stays for the photo time and 15 ms for every character, up to 8 s (day-details.ts), at the speed set, and does not move on while
// the person has it focused or has scrolled it. 136 characters at 1.35 times: 5.7 s (the plain photo time at that speed is 4.1 s).
test('the slideshow card stays long enough to read, and waits while it is focused or scrolled', async ({ page }) => {
  test.setTimeout(120_000)
  await page.setViewportSize({ width: 740, height: 360 })
  await openApp(page)
  await seedFullMemoir(page, { ownWords: LONG_WORDS })
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await slideshow.getByRole('button', { name: /^Change speed/ }).click()
  await expect(slideshow.getByRole('button', { name: 'Change speed, now 1.35×' })).toBeVisible()
  const card = slideshow.locator('.cinema-card')
  const onCard = slideshow.getByText(/· 4 of 4/)
  const first = slideshow.getByText(/· 1 of 4/)

  // Not held: longer than a photo's 4.1 s, and on its way after the 5.7 s.
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await expect(card).toBeVisible()
  await slideshow.getByRole('button', { name: 'Close slideshow' }).focus()
  const arrived = Date.now()
  await page.waitForTimeout(4800)
  await expect(onCard).toBeVisible()
  await expect(first).toBeVisible({ timeout: 4000 })
  expect(Date.now() - arrived).toBeGreaterThan(5000)

  // Held while it has focus: well past the time it needs.
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await card.focus()
  await page.waitForTimeout(7000)
  await expect(onCard).toBeVisible()
  await expect(card).toBeFocused()
  // And on its way again once focus has left it.
  await slideshow.getByRole('button', { name: 'Close slideshow' }).focus()
  await expect(first).toBeVisible({ timeout: 9000 })

  // Held once it has been scrolled, even without focus.
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await slideshow.getByRole('button', { name: 'Close slideshow' }).focus()
  await card.evaluate((element) => { element.scrollTop = 40 })
  await page.waitForTimeout(7000)
  await expect(onCard).toBeVisible()
  // Pause and Play let go of it: the show is never left saying it is playing with no way to make it move.
  await slideshow.getByRole('button', { name: 'Pause' }).click()
  await slideshow.getByRole('button', { name: 'Play', exact: true }).click()
  await expect(first).toBeVisible({ timeout: 9000 })
})

// The player puts focus on the card when the tap zone that had it goes away. After a click there is no ring, so holding the card then would
// stop the show for no reason the person can see.
test('the slideshow card moves on after it is reached with the pointer, and Space still pauses it', async ({ page }) => {
  await openApp(page)
  await seedFullMemoir(page)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  const card = slideshow.locator('.cinema-card')
  const nextZone = slideshow.locator('.cinema-tap-zones button').nth(1)
  const first = slideshow.getByText(/· 1 of 4/)

  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  await nextZone.click()
  await expect(card).toBeFocused()
  await expect(first).toBeVisible({ timeout: 9000 })

  // With nothing to scroll, Space on the card pauses and plays, as it does everywhere else.
  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  await nextZone.click()
  await expect(card).toBeFocused()
  await page.keyboard.press('Space')
  await expect(slideshow.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(slideshow.getByRole('button', { name: 'Pause' })).toBeVisible()

  // A click on the card itself is the person asking to read it: it waits.
  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  await nextZone.click()
  await card.click()
  await page.waitForTimeout(7000)
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
})

test('the slideshow card waits when the keyboard takes the person to it', async ({ page }) => {
  await openApp(page)
  await seedFullMemoir(page)
  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await slideshow.getByRole('button', { name: 'Go to photo 3' }).click()
  // With real Tab presses: focus put there by a script after a click is not keyboard use to every browser, and shows no ring.
  const next = slideshow.locator('.cinema-tap-zones button').nth(1)
  await expect(async () => {
    await page.keyboard.press('Tab')
    await expect(next).toBeFocused({ timeout: 50 })
  }).toPass({ intervals: [0], timeout: 5000 })
  await page.keyboard.press('Enter')
  await expect(slideshow.locator('.cinema-card')).toBeFocused()
  await page.waitForTimeout(7000)
  await expect(slideshow.getByText(/· 4 of 4/)).toBeVisible()
})

test('the video shows the own words, the feeling and the places, without the people, and its finished state passes axe', async ({ page, browserName }) => {
  test.setTimeout(150_000)
  await recordCanvasText(page)
  await openApp(page)
  await seedFullMemoir(page)
  // Playwright's WebKit on Linux has no recorder (Safari has). What a person without one gets: the reason, and what to use instead.
  if (browserName === 'webkit' && await page.evaluate(() => typeof MediaRecorder === 'undefined')) {
    await page.getByRole('button', { name: 'Share' }).click()
    await page.getByRole('dialog').getByRole('button', { name: /Video/ }).click()
    await expect(page.getByText('This browser cannot make a video. Try the poster or carousel images instead.')).toBeVisible()
    await expectNoViolations(page, 'Share dialog, no video', { within: '[role=dialog]' })
    return
  }
  await makeFile(page, /Video/, /^Video ready$/)

  const drawn = await drawnTexts(page, VIDEO_SIZE)
  expect(drawn).toContain(WORDS)
  expect(drawn).toContain(FILE_LINE)
  expect(drawn).toContain('A day by the water')
  await expectNoPeople(page)
  // The same words as the carousel's card.
  await expect(page.locator('.proof-single-preview video')).toBeVisible()
  await saveVideoEnd(page, 'video-last-frame.png')
  await expectNoViolations(page, 'Share dialog, video ready', { within: '[role=dialog]' })
})

/** Two seconds of a quiet tone, as a WAV file. */
function toneWav(): Buffer {
  const rate = 8000
  const samples = rate * 2
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + samples * 2, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(samples * 2, 40)
  for (let index = 0; index < samples; index += 1) wav.writeInt16LE(Math.round(6000 * Math.sin((index / rate) * 440 * 2 * Math.PI)), 44 + index * 2)
  return wav
}

test('a video with a song finishes too, with its sound, and plays', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'WebKit on Linux has no video recorder')
  test.setTimeout(150_000)
  await page.addInitScript(() => {
    // How long the first audio clock took to start, for the message when the sound is missing.
    const Original = window.AudioContext
    window.AudioContext = class extends Original {
      constructor(options?: AudioContextOptions) {
        super(options)
        const from = performance.now()
        const timer = setInterval(() => {
          document.documentElement.dataset.audioClock = `${this.state}, ${this.currentTime > 0 ? 'running' : 'still'} after ${Math.round(performance.now() - from)} ms`
          if (this.currentTime > 0) clearInterval(timer)
        }, 50)
      }
    }
    const start = MediaRecorder.prototype.start
    MediaRecorder.prototype.start = function (this: MediaRecorder, ...args: [number?]) {
      document.documentElement.dataset.recordedSound = String(this.stream.getAudioTracks().length)
      return start.apply(this, args)
    }
  })
  await recordCanvasText(page)
  await openApp(page)
  await writeMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('Attach audio file').setInputFiles({ name: 'tone.wav', mimeType: 'audio/wav', buffer: toneWav() })
  await expect(page.getByRole('button', { name: 'Remove attached audio' })).toBeVisible()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await makeFile(page, /Video/, /^Video ready$/)
  const video = page.locator('.proof-single-preview video')
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => [element.videoWidth, element.error?.message ?? null])).toEqual([720, null])
  // Needs a machine with a sound output, real or virtual (CI gives Firefox one).
  const { recordedSound, audioClock } = await page.evaluate(() => ({ ...document.documentElement.dataset }))
  console.log(`audio clock: ${audioClock}`)
  expect(recordedSound, `audio clock: ${audioClock}`).toBe('1')
})

test('a memoir whose only field is people makes no card and no line in the files, but the slideshow still shows them', async ({ page }) => {
  await recordCanvasText(page)
  await openApp(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('People', { exact: true }).fill('Maya')
  await page.getByLabel('People', { exact: true }).press('Enter')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()

  // There is nothing for a file's card to say, so the row does not promise one (the slideshow's card, with the names, is another matter).
  const row = await carouselRowText(page)
  expect(row).toContain('One image per photo')
  expect(row).not.toContain('your day')

  await makeFile(page, /Poster/, /^Poster ready$/)
  const poster = await drawnTexts(page, POSTER_SIZE)
  expect(poster).toContain('3 photos · Romantic')
  await expectNoPeople(page)
  await page.getByRole('button', { name: 'All options' }).click()
  await forgetDrawn(page)
  await page.getByRole('button', { name: /Carousel images/ }).click()
  // Nothing else to say, so no card.
  await expect(page.getByRole('heading', { name: '3 images ready' })).toBeVisible()
  await expectNoPeople(page)
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Play', exact: true }).click()
  const slideshow = page.getByRole('dialog', { name: /^Slideshow for/ })
  await expect(slideshow.getByText(/· 1 of 4/)).toBeVisible()
  await slideshow.getByRole('button', { name: 'Go to the last card' }).click()
  await expect(slideshow.locator('.cinema-card')).toContainText('With Maya')
})

test('a sealed memoir shows none of its words, feeling or names, and offers no output', async ({ page }) => {
  await recordCanvasText(page)
  await openApp(page)
  await seedFullMemoir(page, { ownWords: 'A secret about the market.', people: ['Maya Secretson'], places: ['Hidden Bay'] })
  await page.getByRole('button', { name: 'Seal until a date' }).click()
  const opens = await page.evaluate(() => new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10))
  await page.getByLabel('Open on').fill(opens)
  await page.getByRole('button', { name: 'Seal', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: /^Sealed until/ })).toBeVisible()

  // The Reader offers nothing to play, share or make, and not a word of the day is on the page.
  for (const name of ['Play', 'Share', 'Edit']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  const text = await page.locator('body').innerText()
  expect(text).not.toMatch(/secret about|Secretson|Hidden Bay|Felt good|market/i)
  expect(await drawnOn(page, POSTER_SIZE)).toEqual([])
  expect(await drawnOn(page, VIDEO_SIZE)).toEqual([])
})
