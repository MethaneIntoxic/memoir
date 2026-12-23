// The kill switch (docs/22-offline.md): built with MEMOIR_SW=off, this becomes sw.js. It takes over at once,
// removes Memoir's saved files and unregisters itself. It answers no requests.
type KillScope = {
  skipWaiting(): Promise<void>
  registration: { unregister(): Promise<boolean> }
  addEventListener(type: 'install' | 'activate', listener: (event: { waitUntil(work: Promise<unknown>): void }) => void): void
}

const worker = self as unknown as KillScope

async function remove(): Promise<void> {
  const names = (await caches.keys()).filter((name) => name.startsWith('memoir-shell-'))
  await Promise.all(names.map((name) => caches.delete(name)))
  await worker.registration.unregister()
}

worker.addEventListener('install', (event) => event.waitUntil(worker.skipWaiting()))
worker.addEventListener('activate', (event) => event.waitUntil(remove()))
