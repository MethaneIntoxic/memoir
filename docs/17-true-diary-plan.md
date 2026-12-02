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
- Site: stop new AI work at `SITE_DAILY_NEURONS` (default 9000). Before a call, reserve an estimate;
  after it, settle to the real cost from the model's `usage` (keep the estimate if usage is missing).
- Reserve before any AI call, in one atomic step, so parallel requests cannot pass the limit.
- Count a memoir only when the AI really wrote it. Failure or cancel gives the count back, but neurons
  already spent stay spent. A reservation that never settles expires after 5 minutes.
- If the counter itself is unavailable, refuse (fail closed). Never call the AI uncounted.

Identity, with no accounts: a random HttpOnly, Secure, SameSite=Lax cookie. The network key is an HMAC of
the IP using a random salt made each day and deleted with that day's rows. Never store or log a raw IP,
photos or text. Invalid cookies are replaced, never trusted as a storage key without validation.

Storage: one SQLite Durable Object class, `AiBudget` (one instance). Keep the existing per-minute limiters.

API contract:

- `GET /api/usage` -> `{ memoirs: { limit, used, remaining }, rewrites: { limit, used, remaining },
  resetsAt: ISO string, siteOpen: boolean }`
- A successful compose or rewrite response also carries `usage` in that shape.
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

Hosted: "Photos are sent once to write the story and aren't stored. Memoir keeps a daily count for your
browser and network, and deletes it after the day ends."
