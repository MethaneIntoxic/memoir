import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { chromium, devices, type BrowserContext, type Page } from '@playwright/test'
import { createLibraryBackup, readLibraryBackup } from '../../src/memoir/library-backup.ts'
import type { Memoir } from '../../src/memoir/types.ts'
import { expect, FIXED_NOW, openApp, prepareContext, test as base, watchPage } from '../support/app.ts'
import { makePng } from '../support/png.ts'
import { buildDir, type BuildName } from './builds.ts'

export { expect }

/** The day the old builds wrote the library: well before the 14 days of the per-device gate (docs/19 3.8). */
export const BEFORE = new Date('2026-04-01T12:00:00Z')
export const NOW = FIXED_NOW
export const SEAL_DAY = '2027-01-01'
const SEEDED = 30

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json',
}

/**
 * One browser profile and one origin, for the whole of a scenario. `serve` changes which build the origin answers with;
 * a tab that is already open keeps running the build it loaded, which is what a stale tab is.
 */
export class Rig {
  private build: BuildName = 'a'
  private server!: Server
  private browser: BrowserContext | null = null
  private origin = ''
  private now = NOW
  private onStall: (() => void) | null = null
  readonly problems: string[] = []
  private readonly profile: string

  constructor(profile: string) {
    this.profile = profile
  }

  async start(): Promise<void> {
    this.server = createServer((request, response) => {
      const pathname = decodeURIComponent((request.url ?? '/').split('?')[0])
      // A page of the origin that runs no build: the databases can be looked at without anything touching them.
      if (pathname === '/__blank') {
        response.writeHead(200, { 'content-type': TYPES['.html'] })
        response.end('<!doctype html><title>blank</title>')
        return
      }
      // Never answered: the page's synchronous request holds it still, in the middle of what it was doing.
      if (pathname === '/__stall') {
        this.onStall?.()
        return
      }
      const root = buildDir(this.build)
      const file = path.join(root, pathname === '/' ? 'index.html' : pathname)
      if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' })
      response.end(readFileSync(file))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    await this.launch()
  }

  private async launch(): Promise<void> {
    this.browser = await chromium.launchPersistentContext(this.profile, {
      ...devices['Desktop Chrome'],
      executablePath: process.env.MEMOIR_E2E_CHROMIUM || undefined,
      baseURL: this.origin,
      acceptDownloads: true,
      reducedMotion: 'reduce',
      locale: 'en-GB',
      timezoneId: 'UTC',
      viewport: { width: 1280, height: 900 },
    })
    await prepareContext(this.browser, this.problems)
    await this.browser.clock.setFixedTime(this.now)
  }

  get context(): BrowserContext {
    if (!this.browser) throw new Error('rehearsal: the browser is not running')
    return this.browser
  }

  serve(build: BuildName): void {
    this.build = build
  }

  async at(now: Date): Promise<void> {
    this.now = now
    await this.context.clock.setFixedTime(now)
  }

  /** A new tab on `build`. Questions the app asks with `confirm` are answered yes. */
  async open(build: BuildName): Promise<Page> {
    this.serve(build)
    const page = await this.context.newPage()
    watchPage(page, this.problems, [])
    page.on('dialog', (dialog) => void dialog.accept())
    await openApp(page)
    return page
  }

  /** Looks at both databases from a tab that runs no build. */
  async inspect(): Promise<Stored> {
    const page = await this.context.newPage()
    await page.goto('/__blank')
    const stored = await page.evaluate(readDatabases)
    await page.close()
    return stored
  }

  /**
   * Opens `build` and kills the whole browser, with no warning to it, when the page is about to make the `nth` write that
   * `match` picks. Then starts the browser again on the same profile.
   */
  async killDuring(build: BuildName, match: KillPoint): Promise<void> {
    const stalled = new Promise<void>((resolve) => {
      this.onStall = resolve
    })
    await this.context.addInitScript(stallAtWrite, match)
    this.serve(build)
    const page = await this.context.newPage()
    await page.goto('/')
    await stalled
    // Only the processes of this profile: the browser this rig started.
    execFileSync('pkill', ['-KILL', '-f', '--', `--user-data-dir=${this.profile}( |$)`])
    await this.context.close().catch(() => undefined)
    this.onStall = null
    await this.launch()
  }

  async stop(): Promise<void> {
    await this.browser?.close()
    this.server.closeAllConnections()
    await new Promise((resolve) => this.server.close(resolve))
  }
}

export const test = base.extend<{ rig: Rig }>({
  rig: async ({ browserName }, provide, testInfo) => {
    const rig = new Rig(testInfo.outputPath(`profile-${browserName}`))
    await rig.start()
    await provide(rig)
    await rig.stop()
    expect(rig.problems, 'the pages raised errors').toEqual([])
  },
})

export type KillPoint = { database: string; store: string; nth: number; key?: string; authoritative?: boolean }

function stallAtWrite(point: KillPoint): void {
  let seen = 0
  for (const method of ['put', 'add'] as const) {
    const original = IDBObjectStore.prototype[method]
    IDBObjectStore.prototype[method] = function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (this.transaction.db.name === point.database && this.name === point.store
        && (point.key === undefined || key === point.key)
        && (point.authoritative === undefined || (value as { authoritative?: unknown }).authoritative === point.authoritative)) {
        seen += 1
        if (seen === point.nth) {
          const request = new XMLHttpRequest()
          request.open('GET', '/__stall', false)
          request.send()
        }
      }
      return key === undefined ? original.call(this, value) : original.call(this, value, key)
    }
  }
}

export type Stored = {
  databases: string[]
  /** Every key of `memoir.client` and its value, as JSON. */
  client: Record<string, string>
  /** `memoir.library`: the number of records in each store, and `meta.library`. Null when there is no such database. */
  library: { counts: Record<string, number>; meta: { authoritative?: boolean } | null } | null
}

async function readDatabases(): Promise<Stored> {
  const request = <T,>(work: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
    work.onsuccess = () => resolve(work.result)
    work.onerror = () => reject(work.error)
  })
  const databases = (await indexedDB.databases()).map((entry) => entry.name ?? '').sort()
  const client: Stored['client'] = {}
  if (databases.includes('memoir.client')) {
    const db = await request(indexedDB.open('memoir.client'))
    const store = db.transaction('archive').objectStore('archive')
    const [keys, values] = await Promise.all([request(store.getAllKeys()), request(store.getAll())])
    keys.forEach((key, index) => { client[String(key)] = JSON.stringify(values[index]) })
    db.close()
  }
  let library: Stored['library'] = null
  if (databases.includes('memoir.library')) {
    const db = await request(indexedDB.open('memoir.library'))
    const names = [...db.objectStoreNames]
    const tx = db.transaction(names)
    const counts = await Promise.all(names.map((name) => request(tx.objectStore(name).count())))
    const meta = (await request(tx.objectStore('meta').get('library'))) as { authoritative?: boolean } | undefined
    library = { counts: Object.fromEntries(names.map((name, index) => [name, counts[index]])), meta: meta ?? null }
    db.close()
  }
  return { databases, client, library }
}

/** The old live record, parsed. */
export function liveRecord(stored: Stored): { memoirs: Array<{ id: string }>; v4?: unknown; w?: string } | null {
  const raw = stored.client['memoir.archive']
  return raw === undefined ? null : JSON.parse(raw) as { memoirs: Array<{ id: string }> }
}

/** Waits until Release B has made the library the person's copy and left the sentinel in the old place. */
export async function waitForMigration(rig: Rig): Promise<Stored> {
  let stored!: Stored
  await expect.poll(async () => {
    stored = await rig.inspect()
    return stored.library?.meta?.authoritative === true && liveRecord(stored)?.v4 !== undefined
  }, { timeout: 30_000 }).toBe(true)
  return stored
}

// ---------------------------------------------------------------------------------------------------
// The library the old builds wrote

const colour = (n: number): [number, number, number] => [(n * 67) % 180, (n * 101) % 180, (n * 37) % 180]

export const titleOf = (n: number) => `Seeded day ${String(n).padStart(2, '0')}`

function seededMemoir(n: number): Memoir {
  const day = `2026-${n <= 28 ? '02' : '03'}-${String(n <= 28 ? n : n - 28).padStart(2, '0')}`
  const assets = [1, 2].map((photo) => ({
    id: `seed-${n}-photo-${photo}`,
    name: `day-${n}-${photo}.png`,
    dataUrl: `data:image/png;base64,${makePng(colour(n * 3 + photo), 48, 32).toString('base64')}`,
    width: 48,
    height: 32,
    takenAt: day,
  }))
  return {
    id: `seed-${n}`,
    createdAt: `${day}T10:00:00.000Z`,
    updatedAt: `${day}T11:00:00.000Z`,
    dayDate: day,
    ...(n % 3 === 0 ? { feeling: 'good' as const, people: ['Maya', `Friend ${n}`], places: ['Lisbon'] } : {}),
    ...(n % 4 === 0 ? { ownWords: `In my own words, day ${n}.` } : {}),
    title: titleOf(n),
    summary: `What happened on day ${n}.`,
    quote: `A line from day ${n}.`,
    tone: 'romantic' as const,
    theme: 'soft-archive' as const,
    notes: `Note ${n}`,
    musicCue: '',
    assets,
    sections: assets.map((asset, index) => ({ id: `seed-${n}-section-${index + 1}`, assetId: asset.id, caption: `Caption ${index + 1}`, body: `Body ${n}.${index + 1}` })),
    diagnostics: {
      backend: 'ollama', model: 'e2e-mock', reason: 'live-model', stage: 'finalize',
      generatedAt: `${day}T10:00:00.000Z`, available: true, modelInstalled: true, assetCount: 2,
    },
  }
}

export async function toSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Settings' }).click()
}

export async function toLibrary(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Library', exact: true }).first().click()
}

/** The button that opens a memoir in the Library, in this build and in the old ones. */
export function row(page: Page, title: string) {
  return page.locator('.diary-open', { hasText: title })
}

/** The Library's own rows: an empty Library still shows its example, which is not a memoir of the person's. */
export function memoirRows(page: Page) {
  return page.locator('.diary-open', { hasNotText: 'Midnight Ferry & Rainy Ramen' })
}

/**
 * A library of 30 memoirs with photos, written by the feature batch build before this release: restored from a backup
 * file through its own Settings, and the first one sealed through its own Reader (unless `seal` is false).
 */
export async function seedLibrary(rig: Rig, { seal = true } = {}): Promise<void> {
  await rig.at(BEFORE)
  const page = await rig.open('batch')
  const backup = await createLibraryBackup(Array.from({ length: SEEDED }, (_, index) => seededMemoir(index + 1)), BEFORE)
  await toSettings(page)
  await page.locator('input[type=file][accept*="memoir-library"]').setInputFiles({
    name: 'seed.memoir-library', mimeType: 'application/zip', buffer: Buffer.from(await backup.blob.arrayBuffer()),
  })
  await expect.poll(async () => liveRecord(await rig.inspect())?.memoirs.length).toBe(SEEDED)
  if (seal) {
    await toLibrary(page)
    await row(page, titleOf(1)).click()
    await page.getByRole('button', { name: 'Seal until a date' }).click()
    await page.getByLabel('Open on').fill(SEAL_DAY)
    await page.getByRole('button', { name: 'Seal', exact: true }).click()
    await expect(page.getByRole('heading', { level: 1, name: /Sealed until/ })).toBeVisible()
  }
  await page.close()
  await rig.at(NOW)
}

/** Everything the library holds, as this build's own backup gives it: every field and every photo, the sealed one too. */
export async function libraryOf(page: Page): Promise<Memoir[]> {
  await toSettings(page)
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Back up library' }).click()
  const file = await (await downloading).path()
  const read = await readLibraryBackup(new Blob([readFileSync(file)]))
  if (!read.ok) throw new Error(read.error)
  await toLibrary(page)
  return [...read.memoirs].sort((a, b) => a.id.localeCompare(b.id))
}

export async function deleteAll(page: Page): Promise<void> {
  await toSettings(page)
  await page.getByRole('button', { name: 'Delete all memoirs' }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete all' }).click()
  await expect(page.getByText('All memoirs deleted').first()).toBeVisible()
  await expect(memoirRows(page)).toHaveCount(0)
}

/** Opens a memoir, changes its title in the editor and saves. */
export async function retitle(page: Page, from: string, to: string): Promise<void> {
  await toLibrary(page)
  await row(page, from).click()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await page.getByLabel('Title').fill(to)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText('All changes saved')).toBeVisible()
  await page.getByRole('button', { name: 'Done' }).click()
  await toLibrary(page)
  await expect(row(page, to)).toBeVisible()
}
