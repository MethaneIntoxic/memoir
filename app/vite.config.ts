import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { offlinePlugin } from './vite-plugin-offline.ts'

// Written into every record the storage path edits (docs/19 3.9): the git short sha when it is
// available at build time, else the package version.
function buildId(): string {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
    if (sha) return sha
  } catch {
    // Not a git checkout, or git is missing.
  }
  const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version?: string }
  return pkg.version ?? 'unknown'
}

// MEMOIR_SW=off builds the kill switch: sw.js removes itself and the app registers nothing (docs/22-offline.md).
const offlineOff = process.env.MEMOIR_SW === 'off'

// https://vite.dev/config/
export default defineConfig({
  base: './',
  plugins: [react(), offlinePlugin({ off: offlineOff })],
  define: {
    __MEMOIR_BUILD__: JSON.stringify(buildId()),
    __MEMOIR_OFFLINE__: JSON.stringify(!offlineOff),
  },
  server: {
    proxy: {
      '/api': 'http://localhost:8787',
    },
  },
})
