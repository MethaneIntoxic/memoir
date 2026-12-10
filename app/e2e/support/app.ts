import { expect, test as base, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { samplePhotos } from './png.ts'

/*
 * What every browser test shares: a fresh profile per test (Playwright's default), the writing API answered by the test itself
 * (no model, no network), and a check at the end that the page raised no errors of its own.
 */

/** The story the mocked writing API returns, for as many photos as were sent. */
export const MOCK_STORY = {
  title: 'A day by the water',
  summary: 'We walked the harbour and ate by the market.',
  quote: 'Nobody checked the time.',
}

/** Answers `/api/*` the way a working local server would: healthy, no job route (so the one-shot route is used), one story. */
export async function mockWritingApi(context: BrowserContext): Promise<void> {
  await context.route('**/api/**', async (route) => {
    const { pathname } = new URL(route.request().url())
    if (pathname.endsWith('/health')) {
      await route.fulfill({
        json: { available: true, modelInstalled: true, phase: 'ready', runtime: 'e2e-mock', model: 'e2e-mock' },
      })
    } else if (pathname.endsWith('/generation-jobs')) {
      await route.fulfill({ status: 404, json: { error: 'no job route' } })
    } else if (pathname.endsWith('/generate')) {
      const body = route.request().postDataJSON() as { assets: Array<{ id: string }> }
      await route.fulfill({
        json: {
          ...MOCK_STORY,
          sections: body.assets.map((asset, index) => ({
            id: `section-${index + 1}`,
            assetId: asset.id,
            caption: `Photo ${index + 1}: ${['the harbour', 'the market', 'the evening'][index] ?? 'another view'}`,
            body: `What happened in photo ${index + 1}.`,
          })),
          diagnostics: { backend: 'e2e-mock', model: 'e2e-mock', reason: 'Written by the browser test.' },
        },
      })
    } else {
      await route.fulfill({ status: 404, json: { error: 'not mocked' } })
    }
  })
}

export const test = base.extend<{ problems: string[] }>({
  // Collects what the page complains about; the test fails at the end if it complained.
  problems: [
    async ({ page, context }, provide) => {
      const problems: string[] = []
      page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
      // A failed request is reported with its address (the console's own line for it has none), so the console line is skipped.
      page.on('response', (response) => {
        if (response.status() >= 400 && !new URL(response.url()).pathname.startsWith('/api/')) problems.push(`${response.status()} for ${response.url()}`)
      })
      page.on('console', (message) => {
        if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) {
          problems.push(`console error: ${message.text()}`)
        }
      })
      await mockWritingApi(context)
      await provide(problems)
      expect(problems, 'the page raised errors').toEqual([])
    },
    { auto: true },
  ],
})

export { expect }

/** Opens the app at its address and waits until the library has loaded (the empty library says so in its lead line). */
export async function openApp(page: Page): Promise<void> {
  await page.goto('/')
  await expect(page.getByRole('main')).toBeVisible()
  await expect(page.getByText('Opening your library…')).toHaveCount(0)
}

export type NewMemoir = {
  notes?: string
  ownWords?: string
  /** The date of the day, as YYYY-MM-DD. Leave out to take the default. */
  day?: string
}

/** From the Library: New memoir, three photos, the details, Write my story. Ends on the Reader of the new memoir. */
export async function writeMemoir(page: Page, memoir: NewMemoir = {}): Promise<void> {
  await page.getByRole('button', { name: /New\s*memoir/ }).first().click()
  await page.getByLabel('Choose photos').setInputFiles(samplePhotos())
  await expect(page.getByText('3 of 10, in story order')).toBeVisible()
  if (memoir.day) await page.getByLabel('Date').fill(memoir.day)
  if (memoir.notes) await page.getByLabel("Anything the photos don't show?").fill(memoir.notes)
  if (memoir.ownWords) await page.getByLabel('In your own words').fill(memoir.ownWords)
  await page.getByRole('button', { name: 'Write my story' }).click()
  await expect(page.getByRole('heading', { level: 1, name: MOCK_STORY.title })).toBeVisible()
}

/** Pretends the browser reports this much room (bytes) through `navigator.storage.estimate()`. Call before opening the app. */
export async function mockStorageEstimate(page: Page, usage: number, quota: number): Promise<void> {
  await page.addInitScript(([used, total]) => {
    Object.defineProperty(navigator.storage, 'estimate', {
      configurable: true,
      value: () => Promise.resolve({ usage: used, quota: total }),
    })
  }, [usage, quota] as const)
}

/** Presses Save on the Reader and waits until the memoir says it is saved. */
export async function saveOpenMemoir(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()
}

/** A second browser profile with nothing in it (it shares no storage with the test's own page), answering the writing API as well. */
export async function freshProfile(browser: Browser, baseURL: string | undefined): Promise<Page> {
  const context = await browser.newContext({ baseURL, acceptDownloads: true, locale: 'en-GB', timezoneId: 'UTC' })
  await mockWritingApi(context)
  return context.newPage()
}

/** The button that opens a memoir in the Library list. It is named by what the row shows: the date, the voice, the title and the summary. */
export function openButtonFor(page: Page, title: string) {
  return page.locator('.diary-open', { hasText: title })
}
