import { cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeServiceWorker } from '../../vite-plugin-offline.ts'
import { serveDirectory } from './serve.mjs'

/*
 * A site of the test's own: a copy of dist on its own port (so its own service worker and storage), which the test can
 * take off the air, deploy a new build to, or roll back.
 */

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist')

export type Site = Awaited<ReturnType<typeof startSite>>

export async function startSite() {
  const dir = mkdtempSync(path.join(tmpdir(), 'memoir-site-'))
  cpSync(dist, dir, { recursive: true })
  const asked: string[] = []
  const options = {
    fallbackForFiles: false,
    onAnswer: (pathname: string, status: number) => { if (/^\/(sw\.js)?$/.test(pathname)) asked.push(`${pathname} ${status} at ${Date.now() % 100000}`) },
  }
  let server = serveDirectory(dir, options)
  const listen = (port: number) => new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve) })
  await listen(0)
  const { port } = server.address() as AddressInfo

  const file = (name: string) => path.join(dir, name)
  const read = (name: string) => readFileSync(file(name), 'utf8')
  const stamp = (mark: string) => writeFileSync(file('index.html'), read('index.html').replace('</head>', `<meta name="build" content="${mark}">\n</head>`))

  const entryScript = () => /assets\/(index-[^"]*\.js)/.exec(read('index.html'))?.[1] as string

  /** Gives a script a new name, in the page and in every script that imports it, as a build with a change in it would. */
  const renameScript = (from: string, to: string) => {
    renameSync(file(`assets/${from}`), file(`assets/${to}`))
    const scripts = readdirSync(file('assets')).filter((name) => name.endsWith('.js')).map((name) => `assets/${name}`)
    for (const name of [...scripts, 'index.html']) writeFileSync(file(name), read(name).replaceAll(from, to))
  }

  const stop = () => new Promise<void>((resolve) => {
    if (!server.listening) return resolve()
    server.close(() => resolve())
    server.closeAllConnections()
  })

  return {
    url: `http://127.0.0.1:${port}`,
    stop,
    /** Every time the page or sw.js was asked for, oldest first. */
    askedForWorker: () => asked,
    async start() {
      server = serveDirectory(dir, options)
      await listen(port)
    },
    /** A second deploy: the Settings chunk and the entry script get new names, and the old files are no longer served. */
    async deployNewBuild() {
      const settings = readdirSync(file('assets')).find((name) => /^SettingsScreen-.*\.js$/.test(name)) as string
      renameScript(settings, 'SettingsScreen-next.js')
      renameScript(entryScript(), 'index-next.js')
      stamp('second')
      await writeServiceWorker(dir)
      return { oldSettings: settings }
    },
    /** A rollback to a build from before the service worker: no sw.js at all, and nothing that registers one. */
    rollBack(fallbackForFiles: boolean) {
      asked.push('rolled back')
      options.fallbackForFiles = fallbackForFiles
      rmSync(file('sw.js'))
      renameScript(entryScript(), 'index-earlier.js')
      const entry = 'assets/index-earlier.js'
      const code = read(entry)
      if (!code.includes('serviceWorker.register(')) throw new Error('The registration was not found in the entry script')
      writeFileSync(file(entry), code.replace('serviceWorker.register(', 'serviceWorker.getRegistrations('))
      stamp('rolled-back')
    },
    async deployKillSwitch() {
      await writeServiceWorker(dir, { off: true })
    },
    async remove() {
      await stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
