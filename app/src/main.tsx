import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { routeForHash, shouldLeaveStorageCheck } from './memoir/storage-check/route.ts'
import { scheduleScratchLeftovers } from './memoir/storage-check/leftovers.ts'
import { StorageCheckEntry } from './memoir/storage-check/StorageCheckEntry.tsx'
import { getRuntimePlatform } from './platform/runtime-adapter.ts'
import { registerServiceWorker } from './sw/register.ts'

// The hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is entered only on load, with
// `#storage-check` in the address. It replaces the app instead of running beside it, so the app never starts
// and nothing opens or reads the real databases. The page itself loads as its own chunk (see StorageCheckEntry).
if (routeForHash(window.location.hash) === 'storage-check') {
  // Back, or a typed address, moves the hash away from the page. The page has no unsaved state, so reload into the app.
  const leaveIfMoved = () => {
    if (shouldLeaveStorageCheck(window.location.hash)) window.location.reload()
  }
  window.addEventListener('popstate', leaveIfMoved)
  window.addEventListener('hashchange', leaveIfMoved)
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <StorageCheckEntry />
    </StrictMode>,
  )
} else {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
  // A storage-check that was killed leaves scratch databases that count against the quota. Once the app is idle, remove the listed
  // `memoir.storage-check*` ones (leftovers.ts: tiny, never opens a database, never touches another name).
  scheduleScratchLeftovers(window, navigator)
  registerServiceWorker(getRuntimePlatform(), import.meta.env.PROD && __MEMOIR_OFFLINE__)
}
