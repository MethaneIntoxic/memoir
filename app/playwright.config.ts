import { defineConfig, devices } from '@playwright/test'

// Browser tests of the built web app (docs/20-browser-tests.md). They run against `dist`, served by e2e/support/serve.mjs, in
// Chromium. `npm run e2e` builds first; `npm run e2e:run` uses the `dist` that is already there.
//
// Chromium comes from Playwright's own browser folder. Where that folder has none (a machine that only has a Chromium binary), set
// MEMOIR_E2E_CHROMIUM to the path of the binary.
const port = Number(process.env.MEMOIR_E2E_PORT ?? 4179)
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
    ...devices['Desktop Chrome'],
    baseURL: `http://127.0.0.1:${port}`,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    // The app's own animations are short; a still page is also what the contrast check needs.
    reducedMotion: 'reduce',
    locale: 'en-GB',
    timezoneId: 'UTC',
    viewport: { width: 1280, height: 900 },
    launchOptions: executablePath ? { executablePath } : {},
  },
  projects: [{ name: 'chromium' }],
  webServer: {
    command: `node e2e/support/serve.mjs ${port}`,
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 20_000,
  },
})
