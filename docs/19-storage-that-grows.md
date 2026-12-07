# Storage that grows

Status: design only. No app behaviour changes in this document. Follows `17-true-diary-plan.md` section 3
("Make it safe") and keeps the property that `18-two-step-deploy.md` exists to protect: the live app can
be rolled back to an older build without losing or corrupting what the newer build wrote.

The library lives only on the device. There is no server copy. A storage bug is permanent loss of someone's
diary, so every choice below is judged first on "can this lose a memoir?" and only second on speed.

## 0. Summary

- **Today's layout has a hard wall.** The whole library is one IndexedDB value. In Chrome (and so Electron
  and Android WebView) one value may not exceed 127 MiB. Measured: 120 memoirs of 10 photos saves; 365 does
  not (`UnknownError: The serialized keys and/or value are too large`). With 3 to 10 photos a memoir, a
  person who writes every day hits that wall somewhere between month 4 and month 13. The app then shows
  "Couldn't save. Your browser may be out of storage space.", which is the wrong explanation.
- **Below the wall it is still slow.** Every save rewrites every photo: about 0.45 s for 50 memoirs and 1.2 s
  for 120, on a fast desktop. A phone is several times slower.
- **Recommended layout:** a new database `memoir.library` with one record per memoir (text and structure)
  and one record per photo or audio file. A save writes the changed memoir and any new photos only:
  about 1 to 2 ms for an edit and 7 to 12 ms for a memoir with 10 new photos, whatever the library size.
- **Never touch the old database.** `memoir.client` stays at version 1 with its `memoir.archive` record.
  Raising its version would make every older build fail to open it (section 3.3). The new layout goes in a
  new database name.
- **Rollback floor = release A**, a build that reads and writes the new layout but is not allowed to start a
  migration. The migrating release B differs from A by one switch. Rolling back from B to A is a no-op for
  data. Rolling back below A is unsupported but cannot destroy data: an old build sees an empty-looking
  library and anything it writes is imported later (section 3.6).
- **Release order:** P1 safety fixes, then A, wait, then B, wait, then the memory refactor, then C (retire
  the old copy). A and B must not ship together. Section 3.7.

## 1. What exists today

Verified by reading the code and by running the current `storage.ts` against its own test fake.

| Item | Where | Fact |
|---|---|---|
| Database | IndexedDB `memoir.client`, version 1, store `archive` (no key path) | One record per key. |
| Library | key `memoir.archive` | A **structured-cloned object**, not a JSON string: `{version: 3, updatedAt, memoirs: unknown[], fallbackRevision?}`. Photos are data URLs inside each memoir (`assets[].dataUrl`, about 960 px, JPEG quality 0.68). Audio is `musicTrack.dataUrl` (up to 9 MiB). |
| Spare copy | key `memoir.archive.corrupt` | Array of raw values that could not be read as an archive, kept verbatim. |
| Clear receipt | key `memoir.archive.pending-clear` | Receipt string of a Delete all, paired with a marker `v1:<uuid>` in localStorage. |
| Fallback | localStorage `memoir.archive.v2` (envelope v2, with `fallbackRevision`), `memoir.archive.v1` (old array), `memoir.archive.corrupt` | Used when IndexedDB is missing or cannot open. IndexedDB reads prefer a newer fallback and migrate it back. |
| Lock | `navigator.locks` name `memoir.archive` | Every read-modify-write takes it (`withArchiveLock`). |
| API | `updateArchive(transform, signal)` returns `{memoirs, unreadable}` | One `readwrite` transaction, `durability: 'strict'`: read receipt, read record, read corrupt copy, run `transform` synchronously, put the whole record. Unreadable records are carried through verbatim inside `memoirs`. |
| Callers | `App.tsx` `commitArchive`: save (`persistDraft`), delete one, import one `.memoir`, restore backup (whole-library `mergeLibrary`) | Plus `clearArchiveStorage` (Delete all) and `readArchiveWithReport` (load, backup). |
| Memory | `App.tsx` keeps every memoir with every photo in React state and `memoirsRef` | List, search, Year and Month book all read the same array. |
| Backup | `library-backup.ts` | Packs a `readonly Memoir[]` into a ZIP one memoir at a time, but the caller holds the whole library and then the whole file in memory. Restore merges by id, newer `updatedAt` wins, never deletes. |
| Health | `storage-health.ts` | `persist()`, `persisted()`, `estimate()` and last-backup time (localStorage `memoir.last-backup.v1`). The estimate is read for display only. |

Two facts about older builds matter for rollback. The rollback target today is `deploy/step-1`. It is a fork
of the old app (before `updateArchive` and the lock existed) that:

- writes the **whole in-memory list** with `writeArchive(list)` and takes no lock;
- rebuilds every memoir with `parseMemoir`, which **drops every field it does not know**. Step 1 knows
  `dayDate` and `takenAt`. It does not know `feeling`, `sealedUntil`, `people`, `places` or `ownWords`, so a
  memoir saved by step 1 loses them. This already happens today, independently of this design;
- understands the version 2 and 3 envelope, the corrupt key and the pending-clear marker.

### 1.1 Three ways an older build can be hurt by a format change

I ran the first two against the current `storage.ts` (throw-away test, not committed).

1. **Unknown envelope in `memoir.archive`.** If a new build stores `{version: 4, ...}` there, an older build
   reads it as damage ("1 memoir couldn't be read", empty library). Its first save then writes a fresh
   version 3 record containing only the new memoir and copies the version 4 value into
   `memoir.archive.corrupt`. Nothing is destroyed, but the library looks gone. So: **the live key must keep
   holding a valid version 3 envelope.**
2. **A valid version 3 envelope with extra fields** (`{version: 3, memoirs: [], v4: {...}}`) reads as an
   empty library with no warning. The older build's first save writes `{version: 3, memoirs: [theNewOne],
   fallbackRevision}`: the extra field is dropped. This is the sentinel design in 3.5.
3. **Raising the database version.** `indexedDB.open('memoir.client', 1)` on a version 2 database fails with
   `VersionError`. Today's code catches that and falls back to localStorage (and on a failed save, the
   step-1 build writes the library into localStorage). An upgrade also waits for every old connection to
   close (`blocked`). So: **never change `memoir.client`'s version or stores.**

## 2. Measurements

Script: `tools/storage-measure/measure.mjs` (run `node tools/storage-measure/measure.mjs`). It opens
headless Chrome 158 on a throw-away profile and uses real IndexedDB with `durability: 'strict'`. Photos are
real JPEGs from the browser's encoder at the app's settings, 960 x 720, quality 0.68. Average data URL
106,558 characters (about 78 KB of JPEG). Real photos vary; scale linearly. Each memoir has 10 photos and
about 8.5 KB of text and structure. Machine: 4 cores, fast disk, so treat phone numbers as 3x to 10x worse.
Disk usage reported by `navigator.storage.estimate()` is noisy (compaction), so it is not tabled.

### 2.1 Today: one record

| Library | Size as one record | Save (put whole record) | Load | JS heap while open | Result |
|---|---|---|---|---|---|
| 50 memoirs | 53.7 MB | 446 ms (354 to 599) | 185 ms | about 61 MB | works |
| 120 memoirs | 122.9 MB | 1,208 ms | 405 ms | about 96 MB | works, last size below the wall |
| 365 memoirs | 392 MB | **fails** | | about 370 MB | `UnknownError ... max=133169152 bytes` |
| 1000 memoirs | 1,074 MB | **fails** | | about 1.04 GB | same error. `JSON.stringify` of the library also fails (`Invalid string length`) |

The wall is 133,169,152 bytes (127 MiB) for one value. Where it lands:

| Photos per memoir | Size of a memoir | Memoirs before saves fail |
|---|---|---|
| 10 | 1.07 MB | about 124 |
| 5 | 0.54 MB | about 247 |
| 3 | 0.33 MB | about 400 |

I measured Chrome only. Electron and Android WebView use the same engine, so expect the same wall. iOS
WKWebView was not measured (open question 10). Also note: structured clone of the library costs about as
much as the put itself (260 ms at 120 memoirs), and every save also holds the old and new copies in memory.

### 2.2 Proposed: record per memoir, record per photo

Same data, written as `memoirs` (text and structure, photos replaced by their sizes) plus `assets` (one
record per photo, data URL kept as a string):

| Library | Write everything once | Edit save (1 memoir, text only) | Save new memoir, 10 photos | List all text records | Open one memoir with 10 photos |
|---|---|---|---|---|---|
| 50 | 453 ms | 0.9 ms (p95 1.2) | 6.4 ms (p95 7.5) | 6 ms | 2.7 ms (p95 8) |
| 120 | 1,024 ms | 1.1 ms (p95 2.4) | 7.9 ms | 21 ms | 3.5 ms (p95 13) |
| 365 | 3,433 ms | 1.9 ms (p95 5.6) | 12 ms (p95 19) | 62 ms | 3.8 ms (p95 16) |
| 1000 | 8,317 ms | 1.7 ms (p95 6) | 6.9 ms (p95 8.7) | 176 ms | 3.0 ms (p95 17) |

Findings that shape the design:

- Save cost no longer depends on library size. At 120 memoirs an edit is about 1,000x cheaper.
- Reading every text record is fast enough to skip a separate summary store for now: 176 ms for 1000
  memoirs (8.7 MB), done once at start. A projection store can be added later without a migration.
- Storing a photo as a data URL string, as raw bytes, or as a Blob costs the same to write (6 to 13 ms for
  10 photos). Bytes would save the 33% base64 overhead but would change every place that uses `dataUrl`.
  Recommendation: keep data URL strings in the first layout and mark the encoding on each record so bytes
  can come later without another migration.
- One record per photo means a memoir opens by reading about 1 MB, never the library.

## 3. Target layout

### 3.1 Database

Name `memoir.library`, version 1, opened with one cached connection that closes itself on `versionchange`
(so a later release can add a store without waiting for old tabs). Always access it under the existing Web
Lock `memoir.archive`, so new and old builds exclude each other.

| Store | Key | Value | Indexes |
|---|---|---|---|
| `meta` | out-of-line string | small records (below) | none |
| `memoirs` | `id` | `MemoirRecord` | `byDay` on `dayKey`, `byUpdatedAt` on `updatedAt` |
| `assets` | `[memoirId, id]` | `AssetRecord` | none. All of a memoir's assets are one key range `[memoirId, ''] .. [memoirId, '￿']` |
| `salvage` | auto-increment | `SalvageRecord` | none |
| `tombstones` | `id` | `Tombstone` | none |

Why these indexes. `byUpdatedAt` serves the legacy inbox merge (3.5), "changed since the last backup" and any
future sync. `byDay` serves Year view and "On this day" if the list is ever paged. Neither is needed for the
first release, because all text records are loaded at start. They are cheap to create now and a later
`createIndex` needs a version bump, so create both. The assets key is composite because asset ids are only
unique inside a memoir (fixtures and old `.memoir` files reuse ids such as `asset-1`).

### 3.2 Record shapes

```ts
// meta['library']
type LibraryMeta = {
  format: 1                       // layout version. A build that only knows 1 refuses to write 2 or higher.
  createdAt: string
  authoritative: boolean          // true only after a verified migration, or on a fresh install in a B build
  origin: 'fresh' | 'migrated'
  migrationId?: string
  lastWrite?: { at: string; build: string }
  // Kept in the same transaction as each save. Used by Settings, the quota check and the backup reminder.
  stats: { memoirs: number; photoBytes: number; audioBytes: number; textBytes: number }
}

// meta['migration']
type MigrationState =
  | { state: 'idle' }
  | { state: 'copying'; id: string; startedAt: string; source: SourceFingerprint; copied: number; total: number }
  | { state: 'blocked'; id: string; reason: 'quota' | 'memory' | 'verify-failed' | 'error'; at: string; detail?: string }
  | { state: 'committed'; id: string; at: string; source: SourceFingerprint; renamed: Array<{ id: string; newId: string }> }
type SourceFingerprint = { updatedAt: string; count: number; unreadable: number; ids: string }  // ids = hash of "id@updatedAt" list

// meta['clear-receipt']  the pending-clear receipt string, same protocol as today
// meta['lease']          { holder: string; until: number }  only used when navigator.locks is missing

// memoirs
type MemoirRecord = {
  id: string
  v: 1                            // record schema version
  rev: number                     // +1 on every write of this record
  updatedAt: string               // copy of body.updatedAt (index key)
  dayKey: string                  // memoirDay(body) when written, YYYY-MM-DD (index key)
  body: StoredMemoir              // a Memoir whose photos and audio carry no bytes
  cover?: string                  // asset id for list cards
  swatches?: string[]             // cached day colours (derived, safe to drop)
  extra?: Record<string, unknown> // fields this build does not know, passed through untouched (3.6)
}
type StoredAsset = Omit<Asset, 'dataUrl'> & { mime: string; size: number }
type StoredAudio = { kind: 'audio'; name: string; assetId: string; mime: string; size: number }
type StoredMemoir = Omit<Memoir, 'assets' | 'musicTrack'> & {
  assets: StoredAsset[]
  musicTrack?: Extract<Memoir['musicTrack'], { kind: 'link' }> | StoredAudio
}

// assets
type AssetRecord = {
  memoirId: string
  id: string                      // asset id; audio uses `audio:<memoirId>`; a thumbnail is `<id>#thumb`
  kind: 'photo' | 'audio' | 'thumb'
  mime: string
  encoding: 'data-url'            // first layout. Later: 'bytes', no migration needed
  data: string                    // the exact original data URL
  size: number                    // data.length
}

// salvage: the "spare copy"
type SalvageRecord = {
  at: string
  kind: 'unreadable-memoir' | 'unparsed-archive' | 'duplicate-id'
  source: 'idb:memoir.archive' | 'idb:memoir.archive.corrupt' | 'ls:memoir.archive.v2' | 'ls:memoir.archive.v1' | 'ls:memoir.archive.corrupt' | 'inbox'
  reason: string
  id: string | null               // what could be seen, same as UnreadableArchiveRecord
  title: string | null            // never the title of a sealed memoir
  raw: unknown                    // verbatim
}

// tombstones: a delete that must outlive a stale old tab
type Tombstone = { id: string; updatedAt: string; deletedAt: string }
```

The rules that make this safe:

- A memoir's photos never change after they are written (a photo has a new id when it changes), so a save
  only has to write asset records that are new. Removed photos are deleted in the same transaction as the
  memoir record that stopped referencing them.
- Nothing is deleted on inference. An asset record with no memoir, or a memoir that references a missing
  asset, is *reported* (as damage) and left alone. Only an explicit person action (delete memoir, Delete
  all) removes records.
- `body` uses today's `parseMemoir` on load, so a record that no longer validates stays in the store and is
  listed as unreadable. It is never rewritten by other saves, because saves touch one id.
- `dayKey` is only a hint for the index. The screens keep using `memoirDay(memoir)`, which can change if the
  device's time zone does.

### 3.3 Why a new database and not new stores in `memoir.client`

Adding a store to `memoir.client` needs version 2. That breaks every older build (1.1 item 3), and it
blocks while any old tab holds a connection. A new database name has neither problem, at the price of two
databases that cannot share a transaction. Section 3.5 is written for that: each step is idempotent and
the only commit points are single transactions in one database.

### 3.4 Mapping the safety features

| Today | In the new layout |
|---|---|
| Unreadable record kept verbatim inside `memoirs` | Migration copies it to `salvage` (`unreadable-memoir`). A record in `memoirs` that stops validating stays where it is. Both are listed by `unreadable` in the load report, with only the id and title that could be seen (a sealed memoir shows `sealedLine`, never its title). |
| `memoir.archive.corrupt` spare copy | `salvage` (`unparsed-archive`), plus the old key itself, which stays untouched in `memoir.client`. Nothing in `salvage` is ever removed by a save. |
| Whole-library "old record kept" | The old live record becomes a tiny sentinel and the full old record is first copied to `memoir.archive.pre-v4` (3.5). It stays until release C. |
| Delete all and the pending-clear marker | Same marker and receipt in both databases (3.8). |
| localStorage fallback | Unchanged and stays legacy-format. A device without IndexedDB never migrates. The v4 code is only used when IndexedDB opens. |
| `fallbackRevision` handling | Runs unchanged before a migration (it reconciles localStorage into the old record). After migration the inbox step (3.5) also reads the localStorage keys. |
| Duplicate ids in the old array (`mergeLibrary` can meet them) | `memoirs` is keyed by id, so the first keeps its id; each later different memoir gets a fresh id and is listed in `migration.renamed`, and the raw original goes to `salvage` (`duplicate-id`). Nothing is dropped. |

### 3.5 Migration

One-time, crash-safe, idempotent, resumable. Run by a B build at startup. It is a state machine; the only
commit point is one transaction. Everything before it can be thrown away without harm.

Preconditions: IndexedDB opens; `meta['library']` is absent or not `authoritative`; the old record exists;
the quota check in 3.9 passes. Everything runs under the Web Lock `memoir.archive`. Without
`navigator.locks`, take the `meta['lease']` record (compare-and-set, expires after 2 minutes) instead.

1. **Reconcile the old format first.** Run today's own `updateArchive` identity pass, which folds a newer
   localStorage fallback into the old IndexedDB record. This is existing, tested code, reused unchanged.
2. **Read.** One `get('memoir.archive')`. Split into readable memoirs and unreadable records with the
   existing `splitArchiveRecords`. Record `SourceFingerprint`. Peak memory is one copy of the library, which
   is what every launch costs today.
3. **Copy in batches** to `memoir.library`. Each batch is one `readwrite` transaction over `memoirs`,
   `assets`, `salvage`, `meta` of about 25 memoirs or 24 MB, whichever comes first, and it also updates
   `meta['migration']` (`copying`, count so far). Every put is keyed, so repeating a batch is harmless.
   On resume, skip a memoir whose record already has the same `updatedAt` and asset sizes.
4. **Verify.** Read every memoir back through the same `loadMemoir` code the app uses, and deep-compare with
   `parseMemoir(oldRaw)`, including every asset's data string. Compare counts of readable, unreadable,
   renamed. Any difference sets `migration.state = 'blocked'` (`verify-failed`) with the first differing id,
   leaves the old record authoritative, and stops. Nothing is retried automatically more than once per launch.
5. **Commit.** One transaction in `memoir.library`: set `meta['library'] = {authoritative: true, ...}` and
   `meta['migration'] = {state: 'committed'}`. From this instant, new and A/B builds use only the new
   database. A crash before it leaves a harmless partial copy and the old record still authoritative.
6. **Retire the old live record** (the "inbox" step, below). Because step 5 already committed, step 6 can
   crash and repeat any number of times.

**The inbox step (retire and reconcile).** Runs after a commit, and again at every app start, on window
focus, and before every save (it is one tiny read once the old record is a sentinel):

- In the old database, one `readwrite` transaction on `memoir.client`: `get('memoir.archive')`. If it is
  a sentinel (`memoirs` empty and `v4.migrationId` present), stop. Otherwise, in the same transaction,
  `put(value, 'memoir.archive.pre-v4')` if that key does not exist yet, else `put(value,
  'memoir.archive.inbox')`, then `put(sentinel, 'memoir.archive')`. The sentinel is
  `{version: 3, updatedAt, memoirs: [], v4: {migrationId, at}}`. It is valid for every build ever shipped
  (1.1 item 2). One transaction means the old live value is never without a copy.
- Import the copied value (`pre-v4` the first time, `inbox` after) into the new database with the merge
  rules of `mergeLibrary`: unknown id is added; same id with a newer `updatedAt` replaces; older or equal is
  ignored; a tombstone with `updatedAt` at or after the incoming one wins (a deleted memoir does not come
  back from a stale tab). Fields that the writing build cannot know are kept from the new record (3.6).
  The import is one batch transaction per ~25 memoirs, idempotent. Then delete `memoir.archive.inbox`.
  `pre-v4` stays.
- Also import and remove the localStorage keys `memoir.archive.v2` and `.v1` if a pre-A build fell back to
  them.

If the old live record is **missing** after a commit, something ran Delete all in an older build, or the
database was cleared. The new library is **not** touched automatically. Settings shows "Delete all was used
in an older version of Memoir. Remove the library on this device now?" (open question 2).

**Why one cutover commit and not the other way round.** Writing the sentinel first and the commit second
leaves a window where the old record is gone and the new library is not yet authoritative. The order above
has no such window: the new library is authoritative while the old record is still complete, and the old
record is only replaced by something that cannot lose data (the copy is made in the same transaction).

**Quota runs out mid-migration.** Needed headroom is about 2x the old record (new copy, then `pre-v4`), so
check `estimate()` first: `quota - usage >= 2.2 x oldRecordBytes`. Chrome's 127 MiB wall means the old record
is at most about 130 MB there, so the check is about 290 MB. If it fails, or a batch throws
`QuotaExceededError`: abort that transaction (IndexedDB rolls it back), set `blocked: 'quota'` (best effort;
also a localStorage flag `memoir.migration.blocked.v1`, because the meta write may fail too), keep the old
record authoritative, and show: "Memoir needs room to tidy your library. Back up your library, then free
some space." The copy already written is harmless. A "Free space and retry" action clears `memoirs`,
`assets`, `salvage` of the *unfinished* copy (only while `authoritative` is false) and re-runs. A
last-resort "squeeze" path (verified backup file, then migrate without keeping `pre-v4`) is proposed in
open question 7 and is not on by default.

**Multi-tab.**

| Situation | What happens |
|---|---|
| Two B tabs start together | The Web Lock serialises them. The second sees `authoritative` and goes straight to the inbox step. |
| A B tab migrates while an A or older B tab has the library open | That tab's next operation reads `meta['library']` first (inside its lock) and switches to the new database. Its in-memory list is replaced by the result of the operation, the same refresh a save from another tab causes today. |
| A **pre-A** tab (today's app, step 1, step 2) is open during or after the migration | It never looks at `memoir.library`. Before the commit it keeps writing the old record, and step 4 or the inbox step picks that up. After the retire step it sees an empty library and writes only what it saves (stale tab behaviour, 3.6). Step-1 builds take no lock, so the migration never assumes the old record stood still while it copied: the inbox step is the safety net, not the lock. |
| A tab loses the Web Lock mid-save (browser quirk) | Each save is one transaction on `memoirs`/`assets` keyed by id; the worst case is last writer wins on one memoir, resolved by `mergeDraftForSave` against the stored record as today. |

### 3.6 Rollback and old builds

What each build sees after migration. Rows 3 to 5 are the rollback story.

| Build | Reads | Writes | After migration |
|---|---|---|---|
| A, B (new) | `memoir.library` | `memoir.library` | Normal. A cannot start a migration but fully uses a migrated library. |
| Current master (step 2 era) | old record (a sentinel) | old record | Empty library, no damage warning. Anything it saves lands in `memoir.archive`, and the inbox step in any A/B build imports it. |
| Step 1 | old record (a sentinel) | old record, whole list, no lock | Same. If its tab still has the old library in memory, its next save rewrites the whole old list into `memoir.archive`; the inbox step imports it with merge rules, tombstones prevent resurrecting deletions, and newer new-library records win. |
| Older still (before `fallbackRevision`) | same | same | Same. |
| A build that opens `memoir.library` at a higher `format` than it knows | n/a | refuses | Read-only with "This library was made by a newer Memoir. Update the app." (the gate that lets a later release change the layout again). |

Consequences, stated plainly:

- **The supported rollback is B to A.** A is the same code as B with migration disabled, so a library that
  already migrated keeps working, and a library that has not migrated stays in the old format. Only
  rolling back *below A* after some device migrated looks like data loss to the person (empty library) and
  is not supported. It is non-destructive, and updating again brings everything back.
- **Fields an old build cannot represent** (`feeling`, `sealedUntil`, `people`, `places`, `ownWords`, and any
  future ones) are dropped by old `parseMemoir`. In the inbox merge, a field that is **absent** in the
  incoming memoir and is in a per-release list of "fields that build cannot know" is taken from the new
  record instead. A sealed memoir saved by an old build therefore stays sealed. The list is checked in
  tests against `git` history of `schema.mjs`.
- **Phase 1 fixes this properly for the future:** change `parseMemoir` to keep unknown fields verbatim
  (capped, JSON-safe, no prototype keys) so every build from then on passes new fields through. `extra`
  in `MemoirRecord` is where they are kept. This cannot help builds that are already deployed.
- The sentinel replaces a real library in the old key, so it must never be written by a build that has not
  verified its commit (steps 1 to 5). A test pins this order.

### 3.7 Release sequence

Same spirit as `18-two-step-deploy.md`: each step is deployable alone, each has a proven way back.

| Step | Ships | Rollback to | Notes |
|---|---|---|---|
| **P1 Safe floor** | Unknown-field pass-through in `parseMemoir`; honest save error for "value too large" vs "out of space"; a nudge when the old record passes about 100 MiB ("Back up now"). | previous | Small. Can ship with any normal release, before or with A. Stops the bleeding while the rest is built. |
| **A Reader** | Everything in the new layout: store, read, write, the old-record sentinel and inbox code, `updateArchive` compatibility, Delete all for both databases, backup/restore, quota check. `MIGRATE = false`. New installs still use the old record. | step 2 build (never migrated, so nothing to understand) | Wait for stale tabs and for native users to update. No telemetry exists, so wait a fixed time: two weeks for web, one store release for native. |
| **B Writer** | Flip `MIGRATE = true` and show progress. New installs start in the new layout. | **A** | A can run, read and write the migrated library. Never below A. |
| **UI refactor** | Summaries and lazy photos (section 4.4). | B | Storage is already new, so this is only app code. |
| **C Retire** | After at least 90 days: delete `memoir.archive.pre-v4` when counts match, stop polling the old record. Keep the sentinel and the inbox read forever (they cost one tiny read). | B | Optional; only reclaims space. |

What can ship together: P1 with anything; the new fake IDB and the new store code with each other (they are
not wired up until A); the UI refactor with C. What must **not** ship together: A and B (otherwise the
rollback target for B is not in the field), and B and the UI refactor (one change at a time while data is
moving).

Native apps cannot be rolled back by us, only superseded. Ship A and B in separate store releases, B only
after the web has run B for a while, and never B-only to a native platform before A has reached it.

The web rollback itself is the same Cloudflare rollback as step 2: `wrangler rollback <A version id>`. Write
the A version id down before deploying B, exactly as docs 18 asks for step 1.

### 3.8 Delete all and the pending-clear marker

Order, new layout (any crash leaves a state that the next open completes):

1. If localStorage is available, write the marker `v1:<uuid>` first. (Today it is written only when
   IndexedDB cannot open; writing it first means a crash anywhere is replayed. Old builds understand it too.)
2. One transaction on `memoir.library`: `clear` `memoirs`, `assets`, `salvage`, `tombstones`; reset
   `meta['library'].stats` but keep `authoritative: true`; put the receipt in `meta['clear-receipt']`.
3. One transaction on `memoir.client`: `clear` the whole store (this removes `memoir.archive`,
   `.pre-v4`, `.inbox`, `.corrupt`), then put the marker as the receipt, as today.
4. Remove the localStorage archive keys, then the marker.

Every open, in either database, replays a marker that has no matching receipt, as `readIndexedRecord` does
today. Keep the existing tests for the old database and add the same set for the new one.

### 3.9 Quota handling and early warning

- **Our own accounting.** `meta['library'].stats` is updated in each save transaction. It gives the library
  size on platforms where `estimate()` is missing or coarse, and Settings can show it ("365 memoirs, 41 MB").
- **Before a save**, estimate its cost as new asset bytes x 1.3. If `estimate()` is available and
  `quota - usage` is below that, refuse *before writing*, keep the draft, and say "There isn't room to save
  this on your device" with Back up and Free space buttons. Today's catch-all message is kept for unknown
  errors only.
- **Map errors.** `QuotaExceededError` means out of space. Chrome's "value too large" (`UnknownError`,
  `DataError`) means a bug or a legacy-format record; log it as its own case.
- **Early warning** in Settings and as a quiet line on the Library screen: amber at 70% of quota or less than
  200 MB free, red at 90% or less than 50 MB. Never a modal. Wording says what to do: back up, remove old
  memoirs, or free space on the device.
- **Persistence.** `requestPersistentStorage()` stays after the first successful save. If the result is
  `denied`, the reminder below starts earlier.

### 3.10 Backup reminder

Rule: show a calm reminder when the library has changed since the last backup and
`now - max(lastBackupAt, lastBackupAttemptAt, library.createdAt) >= 30 days` (14 days when persistence was
denied). Settings shows it as a line under "Last backed up ...". The Library screen shows a dismissible chip;
dismissing snoozes 7 days (`memoir.backup-snooze.v1` in localStorage). It is never a dialog and never
blocks. Two details found in the code:

- On phones the share sheet cannot confirm a save, so `recordBackup` is not called
  (`runLibraryBackup` records nothing when `shareSheet` is true) and "Last backed up" stays "Not backed up"
  forever. Record `memoir.last-backup-attempt.v1` on share-sheet delivery and let the reminder use it, with
  the text "You last shared a backup 12 days ago".
- "Changed since" comes from `meta['library'].lastWrite`. In the old layout, use the record's `updatedAt`.

## 4. API

### 4.1 Keep `updateArchive`?

No. `updateArchive(transform)` is whole-library by construction: the transform receives and returns every
memoir, so every save has to load every photo. Keep it only as a compatibility shim (reads all, runs the
transform, writes only memoirs that came back as a *different object*, deletes ids that vanished) so the app
and the 40-odd existing storage tests keep working while callers move. New code uses per-memoir calls.

```ts
type LibraryReport = {
  summaries: MemoirSummary[]            // no photo or audio bytes
  unreadable: UnreadableArchiveRecord[]
  mode: 'v4' | 'legacy' | 'localStorage'
  indexedDbUnavailable?: true
  readOnly?: 'newer-format'
}
type MemoirSummary = Omit<StoredMemoir, 'sections' | 'musicTrack'> & {
  coverAssetId: string | null; photoCount: number; hasAudio: boolean; bytes: number
}

interface Library {
  list(): Promise<LibraryReport>
  load(id: string): Promise<Memoir | null>                       // memoir with its data URLs
  loadAsset(memoirId: string, assetId: string): Promise<string | null>
  save(input: { draft: Memoir; base: Memoir | null }, signal?: AbortSignal): Promise<{ saved: Memoir; report: LibraryReport }>
  remove(id: string, expectedUpdatedAt: string, signal?: AbortSignal): Promise<{ removed: boolean; report: LibraryReport }>
  merge(incoming: readonly Memoir[], options?: MergeOptions, signal?: AbortSignal): Promise<LibraryMergeResult & { report: LibraryReport }>
  each(): AsyncIterable<Memoir>                                  // one memoir at a time, for backup and export
  clear(): Promise<void>
}
```

Transaction boundary for `save`: one `readwrite` over `meta`, `memoirs`, `assets`, `tombstones` inside the Web
Lock: (1) replay marker, (2) `get` the current `MemoirRecord`, (3) run `mergeDraftForSave(draft, base,
stored)` on bodies (it compares fields; asset identity is `id` plus `size`, not the data string), (4) `put`
the record with `rev + 1`, (5) `put` only asset records that do not exist, `delete` those no longer
referenced, (6) update `stats` and `lastWrite`, (7) `delete` any tombstone for this id (a save after a
delete is a deliberate new write). `remove` is one transaction too: check `updatedAt` still matches (today's
"This memoir changed. Review it before deleting."), delete the record and its asset range, put a tombstone.

### 4.2 How the rest adapts

| Piece | Change |
|---|---|
| `mergeDraftForSave` (`document.ts`) | Unchanged logic; takes `StoredMemoir`-compatible inputs. Treat an asset as equal when `id` and `size` match, so it never compares photo strings. |
| Backup (`runLibraryBackup`) | Read with `library.each()` (one memoir in memory at a time) instead of one array. `createLibraryBackup` already packs per memoir; make it accept an async iterable. The whole-ZIP-in-memory step (`new Uint8Array(await file.arrayBuffer())`) is a separate limit and is listed in risks. |
| Restore / `mergeLibrary` | `merge()` loads only `{id, updatedAt}` for existing records; it loads a full existing memoir only when `updatedAt` is equal and `sameContent` is needed. Each incoming memoir is written in its own transaction (a restore that fails half way keeps what it wrote; restore never deletes, so that is safe). The no-change "wrote" result stays. |
| Delete all and marker | 3.8. `PartialArchiveClearError` stays and now also covers "one database cleared, the other not". |
| Search, Year, Month book, On this day | Use summaries. Search fields (`title`, `summary`, `notes`, `people`, `places`, `ownWords`, `feeling`, `sealedUntil`) are all in `MemoirSummary`. Month book export and the reel load memoirs one at a time with `load(id)`. The day colour hook (`useDayColour`) keys its cache by `id:size`, and uses `MemoirRecord.swatches` when present. |
| `storage-health.ts` | Add `readHeadroom()`, `classifyQuota(usage, quota)` and the reminder rule. Existing exports unchanged. |
| `App.tsx` | `commitArchive` has four call sites (save, delete, import one, restore). Move them to `save`, `remove`, `save`, `merge`. State holds `MemoirSummary[]`; Reader and Editor call `load(id)` on open. |

### 4.3 Memory

Today the app holds every photo of every memoir (about 1 MB per 10-photo memoir; 0.37 GB at 365). Target:
the list holds summaries (about 9 KB each, 9 MB at 1000). Cards load a cover lazily through
`loadAsset`, through a small LRU cache (about 60 images). A thumbnail (`kind: 'thumb'`, about 240 px) is
optional and generated lazily the first time a cover is shown, never during migration. The open memoir is the
only one with all its photos loaded. The edit history keeps snapshots of the open memoir only.

### 4.4 Order of work in the UI

Do the memory refactor after B, not with it. While the library is still in the old record there is no gain,
and changing storage and the whole state model together makes any bug unattributable.

## 5. Testing

### 5.1 Fake IndexedDB that can fail

The test fake in `storage.test.ts` (`memoryIndexedDb`) is single-store, single-database and unversioned. Move
it to `app/src/test-support/fake-idb.ts` and extend it (still no new dependencies; `fake-indexeddb` is the
alternative, open question 8). It must have: several databases and versions, `onupgradeneeded`, key paths
(including arrays), indexes, `getAll` with ranges, cursors, structured-clone semantics for values and a byte
budget, and real transaction atomicity (stage writes, drop them on abort). Failure injection:

| Knob | Simulates |
|---|---|
| `failOpen`, `failReadKey`, `failNextWrite`, `abortNextWrite` | Already in the fake. |
| `quotaBytes` | `QuotaExceededError` on the put that crosses it, aborting the transaction. |
| `maxValueBytes` | Chrome's 127 MiB wall (`UnknownError`), so the old layout's failure has a regression test. |
| `crashAfterCommit(n)` and `crashBeforeCommit(n)` | Power loss: from that point every call rejects and no later transaction commits. The test then "restarts" (new module state, same data) and loads. |
| `failOn({db, store, op, nth})` | `onerror` on the nth request of a kind, with and without `preventDefault`. |
| `versionError` | Opening a database at a lower version than it holds, to pin 1.1 item 3. |
| Fake `navigator.locks`, `navigator.storage.estimate`, `localStorage` | Locks absent and present; quota and usage numbers; `setItem` throwing. |

### 5.2 Unit tests (node:test, like the rest)

- Codec: `Memoir` to records and back is the identity for every field, including `feeling`, `sealedUntil`,
  `people`, `places`, `ownWords`, audio, sealed memoirs, empty optional fields; `dayKey === memoirDay(body)`.
- Save: one transaction; unchanged assets not rewritten; removed assets deleted with the record; `rev`
  increments; two interleaved saves of different memoirs both survive; `mergeDraftForSave` still merges two
  tabs; a failed put leaves the previous record and assets exactly as before.
- Remove: tombstone written; stale `updatedAt` refuses; remove then restore of an older backup does not
  resurrect it (restore never deletes, but must also not overwrite a newer tombstoned memoir with an older copy).
- Migration crash sweep: run the whole migration with `crashBeforeCommit(k)` and `crashAfterCommit(k)` for
  **every** k from 1 to the total transaction count, restart, finish, and assert after each: old record
  either untouched or a valid sentinel with a copy; `authoritative` implies all counts equal; final state
  equals an uninterrupted run.
- Quota: `quotaBytes` smaller than the migration at each batch; old record still authoritative; retry after
  raising the budget finishes; "free space and retry" clears only an unfinished copy.
- Delete all in the new layout: every crash point, marker replay, both databases, `.pre-v4`, `.inbox`,
  `salvage`, receipts. Mirror the existing clear-related tests in `storage.test.ts`.
- Old-build behaviour pins (the guarantee in 3.6): load the **current** `storage.ts` (and the step-1
  `storage.ts`, vendored as a fixture from `origin/deploy/step-1`) against a database after migration;
  assert empty library, no write to `memoir.library`, and that its first save leaves a record the inbox step
  imports without losing or resurrecting anything.
- Storage health and reminder: thresholds, the share-sheet attempt record, snooze.

### 5.3 Migration fuzz: old loader against new loader

A seeded generator (seed printed on failure) builds old records: 0 to 60 memoirs; every optional field on or
off; unreadable junk (no id, no assets, `null`, strings, wrong types, huge strings); duplicate ids with the
same and different content; sealed memoirs; audio at the size limit; version 2 and 3 envelopes and bare
arrays; local fallback records that are newer and older; a corrupt spare copy. For each:

1. `oracle = parseArchiveReport(old)` (today's loader).
2. Migrate, with a random crash point and a random quota, resuming until done.
3. `loadAll()` from the new layout.
4. Assert: the readable memoirs are identical (deep equal) as a set keyed by id, apart from the recorded
   renames; every unreadable raw value is in `salvage` or the old key; counts reported match; nothing is in
   the new layout that was not in the old one; running the migration again changes nothing (idempotent).

Run a few hundred seeds in CI and a few thousand on demand (`MEMOIR_FUZZ_SEEDS=5000`).

### 5.4 Browser rehearsal

Like the step-1 rehearsal, with real browsers (Chrome headless is already available, as the measurement
script shows). Script it with Playwright or the same raw-Chrome approach, using three built copies of the app
served on the **same origin and port one after another** (IndexedDB is per origin):

1. Old app (step 2 build). Create 30 memoirs with photos, a sealed one, a deleted one, one backup.
2. Stop it, serve A. Open: library identical, no migration, no new database.
3. Stop it, serve B. Open: migration progress, library identical, `memoir.library` exists, old key is a sentinel.
4. Stop it, serve **A**. Open: library identical (rollback B to A). Add and edit a memoir.
5. Stop it, serve the **step-2 build** (below the floor). Open: empty library, no error. Save one memoir.
6. Serve B again: the library is back, plus the memoir from step 5, and the sealed memoir is still sealed.
7. Delete all in B: both databases empty after reload; a crash drill (kill the tab in the middle with
   DevTools protocol `Browser.crash` or a test hook) replays the marker.
8. Two tabs: tab 1 on the old build keeps editing while tab 2 on B migrates. Nothing is lost.
9. Repeat 3 to 6 once with quota forced low (`Storage.overrideQuotaForOrigin` in the DevTools protocol).

Repeat 3 and 4 in the Electron build and in the Android emulator and iOS Simulator WebViews (docs 15
acceptance), each with their own origin.

## 6. Risks

| Risk | Why it matters | Answer |
|---|---|---|
| A bug in migration verification | A wrongly verified copy plus a retired old record is permanent loss. | The old record is copied to `pre-v4` before it is replaced, and kept for at least 90 days. The verify step compares data, not counts. The crash sweep and fuzz tests run before A ships. |
| No telemetry | We cannot know when stale builds are gone. | Fixed waits; the sentinel and inbox stay forever; they cost one small read. |
| Old builds drop newer fields | A rollback below A can open a sealed memoir. | List of fields per release in the inbox merge (3.6); P1 pass-through for the future. |
| Electron origin depends on the port | `desktop/server-port.cjs` falls back to 8788 and up if 8787 is busy; the library then looks empty because IndexedDB is per origin. Not caused by this design, but a migration on another port would migrate an empty library and a second one later. | Out of scope; note for the desktop owner. The migration is per origin and idempotent. |
| iOS WKWebView memory and quota | Not measured; no 127 MiB wall known, so a very large old record may be loadable only once. | Measure on a device before B. Open question 10. |
| Backup file held in memory | `runLibraryBackup` holds the whole ZIP as one `Uint8Array`; the ZIP32 limit is 4 GiB. Large libraries may not back up on phones. | Not part of the layout change; stream to disk in a later task. |
| `estimate()` is approximate or missing | Early warnings may be wrong. | Own `stats` as the second source; warnings use the larger of the two ratios. |
| Two databases cannot share a transaction | The one place a crash can leave them disagreeing. | The commit is one transaction in the new database; the old-key replacement is one transaction in the old database; both orders are covered by the crash sweep. |
| `navigator.locks` missing (old WebViews) | Migration and inbox races. | `meta['lease']` compare-and-set, and idempotent steps. |
| Unknown future `format` | Downgrade writes into a layout it does not understand. | The `format` gate: read-only with an update message. |

## 7. Open questions for the owner

1. **How far back must rollback go?** Recommended: floor = A; below A is safe but looks empty. Alternative:
   keep a thin mirror of the library in the old key (text only, placeholder photos, about 9 KB a memoir,
   rewritten at most once a day), so step 1 shows the diary during an emergency rollback. It costs one more
   phase and one more thing that can go wrong. Do we want it?
2. **Delete all in an older build** after migration clears only the old database. Ask the person, or clear the
   new library too? Recommended: ask, and never delete on inference.
3. **When may release C delete the old copy?** No telemetry; recommended 90 days after B reaches web, and
   only when the new counts match. Longer?
4. **Photos as data URLs or bytes** in the first layout. Recommended: data URLs now (exact copy, simple
   verification), `encoding` field for a later move to bytes (saves a quarter of the space).
5. **Thumbnails**: generate lazily when first needed (recommended) or at save time?
6. **Rename duplicate ids** during migration (recommended; both kept, listed) or keep only the newest and
   salvage the rest?
7. **Squeeze mode** for a device with no room for a second copy: allow "verified backup file, then migrate
   without keeping the old record" behind an explicit confirmation? Recommended: not in the first release.
8. **Fake IndexedDB**: extend the in-house fake (recommended, zero dependencies, deterministic crash points)
   or add `fake-indexeddb` as a dev dependency?
9. **Native**: ship A and B in two store releases (recommended) or one?
10. **Device measurement**: need numbers from an iPhone and a low-end Android phone (save time, the
    value-size wall, `estimate()` support). Who can run `measure.mjs`-style checks there?
11. **Wording** of the quota, migration and reminder messages needs a copy review (docs 16 voice).

## 8. Phased task list

Each phase is one builder plus one reviewer, with its own tests, and ships nothing user-visible until A.

| # | Phase | Output | Depends on |
|---|---|---|---|
| 0 | This design and `tools/storage-measure` | docs/19, script | none |
| 1 | **Safe floor** | `parseMemoir` keeps unknown fields (`extra`); distinct error for "value too large"; Library nudge near 100 MiB; tests with a `maxValueBytes` fake | none |
| 2 | **Fake IDB** | `app/src/test-support/fake-idb.ts` with the knobs in 5.1; existing storage tests moved onto it unchanged | none |
| 3 | **Store core** | `library-store.ts`: database, types in 3.2, codec, `list`, `load`, `loadAsset`, `save`, `remove`, `merge`, `each`, salvage, tombstones, `format` gate; unit tests; not wired | 2 |
| 4 | **Migration and inbox** | State machine in 3.5, sentinel, import with merge rules and field lists, lease; crash sweep and fuzz (5.2, 5.3); behind `MIGRATE` | 3 |
| 5a | **Facade** | `storage.ts` chooses legacy or v4 per `meta`; `updateArchive` shim; Delete all (3.8); old-build pin tests with the step-1 fixture | 4 |
| 5b | **Backup and restore** | `each()` backup, per-memoir `merge()`, `library-backup.ts` accepts an async iterable | 5a |
| 5c | **Quota and reminder** | 3.9 and 3.10 in `storage-health.ts` and Settings | 5a |
| 6 | **Release A** | Build, browser rehearsal steps 1 and 2, deploy, record the A version id | 5a to 5c |
| 7 | **Release B** | Flip `MIGRATE`, progress banner, full rehearsal 3 to 9 including Electron and both WebViews | 6 plus its waiting time |
| 8a | **Summaries in state** | `App.tsx` holds `MemoirSummary[]`; Reader and Editor `load(id)` | 7 |
| 8b | **Lazy photos** | `loadAsset`, LRU, optional thumbnails; Year, Month book, search on summaries | 8a |
| 9 | **Release C** | Remove `pre-v4` after 90 days with a count check | 7 plus its waiting time |

Smallest useful path: phases 1 and 2 now (no risk, and 1 stops the live wall from being mistaken for "no
space"), then 3 to 6, then 7.
