// The service worker (docs/22-offline.md). Not part of the app bundle: the build writes routing.ts and this
// file, with the two constants below, into dist/sw.js. Only the app's own files are ever saved: nothing the
// person made and nothing from /api passes through a cache.
import {
  CACHE_PREFIX, PAGE_TIMEOUT_MS, cachesToDelete, mayStore, newestCache, routeRequest, workerIsGone, type SavedCache,
} from './routing.ts'

declare const CACHE_NAME: string
declare const PRECACHE: readonly string[]

type Waitable = { waitUntil(work: Promise<unknown>): void }
type FetchLike = Waitable & { request: Request; respondWith(response: Promise<Response>): void }
type WorkerScope = {
  registration: { scope: string; installing: unknown; unregister(): Promise<boolean> }
  clients: { matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<unknown[]>; claim(): Promise<void> }
  addEventListener(type: 'install' | 'activate', listener: (event: Waitable) => void): void
  addEventListener(type: 'fetch', listener: (event: FetchLike) => void): void
}

const worker = self as unknown as WorkerScope
const scope = worker.registration.scope
const address = (path: string) => new URL(path, scope).href
const pageKey = address('./')
/** Written after everything else: a cache that has it is complete, and says when it was saved. */
const stampKey = address('__memoir-saved')
const match = { ignoreVary: true }
const LOOK_AGAIN_MS = [300, 1500]

/**
 * Looks in one cache without `caches.open`, which would make the cache again, empty, if it was deleted a moment ago
 * (`leaveIfUnwanted` deletes while the page's files are still being asked for).
 */
const lookIn = (cacheName: string, url: string) => caches.match(url, { ...match, cacheName })

async function ownCaches(): Promise<SavedCache[]> {
  const names = (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX))
  return Promise.all(names.map(async (name) => {
    const stamp = await lookIn(name, stampKey)
    return { name, savedAt: stamp ? Number(await stamp.text()) : null }
  }))
}

/** A saved file, from whichever build's cache holds it. */
async function saved(url: string): Promise<Response | undefined> {
  for (const name of await caches.keys()) {
    if (!name.startsWith(CACHE_PREFIX)) continue
    const found = await lookIn(name, url)
    if (found) return found
  }
  return undefined
}

async function download(path: string): Promise<Response> {
  const response = await fetch(address(path), { cache: 'no-cache' })
  if (!mayStore(path, response, response.headers.get('content-type'))) {
    throw new Error(`Cannot save ${path} for offline use (${response.status})`)
  }
  // A response that came through a redirect may not answer a page load, so keep only what it holds.
  return response.redirected ? new Response(response.body, { headers: response.headers }) : response
}

async function precache(): Promise<void> {
  const cache = await caches.open(CACHE_NAME)
  const wasComplete = Boolean(await cache.match(stampKey, match))
  try {
    await Promise.all(PRECACHE.map(async (path) => {
      // A file under assets/ is named by its content, so a copy an earlier build saved is the same file.
      const copy = path.startsWith('assets/') ? await saved(address(path)) : undefined
      await cache.put(address(path), copy ?? await download(path))
    }))
    const page = await download('./')
    const html = await page.clone().text()
    // A deploy between fetching sw.js and the page would save a page whose files are not here.
    for (const [, path] of html.matchAll(/["'](?:\.\/|\/)(assets\/[^"'?#]+)/g)) {
      if (!PRECACHE.includes(path)) throw new Error(`The page names ${path}, which this build does not have`)
    }
    await cache.put(pageKey, page)
    await cache.put(stampKey, new Response(String(Date.now())))
  } catch (error) {
    if (!wasComplete) await caches.delete(CACHE_NAME)
    throw error
  }
}

async function takeOver(): Promise<void> {
  const windows = await worker.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const state = { windowsOpen: windows.length > 0, installing: Boolean(worker.registration.installing) }
  await Promise.all(cachesToDelete(await ownCaches(), CACHE_NAME, state).map((name) => caches.delete(name)))
  await worker.clients.claim()
}

/** The saved page of the newest build, which may be one that is still waiting to take over. */
async function savedPage(): Promise<Response | undefined> {
  const name = newestCache(await ownCaches())
  return name ? lookIn(name, pageKey) : undefined
}

async function loadPage(request: Request): Promise<Response> {
  const network = fetch(request)
  network.catch(() => undefined)
  const fallback = await savedPage()
  if (!fallback) return network
  let timer: unknown
  try {
    const slow = new Promise<undefined>((resolve) => { timer = setTimeout(resolve, PAGE_TIMEOUT_MS) })
    const response = await Promise.race([network, slow])
    return response && response.status < 500 ? response : fallback
  } catch {
    return fallback
  } finally {
    clearTimeout(timer as number)
  }
}

/**
 * A site rolled back to a build from before this file has no sw.js, and browsers keep the old worker when
 * that happens. So the worker looks for itself, and leaves when the site no longer has one.
 */
async function leaveIfUnwanted(): Promise<void> {
  try {
    const response = await fetch(address('sw.js'), { cache: 'no-store' })
    if (!workerIsGone(response.status, response.headers.get('content-type'))) return
    const names = (await ownCaches()).map(({ name }) => name)
    const remove = () => Promise.all(names.map((name) => caches.delete(name)))
    await remove()
    await worker.registration.unregister()
    // Now and then Chromium shows the deleted cache again, empty, while the page is still loading. What makes it is not known, and
    // after this nothing would remove it, so look again. Only these names: a build deployed since has its own.
    for (const pause of LOOK_AGAIN_MS) {
      await new Promise((resolve) => setTimeout(resolve, pause))
      await remove()
    }
  } catch {
    // No connection: nothing is known, so nothing changes.
  }
}

worker.addEventListener('install', (event) => event.waitUntil(precache()))
worker.addEventListener('activate', (event) => event.waitUntil(takeOver()))
worker.addEventListener('fetch', (event) => {
  const { request } = event
  const route = routeRequest(request, scope, PRECACHE)
  if (route === 'bypass') return
  if (route === 'page') {
    const response = loadPage(request)
    event.respondWith(response)
    event.waitUntil(response.then(leaveIfUnwanted, () => undefined))
  } else if (route === 'asset') {
    event.respondWith(saved(request.url).then((found) => found ?? fetch(request)))
  } else {
    event.respondWith(fetch(request).catch(async (error: unknown) => {
      const found = await saved(request.url)
      if (found) return found
      throw error
    }))
  }
})
