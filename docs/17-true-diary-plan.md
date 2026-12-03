# True diary plan

Follows `16-interface-design.md` (Day book). That document still rules looks and copy. This one adds
behaviour. Order: make it true, make it safe, make the writing good, make it worth returning to.

## 1. Daily limit (hosted web only)

Why: Workers AI's free plan gives the whole account 10,000 neurons a day, resetting at 00:00 UTC.
Llama 4 Scout costs 24,545 neurons per million input tokens and 77,273 per million output tokens.
Desktop and phone apps write on the device and have no limit; they never call these endpoints.

Rules, enforced only on the server (the browser just displays them):

- Person: `PERSON_DAILY_MEMOIRS` (default 3) and `PERSON_DAILY_REWRITES` (default 20) per UTC day.
- Network: 4x the person limits, so clearing cookies does not remove the limit but a shared home works.
  A network is an IPv4 address or an IPv6 /64 (IPv4-mapped IPv6 counts as its IPv4 address). A missing or
  malformed address shares one bucket. The daily and per-minute limits use the same network key.
- Site: stop new AI work at `SITE_DAILY_NEURONS` (default 9000). Neurons are reserved and reconciled per
  stage, not once per request: the photo batch, the story call, and the second-model call if the first
  story fails. Before each stage the counter checks that it still fits, then holds an estimate; after it,
  the stage is settled to the real cost from the model's `usage`. Usage that is missing, malformed or
  zero/zero keeps the estimate for that attempted call only. A call that never ran costs nothing. To
  start a memoir, the photo batch and the first story call must fit; the second model is checked when
  needed, and if it does not fit (or the site runs out between stages), the memoir stops with
  `429 site-limit` and the turn is returned.
- Reserve before any AI call, in one atomic step, so parallel requests cannot pass the limit.
- Count a memoir only when the AI really wrote it. Failure or cancel gives the count back, but neurons
  already spent stay spent. A reservation that never settles expires after 5 minutes and keeps its
  estimate.
- Cancelling frees the turn at once, without waiting for the AI. Neurons are reconciled when the call
  ends, if the runtime allows it (Workers keep a request alive for up to 30 seconds after the client
  leaves); otherwise the estimate stays. Once a memoir has settled, the turn counts, even if the client
  cancelled a moment later. Settle and release are idempotent by reservation id: repeating either
  returns the first outcome, so a lost response can be retried.
- At UTC midnight the day's people and networks are cleared. A hold still in flight keeps an anonymous
  receipt (no person, no network) with its billing day and held neurons for at most its 5 minutes, so
  its real cost lands on the right day and the memoir can finish; stages that start after midnight are
  reserved against the new day, and the finished memoir does not use a turn from the new day.
- If the counter itself is unavailable, refuse (fail closed). Never call the AI uncounted.

Identity, with no accounts: a random HttpOnly, Secure, SameSite=Lax cookie holding a random id signed
with a long-lived key. Writing needs a valid cookie: a compose or rewrite without one does no work and
returns `428 needs-cookie` with a `Set-Cookie`. `GET /api/usage` also sets the cookie, so the client
calls usage first and retries a write once on 428 (and sends first-visit requests one at a time).
Clearing cookies gains nothing, because the network limit still applies. The stored person id is an HMAC
of the cookie id with that day's salt, and the network key is an HMAC of the canonical network with the
same salt, so rows cannot be linked across days. The cookie id itself is never stored. Never store or
log a raw IP, photos or text. Invalid cookies are replaced, never trusted as a storage key without
validation.

Retention: a day's rows and salt are deleted at its UTC midnight. Cloudflare keeps point-in-time recovery
copies of Durable Object SQLite data for up to 30 days; we accept that, because what is stored is only
day-scoped hashes, and the copy below says so.

Storage: one SQLite Durable Object class, `AiBudget` (one instance). Keep the existing per-minute limiters.

Local testing: the cookie is `Secure`. Browsers treat `http://localhost` as secure (Chrome, Firefox), but
Safari does not, so test the hosted worker there over https (for example `wrangler dev --local-protocol
https`) or in Chrome. Without the cookie every write gets `428 needs-cookie`.

API contract:

- `GET /api/usage` -> `{ memoirs: { limit, used, remaining }, rewrites: { limit, used, remaining },
  resetsAt: ISO string, siteOpen: boolean, rewriteOpen: boolean }`, with a `Set-Cookie` when the browser
  had no valid cookie. `siteOpen` means a memoir of 3 photos can still be reserved; `rewriteOpen` means
  a rewrite can (it costs far less, so it can stay open after `siteOpen` is false).
- A successful compose or rewrite response also carries `usage` in that shape.
- `428 needs-cookie` (with `Set-Cookie`) when a write has no valid cookie; nothing was reserved or called.
- `429 daily-limit` (person or network), `429 site-limit`, `429 rate-limited`; each with `resetsAt` or
  `retryAfterSeconds`, and `usage` when known.
- `503 writer-unavailable` when the AI fails. The hosted worker no longer returns template text as a story.
- Remaining is the smaller of the person and network remainders.

Display: a square segmented meter, one block per memoir, black when left and outlined when used, beside
"2 of 3 left today". On New memoir (by the main button) and in Settings. It has an accessible name. At zero:
"None left today. More at 8:00 am." in the person's local time, and the button is disabled. If the site is
out: "Memoir is out of writing for today. More at 8:00 am." Unknown usage shows nothing.

## 2. Make it true

- `Asset.takenAt?: string` and `Memoir.dayDate?: string` as plain `YYYY-MM-DD` with no time zone.
- Read the capture date from the photo's EXIF before the canvas re-encode discards it. Never keep location
  or other metadata. Never use file modified time.
- New memoir: the date defaults to the earliest date shared by most photos, else today, and is an
  always-visible date input. Edit can change it. Photos from different dates are allowed.
- Every screen, sort, export and file uses `memoirDay(memoir)`: `dayDate`, else the local day of
  `createdAt`. Parse `YYYY-MM-DD` as a local date, never with `new Date(string)`.
- Old memoirs and `.memoir` files without the new fields keep working. Invalid values are dropped.
- If a story's backend is a fallback or template, the Reader says: "This is a plain draft, not written by
  the AI."
- Back and forward move between screens. Reload keeps the open saved memoir. Back never silently discards
  unsaved work, and closes an open dialog or slideshow first.

## 3. Make it safe

- Ask for persistent storage after the first successful save (`navigator.storage.persist`).
- Settings: whole-library backup to one file and restore from it. Restore merges by id, keeps the newer
  `updatedAt`, validates everything before writing, and never deletes.
- Show "Last backed up 3 days ago" or "Not backed up" in Settings.

## 4. Make the writing good

- `tools/writing-eval/`: runs photo sets in all four voices against an API base, saves results, and
  produces a side-by-side HTML page for blind human scoring plus automatic checks: invented names or
  places, banned cliches, repeated openings, ignored note, photo and caption mismatch flags, length.
- It must show the estimated cost and need an explicit flag before using the hosted service.
- Prompts change only with before and after results.

## 5. Worth returning to

- On this day: Library shows past entries sharing today's month and day, only when there are any.
- Year view: every day of a year as a square, filled with that day's colour when it has a memoir.
  Keyboard usable; opens the memoir.

## Privacy copy

Hosted: "Photos are sent once to write the story and aren't stored. Memoir keeps a scrambled daily count
for your browser and network. It is deleted after the day ends, and Cloudflare's recovery copies last up
to 30 days."
