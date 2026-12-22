#!/usr/bin/env node
// Runs the hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) in a headless browser and saves what it prints.
// It is not part of `npm test`: it needs a built app and a browser, and it takes minutes.
//
//   cd app && npm run build
//   node scripts/storage-check.mjs                       # 50 memoirs, sizes up to 128 MiB
//   node scripts/storage-check.mjs --memoirs 100 --heavy # a larger library, and the 160 MiB step
//   node scripts/storage-check.mjs --quota 300           # force the origin's quota to 300 MiB (DevTools protocol, Chromium only)
//   node scripts/storage-check.mjs --browser firefox     # chromium (default), firefox or webkit, if Playwright has them installed
//   node scripts/storage-check.mjs --playwright-launch   # let Playwright start Chromium itself (see the note below)
//   node scripts/storage-check.mjs --only migration     # one check: quick, migration, library or wall (the process memory peak is then that check's)
//   node scripts/storage-check.mjs --out result.txt      # where to save the text (default: storage-check-<browser>.txt)
//   node scripts/storage-check.mjs --dist ../somewhere   # another build (default: app/dist)
//
// Chromium is started as a plain `chrome --headless=new --user-data-dir=...` and driven over the DevTools protocol, not launched by
// Playwright. The reason is only empirical: in these runs a Chromium that Playwright launched saved a 160 MiB string, and the same
// binary started by hand refused 128 MiB (as tools/storage-measure/measure.mjs found). It is not known which of the two is the
// setting of a person's own Chrome profile, so this script does not say; the error text of a refused value (`max=...`) is the limit the
// browser itself names. Use --playwright-launch to compare.
//
// Playwright is not a dependency of the app: it is found the way `require('playwright')` finds it (a global install or NODE_PATH).
// Nothing is installed by this script. It serves the build on 127.0.0.1, opens `#storage-check` in a fresh profile (a persistent one,
// so the quota is a normal profile's and not a private window's), clicks "Run everything", and waits for the page to say it is done.

import { spawn } from 'node:child_process'
import { createServer, get } from 'node:http'
import { createRequire } from 'node:module'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 ? args[at + 1] : fallback
}
const browserName = String(flag('browser', 'chromium'))
const memoirs = Number(flag('memoirs', 50))
const heavy = args.includes('--heavy')
const only = flag('only', null)
const BUTTONS = { quick: 'Run quick checks', migration: 'Run migration and backup', library: 'Run library measurement', wall: 'Run size probe' }
if (only !== null && !BUTTONS[only]) {
  console.error(`--only takes one of ${Object.keys(BUTTONS).join(', ')}`)
  process.exit(2)
}
const quotaMiB = flag('quota', null)
const dist = path.resolve(String(flag('dist', path.join(here, '..', 'dist'))))
const out = path.resolve(String(flag('out', `storage-check-${browserName}${quotaMiB ? `-quota${quotaMiB}` : ''}.txt`)))
const timeoutMs = Number(flag('timeout-minutes', 30)) * 60_000

let playwright
try {
  playwright = createRequire(import.meta.url)('playwright')
} catch {
  console.error('Playwright was not found. Install it globally or set NODE_PATH; this script does not install anything.')
  process.exit(2)
}
const browserType = playwright[browserName]
if (!browserType) {
  console.error(`Unknown browser "${browserName}". Use chromium, firefox or webkit.`)
  process.exit(2)
}
try {
  statSync(path.join(dist, 'index.html'))
} catch {
  console.error(`No build in ${dist}. Run "npm run build" in app/ first.`)
  process.exit(2)
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' }
const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1')
  let file = path.join(dist, decodeURIComponent(url.pathname))
  if (!file.startsWith(dist)) { response.statusCode = 403; response.end(); return }
  try {
    if (statSync(file).isDirectory()) file = path.join(file, 'index.html')
    response.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream')
    response.end(readFileSync(file))
  } catch {
    response.statusCode = 404
    response.end('not found')
  }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const profile = mkdtempSync(path.join(tmpdir(), 'memoir-storage-check-'))
let context
let chrome = null
let cdpBrowser = null
const started = Date.now()

/** Did the forced quota show in what the page read? In the headless Chromium 158 tried so far, the override is accepted and changes nothing. */
function quotaNote(text, wantMiB) {
  const seen = /storage\.estimate\(\): usage [\d.]+ MB, quota ([\d.]+) MB/.exec(text)
  if (!seen) return '# forced quota: the page printed no quota, so it cannot be said whether it took effect'
  const gotMiB = Number(seen[1])
  return Math.abs(gotMiB - wantMiB) / wantMiB < 0.05
    ? `# forced quota took effect: the page read ${gotMiB} MB`
    : `# WARNING: the forced quota did NOT take effect: the page read ${gotMiB} MB, not ${wantMiB} MiB (Storage.overrideQuotaForOrigin was accepted but ignored; use a headed Chrome and DevTools "Simulate custom storage quota")`
}

/**
 * Linux only: the resident memory of the processes started with this profile, sampled every 200 ms. `renderer` is the largest renderer
 * process (the one that holds the page, since it is the only tab with a page that does work), `total` is every process of the browser
 * summed (the browser process, the GPU and network helpers and any other renderer count in it, so it is the larger and the less specific
 * figure). Each is given as the value now, the value when the sampler started and the highest seen.
 */
function startRssSampler(profileDir) {
  const peak = { renderer: 0, total: 0 }
  const now = () => {
    let total = 0
    let renderer = 0
    try {
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue
        try {
          const cmdline = readFileSync(`/proc/${entry}/cmdline`, 'utf8')
          if (!cmdline.includes(`--user-data-dir=${profileDir}`)) continue
          const rss = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${entry}/status`, 'utf8'))
          if (!rss) continue
          const bytes = Number(rss[1]) * 1024
          total += bytes
          if (cmdline.includes('--type=renderer')) renderer = Math.max(renderer, bytes)
        } catch { /* the process ended */ }
      }
    } catch { /* no /proc here */ }
    return { renderer, total }
  }
  const before = now()
  peak.renderer = before.renderer
  peak.total = before.total
  const take = () => {
    const sample = now()
    peak.renderer = Math.max(peak.renderer, sample.renderer)
    peak.total = Math.max(peak.total, sample.total)
  }
  const timer = setInterval(take, 200)
  return { stop() { clearInterval(timer); take(); return { before, peak } } }
}

const freePort = () => new Promise((resolve) => {
  const probe = createServer()
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)) })
})
const waitForDevTools = async (port) => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const ready = await new Promise((resolve) => {
      get(`http://127.0.0.1:${port}/json/version`, (response) => { response.resume(); resolve(response.statusCode === 200) }).on('error', () => resolve(false))
    })
    if (ready) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('Chromium did not start')
}

try {
  if (browserName === 'chromium' && !args.includes('--playwright-launch')) {
    const port = await freePort()
    chrome = spawn(String(flag('chrome', browserType.executablePath())), [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--enable-precise-memory-info', '--js-flags=--max-old-space-size=8192 --expose-gc', 'about:blank',
    ], { stdio: 'ignore' })
    await waitForDevTools(port)
    cdpBrowser = await browserType.connectOverCDP(`http://127.0.0.1:${port}`)
    context = cdpBrowser.contexts()[0]
  } else {
    context = await browserType.launchPersistentContext(profile, {
      headless: true,
      ...(browserName === 'chromium' ? { args: ['--enable-precise-memory-info', '--js-flags=--max-old-space-size=8192 --expose-gc'] } : {}),
    })
  }
  const page = context.pages()[0] ?? (await context.newPage())
  page.on('pageerror', (error) => console.error(`page error: ${error.message}`))
  await page.goto(`${origin}/#storage-check`)
  if (quotaMiB !== null) {
    // The override belongs to the DevTools session that set it and to an origin that has a page open, so it is set after the first load
    // and the page is loaded again (the page reads the quota when it runs, and the first load has cleaned nothing up yet).
    if (browserName !== 'chromium') throw new Error('--quota needs Chromium (Storage.overrideQuotaForOrigin)')
    const client = await context.newCDPSession(page)
    await client.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: Number(quotaMiB) * 1024 * 1024 })
    console.error(`quota for ${origin} forced to ${quotaMiB} MiB`)
    await page.reload()
  }
  await page.waitForSelector('main.storage-check[data-state="ready"]', { timeout: 60_000 })
  await page.locator('select').selectOption(String(memoirs)).catch(async () => {
    // A size that is not in the list (a test run): add it as an option.
    await page.evaluate((n) => {
      const select = document.querySelector('select')
      const option = document.createElement('option')
      option.value = String(n)
      option.textContent = String(n)
      select?.appendChild(option)
    }, memoirs)
    await page.locator('select').selectOption(String(memoirs))
  })
  if (heavy) await page.locator('input[type=checkbox]').check()
  const sampler = startRssSampler(profile)
  await page.getByRole('button', { name: only ? BUTTONS[only] : 'Run everything' }).click()
  await page.waitForSelector('main.storage-check[data-state="busy"]', { timeout: 10_000 })
  await page.waitForSelector('main.storage-check[data-state="ready"]', { timeout: timeoutMs })
  const rss = sampler.stop()
  // What the origin's usage reads when the page says it is done and 5 s later: scratch data is deleted by then, so it should be near 0.
  const usageNow = () => page.evaluate(async () => Math.round(((await navigator.storage.estimate()).usage ?? 0) / 1048576 * 10) / 10).catch(() => null)
  const usageAtEnd = await usageNow()
  await page.waitForTimeout(5000)
  const usageLater = await usageNow()
  const text = await page.locator('textarea[aria-label="Results"]').inputValue()
  const header = [
    `# storage-check run, ${new Date().toISOString()}`,
    `# browser ${browserName} ${(cdpBrowser ?? context.browser())?.version() ?? ''}, ${memoirs} memoirs${heavy ? ', 160 MiB step on' : ''}${quotaMiB ? `, quota forced to ${quotaMiB} MiB` : ''}`,
    `# took ${Math.round((Date.now() - started) / 1000)} s${only ? `, only the ${only} check` : ''}`,
    ...(quotaMiB !== null ? [quotaNote(text, Number(quotaMiB))] : []),
    ...(rss.peak.renderer ? [`# the page's renderer process (resident set, sampled every 200 ms, Linux): ${(rss.before.renderer / 1048576).toFixed(0)} MB before the run, highest ${(rss.peak.renderer / 1048576).toFixed(0)} MB`] : []),
    ...(rss.peak.total ? [`# all the browser's processes together (resident set, same samples): ${(rss.before.total / 1048576).toFixed(0)} MB before the run, highest ${(rss.peak.total / 1048576).toFixed(0)} MB`] : []),
    ...(usageAtEnd !== null ? [`# storage usage when the run ended: ${usageAtEnd} MB, 5 s later: ${usageLater} MB (all scratch databases were deleted)`] : []),
    '',
  ]
  writeFileSync(out, `${header.join('\n')}${text}\n`)
  console.log(`${header.join('\n')}${text}`)
  console.error(`saved to ${out}`)
} catch (error) {
  console.error(`the run did not finish: ${error?.message ?? error}`)
  process.exitCode = 1
} finally {
  await cdpBrowser?.close().catch(() => {})
  await context?.close().catch(() => {})
  chrome?.kill('SIGKILL')
  server.close()
  rmSync(profile, { recursive: true, force: true })
}
