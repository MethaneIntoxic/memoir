import { defineConfig } from '@playwright/test'

// The release rehearsal of docs/19 5.4: several builds of the app served one after another on one origin to one browser
// profile, with real IndexedDB. `npm run rehearse` runs it; `npm run e2e` does not. It builds what it serves first
// (e2e/rehearsal/builds.ts), into node_modules/.tmp/rehearsal, and needs the git history of the old builds it names.
export default defineConfig({
  testDir: './e2e/rehearsal',
  testMatch: '**/*.rehearsal.ts',
  globalSetup: './e2e/rehearsal/builds.ts',
  fullyParallel: true,
  workers: process.env.CI ? 2 : 3,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 120_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  outputDir: './node_modules/.tmp/rehearsal-results',
  // The builds are swapped under one address; a saved copy of one would get in the way (docs/21-offline.md).
  use: { serviceWorkers: 'block' },
})
