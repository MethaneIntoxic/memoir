import type { Page } from '@playwright/test'
import { expect, openApp, openButtonFor, saveOpenMemoir, test as base, writeMemoir, MOCK_STORY } from './support/app.ts'
import { startSite, type Site } from './support/site.ts'

/*
 * Works offline (docs/22-offline.md). Every other spec blocks service workers (playwright.config.ts); this one allows them,
 * on a site of its own per test.
 *
 * Chromium only: Playwright documents its service worker support for Chromium, and these tests have not been run with its
 * Firefox or WebKit. They are reported as skipped there, with this reason; a real Safari and Firefox are a manual check.
 */

const test = base.extend<{ site: Site }>({
  // eslint-disable-next-line no-empty-pattern
  site: async ({}, provide) => {
    const site = await startSite()
    await provide(site)
    await site.remove()
  },
  baseURL: async ({ site }, provide) => provide(site.url),
})

test.use({ serviceWorkers: 'allow' })
test.skip(({ browserName }) => browserName !== 'chromium', 'service worker tests are run in Chromium only')

const NOTE = "You're offline. Writing needs a connection."

/** Waits until the worker has saved the app and controls this page. */
async function savedForOffline(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
    }
  })
}

const cachedAddresses = (page: Page) => page.evaluate(async () => {
  const addresses: string[] = []
  for (const name of await caches.keys()) {
    for (const request of await (await caches.open(name)).keys()) addresses.push(request.url)
  }
  return addresses
})

/** Named, so that a failure says what stayed. It only looks: `caches.open` would make a cache that was just deleted again. */
const whatIsLeft = (page: Page) => page.evaluate(async () => {
  const left: string[] = []
  for (const name of await caches.keys()) left.push(`${name}, ${await caches.match('./', { cacheName: name }) ? 'with the page' : 'empty'}`)
  const workers = (await navigator.serviceWorker.getRegistrations()).map(({ installing, waiting, active }) => [installing?.state, waiting?.state, active?.state].join('/'))
  return { caches: left, workers }
})

const buildMark = (page: Page) => page.evaluate(() => document.querySelector('meta[name="build"]')?.getAttribute('content') ?? 'first')

/** Without a connection, asking the writing service fails, and that is what should happen. Nothing else may. */
function forgetFailedServiceCalls(problems: string[]): void {
  const rest = problems.filter((problem) => !/\/api\/|console error: Failed to load resource: net::ERR_/.test(problem))
  problems.splice(0, problems.length, ...rest)
}

test('after one visit the app opens with no connection', async ({ page, context, site, problems }) => {
  await openApp(page)
  await savedForOffline(page)
  await writeMemoir(page)
  await saveOpenMemoir(page)
  await page.goto('/#/')

  // Off the air for the browser and for the worker: nothing answers on the port, and the test answers nothing either.
  await context.unrouteAll({ behavior: 'ignoreErrors' })
  await context.setOffline(true)
  await site.stop()
  await page.reload()

  await openButtonFor(page, MOCK_STORY.title).click()
  await expect(page.getByRole('heading', { level: 1, name: MOCK_STORY.title })).toBeVisible()
  const photos = page.getByRole('main').locator('img.photo')
  await expect(photos.first()).toBeVisible()
  expect(await photos.evaluateAll((images) => images.every((image) => (image as HTMLImageElement).naturalWidth > 0))).toBe(true)
  expect(await page.evaluate(async () => (await document.fonts.load('16px "Archivo Variable"')).length)).toBeGreaterThan(0)

  // Editor and Settings are parts of the app that were not loaded before the connection went.
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByText(NOTE)).toBeVisible()
  const rewrites = page.getByRole('button', { name: /rewrite/i })
  await expect(rewrites.first()).toBeDisabled()
  await page.getByRole('button', { name: 'Done' }).click()

  await page.goto('/#/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

  await page.goto('/#/new')
  await expect(page.getByText(NOTE)).toBeVisible()

  expect(await page.evaluate(() => fetch('/api/health').then(() => 'answered', () => 'failed'))).toBe('failed')
  const addresses = await cachedAddresses(page)
  expect(addresses.length).toBeGreaterThan(10)
  expect(addresses.filter((address) => address.includes('/api') || address.startsWith('data:') || address.startsWith('blob:'))).toEqual([])
  forgetFailedServiceCalls(problems)
})

test('a new build is picked up, and a tab on the old one keeps working', async ({ page, context, site, problems }) => {
  await openApp(page)
  await savedForOffline(page)
  const { oldSettings } = await site.deployNewBuild()

  // A second tab loads while the first is still open: it gets the new build from the network.
  const second = await context.newPage()
  await openApp(second)
  expect(await buildMark(second)).toBe('second')
  await second.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready
    await registration.update()
  })
  await expect.poll(() => second.evaluate(async () => Boolean((await navigator.serviceWorker.ready).waiting))).toBe(true)

  // The first tab asks for a part the server no longer has.
  const chunk = page.waitForResponse((response) => response.url().endsWith(oldSettings))
  await page.getByRole('button', { name: 'Settings' }).click()
  expect((await chunk).fromServiceWorker()).toBe(true)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

  // Offline, the newer build is the one shown, although its worker is still waiting.
  await context.setOffline(true)
  await site.stop()
  await second.reload()
  await expect(second.getByRole('main')).toBeVisible()
  expect(await buildMark(second)).toBe('second')

  // With every tab closed the new worker takes over and the old build's cache goes.
  await context.setOffline(false)
  await site.start()
  await page.close()
  await second.close()
  const third = await context.newPage()
  await openApp(third)
  await expect.poll(() => third.evaluate(async () => (await caches.keys()).length)).toBe(1)
  forgetFailedServiceCalls(problems)
})

for (const fallbackForFiles of [true, false]) {
  const answer = fallbackForFiles ? 'the page in its place' : 'not found'
  test(`a rollback to a build with no service worker (sw.js ${answer}) does not strand anyone`, async ({ page, site }) => {
    await openApp(page)
    await savedForOffline(page)
    site.rollBack(fallbackForFiles)

    await page.reload()
    await expect(page.getByRole('main')).toBeVisible()
    expect(await buildMark(page)).toBe('rolled-back')
    await expect.poll(async () => {
      const left = await whatIsLeft(page)
      return left.caches.length + left.workers.length ? { ...left, answered: site.askedForWorker() } : null
    }).toBeNull()
  })
}

test('the kill switch build removes the worker and what it saved', async ({ page, site }) => {
  await openApp(page)
  await savedForOffline(page)
  await site.deployKillSwitch()
  await page.evaluate(async () => (await navigator.serviceWorker.ready).update())
  await expect.poll(() => page.evaluate(async () => (await caches.keys()).length)).toBe(0)
  await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0)
})
