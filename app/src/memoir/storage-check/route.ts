// How the hidden storage-check page is reached. Kept apart from the scratch-database code on purpose: main.tsx
// imports this file, and it must stay tiny so the measurement code is not pulled into the main bundle.

/** The address that opens the page. It is not linked from anywhere: you add it and reload. */
export const STORAGE_CHECK_HASH = '#storage-check'

/** True for the address `#storage-check` (a trailing slash or other letter case is tolerated). */
export function isStorageCheckHash(hash: string): boolean {
  return hash.replace(/\/+$/, '').toLowerCase() === STORAGE_CHECK_HASH
}

/** What the first screen should be, from the address alone. This is the whole decision made in main.tsx. */
export function routeForHash(hash: string): 'storage-check' | 'app' {
  return isStorageCheckHash(hash) ? 'storage-check' : 'app'
}

/**
 * While the check page is showing: has the address moved away from it (Back, or a typed address)? Then the page
 * reloads into the app. That is safe because the page holds no unsaved work.
 */
export function shouldLeaveStorageCheck(hash: string): boolean {
  return !isStorageCheckHash(hash)
}
