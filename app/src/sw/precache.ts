// Which built files the service worker saves. Read by the build (vite-plugin-offline.ts).

/** Files outside assets/ that the installed app needs. The link preview picture and the large source icon are not among them. */
export const SHELL_FILES = [
  'favicon.svg',
  'manifest.webmanifest',
  'icons/favicon.png',
  'icons/memoir-icon-192.png',
  'icons/memoir-icon-512.png',
  'icons/memoir-icon-maskable-512.png',
]

/** From the built files (paths relative to dist, with /): everything under assets/, lazy chunks and fonts included, and the shell files. */
export function precacheList(files: readonly string[]): string[] {
  return files
    .filter((file) => (file.startsWith('assets/') && !file.endsWith('.map')) || SHELL_FILES.includes(file))
    .sort()
}
