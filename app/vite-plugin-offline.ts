// Writes dist/sw.js after a build: the service worker's source with the list of files to save and a cache
// name that changes when any of them does. No library: see src/sw/ and docs/22-offline.md.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformWithOxc, type Plugin } from 'vite'
import { precacheList } from './src/sw/precache.ts'

const sources = path.join(path.dirname(fileURLToPath(import.meta.url)), 'src/sw')

async function script(names: string[]): Promise<string> {
  const parts = await Promise.all(names.map(async (name) => {
    const { code } = await transformWithOxc(readFileSync(path.join(sources, name), 'utf8'), name)
    // A service worker here is one classic script: the files are joined, so their imports and exports go.
    return code.replace(/^import\s[\s\S]*?from\s+['"][^'"]+['"];?$/gm, '').replace(/^export\s+(?:\{\s*\};?)?/gm, '')
  }))
  return parts.join('\n')
}

export async function serviceWorkerSource(dist: string, options: { off?: boolean } = {}): Promise<string> {
  if (options.off) return script(['kill-worker.ts'])
  const files = (readdirSync(dist, { recursive: true }) as string[])
    .map((file) => file.split(path.sep).join('/'))
    .filter((file) => statSync(path.join(dist, file)).isFile())
  const precache = precacheList(files)
  const code = await script(['routing.ts', 'worker.ts'])
  const hash = createHash('sha256').update(code)
  for (const file of ['index.html', ...precache]) hash.update(`\0${file}\0`).update(readFileSync(path.join(dist, file)))
  return `const CACHE_NAME = 'memoir-shell-${hash.digest('hex').slice(0, 16)}'\nconst PRECACHE = ${JSON.stringify(precache)}\n${code}`
}

export async function writeServiceWorker(dist: string, options: { off?: boolean } = {}): Promise<void> {
  writeFileSync(path.join(dist, 'sw.js'), await serviceWorkerSource(dist, options))
}

export function offlinePlugin(options: { off: boolean }): Plugin {
  let dist = ''
  return {
    name: 'memoir-offline',
    apply: 'build',
    configResolved(config) {
      dist = path.resolve(config.root, config.build.outDir)
    },
    // After the public folder has been copied, so the icons and the manifest are there to hash.
    async closeBundle() {
      if (existsSync(path.join(dist, 'index.html'))) await writeServiceWorker(dist, options)
    },
  }
}
