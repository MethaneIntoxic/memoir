import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { isStorageCheckHash } from './memoir/storage-check/scratch.ts'
import { StorageCheckEntry } from './memoir/storage-check/StorageCheckEntry.tsx'

// The hidden storage-check page (docs/19-storage-that-grows.md, phase 5d) is reached only by typing
// `#storage-check`. It replaces the app instead of running beside it, so the app never starts and nothing
// opens or reads the real databases. The page itself loads as its own chunk (see StorageCheckEntry).

if (isStorageCheckHash(window.location.hash)) {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <StorageCheckEntry />
    </StrictMode>,
  )
} else {
  // Typing `#storage-check` onto an open app changes only the hash, which would leave the app running.
  // Reload instead, before the app's own handler (registered later, in the bubble phase) sees the change.
  window.addEventListener(
    'popstate',
    (event) => {
      if (isStorageCheckHash(window.location.hash)) {
        event.stopImmediatePropagation()
        window.location.reload()
      }
    },
    true,
  )
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
