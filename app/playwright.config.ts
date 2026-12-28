import { defineConfig, devices } from '@playwright/test'

// Browser tests of the built web app (docs/20-browser-tests.md). They run against `dist`, served by e2e/support/serve.mjs, in
// Chromium. `npm run e2e` builds first; `npm run e2e:run` uses the `dist` that is already there.
//
// MEMOIR_E2E_BROWSERS picks the engines, as a list ("firefox,webkit"); without it the tests run in Chromium. CI runs all three.
//
// Chromium comes from Playwright's own browser folder. Where that folder has none (a machine that only has a Chromium binary), set
// MEMOIR_E2E_CHROMIUM to the path of the binary.
const port = Number(process.env.MEMOIR_E2E_PORT ?? 4179)
const engines = {
  chromium: devices['Desktop Chrome'],
  firefox: devices['Desktop Firefox'],
  webkit: devices['Desktop Safari'],
}
const wanted = (process.env.MEMOIR_E2E_BROWSERS || 'chromium').split(',').map((name) => name.trim())
const unknown = wanted.filter((name) => !(name in engines))
if (unknown.length > 0) throw new Error(`MEMOIR_E2E_BROWSERS: ${unknown.join(', ')} is not one of ${Object.keys(engines).join(', ')}.`)
const executablePath = process.env.MEMOIR_E2E_CHROMIUM || undefined

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  // Every test starts from a fresh browser profile, so the files do not share anything and can run side by side.
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  outputDir: './node_modules/.tmp/e2e-results',
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    // The app's own animations are short; a still page is also what the contrast check needs.
    reducedMotion: 'reduce',
    // The app saves itself for offline use; only offline.spec.ts wants that, so the other tests see the site as served.
    serviceWorkers: 'block',
    locale: 'en-GB',
    timezoneId: 'UTC',
  },
  projects: wanted.map((name) => ({
    name,
    use: {
      ...engines[name as keyof typeof engines],
      viewport: { width: 1280, height: 900 },
      // One pixel per CSS pixel in every engine (Desktop Safari's preset has two), so pictures and measurements can be compared.
      deviceScaleFactor: 1,
      // A made-up microphone that needs no answer, for the voice note tests.
      launchOptions: name === 'chromium'
        ? { args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], ...(executablePath ? { executablePath } : {}) }
        : name === 'firefox' ? { firefoxUserPrefs: { 'media.navigator.streams.fake': true, 'media.navigator.permission.disabled': true } } : {},
    },
  })),
  webServer: {
    command: `node e2e/support/serve.mjs ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 20_000,
  },
})
