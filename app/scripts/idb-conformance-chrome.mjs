#!/usr/bin/env node
// Runs the IndexedDB conformance cases (src/test-support/idb-conformance-cases.ts) in headless Chromium and
// compares every observation with the in-house fake's (docs/19, 5.1: "Anything the in-house fake does
// differently from Chrome is a bug in the fake"). Needs Playwright with a Chromium build, so it is not part
// of `npm test`:
//
//   node scripts/idb-conformance-chrome.mjs            # compare the fake with Chrome, exit 1 on a difference
//   node scripts/idb-conformance-chrome.mjs --json     # print Chrome's observations
//   node scripts/idb-conformance-chrome.mjs --also-library   # also compare fake-indexeddb with Chrome
//   node scripts/idb-conformance-chrome.mjs --write-golden    # record Chrome's observations in
//                                       src/test-support/idb-conformance.chrome.golden.json, which `npm test` checks the fake against
//
// The cases file has no imports, so its types are stripped and the source is loaded into the page as a module.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const require = createRequire(import.meta.url)
const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const casesFile = path.join(appDir, 'src/test-support/idb-conformance-cases.ts')
const args = process.argv.slice(2)

const { chromium } = require('playwright')
const source = stripTypeScriptTypes(readFileSync(casesFile, 'utf8'))

const origin = 'https://idb-conformance.test'
const { conformanceCases: caseList } = await import(pathToFileURL(casesFile).href)

const browser = await chromium.launch()
const chrome = {}
try {
  // Every case gets a browser context of its own (fresh storage and quota), because Chrome only honours a
  // DevTools quota override that is set before the origin first touches its databases.
  for (const [index, { name }] of caseList.entries()) {
    const context = await browser.newContext()
    try {
      const page = await context.newPage()
      // IndexedDB needs a real origin, and `navigator.locks`, `navigator.storage` and `crypto.subtle` need a
      // secure one, so serve a blank page from a made-up https origin.
      await page.route(`${origin}/`, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>idb</title>' }))
      await page.goto(`${origin}/`)
      const cdp = await context.newCDPSession(page)
      // Storage.overrideQuotaForOrigin caps what the origin may store (no quotaSize removes the cap).
      await page.exposeFunction('overrideQuota', (bytes) =>
        cdp.send('Storage.overrideQuotaForOrigin', bytes === null ? { origin } : { origin, quotaSize: bytes }))
      chrome[name] = await page.evaluate(async ({ code, index }) => {
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
        const { conformanceCases } = await import(url)
        try {
          return JSON.parse(JSON.stringify(await Promise.race([
            conformanceCases[index].run({ indexedDB, IDBKeyRange, navigator, setQuota: (bytes) => window.overrideQuota(bytes) }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 10_000)),
          ])))
        } catch (error) {
          return { thrown: String(error) }
        }
      }, { code: source, index })
    } finally {
      await context.close()
    }
  }
} finally {
  await browser.close()
}

if (args.includes('--json')) console.log(JSON.stringify(chrome, null, 2))
if (args.includes('--write-golden')) {
  const target = path.join(appDir, 'src/test-support/idb-conformance.chrome.golden.json')
  writeFileSync(target, `${JSON.stringify(chrome, null, 2)}\n`)
  console.log(`wrote ${target}`)
}

const { createFakeIdb, createFakeNavigator, installBrowserLikeAsync } = await import(pathToFileURL(path.join(appDir, 'src/test-support/fake-idb.ts')).href)
const { conformanceCases, expectedOfFake } = await import(pathToFileURL(casesFile).href)
installBrowserLikeAsync() // Blob reads settle in a later task as in Chrome; digest() is stricter than Chrome (knownChromeLeniency)
const withTimeout = (promise) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 10_000))])
const observe = async (run, env) => {
  try {
    return JSON.parse(JSON.stringify(await withTimeout(run(env))))
  } catch (error) {
    return { thrown: String(error) }
  }
}

let library = null
if (args.includes('--also-library')) library = await import('fake-indexeddb')

let differences = 0
for (const { name, run } of conformanceCases) {
  const fake = createFakeIdb()
  const ours = await observe(run, {
    indexedDB: fake.indexedDB,
    IDBKeyRange: fake.IDBKeyRange,
    navigator: createFakeNavigator(),
    setQuota: async (bytes) => { fake.quotaBytes = bytes },
  })
  const targets = [['in-house fake', ours]]
  if (library) targets.push(['fake-indexeddb', await observe(run, { indexedDB: new library.IDBFactory(), IDBKeyRange: library.IDBKeyRange, navigator: createFakeNavigator() })])
  for (const [label, observed] of targets) {
    try {
      // The in-house fake is held to Chrome except where it is deliberately stricter (knownChromeLeniency).
      assert.deepEqual(observed, label === 'in-house fake' ? expectedOfFake(name, chrome[name]) : chrome[name])
      console.log(`same      ${label}: ${name}`)
    } catch {
      // Only the in-house fake is held to Chrome. fake-indexeddb is reported for information (see libraryDiffers
      // in fake-idb.conformance.test.ts for the known ones).
      if (label === 'in-house fake') differences += 1
      console.log(`DIFFERENT ${label}: ${name}`)
      const a = observed
      const b = chrome[name]
      if (a && b && typeof a === 'object' && typeof b === 'object') {
        for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
          if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
            console.log(`  ${key}\n    ${label}: ${JSON.stringify(a[key])}\n    chrome:  ${JSON.stringify(b[key])}`)
          }
        }
      }
    }
  }
}
console.log(differences === 0 ? 'No differences from Chrome.' : `${differences} difference(s) from Chrome.`)
process.exit(differences === 0 ? 0 : 1)
