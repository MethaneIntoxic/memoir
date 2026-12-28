# Offline use and installing

The website opens with no connection after one visit, and everything that needs no AI works then: the Library, reading,
editing, Settings, backup and the outputs. Writing a memoir and rewriting a passage need the writing service, and say so:
"You're offline. Writing needs a connection." (`app/src/memoir/ui/useOnline.ts`; hosted website only, not a writer on the
person's own machine or phone).

## The service worker

Hand-written, no library: `app/src/sw/routing.ts` (every decision, plain functions) and `app/src/sw/worker.ts`. The build
(`app/vite-plugin-offline.ts`) joins them into `dist/sw.js` with the list of files to save and a cache name, `memoir-shell-<hash>`,
that changes when any saved file or the worker changes.

| Request | Answer |
| --- | --- |
| Opening the app | The network. After 3 seconds, on a failure or on a 5xx, the saved page of the newest complete build. |
| `assets/*` (named by content: scripts, styles, fonts) | The saved copy from any build, else the network. |
| Icons, manifest | The network, else the saved copy. |
| `/api/*`, `sw.js`, anything not a GET, other origins, anything else | Not touched. |

- **Saved:** the page, everything in `assets/` (the lazy screens and all three font subsets too) and the icons and manifest
  (`app/src/sw/precache.ts`). All at install, or nothing: a missing file, or the page served in place of one, fails the install
  and the browser tries again on a later visit. Nothing is saved while the app runs, so no photo, text or API answer ever is.
- **Updates:** there is no `skipWaiting`. A new worker waits until every tab is closed, but a page load already gets the new
  build from the network, and offline it gets the newest saved one. When the new worker takes over it removes older caches; if a
  window is open at that moment (one the old worker did not control), it keeps the build before, so its parts still load.
- **Where it runs:** the built website over https or on localhost (`app/src/sw/register.ts`). Not the desktop app, not the phone
  apps, not `vite dev`. A browser that refuses (private windows in some browsers, storage switched off) is silently left as before.
- **Headers:** `app/public/_headers` sends `sw.js` with `Cache-Control: no-cache`. The static site sends no Content-Security-Policy,
  so nothing had to be allowed.

## Rolling back and switching it off

A browser keeps a worker when its `sw.js` disappears: a 404 or an HTML page (this site's answer for a missing file) only makes
the update check fail. So the worker asks for `sw.js` itself after each page load, and when the answer is 404, 410 or HTML it
deletes its caches and unregisters, and looks twice more in the next two seconds: in some browser test runs the deleted cache was
there again, empty (the cause was not found; an empty cache holds nothing and does no harm). A rollback to a build from before offline use (`npm run rollback:web`, docs/19 3.8; the
floor in `release-floor.json` still applies) therefore cleans up on each person's next visit with a connection. Until that visit,
a person with no connection, or one slower than 3 seconds, can still be shown the newer build they last saved.

To remove it on purpose (a fault in the worker itself), deploy the kill switch:

```
MEMOIR_SW=off npm run build                                # from the repository root
npx --yes wrangler@4.170.0 deploy                          # not deploy:web, which builds again
```

`sw.js` is then `app/src/sw/kill-worker.ts`: it takes over at once, deletes Memoir's caches and unregisters, and the app registers
nothing. Keep shipping that build until returning visitors have had time to load it. A tab left open on an older build may then fail
to load a part it had not opened yet; reloading it fixes that.

## Installing

`app/public/manifest.webmanifest`: standalone, white theme and background (the paper colour of docs/16), a maskable icon
(the app icon at 70% on its own background) and a "New memoir" shortcut to `#/new`.

## Tests

`app/src/sw/routing.test.ts` (decisions, the file list, the manifest), `app/src/sw/worker.test.ts` (the built `sw.js` against a
stand-in cache and network) and `app/e2e/offline.spec.ts` (Chromium, docs/20). Not covered: Safari, Firefox, an installed app on a
real phone or computer, and the headers as Cloudflare sends them.
