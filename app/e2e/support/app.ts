import { expect, test as base, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { samplePhotos } from './png.ts'

/*
 * What every browser test shares: a fresh profile per test (Playwright's default), the writing API answered by the test itself
 * (no model, no network), a clock that stands still at one fixed day, and a check at the end that the page raised no errors of its own.
 */

/** The story the mocked writing API returns, for as many photos as were sent. */
export const MOCK_STORY = {
  title: 'A day by the water',
  summary: 'We walked the harbour and ate by the market.',
  quote: 'Nobody checked the time.',
}

/** The one host the tests may talk to: the built app's own server. A request to any other host would leave the machine. */
const LOCAL_HOST = '127.0.0.1'

/** The day the browser believes it is, in every test: noon UTC, so a run that crosses midnight cannot change what "today" means. */
export const FIXED_NOW = new Date('2026-05-14T12:00:00Z')

/** An error response a test expects from the mocked API, and so does not count as a problem. */
export type ExpectedFailure = { path: RegExp; status: number }

/** The job route is deliberately missing from the mock, so the app falls back to the one-shot route; its 404 is part of that setup. */
const MOCK_FAILURES: ExpectedFailure[] = [{ path: /\/generation-jobs$/, status: 404 }]

function isLocal(url: URL): boolean {
  // A blob: or data: address is something the page made itself. (WebKit passes these through the routes; the others do not.)
  return url.protocol === 'blob:' || url.protocol === 'data:' || url.hostname === LOCAL_HOST
}

function isExpected(expected: readonly ExpectedFailure[], url: URL, status: number): boolean {
  return [...MOCK_FAILURES, ...expected].some((failure) => failure.status === status && failure.path.test(url.pathname))
}

/**
 * Answers `/api/*` the way a working local server would: healthy, no job route (so the one-shot route is used), one story. An address the
 * mock does not know is answered with 404 and reported as a problem, so a new call the app starts to make cannot go unnoticed.
 */
async function mockWritingApi(context: BrowserContext, problems: string[]): Promise<void> {
  await context.route(
    (url) => isLocal(url) && url.pathname.startsWith('/api/'),
    async (route) => {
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
        problems.push(`the page called ${route.request().method()} ${pathname}, which the test's mock does not know`)
        await route.fulfill({ status: 404, json: { error: 'not mocked' } })
      }
    },
  )
}

/** Stops anything leaving the machine: a request to any other host is refused and reported. */
async function blockOutsideWorld(context: BrowserContext, problems: string[]): Promise<void> {
  await context.route(
    (url) => !isLocal(url),
    async (route) => {
      problems.push(`a request left the machine: ${route.request().method()} ${route.request().url()}`)
      await route.abort()
    },
  )
}

/** Everything a context needs before its first page: nothing leaves the machine, the API is mocked, the clock stands still. */
export async function prepareContext(context: BrowserContext, problems: string[]): Promise<void> {
  await blockOutsideWorld(context, problems)
  await mockWritingApi(context, problems)
  await context.clock.setFixedTime(FIXED_NOW)
}

/** Writes down everything a page complains about. The console's line for a failed request is let through only for an expected failure. */
export function watchPage(page: Page, problems: string[], expected: readonly ExpectedFailure[]): void {
  page.on('pageerror', (error) => problems.push(`page error: ${error.message}`))
  page.on('response', (response) => {
    const url = new URL(response.url())
    if (response.status() >= 400 && !isExpected(expected, url, response.status())) problems.push(`${response.status()} for ${response.url()}`)
  })
  page.on('requestfailed', (request) => {
    // A file the page made and was still reading when the screen (or the test) closed. A missing one fails with another error.
    if (request.url().startsWith('blob:') && request.failure()?.errorText === 'net::ERR_ABORTED') return
    // A request to another host was already reported where it was refused.
    if (isLocal(new URL(request.url()))) {
      problems.push(`request failed: ${request.method()} ${request.url()} (${request.failure()?.errorText ?? 'unknown'})`)
    }
  })
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const status = /^Failed to load resource: the server responded with a status of (\d+)/.exec(message.text())
    if (status && isExpected(expected, new URL(message.location().url || `http://${LOCAL_HOST}/`), Number(status[1]))) return
    problems.push(`console error: ${message.text()}`)
  })
}

type Fixtures = {
  /** Error responses this test expects from the mocked API, besides the setup's own. Set with `test.use({ expectedFailures: [...] })`. */
  expectedFailures: ExpectedFailure[]
  problems: string[]
  /** Opens a second browser profile with nothing in it (it shares no storage with the test's page), set up and watched like the first. */
  newProfile: () => Promise<Page>
}

export const test = base.extend<Fixtures>({
  expectedFailures: [[], { option: true }],
  // Collects what the pages complain about; the test fails at the end if one did.
  problems: [
    async ({ page, context, expectedFailures }, provide) => {
      const problems: string[] = []
      await prepareContext(context, problems)
      watchPage(page, problems, expectedFailures)
      await provide(problems)
      expect(problems, 'the page raised errors').toEqual([])
    },
    { auto: true },
  ],
  newProfile: async ({ browser, baseURL, problems, expectedFailures }, provide) => {
    const contexts: BrowserContext[] = []
    await provide(async () => {
      const context = await openContext(browser, baseURL, problems)
      contexts.push(context)
      const page = await context.newPage()
      watchPage(page, problems, expectedFailures)
      return page
    })
    await Promise.all(contexts.map((context) => context.close()))
  },
})

async function openContext(browser: Browser, baseURL: string | undefined, problems: string[]): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL, acceptDownloads: true, locale: 'en-GB', timezoneId: 'UTC' })
  await prepareContext(context, problems)
  return context
}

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
    // On the prototype: WebKit can hand out a new `navigator.storage` object later.
    Object.defineProperty(StorageManager.prototype, 'estimate', {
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

/** The button that opens a memoir in the Library list. It is named by what the row shows: the date, the voice, the title and the summary. */
export function openButtonFor(page: Page, title: string) {
  return page.locator('.diary-open', { hasText: title })
}

export type FullMemoir = NewMemoir & {
  /** The button's name in the Reader: Great, Good, Okay, Low or Rough. */
  feeling?: string
  people?: string[]
  places?: string[]
}

/**
 * A saved memoir with every field the outputs show: a note, own words, a feeling, people and places. Ends on the Reader, saved.
 * Own words default to a short line, the feeling to Good, the people to Maya and Sam, the places to Lisbon.
 */
export async function seedFullMemoir(page: Page, memoir: FullMemoir = {}): Promise<void> {
  const { feeling = 'Good', people = ['Maya', 'Sam'], places = ['Lisbon'], ...rest } = memoir
  await writeMemoir(page, { notes: 'Rained in the afternoon.', ownWords: 'The smell of the market.', ...rest })
  await page.getByRole('button', { name: feeling, exact: true }).click()
  await saveOpenMemoir(page)
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  for (const [label, names] of [['People', people], ['Places', places]] as const) {
    for (const name of names) {
      await page.getByLabel(label, { exact: true }).fill(name)
      await page.getByLabel(label, { exact: true }).press('Enter')
    }
  }
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await expect(page.getByRole('button', { name: 'Saved', exact: true })).toBeVisible()
}
