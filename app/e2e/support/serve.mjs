// Serves the built app (`app/dist`) for the browser tests, as a static site with the single-page fallback the real
// deployment has (wrangler's `not_found_handling: single-page-application`). Nothing else: the writing API is not here, the
// tests answer `/api/*` themselves (support/app.ts), so no test ever reaches a model or a network.
//
//   node e2e/support/serve.mjs [port]
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist')
const port = Number(process.argv[2] ?? process.env.MEMOIR_E2E_PORT ?? 4179)

if (!existsSync(path.join(dist, 'index.html'))) {
  console.error(`e2e: ${dist} has no index.html. Build the app first: npm run build`)
  process.exit(1)
}

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
}

createServer((request, response) => {
  const pathname = decodeURIComponent((request.url ?? '/').split('?')[0])
  let file = path.join(dist, pathname === '/' ? 'index.html' : pathname)
  const inside = file === dist || file.startsWith(dist + path.sep)
  const isFile = inside && existsSync(file) && statSync(file).isFile()
  if (!isFile) {
    // A path with an extension that is not there is a real 404; any other path is the app (single-page fallback).
    if (path.extname(pathname) !== '' || pathname.startsWith('/api/')) {
      response.writeHead(404, { 'content-type': 'text/plain' })
      response.end('not found')
      return
    }
    file = path.join(dist, 'index.html')
  }
  response.writeHead(200, {
    'content-type': types[path.extname(file)] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  })
  response.end(readFileSync(file))
}).listen(port, '127.0.0.1', () => {
  console.log(`e2e: serving ${dist} on http://127.0.0.1:${port}`)
})
